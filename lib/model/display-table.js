"use strict";

const { Point, Range, Emitter, CompositeDisposable } = require("lumine");
const { AxisMetrics } = require("@lumine-code/canvas-grid");
const { installDelegation } = require("./model-utils");
const Table = require("./table");
const DisplayColumn = require("./display-column");
const ColumnFilters = require("./column-filters");
const { compactRowHeights, expandRowHeights } = require("../csv/csv-layout");
const { rowIndices, sortRowIndices } = require("../sorting/row-sort");
const { RowSortWorker } = require("../sorting/row-sort-job");

// Keep small sorts synchronous. Larger sorts can consume a renderer frame.
const WORKER_SORT_ROWS = 4096;
const rangeArray = (l, r) =>
  !isNaN(l) && !isNaN(r)
    ? new Array(Math.max(0, r - l)).fill().map((x, i) => l + i)
    : [];

class DisplayTable {
  static initClass() {
    installDelegation(this);

    this.delegatesMethods(
      "changeColumnName",
      "undo",
      "redo",
      "getRows",
      "getColumns",
      "getColumnCount",
      "getColumnIndex",
      "getRowCount",
      "clearUndoStack",
      "clearRedoStack",
      "getValueAtPosition",
      "swapColumns",
      "columnRangeFrom",
      "setValueAtPosition",
      "setValuesAtPositions",
      "setValuesInRange",
      "rowRangeFrom",
      "swapRows",
      "getRow",
      { toProperty: "table" },
    );

    this.prototype.rowOffsets = null;
    this.prototype.columnOffsets = null;

    return this;
  }

  static deserialize(state) {
    const table = Table.restore(state.tableId);
    if (!table) return null;
    const display = new DisplayTable({ ...state, table });
    for (const [index, options] of (state.columns || []).entries())
      display.setScreenColumnOptions(index, options);
    return display;
  }

  constructor(options) {
    options = options || {};

    ({
      table: this.table,
      rowHeights: this.rowHeights,
      order: this.order,
      direction: this.direction,
    } = options);
    if (this.order != null) this.direction ??= 1;

    if (!this.table) {
      this.table = new Table();
    }
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.screenColumnsSubscriptions = new WeakMap();
    this.columnFilters = new ColumnFilters();

    this.subscribeToConfig();
    this.subscribeToTable();

    this.screenColumns = this.table.getColumns().map((column) => {
      let screenColumn = new DisplayColumn({ name: column });
      this.subscribeToScreenColumn(screenColumn);
      return screenColumn;
    });

    if (!this.rowHeights) {
      this.rowHeights = new Array(this.table.getRowCount());
    } else if (!Array.isArray(this.rowHeights)) {
      this.rowHeights = expandRowHeights(
        this.rowHeights,
        this.table.getRowCount(),
      );
    }
    this.computeScreenColumnOffsets();
    for (const [index, values] of options.columnFilters ?? []) {
      const column = this.getScreenColumn(index);
      if (column) this.columnFilters.set(column, values);
    }
    const rows = this.table.getRows();
    const savedOrder = options.rowOrder;
    this.setRowOrder(
      rows,
      savedOrder?.length === rows.length
        ? Uint32Array.from(savedOrder)
        : rowIndices(rows.length),
    );
    this.publishedSort = options.publishedSort ?? null;
    if (this.order != null) this.updateScreenRows(false);
  }

