const fs = require("fs");
const os = require("os");
const path = require("path");
const DelimitedTextEditor = require("../lib/csv-editor");

const windows1252File = Buffer.from("name;value\r\ncoffee;\x80", "latin1");

function pollUntil(condition, timeoutMs = 15000) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (performance.now() - start > timeoutMs) {
        reject(new Error("Timed out waiting for Table Editor"));
      } else requestAnimationFrame(check);
    };
    check();
  });
}

describe("delimited text pane item", () => {
  let directory, filePath, mainModule, workspaceElement;
  let previewReads, fileReadClosures, onFileRead;
  const invalidEncoding = jasmine.objectContaining({
    code: "DELIMITED_INVALID_ENCODING",
  });

  beforeEach(async () => {
    directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-editor-spec-")),
    );
    filePath = path.join(directory, "sample.csv");
    fs.writeFileSync(filePath, "name;value\r\nalpha;1\r\nbeta;2", "utf8");
    previewReads = spyOn(
      DelimitedTextEditor.prototype,
      "previewCSV",
    ).and.callThrough();
    fileReadClosures = [];
    onFileRead = null;
    const createReadStream = fs.createReadStream;
    spyOn(fs, "createReadStream").and.callFake((readPath, ...args) => {
      const stream = createReadStream(readPath, ...args);
      if (
        typeof readPath === "string" &&
        readPath.startsWith(directory + path.sep)
      ) {
        fileReadClosures.push(
          new Promise((resolve) => stream.once("close", resolve)),
        );
        onFileRead?.(stream);
      }
      return stream;
    });
    lumine.config.set("table-editor.showPreview", false);
    lumine.config.set("table-editor.delimitedText.header", true);
    lumine.config.set("table-editor.delimitedText.delimiter", "auto");
    lumine.config.set("table-editor.delimitedText.recordDelimiter", "auto");
    lumine.config.set("table-editor.delimitedText.encoding", "utf8");
    workspaceElement = lumine.views.getView(lumine.workspace);
    jasmine.attachToDOM(workspaceElement);
    await lumine.packages.activatePackage("language-text");
    const pkg = await lumine.packages.activatePackage("table-editor");
    mainModule = pkg.mainModule;
    mainModule.filePreferences.clear();
  });

  afterEach(async () => {
    for (const item of lumine.workspace.getPaneItems()) {
      const pane = lumine.workspace.paneForItem(item);
      if (pane) await pane.destroyItem(item, true);
      else item.destroy?.();
    }
    // Superseded previews can still be reading after the latest preview renders.
    await Promise.allSettled(
      previewReads.calls.all().map(({ returnValue }) => returnValue),
    );
    await Promise.all(fileReadClosures);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function openTable() {
    const item = await lumine.workspace.open(filePath);
    await pollUntil(() => item.editor != null, 30000);
    return item;
  }

  function holdNextFileRead() {
    const entered = Promise.withResolvers();
    onFileRead = (stream) => {
      onFileRead = null;
      const read = stream._read.bind(stream);
      const readSpy = spyOn(stream, "_read").and.callFake((size) => {
        entered.resolve({
          stream,
          release() {
            readSpy.and.callThrough();
            if (!stream.destroyed) read(size);
          },
        });
      });
    };
    return entered.promise;
  }

  async function selectWindows1252(form) {
    await form.encodingSelect.open();
    const option = Array.from(
      form.encodingSelect.popup.element.querySelectorAll(".select-box-option"),
    ).find((entry) => entry.textContent === "Western (Windows 1252)");
    option.click();
    expect(form.encodingSelect.value).toBe("windows1252");
  }

  it("publishes live table dimensions and detected source metadata", async () => {
    const item = await openTable();
    const findRow = (id) =>
      item
        .getMetadata()
        .flatMap((section) => section.rows)
        .find((row) => row.id === id);
    expect(findRow("rows").value).toBe(2);
    expect(findRow("columns").value).toBe(2);
    expect(findRow("delimiter").value).toBe(";");
    expect(findRow("record-delimiter").value).toBe("CRLF");
    const changed = jasmine.createSpy("table metadata changed");
    const lease = item.onDidChangeMetadata(changed);
    try {
      item.editor.addRow(["gamma", "3"]);
      expect(findRow("rows").value).toBe(3);
      expect(changed).toHaveBeenCalledWith();
      lease.dispose();
      changed.calls.reset();
      item.editor.addRow(["delta", "4"]);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      lease.dispose();
    }
  });

  it("opens configured extensions and leaves unrelated files to the text editor", async () => {
    const item = await openTable();
    expect(item instanceof DelimitedTextEditor).toBe(true);
    expect(item.editor.getColumns()).toEqual(["name", "value"]);
    expect(item.editor.getRows()).toEqual([
      ["alpha", "1"],
      ["beta", "2"],
    ]);

    const textPath = path.join(directory, "notes.txt");
    fs.writeFileSync(textPath, "plain text");
    const textItem = await lumine.workspace.open(textPath);
    expect(lumine.workspace.isTextEditor(textItem)).toBe(true);
  });

  it("offers Table Editor as the default without loading a table to build the list", () => {
    expect(lumine.workspace.getAvailablePathOpeners(filePath)).toEqual([
      {
        id: "table-editor",
        label: "Table Editor",
        isDefault: true,
        destinations: ["current", "new-window", "detached-window"],
      },
      {
        id: "text-editor",
        label: "Text Editor",
        isDefault: false,
        destinations: ["current", "new-window", "detached-window"],
      },
    ]);
    expect(lumine.workspace.getPaneItems().length).toBe(0);
    expect(previewReads).not.toHaveBeenCalled();
  });

  it("opens and reuses the explicitly selected view independently of another view of the file", async () => {
    const table = await openTable();
    const text = await lumine.workspace.open(filePath, {
      opener: "text-editor",
    });
    expect(lumine.workspace.isTextEditor(text)).toBe(true);
    expect(text).not.toBe(table);
    expect(
      await lumine.workspace.open(filePath, { opener: "table-editor" }),
    ).toBe(table);
    expect(
      await lumine.workspace.open(filePath, { opener: "text-editor" }),
    ).toBe(text);
  });

  it("keeps delimited-text pane items in the workspace center", async () => {
    const item = await lumine.workspace.open(filePath, { location: "bottom" });
    await pollUntil(() => item.editor != null);
    const pane = lumine.workspace.paneForItem(item);

    expect(item.getDefaultLocation()).toBe("center");
    expect(item.getAllowedLocations()).toEqual(["center"]);
    expect(item.getIconName).toBeUndefined();
    expect(pane.getContainer().getLocation()).toBe("center");
    expect(lumine.workspace.getBottomDock().getPaneItems()).not.toContain(item);
    expect(
      lumine.workspace.getBottomDock().getActivePane().isItemAllowed(item),
    ).toBe(false);
  });

  it("shows parsing settings before opening the table", async () => {
    lumine.config.set("table-editor.showPreview", true);
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    await pollUntil(() => element.querySelector("table-editor-form") != null);
    expect(item.editor).toBeUndefined();
    expect(element.querySelector("table-editor-preview")).not.toBeNull();
    expect(
      element.querySelector(".table-editor-normalization-warning").hidden,
    ).toBe(true);
    expect(
      element.querySelector("table-editor-form").openTextEditorButton,
    ).toBeUndefined();
    expect(element.querySelector(".table-editor-remember-choice")).toBeNull();
  });

  it("keeps parsing options available after cancelling a large CSV load", async () => {
    const value = "x".repeat(1024 * 1024);
    fs.writeFileSync(filePath, `name;value\r\nalpha;${value}`, "utf8");
    lumine.config.set("table-editor.showPreview", true);
    lumine.config.set("table-editor.delimitedText.previewRows", 1);
    lumine.config.set("table-editor.delimitedText.largeFileWarningMB", 1);
    const item = await lumine.workspace.open(filePath);
    const pane = lumine.workspace.paneForItem(item);
    const confirm = spyOn(
      pane.getContainer().getWindow(),
      "confirm",
    ).and.resolveTo(1);
    const element = lumine.views.getView(item);
    const form = element.querySelector("table-editor-form");
    await pollUntil(() => !form.openTableEditorButton.disabled);
    form.headerInput.checked = false;
    form.headerInput.dispatchEvent(new Event("change", { bubbles: true }));
    await pollUntil(() => !form.openTableEditorButton.disabled);
    const previewReadCount = fileReadClosures.length;

    form.openTableEditorButton.click();
    expect(await item.openingPromise).toBeNull();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect([...confirm.calls.mostRecent().args[0].buttons]).toEqual([
      "Load Table",
      "Cancel",
    ]);
    expect(fileReadClosures.length).toBe(previewReadCount);
    expect(item.document.table).toBeUndefined();
    expect(element.querySelector("table-editor-progress")).toBeNull();
    const remainingForm = element.querySelector("table-editor-form");
    expect(remainingForm).toBe(form);
    expect(form.headerInput.checked).toBeFalse();
    expect(form.openTableEditorButton.disabled).toBeFalse();

    if (remainingForm !== form) return;
    confirm.and.resolveTo(0);
    form.openTableEditorButton.click();
    await item.openingPromise;
    expect(confirm).toHaveBeenCalledTimes(2);
    const [header, record] = item.editor.getRows();
    expect(header).toEqual(["name", "value"]);
    expect(record[0]).toBe("alpha");
    expect(record[1] === value).toBeTrue();
    expect(element.querySelector("table-editor-progress")).toBeNull();
  });

  it("closes superseded and retired preview file streams", async () => {
    lumine.config.set("table-editor.showPreview", true);
    const firstRead = holdNextFileRead();
    const item = await lumine.workspace.open(filePath);
    const form = lumine.views.getView(item).querySelector("table-editor-form");
    const first = await firstRead;
    let last;
    const changeHeader = (checked) => {
      form.headerInput.checked = checked;
      form.headerInput.dispatchEvent(new Event("change", { bubbles: true }));
    };
    try {
      changeHeader(false);
      expect(first.stream.destroyed).toBeTrue();
      await pollUntil(() => !form.openTableEditorButton.disabled);
      const rows = form.preview.querySelectorAll("tbody tr");
      expect(rows.length).toBe(3);
      expect(rows[0].textContent).toContain("name");
      expect(form.preview.querySelector(".alert-danger")).toBeNull();

      const lastRead = holdNextFileRead();
      changeHeader(true);
      last = await lastRead;
      await lumine.workspace.paneForItem(item).destroyItem(item, true);
      expect(last.stream.destroyed).toBeTrue();
    } finally {
      first.release();
      last?.release();
    }
  });

  it("requires a successful encoding preview before opening Windows-1252 bytes", async () => {
    fs.writeFileSync(filePath, windows1252File);
    lumine.config.set("table-editor.showPreview", true);
    lumine.config.set("table-editor.delimitedText.encoding", "auto");

    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    const alertSelector = "table-editor-preview .alert-danger";
    await pollUntil(() => element.querySelector(alertSelector) != null);
    const form = element.querySelector("table-editor-form");
    expect(form.openTableEditorButton.disabled).toBe(true);
    expect(element.querySelector(alertSelector).textContent).toMatch(/UTF-8/i);
    expect(form.messagesContainer.textContent).toMatch(/choose.+encoding/i);
    expect(item.document.table).toBeUndefined();

    await selectWindows1252(form);
    await pollUntil(() => !form.openTableEditorButton.disabled);
    expect(form.preview.querySelector("tbody tr").textContent).toContain("€");
    form.openTableEditorButton.click();
    await pollUntil(() => item.editor != null);
    expect(item.editor.getRows()).toEqual([["coffee", "€"]]);

    await item.save();
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);

    const tableElement = element.querySelector("table-editor");
    const warning = spyOn(lumine.notifications, "addWarning");
    item.editor.setValueAtPosition([0, 1], "😀");
    await expectAsync(
      lumine.commands.dispatch(tableElement, "core:save"),
    ).toBeRejectedWith(invalidEncoding);
    expect(warning.calls.count()).toBe(1);
    const [title, { detail }] = warning.calls.mostRecent().args;
    expect(title).toBe("Unable to save table");
    expect(detail).toContain("Windows 1252");
    expect(item.isModified()).toBe(true);
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);

    const copyPath = path.join(directory, "copy.csv");
    const existingCopy = Buffer.from("keep this destination\n");
    fs.writeFileSync(copyPath, existingCopy);
    await expectAsync(item.saveAs(copyPath)).toBeRejectedWith(invalidEncoding);
    expect(item.getPath()).toBe(filePath);
    expect(item.isModified()).toBe(true);
    expect(fs.readFileSync(copyPath)).toEqual(existingCopy);

    item.editor.setValueAtPosition([0, 1], "€ 2");
    await lumine.commands.dispatch(tableElement, "core:save");
    expect(item.isModified()).toBe(false);
    expect(fs.readFileSync(filePath)).toEqual(
      Buffer.from("name;value\r\ncoffee;\x80 2", "latin1"),
    );
  });

  it("restores customized sparse layouts and reads legacy array layouts", async () => {
    const item = await openTable();
    item.editor.setScreenColumnOptions(1, { width: 180, align: "right" });
    item.editor.displayTable.setRowHeightAt(1, 48);
    const state = JSON.parse(JSON.stringify(item.serialize()));
    expect(state.layout.columns).toEqual({ 1: { width: 180, align: "right" } });
    expect(state.layout.rowHeights).toEqual({ 1: 48 });

    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    expect(restored.editor.getScreenColumnWidthAt(1)).toBe(180);
    expect(restored.editor.getScreenColumns()[1].align).toBe("right");
    expect(restored.editor.getRowHeightAt(1)).toBe(48);
    expect(Array.isArray(restored.editor.displayTable.rowHeights)).toBe(true);
    restored.destroy();

    state.layout = { columns: [{}, { width: 210 }], rowHeights: [null, 56] };
    const legacy = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => legacy.editor != null);
    expect(legacy.editor.getScreenColumnWidthAt(1)).toBe(210);
    expect(legacy.editor.getRowHeightAt(1)).toBe(56);
    legacy.destroy();
  });

  it("keeps dirty table content while persisting only row height overrides", async () => {
    const item = await openTable();
    item.editor.setValueAtPosition([0, 1], "unsaved");
    item.editor.setScreenColumnOptions(1, { width: 180, align: "center" });
    item.editor.displayTable.setRowHeightAt(1, 48);
    const state = JSON.parse(JSON.stringify(item.serialize()));
    expect(state.editor.displayTable.rowHeights).toEqual({ 1: 48 });

    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    expect(restored.editor.getValueAtPosition([0, 1])).toBe("unsaved");
    expect(restored.editor.getScreenColumnWidthAt(1)).toBe(180);
    expect(restored.editor.getScreenColumns()[1].align).toBe("center");
    expect(restored.editor.getRowHeightAt(1)).toBe(48);
    expect(restored.isModified()).toBe(true);
    restored.destroy();
  });

  it("lays out the opening form without legacy absolute positioning", async () => {
    lumine.config.set("table-editor.showPreview", true);
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    await pollUntil(() => element.querySelector("table-editor-form") != null);
    const form = element.querySelector("table-editor-form");
    const grid = form.querySelector(".table-editor-settings-grid");
    const preview = form.querySelector("table-editor-preview");
    const customDelimiter = form.delimiterCustomField;
    const syntax = form.querySelector(
      ".table-editor-settings-column:not(.table-editor-settings-behavior)",
    );
    const behavior = form.querySelector(".table-editor-settings-behavior");
    const toggles = form.querySelector(".table-editor-toggle-row");
    const messages = form.querySelector(".table-editor-messages");
    const warning = form.querySelector(".table-editor-normalization-warning");

    expect(getComputedStyle(form).display).toBe("block");
    expect(getComputedStyle(grid).display).toBe("grid");
    expect(getComputedStyle(preview).position).toBe("static");
    expect(customDelimiter.hidden).toBe(true);
    expect(behavior.contains(form.commentField)).toBe(true);
    expect(syntax.contains(form.commentField)).toBe(false);
    expect(toggles.children.length).toBe(3);
    expect(getComputedStyle(toggles).display).toBe("flex");
    expect(form.querySelector("select")).toBeNull();
    expect(form.querySelectorAll(".select-box[role='combobox']").length).toBe(
      5,
    );
    expect(form.delimiterSelect.element.getAttribute("aria-label")).toBe(
      "Field Delimiter",
    );
    expect(
      toggles.compareDocumentPosition(messages) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      messages.compareDocumentPosition(warning) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      warning.compareDocumentPosition(preview) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await form.delimiterSelect.open();
    const customOption = Array.from(
      form.delimiterSelect.popup.element.querySelectorAll(".select-box-option"),
    ).find((option) => option.textContent === "Custom");
    customOption.click();
    expect(form.delimiterSelect.value).toBe("custom");
    expect(form.delimiterSelect.popup).toBeNull();
    expect(customDelimiter.hidden).toBe(false);
    expect(form.openTableEditorButton.disabled).toBe(true);

    form.delimiterCustomInput.value = ":";
    form.delimiterCustomInput.dispatchEvent(
      new Event("input", { bubbles: true }),
    );
    await pollUntil(() => !form.openTableEditorButton.disabled);
  });

  it("keeps a removed progress view's frame from painting its replacement", async () => {
    const item = await openTable();
    const element = lumine.views.getView(item);
    const callbacks = [];
    const frame = spyOn(window, "requestAnimationFrame").and.callFake(
      (callback) => {
        callbacks.push(callback);
        return -callbacks.length;
      },
    );
    element.ensureProgress();
    const input = {
      getProgress: () => ({ total: 100, length: 50, ratio: 0.5 }),
    };
    element.input = input;
    element.lines = 12;
    element.requestProgressUpdate();
    const stale = callbacks.at(-1);
    expect(element.progressFrame.pending).toBe(true);
    element.hideProgress();
    expect(element.progress).toBeNull();
    expect(element.progressFrame.pending).toBe(false);

    element.ensureProgress();
    const paint = spyOn(element.progress, "updateReadData");
    element.input = input;
    element.lines = 26;
    const before = callbacks.length;
    element.requestProgressUpdate();
    element.requestProgressUpdate();
    frame.and.callThrough();
    expect(callbacks.length).toBe(before + 1);
    stale(0);
    expect(paint).not.toHaveBeenCalled();
    expect(element.progressFrame.pending).toBe(true);
    callbacks.at(-1)(1);
    expect(paint).toHaveBeenCalledOnceWith(input, 26);
    expect(element.progressFrame.pending).toBe(false);
  });

  it("reschedules the initial open and the progress paint independently after adoption", () => {
    const DelimitedTextEditorElement = require("../lib/csv-editor-element");
    const element = new DelimitedTextEditorElement();
    const item = new DelimitedTextEditor({ filePath });
    const open = spyOn(item, "openIfReady");
    const iframe = document.createElement("iframe");
    workspaceElement.appendChild(iframe);
    workspaceElement.appendChild(element);
    try {
      const oldFrames = [];
      const oldFrame = spyOn(window, "requestAnimationFrame").and.callFake(
        (callback) => {
          oldFrames.push(callback);
          return -oldFrames.length;
        },
      );
      const newFrames = [];
      const newFrame = spyOn(
        iframe.contentWindow,
        "requestAnimationFrame",
      ).and.callFake((callback) => {
        newFrames.push(callback);
        return -newFrames.length;
      });
      element.setModel(item);
      const staleInitial = oldFrames.at(-1);
      element.ensureProgress();
      const paint = spyOn(element.progress, "updateReadData");
      const input = {
        getProgress: () => ({ total: 100, length: 50, ratio: 0.5 }),
      };
      element.input = input;
      element.lines = 12;
      element.requestProgressUpdate();
      const staleProgress = oldFrames.at(-1);
      iframe.contentDocument.body.appendChild(element);
      oldFrame.and.callThrough();
      newFrame.and.callThrough();

      expect(element.ownerDocument).toBe(iframe.contentDocument);
      expect(staleInitial).not.toBe(staleProgress);
      expect(element.initialFrame.pending).toBe(true);
      expect(element.progressFrame.pending).toBe(true);
      expect(newFrames.length).toBeGreaterThanOrEqual(2);
      staleInitial(0);
      staleProgress(0);
      expect(open).not.toHaveBeenCalled();
      expect(paint).not.toHaveBeenCalled();
      newFrames[0](1);
      expect(open).toHaveBeenCalledTimes(1);
      expect(paint).not.toHaveBeenCalled();
      newFrames[1](1);
      expect(paint).toHaveBeenCalledOnceWith(input, 12);
    } finally {
      element.destroy();
      item.destroy();
      iframe.remove();
    }
  });

  it("publishes modified, conflicted, and unmodified file states", async () => {
    const item = await openTable();
    const states = [];
    item.onDidChangeFileState((state) => states.push(state));
    item.editor.setValueAtPosition([0, 1], "changed");
    expect(item.getFileState()).toBe("modified");

    fs.writeFileSync(filePath, "name;value\r\nexternal;9");
    await item.document.handleDiskChange();
    expect(item.getFileState()).toBe("conflicted");

    await item.save();
    expect(item.getFileState()).toBe("unmodified");
    expect(fs.readFileSync(filePath, "utf8")).toBe(
      "name;value\r\nalpha;changed\r\nbeta;2",
    );
    expect(states).toEqual(["modified", "conflicted", "unmodified"]);
  });

  it("keeps local edits made before a debounced disk reload starts", async () => {
    const item = await openTable();
    const document = item.document;
    await document.watcher.ready;
    const load = spyOn(document, "load").and.callThrough();
    await document.handleDiskChange(true);
    item.editor.setValueAtPosition([0, 1], "draft");
    advanceClock(200);
    expect(load).not.toHaveBeenCalled();
    expect(item.getFileState()).toBe("conflicted");
    expect(item.editor.getRows()[0][1]).toBe("draft");
  });

  it("restores unsaved edits made while a shared table was reloading from disk", async () => {
    jasmine.useRealClock();
    const item = await openTable();
    const document = item.document;
    await document.watcher.ready;
    const copy = await item.copy();
    const pane = lumine.workspace.paneForItem(item);
    const table = document.table;
    const entered = holdNextFileRead();
    const load = spyOn(document, "load").and.callThrough();
    try {
      await document.handleDiskChange(true);
      const read = await entered;
      try {
        copy.editor.setValueAtPosition([0, 1], "shared draft");
      } finally {
        read.release();
      }
      await load.calls.mostRecent().returnValue;
      expect(document.table).toBe(table);
      expect(item.editor.getRows()[0][1]).toBe("shared draft");
      expect(item.getFileState()).toBe("conflicted");
    } finally {
      copy.destroy();
    }

    const state = item.serialize();
    const documents = mainModule.serializeSessionState();
    pane.removeItem(item, false);
    item.destroy();
    mainModule.restoreSessionState(documents);
    const restored = mainModule.deserializeDelimitedTextEditor(state);
    try {
      expect(restored.isModified()).toBeTrue();
      expect(restored.getFileState()).toBe("conflicted");
      expect(restored.document.table.getRows()[0][1]).toBe("shared draft");
      expect(fs.readFileSync(filePath, "utf8")).toContain("alpha;1");
    } finally {
      restored.destroy();
    }
  });

  it("shares file data but not display state between copied pane items", async () => {
    const first = await openTable();
    const second = first.copy();
    expect(second.document).toBe(first.document);
    expect(second.editor.table).toBe(first.editor.table);
    expect(second.editor.displayTable).not.toBe(first.editor.displayTable);
    second.editor.setScreenColumnWidthAt(0, 260);
    expect(first.editor.getScreenColumnWidthAt(0)).not.toBe(260);
    second.destroy();
  });

  it("copies a loading item without cancelling the accepted source load", async () => {
    const original = new DelimitedTextEditor({ filePath });
    let releaseLoad;
    const held = new Promise((resolve) => {
      releaseLoad = resolve;
    });
    const load = original.document.load.bind(original.document);
    spyOn(original.document, "load").and.callFake(async (...args) => {
      await held;
      return load(...args);
    });
    let copy;
    try {
      const opening = original.openTableEditor();
      const copying = original.copy();
      const controller = new AbortController();
      const cancelled = original.copy({ signal: controller.signal });
      controller.abort();
      await expectAsync(cancelled).toBeRejected();
      releaseLoad();
      await opening;
      copy = await copying;
      expect(copy.document).toBe(original.document);
      expect(copy.editor.table).toBe(original.editor.table);
      expect(original.document.load).toHaveBeenCalledTimes(1);
      original.destroy();
      expect(copy.editor.getRows()).toEqual([
        ["alpha", "1"],
        ["beta", "2"],
      ]);
    } finally {
      releaseLoad();
      copy?.destroy();
      original.destroy();
    }
  });

  it("keeps a split's queued save on the new URI after Save As", async () => {
    const item = await openTable();
    const copy = await item.copy();
    lumine.workspace.paneForItem(item).splitRight({ items: [copy] });
    const original = fs.readFileSync(filePath, "utf8");
    const target = path.join(directory, "renamed.csv");
    const changed = jasmine.createSpy("path changed");
    item.onDidChangePath(changed);
    const publication = [];
    item.onDidChangePath(() => {
      publication.push(
        copy.getURI(),
        ...lumine.workspace.getPaneItemsForURI(target),
      );
    });
    const movePreferences = spyOn(
      mainModule.filePreferences,
      "move",
    ).and.callThrough();
    const reset = spyOn(item.document, "resetWatcher").and.callThrough();
    item.editor.setValueAtPosition([0, 1], "first");
    const saving = item.saveAs(target);
    copy.editor.setValueAtPosition([0, 1], "second");
    await Promise.all([saving, copy.save()]);

    expect(fs.readFileSync(filePath, "utf8")).toBe(original);
    expect(fs.readFileSync(target, "utf8")).toContain("alpha;second");
    expect(item.getURI()).toBe(target);
    expect(copy.getPath()).toBe(target);
    expect(changed).toHaveBeenCalledOnceWith(target);
    expect(publication).toEqual([target, item, copy]);
    expect(movePreferences).toHaveBeenCalledOnceWith(filePath, target);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(lumine.workspace.getPaneItemsForURI(target)).toEqual([item, copy]);
    expect(lumine.workspace.getPaneItemsForURI(filePath)).toEqual([]);
    copy.destroy();
    expect(lumine.workspace.getPaneItemsForURI(target)).toEqual([item]);
  });

  it("keeps the original destination after a failed Save As", async () => {
    const item = await openTable();
    const saving = item.saveAs(path.join(directory, "missing", "new.csv"));
    item.editor.setValueAtPosition([0, 1], "second");
    await Promise.all([expectAsync(saving).toBeRejected(), item.save()]);
    expect(item.getPath()).toBe(filePath);
    expect(fs.readFileSync(filePath, "utf8")).toContain("alpha;second");
  });

  it("finishes a queued save on the selected copy after the last view closes", async () => {
    const item = await openTable();
    const original = fs.readFileSync(filePath, "utf8");
    const target = path.join(directory, "retired.csv");
    const saving = item.saveAs(target);
    item.editor.setValueAtPosition([0, 1], "second");
    const queued = item.save();
    item.destroy();
    await Promise.all([saving, queued]);
    expect(fs.readFileSync(filePath, "utf8")).toBe(original);
    expect(fs.readFileSync(target, "utf8")).toContain("alpha;second");
    expect(lumine.workspace.getPaneItemsForURI(target)).toEqual([]);
  });

  it("reopens a physically moved table with its unsaved edits and undo history", async () => {
    jasmine.useRealClock();
    const workspace = lumine.workspace;
    const item = await openTable();
    const document = item.document;
    await document.watcher.ready;
    const originalContents = fs.readFileSync(filePath, "utf8");
    item.editor.setValueAtPosition([0, 1], "unsaved");
    const table = document.table;
    const ownerPane = workspace.paneForItem(item);
    const independentPane = ownerPane.splitRight({ activate: false });
    const independent = path.join(directory, "independent.txt");
    fs.writeFileSync(independent, "independent text");
    const target = path.join(directory, "moved.csv");
    const rename = { oldPath: filePath, newPath: target, isDirectory: false };
    const move = workspace.beginFileMove([rename]);
    let confirmed = [],
      opening;
    try {
      await move.ready;
      fs.renameSync(filePath, target);
      confirmed = [rename];

      const openCompleted = jasmine.createSpy("table open completed");
      opening = workspace.open(target, {
        pane: ownerPane,
        searchAllPanes: true,
      });
      void opening.then(openCompleted, openCompleted);
      const unrelated = await workspace.open(independent, {
        pane: independentPane,
        activatePane: false,
      });
      expect(unrelated.getText()).toBe("independent text");
      expect(openCompleted).not.toHaveBeenCalled();
    } finally {
      await move.complete(confirmed);
    }

    expect(await opening).toBe(item);
    expect(item.getPath()).toBe(target);
    expect(item.getURI()).toBe(target);
    expect(item.document).toBe(document);
    expect(document.table).toBe(table);
    expect(item.editor.getRows()[0][1]).toBe("unsaved");
    expect(item.getFileState()).toBe("modified");
    item.editor.undo();
    expect(item.editor.getRows()[0][1]).toBe("1");
    item.editor.redo();
    expect(item.editor.getRows()[0][1]).toBe("unsaved");
    expect(fs.existsSync(filePath)).toBeFalse();
    expect(fs.readFileSync(target, "utf8")).toBe(originalContents);
  });

  it("reconciles an external edit arriving just after its own save", async () => {
    jasmine.useRealClock();
    const item = await openTable();
    await item.save();
    fs.writeFileSync(filePath, "name;value\r\noutside;7");
    await pollUntil(() => item.editor.getRows()[0][0] === "outside");
    expect(item.getFileState()).toBe("unmodified");
  });

  it("protects an undecodable source while saving the validated table to a new path", async () => {
    jasmine.useRealClock();
    const item = await openTable();
    const table = item.document.table;
    await item.document.watcher.ready;
    const element = lumine.views.getView(item);
    const alertSelector = "table-editor-form .alert-danger";

    fs.writeFileSync(filePath, windows1252File);
    await pollUntil(() => element.querySelector(alertSelector) != null);
    const form = element.querySelector("table-editor-form");
    expect(form.messagesContainer.textContent).toMatch(/UTF-8/i);
    expect(item.document.table).toBe(table);
    expect(table.getRows()).toEqual([
      ["alpha", "1"],
      ["beta", "2"],
    ]);
    expect(item.serialize().encodingReadError).toMatch(/UTF-8/i);

    item.editor.setValueAtPosition([0, 1], "edited ✓");
    expect(item.isModified()).toBe(true);
    await expectAsync(item.save()).toBeRejectedWith(invalidEncoding);
    const sourceAlias = `${directory}${path.sep}.${path.sep}sample.csv`;
    await expectAsync(item.saveAs(sourceAlias)).toBeRejectedWith(
      invalidEncoding,
    );
    const sourceHardLink = path.join(directory, "source-alias.csv");
    fs.linkSync(filePath, sourceHardLink);
    try {
      await expectAsync(item.saveAs(sourceHardLink)).toBeRejectedWith(
        invalidEncoding,
      );
      expect(fs.readFileSync(sourceHardLink)).toEqual(windows1252File);
    } finally {
      fs.unlinkSync(sourceHardLink);
    }
    expect(item.getPath()).toBe(filePath);
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);

    const copyPath = path.join(directory, "copy.csv");
    const copyText = "name;value\r\nalpha;edited ✓\r\nbeta;2";
    fs.writeFileSync(copyPath, "existing distinct destination\n");
    const pane = lumine.workspace.paneForItem(item);
    spyOn(pane.getContainer().getWindow(), "showSaveDialog").and.resolveTo({
      filePath: copyPath,
    });
    await lumine.commands.dispatch(form, "core:save-as");
    expect(item.getPath()).toBe(copyPath);
    expect(element.querySelector("table-editor")).not.toBeNull();
    expect(element.querySelector("table-editor-form")).toBeNull();
    expect(item.document.table).toBe(table);
    expect(item.isModified()).toBe(false);
    expect(item.serialize().encodingReadError).toBeUndefined();
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);
    expect(fs.readFileSync(copyPath, "utf8")).toBe(copyText);
    expect(fs.readdirSync(directory).sort()).toEqual([
      "copy.csv",
      "sample.csv",
    ]);

    const source = await lumine.workspace.open(filePath);
    expect(source).not.toBe(item);
    const sourceElement = lumine.views.getView(source);
    await pollUntil(() => sourceElement.querySelector(alertSelector) != null);
    const sourceForm = sourceElement.querySelector("table-editor-form");
    await selectWindows1252(sourceForm);
    await pollUntil(() => !sourceForm.openTableEditorButton.disabled);
    sourceForm.openTableEditorButton.click();
    await pollUntil(() => source.editor != null);
    expect(source.editor.getRows()).toEqual([["coffee", "€"]]);
    await source.save();
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);
    expect(fs.readFileSync(copyPath, "utf8")).toBe(copyText);
  });

  it("preserves pending edits across a failed encoding check and session restore", async () => {
    jasmine.useRealClock();
    const item = await openTable();
    await item.document.watcher.ready;
    item.editor.setValueAtPosition([1, 1], "edited before the disk change");

    fs.writeFileSync(filePath, windows1252File);
    await pollUntil(() => item.getFileState() === "conflicted");
    await expectAsync(item.save()).toBeRejectedWith(invalidEncoding);
    expect(item.isModified()).toBe(true);
    expect(fs.readFileSync(filePath)).toEqual(windows1252File);

    const state = item.serialize();
    expect(state.metadata.encodingValidated).toBe(true);
    expect(state.encodingReadError).toMatch(/UTF-8/i);
    const documents = mainModule.serializeSessionState();
    const pane = lumine.workspace.paneForItem(item);
    pane.removeItem(item, false);
    item.destroy();

    const newSource = "name;value\r\nexternal;valid UTF-8";
    fs.writeFileSync(filePath, newSource);
    const copyPath = path.join(directory, "copy.csv");
    mainModule.restoreSessionState(documents);
    const restored = mainModule.deserializeDelimitedTextEditor(state);
    try {
      expect(restored.openingPromise).toBeFalsy();
      expect(restored.isModified()).toBe(true);
      expect(restored.document.table.getRows()).toEqual([
        ["alpha", "1"],
        ["beta", "edited before the disk change"],
      ]);
      expect(restored.serialize()).toEqual(
        jasmine.objectContaining({
          tableId: state.tableId,
          opened: true,
          encodingReadError: state.encodingReadError,
          metadata: state.metadata,
        }),
      );
      await expectAsync(restored.save()).toBeRejectedWith(invalidEncoding);
      await restored.saveAs(copyPath);
      expect(restored.editor).toBeDefined();
      expect(fs.readFileSync(copyPath, "utf8")).toBe(
        "name;value\r\nalpha;1\r\nbeta;edited before the disk change",
      );
      expect(fs.readFileSync(filePath, "utf8")).toBe(newSource);
    } finally {
      restored.destroy();
    }
  });

  it("serializes dirty data with namespaced versioned state", async () => {
    const item = await openTable();
    item.editor.setValueAtPosition([1, 0], "dirty");
    const state = item.serialize();
    expect(state.deserializer).toBe("table-editor/DelimitedTextEditor");
    expect(state.version).toBe(2);
    expect(state.editor.deserializer).toBe("table-editor/TableEditor");
    expect(state.editor.displayTable.tableId).toBe(item.editor.table.id);
    const documents = mainModule.serializeSessionState();
    expect(documents.tables[state.tableId].modified).toBe(true);
    expect(state.metadata.stats).toBeUndefined();
    expect(Array.isArray(state.metadata.bom)).toBe(true);

    const pane = lumine.workspace.paneForItem(item);
    pane.removeItem(item, false);
    item.destroy();
    mainModule.restoreSessionState(documents);
    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    expect(restored.getFileState()).toBe("modified");
    restored.destroy();
  });

  it("refuses to write a restored table whose cached encoding was never validated", async () => {
    fs.writeFileSync(filePath, "name;value\r\ncoffee;\uFFFD");
    const item = await openTable();
    const state = item.serialize();
    expect(state.metadata.encodingValidated).toBe(true);
    delete state.metadata.encodingValidated;
    const documents = mainModule.serializeSessionState();
    const pane = lumine.workspace.paneForItem(item);
    pane.removeItem(item, false);
    item.destroy();

    // The older reader cached a replacement character for the source euro byte.
    fs.writeFileSync(filePath, windows1252File);
    const { mtimeMs, size } = fs.statSync(filePath);
    state.diskFingerprint = `${mtimeMs}:${size}`;
    const copyPath = path.join(directory, "copy.csv");
    const copyBytes = Buffer.from("existing destination\n");
    fs.writeFileSync(copyPath, copyBytes);

    mainModule.restoreSessionState(documents);
    const restored = mainModule.deserializeDelimitedTextEditor(state);
    try {
      await pollUntil(() => restored.editor != null);
      expect(restored.editor.getRows()).toEqual([["coffee", "\uFFFD"]]);
      await expectAsync(restored.save()).toBeRejectedWith(invalidEncoding);
      await expectAsync(restored.saveAs(copyPath)).toBeRejectedWith(
        invalidEncoding,
      );
      expect(restored.getPath()).toBe(filePath);
      expect(fs.readFileSync(filePath)).toEqual(windows1252File);
      expect(fs.readFileSync(copyPath)).toEqual(copyBytes);
    } finally {
      restored.destroy();
    }
  });

  it("renders only a viewport-sized subset of a large table", async () => {
    const rows = ["name,value"];
    for (let index = 0; index < 500; index++)
      rows.push(`row-${index},${index}`);
    fs.writeFileSync(filePath, rows.join("\n"));
    const item = await openTable();
    const itemElement = lumine.views.getView(item);
    itemElement.style.width = "800px";
    itemElement.style.height = "500px";
    const tableElement = itemElement.querySelector("table-editor");
    tableElement.style.width = "800px";
    tableElement.style.height = "500px";
    await waitForFrames(() => tableElement.grid != null, {
      frames: 20,
      description: "the virtual table render",
    });
    expect(tableElement.querySelectorAll("table-editor-cell").length).toBe(0);
    expect(tableElement.querySelector(".canvas-grid-canvas")).not.toBeNull();
    expect(tableElement.querySelector(".canvas-grid-overlay")).not.toBeNull();
    expect(item.editor.getRowCount()).toBe(500);
  });

  it("tears down the grid adapter with its pane item", async () => {
    const item = await openTable();
    const itemElement = lumine.views.getView(item);
    const tableElement = itemElement.querySelector("table-editor");
    const adapter = tableElement.gridAdapter;
    const grid = adapter.grid;
    const pane = lumine.workspace.paneForItem(item);

    pane.removeItem(item, false);
    item.destroy();

    expect(adapter.destroyed).toBe(true);
    expect(grid.destroyed).toBe(true);
    expect(tableElement.isDestroyed()).toBe(true);
    expect(tableElement.isConnected).toBe(false);
  });

  it("opens the cell editor after a complete double-click gesture", async () => {
    const item = await openTable();
    const itemElement = lumine.views.getView(item);
    itemElement.style.width = "800px";
    itemElement.style.height = "500px";
    const tableElement = itemElement.querySelector("table-editor");
    tableElement.style.width = "800px";
    tableElement.style.height = "500px";
    await waitForFrames(() => tableElement.grid != null, {
      frames: 20,
      description: "the table cell render",
    });

    const grid = tableElement.grid;
    grid.resize(800, 500);
    const target = grid.element;
    const cell = grid.getCellRect(0, 0);
    const dispatchMouse = (type, buttons) =>
      target.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons,
          clientX: cell.left + 10,
          clientY: cell.top + 10,
        }),
      );

    for (let click = 0; click < 2; click++) {
      dispatchMouse("mousedown", 1);
      dispatchMouse("mouseup", 0);
      dispatchMouse("click", 0);
    }
    dispatchMouse("dblclick", 0);

    expect(grid.dragging).toBe(false);
    expect(tableElement.isEditing()).toBe(true);
    expect(tableElement.editorElement.matches("lumine-text-editor[mini]")).toBe(
      true,
    );
    expect(tableElement.editor.getGrammar().scopeName).toBe("text.plain");
  });

  it("falls back to Plain Text until a column grammar becomes available", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    await pollUntil(() => tableElement.grid != null);
    item.editor.getScreenColumn(0).grammarScope = "source.json";

    tableElement.startCellEdit();
    expect(tableElement.editor.getGrammar().scopeName).toBe("text.plain");

    await lumine.packages.activatePackage("language-json");
    await pollUntil(
      () => tableElement.editor.getGrammar().scopeName === "source.json",
    );
    expect(tableElement.editor.getGrammar().scopeName).toBe("source.json");
  });

  it("keeps the original anchor while extending a selection up and left", async () => {
    const item = await openTable();
    item.editor.addColumn("third");
    item.editor.addColumn("fourth");
    item.editor.addRow(["gamma", "3", "c", "d"]);
    item.editor.addRow(["delta", "4", "e", "f"]);
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;

    grid.startSelection({ zone: "body", row: 3, column: 3 });
    grid.extendSelection({ zone: "body", row: 2, column: 2 }, false);
    grid.extendSelection({ zone: "body", row: 1, column: 1 }, false);

    expect(grid.normalizedSelections()).toEqual([
      { r0: 1, c0: 1, r1: 3, c1: 3 },
    ]);
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [1, 1],
      [4, 4],
    ]);
    expect(item.editor.getCursorScreenPosition().serialize()).toEqual([1, 1]);
  });

  it("replaces every previous model selection when a new gesture starts", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;

    grid.startSelection({ zone: "body", row: 0, column: 0 });
    grid.startSelection({ zone: "body", row: 1, column: 1 }, true);
    expect(item.editor.getSelections().length).toBe(2);

    grid.startSelection({ zone: "body", row: 0, column: 1 });
    expect(item.editor.getSelections().length).toBe(1);
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it("moves the active cell while Shift-arrows extend and shrink from a fixed anchor", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;
    grid.startSelection({ zone: "body", row: 1, column: 1 });

    lumine.commands.dispatch(grid.element, "core:select-up");
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [0, 1],
      [2, 2],
    ]);
    expect(item.editor.getCursorScreenPosition().serialize()).toEqual([0, 1]);

    lumine.commands.dispatch(grid.element, "core:select-left");
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(item.editor.getCursorScreenPosition().serialize()).toEqual([0, 0]);

    lumine.commands.dispatch(grid.element, "core:select-right");
    lumine.commands.dispatch(grid.element, "core:select-down");
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(item.editor.getCursorScreenPosition().serialize()).toEqual([1, 1]);
  });

  it("synchronizes canvas selections, variable row sizes, and context zones", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;
    grid.resize(800, 500);

    grid.startSelection({ zone: "body", row: 0, column: 0 });
    grid.extendSelection({ zone: "body", row: 1, column: 1 });
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(item.editor.getCursorScreenPosition().serialize()).toEqual([1, 1]);

    grid.setRowSize(1, 36);
    expect(item.editor.getScreenRowHeightAt(1)).toBe(36);

    const row = grid.getRowRect(0);
    grid.element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        clientX: row.left + 4,
        clientY: row.top + 4,
      }),
    );
    expect(tableElement.dataset.contextZone).toBe("row");
    expect(tableElement.contextMenuRow).toBe(0);
  });

  it("fits cells through the public grid measurement facade", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const initialWidth = item.editor.getScreenColumnWidthAt(0);
    const initialHeight = item.editor.getScreenRowHeightAt(0);
    item.editor.setValueAtPosition(
      [0, 0],
      "a value wide enough to grow the column",
    );
    item.editor.setValueAtPosition([0, 1], "first\nsecond\nthird");

    await tableElement.fitColumnToContent(0);
    await tableElement.fitRowToContent(0);

    expect(item.editor.getScreenColumnWidthAt(0)).toBeGreaterThan(initialWidth);
    expect(item.editor.getScreenRowHeightAt(0)).toBeGreaterThan(initialHeight);
  });

  it("updates both resize axes when read-only changes", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");

    tableElement.setAttribute("read-only", "");
    expect(tableElement.grid.setResizable()).toEqual({
      columns: false,
      rows: false,
    });
    tableElement.removeAttribute("read-only");
    expect(tableElement.grid.setResizable()).toEqual({
      columns: true,
      rows: true,
    });
  });

  it("selects headers on click and sorts columns through Alt-click or the context menu", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;
    grid.startSelection({ zone: "column", row: 0, column: 1 });
    expect(item.editor.getSelectedRange().serialize()).toEqual([
      [0, 1],
      [2, 2],
    ]);
    expect(item.editor.order).toBeUndefined();

    expect(grid.requestSort(0, "cycle", "alt-click")).toBe(true);
    expect(item.editor.order).toBe(0);
    expect(item.editor.direction).toBe(1);

    tableElement.setContextMenuTarget({ zone: "column", row: 0, column: 1 });
    lumine.commands.dispatch(tableElement, "table-editor:sort-descending");
    expect(item.editor.order).toBe(1);
    expect(item.editor.direction).toBe(-1);
    lumine.commands.dispatch(tableElement, "table-editor:clear-sort");
    expect(item.editor.order).toBeNull();
  });

  it("keeps gutter numbers attached to model rows while sorting", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const rowLabel = (screenRow) =>
      tableElement.gridAdapter.rowLabel(screenRow);

    expect([rowLabel(0), rowLabel(1)]).toEqual([1, 2]);
    item.editor.sortBy(0, -1);
    expect(item.editor.getScreenRows().map((row) => row[0])).toEqual([
      "beta",
      "alpha",
    ]);
    expect([rowLabel(0), rowLabel(1)]).toEqual([2, 1]);

    item.editor.applySort();
    expect([rowLabel(0), rowLabel(1)]).toEqual([1, 2]);
  });

  it("dispatches clipboard and history commands once from the canvas surface", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;
    grid.startSelection({ zone: "body", row: 0, column: 0 });
    grid.extendSelection({ zone: "body", row: 1, column: 1 });

    lumine.commands.dispatch(grid.element, "core:copy");
    expect(lumine.clipboard.read().replace(/\r\n/g, "\n")).toBe(
      "alpha\t1\nbeta\t2",
    );
    lumine.clipboard.write("changed");
    lumine.commands.dispatch(grid.element, "core:paste");
    expect(item.editor.getRows()).toEqual([
      ["changed", "changed"],
      ["changed", "changed"],
    ]);
    lumine.commands.dispatch(grid.element, "core:undo");
    expect(item.editor.getRows()).toEqual([
      ["alpha", "1"],
      ["beta", "2"],
    ]);
  });

  it("renames a canvas column header through the native mini editor", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;
    grid.resize(800, 500);
    const column = grid.getColumnRect(0);
    grid.element.dispatchEvent(
      new MouseEvent("dblclick", {
        bubbles: true,
        detail: 2,
        clientX: column.left + 10,
        clientY: column.top + column.height / 2,
      }),
    );

    expect(tableElement.isEditing()).toBe(true);
    expect(tableElement.editingKind).toBe("column");
    expect(tableElement.editor.getGrammar().scopeName).toBe("text.plain");
    tableElement.editor.setText("renamed");
    lumine.commands.dispatch(tableElement.editorElement, "core:confirm");
    expect(item.editor.getScreenColumn(0).name).toBe("renamed");
  });

  it("does not expose a partial table when parsing fails", async () => {
    fs.writeFileSync(filePath, "a,b\n1,2,3\n", "utf8");
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    await pollUntil(() => element.querySelector(".alert-danger") != null);
    expect(item.editor).toBeUndefined();
    expect(item.document.table).toBeUndefined();
  });
});
