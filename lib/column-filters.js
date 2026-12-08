"use strict";

function filterText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return `[BLOB ${value.byteLength} bytes]`;
  try {
    return String(value);
  } catch {
    return "[Object]";
  }
}

class ColumnFilters {
  #filters = new Map();

  get size() {
    return this.#filters.size;
  }

  has(column) {
    return this.#filters.has(column);
  }

  get(column) {
    const values = this.#filters.get(column);
    return values ? new Set(values) : null;
  }

  set(column, values) {
    if (values == null) return this.delete(column);

    const selected = new Set();
    for (const value of values) selected.add(filterText(value));
    const previous = this.#filters.get(column);
    if (previous?.size === selected.size && selected.isSubsetOf(previous))
      return false;

    this.#filters.set(column, selected);
    return true;
  }

  delete(column) {
    return this.#filters.delete(column);
  }

  clear() {
    if (!this.size) return false;
    this.#filters.clear();
    return true;
  }

  matcher(resolveColumn, excludedColumn) {
    const criteria = [];
    for (const [column, values] of this.#filters) {
      if (column === excludedColumn) continue;
      const index = resolveColumn(column);
      if (Number.isInteger(index) && index >= 0)
        criteria.push({ index, values });
    }

    return (row) => {
      for (const { index, values } of criteria) {
        if (!values.has(filterText(row[index]))) return false;
      }
      return true;
    };
  }

  facets(rows, column, resolveColumn) {
    const counts = new Map();
    const index = resolveColumn(column);
    if (!Number.isInteger(index) || index < 0) return counts;

    const matchesOtherColumns = this.matcher(resolveColumn, column);
    for (const row of rows) {
      if (!matchesOtherColumns(row)) continue;
      const value = filterText(row[index]);
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }

    // Keep selections available even when other filters rule out every match.
    for (const value of this.#filters.get(column) ?? []) {
      if (!counts.has(value)) counts.set(value, 0);
    }
    return counts;
  }
}

module.exports = ColumnFilters;
