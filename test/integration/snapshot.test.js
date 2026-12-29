const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("shared table state snapshots", () => {
  let directory;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("table-editor");
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    for (const item of [...lumine.workspace.getPaneItems()])
      await lumine.workspace.paneForItem(item).destroyItem(item, true);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      for (const file of fs.readdirSync(directory))
        fs.unlinkSync(path.join(directory, file));
      fs.rmdirSync(directory);
      directory = null;
    }
  });

  async function openFixture(count = 300) {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-metadata-")),
    );
    const file = path.join(directory, "data.csv");
    const rows = Array.from({ length: count }, (_, i) => [
      String(i),
      "Łódź " + i,
    ]);
    fs.writeFileSync(
      file,
      ["id,name", ...rows.map((row) => row.join(","))].join("\n"),
    );
    lumine.config.set("table-editor.showPreview", false);
    lumine.config.set("table-editor.delimitedText.header", true);
    const item = await lumine.workspace.open(file);
    await globalThis.conditionPromise(() => item.editor);
    await item.document.watcher.ready;
    return {
      file,
      rows,
      item,
      main: lumine.packages.getActivePackage("table-editor").mainModule,
    };
  }

  it("captures a replacement during its metadata event without retaining the retired editor", async () => {
    const { item, rows, main } = await openFixture();
    const previous = item.document.table;
    let wrapper, documents;
    const lease = item.onDidChangeMetadata(() => {
      if (wrapper || item.document.table === previous) return;
      wrapper = item.serialize();
      documents = main.serializeSessionState();
    });
    try {
      await item.document.load();
    } finally {
      lease.dispose();
    }
    assert.ok(wrapper?.opened);
    assert.notEqual(wrapper.tableId, previous.id);
    assert.equal(
      wrapper.editor?.displayTable?.tableId ?? wrapper.tableId,
      wrapper.tableId,
    );
    assert.deepEqual(Object.keys(documents.tables), [String(wrapper.tableId)]);
    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    main.restoreSessionState(documents);
    const restored = main.deserializeDelimitedTextEditor(wrapper);
    try {
      await restored.openingPromise;
      assert.deepEqual(restored.editor.getRows(), rows);
    } finally {
      restored.destroy();
    }
  });

  it("does not mistake an observed external version for the version represented by the rows", async () => {
    const { file, rows, item, main } = await openFixture();
    fs.writeFileSync(file, "id,name\n0,external edition\n");
    await item.document.handleDiskChange(true);
    const wrapper = item.serialize(),
      documents = main.serializeSessionState();
    assert.notEqual(wrapper.diskFingerprint, wrapper.acceptedDiskFingerprint);
    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    main.restoreSessionState(documents);
    const restored = main.deserializeDelimitedTextEditor(wrapper);
    try {
      await restored.openingPromise;
      assert.equal(restored.getFileState(), "conflicted");
      assert.deepEqual(restored.editor.getRows(), rows);
      assert.equal(
        fs.readFileSync(file, "utf8"),
        "id,name\n0,external edition\n",
      );
    } finally {
      restored.destroy();
    }
  });

  it("saves and copies an unmounted table without constructing a grid or consuming pending scroll", async ({
    mock,
  }) => {
    const Table = require("../../lib/model/table");
    const TableEditor = require("../../lib/model/table-editor");
    const columns = Array.from({ length: 16 }, (_, i) => "column " + i);
    const table = new Table({
      columns,
      rows: Array.from({ length: 300 }, () => columns.slice()),
    });
    const editor = new TableEditor({ table });
    const scroll = { left: 32, top: 650, logicalTop: 650 };
    editor.pendingScrollState = scroll;
    const root = lumine.workspace.getElement();
    const style = root.style.cssText;
    const get = mock.method(lumine.views, "getView");
    let copy;
    try {
      const state = editor.serialize();
      copy = editor.copy();
      assert.equal(
        get.mock.calls.some((call) => call.arguments[0] === editor),
        false,
      );
      assert.deepEqual(state.scrollState, scroll);
      assert.deepEqual(copy.serialize().scrollState, scroll);
      root.style.cssText =
        "position:fixed;left:8px;top:8px;width:810px;height:520px";
      const view = lumine.views.getView(editor);
      assert.deepEqual(editor.serialize().scrollState, scroll);
      const apply = mock.method(view.grid, "setScrollState");
      lumine.workspace.getActivePane().activateItem(editor);
      view.restoreCopyScroll();
      view.restoreCopyScroll();
      await lumine.views.getNextUpdatePromise();
      assert.equal(apply.mock.callCount(), 1);
      assert.equal(editor.serialize().scrollState.top, 650);
      assert.equal(editor.serialize().scrollState.left, 32);
      const pane = lumine.workspace.paneForItem(editor);
      const other = await lumine.workspace.open();
      assert.equal(view.checkVisibility(), false);
      assert.equal(editor.serialize().scrollState.top, 650);
      assert.equal(editor.serialize().scrollState.left, 32);
      pane.activateItem(editor);
      await lumine.views.getNextUpdatePromise();
      assert.equal(view.grid.scrollElement.scrollTop, 650);
      assert.equal(view.grid.scrollElement.scrollLeft, 32);
      other.destroy();
    } finally {
      copy?.destroy();
      editor.destroy();
      root.style.cssText = style;
    }
  });

  it("restores shared standalone data with independent sort, widths and cursors", async () => {
    const Table = require("../../lib/model/table");
    const TableEditor = require("../../lib/model/table-editor");
    const table = new Table({ columns: ["value"], rows: [["b"], ["a"]] });
    table.initializeAfterSetup();
    const first = new TableEditor({ table });
    await lumine.workspace.open(first);
    const second = first.copy();
    first.sortBy(0, -1);
    first.setScreenColumnWidthAt(0, 270);
    second.setScreenColumnWidthAt(0, 330);
    first.setCursorAtScreenPosition([1, 0]);
    second.setCursorAtScreenPosition([0, 0]);
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    extra
      .getEditorContainer()
      .getActivePane()
      .activateItem(second, { activatePane: true });
    first.setValueAtPosition([0, 0], "changed");
    const state = JSON.parse(JSON.stringify(await lumine.captureState()));
    assert.equal(
      Object.keys(state.documentStates["table-editor"].tables).length,
      1,
    );
    await lumine.deserialize(state);
    const editors = lumine.workspace
      .getPaneItems()
      .filter((item) => item instanceof TableEditor);
    assert.equal(editors.length, 2);
    assert.equal(editors[0].table, editors[1].table);
    assert.deepEqual(
      editors.map((item) => item.getScreenColumnWidthAt(0)).sort(),
      [270, 330],
    );
    assert.deepEqual(
      editors.map((item) => item.getCursorScreenPosition().row).sort(),
      [0, 1],
    );
    assert.equal(editors[0].isModified(), true);
    editors[0].setValueAtPosition([0, 0], "next");
    assert.equal(editors[1].getValueAtPosition([0, 0]), "next");
    editors[1].undo();
    assert.equal(editors[0].getValueAtPosition([0, 0]), "changed");
    assert.equal(editors[0].isModified(), true);
  });

  it("saves a restoring file tab with its open intent and layout before the read finishes", async (t) => {
    const DelimitedDocument = require("../../lib/delimited/delimited-document");
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-snapshot-")),
    );
    const filePath = path.join(directory, "data.csv");
    const previewPath = path.join(directory, "preview.csv");
    fs.writeFileSync(filePath, "name,value\nfirst,1");
    fs.writeFileSync(previewPath, "name,value\npreview,2");
    lumine.config.set("table-editor.showPreview", true);
    const layout = { columns: { 0: { width: 270, align: "right" } } };
    const loadStarted = Promise.withResolvers();
    const readGate = Promise.withResolvers();
    const load = DelimitedDocument.prototype.load;
    t.mock.method(
      DelimitedDocument.prototype,
      "load",
      async function (...args) {
        if (this.filePath === filePath) {
          loadStarted.resolve();
          await readGate.promise;
        }
        return load.apply(this, args);
      },
    );

    const item = lumine.deserializers.deserialize({
      deserializer: "table-editor/DelimitedTextEditor",
      version: 2,
      filePath,
      options: { delimiter: ",", header: true },
      opened: true,
      layout,
    });

    try {
      await lumine.workspace.open(previewPath);
      await lumine.workspace.open(item);
      await loadStarted.promise;
      const releaseBlockedCapture = setTimeout(readGate.resolve, 2000);
      let state;
      try {
        state = JSON.parse(JSON.stringify(await lumine.captureState()));
        assert.equal(item.editor, undefined);
        const items = state.workspace.paneContainers.center.main.root.items;
        const saved = items.find((entry) => entry?.filePath === filePath);
        const preview = items.find((entry) => entry?.filePath === previewPath);
        assert.partialDeepStrictEqual(saved, { opened: true, layout });
        assert.equal(preview?.opened, false);
        assert.equal(preview?.layout, undefined);
      } finally {
        clearTimeout(releaseBlockedCapture);
      }

      readGate.resolve();
      await item.openingPromise;
      await lumine.deserialize(state);
      const restored = lumine.workspace
        .getPaneItems()
        .find((entry) => entry.getPath?.() === filePath);
      await globalThis.conditionPromise(() => restored?.editor);
      assert.deepEqual(restored.editor.getRows(), [["first", "1"]]);
      assert.equal(restored.editor.getScreenColumnWidthAt(0), 270);
      assert.equal(restored.editor.getScreenColumns()[0].align, "right");
      const restoredPreview = lumine.workspace
        .getPaneItems()
        .find((entry) => entry.getPath?.() === previewPath);
      assert.equal(restoredPreview?.serialize().opened, false);
    } finally {
      readGate.resolve();
    }
  });

  it("restores two file views over one modified delimited document", async () => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-snapshot-")),
    );
    const filePath = path.join(directory, "data.csv");
    fs.writeFileSync(filePath, "name,value\nfirst,1\nsecond,2");
    lumine.config.set("table-editor.showPreview", false);
    const first = await lumine.workspace.open(filePath);
    await globalThis.conditionPromise(() => first.editor);
    const second = await first.copy();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    extra
      .getEditorContainer()
      .getActivePane()
      .activateItem(second, { activatePane: true });
    const oldDocument = first.document;
    first.editor.setValueAtPosition([0, 0], "unsaved");
    const state = JSON.parse(JSON.stringify(await lumine.captureState()));
    assert.equal(
      Object.keys(state.documentStates["table-editor"].tables).length,
      1,
    );
    await lumine.deserialize(state);
    const views = lumine.workspace
      .getPaneItems()
      .filter((item) => item.getPath?.() === filePath);
    await globalThis.conditionPromise(
      () => views.length === 2 && views.every((item) => item.editor),
    );
    assert.equal(oldDocument.destroyed, true);
    assert.equal(views[0].document, views[1].document);
    assert.equal(views[0].editor.table, views[1].editor.table);
    assert.equal(views[0].editor.getValueAtPosition([0, 0]), "unsaved");
    assert.equal(views[0].getFileState(), "modified");
    await views[0].save();
    assert.equal(views[1].getFileState(), "unmodified");
    assert.ok(fs.readFileSync(filePath, "utf8").includes("unsaved"));
  });

  it("recovers every cell after a legacy file wrapper checkpoints newer rows", async () => {
    const { item, rows, main, file } = await openFixture(2400);
    const bytes = fs.readFileSync(file);
    rows[256][1] = 'draft "Łódź"\n\r\u0000🦉\udfff';
    item.editor.setValueAtPosition([256, 1], rows[256][1]);
    await main.prepareToSerialize();
    const wrapper = item.serialize();
    const table = main.serializeSessionState().tables[wrapper.tableId];
    assert.equal(table.version, 2);
    assert.equal(table.rows.type, "table-editor/rows-json");
    assert.equal(table.rows.version, 1);
    assert.ok(table.rows.blocks.every((block) => typeof block === "string"));
    // Older versions clone the stored rows and write back the old outer
    // version without a mounted editor. Match that complete round trip.
    const previous = JSON.parse(
      JSON.stringify({ ...structuredClone(table), version: 1 }),
    );
    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    main.restoreSessionState({ tables: { [wrapper.tableId]: previous } });
    const restored = main.deserializeDelimitedTextEditor({
      ...wrapper,
      editor: undefined,
      opened: false,
    });
    try {
      await restored.openingPromise;
      assert.equal(restored.isModified(), true);
      assert.equal(restored.getFileState(), "modified");
      assert.deepEqual(restored.editor.getRows(), rows);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(restored.document.table.serializeSession().version, 2);
    } finally {
      restored.destroy();
    }
  });

  it("keeps standalone owners readable when they share the rows of an open file", async () => {
    const { item, main } = await openFixture(2400);
    const TableEditor = require("../../lib/model/table-editor");
    const table = item.document.table;
    const other = new TableEditor({ table });
    await lumine.workspace.open(other, { split: "right" });
    item.editor.setValueAtPosition([261, 1], "standalone draft");
    const saved = main.serializeSessionState().tables[table.id];
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.rows, table.getRows());
    await lumine.workspace.paneForItem(other).destroyItem(other, true);
    assert.equal(main.serializeSessionState().tables[table.id].version, 2);
  });

  it("reuses untouched row blocks across edits, boundary moves, undo and replay", async () => {
    const Table = require("../../lib/model/table");
    const TableEditor = require("../../lib/model/table-editor");
    const main = lumine.packages.getActivePackage("table-editor").mainModule;
    const rows = Array.from({ length: 900 }, (_, i) => [
      String(i),
      "v".repeat(4090),
    ]);
    const table = new Table({ columns: ["id", "note"], rows });
    await lumine.workspace.open(new TableEditor({ table }));
    assert.equal(main.serializeSessionState().tables[table.id].version, 1);
    const capture = () => table.serializeSession();
    const first = capture();
    assert.equal(first.version, 2);
    assert.ok(first.rows.blocks.length >= 4);
    assert.equal(JSON.parse(first.rows.blocks[0]).length, 256);
    for (const [i, block] of capture().rows.blocks.entries())
      assert.equal(block, first.rows.blocks[i]);
    table.setValueAtPosition([255, 1], "Żółć\r\n\u0000😀");
    const edited = capture();
    assert.notEqual(edited.rows.blocks[0], first.rows.blocks[0]);
    assert.ok(edited.rows.blocks.includes(first.rows.blocks[1]));
    table.swapRows(255, 256);
    const moved = capture();
    assert.equal(moved.rows.blocks.includes(first.rows.blocks[1]), false);
    assert.ok(moved.rows.blocks.includes(first.rows.blocks[2]));
    const verify = (state) => {
      const restored = main.deserializeTable({ ...state, id: undefined });
      try {
        assert.deepEqual(restored.getColumns(), table.getColumns());
        assert.deepEqual(restored.getRows(), table.getRows());
        assert.equal(restored.isModified(), table.isModified());
      } finally {
        restored.destroy();
      }
    };
    verify(moved);
    assert.equal(table.undo(), true);
    verify(capture());
    assert.equal(table.redo(), true);
    verify(capture());
    table.removeRowAt(254);
    verify(capture());
    table.undo();
    verify(capture());
    table.removeColumnAt(1);
    verify(capture());
    table.undo();
    verify(capture());
    table.setValuesAtPositions(
      [
        [255, 1],
        [770, 1],
      ],
      ["left", "right"],
    );
    verify(capture());
    table.setValuesInRange(
      [
        [255, 0],
        [259, 2],
      ],
      [["comma,", 'quote"']],
    );
    verify(capture());
    table.reorderRows(rows.map((_, i) => rows.length - 1 - i));
    verify(capture());
    table.undo();
    verify(capture());
    table.getRow(300)[0] = "changed directly";
    verify(capture());
  });

  it("retains the unchanged tail after inserting and removing rows near the start", async () => {
    const Table = require("../../lib/model/table");
    for (const width of [8, 3200]) {
      const rows = Array.from(
        { length: width === 8 ? 34000 : 1300 },
        (_, i) => [String(i), "x".repeat(width)],
      );
      const table = new Table({ columns: ["id", "note"], rows });
      try {
        await table.prepareSessionRows();
        const first = table.serializeSession();
        const verify = () => {
          const current = table.serializeSession();
          assert.equal(current.rows.blocks.at(-1), first.rows.blocks.at(-1));
          assert.equal(current.rows.blocks.at(-2), first.rows.blocks.at(-2));
          const restored = Table.deserialize({ ...current, id: undefined });
          try {
            assert.deepEqual(restored.getRows(), table.getRows());
            assert.equal(
              restored.serializeSession().rows.blocks.at(-1),
              current.rows.blocks.at(-1),
            );
          } finally {
            restored.destroy();
          }
        };
        table.addRowAt(1, ["new", "y".repeat(width)]);
        verify();
        table.removeRowAt(0);
        verify();
        table.undo();
        verify();
        table.undo();
        verify();
      } finally {
        table.destroy();
      }
    }
  });

  it("keeps the following blocks after inserting into a recently edited region", () => {
    const Table = require("../../lib/model/table");
    const rows = Array.from({ length: 900 }, (_, i) => [
      String(i),
      "x".repeat(4090),
    ]);
    const table = new Table({ columns: ["id", "value"], rows });
    try {
      table.serializeSession();
      table.setValueAtPosition([1, 1], "a change");
      const before = table.serializeSession().rows.blocks;
      table.addRowAt(12, ["extra", "x".repeat(4090)]);
      const after = table.serializeSession().rows.blocks;
      assert.notEqual(after[0], before[0]);
      assert.deepEqual(after.slice(1), before.slice(1));
      table.undo();
      assert.deepEqual(table.serializeSession().rows.blocks, before);
    } finally {
      table.destroy();
    }
  });

  it("splits out an oversized field and preserves the literal text after shrinking it", () => {
    const Table = require("../../lib/model/table");
    const rows = Array.from({ length: 1100 }, (_, i) => [
      String(i) + "x".repeat(1800),
    ]);
    const table = new Table({ columns: ["text"], rows });
    const value = 'ż"\n\\\ud800a'.repeat(100000);
    try {
      const before = table.serializeSession();
      table.setValueAtPosition([47, 0], value);
      const large = table.serializeSession();
      assert.ok(large.rows.blocks.length > before.rows.blocks.length);
      assert.equal(large.rows.blocks.at(-1), before.rows.blocks.at(-1));
      const widest = large.rows.blocks.find(
        (block) => block.length > value.length,
      );
      assert.deepEqual(JSON.parse(widest.toString()), [[value]]);
      const restored = Table.deserialize({ ...large, id: undefined });
      try {
        assert.equal(restored.getRow(47)[0], value);
      } finally {
        restored.destroy();
      }
      table.getRow(47)[0] = "small";
      const small = table.serializeSession();
      assert.ok(small.rows.blocks.length < large.rows.blocks.length);
      assert.equal(small.rows.blocks.at(-1), before.rows.blocks.at(-1));
      const latest = Table.deserialize({ ...small, id: undefined });
      try {
        assert.equal(latest.getRow(47)[0], "small");
      } finally {
        latest.destroy();
      }
    } finally {
      table.destroy();
    }
  });

  it("shares concurrent preparation and rechecks edits or destruction after yielding", async ({
    mock,
  }) => {
    const Table = require("../../lib/model/table");
    for (const end of ["edit", "destroy", "supersede"]) {
      const rows = Array.from({ length: 900 }, (_, i) => [
        "pending-" + i + "x".repeat(4090),
      ]);
      const table = new Table({ columns: ["id"], rows });
      const encode = mock.fn(rows.slice.bind(rows));
      Object.defineProperty(rows, "slice", {
        value: encode,
        configurable: true,
      });
      const calls = () => encode.mock.callCount();
      try {
        // Force one slice boundary without waiting on the runner's speed.
        // Restore the clock before any other renderer task can run.
        let time = 0;
        const clock = mock.method(performance, "now", () => (time += 10));
        let pending;
        try {
          pending = [table.prepareSessionRows(), table.prepareSessionRows()];
          assert.equal(calls(), 1);
        } finally {
          clock.mock.restore();
        }
        if (end === "destroy") table.destroy();
        else {
          table.getRow(0)[0] = "silent";
          table.setValueAtPosition([300, 0], "revision");
          if (end === "supersede") pending.push(table.prepareSessionRows());
        }
        await Promise.all(pending);
        if (end === "destroy") assert.equal(calls(), 1);
        else {
          const saved = table.serializeSession();
          const restored = Table.deserialize({ ...saved, id: undefined });
          try {
            assert.deepEqual(restored.getRows(), table.getRows());
          } finally {
            restored.destroy();
          }
        }
      } finally {
        table.destroy();
      }
    }
  });

  it("preserves JSON scalars, delimiters, lone surrogates and detached snapshots", async () => {
    const Table = require("../../lib/model/table");
    const TableEditor = require("../../lib/model/table-editor");
    const rows = Array.from({ length: 520 }, (_, i) => [
      String(i),
      "",
      i,
      Boolean(i % 2),
      null,
    ]);
    rows[256][1] = 'ż🦉\u0000\r\n"\\\u2028\ud800a\udfff'.repeat(8000);
    const table = new Table({
      columns: ["id", "text", "number", "flag", "blank"],
      rows,
    });
    const editor = new TableEditor({ table });
    await lumine.workspace.open(editor);
    const original = structuredClone(rows);
    const compact = JSON.parse(JSON.stringify(table.serializeSession()));
    assert.equal(compact.version, 2);
    const decoded = Table.deserialize({ ...compact, id: undefined });
    try {
      assert.deepEqual(decoded.getRows(), original);
      decoded.getRow(300)[1] = { note: "mutable" };
      const fallback = decoded.serializeSession();
      assert.equal(fallback.version, 1);
      decoded.getRow(300)[1].note = "later";
      assert.deepEqual(fallback.rows[300][1], { note: "mutable" });
    } finally {
      decoded.destroy();
    }
    const portable = JSON.parse(JSON.stringify(await lumine.captureState()));
    assert.equal(
      portable.documentStates["table-editor"].tables[table.id].version,
      1,
    );
    table.setValueAtPosition([256, 1], "new edit");
    const updated = await lumine.captureState({ retainTextSnapshots: true });
    table.setValueAtPosition([256, 1], "newer edit");
    await lumine.deserialize(portable);
    const current = () =>
      lumine.workspace
        .getPaneItems()
        .find((item) => item.table?.id === table.id);
    assert.deepEqual(current().getRows(), original);
    assert.equal(current().isModified(), false);
    await lumine.deserialize(updated);
    original[256][1] = "new edit";
    assert.deepEqual(current().getRows(), original);
    assert.equal(current().isModified(), true);
  });

  it("retains a full file snapshot when the disk version changes during a project switch", async () => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-return-")),
    );
    const file = path.join(directory, "shared.csv");
    const rows = Array.from({ length: 520 }, (_, i) => [
      String(i),
      "Łódź " + i,
    ]);
    fs.writeFileSync(
      file,
      ["id,name", ...rows.map((row) => row.join(","))].join("\r\n"),
    );
    lumine.config.set("table-editor.showPreview", false);
    lumine.config.set("table-editor.delimitedText.header", true);
    lumine.project.setPaths([directory]);
    const item = await lumine.workspace.open(file);
    await globalThis.conditionPromise(() => item.editor);
    const saved = await lumine.captureState({ retainTextSnapshots: true });
    item.editor.setValueAtPosition([258, 1], "unsaved");
    const dirty = JSON.parse(JSON.stringify(await lumine.captureState()));
    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    lumine.project.setPaths([]);
    fs.writeFileSync(file, "id,name\n0,external edition\n");
    for (const [state, expected] of [
      [saved, rows[258][1]],
      [dirty, "unsaved"],
    ]) {
      await lumine.deserialize(state);
      const reopened = lumine.workspace
        .getPaneItems()
        .find((entry) => entry.getPath?.() === file);
      await globalThis.conditionPromise(() => reopened?.editor);
      assert.equal(reopened.getFileState(), "conflicted");
      assert.equal(reopened.editor.getRowCount(), rows.length);
      assert.equal(reopened.editor.getValueAtPosition([258, 1]), expected);
      assert.equal(
        fs.readFileSync(file, "utf8"),
        "id,name\n0,external edition\n",
      );
    }
    lumine.project.setPaths([]);
  });

  it("rejects failed or damaged snapshots, retries fresh cells and reads the old format", async ({
    mock,
  }) => {
    const main = lumine.packages.getActivePackage("table-editor").mainModule;
    const TableEditor = require("../../lib/model/table-editor");
    const table = main.deserializeTable({
      version: 1,
      columns: ["id"],
      rows: Array.from({ length: 300 }, (_, i) => [String(i)]),
    });
    await lumine.workspace.open(new TableEditor({ table }));
    const failure = mock.fn(() => {
      throw new Error("failed row encoding");
    });
    Object.defineProperty(table.rows, "slice", {
      value: failure,
      configurable: true,
    });
    try {
      assert.throws(() => table.serializeSession(), /failed row encoding/);
      await assert.rejects(table.prepareSessionRows(), /failed row encoding/);
    } finally {
      delete table.rows.slice;
    }
    await table.prepareSessionRows();
    table.setValueAtPosition([12, 0], "after preparation");
    const saved = table.serializeSession();
    assert.ok(Array.isArray(table.serialize().rows));
    assert.equal(table.serialize().version, 1);
    assert.equal(saved.rows.count, 300);
    const checkpoint = JSON.parse(JSON.stringify(saved));
    checkpoint.version = 1;
    const legacy = main.deserializeTable({ ...checkpoint, id: undefined });
    try {
      assert.deepEqual(legacy.getRows(), table.getRows());
    } finally {
      legacy.destroy();
    }
    assert.throws(
      () =>
        main.deserializeTable({
          ...checkpoint,
          rows: { ...checkpoint.rows, type: "unknown" },
        }),
      /row list/,
    );
    assert.throws(
      () =>
        main.deserializeTable({
          ...saved,
          rows: { ...saved.rows, version: 99 },
        }),
      /layout/,
    );
    assert.throws(
      () =>
        main.deserializeTable({
          ...saved,
          rows: { ...saved.rows, blocks: [] },
        }),
      /row count/,
    );
    assert.throws(
      () =>
        main.deserializeTable({
          ...saved,
          rows: { ...saved.rows, blocks: [{}] },
        }),
      /snapshot/,
    );
    assert.throws(
      () =>
        main.deserializeTable({
          ...saved,
          rows: { ...saved.rows, blocks: ["[[{}]]"] },
        }),
      /saved table row/,
    );
    assert.equal(main.deserializeTable({ ...saved, version: 99 }), null);
    const Table = require("../../lib/model/table");
    assert.throws(
      () => Table.deserialize({ ...saved, version: 99 }),
      /version/,
    );
    const restored = main.deserializeTable({ ...saved, id: undefined });
    try {
      assert.deepEqual(restored.getRows(), table.getRows());
    } finally {
      restored.destroy();
    }
  });
});
