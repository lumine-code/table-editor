"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { Readable } = require("node:stream");
const iconv = require("iconv-lite");
const runtime = require("../../lib/delimited-runtime");
const {
  detectDelimiter,
  detectRecordDelimiter,
  inspectDelimitedFile,
  readDelimitedFile,
  writeDelimitedFileAtomically,
} = require("../../lib/delimited-io");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "table-editor-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("detects common field and record delimiters", () => {
  assert.equal(detectDelimiter("a;b;c\r\n1;2;3\r\n"), ";");
  assert.equal(detectDelimiter("a\tb\n1\t2\n"), "\t");
  assert.equal(detectRecordDelimiter("a,b\r\n1,2\r\n"), "\r\n");
});

test("reads quoted multiline records without relaxing inconsistent columns", async (t) => {
  const directory = temporaryDirectory(t);
  const validPath = path.join(directory, "valid.csv");
  fs.writeFileSync(validPath, 'name;note\r\nAda;"one\r\ntwo"', "utf8");
  const result = await readDelimitedFile(validPath, {
    delimiter: "auto",
    recordDelimiter: "auto",
    encoding: "utf8",
  });
  assert.deepEqual(result.rows, [
    ["name", "note"],
    ["Ada", "one\r\ntwo"],
  ]);
  assert.equal(result.metadata.delimiter, ";");
  assert.equal(result.metadata.recordDelimiter, "\r\n");
  assert.equal(result.metadata.hadFinalNewline, false);

  const invalidPath = path.join(directory, "invalid.csv");
  fs.writeFileSync(invalidPath, "a,b\n1,2,3\n", "utf8");
  await assert.rejects(() =>
    readDelimitedFile(invalidPath, { delimiter: ",", recordDelimiter: "\\n" }),
  );
});

test("closes the source before returning records or a limited preview", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "closed.csv");
  fs.writeFileSync(filePath, "a,b\n1,2\n", "utf8");
  const createReadStream = fs.createReadStream;
  let source;
  t.mock.method(fs, "createReadStream", (...args) => {
    source = createReadStream(...args);
    return source;
  });

  const result = await readDelimitedFile(filePath);
  assert.equal(source.closed, true);
  assert.equal(result.rows.length, 2);

  const preview = await readDelimitedFile(filePath, {}, { limit: 1 });
  assert.equal(source.closed, true);
  assert.deepEqual(preview.rows, [["a", "b"]]);
});

test("closes the source when parsing fails", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "invalid.csv");
  fs.writeFileSync(filePath, "a,b\n1,2,3\n", "utf8");
  const createReadStream = fs.createReadStream;
  let source;
  t.mock.method(fs, "createReadStream", (...args) => {
    source = createReadStream(...args);
    return source;
  });

  await assert.rejects(() => readDelimitedFile(filePath), {
    code: "CSV_RECORD_INCONSISTENT_FIELDS_LENGTH",
  });
  assert.equal(source.closed, true);
});

test("propagates source read errors and closes the stream", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "read-error.csv");
  fs.writeFileSync(filePath, "a,b\n1,2\n", "utf8");
  const error = Object.assign(new Error("Read failed"), { code: "EIO" });
  const source = new Readable({
    read() {
      this.destroy(error);
    },
  });
  t.mock.method(fs, "createReadStream", () => source);

  await assert.rejects(() => readDelimitedFile(filePath), error);
  assert.equal(source.closed, true);
});

test("closes the source when a read is cancelled after its first record", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "cancel-reading.csv");
  fs.writeFileSync(filePath, "a,b\n1,2\n", "utf8");
  const controller = new AbortController();
  const createReadStream = fs.createReadStream;
  let source;
  t.mock.method(fs, "createReadStream", (...args) => {
    source = createReadStream(...args);
    return source;
  });

  const result = await readDelimitedFile(
    filePath,
    {},
    {
      signal: controller.signal,
      onRecord: () => controller.abort(),
    },
  );
  assert.equal(result, null);
  assert.equal(source.closed, true);
});

test("rejects a Windows-1252 byte during UTF-8 inspection and preview", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "currency.csv");
  fs.writeFileSync(
    filePath,
    Buffer.from("currency,value\r\nEUR,\x80", "latin1"),
  );
  const open = fs.promises.open;
  const handles = [];
  t.mock.method(fs.promises, "open", async (...args) => {
    const handle = await open(...args);
    handles.push(handle);
    return handle;
  });
  const source = t.mock.method(fs, "createReadStream");
  const error = { code: "DELIMITED_INVALID_ENCODING", message: /utf-?8/i };

  await assert.rejects(
    () => inspectDelimitedFile(filePath, { encoding: "auto" }),
    error,
  );
  await assert.rejects(
    () => readDelimitedFile(filePath, { encoding: "auto" }, { limit: 1 }),
    error,
  );
  await assert.rejects(
    () => readDelimitedFile(filePath, { encoding: "utf8" }),
    error,
  );
  assert.equal(source.mock.callCount(), 0);
  assert.equal(handles.length, 3);
  for (const handle of handles) assert.equal(handle.fd, -1);
});

