"use strict";

const columnName = require("../model/column-name");
const registerElement = require("../register-element");
const cell = (tag, content, parent) => {
  const node = parent.ownerDocument.createElement(tag);
  node.textContent = content ?? "";
  parent.appendChild(node);
};

function makeRow(document, tag, label, values) {
  const row = document.createElement("tr");
  cell(tag, label, row);
  for (const value of values) cell(tag, value, row);
  return row;
}

function matches(row, values) {
  let node = row.firstElementChild.nextElementSibling;
  for (const value of values) {
    if (!node || node.textContent !== value) return false;
    node = node.nextElementSibling;
  }
  return !node;
}

// A change of header moves just one record. Verify every other cell before
// reusing the live rows, without retaining another copy of the parsed file.
function reuseBody(body, preview, first) {
  const previous = preview.length - body.rows.length;
  if (previous !== 0 && previous !== 1) return false;
  for (let r = Math.max(previous, first); r < preview.length; r++) {
    if (!matches(body.rows[r - previous], preview[r])) return false;
  }
  if (previous !== first) {
    if (first) body.firstElementChild.remove();
    else body.prepend(makeRow(body.ownerDocument, "td", 1, preview[0]));
    let number = 1;
    for (const row of body.rows) row.firstElementChild.textContent = number++;
  }
  return true;
}

// Small previews keep their native table semantics. Above this budget the
// time to lay out all the hidden cells dominates opening the form.
const MAX_TABLE_CELLS = 8192;

function needsGrid(records) {
  let count = records.length;
  for (const row of records) {
    count += row.length;
    if (count > MAX_TABLE_CELLS) return true;
  }
  return false;
}

class CSVPreviewElement extends HTMLElement {
  connectedCallback() {
    this.bindTableNavigation();
  }

  connectedMoveCallback() {}

  disconnectedCallback() {
    this.releaseTableNavigation();
  }

  bindTableNavigation() {
    // The canvas preview manages its own scrollport and keyboard selection.
    if (!this.isConnected || this.grid || this.navigation) return;
    const wrapper = this.querySelector(".table-wrapper");
    if (wrapper)
      this.navigation = lumine.scrollbars.bindNavigation(wrapper, {
        wheel: true,
      });
  }

  releaseTableNavigation() {
    this.navigation?.dispose();
    this.navigation = null;
  }

  clear() {
    this.releaseTableNavigation();
    this.grid?.destroy();
    this.grid = null;
    this.replaceChildren();
  }

  error(reason) {
    this.clear();
    const alert = this.ownerDocument.createElement("span");
    alert.className = "alert alert-danger";
    alert.setAttribute("role", "alert");
    alert.textContent = reason.message;
    this.replaceChildren(alert);
  }

  render(preview, options = {}) {
    if (preview.length === 0) return this.clear();

    const document = this.ownerDocument;
    let current = this.querySelector(".table-wrapper");
    const focused = current?.contains(document.activeElement);
    if (needsGrid(preview)) {
      const scroll =
        this.grid?.getScrollState() ??
        (current && { left: current.scrollLeft, top: current.scrollTop });
      if (!this.grid) {
        const CSVPreviewGrid = require("./csv-preview-grid");
        this.grid = new CSVPreviewGrid(document);
        this.releaseTableNavigation();
        this.replaceChildren(this.grid.element);
      }
      this.grid.showRecords(preview, options.header, scroll);
      if (focused && !this.grid.element.contains(document.activeElement))
        this.grid.focus();
      return;
    }

    const restore = this.grid?.getScrollState();
    if (this.grid) {
      this.clear();
      current = null;
    }

    const first = options.header ? 1 : 0;
    const columns = options.header
      ? preview[0]
      : Array.from({ length: preview[0].length }, (_, i) => columnName(i));
    const existing = current?.firstElementChild;
    if (existing && reuseBody(existing.tBodies[0], preview, first)) {
      if (!matches(existing.tHead.rows[0], columns))
        existing.tHead.replaceChildren(makeRow(document, "th", "#", columns));
      return;
    }

    const table = document.createElement("table");
    const header = document.createElement("thead");
    const body = document.createElement("tbody");
    header.appendChild(makeRow(document, "th", "#", columns));
    for (let r = first; r < preview.length; r++) {
      body.appendChild(makeRow(document, "td", r - first + 1, preview[r]));
    }

    table.appendChild(header);
    table.appendChild(body);

    // Keep the keyboard focus and both scroll offsets on the live wrapper.
    if (current) {
      current.replaceChildren(table);
      return;
    }
    const wrapper = document.createElement("div");
    wrapper.classList.add("table-wrapper", "native-key-bindings");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "Preview of the parsed records");
    wrapper.appendChild(table);

    this.replaceChildren(wrapper);
    this.bindTableNavigation();
    if (restore) {
      wrapper.scrollLeft = restore.left;
      wrapper.scrollTop = restore.top;
      if (focused) wrapper.focus({ preventScroll: true });
    }
  }
}

module.exports = registerElement("table-editor-preview", CSVPreviewElement);
