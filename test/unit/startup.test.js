"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const { test, mock } = require("node:test");

test("keeps delimited documents and IO unloaded when only ordinary files are open", async () => {
  const originalLoad = Module._load;
  const lumineAPI = { Point: class Point {}, Emitter: class Emitter {} };
  const load = mock.method(Module, "_load", function (specifier, ...args) {
    return specifier === "lumine"
      ? lumineAPI
      : originalLoad.call(this, specifier, ...args);
  });
  global.lumine = {
    workspace: {
      getPaneItems: () => [
        {
          getPath: () => "notes.txt",
          get document() {
            throw new Error("Accessed an unrelated pane's document");
          },
        },
      ],
    },
  };
  try {
    const main = require("../../lib/main");
    main.initialize({
      workspaceState: {
        get: (_key, fallback) => fallback,
        observe(_key, callback) {
          callback(undefined);
          return { dispose() {} };
        },
      },
      subscriptions: { add() {} },
    });
    main.restoreSessionState({});
    assert.equal(
      main.tableEditorViewProvider({ getTitle: () => "Ordinary item" }),
      undefined,
    );
    await main.prepareToSerialize();
    assert.deepEqual(main.serializeSessionState(), { tables: {} });
    assert.equal(main.filePreferences._files, null);
    for (const filename of [
      require.resolve("../../lib/model/table.js"),
      require.resolve("../../lib/model/session-rows.js"),
      require.resolve("../../lib/model/history.js"),
      require.resolve("../../lib/model/range.js"),
      require.resolve("../../lib/model/table-editor.js"),
      require.resolve("../../lib/csv/csv-layout.js"),
      require.resolve("../../lib/delimited/delimited-document.js"),
      require.resolve("../../lib/delimited/delimited-io.js"),
      require.resolve("../../lib/delimited/delimited-runtime.js"),
      require.resolve("../../lib/csv/csv-editor.js"),
    ]) {
      assert.equal(
        require.cache[filename],
        undefined,
        `${filename} should load only when a table file is used`,
      );
    }
  } finally {
    load.mock.restore();
    delete global.lumine;
  }
});
