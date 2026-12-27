const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Table = require("../../lib/model/table");
const TableEditor = require("../../lib/model/table-editor");
const TableGridAdapter = require("../../lib/grid/table-grid-adapter");

describe("Table grid navigation activity", () => {
  let host, model, adapter;
  afterEach(() => {
    adapter?.destroy();
    model?.destroy();
    host?.remove();
  });

  it("reveals the actual scrollport for handled movement and explicit reveal without focus activity", (t) => {
    host = document.createElement("div");
    window.attachToDOM(host);
    model = new TableEditor({
      table: new Table({ columns: ["value"], rows: [["row"]] }),
    });
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    adapter = new TableGridAdapter({ host, model });
    adapter.focus();
    assert.equal(reveal.mock.callCount(), 0);
    adapter.moveActiveSelection(1, 0);
    assert.deepEqual(globalThis.callArgs(reveal), [
      [adapter.grid.scrollElement],
    ]);
    reveal.mock.resetCalls();
    adapter.scrollCellIntoView(0, 0);
    assert.deepEqual(globalThis.callArgs(reveal), [
      [adapter.grid.scrollElement],
    ]);
  });
});
