"use strict";

const registerElement = require("../register-element");

const PAGE_SIZE = 50;
const EMPTY_VALUE_LABEL = "(Blank)";
const NUMBER_FORMAT = new Intl.NumberFormat();
const formatNumber = (value) => NUMBER_FORMAT.format(value);

function valueLabel(value) {
  if (value === "") return EMPTY_VALUE_LABEL;
  const text = String(value);
  const preview = text.slice(0, 240);
  const label =
    text === EMPTY_VALUE_LABEL ||
    text.trim() !== text ||
    /[\t\r\n]/.test(preview)
      ? JSON.stringify(preview)
      : preview;
  return preview.length < text.length ? `${label}…` : label;
}

class ColumnFilterElement extends HTMLElement {
  open({ host, anchor, title, values, selected, onApply, onClose }) {
    this.onApply = onApply;
    this.onClose = onClose;
    this.anchor = anchor ?? host;
    this.overrides = new Map();
    this.pageIndex = 0;
    this.setAttribute("popover", "auto");
    this.setAttribute("role", "dialog");
    this.setAttribute("data-context-menu-boundary", "");
    host.append(this);
    try {
      this.build();
      this.update({ title, values, selected });
      this.showPopover();
      this.position();
      this.search.focus();
      this.resizeWindow = this.ownerDocument.defaultView;
      this.resizeListener = () => this.position();
      this.resizeWindow.addEventListener("resize", this.resizeListener);
    } catch (error) {
      this.close();
      throw error;
    }
    return this;
  }

  disconnectedCallback() {
    this.close();
  }