test("round-trips mapped Windows-1252 bytes and rejects undefined bytes", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "currency.csv");
  const original = Buffer.from("currency,value\r\nEUR,\x80", "latin1");
  fs.writeFileSync(filePath, original);
  const options = { encoding: "win1252" };
  const { rows, metadata } = await readDelimitedFile(filePath, options);
  assert.deepEqual(rows, [
    ["currency", "value"],
    ["EUR", "€"],
  ]);
  assert.equal(metadata.bom.length, 0);
  await writeDelimitedFileAtomically(filePath, rows, options, metadata);
  assert.deepEqual(fs.readFileSync(filePath), original);

  // iconv-lite substitutes this undefined byte with U+FFFD.
  fs.writeFileSync(
    filePath,
    Buffer.from("currency,value\r\nEUR,\x81", "latin1"),
  );
  await assert.rejects(() => readDelimitedFile(filePath, options), {
    code: "DELIMITED_INVALID_ENCODING",
    message: /(?:win(?:dows)?[- ]?|cp)1252/i,
  });
});

test("keeps the original and cleans up when a value cannot be saved as Windows-1252", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "currency.csv");
  const original = Buffer.from("currency,value\r\nEUR,\x80", "latin1");
  fs.writeFileSync(filePath, original);
  const options = { encoding: "win1252" };
  const { rows, metadata } = await readDelimitedFile(filePath, options);
  rows.push(["JPY", "円"]);

  await assert.rejects(
    () => writeDelimitedFileAtomically(filePath, rows, options, metadata),
    {
      code: "DELIMITED_INVALID_ENCODING",
      message: /(?:win(?:dows)?[- ]?|cp)1252/i,
    },
  );
  assert.deepEqual(fs.readFileSync(filePath), original);
  assert.deepEqual(fs.readdirSync(directory), ["currency.csv"]);
});

test("round-trips a UTF-8 BOM with literal U+FEFF and U+FFFD", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "unicode.csv");
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const original = Buffer.concat([
    bom,
    Buffer.from("\ufeffname,note\nAda,\ufffd\n"),
  ]);
  fs.writeFileSync(filePath, original);
  const options = { encoding: "auto" };
  const { rows, metadata } = await readDelimitedFile(filePath, options);
  assert.deepEqual(metadata.bom, bom);
  assert.deepEqual(rows, [
    ["\ufeffname", "note"],
    ["Ada", "\ufffd"],
  ]);
  await writeDelimitedFileAtomically(filePath, rows, options, metadata);
  assert.deepEqual(fs.readFileSync(filePath), original);
});

test("keeps GB18030 mappings while distinguishing literal U+FFFD from an invalid byte", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "gb18030.csv");
  const original = Buffer.concat([
    Buffer.from("name,note\nAda,"),
    Buffer.from([0xa6, 0xd9, 0x84, 0x31, 0xa4, 0x37]),
  ]);
  for (const encoding of ["gb18030", "chinese"]) {
    fs.writeFileSync(filePath, original);
    const options = { encoding };
    const { rows, metadata } = await readDelimitedFile(filePath, options);
    assert.deepEqual(rows, [
      ["name", "note"],
      ["Ada", "\ue78d\ufffd"],
    ]);
    await writeDelimitedFileAtomically(filePath, rows, options, metadata);
    assert.deepEqual(fs.readFileSync(filePath), original);

    fs.appendFileSync(filePath, Buffer.from([0xff]));
    await assert.rejects(() => readDelimitedFile(filePath, options), {
      code: "DELIMITED_INVALID_ENCODING",
    });
  }
});

test("rejects malformed UTF-8 and UTF-16 payloads identified by their BOM", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "unicode.csv");
  const options = { encoding: "auto" };

  fs.writeFileSync(filePath, Buffer.from([0xef, 0xbb, 0xbf, 0xe2, 0x82]));
  await assert.rejects(() => readDelimitedFile(filePath, options), {
    code: "DELIMITED_INVALID_ENCODING",
    message: /utf-?8/i,
  });

  fs.writeFileSync(filePath, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62]));
  await assert.rejects(() => readDelimitedFile(filePath, options), {
    code: "DELIMITED_INVALID_ENCODING",
    message: /utf-?16/i,
  });
});

