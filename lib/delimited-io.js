"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { setTimeout: delayReplacement } = require("node:timers/promises");
const { TextDecoder } = require("node:util");
const encodings = require("./encodings");
const runtime = require("./delimited-runtime");
const { recordBudget, validateRecordText } = require("./record-budget");
const {
  RECORD_UNITS,
  checkLength,
  checkRecord,
  valueLength,
} = require("./text-budget");

const SAMPLE_BYTES = 64 * 1024;
const DELIMITER_CANDIDATES = [",", ";", "\t", "|"];
const INVALID_ENCODING = "DELIMITED_INVALID_ENCODING";

function encodingKey(encoding) {
  return encoding.toLowerCase().replace(/:\d{4}$|[^a-z0-9]/g, "");
}

function encodingError(encoding, operation, cause, hasBom) {
  const key = encodingKey(encoding);
  const windows = /^(?:win(?:dows)?|cp)(125[0-8])$/.exec(key);
  const label = windows
    ? `Windows ${windows[1]}`
    : encodings[key]?.status || encoding;
  const detected = hasBom
    ? `${label} as declared by its byte-order mark`
    : label;
  const message =
    operation === "read"
      ? `This file contains bytes that cannot be read as ${detected} without losing data.`
      : `This table contains text that cannot be saved as ${label} without losing data.`;
  return Object.assign(new Error(message, { cause }), {
    code: INVALID_ENCODING,
    hasBom,
  });
}

function unicodeEncoding(encoding) {
  switch (encodingKey(encoding)) {
    case "utf8":
      return "utf-8";
    case "utf16le":
    case "ucs2":
    case "ucs2le":
      return "utf-16le";
    case "utf16be":
      return "utf-16be";
  }
}

function checkedDecoder(iconv, encoding, { operation = "read", hasBom } = {}) {
  const invalid = (cause) => encodingError(encoding, operation, cause, hasBom);
  const unicode = unicodeEncoding(encoding);
  const gb18030 = ["gb18030", "chinese"].includes(encodingKey(encoding));
  // GB18030 can encode U+FFFD. Validate it without changing iconv's mappings.
  const fatal =
    unicode || gb18030
      ? new TextDecoder(unicode || "gb18030", { fatal: true, ignoreBOM: true })
      : null;
  const decoder = unicode
    ? null
    : iconv.getDecoder(encoding, { stripBOM: false });
  return (bytes, final = false) => {
    let validated;
    try {
      validated = fatal?.decode(bytes, { stream: !final });
    } catch (error) {
      throw invalid(error);
    }
    if (!decoder) return validated;
    let text = bytes ? decoder.write(bytes) : "";
    if (final) text += decoder.end() || "";
    if (
      !text.isWellFormed() ||
      (text.includes("\uFFFD") &&
        (!gb18030 ||
          text.split("\uFFFD").length !== validated.split("\uFFFD").length))
    )
      throw invalid();
    return text;
  };
}

function decodingStream(iconv, { encoding, bom }) {
  const decode = checkedDecoder(iconv, encoding, { hasBom: bom.length > 0 });
  return new Transform({
    encoding: "utf8",
    transform(chunk, _encoding, done) {
      try {
        done(null, decode(chunk));
      } catch (error) {
        done(error);
      }
    },
    flush(done) {
      try {
        done(null, decode(undefined, true));
      } catch (error) {
        done(error);
      }
    },
  });
}

async function readBytes(handle, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

function decodeEscapes(value) {
  if (value == null) return value;
  if (typeof value !== "string")
    throw new TypeError("Delimited format options must be strings");
  checkLength(value.length, 64, "Delimited format option (64 UTF-16)");
  return String(value)
    .replaceAll("\\t", "\t")
    .replaceAll("\\r", "\r")
    .replaceAll("\\n", "\n");
}

function encodingFromBom(buffer, fallback = "utf8") {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    return { encoding: "utf8", bom: Buffer.from([0xef, 0xbb, 0xbf]) };
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    return { encoding: "utf16-le", bom: Buffer.from([0xff, 0xfe]) };
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    return { encoding: "utf16-be", bom: Buffer.from([0xfe, 0xff]) };
  }
  return {
    encoding: fallback === "auto" ? "utf8" : fallback,
    bom: Buffer.alloc(0),
  };
}

