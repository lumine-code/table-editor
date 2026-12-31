"use strict";

const { AnimationFrame, CompositeDisposable } = require("lumine");
const { setImmediate: nextTurn } = require("node:timers/promises");
const disposableEvent = require("../disposable-event");
const registerElement = require("../register-element");
const DelimitedTextFormElement = require("./csv-editor-form-element");
const CSVProgressElement = require("./csv-progress-element");
const TableEditor = require("../model/table-editor");

// Saving preferences do not change the parsed records.
function samePreview(previous, options) {
  return (
    previous &&
    options &&
    Object.keys(options).every(
      (key) =>
        key === "quoteAll" ||
        key === "endOfFileNewline" ||
        previous[key] === options[key],
    )
  );
}

class DelimitedTextEditorElement extends HTMLElement {
  constructor() {
    super();
    this.initialFrame = new AnimationFrame();
    this.progressFrame = new AnimationFrame();
    this.openInitialModel = this.openInitialModel.bind(this);
    this.paintProgress = this.paintProgress.bind(this);
  }

  initialize() {
    if (this.elementInitialized) return this;
    this.elementInitialized = true;
    this.setAttribute("tabindex", -1);
    this.subscriptions = new CompositeDisposable();
    this.classList.add("pane-item");
    this.setAttribute("data-context-menu-boundary", "");
    this.subscriptions.add(
      lumine.commands.add(this, {
        "core:save-as": (event) => {
          if (
            !this.model?.editor &&
            !this.model?.getPaneItemDocument().metadata?.encodingValidated
          ) {
            event.stopImmediatePropagation();
            event.preventDefault();
          }
        },
      }),
    );

    this.createFormView();
    return this;
  }

  connectedCallback() {
    this.initialize();
    this.bindFormNavigation();
    this.requestInitialOpen();
    this.requestProgressUpdate();
  }

  connectedMoveCallback() {}

  disconnectedCallback() {
    this.cancelFrameUpdates();
    this.releaseFormNavigation();
  }

  adoptedCallback() {
    this.cancelFrameUpdates();
  }

  cancelFrameUpdates() {
    this.initialFrame.cancel();
    this.progressFrame.cancel();
  }

  collectOptions() {
    return this.form.collectOptions();
  }

  tryCollectOptions(reportError = false) {
    const options = this.form?.readOptions() || null;
    if (!options && reportError && this.form) {
      this.form.cleanMessages();
      this.form.alert("Delimiter, quote, and escape values cannot be empty");
    }
    if (!options) this.invalidatePreview();
    this.form?.openTableEditorButton.toggleAttribute("disabled", !options);
    return options;
  }

  getModel() {
    return this.model;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.initialFrame.dispose();
    this.progressFrame.dispose();
    this.pendingInitialModel = null;
    this.hideProgress();
    this.clearLoadingSubscription();
    this.removeFormView();
    this.removeTableEditor();
    this.modelSubscriptions?.dispose();
    this.modelSubscriptions = null;
    this.subscriptions.dispose();
    this.model = null;
  }

  focus() {
    const active = this.ownerDocument.activeElement;
    if (this.destroyed || (active !== this && this.contains(active))) return;
    if (this.tableElement) this.tableElement.focus();
    else if (this.formContainer)
      this.formContainer.focus({ preventScroll: true });
    else super.focus({ preventScroll: true });
  }

