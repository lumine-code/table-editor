"use strict";

const { Point, CompositeDisposable } = require("lumine");
const columnName = require("../model/column-name");
const disposableEvent = require("../disposable-event");
const registerElement = require("../register-element");
const TableEditor = require("../model/table-editor");
const TableGridAdapter = require("./table-grid-adapter");
const GoToCellElement = require("./go-to-cell-element");
const ColumnFilterElement = require("./column-filter-element");
const tableCommands = require("./table-element-commands");
const {
  CELL_UNITS,
  NAME_UNITS,
  checkLength,
} = require("../delimited/text-budget");

const px = (value) => `${value}px`;

const stopPropagationAndDefault = (f) =>
  function (e) {
    e.stopPropagation();
    e.preventDefault();
    return f && f.call(this, e);
  };

const stopPropagation = (f) =>
  function (e) {
    e.stopPropagation();
    return f && f.call(this, e);
  };

class TableElement extends HTMLElement {
  static get observedAttributes() {
    return ["read-only"];
  }

  //     ######  ##     ## ########
  //    ##    ## ###   ### ##     ##
  //    ##       #### #### ##     ##
  //    ##       ## ### ## ##     ##
  //    ##       ##     ## ##     ##
  //    ##    ## ##     ## ##     ##
  //     ######  ##     ## ########

  static registerCommands() {
    tableCommands.registerCommands();
  }

  static disposeCommands() {
    tableCommands.disposeCommands();
  }

  constructor() {
    super();
  }

  initialize() {
    if (this.elementInitialized) return this;
    this.elementInitialized = true;
    this.setAttribute("data-context-menu-boundary", "");
    this.readOnly = this.hasAttribute("read-only");
    this.subscriptions = new CompositeDisposable();
    this.subscriptions.add(
      lumine.views.addWindowParticipant(this, {
        prepareWindowChange: () => {
          this.columnFilter?.close();
          this.fitController?.abort();
          return this.grid?.getScrollState();
        },
        didAttachToWindow: ({ document }) => this.grid?.bindDocument(document),
        didChangeWindow: ({ targetWindow, state }) => {
          this.grid?.bindDocument(targetWindow.getDocument());
          if (state) this.grid?.setScrollState(state);
          this.positionTextEditor();
        },
        cancelWindowChange: ({ state }) => {
          if (state) this.grid?.setScrollState(state);
        },
      }),
    );
    this.subscriptions.add(
      disposableEvent(this, "mousedown", () => this.focus()),
      {
        dispose: () => {
          this.textEditorSubscriptions?.dispose();
          this.textEditorSubscriptions = null;
          this.editor?.destroy();
          this.editor = null;
          this.editorElement = null;
          this.fitController?.abort();
          this.gridAdapter?.destroy();
          this.gridAdapter = null;
        },
      },
    );
    return this;
  }

  attributeChangedCallback(attrName, oldVal, newVal) {
    switch (attrName) {
      case "read-only":
        this.readOnly = newVal != null;
        this.gridAdapter?.setReadOnly(this.readOnly);
        if (this.readOnly && this.editing) {
          this.stopEdit();
          this.columnUnderEdit = null;
          this.columnUnderEditIndex = null;
        }
        lumine.commands.invalidateAvailability();
    }
  }

  getUndefinedDisplay() {
    return (
      this.undefinedDisplay ||
      lumine.config.get("table-editor.tableEditor.undefinedDisplay")
    );
  }

  //        ###    ######## ########    ###     ######  ##     ##
  //       ## ##      ##       ##      ## ##   ##    ## ##     ##
  //      ##   ##     ##       ##     ##   ##  ##       ##     ##
  //     ##     ##    ##       ##    ##     ## ##       #########
  //     #########    ##       ##    ######### ##       ##     ##
  //     ##     ##    ##       ##    ##     ## ##    ## ##     ##
  //     ##     ##    ##       ##    ##     ##  ######  ##     ##

  connectedCallback() {
    this.initialize();
    if (this.getModel() == null) {
      this.buildModel();
    }
    this.restoreCopyScroll();
  }

  connectedMoveCallback() {}

  disconnectedCallback() {
    this.columnFilter?.close();
  }

