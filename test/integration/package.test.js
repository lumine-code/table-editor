const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

describe("table-editor package", () => {
  let mainModule;

  beforeEach(async () => {
    const pkg = await lumine.packages.activatePackage("table-editor");
    mainModule = pkg.mainModule;
  });

  it("keeps document recovery separate from project preferences and rejects legacy pane state", () => {
    assert.deepEqual(mainModule.serializeSessionState(), { tables: {} });
    assert.deepEqual(mainModule.filePreferences.serialize(), {
      version: 1,
      files: {},
    });
    assert.equal(mainModule.deserializeTable({ columns: [], rows: [] }), null);
    assert.equal(
      mainModule.deserializeDelimitedTextEditor({
        filePath: "missing.csv",
        deserializer: "CSVEditor",
      }),
      null,
    );
  });

  it("leaves pane and dock tab presentation to core and the active theme", () => {
    const css = fs.readFileSync(
      path.join(__dirname, "../../spec", "..", "styles", "main.css"),
      "utf8",
    );
    assert.ok(!css.includes(".tab-bar"));
    assert.ok(!css.includes("[data-type="));
  });

  it("inherits shared grid visuals and keeps only host layout styles", () => {
    const css = fs.readFileSync(
      path.join(__dirname, "../../spec", "..", "styles", "main.css"),
      "utf8",
    );
    assert.ok(!css.includes("--canvas-grid-"));
    assert.ok(!css.includes("--table-editor-grid-"));
    assert.ok(!css.includes(".canvas-grid-viewport"));
    assert.ok(!css.includes(".canvas-grid-canvas"));
    for (const legacySelector of [
      "table-editor-cell",
      "table-editor-header-cell",
      "table-editor-gutter-cell",
      "table-editor-selection",
      ".table-editor-rows",
      ".column-resize-ruler",
    ]) {
      assert.ok(!css.includes(legacySelector));
    }
  });

  it("registers native custom element classes without lifecycle wrappers", () => {
    const DelimitedTextEditorElement = require("../../lib/csv/csv-editor-element");
    const DelimitedTextFormElement = require("../../lib/csv/csv-editor-form-element");
    const PreviewElement = require("../../lib/csv/csv-preview-element");
    const ProgressElement = require("../../lib/csv/csv-progress-element");
    const GoToCellElement = require("../../lib/grid/go-to-cell-element");
    const TableElement = require("../../lib/grid/table-element");

    assert.equal(
      customElements.get("table-editor-delimited-text"),
      DelimitedTextEditorElement,
    );
    assert.equal(
      customElements.get("table-editor-form"),
      DelimitedTextFormElement,
    );
    assert.equal(customElements.get("table-editor-preview"), PreviewElement);
    assert.equal(customElements.get("table-editor-progress"), ProgressElement);
    assert.equal(
      customElements.get("table-editor-go-to-cell"),
      GoToCellElement,
    );
    assert.equal(customElements.get("table-editor"), TableElement);
    assert.equal(DelimitedTextFormElement.name, "DelimitedTextFormElement");
    assert.equal(TableElement.name, "TableElement");
    assert.ok(
      document.createElement("table-editor-form") instanceof
        DelimitedTextFormElement,
    );
    assert.ok(
      document.createElement("table-editor-delimited-text") instanceof
        DelimitedTextEditorElement,
    );
    assert.ok(
      document.createElement("table-editor-progress") instanceof
        ProgressElement,
    );
    assert.ok(
      document.createElement("table-editor-preview") instanceof PreviewElement,
    );
    assert.ok(
      document.createElement("table-editor-go-to-cell") instanceof
        GoToCellElement,
    );
    assert.ok(document.createElement("table-editor") instanceof TableElement);
  });

  it("destroys Lumine select boxes and their open popup with the form", async () => {
    const DelimitedTextFormElement = require("../../lib/csv/csv-editor-form-element");
    const form = new DelimitedTextFormElement().initialize();
    document.body.appendChild(form);

    await form.encodingSelect.open();
    const popup = form.encodingSelect.popup.element;
    assert.equal(popup.isConnected, true);

    form.destroy();
    assert.deepEqual(form.selectBoxes, []);
    assert.equal(popup.isConnected, false);
    form.remove();
  });
});