  setModel(model) {
    this.initialize();
    if (this.destroyed) throw new Error("Cannot set a destroyed view's model");
    if (model === this.model) return;
    if (this.model) this.removeFormView();
    this.initialFrame.cancel();
    this.pendingInitialModel = null;
    this.clearLoadingSubscription();
    this.hideProgress();
    this.modelSubscriptions?.dispose();
    this.model = model;
    if (!this.form && !model.editor) this.createFormView();
    else this.form?.setModel(this.model.options);
    if (this.form) this.form.openTableEditorButton.disabled = true;
    this.modelSubscriptions = new CompositeDisposable();
    const subscriptions = this.modelSubscriptions;
    const ownsModel = () => this.modelSubscriptions === subscriptions;
    subscriptions.add(
      model.onDidDestroy(() => {
        if (ownsModel()) this.destroy();
      }),
    );

    subscriptions.add(
      model.onDidChange(() => {
        if (!ownsModel()) return;
        if (this.model.editor) {
          if (this.model.editor !== this.tableElement?.getModel?.()) {
            this.removeTableEditor();
            this.displayTableEditor(this.model.editor);
          }
        } else if (this.tableElement) {
          this.createFormView();
        } else {
          const options = this.tryCollectOptions();
          if (options) this.updatePreview(options);
        }
      }),
    );

    subscriptions.add(
      model.onWillOpen(() => {
        if (!ownsModel()) return;
        this.clearLoadingSubscription();
        this.stopProgressRead();
        this.ensureProgress();
        this.removeFormView();
        const read = model.onDidReadData(({ input, lines }) => {
          if (this.loadingSubscription !== read) return;
          this.input = input;
          this.lines = lines;
          this.requestProgressUpdate();
        });
        this.loadingSubscription = read;
      }),
    );

    subscriptions.add(
      model.onWillFillTable(() => {
        if (!ownsModel()) return;
        this.clearLoadingSubscription();
        this.stopProgressRead();
        this.ensureProgress();
        this.removeFormView();

        const fill = model.onFillTable(({ table }) => {
          if (this.loadingSubscription !== fill) return;
          const count = table.getRowCount();
          this.progress?.updateFillTable(count, count / this.lines);
        });
        this.loadingSubscription = fill;
      }),
    );

    subscriptions.add(
      model.onDidFailOpen(({ err }) => {
        if (!ownsModel()) return;
        this.clearLoadingSubscription();
        this.hideProgress();
        this.createFormView();
        this.form.reportError(err);
      }),
    );

    subscriptions.add(
      model.onDidOpen(({ editor }) => {
        if (!ownsModel() || !(editor instanceof TableEditor)) return;

        this.hideProgress();
        this.clearLoadingSubscription();

        this.displayTableEditor(editor);
      }),
    );

    if (model.editor) this.displayTableEditor(model.editor);
    else if (model.document.encodingReadError && this.form)
      this.form.reportError(model.document.encodingReadError);
    this.pendingInitialModel = model;
    this.requestInitialOpen();
  }

  requestInitialOpen() {
    if (this.pendingInitialModel)
      this.initialFrame.schedule(
        this.ownerDocument.defaultView,
        this.openInitialModel,
      );
  }

  openInitialModel() {
    const model = this.pendingInitialModel;
    this.pendingInitialModel = null;
    if (!model || this.destroyed || this.model !== model) return;
    if (!model.document.encodingReadError) {
      const options = this.tryCollectOptions();
      if (options) this.updatePreview(options);
    }
    if (!this.destroyed && this.model === model) model.openIfReady();
  }

  displayTableEditor(editor) {
    this.removeFormView();
    if (this.tableElement?.getModel?.() === editor) return;
    this.removeTableEditor();

    this.tableElement = lumine.views.getView(editor);
    this.appendChild(this.tableElement);

    if (
      this.ownerDocument.activeElement === this &&
      lumine.workspace.getActivePaneItem() === this.model
    )
      this.tableElement.focus();
  }

  removeTableEditor() {
    if (this.tableElement && this.tableElement.parentNode) {
      this.removeChild(this.tableElement);
    }
    this.tableElement = null;
  }

  bindFormNavigation() {
    if (!this.isConnected || !this.formContainer || this.formNavigation) return;
    this.formNavigation = lumine.scrollbars.bindNavigation(this.formContainer, {
      wheel: true,
    });
  }

  releaseFormNavigation() {
    this.formNavigation?.dispose();
    this.formNavigation = null;
  }

