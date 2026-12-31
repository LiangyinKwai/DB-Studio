import assert from 'node:assert/strict';
import test from 'node:test';
import { ResultGrid, formatClipboardRows, selectRowRange } from '../src/result-grid.js';

function gridState() {
  const grid = Object.create(ResultGrid.prototype);
  Object.assign(grid, {
    columns: ['id', 'name'], rows: [[3, 'Gamma'], [1, 'Alpha'], [2, 'Beta'], [null, 'Null']],
    order: [0, 1, 2, 3], visibleOrder: [0, 1, 2, 3], selected: new Set(),
    filters: [], textFilter: '', activeCell: null, sort: null, selectionAnchor: null,
    viewport: { scrollTop: 0, clientHeight: 356, focus() {} },
    header: { querySelector() { return null; } },
    invalidate() {}, render() {}, updateFooter() {}, updateSelectionDisplay() {},
    focusActiveCell() {}, announce(message) { this.announcement = message; },
    columnRange() { return { start: 0, firstVisible: 0 }; },
  });
  return grid;
}

function keyEvent(grid, key, overrides = {}) {
  return {
    key, target: { closest() { return null; }, matches() { return false; } },
    preventDefault() { this.prevented = true; }, ...overrides,
  };
}

test('spreadsheet copying quotes tabs, newlines and quotes without losing values', () => {
  assert.equal(formatClipboardRows([{ name: 'id' }, 'note'], [
    ['9007199254740993', 'first\nsecond'], [null, 'a\tb'], [0, 'say "hello"'],
  ]), 'id\tnote\n9007199254740993\t"first\nsecond"\n\t"a\tb"\n0\t"say ""hello"""');
});

test('range selection follows visible sorted order and supports deselection', () => {
  const order = [4, 1, 8, 2];
  const original = new Set([2]);
  const selected = selectRowRange(order, original, 4, 8, true);
  assert.deepEqual([...selected], [2, 4, 1, 8]);
  assert.deepEqual([...original], [2]);
  assert.deepEqual([...selectRowRange(order, selected, 8, 4, false)], [2]);
  assert.deepEqual([...selectRowRange(order, new Set(), 99, 8, true)], [8]);
});

test('sort cycles through ascending, descending and original server order with NULL last', () => {
  const grid = gridState();
  grid.selected.add(2);
  grid.sortColumn(0);
  assert.deepEqual(grid.visibleOrder, [1, 2, 0, 3]);
  grid.sortColumn(0);
  assert.deepEqual(grid.visibleOrder, [0, 2, 1, 3]);
  grid.sortColumn(0);
  assert.deepEqual(grid.visibleOrder, [0, 1, 2, 3]);
  assert.equal(grid.sort, null);
  assert.deepEqual([...grid.selected], [2]);
});

test('keyboard entry starts at first visible cell instead of skipping a row', () => {
  const grid = gridState();
  grid.viewport.closest = () => null;
  const event = keyEvent(grid, 'ArrowDown', { target: grid.viewport });
  grid.handleKeydown(event);
  assert.deepEqual(grid.activeCell, { position: 0, column: 0 });
  grid.handleKeydown(event);
  assert.deepEqual(grid.activeCell, { position: 1, column: 0 });
  assert.equal(event.prevented, true);
});

test('keyboard selection selects only filtered rows and Escape clears it', () => {
  const grid = gridState();
  grid.visibleOrder = [1, 3];
  grid.viewport.closest = () => null;
  grid.handleKeydown(keyEvent(grid, 'a', { target: grid.viewport, metaKey: true }));
  assert.deepEqual([...grid.selected], [1, 3]);
  grid.handleKeydown(keyEvent(grid, 'Escape', { target: grid.viewport }));
  assert.equal(grid.selected.size, 0);
});

function wideGrid() {
  const grid = gridState();
  grid.columns = Array.from({ length: 100 }, (_, index) => 'column_' + index);
  grid.offsets = grid.columns.map((_, index) => 40 + 100 * index);
  grid.widths = grid.columns.map(() => 100);
  grid.viewport = { scrollTop: 0, scrollLeft: 500, clientWidth: 340, clientHeight: 300, closest: () => null };
  delete grid.columnRange;
  return grid;
}

test('entering a horizontally scrolled grid skips overscan columns hidden under the row gutter', () => {
  const grid = wideGrid();
  grid.handleKeydown(keyEvent(grid, 'ArrowDown', { target: grid.viewport }));
  assert.deepEqual(grid.activeCell, { position: 0, column: 5 });
});

