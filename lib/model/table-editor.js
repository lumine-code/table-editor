"use strict";

const { Point, Emitter, CompositeDisposable, Disposable } = require("lumine");
const { installDelegation } = require("./model-utils");
const Table = require("./table");
const DisplayTable = require("./display-table");
const Cursor = require("./cursor");
const Selection = require("./selection");
const Range = require("./range");
const { parse } = require("csv-parse/sync");
const { validateRecordText } = require("../delimited/record-budget");
const {
  checkLength,
  checkRecord,
  CELL_UNITS,
  CELLS,
  CLIPBOARD_UNITS,
} = require("../delimited/text-budget");
const MODEL_KIND = Symbol.for("lumine.table-editor.model-kind");

class TableEditor {
  get [MODEL_KIND]() {
    return "table-editor";
  }

  static initClass() {
    installDelegation(this);

    this.delegatesProperties("order", "direction", {
      toProperty: "displayTable",
    });
    this.delegatesMethods(
      "screenPosition",
      "modelPosition",
      "screenRowToModelRow",
      "modelRowToScreenRow",
      "getContentWidth",
      "getContentHeight",
      "getValueAtPosition",
      "setValueAtPosition",
      "setValuesAtPositions",
      "setValuesInRange",
      "getValueAtScreenPosition",
      "setValueAtScreenPosition",
      "setValuesAtScreenPositions",
      "setValuesInScreenRange",
      "getRow",
      "getRows",
      "addRow",
      "addRowAt",
      "removeRow",
      "removeRowAt",
      "addRows",
      "addRowsAt",
      "removeScreenRowAt",
      "removeRowsInRange",
      "removeRowsInScreenRange",
      "swapRows",
      "getRowHeightAt",
      "getRowHeight",
      "setRowHeight",
      "setRowHeightAt",
      "getLastRowIndex",
      "getRowIndexAtPixelPosition",
      "getScreenRow",
      "getScreenRowCount",
      "getScreenRows",
      "getScreenRowHeightAt",
      "getScreenRowOffsetAt",
      "setScreenRowHeightAt",
      "getMinimumRowHeight",
      "getScreenRowIndexAtPixelPosition",
      "rowRangeFrom",
      "onDidAddRow",
      "onDidRemoveRow",
      "onDidChange",
      "onDidChangeRowHeight",
      "getScreenColumn",
      "getScreenColumns",
      "getScreenColumnCount",
      "getLastColumnIndex",
      "getScreenColumnIndex",
      "getScreenColumnWidth",
      "setScreenColumnOptions",
      "setScreenColumnWidthAt",
      "getScreenColumnWidthAt",
      "getScreenColumnAlignAt",
      "getScreenColumnOffsetAt",
      "setScreenColumnAlignAt",
      "getScreenColumnIndexAtPixelPosition",
      "getMinimumScreenColumnWidth",
      "getColumnIndex",
      "addColumn",
      "addColumnAt",
      "removeColumn",
      "removeColumnAt",
      "swapColumns",
      "getColumns",
      "removeScreenColumnsInRange",
      "onDidAddColumn",
      "onDidRemoveColumn",
      "onDidChangeColumnOption",
      "onDidRenameColumn",
      "onDidChangeLayout",
      "getScreenCellRect",
      "getScreenCellPosition",
      "onDidChangeCellValue",
      "sortBy",
      "toggleSortDirection",
      "resetSort",
      "hasColumnFilters",
      "isColumnFiltered",
      "getColumnFilter",
      "getColumnFilterValues",
      "setColumnFilter",
      "resetColumnFilters",
      "applySort",
      "undo",
      "redo",
      "clearUndoStack",
      "clearRedoStack",
      { toProperty: "displayTable" },
    );
    this.delegatesMethods(
      "save",
      "isModified",
      "onDidSave",
      "onWillSave",
      "setSaveHandler",
      "initializeAfterSetup",
      "lockModifiedStatus",
      "unlockModifiedStatus",
      "getRowCount",
      { toProperty: "table" },
    );

    return this;
  }

  static deserialize(state) {
    const displayTable = lumine.deserializers.deserialize(state.displayTable);
    if (!displayTable) return null;
    const editor = new TableEditor({
      ...state,
      displayTable,
      table: displayTable.table,
    });
    editor.pendingScrollState = state.scrollState;
    return editor;
  }