  restoreCopyScroll() {
    const table = this.tableEditor;
    const state = table?.pendingScrollState;
    if (!state) return;
    lumine.views.updateDocument(() => {
      if (
        this.destroyed ||
        !this.isConnected ||
        !this.grid ||
        this.tableEditor !== table ||
        table.pendingScrollState !== state ||
        !this.checkVisibility()
      )
        return;
      this.grid.setScrollState(state);
      if (table.pendingScrollState === state) table.pendingScrollState = null;
    });
  }

  destroy() {
    this.tableEditor?.destroy();
  }

  isDestroyed() {
    return this.destroyed;
  }

  //    ##     ##  #######  ########  ######## ##
  //    ###   ### ##     ## ##     ## ##       ##
  //    #### #### ##     ## ##     ## ##       ##
  //    ## ### ## ##     ## ##     ## ######   ##
  //    ##     ## ##     ## ##     ## ##       ##
  //    ##     ## ##     ## ##     ## ##       ##
  //    ##     ##  #######  ########  ######## ########

  getModel() {
    return this.tableEditor;
  }

  buildModel() {
    const model = new TableEditor();
    model.addColumn("untitled");
    model.addRow();
    this.setModel(model);
  }

  setModel(table) {
    this.initialize();
    if (this.isDestroyed()) {
      throw new Error("Can't set the model of a destroyed TableElement");
    }
    if (!table) {
      return;
    }

    if (this.tableEditor) {
      this.unsetModel();
    }

    this.tableEditor = table;
    let hasColumnFilters = table.hasColumnFilters();
    const onColumnsChanged = () => {
      lumine.commands.invalidateAvailability();
      this.updateColumnFilter();
    };
    this.modelSubscriptions = new CompositeDisposable();
    const subscriptions = this.modelSubscriptions;
    subscriptions.add(
      this.tableEditor.onDidDestroy(() => {
        this.unsetModel();
        this.subscriptions.dispose();
        this.destroyed = true;
        this.subscriptions = null;
        this.remove();
      }),
      table.onDidChange(() => {
        this.updateColumnFilter();
        const filtered = table.hasColumnFilters();
        if (hasColumnFilters !== filtered) {
          hasColumnFilters = filtered;
          lumine.commands.invalidateAvailability();
        }
      }),
      table.onDidChangeCellValue(() => this.updateColumnFilter()),
      table.onDidChangeColumnOption(() => this.updateColumnFilter()),
      table.onDidAddColumn(onColumnsChanged),
      table.onDidRemoveColumn(onColumnsChanged),
    );
    this.ensureGridAdapter();
    subscriptions.add(
      table.bindScrollState(() =>
        this.lastScrollState && !this.checkVisibility()
          ? { ...this.lastScrollState }
          : this.grid?.getScrollState(),
      ),
      table.onDidChange(({ screenRowForPreviousRow }) => {
        if (this.editingKind !== "cell") return;
        if (!this.isCurrentCellEditCursor(table.getLastCursor())) {
          this.stopEdit();
        } else if (screenRowForPreviousRow) {
          this.makeCellVisible(table.getCursorScreenPosition());
          this.positionTextEditor();
        }
      }),
    );
    this.gridAdapter.syncData();
    if (this.isConnected) this.restoreCopyScroll();
  }

  unsetModel() {
    this.columnFilter?.close();
    this.modelSubscriptions?.dispose();
    this.modelSubscriptions = null;
    this.gridAdapter?.destroy();
    this.gridAdapter = null;
    this.lastScrollState = null;
    this.tableEditor = null;
  }

  get grid() {
    return this.gridAdapter?.grid;
  }

  ensureGridAdapter() {
    if (this.gridAdapter || !this.tableEditor) return;
    this.gridAdapter = new TableGridAdapter({
      host: this,
      model: this.tableEditor,
      readOnly: this.readOnly,
      callbacks: {
        isEditing: () => this.isEditing(),
        onPointerDown: (hit, event) => {
          if (this.isEditing()) this.stopEdit();
          return !(hit.zone === "column" && event.detail > 1);
        },
        onEditCell: () => this.startCellEdit(),
        onEditColumn: (column) => this.startColumnEdit(column),
        onContextMenu: (hit) => this.setContextMenuTarget(hit),
        onScroll: (state) => {
          // A hidden element can report zero offsets until the next layout.
          // Reuse the grid's notification instead of measuring it again.
          this.lastScrollState = state;
          this.positionTextEditor();
          this.columnFilter?.position();
        },
        onGeometryChange: () => {
          this.positionTextEditor();
          if (this.tableEditor?.pendingScrollState) this.restoreCopyScroll();
        },
        onType: (text) => this.startCellEdit(text),
        onError: (error) =>
          lumine.notifications.addError("Table Editor grid failed", {
            detail: error.message,
            persistent: true,
          }),
      },
    });
  }

