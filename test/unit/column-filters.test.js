"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const ColumnFilters = require("../../lib/model/column-filters");

test("combines columns with AND and values within a column with OR", () => {
  const filters = new ColumnFilters();
  const rows = [
    ["east", "red"],
    ["west", "blue"],
    ["east", "blue"],
    ["east", "green"],
    ["east", "Red"],
    ["east", " red"],
  ];
  const columns = new Map([
    ["region", 0],
    ["colour", 1],
  ]);
  filters.set("region", ["east"]);
  filters.set("colour", ["blue", "red"]);

  const matches = filters.matcher((column) => columns.get(column));
  assert.deepEqual(rows.filter(matches), [rows[0], rows[2]]);
  assert.equal(rows.filter(matches)[0], rows[0]);
});

test("counts alternatives under other column filters and keeps unavailable choices", () => {
  const filters = new ColumnFilters();
  const rows = [
    ["east", "red"],
    ["west", "blue"],
    ["east", "green"],
    ["east", "red"],
  ];
  const resolveColumn = (column) => column;
  filters.set(0, ["east"]);
  filters.set(1, ["blue"]);

  assert.deepEqual(
    [...filters.facets(rows, 1, resolveColumn)],
    [
      ["red", 2],
      ["green", 1],
      ["blue", 0],
    ],
  );
  assert.deepEqual(
    [...filters.facets(rows, 0, resolveColumn)],
    [
      ["west", 1],
      ["east", 0],
    ],
  );

  rows[0][1] = "blue";
  assert.deepEqual(
    [...filters.facets(rows, 1, resolveColumn)],
    [
      ["blue", 1],
      ["green", 1],
      ["red", 1],
    ],
  );
});

test("matches displayed scalar text and distinguishes whitespace from a blank", () => {
  const filters = new ColumnFilters();
  const date = new Date("2026-01-01T00:00:00.000Z");
  const rows = [
    [""],
    [],
    [undefined],
    [null],
    [" "],
    ["(Blank)"],
    [1],
    ["1"],
    [false],
    [date],
    [new Uint8Array(2)],
    [Object.create(null)],
  ];
  const resolveColumn = (column) => column;
  filters.set(0, [""]);

  assert.deepEqual(
    rows.filter(filters.matcher(resolveColumn)),
    rows.slice(0, 4),
  );
  assert.deepEqual(
    [...filters.facets(rows, 0, resolveColumn)],
    [
      ["", 4],
      [" ", 1],
      ["(Blank)", 1],
      ["1", 2],
      ["false", 1],
      [String(date), 1],
      ["[BLOB 2 bytes]", 1],
      ["[Object]", 1],
    ],
  );
});

test("keeps an empty selection active until cleared and ignores equal replacements", () => {
  const filters = new ColumnFilters();
  const column = {};
  const resolveColumn = () => 0;
  const values = new Set(["red", "blue"]);

  assert.equal(filters.set(column, values), true);
  values.clear();
  assert.deepEqual(filters.get(column), new Set(["red", "blue"]));
  filters.get(column).clear();
  assert.equal(filters.set(column, ["blue", "red", "red"]), false);
  assert.equal(filters.set(column, []), true);
  assert.equal(filters.matcher(resolveColumn)(["red"]), false);
  assert.equal(filters.set(column, null), true);
  assert.equal(filters.get(column), null);
  assert.equal(filters.matcher(resolveColumn)(["red"]), true);
  assert.equal(filters.set(column, null), false);
  assert.equal(filters.clear(), false);
  filters.set(column, ["blue"]);
  assert.equal(filters.clear(), true);
  assert.equal(filters.size, 0);
});

test("resolves stable column identities against the latest column order", () => {
  const filters = new ColumnFilters();
  const region = {};
  const colour = {};
  const columns = [region, colour];
  const resolveColumn = (column) => columns.indexOf(column);

  filters.set(region, ["east"]);
  assert.equal(filters.matcher(resolveColumn)(["east", "blue"]), true);
  columns.reverse();
  assert.equal(filters.matcher(resolveColumn)(["blue", "east"]), true);
  assert.equal(filters.matcher(resolveColumn)(["east", "blue"]), false);
  assert.equal(filters.delete(region), true);
  assert.equal(filters.matcher(resolveColumn)(["east", "blue"]), true);
});
