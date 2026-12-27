const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Table Editor window presentation", () => {
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("table-editor");
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });
  it("retains its grid and shared table while rebinding drawing and the cell picker", async () => {
    const Table = require("../../lib/model/table");
    const TableEditor = require("../../lib/model/table-editor");
    const workspace = lumine.workspace;
    const table = new Table({ columns: ["value"], rows: [["one"], ["two"]] });
    const item = new TableEditor({ table });
    await workspace.open(item);
    const view = lumine.views.getView(item);
    const grid = view.grid;
    const extra = await workspace.detachItem(item);
    assert.equal(view.grid, grid);
    assert.equal(item.getPaneItemDocument(), table);
    assert.equal(grid.presentationWindow, extra.getDocument().defaultView);
    const dialog = view.openGoToCellModal();
    assert.equal(dialog.ownerDocument, extra.getDocument());
    assert.equal(extra.getElement().contains(dialog), true);
    dialog.destroy();
    const copy = item.copy();
    assert.equal(copy.getPaneItemDocument(), item.getPaneItemDocument());
    table.setValueAtPosition([0, 0], "edited");
    assert.equal(copy.getValueAtPosition([0, 0]), "edited");
    assert.equal(item.shouldPromptToSave({ lastView: false }), false);
    copy.destroy();
    await workspace.attachWindow(extra);
    assert.equal(view.grid, grid);
    assert.equal(
      grid.presentationWindow,
      workspace.getMainWindow().getDocument().defaultView,
    );
  });
});