test("reads UTF-8 split at the sample and source chunk boundary", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "split.csv");
  const chunkSize = 64 * 1024;
  const header = "name,note\nAda,";
  const prefix = "x".repeat(chunkSize - header.length - 1);
  fs.writeFileSync(filePath, `${header}${prefix}€\ufffd\n`);
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (target, options) =>
    createReadStream(target, { ...options, highWaterMark: chunkSize }),
  );
  const options = { encoding: "auto" };

  const preview = await readDelimitedFile(filePath, options, { limit: 2 });
  assert.equal(preview.rows[1][1], `${prefix}€\ufffd`);
  const result = await readDelimitedFile(filePath, options);
  assert.equal(result.rows[1][1], `${prefix}€\ufffd`);
});

test("keeps a bounded preview and rejects malformed or truncated UTF-8 on full read", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "late-error.csv");
  const prefix = Buffer.from(`name,note\nAda,${"x".repeat(320 * 1024)}\nLee,`);
  const createReadStream = fs.createReadStream;
  let source;
  t.mock.method(fs, "createReadStream", (...args) => {
    source = createReadStream(...args);
    return source;
  });
  const options = { encoding: "auto" };
  const error = { code: "DELIMITED_INVALID_ENCODING", message: /utf-?8/i };

  for (const suffix of [Buffer.from([0x80, 0x0a]), Buffer.from([0xe2, 0x82])]) {
    fs.writeFileSync(filePath, Buffer.concat([prefix, suffix]));
    assert.equal(
      (await inspectDelimitedFile(filePath, options)).encoding,
      "utf8",
    );
    let previewBytes = 0;
    const preview = await readDelimitedFile(filePath, options, {
      limit: 1,
      onProgress: ({ bytes }) => {
        previewBytes = bytes;
      },
    });
    assert.deepEqual(preview.rows, [["name", "note"]]);
    assert.ok(previewBytes < prefix.length);
    assert.equal(source.closed, true);
    await assert.rejects(() => readDelimitedFile(filePath, options), error);
    assert.equal(source.closed, true);
  }
});

test("preserves both UTF-16 BOMs, delimiters, and final newline policy", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "utf16.tsv");
  const options = {
    delimiter: "auto",
    recordDelimiter: "auto",
    encoding: "utf8",
    endOfFileNewline: "preserve",
  };
  for (const [encoding, marker] of [
    ["utf16-le", [0xff, 0xfe]],
    ["utf16-be", [0xfe, 0xff]],
  ]) {
    const bom = Buffer.from(marker);
    const source = Buffer.concat([
      bom,
      iconv.encode("name\tvalue\r\nalpha\t𐐷", encoding),
    ]);
    fs.writeFileSync(filePath, source);
    const { rows, metadata } = await readDelimitedFile(filePath, options);
    assert.equal(metadata.encoding, encoding);
    assert.deepEqual(metadata.bom, bom);
    assert.equal(metadata.delimiter, "\t");
    assert.equal(metadata.recordDelimiter, "\r\n");
    assert.equal(metadata.hadFinalNewline, false);
    assert.deepEqual(rows, [
      ["name", "value"],
      ["alpha", "𐐷"],
    ]);
    await writeDelimitedFileAtomically(filePath, rows, options, metadata);
    assert.deepEqual(fs.readFileSync(filePath), source);
  }
});

test("leaves the target untouched and removes temporary files on save failure", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "safe.csv");
  fs.writeFileSync(filePath, "original\n", "utf8");
  const metadata = await inspectDelimitedFile(filePath, { encoding: "utf8" });
  metadata.encoding = "definitely-not-an-encoding";
  await assert.rejects(() =>
    writeDelimitedFileAtomically(filePath, [["replacement"]], {}, metadata),
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
  assert.deepEqual(fs.readdirSync(directory), ["safe.csv"]);
});

test("does not retry replacement errors that are not Windows sharing conflicts", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "safe.csv");
  fs.writeFileSync(filePath, "original\n", "utf8");
  const metadata = await inspectDelimitedFile(filePath, { encoding: "utf8" });
  const error = Object.assign(new Error("Storage failure"), { code: "EIO" });
  const rename = t.mock.method(fs.promises, "rename", async () => {
    throw error;
  });
  await assert.rejects(
    () =>
      writeDelimitedFileAtomically(filePath, [["replacement"]], {}, metadata),
    error,
  );
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
  assert.deepEqual(fs.readdirSync(directory), ["safe.csv"]);
});

