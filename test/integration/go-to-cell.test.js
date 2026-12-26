const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Table Editor Go To Cell", () => {
  let item, view, dialog;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("table-editor");
    const Table = require("../../lib/table");
    const TableEditor = require("../../lib/table-editor");
    item = new TableEditor({
      table: new Table({
        columns: ["name", "value"],
        rows: [
          ["one", 1],
          ["two", 2],
        ],
      }),
    });
    await lumine.workspace.open(item);
    view = lumine.views.getView(item);
    dialog = view.openGoToCellModal();
  });

  afterEach(async () => {
    dialog?.destroy();
    await dialog?.inputDialogHost.destroy();
    item?.destroy();
  });

  it("uses the shared mini input and navigates the captured table by column name", async (t) => {
    assert.equal(dialog.miniEditor.getText(), "");
    assert.equal(
      dialog.miniEditor.getPlaceholderText(),
      "Examples: 2:3, 2:name",
    );
    const navigate = t.mock.method(view, "goToCell");
    dialog.miniEditor.setText("2:value");
    lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    assert.deepEqual(
      navigate.mock.calls.map((call) => call.arguments),
      [[[2, "value"]]],
    );
    assert.equal(item.getCursorPosition().row, 1);
    assert.equal(item.getCursorPosition().column, 1);
    assert.equal(dialog.destroyed, true);
    await dialog.inputDialogHost.destroy();
    assert.equal(dialog.miniEditor.isDestroyed(), true);
  });

  it("keeps an oversized draft editable without reading it or moving the table", (t) => {
    dialog.miniEditor.setText("x".repeat(65537));
    const read = t.mock.method(dialog.miniEditor, "getText", () => {
      throw new Error("Oversized input read");
    });
    const navigate = t.mock.method(view, "goToCell", () => {});
    lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    assert.equal(read.mock.callCount(), 0);
    assert.equal(navigate.mock.callCount(), 0);
    assert.equal(dialog.inputDialogHost.isVisible(), true);
    read.mock.restore();
    dialog.miniEditor.setText("1:2");
    lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    assert.deepEqual(
      navigate.mock.calls.map((call) => call.arguments),
      [[[1, 2]]],
    );
  });

  it("destroys its shared input when cancelled or when the panel is destroyed", async () => {
    lumine.commands.dispatch(dialog.miniEditor.element, "core:cancel");
    assert.equal(dialog.destroyed, true);
    await dialog.inputDialogHost.destroy();
    assert.equal(dialog.miniEditor.isDestroyed(), true);
    dialog = view.openGoToCellModal();
    dialog.panel.destroy();
    await dialog.inputDialogHost.destroy();
    assert.equal(dialog.destroyed, true);
    assert.equal(dialog.miniEditor.isDestroyed(), true);
  });
});
