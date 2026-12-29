"use strict";

const fs = require("fs");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");
const DelimitedDocument = require("../delimited/delimited-document");
const FilePreferences = require("./csv-config");
const TableEditor = require("../model/table-editor");
const { readDelimitedFile } = require("../delimited/delimited-io");
const { compactLayout, expandRowHeights } = require("./csv-layout");
const MODEL_KIND = Symbol.for("lumine.table-editor.model-kind");

let preferences = new FilePreferences();

// One preference move per shared document. The document's emitter owns this
// listener until the last split closes, even if its first view is gone.
function trackDocumentPreferences(document) {
  let previousPath = document.filePath;
  document.onDidChangePath((nextPath) => {
    const source = previousPath;
    previousPath = nextPath;
    preferences.move(source, nextPath);
  });
}

function defaults() {
  const read = (name) =>
    lumine.config.get(`table-editor.delimitedText.${name}`);
  return {
    delimiter: read("delimiter"),
    recordDelimiter: read("recordDelimiter"),
    quote: read("quote"),
    escape: read("escape"),
    commentPrefix: read("commentPrefix"),
    quoteAll: read("quoteAll"),
    header: read("header"),
    endOfFileNewline: read("endOfFileNewline"),
    skipEmptyLines: read("skipEmptyLines"),
    trim: read("trim"),
    encoding: read("encoding"),
  };
}

class DelimitedTextEditor {
  get [MODEL_KIND]() {
    return "delimited-text";
  }

  static configure({ filePreferences }) {
    preferences = filePreferences;
  }

  static deserialize(state) {
    if (
      state?.version !== 2 ||
      !state.filePath ||
      (!fs.existsSync(state.filePath) && state.tableId == null)
    )
      return null;
    const editor = new DelimitedTextEditor(state);
    // An older reader can retain a dirty table while losing its open intent.
    if (editor.document.table?.recoveredRows && editor.document.isModified())
      editor.opened = true;
    editor.openIfReady();
    return editor;
  }

  constructor(state = {}) {
    this.options = { ...defaults(), ...(state.options || {}) };
    this.opened = Boolean(state.opened);
    this.layout = state.layout ? compactLayout(state.layout) : null;
    this.editorState = state.editor || null;
    this.metadataState = state.metadata
      ? {
          ...state.metadata,
          bom: Buffer.from(state.metadata.bom || []),
        }
      : null;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.document = DelimitedDocument.acquire(state.filePath, this.options, {
      metadata: this.metadataState,
      tableId: state.tableId,
      fileState: state.fileState,
      diskFingerprint: state.diskFingerprint,
      acceptedDiskFingerprint: state.acceptedDiskFingerprint,
      encodingReadError: state.encodingReadError,
      encodingReadErrorHasBom: state.encodingReadErrorHasBom,
    });
    if (this.document.references === 1) trackDocumentPreferences(this.document);
    this.subscribeToDocument();
  }

  subscribeToDocument() {
    this.subscriptions.add(
      this.document.onDidReload(({ table }) => {
        this.reloadRequired = false;
        if (!this.editor) return;
        this.replaceEditor(this.createTableEditor(table, this.layout));
        this.emitter.emit("did-change", this);
      }),
      this.document.onDidFailLoad((error) => {
        this.reloadRequired = true;
        this.emitter.emit("did-fail-open", { err: error });
      }),
      this.document.onDidSave(({ recoveredEncoding }) => {
        if (!recoveredEncoding) return;
        this.reloadRequired = false;
        this.options = { ...this.document.options };
        this.saveConfig();
        if (!this.editor)
          this.replaceEditor(
            this.createTableEditor(this.document.table, this.layout),
          );
        this.emitter.emit("did-change", this);
      }),
      this.document.onDidChangeModified((modified) =>
        this.emitter.emit("did-change-modified", modified),
      ),
      this.document.onDidChangeFileState((fileState) =>
        this.emitter.emit("did-change-file-state", fileState),
      ),
      this.document.onDidChangePath((nextPath) => {
        this.emitter.emit("did-change-path", nextPath);
        this.emitter.emit("did-change-title", this.getTitle());
      }),
    );
  }