function countOutsideQuotes(line, delimiter, quote = '"') {
  let count = 0;
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    if (line[index] === quote) {
      if (quoted && line[index + 1] === quote) index++;
      else quoted = !quoted;
    } else if (!quoted && line[index] === delimiter) count++;
  }
  return count;
}

function detectDelimiter(text, quote = '"') {
  const lines = text
    .split(/\r\n|\n|\r/)
    .filter((line) => line.trim())
    .slice(0, 25);
  let winner = ",";
  let winnerScore = 0;
  for (const delimiter of DELIMITER_CANDIDATES) {
    const counts = lines.map((line) =>
      countOutsideQuotes(line, delimiter, quote),
    );
    const nonzero = counts.filter(Boolean);
    if (!nonzero.length) continue;
    const frequency = new Map();
    for (const count of nonzero)
      frequency.set(count, (frequency.get(count) || 0) + 1);
    const [columns, matches] = [...frequency].sort(
      (a, b) => b[1] - a[1] || b[0] - a[0],
    )[0];
    const score = columns * (matches / Math.max(1, lines.length)) ** 2;
    if (score > winnerScore) {
      winner = delimiter;
      winnerScore = score;
    }
  }
  return winner;
}

function detectRecordDelimiter(text, quote = '"', escape = quote) {
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    if (
      quoted &&
      text.startsWith(escape, index) &&
      text.startsWith(quote, index + escape.length)
    ) {
      index += escape.length + quote.length - 1;
    } else if (text.startsWith(quote, index)) {
      quoted = !quoted;
      index += quote.length - 1;
    } else if (!quoted && text[index] === "\r") {
      return text[index + 1] === "\n" ? "\r\n" : "\r";
    } else if (!quoted && text[index] === "\n") {
      return "\n";
    }
  }
  return process.platform === "win32" ? "\r\n" : "\n";
}

function trimOptions(value) {
  return {
    ltrim: value === "left" || value === "both",
    rtrim: value === "right" || value === "both",
  };
}

async function inspectDelimitedFile(filePath, options = {}) {
  const iconv = await runtime.loadEncoding();
  const handle = await fs.promises.open(filePath, "r");
  try {
    return await inspectDelimitedHandle(handle, options, iconv);
  } finally {
    await handle.close();
  }
}

async function inspectDelimitedHandle(handle, options, iconv) {
  const stats = await handle.stat();
  const sampleBuffer = await readBytes(
    handle,
    Math.min(SAMPLE_BYTES, stats.size),
    0,
  );
  const fallbackEncoding = options.encoding || options.fileEncoding || "utf8";
  checkLength(fallbackEncoding.length, 64, "Encoding name");
  const { encoding, bom } = encodingFromBom(sampleBuffer, fallbackEncoding);
  const decode = checkedDecoder(iconv, encoding, { hasBom: bom.length > 0 });
  const text = decode(
    sampleBuffer.subarray(bom.length),
    sampleBuffer.length === stats.size,
  );
  const quote = decodeEscapes(options.quote || '"');
  const delimiterOption = decodeEscapes(options.delimiter || "auto");
  const recordOption = decodeEscapes(
    options.recordDelimiter || options.rowDelimiter || "auto",
  );
  const delimiter =
    delimiterOption === "auto" ? detectDelimiter(text, quote) : delimiterOption;
  const recordDelimiter =
    recordOption === "auto"
      ? detectRecordDelimiter(text, quote, decodeEscapes(options.escape || '"'))
      : recordOption;

  const tailLength = Math.min(16, stats.size);
  const tailBuffer = await readBytes(
    handle,
    tailLength,
    stats.size - tailLength,
  );
  // The tail can start inside a character. Only the ending is inspected here.
  const tail = iconv.decode(tailBuffer, encoding, { stripBOM: false });
  const hadFinalNewline = /(?:\r\n|\n|\r)$/.test(tail);
  return { stats, encoding, bom, delimiter, recordDelimiter, hadFinalNewline };
}