  createFormView() {
    if (this.form) {
      return;
    }

    this.removeTableEditor();

    this.formContainer = this.ownerDocument.createElement("div");
    this.formContainer.className =
      "table-editor-form-scroll native-key-bindings";
    this.formContainer.tabIndex = -1;
    this.formContainer.setAttribute("role", "region");
    this.formContainer.setAttribute("aria-label", "Delimited text settings");

    this.form = new DelimitedTextFormElement().initialize();
    this.formSubscriptions = new CompositeDisposable();

    this.formSubscriptions.add(
      disposableEvent(this.form.openTableEditorButton, "click", () => {
        this.form.cleanMessages();
        const options = this.tryCollectOptions(true);
        if (!options) return;
        this.model.openTableEditor(options);
      }),
    );

    this.formSubscriptions.add(
      this.form.onDidChange((options) => {
        if (samePreview(this.previewOptions, options)) return;
        this.form.cleanMessages();
        if (!options) {
          this.invalidatePreview();
          this.form.openTableEditorButton.setAttribute("disabled", "true");
          return;
        }
        this.updatePreview(options, { defer: true });
      }),
    );

    this.formContainer.appendChild(this.form);
    if (this.model) {
      this.form.setModel(this.model.options);
    }
    this.appendChild(this.formContainer);
    this.bindFormNavigation();
    if (this.ownerDocument.activeElement === this) this.focus();
  }

  removeFormView() {
    this.invalidatePreview();
    this.releaseFormNavigation();
    const focused = this.formContainer?.contains(
      this.ownerDocument.activeElement,
    );
    if (this.formContainer && this.formContainer.parentNode) {
      this.removeChild(this.formContainer);
    }
    this.form?.destroy();
    this.formSubscriptions?.dispose();
    this.formSubscriptions = null;
    this.form = null;
    this.formContainer = null;
    // Keep input in the pane while reading the file. The eventual grid can
    // then distinguish this handoff from a user focusing another control.
    if (
      focused &&
      !this.destroyed &&
      this.ownerDocument.activeElement === this.ownerDocument.body
    )
      super.focus({ preventScroll: true });
  }

  async updatePreview(options, { defer = false } = {}) {
    this.invalidatePreview();
    const { model, form } = this;
    if (!model || !form) return;
    const showPreview =
      form.previewAfterEncodingError ||
      lumine.config.get("table-editor.showPreview");
    form.openTableEditorButton.disabled = Boolean(showPreview);
    if (!showPreview) {
      form.preview.clear();
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    this.previewController = controller;
    this.previewOptions = options;
    form.setPreviewBusy(true);
    try {
      // Collapse a burst of form events before opening a file handle.
      if (defer) await nextTurn(undefined, { signal });
      if (signal.aborted) return;
      const preview = await model.previewCSV(options, { signal });
      if (signal.aborted) return;
      form.preview.render(preview, options);
      form.openTableEditorButton.disabled = false;
    } catch (reason) {
      if (!signal.aborted) form.reportError(reason, { preview: true });
    } finally {
      if (this.previewController === controller) {
        this.previewController = null;
        form.setPreviewBusy(false);
      }
    }
  }

  invalidatePreview() {
    this.previewOptions = null;
    const controller = this.previewController;
    if (!controller) return;
    this.previewController = null;
    controller.abort();
    this.form.setPreviewBusy(false);
  }

  ensureProgress() {
    if (!this.progress) {
      return this.displayProgress();
    }
  }

  displayProgress() {
    this.progress = new CSVProgressElement().initialize();
    this.appendChild(this.progress);
  }

  hideProgress() {
    this.stopProgressRead();
    if (this.progress && this.progress.parentNode) {
      this.removeChild(this.progress);
    }
    this.progress = null;
  }

  requestProgressUpdate() {
    if (!this.isConnected || !this.progress || !this.input) return;
    this.progressFrame.schedule(
      this.ownerDocument.defaultView,
      this.paintProgress,
    );
  }

  paintProgress() {
    if (this.progress && this.input)
      this.progress.updateReadData(this.input, this.lines);
  }

  stopProgressRead() {
    this.progressFrame.cancel();
    this.input = null;
  }

  clearLoadingSubscription() {
    const subscription = this.loadingSubscription;
    this.loadingSubscription = null;
    subscription?.dispose();
  }
}

module.exports = registerElement(
  "table-editor-delimited-text",
  DelimitedTextEditorElement,
);