  get filePath() {
    return this.document.filePath;
  }

  getTitle() {
    return path.basename(this.filePath);
  }

  getLongTitle() {
    const directory = lumine.project.relativize(path.dirname(this.filePath));
    return directory ? `${this.getTitle()} — ${directory}` : this.getTitle();
  }

  getPath() {
    return this.filePath;
  }

  getURI() {
    return this.filePath;
  }

  getDefaultLocation() {
    return "center";
  }

  getAllowedLocations() {
    return ["center"];
  }

  getFileState() {
    return this.document.getFileState();
  }

  isModified() {
    return this.document.isModified();
  }

  isDestroyed() {
    return this.destroyed;
  }

  getPaneItemDocument() {
    return this.document;
  }

  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) return [];
    const metadata = this.document.metadata;
    const rows = [];
    if (metadata) {
      const ending = metadata.recordDelimiter;
      rows.push(
        { id: "encoding", label: "Encoding", value: metadata.encoding },
        {
          id: "delimiter",
          label: "Delimiter",
          value: metadata.delimiter === "\t" ? "Tab" : metadata.delimiter,
        },
        {
          id: "record-delimiter",
          label: "Record delimiter",
          value:
            ending === "\r\n"
              ? "CRLF"
              : ending === "\n"
                ? "LF"
                : ending === "\r"
                  ? "CR"
                  : ending,
        },
        {
          id: "header",
          label: "Header row",
          value: Boolean(this.document.options.header),
        },
        {
          id: "bom",
          label: "Byte order mark",
          value: Boolean(metadata.bom?.length),
        },
      );
    }
    return [
      ...(this.editor?.getMetadata({ signal }) || []),
      ...(rows.length
        ? [{ id: "delimited-text", title: "Delimited text", rows }]
        : []),
    ];
  }

  onDidChangeMetadata(callback) {
    const invalidate = () => callback();
    return new CompositeDisposable(
      this.onDidOpen(invalidate),
      this.document.emitter.on("did-change-metadata", invalidate),
    );
  }

  shouldPromptToSave({ lastView = true } = {}) {
    return (
      lastView &&
      this.getFileState() !== "unmodified" &&
      lumine.config.get("core.promptOnCloseDirtyBuffer")
    );
  }

  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed)
      throw new Error("Cannot copy a destroyed delimited-text editor");
    if (this.openingPromise) {
      return waitForCopy(this.openingPromise, signal).then(() =>
        this.copy({ signal }),
      );
    }
    const copy = new DelimitedTextEditor({
      version: 2,
      filePath: this.filePath,
      tableId: this.document.table?.id,
      fileState: this.document.getFileState(),
      diskFingerprint: this.document.observedDiskFingerprint,
      acceptedDiskFingerprint: this.document.acceptedDiskFingerprint,
      options: this.options,
      opened: Boolean(this.editor || this.opened),
      layout: this.getCurrentLayout(),
    });
    try {
      if (this.editor && !this.document.encodingReadError) {
        copy.replaceEditor(this.editor.copy({ signal }));
      }
      return copy;
    } catch (error) {
      copy.destroy();
      throw error;
    }
  }

  destroy() {
    if (this.destroyed) return;
    if (this.editor) {
      this.saveLayout();
      this.editor.destroy();
      this.editor = null;
    }
    this.subscriptions.dispose();
    this.document.release();
    this.destroyed = true;
    this.emitter.emit("did-destroy", this);
    this.emitter.dispose();
  }

  async save() {
    await this.document.save();
  }

  async saveAs(nextPath) {
    await this.document.save(nextPath);
    if (!this.destroyed) this.saveLayout();
  }

  saveConfig() {
    preferences.set(this.filePath, "options", this.options);
  }

  saveLayout() {
    if (!this.editor) return;
    this.layout = this.getCurrentLayout();
    preferences.set(this.filePath, "layout", this.layout);
  }

  getCurrentLayout() {
    if (!this.editor) return this.layout;
    return compactLayout({
      columns: this.editor.getScreenColumns().map((column) => ({
        ...(column.width !== this.editor.getScreenColumnWidth()
          ? { width: column.width }
          : {}),
        ...(column.align !== "left" ? { align: column.align } : {}),
      })),
      rowHeights: this.editor.displayTable.rowHeights,
    });
  }

  terminatePendingState() {
    if (!this.hasTerminatedPendingState)
      this.emitter.emit("did-terminate-pending-state");
    this.hasTerminatedPendingState = true;
  }

  openIfReady() {
    if (!this.opened || this.editor || this.openingPromise) return;
    if (this.document.encodingReadError && this.document.isModified()) return;
    this.opened = false;
    return this.openTableEditor(this.options);
  }

  openTableEditor(options = {}) {
    if (this.openingPromise) return this.openingPromise;
    const opening = this.loadTableEditor(options);
    const tracked = opening.finally(() => {
      if (this.openingPromise === tracked) this.openingPromise = null;
    });
    this.openingPromise = tracked;
    return tracked;
  }

  async loadTableEditor(options = {}) {
    this.options = { ...this.options, ...options };
    try {
      if (this.document.encodingReadError) this.editorState = null;
      const reusableTable =
        !this.reloadRequired &&
        !this.document.encodingReadError &&
        this.document.table;
      let stats;
      if (!this.editorState && !reusableTable) {
        stats = await fs.promises.stat(this.filePath);
        if (this.destroyed) return null;
        const threshold =
          lumine.config.get("table-editor.delimitedText.largeFileWarningMB") ||
          0;
        if (threshold && stats.size > threshold * 1024 * 1024) {
          const answer = await (
            lumine.workspace.paneForItem(this)?.getContainer().getWindow() ??
            lumine.workspace.getMainWindow()
          ).confirm({
            message: `'${this.getTitle()}' is ${(stats.size / 1024 / 1024).toFixed(1)} MB.`,
            detailedMessage: "The complete parsed table is kept in memory.",
            buttons: ["Load Table", "Cancel"],
          });
          if (answer !== 0) return null;
        }
      }
      if (this.destroyed) return null;
      this.emitter.emit("will-open", { options: { ...this.options } });
      let editor;
      if (this.editorState) {
        editor = lumine.deserializers.deserialize(this.editorState);
        this.editorState = null;
        this.document.metadata ||= this.metadataState;
        this.document.replaceTable(editor.table);
        this.applyLayout(editor, this.layout);
      } else if (reusableTable) {
        editor = this.createTableEditor(reusableTable, this.layout);
      } else {
        let progress = { bytes: 0, total: stats.size, rows: 0 };
        const input = {
          getProgress: () => ({
            length: progress.bytes,
            total: progress.total,
            ratio: progress.total ? progress.bytes / progress.total : 0,
          }),
        };
        const table = await this.document.load(this.options, {
          onProgress: (next) => {
            progress = next;
            this.emitter.emit("did-read-data", { input, lines: next.rows });
          },
        });
        if (!table || this.destroyed) return null;
        this.emitter.emit("will-fill-table", { table });
        editor = this.createTableEditor(table, this.layout);
        this.emitter.emit("fill-table", { table });
        this.emitter.emit("did-fill-table", { table });
      }
      if (this.destroyed) {
        editor?.destroy();
        return null;
      }
      this.replaceEditor(editor);
      this.saveConfig();
      this.emitter.emit("did-open", { editor, options: { ...this.options } });
      this.emitter.emit("did-change-modified", editor.isModified());
      this.terminatePendingState();
      return editor;
    } catch (err) {
      this.emitter.emit("did-fail-open", { err, options: { ...this.options } });
      return null;
    }
  }

  createTableEditor(table, layout) {
    const editor = new TableEditor({ table });
    this.applyLayout(editor, layout);
    return editor;
  }

  applyLayout(editor, layout) {
    if (layout) {
      const compact = compactLayout(layout);
      for (const [index, column] of Object.entries(compact.columns || {})) {
        if (Number(index) < editor.table.getColumnCount())
          editor.setScreenColumnOptions(Number(index), column);
      }
      if (compact.rowHeights) {
        editor.displayTable.setRowHeights(
          expandRowHeights(compact.rowHeights, editor.getRowCount()),
        );
      }
    }
  }

  replaceEditor(editor) {
    if (this.editor === editor) return;
    this.editorSubscriptions?.dispose();
    if (this.editor) this.editor.destroy();
    this.editor = editor;
    this.editorSubscriptions = new CompositeDisposable(
      editor.onDidChangeModified((modified) =>
        this.emitter.emit("did-change-modified", modified),
      ),
    );
    this.subscriptions.add(this.editorSubscriptions);
  }

  async previewCSV(options, { signal } = {}) {
    const limit =
      lumine.config.get("table-editor.delimitedText.previewRows") || 100;
    const result = await readDelimitedFile(
      this.filePath,
      { ...this.options, ...options },
      { limit, signal },
    );
    return result?.rows || [];
  }

  onWillOpen(callback) {
    return this.emitter.on("will-open", callback);
  }
  onDidReadData(callback) {
    return this.emitter.on("did-read-data", callback);
  }
  onDidOpen(callback) {
    return this.emitter.on("did-open", callback);
  }
  onDidFailOpen(callback) {
    return this.emitter.on("did-fail-open", callback);
  }
  onWillFillTable(callback) {
    return this.emitter.on("will-fill-table", callback);
  }
  onFillTable(callback) {
    return this.emitter.on("fill-table", callback);
  }
  onDidFillTable(callback) {
    return this.emitter.on("did-fill-table", callback);
  }
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }
  onDidChangeModified(callback) {
    return this.emitter.on("did-change-modified", callback);
  }
  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }
  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }
  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }
  onDidTerminatePendingState(callback) {
    return this.emitter.on("did-terminate-pending-state", callback);
  }

  serialize() {
    const layout = this.getCurrentLayout();
    const metadata = this.document.metadata
      ? {
          encoding: this.document.metadata.encoding,
          encodingValidated: this.document.metadata.encodingValidated,
          bom: Array.from(this.document.metadata.bom || []),
          delimiter: this.document.metadata.delimiter,
          recordDelimiter: this.document.metadata.recordDelimiter,
          hadFinalNewline: this.document.metadata.hadFinalNewline,
        }
      : null;
    return {
      deserializer: "table-editor/DelimitedTextEditor",
      version: 2,
      filePath: this.filePath,
      tableId: this.document.table?.id,
      fileState: this.document.getFileState(),
      diskFingerprint: this.document.observedDiskFingerprint,
      acceptedDiskFingerprint: this.document.acceptedDiskFingerprint,
      ...(this.document.encodingReadError
        ? {
            encodingReadError: this.document.encodingReadError.message,
            encodingReadErrorHasBom: this.document.encodingReadError.hasBom,
          }
        : {}),
      options: this.document.table ? this.document.options : this.options,
      opened: Boolean(this.editor || this.opened || this.openingPromise),
      metadata,
      // Reload publishes the new table before replacing its view. A
      // metadata observer can capture the session during that handoff.
      ...(this.editor && this.editor.table === this.document.table
        ? { editor: this.editor.serialize() }
        : {}),
      ...(layout && Object.keys(layout).length ? { layout } : {}),
    };
  }
}

function waitForCopy(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", aborted);
      });
  });
}

module.exports = DelimitedTextEditor;
