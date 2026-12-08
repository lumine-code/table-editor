"use strict";

const { sortRowIndices } = require("./row-sort");

function handleSort({ keys, direction }, port) {
  const indices = sortRowIndices(keys, direction);
  port.postMessage(indices, [indices.buffer]);
}

if (require.main === module) {
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", (request) => handleSort(request, parentPort));
}

exports.connect = (scope) => {
  scope.onmessage = ({ data }) => handleSort(data, scope);
};
