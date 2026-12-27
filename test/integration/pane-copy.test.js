const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("table pane copies", () => {
  let Table, TableEditor, items;

  beforeEach(async () => {
    items = [];
    await lumine.packages.activatePackage("table-editor");
    Table = require("../../lib/model/table");
    TableEditor = require("../../lib/model/table-editor");
  });

  afterEach(() => {
    for (const item of items) if (!item.isDestroyed()) item.destroy();
  });

  it("copies standalone presentation and selections while retaining shared writable data", () => {
    const table = new Table({ columns: ["value"], rows: [["b"], ["a"]] });
    table.initializeAfterSetup();
    const original = new TableEditor({ table });
    items.push(original);
    original.sortBy(0, -1);
    original.setScreenColumnWidthAt(0, 270);
    original.setRowHeightAt(1, 65);
    original.setCursorAtScreenPosition([1, 0]);
    const copy = original.copy();
    items.push(copy);
    assert.equal(copy.table, table);
    assert.notEqual(copy.displayTable, original.displayTable);
    assert.equal(copy.order, original.order);
    assert.equal(copy.direction, original.direction);
    assert.equal(copy.getScreenColumnWidthAt(0), 270);
    assert.equal(copy.getRowHeightAt(1), 65);
    assert.deepEqual(
      copy.getCursorScreenPosition(),
      original.getCursorScreenPosition(),
    );
    assert.notEqual(copy.getLastCursor(), original.getLastCursor());
    assert.notEqual(lumine.views.getView(copy), lumine.views.getView(original));
    copy.setScreenColumnWidthAt(0, 310);
    assert.equal(original.getScreenColumnWidthAt(0), 270);
    original.destroy();
    assert.notEqual(table.isDestroyed(), true);
    copy.setValueAtPosition([0, 0], "changed");
    assert.equal(table.getRows()[0][0], "changed");
  });

  it("rejects an aborted copy before retaining resources", () => {
    const original = new TableEditor();
    items.push(original);
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => original.copy({ signal: controller.signal }));
  });
});
