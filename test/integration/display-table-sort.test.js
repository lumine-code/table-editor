"use strict";
const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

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

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;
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
    mocks.method(window, "Worker", function (...args) {
      const worker = new NativeWorker(...args);
      mocks.method(worker, "terminate");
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
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(expected));
    for (const screenRow of [0, 1, 237, expected.length - 1]) {
      const modelRow = editor.screenRowToModelRow(screenRow);
      assert.equal(editor.getRow(modelRow), expected[screenRow]);
      assert.equal(editor.modelRowToScreenRow(modelRow), screenRow);
    }
  }

  it("keeps small sorts synchronous", () => {
    const { editor, table } = create(20);
    assert.equal(editor.sortBy("key", -1), true);
    const expected = sortedRows(table.getRows(), -1);
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(expected));
  });

  it("publishes stable locale and numeric order from grid sort commands", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    const original = table.getRows().slice();
    const ascending = sortedRows(original, 1);
    const descending = sortedRows(original, -1);

    lumine.commands.dispatch(view, "table-editor:sort-ascending");
    assert.equal(editor.getScreenRow(0), original[0]);
    await waitForOrder(editor, ascending);
    assert.equal(await view.grid.rowAt(0), ascending[0]);

    lumine.commands.dispatch(view, "table-editor:sort-descending");
    await waitForOrder(editor, descending);
    assert.equal(await view.grid.rowAt(0), descending[0]);
    assert.deepEqual(rowIds(table.getRows()), rowIds(original));
    assert.equal(table.isModified(), false);
  });

  it("recalculates the requested order after an edit and row insertion", async () => {
    const { editor, table } = create();
    const rowCount = table.getRowCount();
    const ascending = editor.sortBy(0, 1);
    const descending = editor.sortBy(0, -1);
    editor.setValueAtScreenPosition([10, 0], "zzzz20");
    const inserted = table.addRowAt(0, ["zzzz100", "inserted"]);
    const expected = sortedRows(table.getRows(), -1);

    assert.equal(editor.getScreenRowCount(), rowCount + 1);
    assert.equal(table.getValueAtPosition([11, 0]), "zzzz20");
    assert.equal(expected[0], inserted);
    assert.equal(await ascending, false);
    assert.equal(await descending, false);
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

    assert.equal(await sort, true);
    await waitForOrder(editor, sortedRows(table.getRows(), 1));

    assert.equal(editor.getCursorValue(), active);
    assert.equal(editor.getCursorPosition().row, 18);
    const remapped = editor
      .getSelections()
      .flatMap((selection) => selection.getValue());
    assert.deepEqual(
      remapped.sort((left, right) => left[1] - right[1]),
      selected,
    );
  });

  it("reuses the worker and releases it on clear, idle, or destroy", async () => {
    const { editor, table } = create();
    const workers = observeWorkers();

    assert.equal(await editor.sortBy(0, 1), true);
    assert.equal(await editor.sortBy(0, -1), true);
    assert.equal(workers.length, 1);
    assert.ok(!(workers[0].terminate.mock.callCount() > 0));

    const ascending = editor.sortBy(0, 1);
    assert.equal(editor.resetSort(), true);
    assert.equal(await ascending, false);
    assert.equal(editor.getScreenRow(0), table.getRow(0));
    assert.equal(workers[0].terminate.mock.callCount(), 1);

    const clock = mocks.timers;
    clock.enable({ apis: ["setTimeout"] });
    assert.equal(await editor.sortBy(0, -1), true);
    assert.equal(workers.length, 2);
    clock.tick(14_999);
    assert.ok(!(workers[1].terminate.mock.callCount() > 0));
    clock.tick(1);
    assert.equal(workers[1].terminate.mock.callCount(), 1);

    const pending = editor.sortBy(0, 1);
    await Promise.resolve();
    assert.equal(workers.length, 3);
    editor.destroy();
    assert.equal(await pending, false);
    assert.equal(workers[2].terminate.mock.callCount(), 1);
  });

  it("keeps the published order after a worker error and accepts a retry", async (t) => {
    const { editor, table } = create();
    const workers = observeWorkers();
    const ascending = sortedRows(table.getRows(), 1);
    const descending = sortedRows(table.getRows(), -1);
    assert.equal(await editor.sortBy(0, 1), true);
    const report = t.mock.method(lumine.notifications, "addError", () => {});

    const failed = editor.sortBy(0, -1);
    await Promise.resolve();
    workers[0].dispatchEvent(
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium DOM ErrorEvent.
      new ErrorEvent("error", {
        message: "worker unavailable",
        cancelable: true,
      }),
    );
    assert.equal(await failed, false);
    assert.deepEqual(
      report.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to sort table rows",
          {
            detail: "worker unavailable",
            dismissable: true,
          },
        ],
      ],
    );
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(ascending));

    assert.equal(await editor.sortBy(0, -1), true);
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(descending));
    assert.equal(workers.length, 2);
  });

  it("retires an unreadable Chromium worker reply without applying its order", async (t) => {
    const { editor, table } = create();
    const workers = observeWorkers();
    const sourceOrder = rowIds(table.getRows());
    const ascending = sortedRows(table.getRows(), 1);
    const descending = sortedRows(table.getRows(), -1);
    assert.equal(await editor.sortBy(0, 1), true);
    const report = t.mock.method(lumine.notifications, "addError", () => {});
    const worker = workers[0];
    const send = t.mock.method(worker, "postMessage", () => {});

    const failed = editor.sortBy(0, -1);
    const apply = editor.applySort();
    await Promise.resolve();
    assert.equal(send.mock.callCount(), 1);
    worker.dispatchEvent(new MessageEvent("messageerror"));
    await Promise.resolve();
    assert.equal(worker.terminate.mock.callCount(), 1);
    assert.deepEqual(
      report.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to sort table rows",
          {
            detail: "Unable to read the table sort worker result",
            dismissable: true,
          },
        ],
      ],
    );
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(ascending));
    assert.deepEqual(rowIds(table.getRows()), sourceOrder);
    assert.equal(table.isModified(), false);

    const retry = editor.sortBy(0, -1);
    assert.equal(await failed, false);
    assert.equal(await apply, false);
    assert.equal(await retry, true);
    assert.equal(workers.length, 2);
    assert.deepEqual(rowIds(editor.getScreenRows()), rowIds(descending));
  });

  it("cancels worker jobs when the package deactivates", async (t) => {
    const { editor, table } = create();
    const workers = observeWorkers((worker) =>
      t.mock.method(worker, "postMessage", () => {}),
    );
    const sort = editor.sortBy(0, 1);
    await Promise.resolve();
    assert.equal(workers[0].postMessage.mock.callCount(), 1);

    await lumine.packages.deactivatePackage("table-editor");
    assert.equal(await sort, false);
    assert.equal(editor.getScreenRow(0), table.getRow(0));
    assert.equal(workers[0].terminate.mock.callCount(), 1);
  });

  it("applies a finished index once and leaves an intervening edit in source order", async () => {
    const { editor, table } = create();
    const original = rowIds(table.getRows());
    const canceledSort = editor.sortBy(0, 1);
    const canceledApply = editor.applySort();
    editor.setValueAtScreenPosition([10, 0], "zzzz20");

    assert.equal(await canceledSort, false);
    assert.equal(await canceledApply, false);
    assert.deepEqual(rowIds(table.getRows()), original);
    assert.equal(table.getValueAtPosition([10, 0]), "zzzz20");

    const sort = editor.sortBy(0, -1);
    const apply = editor.applySort();
    const expected = rowIds(sortedRows(table.getRows(), -1));
    assert.equal(await sort, true);
    assert.equal(await apply, true);
    assert.deepEqual(rowIds(table.getRows()), expected);
    assert.equal(editor.order, null);
    table.undo();
    assert.deepEqual(rowIds(table.getRows()), original);
    assert.equal(table.getValueAtPosition([10, 0]), "zzzz20");
  });

  it("keeps the pending sort in the view when it becomes read-only before apply", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    const original = rowIds(table.getRows());
    const expected = sortedRows(table.getRows(), 1);

    lumine.commands.dispatch(view, "table-editor:sort-ascending");
    assert.equal(
      lumine.commands.canDispatch(view, "table-editor:apply-sort"),
      true,
    );
    lumine.commands.dispatch(view, "table-editor:apply-sort");
    view.setAttribute("read-only", "");

    await waitForOrder(editor, expected);
    assert.deepEqual(rowIds(table.getRows()), original);
    assert.equal(table.isModified(), false);
  });

  it("commits an open cell edit to its original target after the selection splits", async () => {
    const { editor, table } = create();
    const view = lumine.views.getView(editor);
    window.attachToDOM(view);
    const sort = editor.sortBy(0, 1);
    editor.setSelectedRange([
      [17, 1],
      [19, 2],
    ]);
    editor.getLastCursor().setPosition([18, 1], false);
    view.startCellEdit("edited");

    assert.equal(await sort, true);
    assert.equal(editor.getSelections().length, 2);
    lumine.commands.dispatch(view.editorElement, "core:confirm");
    assert.equal(table.getValueAtPosition([17, 1]), 17);
    assert.equal(table.getValueAtPosition([18, 1]), "edited");
  });
});