function parserOptions(options, metadata) {
  const trim = trimOptions(options.trim || "no");
  return {
    delimiter: metadata.delimiter,
    record_delimiter: metadata.recordDelimiter,
    quote: decodeEscapes(options.quote || '"'),
    escape: decodeEscapes(options.escape || '"'),
    comment: options.commentPrefix || undefined,
    skip_empty_lines: Boolean(options.skipEmptyLines),
    relax_column_count: false,
    max_record_size: RECORD_UNITS,
    ...trim,
  };
}

async function readDelimitedFile(filePath, options = {}, controls = {}) {
  if (controls.signal?.aborted) return null;
  const [iconv, parse] = await Promise.all([
    runtime.loadEncoding(),
    runtime.loadParser(),
  ]);
  if (controls.signal?.aborted) return null;
  const handle = await fs.promises.open(filePath, "r");
  try {
    const metadata = await inspectDelimitedHandle(handle, options, iconv);
    if (controls.signal?.aborted) return null;
    return await readDelimitedRecords(
      filePath,
      handle,
      { iconv, parse },
      metadata,
      options,
      controls,
    );
  } finally {
    await handle.close();
  }
}

async function assertFileEncoding(filePath, encoding) {
  const iconv = await runtime.loadEncoding();
  const handle = await fs.promises.open(filePath, "r");
  try {
    const prefix = await readBytes(handle, 3, 0);
    const format = encodingFromBom(prefix, encoding);
    const decode = checkedDecoder(iconv, format.encoding, {
      hasBom: format.bom.length > 0,
    });
    const source = fs.createReadStream(filePath, {
      fd: handle,
      start: format.bom.length,
    });
    for await (const chunk of source) decode(chunk);
    decode(undefined, true);
  } finally {
    await handle.close();
  }
}

async function readDelimitedRecords(
  filePath,
  handle,
  { iconv, parse },
  metadata,
  options,
  controls,
) {
  const rows = [];
  const decoder = decodingStream(iconv, metadata);
  const guard = recordBudget({
    ...metadata,
    quote: decodeEscapes(options.quote || '"'),
    escape: decodeEscapes(options.escape || '"'),
    commentPrefix: options.commentPrefix || "",
  });
  const parser = parse(parserOptions(options, metadata));
  const source = fs.createReadStream(filePath, {
    fd: handle,
    start: metadata.bom.length,
  });
  const totals = { cells: 0, units: 0 };
  let bytes = metadata.bom.length;
  let cancelled = false;
  let limited = false;
  const abort = () => {
    cancelled = true;
    source.destroy(new Error("Delimited-text read cancelled"));
  };
  controls.signal?.addEventListener("abort", abort, { once: true });
  source.on("data", (chunk) => {
    bytes += chunk.length;
    controls.onProgress?.({
      bytes,
      total: metadata.stats.size,
      rows: rows.length,
    });
  });
  const completion = pipeline(source, decoder, guard, parser);
  // Parsing consumes the readable end concurrently. Observe pipeline errors
  // immediately; the original rejection is awaited before returning below.
  completion.catch(() => {});

  try {
    for await (const record of parser) {
      checkRecord(record, totals);
      rows.push(record);
      controls.onRecord?.(record, rows.length);
      if (controls.limit && rows.length >= controls.limit) {
        limited = true;
        break;
      }
    }
    await completion;
  } catch (error) {
    if (cancelled) return null;
    if (!limited || error.code === INVALID_ENCODING) throw error;
  } finally {
    // A parser finishing does not mean the file descriptor has closed yet.
    // In particular, returning early left Windows saves racing that handle.
    source.destroy();
    decoder.destroy();
    guard.destroy();
    parser.destroy();
    await completion.catch(() => {});
    controls.signal?.removeEventListener("abort", abort);
  }
  return { rows, metadata };
}