  build() {
    this.heading = this.create("strong", "column-filter-title");
    this.search = this.create("input", "input-search column-filter-search");
    this.search.type = "search";
    this.search.setAttribute("aria-label", "Search values");
    this.search.placeholder = "Search values";
    this.search.addEventListener("input", () => {
      this.pageIndex = 0;
      this.searchValues();
    });

    this.list = this.create("div", "column-filter-values");
    this.list.setAttribute("data-scroll-wheel", "");
    this.list.setAttribute("role", "group");
    this.list.setAttribute(
      "aria-label",
      "Values and row counts with the other column filters applied",
    );
    this.pageStatus = this.create("span", "column-filter-page-status");
    this.pageStatus.setAttribute("aria-live", "polite");
    this.previous = this.button("Previous", "column-filter-previous", () => {
      this.pageIndex--;
      this.renderValues();
      (this.previous.disabled ? this.next : this.previous).focus();
    });
    this.next = this.button("Next", "column-filter-next", () => {
      this.pageIndex++;
      this.renderValues();
      (this.next.disabled ? this.previous : this.next).focus();
    });
    const pagination = this.create("div", "column-filter-pagination");
    pagination.append(this.pageStatus, this.previous, this.next);

    this.selectionStatus = this.create(
      "span",
      "column-filter-selection-status",
    );
    this.selectionStatus.setAttribute("aria-live", "polite");
    this.reset = this.button("Clear Filter", "column-filter-reset", () =>
      this.commit(null),
    );
    this.apply = this.button(
      "Apply Filter",
      "btn-primary column-filter-apply",
      () => {
        this.commit(this.draft);
      },
    );
    const actions = this.create("div", "column-filter-actions");
    actions.append(this.selectionStatus, this.reset, this.apply);
    // The shared scrollbar mounts beside its scrollport, so both must live
    // inside the popover to receive pointer events in the browser's top layer.
    const body = this.create("div", "column-filter-body");
    body.setAttribute("data-scroll-wheel", "");
    body.append(this.heading, this.search, this.list, pagination, actions);
    this.append(body);

    this.addEventListener("mousedown", (event) => event.stopPropagation());
    this.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        this.close();
      }
    });
    this.addEventListener("keyup", (event) => event.stopPropagation());
    this.addEventListener("toggle", (event) => {
      if (event.newState === "closed") this.close();
    });
  }

  create(tag, className) {
    const element = this.ownerDocument.createElement(tag);
    element.className = className;
    return element;
  }

  button(label, className, action) {
    const button = this.create("button", `btn btn-sm ${className}`);
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
  }

  update({ title, values, selected }) {
    if (!this.isConnected) return;
    this.heading.textContent = `Filter ${title}`;
    this.setAttribute("aria-label", this.heading.textContent);
    this.selected = selected;
    this.values = values instanceof Map ? values : new Map(values);
    this.draft = new Set(selected);
    for (const [value, checked] of this.overrides) {
      if (checked) this.draft.add(value);
      else this.draft.delete(value);
      if (checked === (this.selected?.has(value) ?? false)) {
        this.overrides.delete(value);
      }
    }
    this.searchValues();
    this.updateActions();
  }

  searchValues() {
    const query = this.search.value.toLowerCase();
    const unavailable = new Set();
    for (const value of this.draft) {
      if (!this.values.get(value)) unavailable.add(value);
    }
    this.matchedValues = [];
    for (const value of unavailable) {
      if (this.matchesQuery(value, query)) this.matchedValues.push(value);
    }
    for (const value of this.values.keys()) {
      if (!unavailable.has(value) && this.matchesQuery(value, query)) {
        this.matchedValues.push(value);
      }
    }
    this.renderValues();
  }

  matchesQuery(value, query) {
    return (
      !query ||
      (value === "" ? EMPTY_VALUE_LABEL : String(value))
        .toLowerCase()
        .includes(query)
    );
  }

  renderValues() {
    const total = this.matchedValues.length;
    const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
    this.pageIndex = Math.min(this.pageIndex, lastPage);
    const start = this.pageIndex * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, total);
    const active = this.ownerDocument.activeElement;
    const hadListFocus = this.list.contains(active);
    const scrollTop = this.list.scrollTop;
    let restoredFocus;
    const options = this.ownerDocument.createDocumentFragment();
    for (let index = start; index < end; index++) {
      const value = this.matchedValues[index];
      const label = this.createValue(value, this.values.get(value) ?? 0);
      if (hadListFocus && label.firstChild.value === active.value) {
        restoredFocus = label.firstChild;
      }
      options.append(label);
    }
    if (!total) {
      const empty = this.create("div", "column-filter-empty-message");
      empty.textContent = this.search.value
        ? "No values match your search."
        : "No values match the current filters.";
      options.append(empty);
    }
    this.list.replaceChildren(options);
    this.list.scrollTop = hadListFocus ? scrollTop : 0;
    if (hadListFocus)
      (restoredFocus ?? this.search).focus({ preventScroll: true });
    this.pageStatus.textContent = total
      ? `${formatNumber(start + 1)}–${formatNumber(end)} of ${formatNumber(total)} values`
      : "0 values";
    this.previous.disabled = this.pageIndex === 0;
    this.next.disabled = this.pageIndex === lastPage;
    this.previous.hidden = this.next.hidden = lastPage === 0;
    if (this.matches(":popover-open")) this.position();
  }

  createValue(value, count) {
    const label = this.create("label", "column-filter-value");
    const checkbox = this.create("input", "input-checkbox");
    checkbox.type = "checkbox";
    checkbox.value = value;
    checkbox.checked = this.draft.has(value);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) this.draft.add(value);
      else this.draft.delete(value);
      if (checkbox.checked === (this.selected?.has(value) ?? false)) {
        this.overrides.delete(value);
      } else {
        this.overrides.set(value, checkbox.checked);
      }
      this.updateActions();
    });
    const name = this.create("span", "column-filter-value-label");
    name.textContent = valueLabel(value);
    name.title = name.textContent;
    if (value === "") name.classList.add("column-filter-blank");
    const countLabel = this.create("span", "column-filter-count");
    countLabel.textContent = formatNumber(count);
    countLabel.setAttribute(
      "aria-label",
      `${countLabel.textContent} ${count === 1 ? "row" : "rows"}`,
    );
    label.append(checkbox, name, countLabel);
    return label;
  }

  updateActions() {
    this.selectionStatus.textContent =
      this.draft.size || this.selected
        ? `${formatNumber(this.draft.size)} selected`
        : "Choose values to show";
    this.apply.disabled = this.overrides.size === 0;
    this.reset.disabled = this.selected == null;
  }

  position() {
    const rect = this.anchor.getBoundingClientRect?.() ?? this.anchor;
    const { innerWidth, innerHeight } = this.ownerDocument.defaultView;
    const { width, height } = this.getBoundingClientRect();
    const gap = 6;
    const left = Math.max(gap, Math.min(rect.left, innerWidth - width - gap));
    const below = rect.bottom + gap;
    const above = rect.top - height - gap;
    const top =
      below + height > innerHeight - gap && above >= gap ? above : below;
    this.style.left = `${left}px`;
    this.style.top = `${Math.max(gap, Math.min(top, innerHeight - height - gap))}px`;
  }

  commit(values) {
    const callback = this.onApply;
    this.close();
    callback(values);
  }

  close() {
    if (!this.onApply) return;
    const onClose = this.onClose;
    this.onApply = this.onClose = null;
    this.resizeWindow?.removeEventListener("resize", this.resizeListener);
    this.resizeWindow = this.resizeListener = null;
    if (this.matches(":popover-open")) this.hidePopover();
    this.remove();
    this.anchor =
      this.values =
      this.selected =
      this.matchedValues =
      this.draft =
        null;
    this.overrides.clear();
    onClose?.();
  }
}

module.exports = registerElement(
  "table-editor-column-filter",
  ColumnFilterElement,
);