  sortColumn(direction) {
    const column =
      this.contextMenuColumn != null
        ? this.contextMenuColumn
        : this.tableEditor.getCursorPosition().column;
    this.gridAdapter.requestSort(column, direction, "context-menu");
  }

  filterColumnIndex(detail) {
    return detail?.columnHeader
      ? this.contextMenuColumn
      : this.tableEditor?.getLastCursor()?.getPosition().column;
  }

  openColumnFilter(index) {
    const model = this.tableEditor;
    const column = model?.getScreenColumn(index);
    if (!column || !this.isConnected) return;

    this.columnFilter?.close();
    if (this.isEditing()) this.stopEdit();
    this.makeColumnVisible(index);

    const filter = new ColumnFilterElement();
    this.columnFilter = filter;
    this.filterColumn = column;
    filter.open({
      host: this,
      anchor: {
        getBoundingClientRect: () =>
          this.gridAdapter.getColumnRect(model.getScreenColumnIndex(column)) ??
          this.getBoundingClientRect(),
      },
      ...this.columnFilterOptions(index),
      onApply: (values) => {
        const index = model.getScreenColumnIndex(column);
        if (index >= 0) model.setColumnFilter(index, values);
        this.makeCellVisible(model.getCursorScreenPosition());
        this.focus();
      },
      onClose: () => {
        if (this.columnFilter !== filter) return;
        this.columnFilter = null;
        this.filterColumn = null;
      },
    });
    return filter;
  }

  columnFilterOptions(index) {
    const model = this.tableEditor;
    return {
      title: model.getScreenColumn(index).name || columnName(index),
      values: model.getColumnFilterValues(index),
      selected: model.getColumnFilter(index),
    };
  }

  updateColumnFilter() {
    if (!this.columnFilter || this.filterUpdatePending) return;
    this.filterUpdatePending = true;
    queueMicrotask(() => {
      this.filterUpdatePending = false;
      const filter = this.columnFilter;
      if (!filter) return;
      const index = this.tableEditor.getScreenColumnIndex(this.filterColumn);
      if (index < 0) filter.close();
      else filter.update(this.columnFilterOptions(index));
    });
  }

  clearColumnFilters() {
    this.columnFilter?.close();
    this.tableEditor.resetColumnFilters();
    this.makeCellVisible(this.tableEditor.getCursorScreenPosition());
  }

  setContextMenuTarget(hit) {
    this.contextMenuRow = hit?.row ?? null;
    this.contextMenuColumn = hit?.column ?? null;
    this.dataset.contextZone =
      hit?.zone === "body"
        ? "cell"
        : hit?.zone === "column"
          ? "column"
          : hit?.zone === "row"
            ? "row"
            : "corner";
  }

  insertRowBefore() {
    if (!this.readOnly) {
      this.tableEditor.insertRowBefore();
    }
  }

  insertRowAfter() {
    if (!this.readOnly) {
      this.tableEditor.insertRowAfter();
    }
  }

  deleteSelectedRows() {
    if (!this.readOnly) {
      this.tableEditor.deleteSelectedRows();
    }
  }

  makeRowVisible(row) {
    this.gridAdapter?.scrollRowIntoView(row);
  }

  async fitRowToContent(row) {
    const values = this.tableEditor.getScreenRow(row) || [];
    const controller = this.beginFitScan();
    let lines = 1;
    for (let column = 0; column < values.length; column++) {
      if (controller.signal.aborted) return;
      lines = Math.max(
        lines,
        String(values[column] ?? "").split(/\r\n|\n|\r/).length,
      );
      if (column > 0 && column % 256 === 0)
        await this.yieldFitScan(controller.signal);
    }
    if (!controller.signal.aborted) {
      const lineHeight = this.gridAdapter.getFontMetrics().lineHeight;
      this.tableEditor.setScreenRowHeightAt(
        row,
        Math.max(
          this.tableEditor.getMinimumRowHeight(),
          lines * lineHeight + 6,
        ),
      );
    }
  }

