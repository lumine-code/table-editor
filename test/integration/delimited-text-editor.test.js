const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const DelimitedTextEditor = require("../../lib/csv/csv-editor");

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
  const invalidEncoding = {
    code: "DELIMITED_INVALID_ENCODING",
  };

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;
    directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "table-editor-spec-")),
    );
    filePath = path.join(directory, "sample.csv");
    fs.writeFileSync(filePath, "name;value\r\nalpha;1\r\nbeta;2", "utf8");
    previewReads = t.mock.method(DelimitedTextEditor.prototype, "previewCSV");
    fileReadClosures = [];
    onFileRead = null;
    const createReadStream = fs.createReadStream;
    t.mock.method(fs, "createReadStream", (readPath, ...args) => {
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
    window.attachToDOM(workspaceElement);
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
      previewReads.mock.calls.map(({ result }) => result),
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

  async function openPreview() {
    lumine.config.set("table-editor.showPreview", true);
    const item = await lumine.workspace.open(filePath);
    const form = lumine.views.getView(item).querySelector("table-editor-form");
    const { preview, openTableEditorButton: open } = form;
    await pollUntil(() => preview.querySelector("tbody"));
    return { item, form, preview, open };
  }

  function holdNextFileRead() {
    const entered = Promise.withResolvers();
    onFileRead = (stream) => {
      onFileRead = null;
      const read = stream._read.bind(stream);
      const readSpy = mocks.method(stream, "_read", (size) => {
        entered.resolve({
          stream,
          release() {
            readSpy.mock.restore();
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
    assert.equal(form.encodingSelect.value, "windows1252");
  }

  it("takes focus back from a text editor when returning to the CSV preview", async () => {
    const { item, form } = await openPreview();
    const view = lumine.views.getView(item);
    const source = await lumine.workspace.open();
    const pane = lumine.workspace.paneForItem(item);
    source.getElement().focus();
    assert.ok(source.getElement().contains(document.activeElement));
    pane.activateItem(item);
    assert.ok(
      view.contains(document.activeElement),
      "preview owns keyboard input",
    );
    form.headerInput.focus();
    view.focus();
    assert.ok(
      document.activeElement === form.headerInput,
      "keep an active field",
    );
    await new Promise(requestAnimationFrame);
    assert.ok(document.activeElement === form.headerInput);
  });

  for (const moveFocus of [false, true]) {
    it(`opens the grid ${moveFocus ? "without taking focus from a newer input" : "with keyboard focus from the preview"}`, async (t) => {
      const { item, open } = await openPreview();
      const view = lumine.views.getView(item);
      const field = document.createElement("input");
      window.attachToDOM(field);
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const load = item.document.load.bind(item.document);
      t.mock.method(item.document, "load", async (...args) => {
        entered.resolve();
        await gate.promise;
        return load(...args);
      });
      open.focus();
      assert.ok(document.activeElement === open);
      const opening = item.openTableEditor(view.collectOptions());
      await entered.promise;
      const held = view.contains(document.activeElement);
      if (moveFocus) field.focus();
      gate.resolve();
      await opening;
      assert.ok(item.editor && view.tableElement);
      if (moveFocus)
        assert.ok(document.activeElement === field, "honor the newer target");
      else {
        assert.ok(held, "keep focus during the load");
        assert.ok(view.tableElement.hasFocus(), "focus the new grid");
      }
    });
  }

  it("publishes live table dimensions and detected source metadata", async (t) => {
    const item = await openTable();
    const findRow = (id) =>
      item
        .getMetadata()
        .flatMap((section) => section.rows)
        .find((row) => row.id === id);
    assert.equal(findRow("rows").value, 2);
    assert.equal(findRow("columns").value, 2);
    assert.equal(findRow("delimiter").value, ";");
    assert.equal(findRow("record-delimiter").value, "CRLF");
    const changed = t.mock.fn();
    const lease = item.onDidChangeMetadata(changed);
    try {
      item.editor.addRow(["gamma", "3"]);
      assert.equal(findRow("rows").value, 3);
      globalThis.assertCalledWith(changed);
      lease.dispose();
      changed.mock.resetCalls();
      item.editor.addRow(["delta", "4"]);
      assert.equal(changed.mock.callCount(), 0);
    } finally {
      lease.dispose();
    }
  });

  it("opens configured extensions and leaves unrelated files to the text editor", async () => {
    const item = await openTable();
    assert.equal(item instanceof DelimitedTextEditor, true);
    assert.deepEqual(item.editor.getColumns(), ["name", "value"]);
    assert.deepEqual(item.editor.getRows(), [
      ["alpha", "1"],
      ["beta", "2"],
    ]);

    const textPath = path.join(directory, "notes.txt");
    fs.writeFileSync(textPath, "plain text");
    const textItem = await lumine.workspace.open(textPath);
    assert.equal(lumine.workspace.isTextEditor(textItem), true);
  });

  it("offers Table Editor as the default without loading a table to build the list", () => {
    assert.deepEqual(lumine.workspace.getAvailablePathOpeners(filePath), [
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
    assert.equal(lumine.workspace.getPaneItems().length, 0);
    assert.equal(previewReads.mock.callCount(), 0);
  });

  it("opens and reuses the explicitly selected view independently of another view of the file", async () => {
    const table = await openTable();
    const text = await lumine.workspace.open(filePath, {
      opener: "text-editor",
    });
    assert.equal(lumine.workspace.isTextEditor(text), true);
    assert.notEqual(text, table);
    assert.equal(
      await lumine.workspace.open(filePath, { opener: "table-editor" }),
      table,
    );
    assert.equal(
      await lumine.workspace.open(filePath, { opener: "text-editor" }),
      text,
    );
  });

  it("keeps delimited-text pane items in the workspace center", async () => {
    const item = await lumine.workspace.open(filePath, { location: "bottom" });
    await pollUntil(() => item.editor != null);
    const pane = lumine.workspace.paneForItem(item);

    assert.equal(item.getDefaultLocation(), "center");
    assert.deepEqual(item.getAllowedLocations(), ["center"]);
    assert.equal(item.getIconName, undefined);
    assert.equal(pane.getContainer().getLocation(), "center");
    assert.ok(!lumine.workspace.getBottomDock().getPaneItems().includes(item));
    assert.equal(
      lumine.workspace.getBottomDock().getActivePane().isItemAllowed(item),
      false,
    );
  });

  it("shows parsing settings before opening the table", async () => {
    lumine.config.set("table-editor.showPreview", true);
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    await pollUntil(() => element.querySelector("table-editor-form") != null);
    assert.equal(item.editor, undefined);
    assert.notEqual(element.querySelector("table-editor-preview"), null);
    assert.equal(
      element.querySelector(".table-editor-normalization-warning").hidden,
      true,
    );
    assert.equal(
      element.querySelector("table-editor-form").openTextEditorButton,
      undefined,
    );
    assert.equal(element.querySelector(".table-editor-remember-choice"), null);
  });

  it("keeps parsing options available after cancelling a large CSV load", async (t) => {
    const value = "x".repeat(1024 * 1024);
    fs.writeFileSync(filePath, `name;value\r\nalpha;${value}`, "utf8");
    lumine.config.set("table-editor.showPreview", true);
    lumine.config.set("table-editor.delimitedText.previewRows", 1);
    lumine.config.set("table-editor.delimitedText.largeFileWarningMB", 1);
    const item = await lumine.workspace.open(filePath);
    const pane = lumine.workspace.paneForItem(item);
    const confirm = t.mock.method(
      pane.getContainer().getWindow(),
      "confirm",
      async () => 1,
    );
    const element = lumine.views.getView(item);
    const form = element.querySelector("table-editor-form");
    await pollUntil(() => !form.openTableEditorButton.disabled);
    form.headerInput.checked = false;
    form.headerInput.dispatchEvent(new Event("change", { bubbles: true }));
    await pollUntil(() => !form.openTableEditorButton.disabled);
    const previewReadCount = fileReadClosures.length;

    form.openTableEditorButton.click();
    assert.equal(await item.openingPromise, null);
    assert.equal(confirm.mock.callCount(), 1);
    assert.deepEqual(
      [...confirm.mock.calls.at(-1).arguments[0].buttons],
      ["Load Table", "Cancel"],
    );
    assert.equal(fileReadClosures.length, previewReadCount);
    assert.equal(item.document.table, undefined);
    assert.equal(element.querySelector("table-editor-progress"), null);
    const remainingForm = element.querySelector("table-editor-form");
    assert.equal(remainingForm, form);
    assert.equal(form.headerInput.checked, false);
    assert.equal(form.openTableEditorButton.disabled, false);

    if (remainingForm !== form) return;
    confirm.mock.mockImplementation(async () => 0);
    form.openTableEditorButton.click();
    await item.openingPromise;
    assert.equal(confirm.mock.callCount(), 2);
    const [header, record] = item.editor.getRows();
    assert.deepEqual(header, ["name", "value"]);
    assert.equal(record[0], "alpha");
    assert.equal(record[1] === value, true);
    assert.equal(element.querySelector("table-editor-progress"), null);
  });

  it("keeps the scrolled preview until the latest form change is ready", async () => {
    const record = Array.from({ length: 60 }, (_, i) => `value-${i}`).join(";");
    fs.writeFileSync(filePath, (record + "\r\n").repeat(39) + record + " ");
    const { form, preview, open } = await openPreview();
    const wrapper = preview.querySelector(".table-wrapper");
    const headerTop = () =>
      preview.querySelector("th").getBoundingClientRect().top -
      wrapper.getBoundingClientRect().top;
    const top = headerTop();
    wrapper.scrollLeft = 100;
    wrapper.scrollTop = 90;
    const calls = previewReads.mock.callCount();
    const next = holdNextFileRead();
    form.headerInput.click();
    form.headerInput.click();
    form.headerInput.click();
    const held = await next;
    try {
      assert.equal(open.disabled, true);
      assert.equal(preview.getAttribute("aria-busy"), "true");
      assert.equal(form.previewSpinner.hidden, false);
      assert.equal(preview.querySelector(".table-wrapper"), wrapper);
      assert.equal(wrapper.querySelectorAll("tbody tr").length, 39);
      assert.equal(previewReads.mock.callCount(), calls + 1);
    } finally {
      held.release();
    }

    await pollUntil(() => !open.disabled);
    assert.notEqual(preview.getAttribute("aria-busy"), "true");
    assert.equal(form.previewSpinner.hidden, true);
    const current = preview.querySelector(".table-wrapper");
    assert.equal(current.scrollLeft, 100);
    assert.equal(current.scrollTop, 90);
    assert.equal(headerTop(), top);
    const rows = current.querySelectorAll("tbody tr");
    assert.equal(rows.length, 40);
    assert.equal(rows[39].firstElementChild.textContent, "40");
    assert.equal(rows[39].lastElementChild.textContent, "value-59 ");
    form.headerInput.click();
    await pollUntil(() => !open.disabled);
    const lastRow = () => preview.querySelector("tbody tr:last-child");
    assert.equal(lastRow().firstElementChild.textContent, "39");
    form.trimSelect.value = "right";
    form.trimSelect.element.dispatchEvent(
      new Event("change", { bubbles: true }),
    );
    await pollUntil(() => !open.disabled);
    assert.equal(lastRow().lastElementChild.textContent, "value-59");
  });

  it("reaches the CSV form and its nested preview independently in a short pane", async () => {
    const record = Array.from({ length: 10 }, (_, i) => `value-${i}`).join(";");
    fs.writeFileSync(filePath, (record + "\r\n").repeat(50));
    const { item, preview, form } = await openPreview();
    const view = lumine.views.getView(item);
    view.style.cssText =
      "position:fixed;inset:10px auto auto 10px;width:360px;height:340px";
    const outer = view.formContainer;
    const inner = preview.querySelector(".table-wrapper");
    await new Promise(requestAnimationFrame);
    assert.ok(view.clientHeight > 0 && inner.clientHeight > 0);
    assert.ok(
      outer.clientHeight > 0 && outer.clientHeight <= view.clientHeight,
      "form fits the pane",
    );
    assert.ok(outer.scrollHeight > outer.clientHeight + 200, "form scrolls");
    assert.ok(inner.scrollHeight > inner.clientHeight + 100, "preview scrolls");
    view.focus();
    assert.ok(document.activeElement === outer, "key commands reach the form");
    await lumine.commands.dispatch(outer, "core:move-to-bottom");
    const end = outer.scrollTop;
    assert.ok(
      end > 0 && Math.abs(outer.scrollHeight - outer.clientHeight - end) <= 1,
    );
    assert.ok(
      inner.getBoundingClientRect().bottom <=
        view.getBoundingClientRect().bottom + 1,
    );
    assert.equal(inner.scrollTop, 0);
    inner.focus({ preventScroll: true });
    await lumine.commands.dispatch(inner, "core:move-to-bottom");
    assert.ok(
      inner.scrollTop > 0 &&
        Math.abs(inner.scrollHeight - inner.clientHeight - inner.scrollTop) <=
          1,
    );
    assert.equal(outer.scrollTop, end);
    await lumine.commands.dispatch(inner, "core:move-to-top");
    assert.equal(inner.scrollTop, 0);
    assert.equal(outer.scrollTop, end);
    await lumine.commands.dispatch(outer, "core:move-to-top");
    assert.equal(outer.scrollTop, 0);
    form.headerInput.focus();
    view.focus();
    assert.ok(
      document.activeElement === form.headerInput,
      "a focused control keeps the keyboard",
    );
    await item.openTableEditor(view.collectOptions());
    assert.ok(view.tableElement?.hasFocus(), "table takes over from the form");
    for (const element of [outer, inner])
      assert.equal(
        element.hasAttribute("data-lumine-scroll-navigation"),
        false,
      );
  });

  it("keeps a wide preview painted, focused and scrolled while changing headers", async () => {
    const row = Array.from(
      { length: 240 },
      (_, column) => "value-" + column,
    ).join(";");
    fs.writeFileSync(filePath, (row + "\r\n").repeat(49) + row);
    lumine.config.set("table-editor.showPreview", true);
    const item = await lumine.workspace.open(filePath);
    const form = lumine.views.getView(item).querySelector("table-editor-form");
    const { preview, openTableEditorButton: open } = form;
    await pollUntil(() => !open.disabled && preview.firstElementChild);
    const grid = preview.querySelector('[role="grid"]');
    assert.ok(grid);
    assert.equal(grid.getAttribute("aria-rowcount"), "49");
    assert.equal(grid.getAttribute("aria-colcount"), "240");
    assert.ok(preview.querySelectorAll("*").length < 100);
    const scroll = grid.querySelector(".canvas-grid-scroll");
    scroll.scrollLeft = 300;
    scroll.scrollTop = 90;
    grid.focus();
    const before = scroll.scrollWidth;
    const calls = previewReads.mock.callCount();
    const next = holdNextFileRead();
    for (let i = 0; i < 5; i++) form.headerInput.click();
    const held = await next;
    try {
      assert.equal(preview.getAttribute("aria-busy"), "true");
      assert.equal(preview.firstElementChild, grid);
      assert.equal(grid.getAttribute("aria-rowcount"), "49");
      assert.equal(open.disabled, true);
    } finally {
      held.release();
    }
    await pollUntil(() => !open.disabled);
    assert.equal(previewReads.mock.callCount(), calls + 1);
    assert.equal(preview.firstElementChild, grid);
    assert.equal(grid.getAttribute("aria-rowcount"), "50");
    assert.equal(grid.ownerDocument.activeElement, grid);
    assert.equal(scroll.scrollWidth, before);
    assert.equal(scroll.scrollLeft, 300);
    assert.equal(scroll.scrollTop, 90);
    // The accessible active cell reflects real data even at the far edge.
    const end = lumine.keymaps.constructor.buildKeydownEvent("end", {
      target: grid,
      ctrl: process.platform !== "darwin",
      meta: process.platform === "darwin",
    });
    lumine.keymaps.handleKeyboardEvent(end);
    assert.ok(end.defaultPrevented);
    const cell = grid.querySelector('[role="gridcell"]');
    assert.equal(cell.getAttribute("aria-colindex"), "240");
    assert.match(cell.textContent, /value-239$/);
  });

  it("transfers preview navigation between a native table and a canvas grid", async () => {
    const { preview } = await openPreview();
    const records = (count) =>
      Array.from({ length: 50 }, (_, row) =>
        Array.from({ length: count }, (_, column) => `Cell ${row}-${column}`),
      );
    const narrow = records(40);
    preview.render(narrow);
    const first = preview.querySelector(".table-wrapper");
    first.focus({ preventScroll: true });
    first.scrollLeft = 160;
    first.scrollTop = 90;
    assert.equal(first.scrollLeft, 160);
    assert.equal(first.scrollTop, 90);
    preview.render(records(240));
    const grid = preview.querySelector('[role="grid"]');
    assert.ok(document.activeElement === grid, "canvas grid takes focus");
    assert.equal(first.hasAttribute("data-lumine-scroll-navigation"), false);
    assert.equal(grid.hasAttribute("data-lumine-scroll-navigation"), false);
    const scroll = grid.querySelector(".canvas-grid-scroll");
    assert.equal(scroll.scrollLeft, 160);
    assert.equal(scroll.scrollTop, 90);
    preview.render(narrow);
    const second = preview.querySelector(".table-wrapper");
    assert.ok(
      document.activeElement === second,
      "native table takes focus back",
    );
    assert.equal(second.scrollLeft, 160);
    assert.equal(second.scrollTop, 90);
    await lumine.commands.dispatch(second, "core:move-to-top");
    assert.equal(second.scrollTop, 0);
    assert.equal(second.scrollLeft, 160);
    preview.clear();
    assert.equal(second.hasAttribute("data-lumine-scroll-navigation"), false);
  });

  it("rebinds the wide preview in a detached window without losing the visible cells", async () => {
    const row = Array.from({ length: 128 }, (_, i) => "sample " + i).join(";");
    fs.writeFileSync(filePath, (row + "\n").repeat(80));
    lumine.config.set("table-editor.showPreview", true);
    const workspace = lumine.workspace;
    const item = await workspace.open(filePath);
    const preview = lumine.views
      .getView(item)
      .querySelector("table-editor-preview");
    await pollUntil(() => preview.grid?.viewWidth > 0);
    const grid = preview.grid;
    const scroll = { left: 300, top: 122 };
    grid.setScrollState(scroll);
    const check = (host) => {
      assert.equal(preview.grid, grid);
      assert.equal(grid.presentationWindow, host.getDocument().defaultView);
      assert.partialDeepStrictEqual(grid.getScrollState(), scroll);
    };
    const extra = await workspace.detachItem(item);
    try {
      check(extra);
    } finally {
      await workspace.attachWindow(extra);
    }
    check(workspace.getMainWindow());
  });

  it("releases the grid on a smaller preview, failure, clear and disposal", async (t) => {
    const Preview = require("../../lib/csv/csv-preview-element");
    const preview = new Preview();
    globalThis.attachToDOM(preview);
    const wide = [
      ["label", ""],
      Array.from({ length: 8500 }, (_, i) => String(i)),
      ["last"],
    ];
    const small = [
      ["Name", "Count"],
      ["Short", "2"],
    ];
    for (const retire of [
      () => preview.render(small, { header: true }),
      () => preview.error(new Error("preview failed")),
      () => preview.render([]),
      () => preview.clear(),
    ]) {
      preview.render(wide, { header: true });
      const grid = preview.grid;
      assert.ok(grid);
      assert.equal(grid.element.getAttribute("aria-colcount"), "8500");
      assert.equal(grid.valueText(wide[2], grid.columns[1], 1), "");
      assert.equal(grid.columns[2].label, "");
      assert.equal(grid.rowCount, 2);
      const destroy = t.mock.method(grid, "destroy");
      retire();
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(grid.element.isConnected, false);
      assert.equal(preview.querySelector('[role="grid"]'), null);
    }
    preview.render(small, { header: true });
    assert.equal(
      preview.querySelector("tbody tr td:last-child").textContent,
      "2",
    );
    preview.remove();
  });

  it("cancels the busy state on incomplete input without enabling the old result", async () => {
    const { item, form, preview, open } = await openPreview();
    const accepted = preview.querySelector("table");
    const edit = (value) => {
      form.quoteInput.value = value;
      form.quoteInput.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const next = holdNextFileRead();
    edit("'");
    const held = await next;
    try {
      edit("");
      assert.equal(held.stream.destroyed, true);
      assert.notEqual(preview.getAttribute("aria-busy"), "true");
      assert.equal(preview.querySelector("table"), accepted);
      assert.equal(open.disabled, true);
      open.click();
      assert.equal(item.openingPromise, undefined);
    } finally {
      held.release();
    }
    edit('"');
    await pollUntil(() => !open.disabled);
    assert.equal(preview.querySelectorAll("tbody tr").length, 2);
  });

  it("discards a late successful read after the separator changes", async (t) => {
    const { item, form, preview, open } = await openPreview();
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    const read = item.previewCSV.bind(item);
    const slow = t.mock.method(
      item,
      "previewCSV",
      async (...args) => {
        const records = await read(...args);
        ready.resolve();
        await release.promise;
        return records;
      },
      { times: 1 },
    );
    const edit = (value) => {
      form.delimiterSelect.value = "custom";
      form.delimiterCustomInput.value = value;
      form.delimiterCustomInput.dispatchEvent(
        new Event("input", { bubbles: true }),
      );
    };
    edit("|");
    await ready.promise;
    try {
      edit(";");
      await pollUntil(() => !open.disabled);
    } finally {
      release.resolve();
    }
    await slow.mock.calls[0].result;
    assert.equal(preview.querySelectorAll("th").length, 3);
    assert.equal(preview.querySelector("tbody td:last-child").textContent, "1");
    assert.equal(open.disabled, false);
  });

  it("applies save-only settings without rereading the preview", async () => {
    const { item, form, open } = await openPreview();
    const calls = previewReads.mock.callCount();
    form.quoteAllInput.click();
    await form.eofSelect.open();
    const always = Array.from(
      form.eofSelect.popup.element.querySelectorAll(".select-box-option"),
    ).find((option) => option.textContent === "Always add final newline");
    always.click();
    assert.equal(open.disabled, false);
    open.click();
    await item.openingPromise;
    assert.equal(previewReads.mock.callCount(), calls);
    item.editor.setValueAtPosition([1, 1], "3");
    await item.save();
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      '"name";"value"\r\n"alpha";"1"\r\n"beta";"3"\r\n',
    );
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
      assert.equal(first.stream.destroyed, true);
      await pollUntil(() => !form.openTableEditorButton.disabled);
      const rows = form.preview.querySelectorAll("tbody tr");
      assert.equal(rows.length, 3);
      assert.ok(rows[0].textContent.includes("name"));
      assert.equal(form.preview.querySelector(".alert-danger"), null);

      const lastRead = holdNextFileRead();
      changeHeader(true);
      last = await lastRead;
      await lumine.workspace.paneForItem(item).destroyItem(item, true);
      assert.equal(last.stream.destroyed, true);
      assert.notEqual(form.preview.getAttribute("aria-busy"), "true");
    } finally {
      first.release();
      last?.release();
    }
  });

  it("requires a successful encoding preview before opening Windows-1252 bytes", async (t) => {
    fs.writeFileSync(filePath, windows1252File);
    lumine.config.set("table-editor.showPreview", true);
    lumine.config.set("table-editor.delimitedText.encoding", "auto");

    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    const alertSelector = "table-editor-preview .alert-danger";
    await pollUntil(() => element.querySelector(alertSelector) != null);
    const form = element.querySelector("table-editor-form");
    assert.equal(form.openTableEditorButton.disabled, true);
    assert.match(element.querySelector(alertSelector).textContent, /UTF-8/i);
    assert.match(form.messagesContainer.textContent, /choose.+encoding/i);
    assert.equal(item.document.table, undefined);

    await selectWindows1252(form);
    await pollUntil(() => !form.openTableEditorButton.disabled);
    assert.ok(form.preview.querySelector("tbody tr").textContent.includes("€"));
    form.openTableEditorButton.click();
    await pollUntil(() => item.editor != null);
    assert.deepEqual(item.editor.getRows(), [["coffee", "€"]]);

    await item.save();
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);

    const tableElement = element.querySelector("table-editor");
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    item.editor.setValueAtPosition([0, 1], "😀");
    await assert.rejects(
      lumine.commands.dispatch(tableElement, "core:save"),
      invalidEncoding,
    );
    assert.equal(warning.mock.callCount(), 1);
    const [title, { detail }] = warning.mock.calls.at(-1).arguments;
    assert.equal(title, "Unable to save table");
    assert.ok(detail.includes("Windows 1252"));
    assert.equal(item.isModified(), true);
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);

    const copyPath = path.join(directory, "copy.csv");
    const existingCopy = Buffer.from("keep this destination\n");
    fs.writeFileSync(copyPath, existingCopy);
    await assert.rejects(item.saveAs(copyPath), invalidEncoding);
    assert.equal(item.getPath(), filePath);
    assert.equal(item.isModified(), true);
    assert.deepEqual(fs.readFileSync(copyPath), existingCopy);

    item.editor.setValueAtPosition([0, 1], "€ 2");
    await lumine.commands.dispatch(tableElement, "core:save");
    assert.equal(item.isModified(), false);
    assert.deepEqual(
      fs.readFileSync(filePath),
      Buffer.from("name;value\r\ncoffee;\x80 2", "latin1"),
    );
  });

  it("restores customized sparse layouts and reads legacy array layouts", async () => {
    const item = await openTable();
    item.editor.setScreenColumnOptions(1, { width: 180, align: "right" });
    item.editor.displayTable.setRowHeightAt(1, 48);
    const state = JSON.parse(JSON.stringify(item.serialize()));
    assert.deepEqual(state.layout.columns, {
      1: { width: 180, align: "right" },
    });
    assert.deepEqual(state.layout.rowHeights, { 1: 48 });

    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    assert.equal(restored.editor.getScreenColumnWidthAt(1), 180);
    assert.equal(restored.editor.getScreenColumns()[1].align, "right");
    assert.equal(restored.editor.getRowHeightAt(1), 48);
    assert.equal(Array.isArray(restored.editor.displayTable.rowHeights), true);
    restored.destroy();

    state.layout = { columns: [{}, { width: 210 }], rowHeights: [null, 56] };
    const legacy = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => legacy.editor != null);
    assert.equal(legacy.editor.getScreenColumnWidthAt(1), 210);
    assert.equal(legacy.editor.getRowHeightAt(1), 56);
    legacy.destroy();
  });

  it("keeps dirty table content while persisting only row height overrides", async () => {
    const item = await openTable();
    item.editor.setValueAtPosition([0, 1], "unsaved");
    item.editor.setScreenColumnOptions(1, { width: 180, align: "center" });
    item.editor.displayTable.setRowHeightAt(1, 48);
    const state = JSON.parse(JSON.stringify(item.serialize()));
    assert.deepEqual(state.editor.displayTable.rowHeights, { 1: 48 });

    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    assert.equal(restored.editor.getValueAtPosition([0, 1]), "unsaved");
    assert.equal(restored.editor.getScreenColumnWidthAt(1), 180);
    assert.equal(restored.editor.getScreenColumns()[1].align, "center");
    assert.equal(restored.editor.getRowHeightAt(1), 48);
    assert.equal(restored.isModified(), true);
    restored.destroy();
  });

  it("fits the opening controls to the form width inside a split pane", async () => {
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    const form = element.querySelector("table-editor-form");
    const grid = form.querySelector(".table-editor-settings-grid");
    const field = form.querySelector(".table-editor-field:not([hidden])");
    const columns = (node) =>
      getComputedStyle(node).gridTemplateColumns.split(" ").length;
    for (const width of [900, 760, 460, 900]) {
      form.style.width = `${width}px`;
      assert.equal(columns(grid), width <= 760 ? 1 : 2);
      assert.equal(columns(field), width <= 460 ? 1 : 2);
    }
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

    assert.equal(getComputedStyle(form).display, "block");
    assert.equal(getComputedStyle(grid).display, "grid");
    assert.equal(getComputedStyle(preview).position, "static");
    assert.equal(customDelimiter.hidden, true);
    assert.equal(behavior.contains(form.commentField), true);
    assert.equal(syntax.contains(form.commentField), false);
    assert.equal(toggles.children.length, 3);
    assert.equal(getComputedStyle(toggles).display, "flex");
    assert.equal(form.querySelector("select"), null);
    assert.equal(
      form.querySelectorAll(".select-box[role='combobox']").length,
      5,
    );
    assert.equal(
      form.delimiterSelect.element.getAttribute("aria-label"),
      "Field Delimiter",
    );
    assert.ok(
      toggles.compareDocumentPosition(messages) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    );
    assert.ok(
      messages.compareDocumentPosition(warning) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    );
    assert.ok(
      warning.compareDocumentPosition(preview) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    );

    await form.delimiterSelect.open();
    const customOption = Array.from(
      form.delimiterSelect.popup.element.querySelectorAll(".select-box-option"),
    ).find((option) => option.textContent === "Custom");
    customOption.click();
    assert.equal(form.delimiterSelect.value, "custom");
    assert.equal(form.delimiterSelect.popup, null);
    assert.equal(customDelimiter.hidden, false);
    assert.equal(form.openTableEditorButton.disabled, true);

    form.delimiterCustomInput.value = ":";
    form.delimiterCustomInput.dispatchEvent(
      new Event("input", { bubbles: true }),
    );
    await pollUntil(() => !form.openTableEditorButton.disabled);
  });

  it("keeps a removed progress view's frame from painting its replacement", async (t) => {
    const item = await openTable();
    const element = lumine.views.getView(item);
    const callbacks = [];
    const frame = t.mock.method(window, "requestAnimationFrame", (callback) => {
      callbacks.push(callback);
      return -callbacks.length;
    });
    element.ensureProgress();
    const input = {
      getProgress: () => ({ total: 100, length: 50, ratio: 0.5 }),
    };
    element.input = input;
    element.lines = 12;
    element.requestProgressUpdate();
    const stale = callbacks.at(-1);
    assert.equal(element.progressFrame.pending, true);
    element.hideProgress();
    assert.equal(element.progress, null);
    assert.equal(element.progressFrame.pending, false);

    element.ensureProgress();
    const paint = t.mock.method(element.progress, "updateReadData", () => {});
    element.input = input;
    element.lines = 26;
    const before = callbacks.length;
    element.requestProgressUpdate();
    element.requestProgressUpdate();
    frame.mock.restore();
    assert.equal(callbacks.length, before + 1);
    stale(0);
    assert.equal(paint.mock.callCount(), 0);
    assert.equal(element.progressFrame.pending, true);
    callbacks.at(-1)(1);
    assert.deepEqual(globalThis.callArgs(paint), [[input, 26]]);
    assert.equal(element.progressFrame.pending, false);
  });

  it("reschedules the initial open and the progress paint independently after adoption", (t) => {
    const DelimitedTextEditorElement = require("../../lib/csv/csv-editor-element");
    const element = new DelimitedTextEditorElement();
    const item = new DelimitedTextEditor({ filePath });
    const open = t.mock.method(item, "openIfReady", () => {});
    const iframe = document.createElement("iframe");
    workspaceElement.appendChild(iframe);
    workspaceElement.appendChild(element);
    try {
      const oldFrames = [];
      const oldFrame = t.mock.method(
        window,
        "requestAnimationFrame",
        (callback) => {
          oldFrames.push(callback);
          return -oldFrames.length;
        },
      );
      const newFrames = [];
      const newFrame = t.mock.method(
        iframe.contentWindow,
        "requestAnimationFrame",
        (callback) => {
          newFrames.push(callback);
          return -newFrames.length;
        },
      );
      element.setModel(item);
      const staleInitial = oldFrames.at(-1);
      element.ensureProgress();
      const paint = t.mock.method(element.progress, "updateReadData", () => {});
      const input = {
        getProgress: () => ({ total: 100, length: 50, ratio: 0.5 }),
      };
      element.input = input;
      element.lines = 12;
      element.requestProgressUpdate();
      const staleProgress = oldFrames.at(-1);
      iframe.contentDocument.body.appendChild(element);
      oldFrame.mock.restore();
      newFrame.mock.restore();

      assert.equal(element.ownerDocument, iframe.contentDocument);
      assert.notEqual(staleInitial, staleProgress);
      assert.equal(element.initialFrame.pending, true);
      assert.equal(element.progressFrame.pending, true);
      assert.ok(newFrames.length >= 2);
      staleInitial(0);
      staleProgress(0);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(paint.mock.callCount(), 0);
      newFrames[0](1);
      assert.equal(open.mock.callCount(), 1);
      assert.equal(paint.mock.callCount(), 0);
      newFrames[1](1);
      assert.deepEqual(globalThis.callArgs(paint), [[input, 12]]);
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
    assert.equal(item.getFileState(), "modified");

    fs.writeFileSync(filePath, "name;value\r\nexternal;9");
    await item.document.handleDiskChange();
    assert.equal(item.getFileState(), "conflicted");

    await item.save();
    assert.equal(item.getFileState(), "unmodified");
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      "name;value\r\nalpha;changed\r\nbeta;2",
    );
    assert.deepEqual(states, ["modified", "conflicted", "unmodified"]);
  });

  it("keeps local edits made before a debounced disk reload starts", async (t) => {
    const item = await openTable();
    const document = item.document;
    await document.watcher.ready;
    const load = t.mock.method(document, "load");
    await document.handleDiskChange(true);
    item.editor.setValueAtPosition([0, 1], "draft");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(load.mock.callCount(), 0);
    assert.equal(item.getFileState(), "conflicted");
    assert.equal(item.editor.getRows()[0][1], "draft");
  });

  it("restores unsaved edits made while a shared table was reloading from disk", async (t) => {
    const item = await openTable();
    const document = item.document;
    await document.watcher.ready;
    const copy = await item.copy();
    const pane = lumine.workspace.paneForItem(item);
    const table = document.table;
    const entered = holdNextFileRead();
    const load = t.mock.method(document, "load");
    try {
      await document.handleDiskChange(true);
      const read = await entered;
      try {
        copy.editor.setValueAtPosition([0, 1], "shared draft");
      } finally {
        read.release();
      }
      await load.mock.calls.at(-1).result;
      assert.equal(document.table, table);
      assert.equal(item.editor.getRows()[0][1], "shared draft");
      assert.equal(item.getFileState(), "conflicted");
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
      assert.equal(restored.isModified(), true);
      assert.equal(restored.getFileState(), "conflicted");
      assert.equal(restored.document.table.getRows()[0][1], "shared draft");
      assert.ok(fs.readFileSync(filePath, "utf8").includes("alpha;1"));
    } finally {
      restored.destroy();
    }
  });

  it("shares file data but not display state between copied pane items", async () => {
    const first = await openTable();
    const second = first.copy();
    assert.equal(second.document, first.document);
    assert.equal(second.editor.table, first.editor.table);
    assert.notEqual(second.editor.displayTable, first.editor.displayTable);
    second.editor.setScreenColumnWidthAt(0, 260);
    assert.notEqual(first.editor.getScreenColumnWidthAt(0), 260);
    second.destroy();
  });

  it("copies a loading item without cancelling the accepted source load", async (t) => {
    const original = new DelimitedTextEditor({ filePath });
    let releaseLoad;
    const held = new Promise((resolve) => {
      releaseLoad = resolve;
    });
    const load = original.document.load.bind(original.document);
    t.mock.method(original.document, "load", async (...args) => {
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
      await assert.rejects(cancelled);
      releaseLoad();
      await opening;
      copy = await copying;
      assert.equal(copy.document, original.document);
      assert.equal(copy.editor.table, original.editor.table);
      assert.equal(original.document.load.mock.callCount(), 1);
      original.destroy();
      assert.deepEqual(copy.editor.getRows(), [
        ["alpha", "1"],
        ["beta", "2"],
      ]);
    } finally {
      releaseLoad();
      copy?.destroy();
      original.destroy();
    }
  });

  it("keeps a split's queued save on the new URI after Save As", async (t) => {
    const item = await openTable();
    const copy = await item.copy();
    lumine.workspace.paneForItem(item).splitRight({ items: [copy] });
    const original = fs.readFileSync(filePath, "utf8");
    const target = path.join(directory, "renamed.csv");
    const changed = t.mock.fn();
    item.onDidChangePath(changed);
    const publication = [];
    item.onDidChangePath(() => {
      publication.push(
        copy.getURI(),
        ...lumine.workspace.getPaneItemsForURI(target),
      );
    });
    const movePreferences = t.mock.method(mainModule.filePreferences, "move");
    const reset = t.mock.method(item.document, "resetWatcher");
    item.editor.setValueAtPosition([0, 1], "first");
    const saving = item.saveAs(target);
    copy.editor.setValueAtPosition([0, 1], "second");
    await Promise.all([saving, copy.save()]);

    assert.equal(fs.readFileSync(filePath, "utf8"), original);
    assert.ok(fs.readFileSync(target, "utf8").includes("alpha;second"));
    assert.equal(item.getURI(), target);
    assert.equal(copy.getPath(), target);
    assert.deepEqual(globalThis.callArgs(changed), [[target]]);
    assert.deepEqual(publication, [target, item, copy]);
    assert.deepEqual(globalThis.callArgs(movePreferences), [
      [filePath, target],
    ]);
    assert.equal(reset.mock.callCount(), 2);
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(target), [item, copy]);
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(filePath), []);
    copy.destroy();
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(target), [item]);
  });

  it("keeps the original destination after a failed Save As", async () => {
    const item = await openTable();
    const saving = item.saveAs(path.join(directory, "missing", "new.csv"));
    item.editor.setValueAtPosition([0, 1], "second");
    await Promise.all([assert.rejects(saving), item.save()]);
    assert.equal(item.getPath(), filePath);
    assert.ok(fs.readFileSync(filePath, "utf8").includes("alpha;second"));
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
    assert.equal(fs.readFileSync(filePath, "utf8"), original);
    assert.ok(fs.readFileSync(target, "utf8").includes("alpha;second"));
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(target), []);
  });

  it("reopens a physically moved table with its unsaved edits and undo history", async (t) => {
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

      const openCompleted = t.mock.fn();
      opening = workspace.open(target, {
        pane: ownerPane,
        searchAllPanes: true,
      });
      void opening.then(openCompleted, openCompleted);
      const unrelated = await workspace.open(independent, {
        pane: independentPane,
        activatePane: false,
      });
      assert.equal(unrelated.getText(), "independent text");
      assert.equal(openCompleted.mock.callCount(), 0);
    } finally {
      await move.complete(confirmed);
    }

    assert.equal(await opening, item);
    assert.equal(item.getPath(), target);
    assert.equal(item.getURI(), target);
    assert.equal(item.document, document);
    assert.equal(document.table, table);
    assert.equal(item.editor.getRows()[0][1], "unsaved");
    assert.equal(item.getFileState(), "modified");
    item.editor.undo();
    assert.equal(item.editor.getRows()[0][1], "1");
    item.editor.redo();
    assert.equal(item.editor.getRows()[0][1], "unsaved");
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.readFileSync(target, "utf8"), originalContents);
  });

  it("reconciles an external edit arriving just after its own save", async () => {
    const item = await openTable();
    await item.save();
    fs.writeFileSync(filePath, "name;value\r\noutside;7");
    await pollUntil(() => item.editor.getRows()[0][0] === "outside");
    assert.equal(item.getFileState(), "unmodified");
  });

  it("protects an undecodable source while saving the validated table to a new path", async (t) => {
    const item = await openTable();
    const table = item.document.table;
    await item.document.watcher.ready;
    const element = lumine.views.getView(item);
    const alertSelector = "table-editor-form .alert-danger";

    fs.writeFileSync(filePath, windows1252File);
    await pollUntil(() => element.querySelector(alertSelector) != null);
    const form = element.querySelector("table-editor-form");
    assert.match(form.messagesContainer.textContent, /UTF-8/i);
    assert.equal(item.document.table, table);
    assert.deepEqual(table.getRows(), [
      ["alpha", "1"],
      ["beta", "2"],
    ]);
    assert.match(item.serialize().encodingReadError, /UTF-8/i);

    item.editor.setValueAtPosition([0, 1], "edited ✓");
    assert.equal(item.isModified(), true);
    await assert.rejects(item.save(), invalidEncoding);
    const sourceAlias = `${directory}${path.sep}.${path.sep}sample.csv`;
    await assert.rejects(item.saveAs(sourceAlias), invalidEncoding);
    const sourceHardLink = path.join(directory, "source-alias.csv");
    fs.linkSync(filePath, sourceHardLink);
    try {
      await assert.rejects(item.saveAs(sourceHardLink), invalidEncoding);
      assert.deepEqual(fs.readFileSync(sourceHardLink), windows1252File);
    } finally {
      fs.unlinkSync(sourceHardLink);
    }
    assert.equal(item.getPath(), filePath);
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);

    const copyPath = path.join(directory, "copy.csv");
    const copyText = "name;value\r\nalpha;edited ✓\r\nbeta;2";
    fs.writeFileSync(copyPath, "existing distinct destination\n");
    const pane = lumine.workspace.paneForItem(item);
    t.mock.method(
      pane.getContainer().getWindow(),
      "showSaveDialog",
      async () => ({
        filePath: copyPath,
      }),
    );
    await lumine.commands.dispatch(form, "core:save-as");
    assert.equal(item.getPath(), copyPath);
    assert.notEqual(element.querySelector("table-editor"), null);
    assert.equal(element.querySelector("table-editor-form"), null);
    assert.equal(item.document.table, table);
    assert.equal(item.isModified(), false);
    assert.equal(item.serialize().encodingReadError, undefined);
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);
    assert.equal(fs.readFileSync(copyPath, "utf8"), copyText);
    assert.deepEqual(fs.readdirSync(directory).sort(), [
      "copy.csv",
      "sample.csv",
    ]);

    const source = await lumine.workspace.open(filePath);
    assert.notEqual(source, item);
    const sourceElement = lumine.views.getView(source);
    await pollUntil(() => sourceElement.querySelector(alertSelector) != null);
    const sourceForm = sourceElement.querySelector("table-editor-form");
    await selectWindows1252(sourceForm);
    await pollUntil(() => !sourceForm.openTableEditorButton.disabled);
    sourceForm.openTableEditorButton.click();
    await pollUntil(() => source.editor != null);
    assert.deepEqual(source.editor.getRows(), [["coffee", "€"]]);
    await source.save();
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);
    assert.equal(fs.readFileSync(copyPath, "utf8"), copyText);
  });

  it("preserves pending edits across a failed encoding check and session restore", async () => {
    const item = await openTable();
    await item.document.watcher.ready;
    item.editor.setValueAtPosition([1, 1], "edited before the disk change");

    fs.writeFileSync(filePath, windows1252File);
    await pollUntil(() => item.getFileState() === "conflicted");
    await assert.rejects(item.save(), invalidEncoding);
    assert.equal(item.isModified(), true);
    assert.deepEqual(fs.readFileSync(filePath), windows1252File);

    const state = item.serialize();
    assert.equal(state.metadata.encodingValidated, true);
    assert.match(state.encodingReadError, /UTF-8/i);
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
      assert.ok(!restored.openingPromise);
      assert.equal(restored.isModified(), true);
      assert.deepEqual(restored.document.table.getRows(), [
        ["alpha", "1"],
        ["beta", "edited before the disk change"],
      ]);
      assert.partialDeepStrictEqual(restored.serialize(), {
        tableId: state.tableId,
        opened: true,
        encodingReadError: state.encodingReadError,
        metadata: state.metadata,
      });
      await assert.rejects(restored.save(), invalidEncoding);
      await restored.saveAs(copyPath);
      assert.notEqual(restored.editor, undefined);
      assert.equal(
        fs.readFileSync(copyPath, "utf8"),
        "name;value\r\nalpha;1\r\nbeta;edited before the disk change",
      );
      assert.equal(fs.readFileSync(filePath, "utf8"), newSource);
    } finally {
      restored.destroy();
    }
  });

  it("serializes dirty data with namespaced versioned state", async () => {
    const item = await openTable();
    item.editor.setValueAtPosition([1, 0], "dirty");
    const state = item.serialize();
    assert.equal(state.deserializer, "table-editor/DelimitedTextEditor");
    assert.equal(state.version, 2);
    assert.equal(state.editor.deserializer, "table-editor/TableEditor");
    assert.equal(state.editor.displayTable.tableId, item.editor.table.id);
    const documents = mainModule.serializeSessionState();
    assert.equal(documents.tables[state.tableId].modified, true);
    assert.equal(state.metadata.stats, undefined);
    assert.equal(Array.isArray(state.metadata.bom), true);

    const pane = lumine.workspace.paneForItem(item);
    pane.removeItem(item, false);
    item.destroy();
    mainModule.restoreSessionState(documents);
    const restored = mainModule.deserializeDelimitedTextEditor(state);
    await pollUntil(() => restored.editor != null);
    assert.equal(restored.getFileState(), "modified");
    restored.destroy();
  });

  it("refuses to write a restored table whose cached encoding was never validated", async () => {
    fs.writeFileSync(filePath, "name;value\r\ncoffee;\uFFFD");
    const item = await openTable();
    const state = item.serialize();
    assert.equal(state.metadata.encodingValidated, true);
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
      assert.deepEqual(restored.editor.getRows(), [["coffee", "\uFFFD"]]);
      await assert.rejects(restored.save(), invalidEncoding);
      await assert.rejects(restored.saveAs(copyPath), invalidEncoding);
      assert.equal(restored.getPath(), filePath);
      assert.deepEqual(fs.readFileSync(filePath), windows1252File);
      assert.deepEqual(fs.readFileSync(copyPath), copyBytes);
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
    assert.equal(tableElement.querySelectorAll("table-editor-cell").length, 0);
    assert.notEqual(tableElement.querySelector(".canvas-grid-canvas"), null);
    assert.notEqual(tableElement.querySelector(".canvas-grid-overlay"), null);
    assert.equal(item.editor.getRowCount(), 500);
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

    assert.equal(adapter.destroyed, true);
    assert.equal(grid.destroyed, true);
    assert.equal(tableElement.isDestroyed(), true);
    assert.equal(tableElement.isConnected, false);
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

    assert.equal(grid.dragging, false);
    assert.equal(tableElement.isEditing(), true);
    assert.equal(
      tableElement.editorElement.matches("lumine-text-editor[mini]"),
      true,
    );
    assert.equal(tableElement.editor.getGrammar().scopeName, "text.plain");
  });

  it("falls back to Plain Text until a column grammar becomes available", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    await pollUntil(() => tableElement.grid != null);
    item.editor.getScreenColumn(0).grammarScope = "source.json";

    tableElement.startCellEdit();
    assert.equal(tableElement.editor.getGrammar().scopeName, "text.plain");

    await lumine.packages.activatePackage("language-json");
    await pollUntil(
      () => tableElement.editor.getGrammar().scopeName === "source.json",
    );
    assert.equal(tableElement.editor.getGrammar().scopeName, "source.json");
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

    assert.deepEqual(grid.normalizedSelections(), [
      { r0: 1, c0: 1, r1: 3, c1: 3 },
    ]);
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [1, 1],
      [4, 4],
    ]);
    assert.deepEqual(item.editor.getCursorScreenPosition().serialize(), [1, 1]);
  });

  it("replaces every previous model selection when a new gesture starts", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const grid = tableElement.grid;

    grid.startSelection({ zone: "body", row: 0, column: 0 });
    grid.startSelection({ zone: "body", row: 1, column: 1 }, true);
    assert.equal(item.editor.getSelections().length, 2);

    grid.startSelection({ zone: "body", row: 0, column: 1 });
    assert.equal(item.editor.getSelections().length, 1);
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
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
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [0, 1],
      [2, 2],
    ]);
    assert.deepEqual(item.editor.getCursorScreenPosition().serialize(), [0, 1]);

    lumine.commands.dispatch(grid.element, "core:select-left");
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [0, 0],
      [2, 2],
    ]);
    assert.deepEqual(item.editor.getCursorScreenPosition().serialize(), [0, 0]);

    lumine.commands.dispatch(grid.element, "core:select-right");
    lumine.commands.dispatch(grid.element, "core:select-down");
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [1, 1],
      [2, 2],
    ]);
    assert.deepEqual(item.editor.getCursorScreenPosition().serialize(), [1, 1]);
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
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [0, 0],
      [2, 2],
    ]);
    assert.deepEqual(item.editor.getCursorScreenPosition().serialize(), [1, 1]);

    grid.setRowSize(1, 36);
    assert.equal(item.editor.getScreenRowHeightAt(1), 36);

    const row = grid.getRowRect(0);
    grid.element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        clientX: row.left + 4,
        clientY: row.top + 4,
      }),
    );
    assert.equal(tableElement.dataset.contextZone, "row");
    assert.equal(tableElement.contextMenuRow, 0);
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

    assert.ok(item.editor.getScreenColumnWidthAt(0) > initialWidth);
    assert.ok(item.editor.getScreenRowHeightAt(0) > initialHeight);
  });

  it("updates both resize axes when read-only changes", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");

    tableElement.setAttribute("read-only", "");
    assert.deepEqual(tableElement.grid.setResizable(), {
      columns: false,
      rows: false,
    });
    tableElement.removeAttribute("read-only");
    assert.deepEqual(tableElement.grid.setResizable(), {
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
    assert.deepEqual(item.editor.getSelectedRange().serialize(), [
      [0, 1],
      [2, 2],
    ]);
    assert.equal(item.editor.order, undefined);

    assert.equal(grid.requestSort(0, "cycle", "alt-click"), true);
    assert.equal(item.editor.order, 0);
    assert.equal(item.editor.direction, 1);

    tableElement.setContextMenuTarget({ zone: "column", row: 0, column: 1 });
    lumine.commands.dispatch(tableElement, "table-editor:sort-descending");
    assert.equal(item.editor.order, 1);
    assert.equal(item.editor.direction, -1);
    lumine.commands.dispatch(tableElement, "table-editor:clear-sort");
    assert.equal(item.editor.order, null);
  });

  it("keeps gutter numbers attached to model rows while sorting", async () => {
    const item = await openTable();
    const tableElement = lumine.views
      .getView(item)
      .querySelector("table-editor");
    const rowLabel = (screenRow) =>
      tableElement.gridAdapter.rowLabel(screenRow);

    assert.deepEqual([rowLabel(0), rowLabel(1)], [1, 2]);
    item.editor.sortBy(0, -1);
    assert.deepEqual(
      item.editor.getScreenRows().map((row) => row[0]),
      ["beta", "alpha"],
    );
    assert.deepEqual([rowLabel(0), rowLabel(1)], [2, 1]);

    item.editor.applySort();
    assert.deepEqual([rowLabel(0), rowLabel(1)], [1, 2]);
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
    assert.equal(
      lumine.clipboard.read().replace(/\r\n/g, "\n"),
      "alpha\t1\nbeta\t2",
    );
    lumine.clipboard.write("changed");
    lumine.commands.dispatch(grid.element, "core:paste");
    assert.deepEqual(item.editor.getRows(), [
      ["changed", "changed"],
      ["changed", "changed"],
    ]);
    lumine.commands.dispatch(grid.element, "core:undo");
    assert.deepEqual(item.editor.getRows(), [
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

    assert.equal(tableElement.isEditing(), true);
    assert.equal(tableElement.editingKind, "column");
    assert.equal(tableElement.editor.getGrammar().scopeName, "text.plain");
    tableElement.editor.setText("renamed");
    lumine.commands.dispatch(tableElement.editorElement, "core:confirm");
    assert.equal(item.editor.getScreenColumn(0).name, "renamed");
  });

  it("does not expose a partial table when parsing fails", async () => {
    fs.writeFileSync(filePath, "a,b\n1,2,3\n", "utf8");
    const item = await lumine.workspace.open(filePath);
    const element = lumine.views.getView(item);
    await pollUntil(() => element.querySelector(".alert-danger") != null);
    assert.equal(item.editor, undefined);
    assert.equal(item.document.table, undefined);
  });
});
