const fs = require("node:fs");
const path = require("node:path");

describe("Table Editor column filters", () => {
  let Table, TableEditor, editors, directory, fileItem;

  beforeEach(async () => {
    editors = [];
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("table-editor");
    Table = require(path.join(pack.path, "lib", "table"));
    TableEditor = require(path.join(pack.path, "lib", "table-editor"));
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
    jasmine.attachToDOM(view);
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
    expect(panel.scrollHeight).toBe(panel.clientHeight);
    list.scrollTop = 100;
    const track = lumine.scrollbars.getVerticalTrack(body);
    const { left, width, bottom } = track.getBoundingClientRect();
    const clientX = left + width / 2;
    const clientY = bottom - 8;
    expect(document.elementFromPoint(clientX, clientY)).toBe(track);
    expect(getComputedStyle(track).cursor).toBe("default");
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
    expect(body.scrollTop).toBeGreaterThan(0);
    expect(list.scrollTop).toBe(100);
    const apply = panel.querySelector(".column-filter-apply");
    expect(apply.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom);
    apply.click();
    expect(rowsAt(editor, 0)).toEqual(["item-0"]);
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
    expect(rowsAt(editor, 2)).toEqual(["0", "2", "4", "5", "6", "7"]);
    const status = await openFilter(view, editor, 1);
    await conditionPromise(() => choice(status, ""), "the blank filter choice");
    expect(count(status, "")).toBe(1);
    expect(count(status, " ")).toBe(1);
    expect(count(status, "alpha")).toBe(3);
    await toggle(status, "");
    status.querySelector(".column-filter-apply").click();
    await conditionPromise(() => editor.getScreenRowCount() === 1);
    expect(rowsAt(editor, 2)).toEqual(["2"]);

    const group = await openFilter(view, editor, 0);
    await conditionPromise(() => choice(group, "other"));
    expect(choice(group, "other").checked).toBe(true);
    expect(count(group, "other")).toBe(0);
    expect(count(group, "keep")).toBe(1);
    expect(count(group, "drop")).toBe(1);
    group.querySelector(".column-filter-reset").click();
    await conditionPromise(() => editor.getScreenRowCount() === 2);
    expect(rowsAt(editor, 2)).toEqual(["2", "3"]);
    expect(table.isModified()).toBe(false);
    expect(table.getRows()).toEqual(rows);
  });

  it("copies and edits filtered screen rows and preserves the filter through undo and a newer revision", async () => {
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
    expect(rowsAt(second, 1)).toEqual([
      "first",
      "hidden",
      "third",
      "also hidden",
    ]);

    view.grid.startSelection({ zone: "body", row: 0, column: 1 });
    view.grid.extendSelection({ zone: "body", row: 1, column: 1 });
    const write = spyOn(lumine.clipboard, "write").and.resolveTo();
    await lumine.commands.dispatch(view.grid.element, "core:copy");
    expect(write.calls.mostRecent().args[0]).toBe("first\nthird");

    editor.setCursorAtScreenPosition([1, 1]);
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    expect(view.editor.getText()).toBe("third");
    view.editor.setText("edited");
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    expect(table.getRows().map((row) => row[1])).toEqual([
      "first",
      "hidden",
      "edited",
      "also hidden",
    ]);
    expect(editor.getScreenRow(1)).toBe(target);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(rowsAt(editor, 1)).toEqual(["first", "third"]);

    const draft = await openFilter(view, editor, 0);
    await toggle(draft, "yes");
    await toggle(draft, "no");
    second.setValueAtPosition([2, 0], "no");
    await conditionPromise(() => count(draft, "yes") === 1, "updated facets");
    expect(count(draft, "no")).toBe(3);
    expect(choice(draft, "yes").checked).toBe(false);
    expect(choice(draft, "no").checked).toBe(true);
    draft.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await conditionPromise(() => !filterPanel(view), "dismissal of the draft");

    second.setValueAtPosition([3, 0], "yes");
    await conditionPromise(() => editor.getScreenRow(1) === table.getRow(3));
    expect(rowsAt(editor, 1)).toEqual(["first", "also hidden"]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(rowsAt(editor, 1)).toEqual(["first"]);
    expect(editor.getCursorScreenPosition().row).toBe(0);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(editor.getScreenRow(1)).toBe(target);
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
    expect(table.getRows()).toEqual([
      ["no", "hidden"],
      ["no", "also hidden"],
    ]);
    expect(table.getRow(0)).toBe(hidden);
    expect(editor.getScreenRowCount()).toBe(0);
    expect(view.grid.normalizedSelections()).toEqual([]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(rowsAt(editor, 1)).toEqual(["first", "third"]);
    expect(table.getRow(1)).toBe(hidden);
  });

  it("maps a multi-selection paste before edited values change the projection", async () => {
    const { editor, table, view } = display(
      ["Group"],
      [["yes"], ["hidden"], ["yes"], ["yes"]],
    );
    await filter(view, editor, 0, ["yes"]);
    editor.addCursorAtScreenPosition([2, 0]);
    spyOn(lumine.clipboard, "readWithMetadata").and.resolveTo({
      text: "edited",
      metadata: { values: [[["edited"]]] },
    });

    await lumine.commands.dispatch(view.grid.element, "core:paste");
    expect(table.getRows()).toEqual([
      ["edited"],
      ["hidden"],
      ["yes"],
      ["edited"],
    ]);
    expect(editor.getScreenRows()).toEqual([["yes"]]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(editor.getScreenRowCount()).toBe(3);
    expect(table.getRows()).toEqual([["yes"], ["hidden"], ["yes"], ["yes"]]);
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
    expect(view.isEditing()).toBe(true);
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    expect(table.getRows().map((row) => row[1])).toEqual([
      "first",
      "second",
      "edited",
      "fourth",
    ]);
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
    expect(editor.getCursorScreenPosition().column).toBe(1);

    await filter(view, editor, 0, ["yes"]);
    expect(editor.getScreenRowCount()).toBe(0);
    view.grid.element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "x",
        bubbles: true,
      }),
    );
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    expect(view.isEditing()).toBe(false);
    expect(table.getRows()).toEqual(rows);
    expect(table.isModified()).toBe(false);

    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    expect(editor.getScreenRows()).toEqual(rows);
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
    expect(editor.getScreenRow(editor.getCursorScreenPosition().row)).toBe(row);
    expect(view.gridAdapter.rowLabel(1)).toBe(3);

    expect(view.grid.requestSort(1, "cycle", "alt-click")).toBe(true);
    await conditionPromise(() => editor.getScreenRow(0) === row);
    expect(rowsAt(editor, 1)).toEqual(["bravo", "charlie", "delta"]);
    expect(editor.getScreenRow(editor.getCursorScreenPosition().row)).toBe(row);
    expect(view.gridAdapter.rowLabel(0)).toBe(3);

    view.grid.startSelection({ zone: "body", row: 1, column: 1 });
    view.grid.extendSelection({ zone: "body", row: 0, column: 1 });
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    expect(rowsAt(editor, 1)).toEqual([
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
    ]);
    expect(editor.getScreenRow(editor.getCursorScreenPosition().row)).toBe(row);
    expect(editor.getSelectedRange().serialize()).toEqual([
      [1, 1],
      [3, 2],
    ]);
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    expect(table.getRows()).toEqual(rows);
    expect(editor.getScreenRows()).toEqual(rows);
    expect(editor.getScreenRow(editor.getCursorScreenPosition().row)).toBe(row);
    expect(
      editor.getSelectedRanges().map((range) => range.serialize()),
    ).toEqual([
      [
        [4, 1],
        [5, 2],
      ],
      [
        [2, 1],
        [3, 2],
      ],
    ]);
    expect(table.isModified()).toBe(false);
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
    expect(fileItem.isModified()).toBe(false);
    await fileItem.save();
    expect(fs.readFileSync(filePath, "utf8")).toBe(original);

    editor.setCursorAtScreenPosition([0, 1]);
    await lumine.commands.dispatch(view.grid.element, "core:confirm");
    expect(view.editor.getText()).toBe("bravo");
    view.editor.setText("charlie");
    await lumine.commands.dispatch(view.editorElement, "core:confirm");
    await fileItem.save();
    expect(fs.readFileSync(filePath, "utf8")).toBe(
      "group;value\r\nkeep;delta\r\nhide;alpha\r\nkeep;charlie\r\n",
    );
    expect(rowsAt(editor, 1)).toEqual(["charlie", "delta"]);
    expect(fileItem.isModified()).toBe(false);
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
    expect(rowsAt(copy, 1)).toEqual(["bravo", "delta"]);
    copy.resetColumnFilters();
    expect(rowsAt(copy, 1)).toEqual(["alpha", "bravo", "delta"]);
    expect(rowsAt(editor, 1)).toEqual(["bravo", "delta"]);

    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:apply-sort",
    );
    expect(table.getRows()).toEqual([original[1], original[2], original[0]]);
    expect(rowsAt(editor, 1)).toEqual(["bravo", "delta"]);
    await lumine.commands.dispatch(view.grid.element, "core:undo");
    expect(table.getRows()).toEqual(original);
    expect(rowsAt(editor, 1)).toEqual(["bravo", "delta"]);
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
    expect(choices(panel).length).toBeLessThanOrEqual(50);
    expect(choice(panel, "item-19999")).toBeUndefined();
    const first = choices(panel)[0].value;
    panel.querySelector(".column-filter-next").click();
    await conditionPromise(() => choices(panel)[0]?.value !== first);
    expect(choices(panel).length).toBeLessThanOrEqual(50);

    const search = panel.querySelector(".column-filter-search");
    search.value = "item-19999";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await conditionPromise(
      () => choice(panel, "item-19999"),
      "a value beyond the current filter page",
    );
    expect(choices(panel).map((input) => input.value)).toEqual(["item-19999"]);
    expect(count(panel, "item-19999")).toBe(1);
    await toggle(panel, "item-19999");

    const pendingSort = editor.sortBy(0, -1);
    expect(pendingSort).toEqual(jasmine.any(Promise));
    // Let the worker start before applying the filter and clearing its sort.
    await Promise.resolve();
    panel.querySelector(".column-filter-apply").click();
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    expect(await pendingSort).toBe(false);
    await conditionPromise(() => editor.getScreenRowCount() === 1);
    expect(editor.order).toBeNull();
    expect(editor.getScreenRow(0)).toBe(table.getRow(19_999));
    expect(editor.getRowCount()).toBe(20_000);

    expect(await editor.sortBy(0, -1)).toBe(true);
    expect(editor.getScreenRows()).toEqual([table.getRow(19_999)]);
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-filters",
    );
    expect(editor.getScreenRowCount()).toBe(20_000);
    expect(editor.getScreenRow(0)).toBe(table.getRow(19_999));
    await lumine.commands.dispatch(
      view.grid.element,
      "table-editor:clear-sort",
    );
    expect(editor.getScreenRow(0)).toBe(table.getRow(0));
    expect(editor.getScreenRow(19_999)).toBe(table.getRow(19_999));
  });
});