  insertColumnBefore() {
    if (!this.readOnly) {
      this.tableEditor.insertColumnBefore();
    }
  }

  insertColumnAfter() {
    if (!this.readOnly) {
      this.tableEditor.insertColumnAfter();
    }
  }

  deleteSelectedColumns() {
    if (!this.readOnly) {
      this.tableEditor.deleteSelectedColumns();
    }
  }

  makeColumnVisible(column) {
    this.gridAdapter?.scrollColumnIntoView(column);
  }

  async fitColumnToContent(column) {
    const controller = this.beginFitScan();
    const definition = this.tableEditor.getScreenColumn(column);
    let width = this.gridAdapter.measureText(
      definition.name ?? columnName(column),
    ).width;
    const rows = this.tableEditor.table.rows;
    for (let row = 0; row < rows.length; row++) {
      if (controller.signal.aborted) return;
      const value = rows[row][column];
      const text = definition.formatCell
        ? definition.formatCell(value, rows[row], row)
        : String(value ?? this.getUndefinedDisplay());
      for (const line of String(text).split(/\r\n|\n|\r/)) {
        width = Math.max(width, this.gridAdapter.measureText(line).width);
      }
      if (row > 0 && row % 1000 === 0)
        await this.yieldFitScan(controller.signal);
    }
    if (!controller.signal.aborted) {
      this.tableEditor.setScreenColumnWidthAt(column, Math.ceil(width) + 16);
    }
  }

  beginFitScan() {
    this.fitController?.abort();
    this.fitController = new AbortController();
    return this.fitController;
  }

  yieldFitScan(signal) {
    return new Promise((resolve) => {
      if (signal.aborted) resolve();
      else lumine.views.updateDocument(resolve);
    });
  }

  makeCellVisible(position) {
    position = Point.fromObject(position);
    this.gridAdapter?.scrollCellIntoView(position.row, position.column);
  }

  //     ######   #######  ##    ## ######## ########   #######  ##
  //    ##    ## ##     ## ###   ##    ##    ##     ## ##     ## ##
  //    ##       ##     ## ####  ##    ##    ##     ## ##     ## ##
  //    ##       ##     ## ## ## ##    ##    ########  ##     ## ##
  //    ##       ##     ## ##  ####    ##    ##   ##   ##     ## ##
  //    ##    ## ##     ## ##   ###    ##    ##    ##  ##     ## ##
  //     ######   #######  ##    ##    ##    ##     ##  #######  ########

  save() {
    return this.tableEditor.save();
  }

  copySelectedCells() {
    return this.clipboardOperation(() => this.tableEditor.copySelectedCells());
  }

  cutSelectedCells() {
    if (this.readOnly) {
      return this.clipboardOperation(() =>
        this.tableEditor.copySelectedCells(),
      );
    } else {
      const editor = this.tableEditor;
      return this.clipboardOperation(() =>
        editor.cutSelectedCells({
          isCurrent: () =>
            !this.readOnly &&
            !this.isDestroyed() &&
            this.tableEditor === editor,
        }),
      );
    }
  }

  pasteClipboard() {
    if (!this.readOnly) {
      const editor = this.tableEditor;
      return this.clipboardOperation(() =>
        editor.pasteClipboard({
          isCurrent: () =>
            !this.readOnly &&
            !this.isDestroyed() &&
            this.tableEditor === editor,
        }),
      );
    }
  }

  clipboardOperation(operation) {
    const failed = (error) => {
      lumine.notifications.addWarning("Table clipboard operation failed", {
        detail: error.message,
        persistent: true,
      });
      return false;
    };
    try {
      const result = operation();
      return result?.then ? result.catch(failed) : result;
    } catch (error) {
      return failed(error);
    }
  }

  delete() {
    if (!this.readOnly) this.tableEditor.delete();
  }

  focus() {
    if (!this.hasFocus()) this.gridAdapter?.focus();
  }

  hasFocus() {
    return this.gridAdapter?.hasFocus() || false;
  }

  moveLeft() {
    this.tableEditor.moveLeft();
    this.afterCursorMove();
  }

  moveRight() {
    this.tableEditor.moveRight();
    this.afterCursorMove();
  }

