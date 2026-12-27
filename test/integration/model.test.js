const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Table = require("../../lib/model/table");
const DisplayTable = require("../../lib/model/display-table");
const TableEditor = require("../../lib/model/table-editor");
const DisplayColumn = require("../../lib/model/display-column");
const Range = require("../../lib/model/range");

describe("table-editor models", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("table-editor");
    lumine.config.set("table-editor.tableEditor.columnWidth", 100);
    lumine.config.set("table-editor.tableEditor.minimumColumnWidth", 40);
    lumine.config.set("table-editor.tableEditor.rowHeight", 20);
    lumine.config.set("table-editor.tableEditor.minimumRowHeight", 10);
  });

  function tableWithData() {
    const table = new Table({
      columns: ["name", "value"],
      rows: [
        ["beta", "2"],
        ["alpha", "1"],
      ],
    });
    table.initializeAfterSetup();
    return table;
  }

  it("uses the plain-text grammar for columns without a syntax override", () => {
    assert.equal(new DisplayColumn().grammarScope, "text.plain");
  });

  it("treats ranges as half-open rectangles", () => {
    const range = new Range([1, 2], [4, 6]);
    assert.equal(range.getRowCount(), 3);
    assert.equal(range.getColumnCount(), 4);
    assert.equal(range.containsPoint([1, 2]), true);
    assert.equal(range.containsPoint([4, 2]), false);
    assert.equal(
      range.map((row, column) => `${row}:${column}`).flat().length,
      12,
    );
  });

  it("groups a batch into one undoable revision", () => {
    const table = tableWithData();
    table.batchTransaction(() => {
      table.setValueAtPosition([0, 0], "first");
      table.setValueAtPosition([0, 1], "second");
    });
    assert.deepEqual(table.getRow(0), ["first", "second"]);
    assert.equal(table.undoStack.length, 1);
    table.undo();
    assert.deepEqual(table.getRow(0), ["beta", "2"]);
    table.redo();
    assert.deepEqual(table.getRow(0), ["first", "second"]);
    table.destroy();
  });

  it("keeps a divergent edit dirty after save and undo", async () => {
    const table = tableWithData();
    table.setSaveHandler(async () => {});
    table.setValueAtPosition([0, 1], "saved");
    await table.save();
    assert.equal(table.isModified(), false);
    table.undo();
    assert.equal(table.isModified(), true);
    table.setValueAtPosition([0, 1], "different");
    assert.equal(table.isModified(), true);
    assert.notEqual(table.currentRevision, table.savedRevision);
    table.destroy();
  });

  it("undoes row and column structure without losing cell values", () => {
    const table = tableWithData();
    table.addColumnAt(1, "middle");
    table.setValueAtPosition([0, 1], "kept");
    table.addRowAt(1, ["new", "cell", "3"]);
    assert.equal(table.getColumnCount(), 3);
    assert.equal(table.getRowCount(), 3);
    table.undo();
    table.undo();
    table.undo();
    assert.deepEqual(table.getColumns(), ["name", "value"]);
    assert.deepEqual(table.getRows(), [
      ["beta", "2"],
      ["alpha", "1"],
    ]);
    table.destroy();
  });

  it("keeps display sort and layout independent between editors", () => {
    const table = tableWithData();
    const first = new TableEditor({ table });
    const second = new TableEditor({ table });
    first.sortBy(0, 1);
    first.setScreenColumnWidthAt(0, 240);
    assert.equal(first.getScreenRow(0)[0], "alpha");
    assert.deepEqual(
      first.getScreenRows().map((row) => row[0]),
      ["alpha", "beta"],
    );
    assert.equal(second.getScreenRow(0)[0], "beta");
    assert.equal(first.getScreenColumnWidthAt(0), 240);
    assert.equal(second.getScreenColumnWidthAt(0), 100);
    first.destroy();
    second.destroy();
  });

  it("limits standalone table editors to the workspace center", () => {
    const editor = new TableEditor({ table: tableWithData() });
    assert.equal(editor.getDefaultLocation(), "center");
    assert.deepEqual(editor.getAllowedLocations(), ["center"]);
    editor.destroy();
  });

  it("destroys linked cursors and selections exactly once", () => {
    const editor = new TableEditor({ table: tableWithData() });
    editor.addCursorAtScreenPosition([1, 1]);
    const cursors = editor.getCursors().slice();
    const selections = editor.getSelections().slice();
    const removedCursors = [];
    const removedSelections = [];
    editor.onDidRemoveCursor(({ cursor }) => removedCursors.push(cursor));
    editor.onDidRemoveSelection(({ selection }) =>
      removedSelections.push(selection),
    );

    selections[0].destroy();
    selections[0].destroy();
    assert.equal(cursors[0].isDestroyed(), true);
    assert.equal(selections[0].isDestroyed(), true);
    assert.deepEqual(removedCursors, [cursors[0]]);
    assert.deepEqual(removedSelections, [selections[0]]);

    editor.destroy();
    assert.equal(
      cursors.every((cursor) => cursor.isDestroyed()),
      true,
    );
    assert.equal(
      selections.every((selection) => selection.isDestroyed()),
      true,
    );
  });

  it("keeps 50,000-row layout and hit-testing within linear setup bounds", () => {
    const rows = Array.from({ length: 50_000 }, (_, row) => [
      String(row),
      String(50_000 - row),
    ]);
    const table = new Table({ columns: ["left", "right"], rows });
    const setupStart = performance.now();
    const display = new DisplayTable({ table });
    const setupMs = performance.now() - setupStart;
    assert.ok(setupMs < 250);
    assert.equal(
      display.getScreenRowIndexAtPixelPosition(25_000 * 20 + 1),
      25_000,
    );

    const resizeStart = performance.now();
    display.setRowHeightAt(25_000, 36);
    assert.ok(performance.now() - resizeStart < 25);
    assert.equal(display.getScreenRowOffsetAt(25_001), 25_000 * 20 + 36);
    display.destroy();
    table.destroy();
  });

  it("maps custom stable sorts without searching the sorted rows repeatedly", () => {
    const table = new Table({
      columns: ["group", "value"],
      rows: [
        ["b", "first"],
        ["a", "second"],
        ["b", "third"],
      ],
    });
    const display = new DisplayTable({ table });
    display.sortBy((left, right) => left[0].localeCompare(right[0]));
    assert.deepEqual(display.getScreenRows(), [
      ["a", "second"],
      ["b", "first"],
      ["b", "third"],
    ]);
    assert.deepEqual(
      [0, 1, 2].map((row) => display.screenRowToModelRow(row)),
      [1, 0, 2],
    );
    display.destroy();
    table.destroy();
  });

  it("destroys each display model when its editor closes", () => {
    const table = tableWithData();
    const editor = new TableEditor({ table });
    const display = editor.displayTable;
    editor.destroy();
    assert.equal(display.isDestroyed(), true);
    assert.equal(table.isDestroyed(), true);
  });

  it("supports rectangular clipboard paste and structural editor commands", () => {
    const table = tableWithData();
    const editor = new TableEditor({ table });
    editor.setSelectedRange(new Range([0, 0], [2, 2]));
    lumine.clipboard.write("x\ty\nu\tv");
    editor.pasteClipboard();
    assert.deepEqual(table.getRows(), [
      ["x", "y"],
      ["u", "v"],
    ]);
    editor.setCursorAtScreenPosition([0, 0]);
    editor.insertRowAfter();
    editor.insertColumnAfter();
    assert.equal(table.getRowCount(), 3);
    assert.equal(table.getColumnCount(), 3);
    editor.destroy();
  });

  it("serializes models under namespaced versioned keys", () => {
    const table = tableWithData();
    const display = new DisplayTable({ table });
    const editor = new TableEditor({ table, displayTable: display });
    assert.equal(table.serialize().deserializer, "table-editor/Table");
    assert.equal(display.serialize().deserializer, "table-editor/DisplayTable");
    assert.equal(editor.serialize().deserializer, "table-editor/TableEditor");
    assert.equal(editor.serialize().version, 2);
    editor.destroy();
  });
});
