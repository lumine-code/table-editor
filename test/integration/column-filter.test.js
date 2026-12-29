const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("Table Editor column filters", () => {
  let Table, TableEditor, editors, directory, fileItem;

  beforeEach(async () => {
    editors = [];

    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("table-editor");
    Table = require(path.join(pack.path, "lib", "model/table"));
    TableEditor = require(path.join(pack.path, "lib", "model/table-editor"));
  });

  afterEach(async () => {
    if (fileItem) {
      const pane = lumine.workspace.paneForItem(fileItem);
      if (pane) await pane.destroyItem(fileItem, true);
      else fileItem.destroy?.();
      fileItem = null;
    }
    for (const editor of editors) editor.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      fs.rmSync(path.join(directory, "filter.csv"), { force: true });
      fs.rmdirSync(directory);
      directory = null;
    }
  });

  function display(columns, rows) {
    const table = new Table({
      columns,
      rows: rows.map((row) => row.slice()),
    });
    table.initializeAfterSetup();
    const editor = new TableEditor({ table });
    editors.push(editor);
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    return { table, editor, view };
  }

  const rowsAt = (editor, column) =>
    editor.getScreenRows().map((row) => row[column]);

  const filterPanel = (view) =>
    view.querySelector("table-editor-column-filter");

  function choices(panel) {
    return [...panel.querySelectorAll(".column-filter-value input")];
  }

  function choice(panel, value) {
    return choices(panel).find((input) => input.value === value);
  }

  function count(panel, value) {
    const label = choice(panel, value)?.closest(".column-filter-value");
    const text = label?.querySelector(".column-filter-count")?.textContent;
    return Number(text?.replaceAll(",", ""));
  }

  async function openFilter(view, editor, column) {
    editor.setCursorAtScreenPosition([
      Math.max(0, editor.getCursorScreenPosition().row),
      column,
    ]);
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:filter-column",
    );
    await conditionPromise(() => filterPanel(view), "the column filter panel");
    return filterPanel(view);
  }

  async function toggle(panel, value) {
    await conditionPromise(
      () => choice(panel, value),
      `filter choice ${value}`,
    );
    choice(panel, value).click();
  }

  async function filter(view, editor, column, values) {
    const panel = await openFilter(view, editor, column);
    for (const value of values) await toggle(panel, value);
    panel.querySelector(".column-filter-apply").click();
    await conditionPromise(() => !filterPanel(view), "filter submission");
  }

  it("reveals screen rows after filtering and sorting and adds cursors on the same record", async () => {
    const { editor, view } = display(
      ["Group", "Value", "Other"],
      Array.from({ length: 240 }, (_, index) => [
        index < 120 ? "no" : "yes",
        index,
        index + 1,
      ]),
    );
    view.style.cssText = "width:640px;height:240px;position:absolute";
    editor.setColumnFilter(0, ["yes"]);
    await editor.sortBy(1, -1);
    await waitForFrames(() => view.grid.viewHeight > 0);
    const port = view.grid.scrollElement;
    view.goToCell([2, "Value"]);
    assert.equal(editor.getCursorScreenPosition().row, 1);
    assert.equal(editor.getCursorPosition().row, 238);
    assert.equal(port.scrollTop, 0);
    view.moveDown();
    assert.equal(editor.getCursorPosition().row, 237);
    assert.equal(port.scrollTop, 0);
    view.addCursorRightToLastSelection();
    assert.deepEqual(
      editor.getCursorScreenPositions().map((p) => p.toArray()),
      [
        [2, 1],
        [2, 2],
      ],
    );
    view.addCursorRightToLastSelection();
    assert.equal(editor.getCursors().length, 2);
    view.goToCell([120, 2]);
    assert.equal(editor.getCursorScreenPosition().row, 119);
    assert.ok(port.scrollTop > 0);
    assert.equal(view.grid.visibleRange().lastRow, 119);
    view.addCursorLeftToLastSelection();
    assert.deepEqual(
      editor.getCursorScreenPositions().map((p) => p.toArray()),
      [
        [119, 1],
        [119, 0],
      ],
    );
    view.addCursorBelowLastSelection();
    view.addCursorLeftToLastSelection();
    assert.equal(editor.getCursors().length, 2);
  });

  it("keeps the filter and value list scrollbars inside a short popover", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => [`item-${index}`]);
    const { editor, view } = display(["ID"], rows);
    const panel = await openFilter(view, editor, 0);
    panel.style.maxHeight = "170px";
    await toggle(panel, "item-0");
    await waitForFrames(
      () =>
        panel.querySelectorAll(".lumine-scrollbar.vertical.is-scrollable")
          .length === 2,
      { frames: 40, description: "the filter and value list scrollbars" },
    );

    const body = panel.querySelector(".column-filter-body");
    const list = panel.querySelector(".column-filter-values");
    assert.equal(panel.scrollHeight, panel.clientHeight);
    list.scrollTop = 100;
    const track = lumine.scrollbars.getVerticalTrack(body);
    const { left, width, bottom } = track.getBoundingClientRect();
    const clientX = left + width / 2;
    const clientY = bottom - 8;
    assert.equal(document.elementFromPoint(clientX, clientY), track);
    assert.equal(getComputedStyle(track).cursor, "default");
    for (const type of ["pointerdown", "pointerup"]) {
      track.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          clientX,
          clientY,
        }),
      );
    }
    assert.ok(body.scrollTop > 0);
    assert.equal(list.scrollTop, 100);
    const apply = panel.querySelector(".column-filter-apply");
    assert.ok(apply.getBoundingClientRect().bottom <= bottom);
    apply.click();
    assert.deepEqual(rowsAt(editor, 0), ["item-0"]);
  });

  it("combines columns, matches actual blanks and counts alternatives under the other filters", async () => {
    const rows = [
      ["keep", "zeta", "0"],
      ["drop", "alpha", "1"],
      ["keep", "", "2"],
      ["drop", "", "3"],
      ["keep", "alpha", "4"],
      ["other", " ", "5"],
      ["keep", "alpha", "6"],
      ["other", "alpha", "7"],
    ];
    const { editor, table, view } = display(["Group", "Status", "ID"], rows);

    await filter(view, editor, 0, ["keep", "other"]);
    assert.deepEqual(rowsAt(editor, 2), ["0", "2", "4", "5", "6", "7"]);
    const status = await openFilter(view, editor, 1);
    await conditionPromise(() => choice(status, ""), "the blank filter choice");
    assert.equal(count(status, ""), 1);
    assert.equal(count(status, " "), 1);
    assert.equal(count(status, "alpha"), 3);
    await toggle(status, "");
    status.querySelector(".column-filter-apply").click();
    await conditionPromise(() => editor.getScreenRowCount() === 1);
    assert.deepEqual(rowsAt(editor, 2), ["2"]);

    const group = await openFilter(view, editor, 0);
    await conditionPromise(() => choice(group, "other"));
    assert.equal(choice(group, "other").checked, true);
    assert.equal(count(group, "other"), 0);
    assert.equal(count(group, "keep"), 1);
    assert.equal(count(group, "drop"), 1);
    group.querySelector(".column-filter-reset").click();
    await conditionPromise(() => editor.getScreenRowCount() === 2);
    assert.deepEqual(rowsAt(editor, 2), ["2", "3"]);
    assert.equal(table.isModified(), false);
    assert.deepEqual(table.getRows(), rows);
  });

  it("copies and edits filtered screen rows and preserves the filter through undo and a newer revision", async (t) => {
    const { table, editor, view } = display(
      ["Group", "Value"],
      [
        ["yes", "first"],
        ["no", "hidden"],
        ["yes", "third"],
        ["no", "also hidden"],
      ],
    );
    const second = new TableEditor({ table });
    editors.push(second);
    const target = table.getRow(2);
    await filter(view, editor, 0, ["yes"]);
    assert.deepEqual(rowsAt(second, 1), [
      "first",
      "hidden",
      "third",
      "also hidden",
    ]);

    view.grid.startSelection({ zone: "body", row: 0, column: 1 });
    view.grid.extendSelection({ zone: "body", row: 1, column: 1 });
    const write = t.mock.method(lumine.clipboard, "write", async () => {});
    await lumine.commands.dispatch(view.grid.element, "core:copy");
    assert.equal(write.mock.calls.at(-1).arguments[0], "first\nthird");

    editor.setCursorAtScreenPosition([1, 1]);
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    assert.equal(view.editor.getText(), "third");
    view.editor.setText("edited");
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    assert.deepEqual(
      table.getRows().map((row) => row[1]),
      ["first", "hidden", "edited", "also hidden"],
    );
    assert.equal(editor.getScreenRow(1), target);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.deepEqual(rowsAt(editor, 1), ["first", "third"]);

    const draft = await openFilter(view, editor, 0);
    await toggle(draft, "yes");
    await toggle(draft, "no");
    second.setValueAtPosition([2, 0], "no");
    await conditionPromise(() => count(draft, "yes") === 1, "updated facets");
    assert.equal(count(draft, "no"), 3);
    assert.equal(choice(draft, "yes").checked, false);
    assert.equal(choice(draft, "no").checked, true);
    draft.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await conditionPromise(() => !filterPanel(view), "dismissal of the draft");

    second.setValueAtPosition([3, 0], "yes");
    await conditionPromise(() => editor.getScreenRow(1) === table.getRow(3));
    assert.deepEqual(rowsAt(editor, 1), ["first", "also hidden"]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.deepEqual(rowsAt(editor, 1), ["first"]);
    assert.equal(editor.getCursorScreenPosition().row, 0);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.equal(editor.getScreenRow(1), target);
  });

  it("deletes only selected source records even when their screen rows are adjacent", async () => {
    const { editor, table, view } = display(
      ["Group", "Value"],
      [
        ["yes", "first"],
        ["no", "hidden"],
        ["yes", "third"],
        ["no", "also hidden"],
      ],
    );
    const hidden = table.getRow(1);
    await filter(view, editor, 0, ["yes"]);
    view.grid.startSelection({ zone: "row", row: 0, column: 0 });
    view.grid.extendSelection({ zone: "row", row: 1, column: 0 });

    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:delete-row",
    );
    assert.deepEqual(table.getRows(), [
      ["no", "hidden"],
      ["no", "also hidden"],
    ]);
    assert.equal(table.getRow(0), hidden);
    assert.equal(editor.getScreenRowCount(), 0);
    assert.deepEqual(view.grid.normalizedSelections(), []);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.deepEqual(rowsAt(editor, 1), ["first", "third"]);
    assert.equal(table.getRow(1), hidden);
  });

  it("maps a multi-selection paste before edited values change the projection", async (t) => {
    const { editor, table, view } = display(
      ["Group"],
      [["yes"], ["hidden"], ["yes"], ["yes"]],
    );
    await filter(view, editor, 0, ["yes"]);
    editor.addCursorAtScreenPosition([2, 0]);
    t.mock.method(lumine.clipboard, "readWithMetadata", async () => ({
      text: "edited",
      metadata: { values: [[["edited"]]] },
    }));

    await lumine.commands.dispatch(view.grid.element, "core:paste");
    assert.deepEqual(table.getRows(), [
      ["edited"],
      ["hidden"],
      ["yes"],
      ["edited"],
    ]);
    assert.deepEqual(editor.getScreenRows(), [["yes"]]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.equal(editor.getScreenRowCount(), 3);
    assert.deepEqual(table.getRows(), [["yes"], ["hidden"], ["yes"], ["yes"]]);
  });

  it("keeps an open cell edit on its original records when a cursor loses its row", async () => {
    const { editor, table, view } = display(
      ["Group", "Value"],
      [
        ["yes", "first"],
        ["yes", "second"],
        ["yes", "third"],
        ["no", "fourth"],
      ],
    );
    await filter(view, editor, 0, ["yes"]);
    editor.setCursorAtScreenPosition([0, 1]);
    editor.addCursorAtScreenPosition([2, 1]);
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    view.editor.setText("edited");

    table.setValueAtPosition([0, 0], "no");
    assert.equal(view.isEditing(), true);
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    assert.deepEqual(
      table.getRows().map((row) => row[1]),
      ["first", "second", "edited", "fourth"],
    );
  });

  it("uses the context column and prevents typing into hidden rows when no value is selected", async () => {
    const rows = [
      ["yes", "first"],
      ["no", "second"],
    ];
    const { editor, table, view } = display(["Group", "Value"], rows);
    editor.setCursorAtScreenPosition([0, 1]);
    view.setContextMenuTarget({ zone: "column", row: 0, column: 0 });
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:filter-column",
      {
        columnHeader: true,
      },
    );
    const contextual = filterPanel(view);
    await toggle(contextual, "yes");
    contextual.querySelector(".column-filter-apply").click();
    await conditionPromise(() => editor.getScreenRowCount() === 1);
    assert.equal(editor.getCursorScreenPosition().column, 1);

    await filter(view, editor, 0, ["yes"]);
    assert.equal(editor.getScreenRowCount(), 0);
    view.grid.element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "x",
        bubbles: true,
      }),
    );
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    assert.equal(view.isEditing(), false);
    assert.deepEqual(table.getRows(), rows);
    assert.equal(table.isModified(), false);

    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    assert.deepEqual(editor.getScreenRows(), rows);
  });

  it("preserves the selected row while sorting and resetting the filtered display", async () => {
    const rows = [
      ["A", "delta"],
      ["B", "alpha"],
      ["A", "bravo"],
      ["B", "echo"],
      ["A", "charlie"],
    ];
    const { editor, table, view } = display(["Group", "Value"], rows);
    const row = table.getRow(2);
    editor.setCursorAtScreenPosition([2, 1]);
    await filter(view, editor, 0, ["A"]);
    assert.equal(
      editor.getScreenRow(editor.getCursorScreenPosition().row),
      row,
    );
    assert.equal(view.gridAdapter.rowLabel(1), 3);

    assert.equal(view.grid.requestSort(1, "cycle", "alt-click"), true);
    await conditionPromise(() => editor.getScreenRow(0) === row);
    assert.deepEqual(rowsAt(editor, 1), ["bravo", "charlie", "delta"]);
    assert.equal(
      editor.getScreenRow(editor.getCursorScreenPosition().row),
      row,
    );
    assert.equal(view.gridAdapter.rowLabel(0), 3);

    view.grid.startSelection({ zone: "body", row: 1, column: 1 });
    view.grid.extendSelection({ zone: "body", row: 0, column: 1 });
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    assert.deepEqual(rowsAt(editor, 1), [
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
    ]);
    assert.equal(
      editor.getScreenRow(editor.getCursorScreenPosition().row),
      row,
    );
    assert.deepEqual(editor.getSelectedRange().serialize(), [
      [1, 1],
      [3, 2],
    ]);
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    assert.deepEqual(table.getRows(), rows);
    assert.deepEqual(editor.getScreenRows(), rows);
    assert.equal(
      editor.getScreenRow(editor.getCursorScreenPosition().row),
      row,
    );
    assert.deepEqual(
      editor.getSelectedRanges().map((range) => range.serialize()),
      [
        [
          [4, 1],
          [5, 2],
        ],
        [
          [2, 1],
          [3, 2],
        ],
      ],
    );
    assert.equal(table.isModified(), false);
  });

  it("saves all records in source order from the workspace CSV opener", async () => {
    directory = fs.mkdtempSync(
      path.join(lumine.getConfigDirPath(), "table-filter-"),
    );
    const filePath = path.join(directory, "filter.csv");
    const original =
      "group;value\r\nkeep;delta\r\nhide;alpha\r\nkeep;bravo\r\n";
    fs.writeFileSync(filePath, original, "utf8");
    lumine.config.set("table-editor.showPreview", false);
    lumine.config.set("table-editor.delimitedText.header", true);
    lumine.config.set("table-editor.delimitedText.delimiter", "auto");
    lumine.config.set("table-editor.delimitedText.recordDelimiter", "auto");
    fileItem = await lumine.workspace.open(filePath, {
      opener: "table-editor",
    });
    const element = lumine.views.getView(fileItem);
    await conditionPromise(
      () => fileItem.editor && element.querySelector("table-editor")?.grid,
      "the workspace table",
    );
    const view = element.querySelector("table-editor");
    const editor = fileItem.editor;

    await filter(view, editor, 0, ["keep"]);
    view.grid.requestSort(1, "cycle", "alt-click");
    await conditionPromise(() => rowsAt(editor, 1)[0] === "bravo");
    assert.equal(fileItem.isModified(), false);
    await fileItem.save();
    assert.equal(fs.readFileSync(filePath, "utf8"), original);

    editor.setCursorAtScreenPosition([0, 1]);
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    assert.equal(view.editor.getText(), "bravo");
    view.editor.setText("charlie");
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    await fileItem.save();
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      "group;value\r\nkeep;delta\r\nhide;alpha\r\nkeep;charlie\r\n",
    );
    assert.deepEqual(rowsAt(editor, 1), ["charlie", "delta"]);
    assert.equal(fileItem.isModified(), false);
  });

  it("applies a sort to the entire document and copies filters as independent view state", async () => {
    const { editor, table, view } = display(
      ["Group", "Value"],
      [
        ["A", "delta"],
        ["B", "alpha"],
        ["A", "bravo"],
      ],
    );
    const original = table.getRows();
    await filter(view, editor, 0, ["A"]);
    editor.sortBy(1);

    const copy = editor.copy();
    editors.push(copy);
    assert.deepEqual(rowsAt(copy, 1), ["bravo", "delta"]);
    copy.resetColumnFilters();
    assert.deepEqual(rowsAt(copy, 1), ["alpha", "bravo", "delta"]);
    assert.deepEqual(rowsAt(editor, 1), ["bravo", "delta"]);

    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:apply-sort",
    );
    assert.deepEqual(table.getRows(), [original[1], original[2], original[0]]);
    assert.deepEqual(rowsAt(editor, 1), ["bravo", "delta"]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    assert.deepEqual(table.getRows(), original);
    assert.deepEqual(rowsAt(editor, 1), ["bravo", "delta"]);
  });

  it("bounds large filter searches and keeps them current when a pending sort is cleared", async () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => [
      `item-${String(index).padStart(5, "0")}`,
    ]);
    const { editor, table, view } = display(["ID"], rows);
    const panel = await openFilter(view, editor, 0);
    await conditionPromise(
      () => choices(panel).length,
      "the first filter page",
    );
    assert.ok(choices(panel).length <= 50);
    assert.equal(choice(panel, "item-19999"), undefined);
    const first = choices(panel)[0].value;
    panel.querySelector(".column-filter-next").click();
    await conditionPromise(() => choices(panel)[0]?.value !== first);
    assert.ok(choices(panel).length <= 50);

    const search = panel.querySelector(".column-filter-search");
    search.value = "item-19999";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await conditionPromise(
      () => choice(panel, "item-19999"),
      "a value beyond the current filter page",
    );
    assert.deepEqual(
      choices(panel).map((input) => input.value),
      ["item-19999"],
    );
    assert.equal(count(panel, "item-19999"), 1);
    await toggle(panel, "item-19999");

    const pendingSort = editor.sortBy(0, -1);
    assert.equal(pendingSort instanceof Promise, true);
    // Let the worker start before applying the filter and clearing its sort.
    await Promise.resolve();
    panel.querySelector(".column-filter-apply").click();
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    assert.equal(await pendingSort, false);
    await conditionPromise(() => editor.getScreenRowCount() === 1);
    assert.equal(editor.order, null);
    assert.equal(editor.getScreenRow(0), table.getRow(19_999));
    assert.equal(editor.getRowCount(), 20_000);

    assert.equal(await editor.sortBy(0, -1), true);
    assert.deepEqual(editor.getScreenRows(), [table.getRow(19_999)]);
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    assert.equal(editor.getScreenRowCount(), 20_000);
    assert.equal(editor.getScreenRow(0), table.getRow(19_999));
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    assert.equal(editor.getScreenRow(0), table.getRow(0));
    assert.equal(editor.getScreenRow(19_999), table.getRow(19_999));
  });
});
