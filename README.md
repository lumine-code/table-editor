# table-editor

Edit CSV and TSV files in a structured grid.

The Metadata panel shows live row and column counts together with the source encoding, delimiters, header and byte order mark.

Fork of [abe33/atom-tablr](https://github.com/abe33/atom-tablr).

Table Editor opens delimited text through a preview where the delimiter, encoding, quoting, header, and whitespace rules can be checked before the file becomes an editable table. Large previews use a read-only grid that keeps the header and row numbers visible as you scroll. The editable table stores the parsed data in memory and renders only the visible rows and columns.

## Features

- **Delimited text**: opens CSV, TSV, and configured extensions with a parsing preview.
- **Table editing**: edits cells and inserts, removes, resizes, reorders, and aligns rows and columns.
- **Selections**: supports rectangular and multiple selections with copy, cut, and paste.
- **Column filters**: shows selected values with counts that account for filters in other columns.
- **History**: groups table operations into undoable transactions and tracks the saved revision.
- **Large tables**: parses streams incrementally and paints only the visible cells on two Canvas layers.
- **Safe files**: preserves encoding and delimiters, detects external conflicts, and replaces files atomically.

![Explore sampled signal data as a spreadsheet.](.github/demo.png)

## Installation

To install `table-editor` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/table-editor`.

## Commands

Commands available in `lumine-workspace`:

- `table-editor:clear-file-layout`: forget saved column widths and row heights,
- `table-editor:clear-file-settings`: forget saved parsing options and layout.

Commands available in `table-editor`:

- `table-editor:filter-column`: choose which values to show in the current column,
- `table-editor:clear-filters`: clear every column filter,
- `table-editor:go-to-cell`: move the cursor to a specified row and column,
- `table-editor:move-to-start-of-row`: move each cursor to the first column,
- `table-editor:move-to-end-of-row`: move each cursor to the last column,
- `table-editor:page-left`: move each cursor several columns left,
- `table-editor:page-right`: move each cursor several columns right,
- `table-editor:move-left-in-selection`: move each cursor left inside its selection,
- `table-editor:move-right-in-selection`: move each cursor right inside its selection,
- `table-editor:move-up-in-selection`: move each cursor up inside its selection,
- `table-editor:move-down-in-selection`: move each cursor down inside its selection,
- `table-editor:select-to-start-of-row`: extend selections to the first column,
- `table-editor:select-to-end-of-row`: extend selections to the last column,
- `table-editor:select-to-beginning-of-table`: extend selections to the first row,
- `table-editor:select-to-end-of-table`: extend selections to the last row,
- `table-editor:add-selection-above`: add a selection above the last selection,
- `table-editor:add-selection-below`: add a selection below the last selection,
- `table-editor:add-selection-left`: add a selection left of the last selection,
- `table-editor:add-selection-right`: add a selection right of the last selection,
- `table-editor:insert-row-before`: insert an empty row before the selection,
- `table-editor:insert-row-after`: insert an empty row after the selection,
- `table-editor:delete-row`: delete rows touched by the selection,
- `table-editor:insert-column-before`: insert an empty column before the selection,
- `table-editor:insert-column-after`: insert an empty column after the selection,
- `table-editor:delete-column`: delete columns touched by the selection,
- `table-editor:move-row-up`: move selected rows toward the start,
- `table-editor:move-row-down`: move selected rows toward the end,
- `table-editor:move-column-left`: move selected columns toward the start,
- `table-editor:move-column-right`: move selected columns toward the end,
- `table-editor:expand-column`: increase the width of selected columns,
- `table-editor:shrink-column`: decrease the width of selected columns,
- `table-editor:expand-row`: increase the height of selected rows,
- `table-editor:shrink-row`: decrease the height of selected rows,
- `table-editor:align-left`: align the active column to the left,
- `table-editor:align-center`: align the active column to the center,
- `table-editor:align-right`: align the active column to the right,
- `table-editor:sort-ascending`: sort by the active column in ascending order,
- `table-editor:sort-descending`: sort by the active column in descending order,
- `table-editor:clear-sort`: clear the displayed sort order,
- `table-editor:apply-sort`: make the displayed sort order the stored row order,
- `table-editor:fit-column-to-content`: resize the active column to its contents,
- `table-editor:fit-row-to-content`: resize the active row to its contents.

## Usage

Opening a file as a table shows its parsing preview when enabled. Choose the parsing rules and confirm Open Table Editor; use Open… in the tree view to open the same file in Text Editor. Saving preserves the selected encoding, byte-order mark, field delimiter, record delimiter, and final-newline policy. The serializer may normalize redundant quoting. Enabling comment removal or empty-record skipping deliberately omits that ignored syntax from the saved file and is called out in the preview.

Remembered layouts store only customized column widths, alignments, and row heights; unchanged rows and columns add no layout entries to the saved session.

Open **Filter Column** from a column header's context menu or the **Packages > Table Editor** submenu. A dot marks each filtered column. Values checked in one column are alternatives, and visible rows must match every filtered column. Counts reflect the other columns' filters, and a checked value can have a count of zero. Empty text and missing values share the empty choice. Filters are local to the view, and saving writes every source row in its stored order.

Split panes share editable table data and document history. Each pane has its own display order, column and row layout, cursors, selections, and scroll position.

Workspace recovery stores larger delimited tables in blocks and still reads earlier sessions. Older releases cannot display these blocks. If a downgrade leaves the import form open, return to a compatible release before importing from disk to recover unsaved cells. Standalone tables retain the original session format.

Tables up to 50,000 rows are the supported interactive performance target. The complete grid is held in memory: file loading accepts up to 2,000,000 cells and 64 Mi UTF-16 units of cell text, with 10,000 columns, 1 Mi units per cell and an 8 Mi unit raw-record limit (the CSV parser also limits its record buffers to 8 MiB). Larger inputs are rejected without truncation or modifying the original file; use Open… → Text Editor to work with the complete source. Saving checks the same cell/text budgets and a conservative 16 Mi unit escaped-record budget before atomically replacing the file.

Cell confirmation checks the input size before reading it and retains an oversized draft for correction; column names accept up to 64 Ki UTF-16 units. Clipboard operations accept up to 8 Mi units of complete text and 100,000 copied cells. Pasting validates all blocks and their destination sizes before applying any change, and a rejected copy never deletes cells during Cut. The complete generated paste is limited to 2,000,000 affected cells. Format tokens and encoding names accept up to 64 units. Errors are visible and never apply a shortened result.

## Customization

Canvas-backed tables share the editor's `--data-grid-*` theme tokens. Adjust them globally from `styles.css`, or scope the same declarations to `.table-editor-grid` when only this package should change:

```css
:root {
  --data-grid-row-height: 28px;
  --data-grid-header-height: 28px;
  --data-grid-border-color: var(--base-border-color);
}
```

## Services

- `background-tips.provider`: provided to explain copying rectangular selections to spreadsheets.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
