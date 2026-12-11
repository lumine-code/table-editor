"use strict";

const path = require("node:path");

const keys = [
  "v20",
  "v2",
  "é2",
  "e\u03012",
  "V10",
  "v10",
  "v02",
  "ą",
  9,
  null,
  undefined,
  { toString: () => "v3" },
];
const collator = new Intl.Collator("en-US", { numeric: true });

function sortedRows(rows, direction) {
  return rows
    .slice()
    .sort((left, right) => collator.compare(left[0], right[0]) * direction);
}

describe("Table Editor display sorting", () => {
  let Table, TableEditor, editors;

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("table-editor");
    Table = require(path.join(pack.path, "lib", "table"));
    TableEditor = require(path.join(pack.path, "lib", "table-editor"));
    editors = [];
  });

  afterEach(() => {
    for (const editor of editors) editor.destroy();
  });

  function create(rowCount = 25_000) {
    const rows = Array.from({ length: rowCount }, (_, index) => [
      keys[index % keys.length],
      index,
    ]);
    const table = new Table({ columns: ["key", "id"], rows });
    const editor = new TableEditor({ table });
    editors.push(editor);
    table.initializeAfterSetup();
    return { table, editor };
  }

  function rowIds(rows) {
    return rows.map((row) => row[1]);
  }

  function observeWorkers(onCreate) {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium DOM Worker.
    const NativeWorker = window.Worker;
    const workers = [];
    spyOn(window, "Worker").and.callFake(function (...args) {
      const worker = new NativeWorker(...args);
      spyOn(worker, "terminate").and.callThrough();
      workers.push(worker);
      onCreate?.(worker);
      return worker;
    });
    return workers;
  }

  async function waitForOrder(editor, expected) {
    await conditionPromise(
      () =>
        editor.getScreenRow(0) === expected[0] &&
        editor.getScreenRow(1) === expected[1],
      "the sorted row order to publish",
    );
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(expected));
    for (const screenRow of [0, 1, 237, expected.length - 1]) {
      const modelRow = editor.screenRowToModelRow(screenRow);
      expect(editor.getRow(modelRow)).toBe(expected[screenRow]);
      expect(editor.modelRowToScreenRow(modelRow)).toBe(screenRow);
    }
  }

  it("keeps small sorts synchronous", () => {
    const { editor, table } = create(20);
    expect(editor.sortBy("key", -1)).toBe(true);
    const expected = sortedRows(table.getRows(), -1);
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(expected));
  });

  it("publishes stable locale and numeric order from grid sort commands", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    jasmine.attachToDOM(view);
    const original = table.getRows().slice();
    const ascending = sortedRows(original, 1);
    const descending = sortedRows(original, -1);

    lumine.commands.dispatch(view, "table-editor:sort-ascending");
    expect(editor.getScreenRow(0)).toBe(original[0]);
    await waitForOrder(editor, ascending);
    expect(await view.grid.rowAt(0)).toBe(ascending[0]);

    lumine.commands.dispatch(view, "table-editor:sort-descending");
    await waitForOrder(editor, descending);
    expect(await view.grid.rowAt(0)).toBe(descending[0]);
    expect(rowIds(table.getRows())).toEqual(rowIds(original));
    expect(table.isModified()).toBe(false);
  });

  it("recalculates the requested order after an edit and row insertion", async () => {
    const { editor, table } = create();
    const rowCount = table.getRowCount();
    const ascending = editor.sortBy(0, 1);
    const descending = editor.sortBy(0, -1);
    editor.setValueAtScreenPosition([10, 0], "zzzz20");
    const inserted = table.addRowAt(0, ["zzzz100", "inserted"]);
    const expected = sortedRows(table.getRows(), -1);

    expect(editor.getScreenRowCount()).toBe(rowCount + 1);
    expect(table.getValueAtPosition([11, 0])).toBe("zzzz20");
    expect(expected[0]).toBe(inserted);
    expect(await ascending).toBe(false);
    expect(await descending).toBe(false);
    await waitForOrder(editor, expected);
  });

  it("preserves the latest active row and selected cells when the worker publishes", async () => {
    const { editor, table } = create();
    const sort = editor.sortBy(0, 1);
    editor.setSelectedRange([
      [17, 0],
      [19, 2],
    ]);
    editor.getLastCursor().setPosition([18, 1], false);
    const selected = editor.getLastSelection().getValue();
    const active = editor.getCursorValue();

    expect(await sort).toBe(true);
    await waitForOrder(editor, sortedRows(table.getRows(), 1));

    expect(editor.getCursorValue()).toBe(active);
    expect(editor.getCursorPosition().row).toBe(18);
    const remapped = editor
      .getSelections()
      .flatMap((selection) => selection.getValue());
    expect(remapped.sort((left, right) => left[1] - right[1])).toEqual(
      selected,
    );
  });

  it("reuses the worker and releases it on clear, idle, or destroy", async () => {
    const { editor, table } = create();
    const workers = observeWorkers();

    expect(await editor.sortBy(0, 1)).toBe(true);
    expect(await editor.sortBy(0, -1)).toBe(true);
    expect(workers.length).toBe(1);
    expect(workers[0].terminate).not.toHaveBeenCalled();

    const ascending = editor.sortBy(0, 1);
    expect(editor.resetSort()).toBe(true);
    expect(await ascending).toBe(false);
    expect(editor.getScreenRow(0)).toBe(table.getRow(0));
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);

    expect(await editor.sortBy(0, -1)).toBe(true);
    expect(workers.length).toBe(2);
    advanceClock(14_999);
    expect(workers[1].terminate).not.toHaveBeenCalled();
    advanceClock(1);
    expect(workers[1].terminate).toHaveBeenCalledTimes(1);

    const pending = editor.sortBy(0, 1);
    await Promise.resolve();
    expect(workers.length).toBe(3);
    editor.destroy();
    expect(await pending).toBe(false);
    expect(workers[2].terminate).toHaveBeenCalledTimes(1);
  });

  it("keeps the published order after a worker error and accepts a retry", async () => {
    const { editor, table } = create();
    const workers = observeWorkers();
    const ascending = sortedRows(table.getRows(), 1);
    const descending = sortedRows(table.getRows(), -1);
    expect(await editor.sortBy(0, 1)).toBe(true);
    const report = spyOn(lumine.notifications, "addError");

    const failed = editor.sortBy(0, -1);
    await Promise.resolve();
    workers[0].dispatchEvent(
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium DOM ErrorEvent.
      new ErrorEvent("error", {
        message: "worker unavailable",
        cancelable: true,
      }),
    );
    expect(await failed).toBe(false);
    expect(report).toHaveBeenCalledOnceWith("Unable to sort table rows", {
      detail: "worker unavailable",
      dismissable: true,
    });
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(ascending));

    expect(await editor.sortBy(0, -1)).toBe(true);
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(descending));
    expect(workers.length).toBe(2);
  });

  it("retires an unreadable Chromium worker reply without applying its order", async () => {
    const { editor, table } = create();
    const workers = observeWorkers();
    const sourceOrder = rowIds(table.getRows());
    const ascending = sortedRows(table.getRows(), 1);
    const descending = sortedRows(table.getRows(), -1);
    expect(await editor.sortBy(0, 1)).toBe(true);
    const report = spyOn(lumine.notifications, "addError");
    const worker = workers[0];
    const send = spyOn(worker, "postMessage");

    const failed = editor.sortBy(0, -1);
    const apply = editor.applySort();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    worker.dispatchEvent(new MessageEvent("messageerror"));
    await Promise.resolve();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledOnceWith("Unable to sort table rows", {
      detail: "Unable to read the table sort worker result",
      dismissable: true,
    });
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(ascending));
    expect(rowIds(table.getRows())).toEqual(sourceOrder);
    expect(table.isModified()).toBeFalse();

    const retry = editor.sortBy(0, -1);
    expect(await failed).toBe(false);
    expect(await apply).toBe(false);
    expect(await retry).toBe(true);
    expect(workers.length).toBe(2);
    expect(rowIds(editor.getScreenRows())).toEqual(rowIds(descending));
  });

  it("cancels worker jobs when the package deactivates", async () => {
    const { editor, table } = create();
    const workers = observeWorkers((worker) => spyOn(worker, "postMessage"));
    const sort = editor.sortBy(0, 1);
    await Promise.resolve();
    expect(workers[0].postMessage).toHaveBeenCalledTimes(1);

    await lumine.packages.deactivatePackage("table-editor");
    expect(await sort).toBe(false);
    expect(editor.getScreenRow(0)).toBe(table.getRow(0));
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it("applies a finished index once and leaves an intervening edit in source order", async () => {
    const { editor, table } = create();
    const original = rowIds(table.getRows());
    const canceledSort = editor.sortBy(0, 1);
    const canceledApply = editor.applySort();
    editor.setValueAtScreenPosition([10, 0], "zzzz20");

    expect(await canceledSort).toBe(false);
    expect(await canceledApply).toBe(false);
    expect(rowIds(table.getRows())).toEqual(original);
    expect(table.getValueAtPosition([10, 0])).toBe("zzzz20");

    const sort = editor.sortBy(0, -1);
    const apply = editor.applySort();
    const expected = rowIds(sortedRows(table.getRows(), -1));
    expect(await sort).toBe(true);
    expect(await apply).toBe(true);
    expect(rowIds(table.getRows())).toEqual(expected);
    expect(editor.order).toBeNull();
    table.undo();
    expect(rowIds(table.getRows())).toEqual(original);
    expect(table.getValueAtPosition([10, 0])).toBe("zzzz20");
  });

  it("keeps the pending sort in the view when it becomes read-only before apply", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    jasmine.attachToDOM(view);
    const original = rowIds(table.getRows());
    const expected = sortedRows(table.getRows(), 1);

    lumine.commands.dispatch(view, "table-editor:sort-ascending");
    expect(lumine.commands.canDispatch(view, "table-editor:apply-sort")).toBe(
      true,
    );
    lumine.commands.dispatch(view, "table-editor:apply-sort");
    view.setAttribute("read-only", "");

    await waitForOrder(editor, expected);
    expect(rowIds(table.getRows())).toEqual(original);
    expect(table.isModified()).toBe(false);
  });

  it("commits an open cell edit to its original target after the selection splits", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    jasmine.attachToDOM(view);
    const sort = editor.sortBy(0, 1);
    editor.setSelectedRange([
      [17, 1],
      [19, 2],
    ]);
    editor.getLastCursor().setPosition([18, 1], false);
    view.startCellEdit("edited");

    expect(await sort).toBe(true);
    expect(editor.getSelections().length).toBe(2);
    lumine.commands.dispatch(view.editorElement, "core:confirm");
    expect(table.getValueAtPosition([17, 1])).toBe(17);
    expect(table.getValueAtPosition([18, 1])).toBe("edited");
  });
});
