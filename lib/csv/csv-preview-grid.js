"use strict";

const { CanvasGrid } = require("@lumine-code/canvas-grid");
const columnName = require("../model/column-name");
const bindGridScrollbars = require("../grid/bind-grid-scrollbars");

const blankIfMissing = (value) => value ?? "";

function columnsFor(records, header, fontSize) {
  // Estimate each column once, without asking the canvas to measure every
  // field. Include the first record in both modes so switching headers does
  // not move the remaining columns. Ragged rows can add columns of their own.
  const widths = [];
  for (const row of records) {
    for (let i = 0; i < row.length; i++) {
      widths[i] = Math.max(widths[i] ?? 5, row[i]?.length ?? 0);
    }
  }
  return widths.map((length, index) => ({
    key: index,
    label: header ? (records[0][index] ?? "") : columnName(index),
    width: Math.min(480, Math.ceil(length * fontSize * 0.68) + 20),
    formatCell: blankIfMissing,
  }));
}

module.exports = class CSVPreviewGrid extends CanvasGrid {
  constructor(document) {
    super({
      document,
      className: "table-wrapper table-editor-preview-grid",
      ariaLabel: "Preview of the parsed records",
      commandPrefix: "table-editor",
      columns: [],
      rows: [],
      copyRows: false,
      resizableColumns: false,
      resizableRows: false,
    });
    this.disposables.push(
      bindGridScrollbars(this),
      lumine.views.addWindowParticipant(this.element, {
        prepareWindowChange: () => this.getScrollState(),
        didAttachToWindow: ({ document }) => this.bindDocument(document),
        didChangeWindow: ({ targetWindow, state }) => {
          this.bindDocument(targetWindow.getDocument());
          this.setScrollState(state);
          this.flushDraw();
        },
        cancelWindowChange: ({ state }) => this.setScrollState(state),
      }),
    );
  }

  showRecords(records, header, scroll) {
    const rows = header ? records.slice(1) : records;
    const height =
      this.headerHeight + Math.max(1, rows.length) * this.rowHeight + 12;
    this.element.style.height = Math.min(280, height) + "px";
    this.resize();
    this.setRows({
      columns: columnsFor(records, header, this.getFontMetrics().size),
      rows,
    });
    if (scroll) this.setScrollState(scroll);
    // Resizing clears the backing canvases. Publish the cells in this turn
    // so the form can become ready without an intervening empty frame.
    this.flushDraw();
  }
};