  constructor(options = {}) {
    let cursors, selections;
    ({
      table: this.table,
      displayTable: this.displayTable,
      cursors,
      selections,
    } = options);
    if (!this.table) {
      this.table = new Table();
    }
    if (!this.displayTable) {
      this.displayTable = new DisplayTable({ table: this.table });
    }
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.cursorSubscriptions = new WeakMap();
    this.cursors = [];
    this.selections = [];

    this.table.retain();

    if (selections && selections.length) {
      selections.forEach((selection, i) => {
        this.createCursorAndSelection(cursors[i], selection);
      });
    } else {
      this.addCursorAtScreenPosition(new Point(0, 0));
    }

    this.subscriptions.add(
      this.displayTable.onDidChange(({ screenRowForPreviousRow }) => {
        if (screenRowForPreviousRow) {
          this.remapSelectionRows(screenRowForPreviousRow);
          return;
        }
        const selection = this.getLastSelection();
        if (selection.isEmpty()) {
          selection.selectNone();
        }

        const { column, row } = this.getCursorScreenPosition();
        let newColumn = column;
        let newRow = row;

        if (row > this.getLastRowIndex()) {
          newRow = this.getLastRowIndex();
        }
        if (column > this.getLastColumnIndex()) {
          newColumn = this.getLastColumnIndex();
        }
        if (newRow !== row || newColumn !== column) {
          this.setCursorAtScreenPosition([newRow, newColumn]);
        }
      }),
    );

    this.subscriptions.add(this.table.onDidDestroy(() => this.wasDestroyed()));
  }

  destroy() {
    if (this.destroyed) return;
    const { table } = this;
    const { displayTable } = this;
    this.wasDestroyed();
    displayTable?.destroy();
    table.release();
  }

  wasDestroyed() {
    if (this.destroyed) return;
    [...this.cursors].forEach((cursor) => cursor?.destroy());
    this.destroyed = true;
    this.emitter.emit("did-destroy", this);
    this.emitter.dispose();
    this.emitter = null;
    this.subscriptions.dispose();
    this.subscriptions = null;
    this.displayTable = null;
    this.table = null;
  }