test('Home and End materialize distant headers before moving keyboard focus, including range selection', () => {
  const grid = wideGrid();
  let range = grid.columnRange();
  let focused;
  grid.render = () => { range = grid.columnRange(); };
  grid.header.querySelector = selector => {
    const column = Number(selector.match(/data-select-column="(\d+)"/)?.[1]);
    return column >= range.start && column < range.end ? { focus() { focused = column; } } : null;
  };
  const press = (column, key, shiftKey = false) => {
    const target = { dataset: { selectColumn: String(column) }, closest: selector => selector === '[data-select-column]' ? target : null };
    grid.handleKeydown(keyEvent(grid, key, { target, shiftKey }));
  };
  press(5, 'End');
  assert.equal(grid.viewport.scrollLeft, 9700);
  assert.equal(focused, 99);
  press(99, 'Home', true);
  assert.equal(grid.viewport.scrollLeft, 0);
  assert.equal(focused, 0);
  assert.equal(grid.selectedColumns.size, 100);
});

test('repeated navigation across rows never jumps to the trailing edge of an oversized column', () => {
  const grid = wideGrid();
  grid.widths[5] = 800;
  grid.scrollColumnIntoView(5);
  grid.scrollColumnIntoView(5);
  assert.equal(grid.viewport.scrollLeft, 500);
});

test('space and Shift + space select contiguous visible rows', () => {
  const grid = gridState();
  grid.visibleOrder = [2, 0, 3];
  const cell = { dataset: { position: '0' }, closest() { return null; } };
  cell.closest = (selector) => selector === '[data-grid-cell]' ? cell : null;
  grid.handleKeydown(keyEvent(grid, ' ', { target: cell }));
  cell.dataset.position = '2';
  grid.handleKeydown(keyEvent(grid, ' ', { target: cell, shiftKey: true }));
  assert.deepEqual([...grid.selected], [2, 0, 3]);
});

test('query execution shortcuts do not also start cell editing', () => {
  const grid = gridState();
  const cell = { dataset: { position: '0', columnIndex: '1' }, matches() { return false; } };
  cell.closest = (selector) => selector === '[data-grid-cell]' ? cell : null;
  let editing = false;
  grid.startCellEdit = () => { editing = true; };
  const event = keyEvent(grid, 'Enter', { target: cell, metaKey: true });
  grid.handleKeydown(event);
  assert.equal(editing, false);
  assert.equal(event.prevented, undefined);
  grid.handleKeydown(keyEvent(grid, 'Enter', { target: cell }));
  assert.equal(editing, true);
});

test('clearing all filters synchronizes external search before recomputing results', () => {
  const grid = gridState();
  grid.filters = [{ column: 1, operator: 'contains', value: 'alpha' }];
  grid.textFilter = 'alpha';
  const calls = [];
  grid.onTextFilterChange = (value) => calls.push(['search', value]);
  grid.applyFilters = () => calls.push(['apply', grid.textFilter, grid.filters.length]);
  grid.clearAllFilters();
  assert.deepEqual(calls, [['search', ''], ['apply', '', 0]]);
});

test('clicking a resize handle retains its DOM identity for double-click autofit', () => {
  const grid = gridState();
  grid.widths = [120, 200];
  grid.measureColumns = () => assert.fail('Unchanged widths must not rebuild the header');
  grid.setColumnWidth(0, 120);
  assert.deepEqual(grid.widths, [120, 200]);
});

test('auto-fit counts CJK characters as double-width cells', () => {
  const grid = gridState();
  grid.rows = [[1, '保留TTL的值'], [2, 'abcdefg']];
  const widths = [];
  grid.setColumnWidth = (index, width) => widths.push(width);
  grid.fitColumn(1);
  assert.deepEqual(widths, [11 * 7 + 28]);
});

test('auto-fit reserves header controls even with a short value or a wide column name', () => {
  const grid = gridState();
  grid.columns = ['created_at', '下单时间'];
  grid.rows = [[1, '']];
  grid.visibleOrder = [0];
  const widths = [];
  grid.setColumnWidth = (index, width) => widths.push(width);
  grid.fitColumn(0);
  grid.fitColumn(1);
  assert.deepEqual(widths, [10 * 7 + 66, 8 * 7 + 66]);
});

