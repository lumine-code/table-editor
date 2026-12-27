const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Table Editor native history and presentation", () => {
  let Table, TableEditor, editors;

  function create(rows = [["b"], ["d"], ["a"], ["c"]]) {
    const table = new Table({
      columns: ["name"],
      rows: rows.map((row) => [...row]),
    });
    const editor = new TableEditor({ table });
    editors.push(editor);
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    table.initializeAfterSetup();
    return { table, editor, view };
  }

  beforeEach(async (t) => {
    editors = [];
    const shell = lumine.shell;
    for (const method of [
      "openPath",
      "openExternal",
      "openApplication",
      "showItemInFolder",
    ]) {
      t.mock.method(shell, method, () => {
        throw Error(`Unexpected shell ${method}`);
      });
    }
    t.mock.method(lumine.application, "openWindow", () => {
      throw Error("Unexpected window");
    });
    const pack = await lumine.packages.activatePackage("table-editor");
    Table = require(path.join(pack.path, "lib", "model/table"));
    TableEditor = require(path.join(pack.path, "lib", "model/table-editor"));
    window.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    for (const editor of editors) if (!editor.isDestroyed()) editor.destroy();
    await lumine.packages.deactivatePackage("table-editor");
  });

  it("restores the descending display order when undoing an applied sort", () => {
    const { table, editor, view } = create();
    editor.sortBy(0, -1);
    assert.deepEqual(editor.getScreenRows().flat(), ["d", "c", "b", "a"]);
    lumine.commands.dispatch(view, "table-editor:apply-sort");
    assert.deepEqual(table.getRows().flat(), ["d", "c", "b", "a"]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows().flat(), ["b", "d", "a", "c"]);
    assert.deepEqual(editor.getScreenRows().flat(), ["d", "c", "b", "a"]);
    lumine.commands.dispatch(view, "core:redo");
    assert.deepEqual(table.getRows().flat(), ["d", "c", "b", "a"]);
  });

  it("does not offer or dispatch mutations on a read-only grid", async () => {
    const { table, view } = create();
    view.setAttribute("read-only", "");
    for (const name of [
      "table-editor:insert-row-before",
      "table-editor:delete-column",
      "table-editor:move-row-down",
      "table-editor:apply-sort",
    ]) {
      assert.equal(lumine.commands.canDispatch(view, name), false, name);
      assert.equal(await lumine.commands.dispatch(view, name), null, name);
    }
    assert.equal(table.getRows().length, 4);
    assert.deepEqual(
      lumine.keymaps
        .findKeyBindings({ target: view, command: "core:cut" })
        .filter((binding) => binding.selector.startsWith("table-editor")),
      [],
    );
    assert.equal(
      lumine.commands.canDispatch(view, "table-editor:select-to-end-of-table"),
      true,
    );
    view.removeAttribute("read-only");
    assert.equal(
      lumine.commands.canDispatch(view, "table-editor:insert-row-before"),
      true,
    );
  });

  for (const kind of ["cell", "column"])
    it(`starts a reused ${kind} editor with empty undo and redo stacks`, () => {
      const { view } = create();
      const open = () =>
        kind === "cell" ? view.startCellEdit() : view.startColumnEdit();
      open();
      const text = view.editor.getText();
      view.editor.setText("discarded input");
      view.editor.undo();
      assert.equal(view.editor.getText(), text);
      view.stopEdit();
      open();
      view.editor.redo();
      assert.equal(view.editor.getText(), text);
      view.editor.undo();
      assert.equal(view.editor.getText(), text);
    });

  for (const kind of ["cell", "column"])
    it(`cancels a ${kind} edit when its table becomes read-only`, () => {
      const { table, view } = create();
      if (kind === "cell") view.startCellEdit();
      else view.startColumnEdit();
      const input = view.editorElement;
      view.editor.setText("uncommitted mutation");
      view.setAttribute("read-only", "");
      assert.equal(view.editing, false);
      assert.equal(view.contains(input), false);
      if (kind === "cell") view.confirmCellEdit();
      else view.confirmColumnEdit();
      assert.deepEqual(table.getRows().flat(), ["b", "d", "a", "c"]);
      assert.deepEqual(table.getColumns(), ["name"]);
    });

  it("does not register file checkout against a cell mini editor", () => {
    const { view } = create();
    view.startCellEdit();
    assert.equal(
      lumine.commands.canDispatch(
        view.editorElement,
        "editor:checkout-head-revision",
      ),
      false,
    );
  });

  it("restores row height overrides when undoing a nonzero model range deletion", () => {
    const { table, editor, view } = create();
    editor.setRowHeightAt(2, 70);
    editor.setRowHeightAt(3, 90);
    editor.removeRowsInRange([2, 4]);
    assert.deepEqual(table.getRows().flat(), ["b", "d"]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows().flat(), ["b", "d", "a", "c"]);
    assert.equal(editor.getRowHeightAt(2), 70);
    assert.equal(editor.getRowHeightAt(3), 90);
  });

  it("updates the visible column header through rename undo and redo", () => {
    const { table, editor, view } = create();
    editor.getScreenColumn(0).name = "changed";
    assert.deepEqual(table.getColumns(), ["changed"]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getColumns(), ["name"]);
    assert.equal(editor.getScreenColumn(0).name, "name");
    lumine.commands.dispatch(view, "core:redo");
    assert.deepEqual(table.getColumns(), ["changed"]);
    assert.equal(editor.getScreenColumn(0).name, "changed");
  });

  it("fits the selected visible row after sorting", () => {
    const { editor, view } = create([["z"], ["a\nb\nc"]]);
    editor.sortBy(0, 1);
    editor.setCursorAtScreenPosition([0, 0]);
    const expected = Math.max(
      editor.getMinimumRowHeight(),
      3 * view.gridAdapter.getFontMetrics().lineHeight + 6,
    );
    lumine.commands.dispatch(view, "table-editor:fit-row-to-content");
    assert.equal(editor.getScreenRowHeightAt(0), expected);
  });

  it("keeps ordinary ascending sort undo and selected row deletion consistent", () => {
    const { table, editor, view } = create();
    editor.sortBy(0, 1);
    lumine.commands.dispatch(view, "table-editor:apply-sort");
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(editor.getScreenRows().flat(), ["a", "b", "c", "d"]);
    editor.setSelectedRange([
      [0, 0],
      [1, 1],
    ]);
    lumine.commands.dispatch(view, "table-editor:delete-row");
    assert.deepEqual(table.getRows().flat(), ["b", "d", "c"]);
    lumine.commands.dispatch(view, "core:undo");
    assert.deepEqual(table.getRows().flat(), ["b", "d", "a", "c"]);
  });
});
