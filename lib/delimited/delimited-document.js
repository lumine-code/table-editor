"use strict";

const fs = require("fs");
const path = require("path");
const { CompositeDisposable, Emitter, watchFile } = require("lumine");
const Table = require("../model/table");
const {
  INVALID_ENCODING,
  assertFileEncoding,
  readDelimitedFile,
  writeDelimitedFileAtomically,
} = require("./delimited-io");
const columnName = require("../model/column-name");

const documents = new Map();
const keyFor = (filePath) =>
  process.platform === "win32"
    ? path.resolve(filePath).toLowerCase()
    : path.resolve(filePath);

async function fileIdentity(filePath) {
  try {
    return await fs.promises.stat(filePath, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function sameFile(source, destination) {
  if (keyFor(source) === keyFor(destination)) return true;
  // stat follows symlinks and junctions. Device and inode also identify hard links.
  const target = await fileIdentity(destination);
  const original = target && (await fileIdentity(source));
  return original && original.dev === target.dev && original.ino === target.ino;
}

class DelimitedDocument {
  static acquire(filePath, options = {}, state = {}) {
    const key = keyFor(filePath);
    const table = state.tableId != null ? Table.restore(state.tableId) : null;
    let document = documents.get(key);
    if (document?.destroyed || (table && document?.table !== table))
      document = null;
    if (!document) {
      document = new DelimitedDocument(path.resolve(filePath), options, state);
      documents.set(key, document);
    }
    document.references++;
    return document;
  }

  static get(filePath) {
    return documents.get(keyFor(filePath));
  }

  constructor(filePath, options, state) {
    this.filePath = filePath;
    this.options = { ...options };
    this.metadata = state.metadata || null;
    this.encodingReadError = state.encodingReadError
      ? Object.assign(new Error(state.encodingReadError), {
          code: INVALID_ENCODING,
          hasBom: state.encodingReadErrorHasBom,
        })
      : null;
    this.references = 0;
    this.fileState =
      state.fileState ?? (state.table?.modified ? "modified" : "unmodified");
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.loadController = null;
    this.reloadTimer = null;
    this.reconcileTimer = null;
    this.ignoreChangesUntil = 0;
    this.observedDiskFingerprint = this.diskFingerprint();
    this.acceptedDiskFingerprint =
      state.acceptedDiskFingerprint ??
      state.diskFingerprint ??
      this.observedDiskFingerprint;
    this.fileOperationDepth = 0;
    this.documentRegistration = lumine.workspace.registerFileDocument({
      owner: this,
      getPath: () => this.filePath,
      setPath: (nextPath) => {
        if (!this.destroyed) this.setPath(nextPath);
      },
      beginFileOperation: () => {
        this.fileOperationDepth++;
        clearTimeout(this.reconcileTimer);
        this.cancelLoad();
        // All saves admitted before this move own their captured destinations
        // until their atomic replacements and document updates have finished.
        return this.savePromise;
      },
      endFileOperation: () => {
        this.fileOperationDepth--;
        return this.handleDiskChange();
      },
    });
    if (state.tableId != null) {
      const table = Table.restore(state.tableId);
      if (!table) throw new Error("The saved table document is unavailable.");
      this.replaceTable(table);
      // A watch event can advance diskFingerprint while a debounced or
      // in-flight reload still displays rows from the last accepted version.
      if (
        (state.diskFingerprint !== undefined &&
          state.diskFingerprint !== this.observedDiskFingerprint) ||
        (state.acceptedDiskFingerprint !== undefined &&
          state.acceptedDiskFingerprint !== this.observedDiskFingerprint)
      )
        this.setFileState(
          this.observedDiskFingerprint === null ? "removed" : "conflicted",
        );
    } else if (state.table) this.replaceTable(Table.deserialize(state.table));
    this.installWatcher();
  }

  installWatcher() {
    const watcher = watchFile(this.filePath);
    this.watcher = watcher;
    const reconcile = (force = false) => {
      if (this.watcher === watcher) return this.handleDiskChange(force);
    };
    this.subscriptions.add(
      watcher,
      watcher.onDidChange(() => reconcile(true)),
      watcher.onDidInvalidate(() => reconcile()),
      watcher.onDidError((error) =>
        console.error("Unable to watch table", error),
      ),
    );
    watcher.ready.then(
      () => reconcile(),
      () => {},
    );
  }

  setPath(nextPath) {
    nextPath = path.resolve(nextPath);
    if (nextPath === this.filePath) return;
    if (documents.get(keyFor(this.filePath)) === this)
      documents.delete(keyFor(this.filePath));
    this.filePath = nextPath;
    documents.set(keyFor(nextPath), this);
    this.resetWatcher();
    this.emitter.emit("did-change-path", nextPath);
  }

  resetWatcher() {
    this.subscriptions.dispose();
    this.subscriptions = new CompositeDisposable();
    this.installWatcher();
  }

  diskFingerprint() {
    try {
      const stat = fs.statSync(this.filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  cancelLoad() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.loadController?.abort();
    this.loadController = null;
  }

  async handleDiskChange(force = false) {
    if (this.destroyed || this.fileOperationDepth) return;
    clearTimeout(this.reconcileTimer);
    if (Date.now() < this.ignoreChangesUntil) {
      this.reconcileTimer = setTimeout(
        () => {
          this.reconcileTimer = null;
          void this.handleDiskChange();
        },
        this.ignoreChangesUntil - Date.now() + 1,
      );
      return;
    }
    const fingerprint = this.diskFingerprint();
    if (!force && fingerprint === this.observedDiskFingerprint) return;
    this.observedDiskFingerprint = fingerprint;
    if (this.table || fingerprint === null) this.cancelLoad();
    if (fingerprint === null) {
      this.setFileState("removed");
      return;
    }
    if (this.isModified()) {
      this.setFileState("conflicted");
      return;
    }
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.load(this.options).catch((error) => {
        this.setFileState("conflicted");
        this.emitter.emit("did-fail-load", error);
      });
    }, 150);
  }

  async load(options = this.options, controls = {}) {
    this.cancelLoad();
    const controller = new AbortController();
    this.loadController = controller;
    const nextOptions = { ...options };
    let result;
    try {
      result = await readDelimitedFile(this.filePath, nextOptions, {
        ...controls,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) return null;
      if (error.code === INVALID_ENCODING) this.encodingReadError = error;
      throw error;
    } finally {
      if (this.loadController === controller) this.loadController = null;
    }
    if (!result || controller.signal.aborted) return null;
    this.options = nextOptions;
    this.encodingReadError = null;
    this.metadata = { ...result.metadata, encodingValidated: true };
    this.observedDiskFingerprint = `${result.metadata.stats.mtimeMs}:${result.metadata.stats.size}`;
    this.acceptedDiskFingerprint = this.observedDiskFingerprint;
    const rows = result.rows;
    const width = rows.reduce(
      (maximum, row) => Math.max(maximum, row.length),
      0,
    );
    let columns;
    if (this.options.header && rows.length) columns = rows.shift();
    else
      columns = Array.from({ length: width }, (_, index) => columnName(index));
    while (columns.length < width) columns.push(columnName(columns.length));
    for (const row of rows) while (row.length < columns.length) row.push("");
    const table = new Table({ columns, rows });
    table.initializeAfterSetup();
    this.replaceTable(table);
    this.setFileState("unmodified");
    this.emitter.emit("did-reload", { table, metadata: this.metadata });
    return table;
  }

  replaceTable(table) {
    if (this.table === table) return;
    this.tableSubscription?.dispose();
    if (this.table) this.table.release();
    this.table = table;
    this.table.retain();
    this.table.setSaveHandler(() => this.save());
    this.tableSubscription = new CompositeDisposable(
      this.table.onDidAddRow(() => this.emitter.emit("did-change-metadata")),
      this.table.onDidRemoveRow(() => this.emitter.emit("did-change-metadata")),
      this.table.onDidAddColumn(() => this.emitter.emit("did-change-metadata")),
      this.table.onDidRemoveColumn(() =>
        this.emitter.emit("did-change-metadata"),
      ),
      this.table.onDidChangeModified((modified) => {
        // A watch event can arrive while clean, then race the first local
        // edit during either the debounce or the asynchronous file read.
        if (modified && (this.reloadTimer || this.loadController)) {
          this.cancelLoad();
          this.setFileState("conflicted");
        } else if (
          this.fileState !== "conflicted" &&
          this.fileState !== "removed"
        ) {
          this.setFileState(modified ? "modified" : "unmodified");
        }
        this.emitter.emit("did-change-modified", modified);
      }),
    );
    this.emitter.emit("did-change-metadata");
    if (this.fileState !== "conflicted" && this.fileState !== "removed") {
      this.setFileState(table.isModified() ? "modified" : "unmodified");
    }
  }

  async save(filePath) {
    let saving;
    try {
      if (this.fileOperationDepth > 0) {
        throw new Error(
          "Wait for the file move to finish before saving the table.",
        );
      }
      if (filePath !== undefined) filePath = path.resolve(filePath);
      const backing = { path: this.filePath, error: this.encodingReadError };
      if (
        backing.error &&
        (filePath === undefined || keyFor(filePath) === keyFor(backing.path))
      )
        throw backing.error;
      if (!this.table || !this.metadata)
        throw (
          backing.error || new Error("The delimited document is not loaded")
        );
      if (this.metadata.encodingValidated !== true)
        throw Object.assign(
          new Error(
            "Reopen the source in its correct encoding before saving this restored table.",
          ),
          { code: INVALID_ENCODING },
        );
      const table = this.table;
      const revision = table.currentRevision;
      const options = { ...this.options };
      const metadata = { ...this.metadata };
      const rows = (
        options.header
          ? [table.getColumns(), ...table.getRows()]
          : table.getRows()
      ).map((row) => row.slice());
      saving = this.saveSnapshot(
        filePath,
        rows,
        options,
        metadata,
        table,
        revision,
        this.savePromise,
        backing,
      );
      this.savePromise = saving;
      await saving;
    } catch (error) {
      if (error.code === INVALID_ENCODING)
        lumine.notifications.addWarning("Unable to save table", {
          detail: error.message,
          persistent: true,
        });
      throw error;
    } finally {
      if (saving && this.savePromise === saving) {
        this.savePromise = null;
        this.queuedSavePath = null;
      }
    }
  }

  async saveSnapshot(
    filePath,
    rows,
    options,
    metadata,
    table,
    revision,
    previousSave,
    backing,
  ) {
    await previousSave?.catch(() => {});
    // A regular save follows the last successful Save As in this queue.
    // Accepted writes can outlive the last view and its path notifications.
    if (filePath === undefined) {
      filePath = this.queuedSavePath ?? backing.path;
      if (filePath !== backing.path)
        backing = { path: filePath, error: this.encodingReadError };
    }
    const previousIgnoreChangesUntil = this.ignoreChangesUntil;
    this.ignoreChangesUntil = Date.now() + 1500;
    try {
      await writeDelimitedFileAtomically(filePath, rows, options, metadata, {
        beforeReplace: () =>
          this.checkSaveDestination(filePath, backing, metadata.encoding),
      });
    } catch (error) {
      this.ignoreChangesUntil = previousIgnoreChangesUntil;
      throw error;
    }
    this.queuedSavePath = filePath;
    if (this.destroyed || this.table !== table) return;
    this.cancelLoad();
    const recoveredEncoding =
      filePath !== this.filePath &&
      Boolean(this.encodingReadError || backing.error);
    if (filePath !== this.filePath) {
      this.encodingReadError = null;
      this.setPath(filePath);
      if (this.destroyed || this.table !== table) return;
    } else this.resetWatcher();
    this.observedDiskFingerprint = this.diskFingerprint();
    this.acceptedDiskFingerprint = this.observedDiskFingerprint;
    const policy = options.endOfFileNewline || "preserve";
    if (policy !== "preserve")
      this.metadata.hadFinalNewline = policy === "always";
    table.markSavedRevision(revision);
    this.setFileState(table.isModified() ? "modified" : "unmodified");
    this.emitter.emit("did-save", { recoveredEncoding });
  }

  async checkSaveDestination(filePath, backing, encoding) {
    const sameBacking = backing.path === this.filePath;
    // A watcher keeps dirty rows in place and may leave the changed bytes unread.
    const needsCheck =
      !sameBacking ||
      this.fileState === "conflicted" ||
      this.loadController !== null ||
      this.diskFingerprint() !== this.acceptedDiskFingerprint;
    if (
      (!backing.error && !this.encodingReadError && !needsCheck) ||
      !(await sameFile(backing.path, filePath))
    )
      return;
    if (backing.error) throw backing.error;
    if (backing.path === this.filePath && this.encodingReadError)
      throw this.encodingReadError;
    try {
      await assertFileEncoding(backing.path, encoding);
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (error.code === INVALID_ENCODING && backing.path === this.filePath) {
        this.encodingReadError = error;
        this.setFileState("conflicted");
      }
      throw error;
    }
    if (backing.path === this.filePath && this.encodingReadError)
      throw this.encodingReadError;
  }

  isModified() {
    return Boolean(this.table?.isModified());
  }

  getFileState() {
    return this.fileState;
  }

  setFileState(fileState) {
    if (fileState === this.fileState) return;
    this.fileState = fileState;
    this.emitter.emit("did-change-file-state", fileState);
  }

  onDidReload(callback) {
    return this.emitter.on("did-reload", callback);
  }

  onDidFailLoad(callback) {
    return this.emitter.on("did-fail-load", callback);
  }

  onDidSave(callback) {
    return this.emitter.on("did-save", callback);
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

  release() {
    this.references--;
    if (this.references <= 0) this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    // Closing the last view retires the table but its accepted writes still
    // need the file-move guard until their filesystem work finishes.
    const unregister = () => this.documentRegistration.dispose();
    if (this.savePromise) void this.savePromise.then(unregister, unregister);
    else unregister();
    this.cancelLoad();
    clearTimeout(this.reconcileTimer);
    if (documents.get(keyFor(this.filePath)) === this)
      documents.delete(keyFor(this.filePath));
    this.tableSubscription?.dispose();
    this.subscriptions.dispose();
    this.table?.release();
    this.table = null;
    this.emitter.dispose();
  }
}

module.exports = DelimitedDocument;