  destroy() {
    if (this.destroyed) return;
    this.cancelSort();
    this.rowSortWorker?.dispose();
    this.screenColumns.forEach((column) => {
      this.unsubscribeFromScreenColumn(column);
    });
    this.rowOffsets = [];
    this.rowMetrics = null;
    this.rowHeights = [];
    this.columnOffsets = [];
    this.columnMetrics = null;
    this.screenColumns = [];
    this.screenRows = [];
    this.sourceRows = [];
    this.rowOrder = null;
    this.columnFilters.clear();
    this.screenToModelRowsMap = {};
    this.modelToScreenRowsMap = {};
    this.destroyed = true;
    this.emitter.emit("did-destroy", this);
    this.emitter.dispose();
    this.emitter = null;
    this.subscriptions.dispose();
    this.subscriptions = null;
    this.table = null;
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidAddColumn(callback) {
    return this.emitter.on("did-add-column", callback);
  }

  onDidRemoveColumn(callback) {
    return this.emitter.on("did-remove-column", callback);
  }

  onDidRenameColumn(callback) {
    return this.emitter.on("did-rename-column", callback);
  }

  onDidSwapColumns(callback) {
    return this.emitter.on("did-swap-columns", callback);
  }

  onDidChangeColumnOption(callback) {
    return this.emitter.on("did-change-column-options", callback);
  }

  onDidChangeCellValue(callback) {
    return this.emitter.on("did-change-cell-value", callback);
  }

  onDidAddRow(callback) {
    return this.emitter.on("did-add-row", callback);
  }

  onDidRemoveRow(callback) {
    return this.emitter.on("did-remove-row", callback);
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  onDidChangeLayout(callback) {
    return this.emitter.on("did-change-layout", callback);
  }

  onDidChangeRowHeight(callback) {
    return this.emitter.on("did-change-row-height", callback);
  }

  subscribeToTable() {
    this.subscriptions.add(
      this.table.onDidAddColumn(({ column, index }) => {
        this.adjustSortColumn((order) => (order >= index ? order + 1 : order));
        this.addScreenColumn(index, { name: column });
      }),
    );

    this.subscriptions.add(
      this.table.onDidRemoveColumn(({ column, index }) => {
        const filterRemoved = this.columnFilters.delete(
          this.screenColumns[index],
        );
        const clearSort =
          this.order === index || this.publishedSort?.order === index;
        this.adjustSortColumn((order) => (order > index ? order - 1 : order));
        this.removeScreenColumn(index, column);
        if (clearSort) this.resetSort();
        else if (filterRemoved) this.publishFilters();
      }),
    );

    this.subscriptions.add(
      this.table.onDidRenameColumn(({ newName, oldName, index }) => {
        this.screenColumns[index].setOption("name", newName);
        this.emitter.emit("did-rename-column", {
          screenColumn: this.screenColumns[index],
          oldName,
          newName,
          index,
        });
      }),
    );

    this.subscriptions.add(
      this.table.onDidSwapColumns(({ columnA, columnB }) => {
        this.adjustSortColumn((order) =>
          order === columnA ? columnB : order === columnB ? columnA : order,
        );
        const screenColumnA = this.screenColumns[columnA];
        const screenColumnB = this.screenColumns[columnB];

        this.screenColumns[columnA] = screenColumnB;
        this.screenColumns[columnB] = screenColumnA;

        this.emitter.emit("did-rename-column", {
          columnA,
          screenColumnA,
          columnB,
          screenColumnB,
        });
      }),
    );

    this.subscriptions.add(
      this.table.onDidAddRow(({ index }) => {
        this.rowHeights.splice(index, 0, undefined);
      }),
    );

    this.subscriptions.add(
      this.table.onDidRemoveRow(({ index }) => {
        this.rowHeights.splice(index, 1);
      }),
    );

    this.subscriptions.add(
      this.table.onDidChange((event) => {
        this.sourceRowsChanged(event);
      }),
    );

    this.subscriptions.add(
      this.table.onDidChangeCellValue((event) => {
        if (this.affectsFilters(event)) this.publishFilters();
        let newEvent;
        if (event.positions != null) {
          const { positions, oldValues, newValues } = event;
          newEvent = {
            positions,
            oldValues,
            newValues,
            screenPositions: positions.map((p) => this.screenPosition(p)),
          };
        } else if (event.position != null) {
          const { position, oldValue, newValue } = event;
          newEvent = {
            position,
            oldValue,
            newValue,
            screenPosition: this.screenPosition(position),
          };
        } else if (event.range != null) {
          const { range, oldValues, newValues } = event;
          if (this.order != null || this.hasColumnFilters()) {
            let screenPositions = [];
            range.each((row, column) => {
              screenPositions.push(this.screenPosition([row, column]));
            });
            newEvent = { range, oldValues, newValues, screenPositions };
          } else {
            newEvent = {
              range,
              oldValues,
              newValues,
              screenRange: range.copy(),
            };
          }
        } else {
          newEvent = event;
        }

        this.emitter.emit("did-change-cell-value", newEvent);
        if (this.affectsSort(event)) this.updateScreenRows();
      }),
    );

    this.subscriptions.add(this.table.onDidDestroy(() => this.destroy()));
  }

  subscribeToConfig() {
    this.observeConfig({
      "table-editor.tableEditor.undefinedDisplay": (configUndefinedDisplay) => {
        this.configUndefinedDisplay = configUndefinedDisplay;
      },
      "table-editor.tableEditor.rowHeight": (configRowHeight) => {
        this.configRowHeight = configRowHeight;
        if (this.rowHeights != null && this.screenRows != null) {
          this.computeRowOffsets();
        }
      },
      "table-editor.tableEditor.minimumRowHeight": (configMinimumRowHeight) => {
        this.configMinimumRowHeight = configMinimumRowHeight;
        if (this.rowHeights != null && this.screenRows != null) {
          this.computeRowOffsets();
        }
      },
      "table-editor.tableEditor.columnWidth": (configScreenColumnWidth) => {
        this.configScreenColumnWidth = configScreenColumnWidth;
        if (this.screenColumns != null) {
          this.computeScreenColumnOffsets();
        }
      },
      "table-editor.tableEditor.minimumColumnWidth": (
        configMinimumScreenColumnWidth,
      ) => {
        this.configMinimumScreenColumnWidth = configMinimumScreenColumnWidth;
        if (this.screenColumns != null) {
          this.computeScreenColumnOffsets();
        }
      },
    });
  }

  observeConfig(configs) {
    for (let config in configs) {
      this.subscriptions.add(lumine.config.observe(config, configs[config]));
    }
  }

  isDestroyed() {
    return this.destroyed;
  }

  serialize() {
    let out = {
      deserializer: "table-editor/DisplayTable",
      version: 2,
      rowHeights: compactRowHeights(this.rowHeights),
      tableId: this.table.id,
      columns: this.screenColumns.map((column) => ({ ...column.options })),
    };

    if (this.order != null) {
      out = Object.assign(out, {
        order: this.order,
        direction: this.direction,
      });
      if (
        this.getRowCount() >= WORKER_SORT_ROWS &&
        this.rowOrder.some((model, screen) => model !== screen)
      ) {
        // Saved cursors and ranges refer to the displayed order at snapshot time.
        out.rowOrder = Array.from(this.rowOrder);
        out.publishedSort = this.publishedSort;
      }
    }

    if (this.hasColumnFilters()) out.columnFilters = this.filterEntries();
    return out;
  }

  //     ######   #######  ##       ##     ## ##     ## ##    ##  ######
  //    ##    ## ##     ## ##       ##     ## ###   ### ###   ## ##    ##
  //    ##       ##     ## ##       ##     ## #### #### ####  ## ##
  //    ##       ##     ## ##       ##     ## ## ### ## ## ## ##  ######
  //    ##       ##     ## ##       ##     ## ##     ## ##  ####       ##
  //    ##    ## ##     ## ##       ##     ## ##     ## ##   ### ##    ##
  //     ######   #######  ########  #######  ##     ## ##    ##  ######

  getScreenColumns() {
    return this.screenColumns.slice();
  }

  getScreenColumnCount() {
    return this.screenColumns.length;
  }

  getScreenColumn(index) {
    return this.screenColumns[index];
  }

  getScreenColumnIndex(column) {
    return this.screenColumns.indexOf(column);
  }

  getLastColumnIndex() {
    return this.screenColumns.length - 1;
  }

  getContentWidth() {
    return this.columnMetrics?.totalSize || 0;
  }

  getScreenColumnWidth() {
    return this.screenColumnWidth != null
      ? this.screenColumnWidth
      : this.configScreenColumnWidth;
  }

  getMinimumScreenColumnWidth() {
    return this.minimumScreenColumnWidth != null
      ? this.minimumScreenColumnWidth
      : this.configMinimumScreenColumnWidth;
  }

  setScreenColumnOptions(index, options) {
    const column = this.getScreenColumn(index);
    column && column.setOptions(options);
  }

  setScreenColumnWidth(minimumScreenColumnWidth) {
    this.minimumScreenColumnWidth = minimumScreenColumnWidth;
    this.computeScreenColumnOffsets();
  }

  getScreenColumnWidthAt(index) {
    const screenColumn = this.screenColumns[index];
    return screenColumn && screenColumn.width != null
      ? screenColumn.width
      : this.getScreenColumnWidth();
  }

  setScreenColumnWidthAt(index, width) {
    const minWidth = this.getMinimumScreenColumnWidth();
    if (width < minWidth) {
      width = minWidth;
    }

    const screenColumn = this.screenColumns[index];
    if (screenColumn) {
      screenColumn.width = width;
    }
    this.emitter.emit("did-change-layout", this);
  }

  getScreenColumnAlignAt(index) {
    return this.screenColumns[index] && this.screenColumns[index].align;
  }

  setScreenColumnAlignAt(index, align) {
    const screenColumn = this.screenColumns[index];
    if (screenColumn) {
      screenColumn.align = align;
    }
    this.emitter.emit("did-change-layout", this);
  }

  getScreenColumnOffsetAt(column) {
    return this.columnMetrics?.offsetAt(column) || 0;
  }

  getScreenColumnIndexAtPixelPosition(position) {
    return this.columnMetrics?.indexAt(position) ?? -1;
  }

  addColumn(name, options = {}, transaction = true) {
    this.addColumnAt(this.screenColumns.length, name, options, transaction);
  }

  addColumnAt(index, column, options = {}, transaction = true) {
    this.table.addColumnAt(index, column, transaction);
    this.setScreenColumnOptions(index, options);

    if (transaction) {
      const columnOptions = { ...options };

      this.table.amendLastTransaction({
        undo: (commit) => commit.undo(),
        redo: (commit) => {
          commit.redo();
          this.getScreenColumn(index).setOptions(columnOptions);
        },
      });
    }
  }

  addScreenColumn(index, options) {
    const screenColumn = new DisplayColumn(options);
    this.subscribeToScreenColumn(screenColumn);
    this.screenColumns.splice(index, 0, screenColumn);
    this.computeScreenColumnOffsets();
    this.emitter.emit("did-add-column", {
      screenColumn,
      column: options.name,
      index,
    });
  }

  removeColumn(column, transaction = true) {
    this.removeColumnAt(this.table.getColumnIndex(column), transaction);
  }

  removeColumnAt(index, transaction = true) {
    const screenColumn = this.screenColumns[index];
    this.table.removeColumnAt(index, transaction);

    if (transaction) {
      const columnOptions = { ...screenColumn.options };

      this.table.amendLastTransaction({
        undo: (commit) => {
          commit.undo();
          this.getScreenColumn(index).setOptions(columnOptions);
        },
        redo: (commit) => commit.redo(),
      });
    }
  }

  removeScreenColumn(index, column) {
    const screenColumn = this.screenColumns[index];
    this.unsubscribeFromScreenColumn(screenColumn);
    this.screenColumns.splice(index, 1);
    this.computeScreenColumnOffsets();
    this.emitter.emit("did-remove-column", { screenColumn, column, index });
  }

  removeScreenColumnsInRange(range, transaction = true) {
    range = this.columnRangeFrom(range);

    rangeArray(range.start, range.end)
      .reverse()
      .forEach((index) => {
        this.removeColumnAt(index, transaction);
      });
  }

  computeScreenColumnOffsets() {
    const sizes = this.screenColumns.map((column) => column.options.width);
    if (!this.columnMetrics) {
      this.columnMetrics = new AxisMetrics({
        count: this.screenColumns.length,
        defaultSize: this.getScreenColumnWidth(),
        sizes,
      });
    } else {
      this.columnMetrics.setDefaultSize(this.getScreenColumnWidth());
      this.columnMetrics.setItems(this.screenColumns.length, sizes);
    }
  }

  subscribeToScreenColumn(screenColumn) {
    const subs = new CompositeDisposable();
    this.screenColumnsSubscriptions.set(screenColumn, subs);

    subs.add(
      screenColumn.onDidChangeName(({ newName }) => {
        const columnIndex = this.getScreenColumnIndex(screenColumn);
        this.table.changeColumnNameAt(columnIndex, newName);
      }),
    );

    subs.add(
      screenColumn.onDidChangeOption((event) => {
        const newEvent = { ...event };
        newEvent.index = this.screenColumns.indexOf(event.column);
        this.emitter.emit("did-change-column-options", newEvent);

        if (event.option === "width") {
          this.columnMetrics.setSize(
            newEvent.index,
            event.column.options.width,
          );
        }
      }),
    );
  }

  unsubscribeFromScreenColumn(screenColumn) {
    const subs = this.screenColumnsSubscriptions.get(screenColumn);
    this.screenColumnsSubscriptions.delete(screenColumn);
    subs && subs.dispose();
  }

  //    ########   #######  ##      ##  ######
  //    ##     ## ##     ## ##  ##  ## ##    ##
  //    ##     ## ##     ## ##  ##  ## ##
  //    ########  ##     ## ##  ##  ##  ######
  //    ##   ##   ##     ## ##  ##  ##       ##
  //    ##    ##  ##     ## ##  ##  ## ##    ##
  //    ##     ##  #######   ###  ###   ######

  screenRowToModelRow(row) {
    return this.screenToModelRowsMap[row];
  }

  modelRowToScreenRow(row) {
    const screenRow = this.modelToScreenRowsMap[row];
    return screenRow === -1 ? undefined : screenRow;
  }

  getScreenRows() {
    return this.screenRows.slice();
  }

  getScreenRowCount() {
    return this.screenRows.length;
  }

  getScreenRow(row) {
    return this.table.getRow(this.screenRowToModelRow(row));
  }

  getLastRowIndex() {
    return this.screenRows.length - 1;
  }

  getScreenRowHeightAt(row) {
    return this.getRowHeightAt(this.screenRowToModelRow(row));
  }

  setScreenRowHeightAt(row, height) {
    this.setRowHeightAt(this.screenRowToModelRow(row), height);
  }

  getScreenRowOffsetAt(row) {
    return this.rowMetrics?.offsetAt(row) || 0;
  }

  getContentHeight() {
    return this.rowMetrics?.totalSize || 0;
  }

  getRowHeight() {
    return this.rowHeight != null ? this.rowHeight : this.configRowHeight;
  }

  getMinimumRowHeight() {
    return this.minimumRowHeight != null
      ? this.minimumRowHeight
      : this.configMinimumRowHeight;
  }

  setRowHeight(rowHeight) {
    this.rowHeight = rowHeight;
    this.computeRowOffsets();
  }

  setRowHeights(rowHeights = []) {
    this.rowHeights = rowHeights;
    this.computeRowOffsets();
    this.emitter.emit("did-change-layout", this);
  }

  getRowHeightAt(index) {
    return this.rowHeights[index] != null
      ? this.rowHeights[index]
      : this.getRowHeight();
  }

  setRowHeightAt(index, height) {
    const minHeight = this.getMinimumRowHeight();
    if (height < minHeight) {
      height = minHeight;
    }
    this.rowHeights[index] = height;
    const screenRow = this.modelRowToScreenRow(index);
    if (screenRow != null) this.rowMetrics.setSize(screenRow, height);
    this.emitter.emit("did-change-row-height", { height, row: index });
    this.emitter.emit("did-change-layout", this);
  }

  getRowOffsetAt(index) {
    return this.getScreenRowOffsetAt(this.modelRowToScreenRow(index));
  }

  getScreenRowIndexAtPixelPosition(position) {
    return this.rowMetrics?.indexAt(position) ?? -1;
  }

  getRowIndexAtPixelPosition(position) {
    return this.screenRowToModelRow(
      this.getScreenRowIndexAtPixelPosition(position),
    );
  }

  addRow(row, options = {}, transaction = true) {
    this.addRowAt(this.table.getRowCount(), row, options, transaction);
  }

  addRowAt(index, row, options = {}, transaction = true) {
    this.table.addRowAt(index, row, false, transaction);
    if (options.height != null) {
      this.setRowHeightAt(index, options.height);
    }

    if (transaction) {
      const rowOptions = { ...options };
      this.table.amendLastTransaction({
        undo: (commit) => commit.undo(),
        redo: (commit) => {
          commit.redo();
          if (rowOptions.height != null) {
            this.setRowHeightAt(index, rowOptions.height);
          }
        },
      });
    }

    const modelIndex = this.screenRowToModelRow(index);
    this.emitter.emit("did-add-row", {
      row,
      screenIndex: index,
      index: modelIndex,
    });
  }

  addRows(rows, options = {}, transaction = true) {
    this.addRowsAt(this.table.getRowCount(), rows, options, transaction);
  }

  addRowsAt(index, rows, options = {}, transaction = true) {
    const modelIndex = this.screenRowToModelRow(index);
    rows = rows.slice();

    this.table.addRowsAt(index, rows, transaction);
    rows.forEach((row, i) => {
      if (options[i] && options[i].height != null) {
        this.setRowHeightAt(index + i, options[i].height);
      }
      this.emitter.emit("did-add-row", {
        row,
        screenIndex: index,
        index: modelIndex,
      });
    });

    if (transaction) {
      const rowOptions = { ...options };
      this.table.amendLastTransaction({
        undo: (commit) => commit.undo(),
        redo: (commit) => {
          commit.redo();
          rows.forEach((row, i) => {
            if (rowOptions[i] && rowOptions[i].height != null) {
              this.setRowHeightAt(index + i, rowOptions[i].height);
            }
          });
        },
      });
    }
  }

  removeRow(row, transaction = true) {
    this.removeRowAt(this.table.getRowIndex(row), transaction);
  }

  removeRowAt(index, transaction = true) {
    const rowHeight = this.rowHeights[index];
    this.table.removeRowAt(index, false, transaction);

    if (transaction) {
      this.table.amendLastTransaction({
        undo: (commit) => {
          commit.undo();
          this.setRowHeightAt(index, rowHeight);
        },
        redo: (commit) => commit.redo(),
      });
    }
  }

  removeScreenRowAt(row, transaction = true) {
    this.removeRowAt(this.screenRowToModelRow(row), transaction);
  }

  removeRowsInRange(range, transaction = true) {
    range = this.rowRangeFrom(range);

    const rowHeights = rangeArray(range.start, range.end).map(
      (i) => this.rowHeights[i],
    );

    this.table.removeRowsInRange(range, transaction);

    if (transaction) {
      this.table.amendLastTransaction({
        undo: (commit) => {
          commit.undo();
          rangeArray(range.start, range.end, false).map((i) =>
            this.setRowHeightAt(i, rowHeights[i - range.start]),
          );
        },
        redo: (commit) => commit.redo(),
      });
    }
  }

  removeRowsInScreenRange(range, transaction = true) {
    range = this.table.rowRangeFrom(range);
    if (this.order == null && !this.hasColumnFilters())
      return this.removeRowsInRange(range, transaction);

    return this.removeRowsAtIndices(
      Array.from(this.screenToModelRowsMap.slice(range.start, range.end)),
      transaction,
    );
  }

  removeRowsAtIndices(indices, transaction = true) {
    if (!indices.length) return;
    const heights = indices.map((index) => this.rowHeights[index]);
    this.table.removeRowsAtIndices(indices, transaction);
    if (transaction) {
      return this.table.amendLastTransaction({
        undo: (commit) => {
          commit.undo();
          indices.forEach((index, i) => this.setRowHeightAt(index, heights[i]));
        },
        redo: (commit) => commit.redo(),
      });
    }
  }

  computeRowOffsets() {
    const sizes = new Array(this.getScreenRowCount());
    for (let screen = 0; screen < sizes.length; screen++) {
      sizes[screen] = this.rowHeights[this.screenToModelRowsMap[screen]];
    }
    if (!this.rowMetrics) {
      this.rowMetrics = new AxisMetrics({
        count: this.getScreenRowCount(),
        defaultSize: this.getRowHeight(),
        sizes,
      });
    } else {
      this.rowMetrics.setDefaultSize(this.getRowHeight());
      this.rowMetrics.setItems(this.getScreenRowCount(), sizes);
    }
  }

  setRowOrder(rows, indices) {
    // Keep the full source permutation independent of the screen projection.
    this.sourceRows = rows;
    this.rowOrder = indices;
    this.setScreenRows(rows, indices);
  }

  setScreenRows(rows, indices) {
    if (this.hasColumnFilters()) {
      const matches = this.columnFilters.matcher((column) =>
        this.getScreenColumnIndex(column),
      );
      indices = indices.filter((index) => matches(rows[index]));
    }

    this.screenToModelRowsMap = indices;
    this.modelToScreenRowsMap = new Int32Array(rows.length);
    if (indices.length !== rows.length) this.modelToScreenRowsMap.fill(-1);
    this.screenRows = new Array(indices.length);
    for (let screen = 0; screen < indices.length; screen++) {
      const model = indices[screen];
      this.modelToScreenRowsMap[model] = screen;
      this.screenRows[screen] = rows[model];
    }
    this.computeRowOffsets();
  }

  emitRowOrderChange(previousToModel, event) {
    const modelToScreen = this.modelToScreenRowsMap;
    this.emitter.emit("did-change", {
      oldScreenRange: { start: 0, end: previousToModel.length },
      newScreenRange: { start: 0, end: this.getScreenRowCount() },
      ...event,
      screenRowForPreviousRow: (previous) => {
        const screenRow = modelToScreen[previousToModel[previous]];
        return screenRow === -1 ? undefined : screenRow;
      },
    });
  }

  sourceRowsChanged(event) {
    this.cancelSort();
    const rows = this.table.getRows();
    if (event.rowOrder) {
      this.rowHeights = Array.from(
        event.rowOrder,
        (row) => this.rowHeights[row],
      );
    }

    if (
      this.order == null &&
      !this.publishedSort &&
      !event.rowOrder &&
      !this.hasColumnFilters()
    ) {
      this.setRowOrder(rows, rowIndices(rows.length));
      this.emitter.emit("did-change", event);
      return;
    }

    const rebased = this.rebaseSourceRows(rows, event.rowOrder);
    const previous = Int32Array.from(
      this.screenToModelRowsMap,
      (index) => rebased[index],
    );
    if (this.sortInWorker()) {
      // Retain the displayed order of surviving rows while recalculating it.
      const indices = new Uint32Array(rows.length);
      const seen = new Uint8Array(rows.length);
      let screen = 0;
      for (const index of this.rowOrder) {
        const model = rebased[index];
        if (model < 0 || seen[model]) continue;
        seen[model] = 1;
        indices[screen++] = model;
      }
      for (let model = 0; model < rows.length; model++) {
        if (!seen[model]) indices[screen++] = model;
      }
      this.setRowOrder(rows, indices);
      this.emitRowOrderChange(previous, event);
      if (this.sortInWorker() && !this.sortJob) this.updateScreenRows();
    } else {
      this.setRowOrder(rows, this.sortLocally(rows));
      this.setPublishedSort();
      this.emitRowOrderChange(previous, event);
    }
  }

  rebaseSourceRows(rows, rowOrder) {
    if (rowOrder) {
      const nextByModel = new Uint32Array(rowOrder.length);
      rowOrder.forEach((previous, next) => {
        nextByModel[previous] = next;
      });
      return nextByModel;
    }
    const nextByRow = new Map();
    rows.forEach((row, index) => nextByRow.set(row, index));
    return Int32Array.from(this.sourceRows, (row) => nextByRow.get(row) ?? -1);
  }

  adjustSortColumn(transform) {
    if (typeof this.order === "number") this.order = transform(this.order);
    if (typeof this.publishedSort?.order === "number") {
      this.publishedSort = {
        ...this.publishedSort,
        order: transform(this.publishedSort.order),
      };
    }
  }

  affectsSort({ position, positions, range }) {
    if (this.order == null) return false;
    if (typeof this.order === "function") return true;
    if (position) return position.column === this.order;
    if (positions) {
      return positions.some(
        (position) => Point.fromObject(position).column === this.order,
      );
    }
    if (range) return range.containsColumn(this.order);
    return true;
  }

  cancelSort() {
    this.rowSortWorker?.cancel();
    this.sortJob = null;
  }

  publishSort(rows, indices, emit = true) {
    const previous = this.screenToModelRowsMap;
    this.setRowOrder(rows, indices);
    this.setPublishedSort();
    if (emit) this.emitRowOrderChange(previous);
    return true;
  }

  setPublishedSort() {
    this.publishedSort =
      this.order == null
        ? null
        : { order: this.order, direction: this.direction };
  }

  sortInWorker() {
    return (
      typeof this.order === "number" && this.getRowCount() >= WORKER_SORT_ROWS
    );
  }

  updateScreenRows(emit = true) {
    this.cancelSort();

    if (this.sortInWorker()) {
      this.rowSortWorker ??= new RowSortWorker();
      const job = (this.sortJob = {});
      // The display owns publication. Superseded jobs cannot mutate view state.
      const result = this.rowSortWorker.sort(() => {
        const column = this.order;
        return this.table.getRows().map((row) => `${row[column]}`);
      }, this.direction);
      job.result = result.then(
        (indices) => {
          if (this.sortJob !== job) return false;
          this.sortJob = null;
          if (!indices) return this.restorePublishedSort();
          this.publishSort(this.table.getRows(), indices);
          if (
            job.apply?.isCurrent() &&
            this.rowOrder === indices &&
            !this.sortJob
          ) {
            job.apply.applied = this.applyPublishedSort();
          }
          return true;
        },
        (error) => {
          if (this.sortJob !== job) return false;
          this.sortJob = null;
          lumine.notifications.addError("Unable to sort table rows", {
            detail: error.message,
            dismissable: true,
          });
          return this.restorePublishedSort();
        },
      );
      return job.result;
    }

    const rows = this.table.getRows();
    return this.publishSort(rows, this.sortLocally(rows), emit);
  }

  sortLocally(rows) {
    const { order, direction } = this;
    if (typeof order === "number") {
      const keys = rows.map((row) => `${row[order]}`);
      return sortRowIndices(keys, direction);
    }

    const indices = rowIndices(rows.length);
    if (typeof order === "function") {
      indices.sort(
        (left, right) => order(rows[left], rows[right]) || left - right,
      );
    }
    return indices;
  }

  restorePublishedSort() {
    this.order = this.publishedSort?.order ?? null;
    this.direction = this.publishedSort?.direction;
    if (this.publishedSort) {
      this.emitter.emit("did-change", {});
    } else {
      const rows = this.table.getRows();
      this.publishSort(rows, rowIndices(rows.length));
    }
    return false;
  }

  hasColumnFilters() {
    return this.columnFilters.size > 0;
  }

  isColumnFiltered(index) {
    return this.columnFilters.has(this.getScreenColumn(index));
  }

  getColumnFilter(index) {
    return this.columnFilters.get(this.getScreenColumn(index));
  }

  getColumnFilterValues(index) {
    return this.columnFilters.facets(
      this.table.getRows(),
      this.getScreenColumn(index),
      (column) => this.getScreenColumnIndex(column),
    );
  }

  setColumnFilter(index, values) {
    const column = this.getScreenColumn(index);
    if (!column || !this.columnFilters.set(column, values)) return false;
    this.publishFilters();
    return true;
  }

  resetColumnFilters() {
    if (!this.columnFilters.clear()) return false;
    this.publishFilters();
    return true;
  }

  filterEntries() {
    const entries = [];
    for (let index = 0; index < this.screenColumns.length; index++) {
      const values = this.getColumnFilter(index);
      if (values) entries.push([index, [...values]]);
    }
    return entries;
  }

  publishFilters() {
    const previous = this.screenToModelRowsMap;
    this.setScreenRows(this.sourceRows, this.rowOrder);
    this.emitRowOrderChange(previous);
  }

  affectsFilters({ position, positions, range }) {
    if (!this.hasColumnFilters()) return false;
    if (position) return this.isColumnFiltered(position.column);
    if (positions) {
      return positions.some((position) =>
        this.isColumnFiltered(Point.fromObject(position).column),
      );
    }
    if (range) {
      return this.screenColumns.some(
        (column, index) =>
          this.columnFilters.has(column) && range.containsColumn(index),
      );
    }
    return true;
  }

  //     ######  ######## ##       ##        ######
  //    ##    ## ##       ##       ##       ##    ##
  //    ##       ##       ##       ##       ##
  //    ##       ######   ##       ##        ######
  //    ##       ##       ##       ##             ##
  //    ##    ## ##       ##       ##       ##    ##
  //     ######  ######## ######## ########  ######

  getValueAtScreenPosition(position) {
    const { row, column } = Point.fromObject(position);
    return this.screenRows[row]?.[column];
  }

  setValueAtScreenPosition(position, value, transaction = true) {
    const modelPosition = this.modelPosition(position);
    if (modelPosition.row >= 0)
      this.setValueAtPosition(modelPosition, value, false, transaction);
  }

  setValuesAtScreenPositions(positions, values, transaction = true) {
    const modelPositions = [];
    const modelValues = [];
    for (let index = 0; index < positions.length; index++) {
      const position = this.modelPosition(positions[index]);
      if (position.row < 0) continue;
      modelPositions.push(position);
      modelValues.push(values[index % values.length]);
    }
    if (modelPositions.length)
      this.setValuesAtPositions(modelPositions, modelValues, transaction);
  }

  setValuesInScreenRange(range, values, transaction = true) {
    range = Range.fromObject(range);

    if (this.order != null || this.hasColumnFilters()) {
      this.setValuesInScreenRanges([{ range, values }], transaction);
    } else {
      this.setValuesInRange(range, values, transaction);
    }
  }

  setValuesInScreenRanges(updates, transaction = true) {
    const positions = [];
    const newValues = [];
    const columnCount = this.getColumnCount();
    const rowCount = this.getScreenRowCount();
    const visited = updates.length > 1 ? new Map() : null;

    // Resolve every destination before edits can change the visible rows.
    for (const { range, values } of updates) {
      for (
        let row = range.start.row;
        row < Math.min(rowCount, range.end.row);
        row++
      ) {
        const modelRow = this.screenRowToModelRow(row);
        if (modelRow == null) continue;
        const valueRow = values[(row - range.start.row) % values.length];
        for (
          let column = Math.max(0, range.start.column);
          column < Math.min(columnCount, range.end.column);
          column++
        ) {
          const value =
            valueRow[(column - range.start.column) % values[0].length];
          const key = modelRow * columnCount + column;
          const existing = visited?.get(key);
          if (existing != null) {
            newValues[existing] = value;
          } else {
            visited?.set(key, positions.length);
            positions.push(new Point(modelRow, column));
            newValues.push(value);
          }
        }
      }
    }
    if (positions.length)
      this.setValuesAtPositions(positions, newValues, transaction);
  }

  getScreenPositionAtPixelPosition(x, y) {
    if (x == null || y == null) {
      return;
    }

    const row = this.getScreenRowIndexAtPixelPosition(y);
    const column = this.getScreenColumnIndexAtPixelPosition(x);

    return new Point(row, column);
  }

  getPositionAtPixelPosition(x, y) {
    const position = this.getScreenPositionAtPixelPosition(x, y);
    position.row = this.screenRowToModelRow(position.row);
    return position;
  }

  screenPosition(position) {
    const { row, column } = Point.fromObject(position);

    return new Point(this.modelRowToScreenRow(row) ?? -1, column);
  }

  modelPosition(position) {
    const { row, column } = Point.fromObject(position);

    return new Point(this.screenRowToModelRow(row) ?? -1, column);
  }

  getScreenCellPosition(position) {
    position = Point.fromObject(position);
    return {
      top: this.getScreenRowOffsetAt(position.row),
      left: this.getScreenColumnOffsetAt(position.column),
    };
  }

  getScreenCellRect(position) {
    const { top, left } = this.getScreenCellPosition(position);

    const width = this.getScreenColumnWidthAt(position.column);
    const height = this.getScreenRowHeightAt(position.row);

    return { top, left, width, height };
  }

  //     ######   #######  ########  ########
  //    ##    ## ##     ## ##     ##    ##
  //    ##       ##     ## ##     ##    ##
  //     ######  ##     ## ########     ##
  //          ## ##     ## ##   ##      ##
  //    ##    ## ##     ## ##    ##     ##
  //     ######   #######  ##     ##    ##

  sortBy(order, direction = 1) {
    this.order =
      typeof order === "string" ? this.table.getColumnIndex(order) : order;
    this.direction = direction ?? 1;
    return this.updateScreenRows();
  }

  applySort(isCurrent = () => true) {
    if (this.sortJob) {
      const apply = { isCurrent, applied: false };
      this.sortJob.apply = apply;
      return this.sortJob.result.then(() => apply.applied);
    }
    return isCurrent() && this.applyPublishedSort();
  }

  applyPublishedSort() {
    if (this.order == null) return false;
    const { order, direction } = this;
    const indices = this.rowOrder;
    this.order = null;
    this.rowSortWorker?.dispose();
    this.table.reorderRows(indices);
    this.table.amendLastTransaction({
      undo: (commit) => {
        commit.undo();
        if (!this.destroyed) this.sortBy(order, direction);
      },
      redo: (commit) => {
        this.order = null;
        this.rowSortWorker?.dispose();
        commit.redo();
      },
    });
    return true;
  }

  toggleSortDirection() {
    return this.sortBy(this.order, this.direction === -1 ? 1 : -1);
  }

  resetSort() {
    this.order = null;
    this.rowSortWorker?.dispose();
    return this.updateScreenRows();
  }
}
module.exports = DisplayTable.initClass();
