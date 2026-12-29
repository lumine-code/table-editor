"use strict";

const { setImmediate: yieldTurn } = require("node:timers/promises");

const FORMAT = "table-editor/rows-json";
const TARGET_ROWS = 16384;
const TARGET_CHARS = 1024 * 1024;
const MEDIUM_CHARS = 256 * 1024;
const SLICE_MS = 2;
const snapshots = new WeakMap();

function small(table) {
  return (
    table.rows.length < 256 && table.rows.length * table.columns.length < 4096
  );
}

// Keep references to immutable cells, never copies of their text. The model
// exposes mutable row arrays. Even when the undo revision hasn't changed we
// must check each cell before publishing a previously encoded block.
function matches({ values, count }, rows, first) {
  if (first + count > rows.length) return false;
  let k = 0;
  for (let i = first; i < first + count; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length !== values[k++]) return false;
    for (let c = 0; c < row.length; c++)
      if (row[c] !== values[k++]) return false;
  }
  return true;
}

function appendRow(values, row) {
  if (!Array.isArray(row)) return null;
  let chars = 2;
  values.push(row.length);
  for (const cell of row) {
    const type = typeof cell;
    if (
      cell != null &&
      type !== "string" &&
      type !== "boolean" &&
      type !== "number"
    )
      return null;
    values.push(cell);
    chars += type === "string" ? cell.length + 3 : 16;
  }
  return chars;
}

function build(rows, first, previous) {
  // Split a changed region into smaller strings. Let an existing medium
  // block grow past the split point to reach the next unchanged row after
  // an insertion. Leave room for escaping within the store's 448 Ki
  // character budget for retaining a repeated string.
  const limit = !previous?.size
    ? TARGET_CHARS
    : previous.get(rows[first])?.text.length < TARGET_CHARS
      ? 420 * 1024
      : 360 * 1024;
  const rowLimit = previous?.size ? TARGET_ROWS * 2 : TARGET_ROWS;
  const values = [];
  let split;
  let end = first,
    chars = 0;
  while (end < rows.length && end - first < rowLimit && chars < limit) {
    const row = rows[end];
    if (previous?.has(row) && (end - first >= 128 || chars >= MEDIUM_CHARS / 2))
      break;
    const before = values.length;
    const size = appendRow(values, row);
    if (size == null) return null;
    if (size >= MEDIUM_CHARS && end > first) {
      values.length = before;
      break;
    }
    chars += size;
    end++;
    if (size >= MEDIUM_CHARS) break;
    if (!split && chars >= MEDIUM_CHARS)
      split = { end, chars, length: values.length };
  }
  // The text store can retain repeated medium strings and larger values
  // directly. Keep the final partial group eligible for that reuse.
  if (
    end === rows.length &&
    chars < TARGET_CHARS &&
    split &&
    chars - split.chars >= MEDIUM_CHARS
  ) {
    end = split.end;
    values.length = split.length;
  }
  return {
    count: end - first,
    values,
    text: JSON.stringify(rows.slice(first, end)),
  };
}

function* collect(rows, previous, groups) {
  for (let first = 0; first < rows.length;) {
    const key = rows[first];
    const saved = previous?.get(key);
    const block =
      saved && matches(saved, rows, first)
        ? saved
        : build(rows, first, previous);
    if (!block) {
      yield null;
      return;
    }
    groups.set(key, block);
    first += block.count;
    yield block.text;
  }
}

async function prepare(table) {
  if (small(table)) return;
  const { rows, currentRevision: revision } = table;
  const previous = snapshots.get(rows);
  if (previous?.revision === revision) return previous.pending;
  const entry = { revision, groups: new Map() };
  snapshots.set(rows, entry);
  entry.pending = (async () => {
    let deadline = performance.now() + SLICE_MS;
    for (const block of collect(rows, previous?.groups, entry.groups)) {
      if (!block) return;
      if (performance.now() >= deadline) {
        await yieldTurn();
        if (
          table.destroyed ||
          table.rows !== rows ||
          snapshots.get(rows) !== entry
        )
          return;
        deadline = performance.now() + SLICE_MS;
      }
    }
  })();
  try {
    await entry.pending;
  } catch (error) {
    if (snapshots.get(rows) === entry) snapshots.delete(rows);
    throw error;
  } finally {
    entry.pending = null;
  }
}

function encode(state, revision) {
  if (small(state)) return structuredClone(state);
  const { rows, ...metadata } = state;
  const groups = new Map(),
    blocks = [];
  for (const block of collect(rows, snapshots.get(rows)?.groups, groups)) {
    // Keep the original format for tables with mutable object values.
    if (!block) return structuredClone(state);
    blocks.push(block);
  }
  snapshots.set(rows, { groups, revision });
  return {
    ...structuredClone(metadata),
    version: 2,
    // Keep an explicit rows value. A reader predating v2 treats missing
    // rows as an empty table that it can write back to the original path.
    rows: { type: FORMAT, version: 1, count: rows.length, blocks },
  };
}

function isEncoded(rows) {
  return rows?.type === FORMAT && rows.version === 1;
}

function decode({ rows: saved, ...metadata }) {
  const { count, blocks } = saved ?? {};
  if (
    !isEncoded(saved) ||
    !Array.isArray(metadata.columns) ||
    !Array.isArray(blocks) ||
    !Number.isSafeInteger(count) ||
    count < 0
  )
    throw new Error("Invalid saved table layout");
  const rows = [],
    groups = new Map();
  for (const text of blocks) {
    if (typeof text !== "string")
      throw new Error("Invalid saved table snapshot");
    const batch = JSON.parse(text);
    if (
      !Array.isArray(batch) ||
      !batch.length ||
      batch.length + rows.length > count
    )
      throw new Error("Invalid saved table block");
    const values = [];
    for (const row of batch) {
      if (appendRow(values, row) == null)
        throw new Error("Invalid saved table row");
      rows.push(row);
    }
    groups.set(batch[0], { count: batch.length, values, text });
  }
  if (rows.length !== count) throw new Error("Saved table row count mismatch");
  snapshots.set(rows, { groups });
  return { ...structuredClone(metadata), rows };
}

module.exports = { prepare, encode, decode, isEncoded };
