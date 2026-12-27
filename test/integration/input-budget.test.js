const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Table Editor complete input budgets", () => {
  let Table, TableEditor, models;
  beforeEach(async () => {
    models = [];
    const pack = await lumine.packages.activatePackage("table-editor");
    Table = require(path.join(pack.path, "lib", "model/table"));
    TableEditor = require(path.join(pack.path, "lib", "model/table-editor"));
  });
  afterEach(async () => {
    for (const model of models) model.destroy();
    await lumine.packages.deactivatePackage("table-editor");
  });
  function create() {
    const table = new Table({ columns: ["A", "B"], rows: [["keep", "other"]] });
    const editor = new TableEditor({ table });
    models.push(editor);
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    table.initializeAfterSetup();
    return { table, editor, view };
  }
  for (const kind of ["Cell", "Column"]) {
    it(`keeps an oversized ${kind.toLowerCase()} draft and checks metadata before reading`, (t) => {
      const { table, editor, view } = create();
      view[`start${kind}Edit`]();
      const limit = kind === "Cell" ? 1024 * 1024 : 65536;
      view.editor.setText("x".repeat(limit + 1));
      const reading = t.mock.method(view.editor, "getText", () => {
        throw new Error("Oversized draft read");
      });
      const before = editor.getCursorScreenPosition();
      lumine.commands.dispatch(
        view.editorElement,
        "table-editor:move-right-in-selection",
      );
      assert.equal(reading.mock.callCount(), 0);
      assert.equal(view.isEditing(), true);
      assert.equal(view.editor.getBuffer().getLength(), limit + 1);
      assert.deepEqual(editor.getCursorScreenPosition(), before);
      assert.deepEqual(table.getRows(), [["keep", "other"]]);
      reading.mock.restore();
      view.editor.setText("ż😀\r\nexact");
      view[`confirm${kind}Edit`]();
      assert.equal(view.isEditing(), false);
      if (kind === "Cell") assert.equal(table.getRows()[0][0], "ż😀\r\nexact");
      else assert.equal(editor.getScreenColumn(0).name, "ż😀\r\nexact");
    });
  }
  it("checks rectangle metadata before copying and never cuts after rejection", async (t) => {
    const { table, editor, view } = create();
    editor.getLastSelection().getRange().end.column = 10001;
    const reading = t.mock.method(editor.getLastSelection(), "getValue", () => {
      throw new Error("Oversized rectangle read");
    });
    const write = t.mock.method(lumine.clipboard, "write", () => {});
    assert.equal(await view.cutSelectedCells(), false);
    assert.equal(reading.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(table.getRows(), [["keep", "other"]]);
  });
  it("validates every pasted block before changing the first selection", async (t) => {
    const { table, editor, view } = create();
    editor.setSelectedRanges([
      [
        [0, 0],
        [1, 1],
      ],
      [
        [0, 1],
        [1, 2],
      ],
    ]);
    t.mock.method(lumine.clipboard, "readWithMetadata", () => ({
      text: "first",
      metadata: { values: [[["first"]], [["x".repeat(1024 * 1024 + 1)]]] },
    }));
    assert.equal(await view.pasteClipboard(), false);
    assert.deepEqual(table.getRows(), [["keep", "other"]]);
    assert.equal(table.isModified(), false);
  });
});