  moveUp() {
    this.tableEditor.moveUp();
    this.afterCursorMove();
  }

  moveDown() {
    this.tableEditor.moveDown();
    this.afterCursorMove();
  }

  moveLeftInSelection() {
    this.tableEditor.moveLeftInSelection();
    this.afterCursorMove();
  }

  moveRightInSelection() {
    const cursor = this.tableEditor.getLastCursor();
    const lastCell = [
      this.tableEditor.getLastRowIndex(),
      this.tableEditor.getLastColumnIndex(),
    ];

    if (
      cursor.getPosition().isEqual(lastCell) &&
      !cursor.selection.spanMoreThanOneCell()
    ) {
      this.insertRowAfter();
      this.tableEditor.setCursorAtScreenPosition([
        this.tableEditor.getLastRowIndex(),
        0,
      ]);
    } else {
      this.tableEditor.moveRightInSelection();
    }

    this.afterCursorMove();
  }

  moveUpInSelection() {
    this.tableEditor.moveUpInSelection();
    this.afterCursorMove();
  }

  moveDownInSelection() {
    this.tableEditor.moveDownInSelection();
    this.afterCursorMove();
  }

  moveToTop() {
    this.tableEditor.moveToTop();
    this.afterCursorMove();
  }

  moveToBottom() {
    this.tableEditor.moveToBottom();
    this.afterCursorMove();
  }

  moveToRight() {
    this.tableEditor.moveToRight();
    this.afterCursorMove();
  }

  moveToLeft() {
    this.tableEditor.moveToLeft();
    this.afterCursorMove();
  }

  pageUp() {
    this.tableEditor.pageUp();
    this.afterCursorMove();
  }

  pageDown() {
    this.tableEditor.pageDown();
    this.afterCursorMove();
  }

  pageLeft() {
    this.tableEditor.pageLeft();
    this.afterCursorMove();
  }

  pageRight() {
    this.tableEditor.pageRight();
    this.afterCursorMove();
  }

  addCursorBelowLastSelection() {
    this.tableEditor.addCursorBelowLastSelection();
    this.afterCursorMove();
  }

  addCursorAboveLastSelection() {
    this.tableEditor.addCursorAboveLastSelection();
    this.afterCursorMove();
  }

  addCursorLeftToLastSelection() {
    this.tableEditor.addCursorLeftToLastSelection();
    this.afterCursorMove();
  }

  addCursorRightToLastSelection() {
    this.tableEditor.addCursorRightToLastSelection();
    this.afterCursorMove();
  }

  moveRowDown() {
    if (this.readOnly) return;
    this.tableEditor.moveRowDown();
    this.afterCursorMove();
  }

  moveRowUp() {
    if (this.readOnly) return;
    this.tableEditor.moveRowUp();
    this.afterCursorMove();
  }

  moveColumnLeft() {
    if (this.readOnly) return;
    this.tableEditor.moveColumnLeft();
    this.afterCursorMove();
  }

  moveColumnRight() {
    if (this.readOnly) return;
    this.tableEditor.moveColumnRight();
    this.afterCursorMove();
  }

  afterCursorMove() {
    this.makeCellVisible(this.tableEditor.getCursorScreenPosition());
  }

  alignLeft() {
    this.setColumnAlignment("left");
  }

  alignCenter() {
    this.setColumnAlignment("center");
  }

  alignRight() {
    this.setColumnAlignment("right");
  }

  setColumnAlignment(alignment) {
    const column =
      this.contextMenuColumn ?? this.tableEditor.getCursorPosition().column;
    this.tableEditor.getScreenColumn(column).align = alignment;
  }

  expandColumn() {
    this.resizeSelectedColumns(
      lumine.config.get("table-editor.tableEditor.columnWidthIncrement"),
    );
  }

  shrinkColumn() {
    this.resizeSelectedColumns(
      -lumine.config.get("table-editor.tableEditor.columnWidthIncrement"),
    );
  }

  resizeSelectedColumns(delta) {
    const columns = new Set();
    for (const cursor of this.tableEditor.getCursors()) {
      const { column } = cursor.getPosition();
      if (columns.has(column)) continue;
      this.tableEditor.setScreenColumnWidthAt(
        column,
        this.tableEditor.getScreenColumnWidthAt(column) + delta,
      );
      columns.add(column);
    }
  }