test('copying prioritizes selected rows and preserves explicit native text selections', () => {
  const previousWindow = globalThis.window;
  try {
    let collapsed = true;
    globalThis.window = { getSelection: () => ({ isCollapsed: collapsed }) };
    const grid = gridState();
    grid.viewport.closest = () => null;
    grid.activeCell = { position: 1, column: 1 };
    const copied = [];
    const event = { target: grid.viewport, clipboardData: { setData: (type, value) => copied.push([type, value]) }, preventDefault() {} };
    grid.handleCopy(event);
    assert.deepEqual(copied.at(-1), ['text/plain', 'Alpha']);
    grid.selected = new Set([2, 0]);
    grid.handleCopy(event);
    assert.deepEqual(copied.at(-1), ['text/plain', 'id\tname\n3\tGamma\n2\tBeta']);
    collapsed = false;
    grid.handleCopy(event);
    assert.equal(copied.length, 2);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

function selectionCell({ row = null } = {}) {
  const button = {
    dataset: row === null ? { selectAll: '' } : { selectRow: String(row) },
    focus() { this.focused = true; },
    closest(selector) { return selector === '.db-grid-selector' ? cell : null; },
  };
  const cell = { querySelector: () => button, closest: button.closest };
  return { cell, number: button };
}

test('row number replaces selection and Ctrl or Meta toggles individual rows', () => {
  const grid = gridState();
  const first = selectionCell({ row: 2 });
  const last = selectionCell({ row: 3 });
  grid.handleClick({ target: first.cell });
  assert.equal(first.number.focused, true);
  grid.handleClick({ target: last.number, ctrlKey: true });
  assert.deepEqual([...grid.selected], [2, 3]);
  grid.handleClick({ target: first.number, metaKey: true });
  assert.deepEqual([...grid.selected], [3]);
  grid.handleClick({ target: first.number });
  assert.deepEqual([...grid.selected], [2]);
});

test('Shift extends or shrinks a range in visible sorted order', () => {
  const grid = gridState();
  grid.visibleOrder = [2, 0, 3];
  grid.handleClick({ target: selectionCell({ row: 2 }).number });
  grid.handleClick({ target: selectionCell({ row: 3 }).cell, shiftKey: true });
  assert.deepEqual([...grid.selected], [2, 0, 3]);
  grid.handleClick({ target: selectionCell({ row: 0 }).number, shiftKey: true });
  assert.deepEqual([...grid.selected], [2, 0]);
  assert.equal(grid.selectionAnchor, 2);
});

test('header selects filtered rows from mixed state and then clears them', () => {
  const grid = gridState();
  grid.visibleOrder = [1, 3];
  grid.selected.add(1);
  const { cell, number } = selectionCell();
  assert.equal(grid.allRowsPressed(), 'mixed');
  grid.handleClick({ target: number });
  assert.deepEqual([...grid.selected], [1, 3]);
  assert.equal(grid.allRowsPressed(), 'true');
  grid.handleClick({ target: cell });
  assert.equal(grid.allRowsPressed(), 'false');
});

test('directional sort buttons choose their direction directly and toggle only that direction off', () => {
  const grid = gridState();
  grid.selected.add(2);
  grid.sortColumn(0, -1);
  assert.deepEqual(grid.sort, { column: 0, direction: -1 });
  assert.deepEqual(grid.visibleOrder, [0, 2, 1, 3]);
  grid.sortColumn(0, 1);
  assert.deepEqual(grid.sort, { column: 0, direction: 1 });
  assert.deepEqual(grid.visibleOrder, [1, 2, 0, 3]);
  grid.sortColumn(0, 1);
  assert.equal(grid.sort, null);
  assert.deepEqual(grid.visibleOrder, [0, 1, 2, 3]);
  grid.sortColumn(0, -1);
  grid.sortColumn(0, -1);
  assert.equal(grid.sort, null);
  assert.deepEqual([...grid.selected], [2]);
});

test('column selection copies only chosen columns in visible result order and stays separate from rows', () => {
  const grid = gridState();
  grid.visibleOrder = [2, 1];
  grid.selected.add(2);
  grid.selectColumn(1);
  assert.equal(grid.selected.size, 0);
  assert.deepEqual([...grid.selectedColumns], [1]);
  assert.deepEqual(grid.getSelectedData(), { columns: ['name'], rows: [['Beta'], ['Alpha']] });
  assert.deepEqual(grid.getSelectedRows(), []);
  grid.selectColumn(0, { shiftKey: true });
  assert.deepEqual(grid.getSelectedData(), { columns: ['id', 'name'], rows: [[2, 'Beta'], [1, 'Alpha']] });
  grid.selectColumn(1, { metaKey: true });
  assert.deepEqual([...grid.selectedColumns], [0]);
  grid.sortColumn(0, -1);
  assert.deepEqual([...grid.selectedColumns], [0]);
  grid.clearColumnSelection();
  assert.equal(grid.selectedColumns.size, 0);
});

test('copy from a selected column header exports values without copying other columns', () => {
  const previousWindow = globalThis.window;
  globalThis.window = { getSelection: () => ({ isCollapsed: true }) };
  try {
    const grid = gridState();
    grid.selectColumn(1);
    let copied;
    grid.handleCopy({ target: { closest: selector => selector === '[data-column-header]' ? {} : null }, clipboardData: { setData: (_type, value) => { copied = value; } }, preventDefault() {} });
    assert.equal(copied, 'name\nGamma\nAlpha\nBeta\nNull');
  } finally { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; }
});

test('SQLite storage classes follow grid filters, row selection, sorting and column projection', () => {
  const grid = gridState();
  grid.rows = [['1', 'one'], ['1', 'two'], ['2', null]];
  grid.visibleOrder = [2, 0, 1];
  grid.selected = new Set([0, 2]);
  const types = ['it', 'tt', 'in'];
  assert.deepEqual(grid.getSelectedData(types).sqliteTypes, ['in', 'it']);
  grid.selected.clear();
  grid.selectedColumns = new Set([0]);
  grid.visibleOrder = [1, 0];
  assert.deepEqual(grid.getSelectedData(types), {
    columns: ['id'], rows: [['1'], ['1']], sqliteTypes: ['t', 'i'],
  });
});