  getTitle() {
    return "Table";
  }

  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed || !this.table || this.table.isDestroyed()) return [];
    return [
      {
        id: "table",
        title: "Table",
        rows: [
          { id: "rows", label: "Rows", value: this.table.getRowCount() },
          {
            id: "columns",
            label: "Columns",
            value: this.table.getColumnCount(),
          },
        ],
      },
    ];
  }

  onDidChangeMetadata(callback) {
    if (this.destroyed || !this.table) return new CompositeDisposable();
    const invalidate = () => callback();
    return new CompositeDisposable(
      this.table.onDidAddRow(invalidate),
      this.table.onDidRemoveRow(invalidate),
      this.table.onDidAddColumn(invalidate),
      this.table.onDidRemoveColumn(invalidate),
    );
  }

  getDefaultLocation() {
    return "center";
  }

  getAllowedLocations() {
    return ["center"];
  }

  bindScrollState(read) {
    this.readScrollState = read;
    return new Disposable(() => {
      if (this.readScrollState !== read) return;
      if (!this.destroyed) this.pendingScrollState ??= read();
      this.readScrollState = null;
    });
  }

  captureScrollState() {
    // Saving a dormant editor must not create its grid or lose a copy's
    // staged scroll position before the first layout.
    return this.pendingScrollState
      ? { ...this.pendingScrollState }
      : this.readScrollState?.();
  }

  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) throw new Error("Cannot copy a destroyed table editor");
    const scrollState = this.captureScrollState();
    const displayTable = new DisplayTable({
      table: this.table,
      rowHeights: this.displayTable.rowHeights.slice(),
      order: this.order,
      direction: this.direction,
      rowOrder: this.displayTable.rowOrder,
      publishedSort: this.displayTable.publishedSort,
      columnFilters: this.displayTable.filterEntries(),
    });
    this.getScreenColumns().forEach((column, index) => {
      displayTable.setScreenColumnOptions(index, { ...column.options });
    });
    const copy = new TableEditor({
      table: this.table,
      displayTable,
      cursors: this.getCursors().map((cursor) => cursor.serialize()),
      selections: this.getSelections().map((selection) =>
        selection.serialize(),
      ),
    });
    copy.pendingScrollState = scrollState;
    return copy;
  }

  getPaneItemDocument() {
    return this.table;
  }

  shouldPromptToSave({ lastView = true } = {}) {
    return lastView && this.isModified();
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidAddCursor(callback) {
    return this.emitter.on("did-add-cursor", callback);
  }

  onDidRemoveCursor(callback) {
    return this.emitter.on("did-remove-cursor", callback);
  }

  onDidChangeCursorPosition(callback) {
    return this.emitter.on("did-change-cursor-position", callback);
  }

  onDidAddSelection(callback) {
    return this.emitter.on("did-add-selection", callback);
  }

  onDidRemoveSelection(callback) {
    return this.emitter.on("did-remove-selection", callback);
  }

  onDidChangeSelectionRange(callback) {
    return this.emitter.on("did-change-selection-range", callback);
  }

  onDidChangeModified(callback) {
    return this.getTable().onDidChangeModified(callback);
  }

  isDestroyed() {
    return this.destroyed;
  }

  getTable() {
    return this.table;
  }

  getTableRange() {
    return Range.fromObject([
      [0, 0],
      [this.getScreenRowCount(), this.getScreenColumnCount()],
    ]);
  }

  getRowRange(row) {
    return Range.fromObject([
      [row, 0],
      [row + 1, this.getScreenColumnCount()],
    ]);
  }

  getRowsRange(range) {
    range = this.rowRangeFrom(range);
    return Range.fromObject([
      [range.start, 0],
      [range.end + 1, this.getScreenColumnCount()],
    ]);
  }

  getColumnRange(column) {
    return Range.fromObject([
      [0, column],
      [this.getScreenRowCount(), column + 1],
    ]);
  }

  createCursorAndSelection(position, range, notify = true) {
    position = Point.fromObject(position);
    if (range) {
      range = Range.fromObject(range);
    }

    const cursor = new Cursor({ position, tableEditor: this });
    const selection = new Selection({ cursor, range, tableEditor: this });

    this.selections.push(selection);
    this.cursors.push(cursor);

    if (notify) {
      this.emitter.emit("did-add-selection", { selection, tableEditor: this });
      this.emitter.emit("did-add-cursor", { cursor, tableEditor: this });
    }

    this.cursorSubscriptions.set(
      cursor,
      cursor.onDidDestroy(() => {
        this.cursors.splice(this.cursors.indexOf(cursor), 1);
        this.emitter.emit("did-remove-cursor", { cursor, tableEditor: this });
        this.cursorSubscriptions.get(cursor).dispose();
        this.cursorSubscriptions.delete(cursor);
      }),
    );

    this.cursorSubscriptions.set(
      selection,
      selection.onDidDestroy(() => {
        this.selections.splice(this.selections.indexOf(selection), 1);
        this.emitter.emit("did-remove-selection", {
          selection,
          tableEditor: this,
        });
        this.cursorSubscriptions.get(selection).dispose();
        this.cursorSubscriptions.delete(selection);
      }),
    );
    return selection;
  }

  remapSelectionRows(screenRowForPreviousRow) {
    const rowCount = this.getScreenRowCount();
    const lastColumn = Math.max(0, this.getLastColumnIndex());
    const selections = [];
    for (const selection of this.getSelections()) {
      const { cursor, range } = selection;
      const { column, row } = cursor.getPosition();
      const nextRow = screenRowForPreviousRow(row);
      const nextColumn = Math.min(column, lastColumn);
      const rows = [];
      for (
        let previous = range.start.row;
        previous < range.end.row;
        previous++
      ) {
        const next = screenRowForPreviousRow(previous);
        if (next != null) rows.push(next);
      }
      rows.sort((a, b) => a - b);

      // Keep the exact rows when a permutation splits a rectangular selection,
      // with the active fragment last.
      const fragments = [];
      for (let i = 0; i < rows.length;) {
        const first = rows[i++];
        let last = first;
        while (rows[i] === last + 1) last = rows[i++];
        fragments.push(
          new Range([first, range.start.column], [last + 1, range.end.column]),
        );
      }
      const active =
        fragments.find((fragment) => fragment.containsRow(nextRow)) ??
        fragments[0];
      for (const fragment of fragments) {
        if (fragment !== active) {
          selections.push(
            this.createCursorAndSelection(fragment.start, fragment, false),
          );
        }
      }
      cursor.position = new Point(
        active
          ? active.containsRow(nextRow)
            ? nextRow
            : active.start.row
          : (nextRow ?? Math.max(0, Math.min(row, rowCount - 1))),
        nextColumn,
      );
      selection.range = active ?? cursor.getRange();
      selections.push(selection);
    }
    // Let did-change publish the complete selection to the grid in one update.
    this.selections = selections;
    this.cursors = selections.map((selection) => selection.cursor);
  }

  insertRowBefore() {
    this.insertRow(0);
  }

  insertRowAfter() {
    this.insertRow(1);
  }

  insertRow(offset) {
    const { column, row } = this.getCursorPosition();
    const newRowIndex = row >= 0 ? row + offset : offset * this.getRowCount();

    this.addRowAt(newRowIndex);

    this.setCursorAtPosition([newRowIndex, column]);
    this.ensureValidCursorCoordinates();
  }

  delete() {
    const selections = this.getSelections();
    if (this.hasColumnFilters()) {
      this.displayTable.setValuesInScreenRanges(
        selections.map((selection) => ({
          range: selection.getRange(),
          values: [[undefined]],
        })),
      );
      return;
    }

    this.table.batchTransaction(() => {
      selections.forEach((selection) => selection.delete());
    });
  }

  deleteRowAtCursor() {
    const { row } = this.getCursorPosition();
    if (row >= 0) this.removeRowAt(row);
  }

  deleteSelectedRows() {
    const ranges = this.selectedAxisRanges("rowsRange");
    if (this.hasColumnFilters()) {
      const indices = [];
      for (const [start, end] of ranges) {
        for (let row = start; row < end; row++) {
          const index = this.screenRowToModelRow(row);
          if (index != null) indices.push(index);
        }
      }
      this.displayTable.removeRowsAtIndices(indices);
      return;
    }

    this.table.batchTransaction(() => {
      ranges.forEach((range) => {
        this.removeRowsInScreenRange(range);
      });
    });
  }

  insertColumnBefore() {
    this.addColumnAt(this.getCursorPosition().column);
    this.ensureValidCursorCoordinates();
  }

  insertColumnAfter() {
    this.addColumnAt(this.getCursorPosition().column + 1);
    this.ensureValidCursorCoordinates();
  }

  deleteColumnAtCursor() {
    this.removeColumnAt(this.getCursorPosition().column);
    this.ensureValidCursorCoordinates();
  }

  deleteSelectedColumns() {
    const ranges = this.selectedAxisRanges("columnsRange");
    this.table.batchTransaction(() => {
      ranges.forEach((range) => {
        this.removeScreenColumnsInRange(range);
      });
    });
  }

  serialize() {
    return {
      deserializer: "table-editor/TableEditor",
      version: 2,
      displayTable: this.displayTable.serialize(),
      scrollState: this.captureScrollState(),
      cursors: this.getCursors().map((cursor) => cursor.serialize()),
      selections: this.getSelections().map((sel) => sel.serialize()),
    };
  }

  selectedAxisRanges(method) {
    const ranges = this.getSelections().map((selection) => selection[method]());
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [start, end] of ranges) {
      if (end <= start) continue;
      const previous = merged.at(-1);
      if (previous && start <= previous[1])
        previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
    }
    return merged.reverse();
  }

  //     ######   #######  ########  ##    ##
  //    ##    ## ##     ## ##     ##  ##  ##
  //    ##       ##     ## ##     ##   ####
  //    ##       ##     ## ########     ##
  //    ##       ##     ## ##           ##
  //    ##    ## ##     ## ##           ##
  //     ######   #######  ##           ##

  copySelectedCells() {
    if (this.getScreenRowCount() === 0 || this.getScreenColumnCount() === 0)
      return;
    let units = 0,
      cells = 0;
    for (const selection of this.selections) {
      const size = selection.clipboardBudget();
      units += size.units;
      cells += size.cells;
      checkLength(
        units,
        CLIPBOARD_UNITS,
        "Complete clipboard text (8 Mi UTF-16)",
      );
      checkLength(cells, 100000, "Clipboard cell count");
    }
    const clipboard = lumine.clipboard.createMemoryClipboard();
    let maintainClipboard = false;
    this.selections.forEach((selection) => {
      selection.copy(maintainClipboard, false, clipboard);
      maintainClipboard = true;
    });
    return clipboard.flush();
  }

  async cutSelectedCells(options = {}) {
    const isCurrent = this.clipboardTargetGuard(options);
    await this.copySelectedCells();
    if (isCurrent()) this.delete();
  }

  clipboardTargetGuard(options = {}) {
    const table = this.table;
    const revision = table.currentRevision;
    const screenRows = this.displayTable.screenRows;
    const selections = this.getSelections();
    const ranges = selections.map((selection) => selection.getRange().copy());
    return () =>
      options.isCurrent?.() !== false &&
      !this.destroyed &&
      this.table === table &&
      table.currentRevision === revision &&
      this.displayTable.screenRows === screenRows &&
      selections.length === this.selections.length &&
      selections.every(
        (selection, index) =>
          !selection.isDestroyed() &&
          this.selections[index] === selection &&
          selection.getRange().isEqual(ranges[index]),
      );
  }

  pasteClipboard(options = {}) {
    const isCurrent = this.clipboardTargetGuard(options);
    const apply = ({ text: clipboardText, metadata }) => {
      if (!isCurrent()) return;
      checkLength(
        clipboardText.length,
        CLIPBOARD_UNITS,
        "Clipboard input (8 Mi UTF-16)",
      );
      const selections = this.getSelections();
      const totals = { cells: 0, units: 0 };
      let blocks;
      if (metadata?.values) blocks = metadata.values;
      else if (metadata?.selections) {
        checkLength(
          metadata.selections.length,
          100000,
          "Clipboard selection count",
        );
        if (!metadata.selections.length)
          throw new TypeError("Clipboard selections must not be empty");
        if (
          lumine.config.get(
            "table-editor.copyPaste.flattenBufferMultiSelectionOnPaste",
          )
        ) {
          checkLength(
            clipboardText.length,
            CELL_UNITS,
            "Flattened clipboard cell",
          );
          blocks = [[[clipboardText]]];
        } else if (
          selections.every((selection) => !selection.spanMoreThanOneCell()) &&
          selections.length === metadata.selections.length
        )
          blocks = metadata.selections.map((selection) => [[selection.text]]);
        else if (
          lumine.config.get(
            "table-editor.copyPaste.distributeBufferMultiSelectionOnPaste",
          ) === "horizontally"
        )
          blocks = [[metadata.selections.map((selection) => selection.text)]];
        else
          blocks = [metadata.selections.map((selection) => [selection.text])];
      } else {
        const format = {
          delimiter: "\t",
          recordDelimiter: ["\r\n", "\n", "\r"],
          quote: '"',
          escape: '"',
        };
        validateRecordText(clipboardText, format);
        let rows;
        try {
          rows = parse(clipboardText, {
            delimiter: "\t",
            relax_column_count: true,
          });
        } catch {
          validateRecordText(clipboardText, {
            ...format,
            quote: "",
            escape: "",
          });
          rows = clipboardText
            .split(/\r\n|\n|\r/)
            .map((row) => row.split("\t"));
        }
        blocks = [rows.length ? rows : [[""]]];
      }
      if (!Array.isArray(blocks) || blocks.length === 0)
        throw new TypeError("Clipboard blocks must not be empty");
      checkLength(blocks.length, 100000, "Clipboard block count");
      for (const block of blocks) {
        if (!Array.isArray(block) || !block.length)
          throw new TypeError("Clipboard rows must not be empty");
        for (const row of block) {
          if (!Array.isArray(row) || !row.length)
            throw new TypeError("Clipboard cells must not be empty");
          checkRecord(row, totals);
        }
      }
      let affected = 0;
      const plans = selections.map((selection, index) => {
        const values = blocks[index % blocks.length];
        const columns = values.reduce(
          (width, row) => Math.max(width, row.length),
          0,
        );
        affected +=
          Math.max(selection.rowsSpan(), values.length) *
          Math.max(selection.columnsSpan(), columns);
        checkLength(affected, CELLS, "Pasted cell count");
        return { selection, values };
      });
      if (this.hasColumnFilters()) {
        this.displayTable.setValuesInScreenRanges(
          plans.map(({ selection, values }) => ({
            range: Range.fromPointWithDelta(
              selection.getRange().start,
              Math.max(selection.rowsSpan(), values.length),
              Math.max(selection.columnsSpan(), values[0].length),
            ),
            values,
          })),
        );
        return;
      }
      this.table.batchTransaction(() => {
        for (const { selection, values } of plans) selection.fillValues(values);
      });
    };
    const value = lumine.clipboard.readWithMetadata();
    return value && typeof value.then === "function"
      ? value.then(apply)
      : apply(value);
  }

  //     ######  ######## ##       ########  ######  ########
  //    ##    ## ##       ##       ##       ##    ##    ##
  //    ##       ##       ##       ##       ##          ##
  //     ######  ######   ##       ######   ##          ##
  //          ## ##       ##       ##       ##          ##
  //    ##    ## ##       ##       ##       ##    ##    ##
  //     ######  ######## ######## ########  ######     ##

  getSelections() {
    return this.selections.slice();
  }

  hasMultipleSelections() {
    return this.getSelections().length > 1;
  }

  getLastSelection() {
    return this.selections[this.selections.length - 1];
  }

  getSelectedRange() {
    return this.getLastSelection().getRange();
  }

  setSelectedRange(range) {
    return this.modifySelections((selection) => selection.setRange(range));
  }

  setSelectedRow(row) {
    const range = this.getRowRange(row);
    return this.modifySelections((selection) => selection.setRange(range));
  }

  setSelectedRowRange(range) {
    range = this.getRowsRange(range);
    return this.modifySelections((selection) => selection.setRange(range));
  }

  getSelectedRanges() {
    return this.getSelections().map((selection) => selection.getRange());
  }

  setSelectedRanges(ranges) {
    if (!ranges.length) {
      throw new Error("Passed an empty array to setSelectedRanges");
    }

    const selections = this.getSelections();
    ranges.forEach((range) => {
      selections.length
        ? selections.shift().setRange(range)
        : this.addSelectionAtScreenRange(range);
    });

    selections.forEach((selection) => selection.destroy());

    this.mergeSelections();
  }

  addSelectionAtScreenRange(range) {
    range = Range.fromObject(range);
    this.createCursorAndSelection(range.start, range);
  }

  removeSelection(selection) {
    selection.destroy();
  }

  expandUp(delta) {
    this.modifySelections((selection) => selection.expandUp(delta));
  }

  expandDown(delta) {
    this.modifySelections((selection) => selection.expandDown(delta));
  }

  expandLeft(delta) {
    this.modifySelections((selection) => selection.expandLeft(delta));
  }

  expandRight(delta) {
    this.modifySelections((selection) => selection.expandRight(delta));
  }

  expandToTop(delta) {
    this.modifySelections((selection) => selection.expandToTop(delta));
  }

  expandToBottom(delta) {
    this.modifySelections((selection) => selection.expandToBottom(delta));
  }

  expandToLeft(delta) {
    this.modifySelections((selection) => selection.expandToLeft(delta));
  }

  expandToRight(delta) {
    this.modifySelections((selection) => selection.expandToRight(delta));
  }

  modifySelections(fn) {
    this.getSelections().forEach((selection) => fn(selection));
    this.mergeSelections();
  }

  mergeSelections() {
    const selections = this.getSelections();
    this.selections = selections.reduce((memo, selectionA) => {
      const isContained = this.getSelections().some(
        (selectionB) =>
          selectionA !== selectionB &&
          selectionB.getRange().containsRange(selectionA.getRange()),
      );

      if (isContained) {
        selectionA.destroy();
      } else {
        return memo.concat(selectionA);
      }
      return memo;
    }, []);
  }

  //     ######  ##     ## ########   ######   #######  ########   ######
  //    ##    ## ##     ## ##     ## ##    ## ##     ## ##     ## ##    ##
  //    ##       ##     ## ##     ## ##       ##     ## ##     ## ##
  //    ##       ##     ## ########   ######  ##     ## ########   ######
  //    ##       ##     ## ##   ##         ## ##     ## ##   ##         ##
  //    ##    ## ##     ## ##    ##  ##    ## ##     ## ##    ##  ##    ##
  //     ######   #######  ##     ##  ######   #######  ##     ##  ######

  getCursors() {
    return this.cursors.slice();
  }

  getCursorsInRowOrder() {
    return this.getCursors().sort(
      (a, b) => a.getPosition().row - b.getPosition().row,
    );
  }

  getCursorsInColumnOrder() {
    return this.getCursors().sort(
      (a, b) => a.getPosition().column - b.getPosition().column,
    );
  }

  hasMultipleCursors() {
    return this.getCursors().length > 1;
  }

  getLastCursor() {
    return this.cursors[this.cursors.length - 1];
  }

  getCursorPosition() {
    return this.modelPosition(this.getLastCursor().getPosition());
  }

  getCursorPositions() {
    return this.getCursors().map((cursor) =>
      this.modelPosition(cursor.getPosition()),
    );
  }

  getCursorScreenPosition() {
    return this.getLastCursor().getPosition();
  }

  getCursorScreenPositions() {
    return this.getCursors().map((cursor) => cursor.getPosition());
  }

  getCursorValue() {
    return this.getValueAtScreenPosition(this.getCursorScreenPosition());
  }

  getCursorValues() {
    return this.getCursors().map((cursor) =>
      this.getValueAtScreenPosition(cursor.getPosition()),
    );
  }

  addCursorAtPosition(position) {
    const screen = this.screenPosition(position);
    if (screen.row >= 0) this.addCursorAtScreenPosition(screen);
  }

  addCursorAtScreenPosition(position) {
    position = Point.fromObject(position);
    if (this.cursors.some((cursor) => cursor.getPosition().isEqual(position))) {
      return;
    }

    this.createCursorAndSelection(position);
  }

  addCursorBelowLastSelection() {
    const range = this.getSelectedRange();
    this.addAdjacentCursor(
      range.end.row,
      this.getCursorScreenPosition().column,
    );
  }

  addCursorAboveLastSelection() {
    const range = this.getSelectedRange();
    this.addAdjacentCursor(
      range.start.row - 1,
      this.getCursorScreenPosition().column,
    );
  }

  addCursorLeftToLastSelection() {
    const range = this.getSelectedRange();
    this.addAdjacentCursor(
      this.getCursorScreenPosition().row,
      range.start.column - 1,
    );
  }

  addCursorRightToLastSelection() {
    const range = this.getSelectedRange();
    this.addAdjacentCursor(
      this.getCursorScreenPosition().row,
      range.end.column,
    );
  }

  addAdjacentCursor(row, column) {
    if (
      row < 0 ||
      column < 0 ||
      row >= this.getScreenRowCount() ||
      column >= this.getScreenColumnCount()
    )
      return;
    this.addCursorAtScreenPosition([row, column]);
  }

  setCursorAtPosition(position) {
    position = this.screenPosition(position);
    if (position.row >= 0)
      this.moveCursors((cursor) => cursor.setPosition(position));
  }

  setCursorAtScreenPosition(position) {
    this.moveCursors((cursor) => cursor.setPosition(position));
  }

  removeCursor(cursor) {
    cursor.destroy();
  }

  moveUp(delta = 1) {
    this.moveCursors((cursor) => cursor.moveUp(delta));
  }

  moveDown(delta = 1) {
    this.moveCursors((cursor) => cursor.moveDown(delta));
  }

  moveLeft(delta = 1) {
    this.moveCursors((cursor) => cursor.moveLeft(delta));
  }

  moveRight(delta = 1) {
    this.moveCursors((cursor) => cursor.moveRight(delta));
  }

  moveUpInSelection(delta = 1) {
    this.moveCursors((cursor) => cursor.moveUpInSelection(delta));
  }

  moveDownInSelection(delta = 1) {
    this.moveCursors((cursor) => cursor.moveDownInSelection(delta));
  }

  moveLeftInSelection(delta = 1) {
    this.moveCursors((cursor) => cursor.moveLeftInSelection(delta));
  }

  moveRightInSelection(delta = 1) {
    this.moveCursors((cursor) => cursor.moveRightInSelection(delta));
  }

  moveToTop() {
    this.moveCursors((cursor) => cursor.moveToTop());
  }

  moveToBottom() {
    this.moveCursors((cursor) => cursor.moveToBottom());
  }

  moveToLeft() {
    this.moveCursors((cursor) => cursor.moveToLeft());
  }

  moveToRight() {
    this.moveCursors((cursor) => cursor.moveToRight());
  }

  pageUp() {
    this.moveCursors((cursor) => cursor.pageUp());
  }

  pageDown() {
    this.moveCursors((cursor) => cursor.pageDown());
  }

  pageLeft() {
    this.moveCursors((cursor) => cursor.pageLeft());
  }

  pageRight() {
    this.moveCursors((cursor) => cursor.pageRight());
  }

  moveRowDown() {
    if (this.order != null || this.hasColumnFilters()) {
      return this.notifyRowMoveWithOrder();
    }

    const cursors = this.getCursorsInRowOrder().reverse();

    this.initiateCursorManipulation(() => {
      this.table.batchTransaction(() =>
        cursors.forEach((cursor) => cursor.moveRowDown()),
      );
    });
  }

  moveRowUp() {
    if (this.order != null || this.hasColumnFilters()) {
      return this.notifyRowMoveWithOrder();
    }

    const cursors = this.getCursorsInRowOrder();

    this.initiateCursorManipulation(() => {
      this.table.batchTransaction(() =>
        cursors.forEach((cursor) => cursor.moveRowUp()),
      );
    });
  }

  moveColumnLeft() {
    const cursors = this.getCursorsInColumnOrder();

    this.initiateCursorManipulation(() => {
      this.table.batchTransaction(() =>
        cursors.forEach((cursor) => cursor.moveColumnLeft()),
      );
    });
  }

  moveColumnRight() {
    const cursors = this.getCursorsInColumnOrder().reverse();

    this.initiateCursorManipulation(() => {
      this.table.batchTransaction(() =>
        cursors.forEach((cursor) => cursor.moveColumnRight()),
      );
    });
  }

  moveCursors(fn) {
    this.getCursors().forEach((cursor) => fn(cursor));
    this.mergeCursors();
  }

  ensureValidCursorCoordinates() {
    this.moveCursors((cursor) => {
      const pos = cursor.getPosition();
      if (
        pos.column < 0 ||
        isNaN(pos.column) ||
        pos.row < 0 ||
        isNaN(pos.row)
      ) {
        cursor.setPosition([0, 0]);
      }
    });
  }

  initiateCursorManipulation(block) {
    const originalCursorPositions = this.getCursors().map((cursor) =>
      cursor.getPosition().copy(),
    );

    block.call(this);

    const finalCursorPositions = this.getCursors().map((cursor) =>
      cursor.getPosition().copy(),
    );

    this.table.amendLastTransaction({
      undo: (commit) => {
        commit.undo();
        this.getCursors().forEach((cursor, i) =>
          cursor.setPosition(originalCursorPositions[i]),
        );
      },

      redo: (commit) => {
        commit.redo();
        this.getCursors().forEach((cursor, i) =>
          cursor.setPosition(finalCursorPositions[i]),
        );
      },
    });
  }

  // Merge cursors that have the same screen position
  mergeCursors() {
    this.getCursors().reduce((positions, cursor) => {
      const position = cursor.getPosition().toString();
      Object.prototype.hasOwnProperty.call(positions, position)
        ? cursor.destroy()
        : (positions[position] = true);

      return positions;
    }, {});
  }

  notifyRowMoveWithOrder() {
    lumine.notifications.addWarning(
      this.hasColumnFilters()
        ? "Clear the column filters before moving rows."
        : "Rows cannot be moved while the table has an unapplied sort order.",
    );
  }
}

module.exports = TableEditor.initClass();