  expandRow() {
    this.resizeSelectedRows(
      lumine.config.get("table-editor.tableEditor.rowHeightIncrement"),
    );
  }

  shrinkRow() {
    this.resizeSelectedRows(
      -lumine.config.get("table-editor.tableEditor.rowHeightIncrement"),
    );
  }

  resizeSelectedRows(delta) {
    const rows = new Set();
    for (const cursor of this.tableEditor.getCursors()) {
      const { row } = cursor.getPosition();
      if (rows.has(row)) continue;
      this.tableEditor.setScreenRowHeightAt(
        row,
        this.tableEditor.getScreenRowHeightAt(row) + delta,
      );
      rows.add(row);
    }
  }

  goToCell([row, column = 1]) {
    if (!this.tableEditor) return false;
    if (typeof column === "string")
      column = this.tableEditor.getColumnIndex(column) + 1;
    if (
      !Number.isSafeInteger(row) ||
      row < 1 ||
      row > this.tableEditor.getScreenRowCount() ||
      !Number.isSafeInteger(column) ||
      column < 1 ||
      column > this.tableEditor.getScreenColumnCount()
    )
      return false;
    this.tableEditor.setCursorAtScreenPosition([row - 1, column - 1]);
    this.afterCursorMove();
    return true;
  }

  openGoToCellModal() {
    const goToCellElement = new GoToCellElement().initialize();
    goToCellElement.setModel(this);
    goToCellElement.attach();
    return goToCellElement;
  }

  applySort() {
    const model = this.tableEditor;
    if (this.readOnly || !model) return false;
    return model.applySort(() => !this.readOnly && this.tableEditor === model);
  }

  //    ######## ########  #### ########
  //    ##       ##     ##  ##     ##
  //    ##       ##     ##  ##     ##
  //    ######   ##     ##  ##     ##
  //    ##       ##     ##  ##     ##
  //    ##       ##     ##  ##     ##
  //    ######## ########  ####    ##

  isEditing() {
    return this.editing === true;
  }

  assignEditorGrammar(scopeName) {
    const fallbackScopeName = "text.plain";
    const watchedScopes = new Set([scopeName, fallbackScopeName]);
    const assignBestAvailableGrammar = () => {
      if (lumine.grammars.assignLanguageMode(this.editor, scopeName)) return;
      if (
        scopeName !== fallbackScopeName &&
        lumine.grammars.assignLanguageMode(this.editor, fallbackScopeName)
      ) {
        return;
      }
      lumine.grammars.assignLanguageMode(
        this.editor,
        lumine.grammars.nullGrammar.scopeName,
      );
    };

    assignBestAvailableGrammar();
    this.textEditorSubscriptions.add(
      lumine.grammars.onDidAddGrammar((grammar) => {
        if (watchedScopes.has(grammar.scopeName)) assignBestAvailableGrammar();
      }),
      lumine.grammars.onDidRemoveGrammar((grammar) => {
        if (watchedScopes.has(grammar.scopeName)) assignBestAvailableGrammar();
      }),
    );
  }

  startCellEdit(initialData) {
    if (this.readOnly) {
      return;
    }

    if (
      this.tableEditor.hasColumnFilters() &&
      this.tableEditor.getScreenRowCount() === 0
    )
      return;

    if (this.tableEditor.getScreenColumnCount() === 0) this.insertColumnAfter();
    if (this.tableEditor.getScreenRowCount() === 0) this.insertRowAfter();

    this.createTextEditor();
    this.subscribeToTextEditor(() => this.confirmCellEdit());

    this.editing = true;
    this.editingKind = "cell";
    this.cellEditRows = new Map(
      this.tableEditor
        .getCursors()
        .map((cursor) => [
          cursor,
          this.tableEditor.getScreenRow(cursor.getPosition().row),
        ]),
    );

    const cursor = this.tableEditor.getLastCursor();
    const position = cursor.getPosition();
    this.positionTextEditor();

    const column = this.tableEditor.getScreenColumn(position.column);
    this.assignEditorGrammar(column.grammarScope);

    this.editorElement.dataset.column =
      column.name || columnName(position.column);
    this.editorElement.dataset.row = position.row + 1;

    this.editorElement.focus();

    const cursorValue = cursor.getValue();
    this.editor.setText(String(cursorValue ?? this.getUndefinedDisplay()));

    this.editor.getBuffer().clearUndoStack();
    this.editor.getBuffer().clearRedoStack();

    if (initialData != null) {
      this.editor.setText(initialData);
    }
  }

