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

  async function openFixture() {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-metadata-")),
    );
    const file = path.join(directory, "data.csv");
    const rows = Array.from({ length: 300 }, (_, i) => [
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
});
