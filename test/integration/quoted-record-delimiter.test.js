const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Every package activation in this full suite runs with the OS launchers blocked.
beforeEach((t) => {
  for (const name of [
    "openExternal",
    "openPath",
    "showItemInFolder",
    "openApplication",
  ])
    t.mock.method(lumine.shell, name, async () => {});
  t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Quoted record delimiter detection", () => {
  let scratch, parent, item;

  beforeEach(async () => {
    item = null;
    parent = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(parent, "table-records-")),
    );
    await lumine.packages.activatePackage("table-editor");
  });

  afterEach(async () => {
    item?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (scratch && fs.existsSync(scratch)) {
      const current = fs.realpathSync.native(scratch);
      const relative = path.relative(parent, current);
      if (
        current !== scratch ||
        !relative ||
        relative.startsWith("..") ||
        path.isAbsolute(relative)
      )
        throw new Error("Refusing cleanup outside the owned record fixture");
      fs.rmSync(current, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  async function openTable(text, options = {}) {
    const filePath = path.join(scratch, "records.csv");
    fs.writeFileSync(filePath, text, "utf8");
    item = lumine.deserializers.deserialize({
      deserializer: "table-editor/DelimitedTextEditor",
      version: 2,
      filePath,
      options: {
        delimiter: ",",
        recordDelimiter: "auto",
        header: true,
        encoding: "utf8",
        ...options,
      },
    });
    const editor = await item.openTableEditor();
    assert.notEqual(editor, null);
    return { editor, filePath };
  }

  it("keeps LF records when a quoted cell contains CRLF", async () => {
    const text = 'name,note\nAda,"one\r\ntwo"\nBob,plain\n';
    const { editor, filePath } = await openTable(text);
    if (!editor) return;
    assert.deepEqual(editor.getRows(), [
      ["Ada", "one\r\ntwo"],
      ["Bob", "plain"],
    ]);
    assert.equal(item.document.metadata.recordDelimiter, "\n");
    await item.save();
    assert.equal(fs.readFileSync(filePath, "utf8"), text);
  });

  it("keeps CR records when a quoted cell contains LF", async () => {
    const text = 'name,note\rAda,"one\ntwo"\rBob,plain\r';
    const { editor, filePath } = await openTable(text);
    if (!editor) return;
    assert.deepEqual(editor.getRows(), [
      ["Ada", "one\ntwo"],
      ["Bob", "plain"],
    ]);
    assert.equal(item.document.metadata.recordDelimiter, "\r");
    await item.save();
    // LF is not this file's record delimiter, so the serializer may drop quotes.
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      "name,note\rAda,one\ntwo\rBob,plain\r",
    );
  });

  it("preserves ordinary CRLF records and explicit LF settings", async () => {
    for (const [text, options, expected] of [
      ["name,note\r\nAda,ordinary\r\n", {}, "\r\n"],
      ['name,note\nAda,"one\r\ntwo"\n', { recordDelimiter: "\\n" }, "\n"],
    ]) {
      item?.destroy();
      item = null;
      await lumine.fileWatchClient.settlePendingTeardown();
      const { editor, filePath } = await openTable(text, options);
      if (!editor) continue;
      assert.equal(editor.getRowCount(), 1);
      assert.equal(item.document.metadata.recordDelimiter, expected);
      await item.save();
      assert.equal(fs.readFileSync(filePath, "utf8"), text);
    }
  });

  if (process.platform === "win32")
    it("finishes an atomic save with a temporary reader lock while the UI clock is paused", async (t) => {
      const text = "name,note\r\nAda,ordinary\r\n";
      const { editor, filePath } = await openTable(text);
      assert.equal(editor.getRowCount(), 1);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let uiTimerFired = false;
      window.setTimeout(() => {
        uiTimerFired = true;
      }, 0);
      const rename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      t.mock.method(fs.promises, "rename", async (...args) => {
        if (++attempts === 1)
          throw Object.assign(new Error("Temporary reader lock"), {
            code: "EPERM",
          });
        return rename(...args);
      });
      await item.save();
      assert.ok(attempts > 1);
      assert.equal(uiTimerFired, false);
      assert.equal(fs.readFileSync(filePath, "utf8"), text);
      assert.equal(item.getFileState(), "unmodified");
    });

  it("ignores escaped quotes and embedded newlines before the first record separator", async () => {
    for (const [text, options, firstCell] of [
      ['"one""\r\ntwo",1\nplain,2\n', {}, 'one"\r\ntwo'],
      [
        "'one\\'\r\ntwo',1\nplain,2\n",
        { quote: "'", escape: "\\" },
        "one'\r\ntwo",
      ],
    ]) {
      item?.destroy();
      item = null;
      await lumine.fileWatchClient.settlePendingTeardown();
      const { editor, filePath } = await openTable(text, {
        ...options,
        header: false,
      });
      if (!editor) continue;
      assert.deepEqual(editor.getRows(), [
        [firstCell, "1"],
        ["plain", "2"],
      ]);
      assert.equal(item.document.metadata.recordDelimiter, "\n");
      await item.save();
      assert.equal(fs.readFileSync(filePath, "utf8"), text);
    }
  });
});