  confirmCellEdit() {
    if (this.readOnly) {
      this.stopEdit();
      return;
    }
    if (!this.acceptEditorText(CELL_UNITS, "Cell text (1 Mi UTF-16)"))
      return false;
    const cursors = [...this.cellEditRows.keys()].filter((cursor) =>
      this.isCurrentCellEditCursor(cursor),
    );
    const positions = cursors.map((cursor) => cursor.getPosition());

    const newValue = this.editor.getText();
    const oldValue = cursors.at(-1)?.getValue();
    this.stopEdit();
    if (positions.length && newValue !== oldValue) {
      this.tableEditor.setValuesAtScreenPositions(positions, [newValue]);
    }
  }

  isCurrentCellEditCursor(cursor) {
    return (
      this.cellEditRows.has(cursor) &&
      !cursor.isDestroyed() &&
      this.cellEditRows.get(cursor) ===
        this.tableEditor.getScreenRow(cursor.getPosition().row)
    );
  }

  startColumnEdit(
    columnIndex = this.tableEditor.getCursorScreenPosition().column,
  ) {
    if (this.readOnly) {
      return;
    }

    this.columnUnderEdit = this.tableEditor.getScreenColumn(columnIndex);
    if (!this.columnUnderEdit) return;

    this.createTextEditor();
    this.subscribeToTextEditor(() => this.confirmColumnEdit());

    this.editing = true;
    this.editingKind = "column";

    this.columnUnderEditIndex = columnIndex;

    this.assignEditorGrammar("text.plain");
    this.positionTextEditor();

    this.editorElement.removeAttribute("data-row");
    this.editorElement.removeAttribute("data-column");

    this.editorElement.focus();
    this.editor.setText(
      this.columnUnderEdit.name != null
        ? this.columnUnderEdit.name
        : columnName(columnIndex),
    );

    this.editor.getBuffer().clearUndoStack();
    this.editor.getBuffer().clearRedoStack();
  }

  confirmColumnEdit() {
    if (this.readOnly) {
      this.stopEdit();
      this.columnUnderEdit = null;
      this.columnUnderEditIndex = null;
      return;
    }
    if (!this.acceptEditorText(NAME_UNITS, "Column name (64 Ki UTF-16)"))
      return false;
    const newValue = this.editor.getText();
    this.stopEdit();

    if (newValue === "" || newValue === columnName(this.columnUnderEditIndex)) {
      this.columnUnderEdit.name = undefined;
    } else if (newValue !== this.columnUnderEdit.name) {
      this.columnUnderEdit.name = newValue;
    }

    this.columnUnderEdit = null;
    this.columnUnderEditIndex = null;
  }

  acceptEditorText(limit, label) {
    try {
      checkLength(this.editor.getBuffer().getLength(), limit, label);
      this.editorElement.removeAttribute("aria-invalid");
      this.editorElement.removeAttribute("title");
      return true;
    } catch (error) {
      this.editorElement.setAttribute("aria-invalid", "true");
      this.editorElement.title = error.message;
      lumine.notifications.addWarning("Table input is too large", {
        detail: error.message,
        persistent: true,
      });
      this.editorElement.focus();
      return false;
    }
  }

  stopEdit() {
    this.editing = false;
    this.editingKind = null;
    this.cellEditRows = null;
    this.editorElement?.removeAttribute("aria-invalid");
    this.editorElement?.removeAttribute("title");
    if (this.editorElement && this.editorElement.parentNode) {
      this.editorElement.parentNode.removeChild(this.editorElement);
    }
    this.textEditorSubscriptions?.dispose();
    this.textEditorSubscriptions = null;
    this.focus();
  }