test(
  "retries a temporary Windows sharing conflict without rewriting accepted data",
  { skip: process.platform !== "win32" },
  async (t) => {
    const directory = temporaryDirectory(t);
    const filePath = path.join(directory, "safe.csv");
    fs.writeFileSync(filePath, "original\n", "utf8");
    const metadata = await inspectDelimitedFile(filePath, { encoding: "utf8" });
    const rows = [["accepted"]];
    const originalRename = fs.promises.rename;
    const attempts = [];
    t.mock.method(fs.promises, "rename", async (temporaryPath, target) => {
      attempts.push([temporaryPath, target]);
      if (attempts.length <= 3) {
        assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
        rows[0][0] = "changed after encoding";
        throw Object.assign(new Error("Temporary reader lock"), {
          code: ["EPERM", "EACCES", "EBUSY"][attempts.length - 1],
        });
      }
      return originalRename(temporaryPath, target);
    });
    await writeDelimitedFileAtomically(filePath, rows, {}, metadata);
    assert.equal(attempts.length, 4);
    for (const attempt of attempts) assert.deepEqual(attempt, attempts[0]);
    assert.equal(fs.readFileSync(filePath, "utf8"), "accepted\n");
    assert.deepEqual(fs.readdirSync(directory), ["safe.csv"]);
  },
);

test(
  "bounds Windows replacement retries and reports the first conflict without removing the target",
  { skip: process.platform !== "win32" },
  async (t) => {
    const directory = temporaryDirectory(t);
    const filePath = path.join(directory, "safe.csv");
    fs.writeFileSync(filePath, "original\n", "utf8");
    const metadata = await inspectDelimitedFile(filePath, { encoding: "utf8" });
    let firstError;
    const rename = t.mock.method(fs.promises, "rename", async () => {
      const error = Object.assign(new Error("Persistent reader lock"), {
        code: "EPERM",
      });
      firstError ||= error;
      throw error;
    });
    await assert.rejects(
      () =>
        writeDelimitedFileAtomically(filePath, [["replacement"]], {}, metadata),
      (error) => error === firstError,
    );
    assert.equal(rename.mock.callCount(), 5);
    assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
    assert.deepEqual(fs.readdirSync(directory), ["safe.csv"]);
  },
);

test("honors an already-aborted read without returning partial records", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "cancel.csv");
  fs.writeFileSync(filePath, "a,b\n1,2\n", "utf8");
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    await readDelimitedFile(filePath, {}, { signal: controller.signal }),
    null,
  );
});

test("does not open a file cancelled while its parser is loading", async (t) => {
  let finishLoading;
  const pending = new Promise((resolve) => {
    finishLoading = resolve;
  });
  const parser = await runtime.loadParser();
  t.mock.method(runtime, "loadParser", () => pending);
  const opening = t.mock.method(fs.promises, "open");
  const source = t.mock.method(fs, "createReadStream");
  const controller = new AbortController();
  const reading = readDelimitedFile(
    "cancelled.csv",
    {},
    { signal: controller.signal },
  );
  controller.abort();
  finishLoading(parser);
  assert.equal(await reading, null);
  assert.equal(opening.mock.callCount(), 0);
  assert.equal(source.mock.callCount(), 0);
});

test("does not create a stream when cancelled during file inspection", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "cancel.csv");
  fs.writeFileSync(filePath, "a,b\n1,2\n", "utf8");
  const controller = new AbortController();
  const realOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async (...args) => {
    const handle = await realOpen(...args);
    controller.abort();
    return handle;
  });
  const source = t.mock.method(fs, "createReadStream");
  assert.equal(
    await readDelimitedFile(filePath, {}, { signal: controller.signal }),
    null,
  );
  assert.equal(source.mock.callCount(), 0);
});

test("does not stage a save when the stringifier fails to load and can save on retry", async (t) => {
  const directory = temporaryDirectory(t);
  const filePath = path.join(directory, "safe.csv");
  fs.writeFileSync(filePath, "original\n", "utf8");
  const metadata = await inspectDelimitedFile(filePath);
  const actualLoad = runtime.loadStringifier.bind(runtime);
  let first = true;
  t.mock.method(runtime, "loadStringifier", () => {
    if (first) {
      first = false;
      return Promise.reject(new Error("Cannot load CSV stringifier"));
    }
    return actualLoad();
  });
  await assert.rejects(
    () =>
      writeDelimitedFileAtomically(filePath, [["replacement"]], {}, metadata),
    /Cannot load CSV stringifier/,
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
  assert.deepEqual(fs.readdirSync(directory), ["safe.csv"]);
  await writeDelimitedFileAtomically(filePath, [["replacement"]], {}, metadata);
  assert.equal(fs.readFileSync(filePath, "utf8"), "replacement\n");
});
