"use strict";

const collator = new Intl.Collator("en-US", { numeric: true });

function rowIndices(length) {
  const indices = new Uint32Array(length);
  for (let index = 0; index < length; index++) indices[index] = index;
  return indices;
}

function sortRowIndices(keys, direction) {
  const compare = collator.compare;
  return rowIndices(keys.length).sort(
    (left, right) =>
      compare(keys[left], keys[right]) * direction || left - right,
  );
}

module.exports = { rowIndices, sortRowIndices };