  positionTextEditor() {
    if (!this.editing || !this.editorElement || !this.gridAdapter) return;
    const rect =
      this.editingKind === "column"
        ? this.gridAdapter.getColumnRect(this.columnUnderEditIndex)
        : (() => {
            const { row, column } = this.tableEditor
              .getLastCursor()
              .getPosition();
            return this.gridAdapter.getCellRect(row, column);
          })();
    const viewport = this.gridAdapter.getViewportRect();
    if (!rect) {
      this.editorElement.style.display = "none";
      return;
    }
    // The mini editor belongs to this table. Keep its origin local so moving
    // a split or opening a dock cannot leave the input at its old window point.
    const left = Math.max(rect.viewportX, viewport.viewportX);
    const top =
      this.editingKind === "column"
        ? rect.viewportY
        : Math.max(rect.viewportY, viewport.viewportY);
    const right = Math.min(
      rect.viewportX + rect.width,
      viewport.viewportX + viewport.width,
    );
    const bottom = Math.min(
      rect.viewportY + rect.height,
      viewport.viewportY + viewport.height,
    );
    const availableWidth = Math.max(0, right - left);
    const availableHeight = Math.max(0, bottom - top);
    const { offsetTop, offsetLeft } = this.grid.element;
    this.editorElement.style.top = px(offsetTop + top);
    this.editorElement.style.left = px(offsetLeft + left);
    this.editorElement.style.minWidth = px(availableWidth);
    this.editorElement.style.maxWidth = px(availableWidth);
    this.editorElement.style.minHeight = px(availableHeight);
    this.editorElement.style.maxHeight = px(availableHeight);
    this.editorElement.style.display =
      availableWidth && availableHeight ? "block" : "none";
  }

  createTextEditor() {
    if (!this.editor) {
      this.editor = lumine.workspace.buildTextEditor({ mini: true });
    }
    if (!this.editorElement) {
      this.editorElement = lumine.views.getView(this.editor);
    }
    this.appendChild(this.editorElement);
  }

  subscribeToTextEditor(confirm) {
    this.textEditorSubscriptions?.dispose();
    this.textEditorSubscriptions = new CompositeDisposable();
    this.textEditorSubscriptions.add(
      lumine.commands.add(this.editorElement, {
        "table-editor:move-right-in-selection": stopPropagationAndDefault(
          () => {
            if (confirm() !== false) this.moveRightInSelection();
          },
        ),
        "table-editor:move-left-in-selection": stopPropagationAndDefault(() => {
          if (confirm() !== false) this.moveLeftInSelection();
        }),
        "core:cancel": stopPropagation(() => {
          this.stopEdit();
          return false;
        }),
        "core:confirm": stopPropagation(() => {
          confirm();
          return false;
        }),
      }),
    );

    this.textEditorSubscriptions.add(
      disposableEvent(
        this.editorElement,
        "click",
        stopPropagationAndDefault(() => this.editorElement.focus()),
      ),
    );
  }

  //     ######  ######## ##       ########  ######  ########
  //    ##    ## ##       ##       ##       ##    ##    ##
  //    ##       ##       ##       ##       ##          ##
  //     ######  ######   ##       ######   ##          ##
  //          ## ##       ##       ##       ##          ##
  //    ##    ## ##       ##       ##       ##    ##    ##
  //     ######  ######## ######## ########  ######     ##

  resetSelections() {
    this.tableEditor.setSelectedRange(
      this.tableEditor.getLastSelection().getRange(),
    );
  }

  expandSelectionRight() {
    this.gridAdapter.moveActiveSelection(0, 1, true);
  }

  expandSelectionLeft() {
    this.gridAdapter.moveActiveSelection(0, -1, true);
  }

  expandSelectionUp() {
    this.gridAdapter.moveActiveSelection(-1, 0, true);
  }

  expandSelectionDown() {
    this.gridAdapter.moveActiveSelection(1, 0, true);
  }

  expandSelectionToEndOfLine() {
    this.tableEditor.expandToRight();
    this.makeColumnVisible(
      this.tableEditor.getLastSelection().getRange().end.column - 1,
    );
  }

  expandSelectionToBeginningOfLine() {
    this.tableEditor.expandToLeft();
    this.makeColumnVisible(
      this.tableEditor.getLastSelection().getRange().start.column,
    );
  }

  expandSelectionToEndOfTable() {
    this.tableEditor.expandToBottom();
    this.makeRowVisible(
      this.tableEditor.getLastSelection().getRange().end.row - 1,
    );
  }

  expandSelectionToBeginningOfTable() {
    this.tableEditor.expandToTop();
    this.makeRowVisible(
      this.tableEditor.getLastSelection().getRange().start.row,
    );
  }
}

TableElement.registerCommands();

module.exports = registerElement("table-editor", TableElement);