function encodingStream(iconv, encoding) {
  const unicode = unicodeEncoding(encoding);
  const verify = unicode
    ? null
    : checkedDecoder(iconv, encoding, { operation: "write" });
  return new Transform({
    transform(chunk, _encoding, done) {
      if (unicode === "utf-8") return done(null, chunk);
      try {
        const text = chunk.toString("utf8");
        const encoded = iconv.encode(text, encoding, { addBOM: false });
        if (verify && verify(encoded, true) !== text)
          throw encodingError(encoding, "write");
        done(null, encoded);
      } catch (error) {
        done(error);
      }
    },
  });
}

async function writeDelimitedFileAtomically(
  filePath,
  rows,
  options,
  metadata,
  { beforeReplace } = {},
) {
  const [iconv, stringify] = await Promise.all([
    runtime.loadEncoding(),
    runtime.loadStringifier(),
  ]);
  const { encoding, delimiter, recordDelimiter } = metadata;
  const quote = decodeEscapes(options.quote || '"');
  const escape = decodeEscapes(options.escape || '"');
  validateRecordText("", { delimiter, recordDelimiter, quote, escape });
  for (const token of [delimiter, recordDelimiter, quote, escape]) {
    if (!token.isWellFormed()) throw encodingError(encoding, "write");
  }
  const policy = options.endOfFileNewline || "preserve";
  const stringifier = stringify({
    delimiter,
    record_delimiter: recordDelimiter,
    quote,
    escape,
    quoted: Boolean(options.quoteAll),
    eof:
      policy === "always" ||
      (policy === "preserve" && metadata.hadFinalNewline),
  });
  const encoder = encodingStream(iconv, encoding);
  const directory = path.dirname(filePath);
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const previousStats = await fs.promises.stat(filePath).catch(() => null);
  const handle = await fs.promises.open(
    temporaryPath,
    "wx",
    previousStats?.mode ?? 0o666,
  );
  let committed = false;
  try {
    if (metadata.bom?.length)
      await handle.write(metadata.bom, 0, metadata.bom.length, 0);
    await handle.close();
    const writeStream = fs.createWriteStream(temporaryPath, {
      flags: "r+",
      start: metadata.bom?.length || 0,
    });
    const checkedRows = function* () {
      const totals = { cells: 0, units: 0 };
      for (const row of rows) {
        checkRecord(row, totals);
        let units =
          recordDelimiter.length +
          row.length * (delimiter.length + 2 * quote.length);
        for (const value of row) {
          if (typeof value === "string" && !value.isWellFormed())
            throw encodingError(encoding, "write");
          units += valueLength(value) * (1 + escape.length);
        }
        checkLength(
          units,
          2 * RECORD_UNITS,
          "Escaped CSV record (16 Mi UTF-16)",
        );
        yield row;
      }
    };
    await pipeline(
      Readable.from(checkedRows(), { objectMode: true }),
      stringifier,
      encoder,
      writeStream,
    );
    const syncHandle = await fs.promises.open(temporaryPath, "r+");
    try {
      await syncHandle.sync();
    } finally {
      await syncHandle.close();
    }
    if (previousStats)
      await fs.promises.chmod(temporaryPath, previousStats.mode);
    await replaceDelimitedFile(temporaryPath, filePath, beforeReplace);
    committed = true;
  } finally {
    await handle.close().catch(() => {});
    if (!committed)
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

async function replaceDelimitedFile(temporaryPath, filePath, beforeReplace) {
  let firstError;
  for (let attempt = 0; ; attempt++) {
    await beforeReplace?.();
    try {
      await fs.promises.rename(temporaryPath, filePath);
      return;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES", "EBUSY"].includes(error.code)
      )
        throw error;
      firstError ||= error;
      if (attempt === 4) throw firstError;
      // A Windows reader can temporarily hold the target against replacement.
      // Retrying this rename keeps the already accepted bytes and target intact.
      await delayReplacement(50);
    }
  }
}

module.exports = {
  INVALID_ENCODING,
  assertFileEncoding,
  decodeEscapes,
  detectDelimiter,
  detectRecordDelimiter,
  encodingFromBom,
  inspectDelimitedFile,
  readDelimitedFile,
  writeDelimitedFileAtomically,
};
