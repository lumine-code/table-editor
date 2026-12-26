const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parse } = require("csv-parse/sync");

describe("Table Editor actual data boundaries", () => {
  let Table, TableEditor, models, directory, temporaryRoot;
  function model(rows, columns = ["A", "B"]) {
    const table = new Table({ columns, rows });
    const editor = new TableEditor({ table });
    models.push(editor);
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    table.initializeAfterSetup();
    return { table, editor, view };
  }
  async function openFile(filePath) {
    const item = lumine.deserializers.deserialize({
      deserializer: "table-editor/DelimitedTextEditor",
      version: 2,
      filePath,
    });
    models.push(item);
    await item.openTableEditor();
    return item;
  }
  async function moveFile(source, target, onReady) {
    const planned = { oldPath: source, newPath: target };
    const move = lumine.workspace.beginFileMove([planned]);
    let confirmed = [];
    try {
      await move.ready;
      onReady?.();
      fs.renameSync(source, target);
      confirmed = [planned];
    } finally {
      await move.complete(confirmed);
    }
  }
  beforeEach(async () => {
    models = [];
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "table-data-boundary-")),
    );
    await lumine.packages.activatePackage("table-editor");
    Table = require("../../lib/table");
    TableEditor = require("../../lib/table-editor");
    window.attachToDOM(lumine.views.getView(lumine.workspace));
  });
  afterEach(async () => {
    for (const item of models) if (!item.isDestroyed()) item.destroy();
    await lumine.packages.deactivatePackage("table-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(temporaryRoot, directory);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw Error("Unsafe scratch cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  it("keeps a readonly actual table unchanged on Delete", () => {
    const { table, view } = model([["keep", "value"]]);
    view.setAttribute("read-only", "");
    lumine.commands.dispatch(view, "core:delete");
    assert.deepEqual(table.getRows(), [["keep", "value"]]);
    assert.equal(table.isModified(), false);
  });
  it("copies newline, tab and quote cells as a rectangular spreadsheet text payload", (testContext) => {
    const rows = [
      ["one\ntwo", 'a"b'],
      ["one\ttwo", "plain"],
    ];
    const { editor, view } = model(rows.map((row) => [...row]));
    editor.setSelectedRange([
      [0, 0],
      [2, 2],
    ]);
    let copied;
    testContext.mock.method(
      lumine.clipboard,
      "write",
      (text) => (copied = text),
    );
    lumine.commands.dispatch(view, "core:copy");
    assert.deepEqual(parse(copied, { delimiter: "\t" }), rows);
  });
  it("deletes the originally selected separated rows in one undoable command", () => {
    const rows = Array.from({ length: 6 }, (_, index) => [
      String(index),
      "value",
    ]);
    const { table, editor, view } = model(rows.map((row) => [...row]));
    editor.setSelectedRanges([
      [
        [1, 0],
        [2, 2],
      ],
      [
        [3, 0],
        [4, 2],
      ],
    ]);
    lumine.commands.dispatch(view, "table-editor:delete-row");
    assert.deepEqual(table.getRows(), [rows[0], rows[2], rows[4], rows[5]]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows(), rows);
  });
  it("undoes sorted row deletion using numeric model indices", () => {
    const rows = Array.from({ length: 12 }, (_, index) => [
      String(index),
      "value",
    ]);
    const { table, editor, view } = model(rows.map((row) => [...row]));
    editor.sortBy((a, b) => {
      const rank = (row) =>
        row[0] === "2" ? -2 : row[0] === "10" ? -1 : Number(row[0]);
      return rank(a) - rank(b);
    });
    editor.setSelectedRange([
      [0, 0],
      [2, 2],
    ]);
    lumine.commands.dispatch(view, "table-editor:delete-row");
    assert.deepEqual(
      table.getRows(),
      rows.filter((_, index) => index !== 2 && index !== 10),
    );
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows(), rows);
  });
  it("keeps an edit made during an actual atomic save marked as unsaved", async (testContext) => {
    const filePath = path.join(directory, "save.csv");
    fs.writeFileSync(filePath, "initial,value\n");
    const item = await openFile(filePath);
    item.editor.setValueAtPosition([0, 0], "saved");
    const rename = fs.promises.rename.bind(fs.promises);
    let release, entered;
    const arrival = new Promise((resolve) => (entered = resolve));
    const held = new Promise((resolve) => (release = resolve));
    testContext.mock.method(fs.promises, "rename", async (...args) => {
      entered();
      await held;
      return rename(...args);
    });
    const saving = item.save();
    try {
      await arrival;
      item.editor.setValueAtPosition([0, 0], "unsaved");
    } finally {
      release();
      await saving;
    }
    assert.equal(fs.readFileSync(filePath, "utf8"), "saved,value\n");
    assert.equal(item.isModified(), true);
    assert.equal(item.getFileState(), "modified");
  });
  it("moves an open CSV after its atomic replacement, keeping later edits and undo", async (testContext) => {
    const source = path.join(directory, "source.csv");
    const target = path.join(directory, "moved.csv");
    const independentPath = path.join(directory, "independent.csv");
    fs.writeFileSync(source, "initial,value\n");
    fs.writeFileSync(independentPath, "separate,value\n");
    const item = await openFile(source);
    const independent = await openFile(independentPath);
    const document = item.document;
    const table = document.table;
    const rename = fs.promises.rename.bind(fs.promises);
    const replacement = Promise.withResolvers();
    const release = Promise.withResolvers();
    const order = [];
    testContext.mock.method(fs.promises, "rename", async (from, to) => {
      if (to === source) {
        replacement.resolve();
        await release.promise;
        order.push("replace");
      }
      return rename(from, to);
    });
    item.editor.setValueAtPosition([0, 0], "saved");
    const saving = item.save();
    let moving;
    try {
      await replacement.promise;
      item.editor.setValueAtPosition([0, 0], "unsaved");
      moving = moveFile(source, target, () => order.push("move"));
      independent.editor.setValueAtPosition([0, 0], "independent");
      await independent.save();
      assert.equal(
        fs.readFileSync(independentPath, "utf8"),
        "independent,value\n",
      );
    } finally {
      release.resolve();
      await Promise.all([saving, moving]);
    }
    assert.deepEqual(order, ["replace", "move"]);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "saved,value\n");
    assert.equal(item.getPath(), target);
    assert.equal(item.document, document);
    assert.equal(document.table, table);
    assert.equal(item.editor.getRows()[0][0], "unsaved");
    assert.equal(item.getFileState(), "modified");
    item.editor.undo();
    assert.equal(item.editor.getRows()[0][0], "saved");
    assert.equal(item.isModified(), false);
  });
  it("releases a blocked file move and permits retry after an atomic save fails", async (testContext) => {
    const source = path.join(directory, "source.csv");
    const target = path.join(directory, "moved.csv");
    fs.writeFileSync(source, "initial,value\n");
    const item = await openFile(source);
    const rename = fs.promises.rename.bind(fs.promises);
    const replacement = Promise.withResolvers();
    const release = Promise.withResolvers();
    const failure = Object.assign(new Error("Atomic replacement failed"), {
      code: "EIO",
    });
    let attempts = 0;
    testContext.mock.method(fs.promises, "rename", async (from, to) => {
      if (to === source && ++attempts === 1) {
        replacement.resolve();
        await release.promise;
        throw failure;
      }
      return rename(from, to);
    });
    item.editor.setValueAtPosition([0, 0], "saved");
    const saveFailure = assert.rejects(item.save(), (error) =>
      require("node:util").isDeepStrictEqual(error, failure),
    );
    const planned = { oldPath: source, newPath: target };
    const workspace = lumine.workspace;
    let moveFailure, busyFailure;
    try {
      await replacement.promise;
      moveFailure = assert.rejects(
        workspace.beginFileMove([planned]).ready,
        (error) => require("node:util").isDeepStrictEqual(error, failure),
      );
      busyFailure = assert.rejects(item.save(), {
        message: "Wait for the file move to finish before saving the table.",
      });
    } finally {
      release.resolve();
      await Promise.all([saveFailure, moveFailure, busyFailure]);
      await workspace.whenFileMovesSettled();
    }
    assert.deepEqual(fs.readdirSync(directory), ["source.csv"]);
    assert.equal(fs.readFileSync(source, "utf8"), "initial,value\n");
    assert.equal(item.isModified(), true);

    await item.save();
    await moveFile(source, target);
    assert.equal(item.getPath(), target);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "saved,value\n");
  });
  it("pastes through the actual Core asynchronous clipboard read contract", async (testContext) => {
    const { table, view } = model([["initial", "value"]]);
    testContext.mock.method(lumine.clipboard, "read", () =>
      Promise.resolve("pasted\tsecond"),
    );
    await lumine.commands.dispatch(view, "core:paste");
    assert.deepEqual(table.getRows(), [["pasted", "second"]]);
  });
  it("copies separated ranges with one native write and complete current Core metadata", async (testContext) => {
    const { editor, view } = model([
      ["one", "value"],
      ["two", "value"],
    ]);
    editor.setSelectedRanges([
      [
        [0, 0],
        [1, 1],
      ],
      [
        [1, 1],
        [2, 2],
      ],
    ]);
    testContext.mock.method(lumine.clipboard, "read", () =>
      Promise.resolve("unrelated"),
    );
    const write = testContext.mock.method(lumine.clipboard, "write", () =>
      Promise.resolve(),
    );
    await lumine.commands.dispatch(view, "core:copy");
    assert.equal(write.mock.callCount(), 1);
    assert.equal(write.mock.calls.at(-1).arguments[0], "one\nvalue");
    assert.deepEqual(write.mock.calls.at(-1).arguments[1].values, [
      [["one"]],
      [["value"]],
    ]);
  });
  it("parses quoted spreadsheet text without splitting cells and permits one undo", async (testContext) => {
    const { table, editor, view } = model([
      ["", ""],
      ["", ""],
    ]);
    editor.setSelectedRange([
      [0, 0],
      [2, 2],
    ]);
    testContext.mock.method(lumine.clipboard, "read", () =>
      Promise.resolve('"one\ntwo"\t"a""b"\n"one\ttwo"\tplain'),
    );
    await lumine.commands.dispatch(view, "core:paste");
    assert.deepEqual(table.getRows(), [
      ["one\ntwo", 'a"b'],
      ["one\ttwo", "plain"],
    ]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows(), [
      ["", ""],
      ["", ""],
    ]);
  });
  it("declines a pending clipboard read after the target selection changes", async (testContext) => {
    const { table, editor, view } = model([["one", "two"]]);
    let release;
    const pendingResponse = new Promise((resolve) => (release = resolve));
    testContext.mock.method(lumine.clipboard, "read", () => pendingResponse);
    const pasting = lumine.commands.dispatch(view, "core:paste");
    editor.setCursorAtScreenPosition([0, 1]);
    release("late");
    await pasting;
    assert.deepEqual(table.getRows(), [["one", "two"]]);
  });
  it("declines an accepted clipboard read if its actual view becomes readonly", async (testContext) => {
    const { table, view } = model([["one", "two"]]);
    let release;
    const pendingResponse = new Promise((resolve) => (release = resolve));
    testContext.mock.method(lumine.clipboard, "read", () => pendingResponse);
    const pasting = lumine.commands.dispatch(view, "core:paste");
    view.setAttribute("read-only", "");
    release("late");
    await pasting;
    assert.deepEqual(table.getRows(), [["one", "two"]]);
  });
  it("keeps separated column deletion tied to its original ranges", () => {
    const { table, editor, view } = model(
      [["a", "b", "c", "d", "e"]],
      ["A", "B", "C", "D", "E"],
    );
    editor.setSelectedRanges([
      [
        [0, 1],
        [1, 2],
      ],
      [
        [0, 3],
        [1, 4],
      ],
    ]);
    lumine.commands.dispatch(view, "table-editor:delete-column");
    assert.deepEqual(table.getRows(), [["a", "c", "e"]]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows(), [["a", "b", "c", "d", "e"]]);
  });
  it("keeps readonly movement and applied sorting from rewriting stored data", () => {
    const { table, editor, view } = model([
      ["b", "value"],
      ["a", "value"],
    ]);
    view.setAttribute("read-only", "");
    lumine.commands.dispatch(view, "table-editor:move-row-down");
    assert.deepEqual(table.getRows(), [
      ["b", "value"],
      ["a", "value"],
    ]);
    editor.sortBy(0);
    lumine.commands.dispatch(view, "table-editor:apply-sort");
    assert.deepEqual(table.getRows(), [
      ["b", "value"],
      ["a", "value"],
    ]);
  });
  it("finishes accepted save snapshots before moving a retired table", async (testContext) => {
    const filePath = path.join(directory, "queued.csv");
    const target = path.join(directory, "retired.csv");
    fs.writeFileSync(filePath, "initial,value\n");
    const item = await openFile(filePath);
    item.editor.setValueAtPosition([0, 0], "first");
    const rename = fs.promises.rename.bind(fs.promises);
    let release, entered;
    const arrival = new Promise((resolve) => (entered = resolve));
    const held = new Promise((resolve) => (release = resolve));
    let replacements = 0;
    const replacement = testContext.mock.method(
      fs.promises,
      "rename",
      async (...args) => {
        if (++replacements === 1) {
          entered();
          await held;
        }
        return rename(...args);
      },
    );
    const first = item.save();
    let second, moving;
    try {
      await arrival;
      item.editor.setValueAtPosition([0, 0], "second");
      second = item.save();
      await new Promise((resolve) =>
        require("node:timers").setTimeout(resolve, 30),
      );
      assert.equal(replacement.mock.callCount(), 1);
      const document = item.document;
      item.destroy();
      const reset = testContext.mock.method(document, "resetWatcher");
      moving = moveFile(filePath, target);
      release();
      await Promise.all([first, second, moving]);
      assert.equal(reset.mock.callCount(), 0);
      assert.equal(fs.existsSync(filePath), false);
      assert.equal(fs.readFileSync(target, "utf8"), "second,value\n");
    } finally {
      release();
      await Promise.all([first, second, moving]);
    }
  });
  it("waits for the actual Core memory clipboard flush before cutting its current cells", async (testContext) => {
    const { table, view } = model([["one", "two"]]);
    let release;
    const pendingResponse = new Promise((resolve) => (release = resolve));
    testContext.mock.method(lumine.clipboard, "write", () => pendingResponse);
    const cutting = lumine.commands.dispatch(view, "core:cut");
    assert.deepEqual(table.getRows(), [["one", "two"]]);
    release();
    await cutting;
    assert.deepEqual(table.getRows(), [[undefined, "two"]]);
  });
  it("preserves cells and reports a rejected native clipboard write", async (testContext) => {
    const { table, view } = model([["one", "two"]]);
    const failure = new Error("Owned clipboard write refused");
    const failed = Promise.reject(failure);
    failed.catch(() => {});
    testContext.mock.method(lumine.clipboard, "write", () => failed);
    const warning = testContext.mock.method(lumine.notifications, "addWarning");
    await lumine.commands.dispatch(view, "core:cut");
    assert.ok(
      warning.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "Table clipboard operation failed",
          {
            detail: failure.message,
            dismissable: true,
          },
        ]),
      ),
    );
    assert.deepEqual(table.getRows(), [["one", "two"]]);
  });
  it("does not cut a replacement selection after a pending native clipboard write", async (testContext) => {
    const { table, editor, view } = model([["one", "two"]]);
    let release;
    const pendingResponse = new Promise((resolve) => (release = resolve));
    testContext.mock.method(lumine.clipboard, "write", () => pendingResponse);
    const cutting = lumine.commands.dispatch(view, "core:cut");
    editor.setCursorAtScreenPosition([0, 1]);
    release();
    await cutting;
    assert.deepEqual(table.getRows(), [["one", "two"]]);
  });
});
