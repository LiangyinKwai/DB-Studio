import { MAX_IMPORT_BYTES } from './data-transfer.js';

// A draft belongs to one sheet and delimiter. Copy only changed rows, keeping
// the decoded input intact, including exact numbers and SQLite storage tags.
// The user-facing row number starts at one, column indexes start at zero.
const encoder = new TextEncoder();
const equal = (a, b) => Object.is(a.value, b.value) && a.storage === b.storage;
const cost = entry => typeof entry.value === 'string' ? encoder.encode(entry.value).length : 0;

export function createImportDraft(source) {
  const data = { ...source, rows: source.rows.slice() };
  if (source.sqliteTypes) data.sqliteTypes = source.sqliteTypes.slice();
  const changes = new Map();
  const history = [];
  let cursor = 0, historyBytes = 0, bytes = 0;
  const key = ({ row, column }) => (row - 1) * data.columns.length + column;

  // Keep one canonical set of cells and one undo history. A reduced batch
  // only changes which rows are visible to the editor, inspector and SQL
  // builder. Its one-based coordinates never escape into the original draft.
  let view = data, positions, visible;
  const sourceCell = cell => {
    if (!positions) return cell;
    if (!Number.isInteger(cell.row) || !positions[cell.row - 1]) throw Error('数据位置已改变，请重新定位');
    return { row: positions[cell.row - 1], column: cell.column };
  };
  const viewCell = cell => visible ? { row: visible.get(cell.row), column: cell.column } : cell;
  const available = entry => Boolean(entry && (!visible || entry.rows.every(row => visible.has(row))));
  function refreshBatch() {
    if (!positions) return;
    view.rows = positions.map(row => data.rows[row - 1]);
    if (data.sqliteTypes) view.sqliteTypes = positions.map(row => data.sqliteTypes[row - 1]);
  }
  function separate(issues) {
    if (visible || !issues.length || issues.length >= data.rows.length) throw Error('请先检查整批数据，确保仍有可导入的记录');
    const excluded = new Set();
    for (const { row } of issues) {
      if (!Number.isInteger(row) || row < 1 || row > data.rows.length || excluded.has(row)) {
        throw Error('问题行序号无效，请重新逐行检查');
      }
      excluded.add(row);
    }
    positions = data.rows.map((_, index) => index + 1).filter(row => !excluded.has(row));
    visible = new Map(positions.map((row, i) => [row, i + 1]));
    view = { columns: data.columns, sourceRows: positions.map(row => data.sourceRows?.[row - 1] ?? row) };
    refreshBatch();
  }
  function restoreAll() {
    view = data;
    visible = positions = null;
  }

  function read({ row, column }, from = data) {
    if (!Number.isInteger(row) || row < 1 || row > data.rows.length ||
        !Number.isInteger(column) || column < 0 || column >= data.columns.length) {
      throw Error('数据位置已改变，请重新定位');
    }
    return { value: from.rows[row - 1][column], storage: from.sqliteTypes?.[row - 1][column] };
  }

  // A group affects one column and one exact value. Validate the entire
  // group, including the byte limit, before changing any row or undo state.
  function write(at, rows, entry) {
    const { column } = at;
    const added = cost(entry);
    let size = bytes;
    const writes = rows.map(row => {
      const cell = { row, column };
      const id = key(cell);
      const restored = equal(read(cell, source), entry);
      size += (restored ? 0 : added) - (changes.get(id)?.size ?? 0);
      return { id, cell, restored };
    });
    if (size > MAX_IMPORT_BYTES) throw Error('本次修正的数据超过 20 MiB，请拆分文件');
    for (const { id, cell, restored } of writes) {
      const index = cell.row - 1;
      if (data.rows[index] === source.rows[index]) data.rows[index] = source.rows[index].slice();
      data.rows[index][column] = entry.value;
      if (data.sqliteTypes) {
        const tags = data.sqliteTypes[index];
        data.sqliteTypes[index] = tags.slice(0, column) + entry.storage + tags.slice(column + 1);
      }
      if (restored) changes.delete(id);
      else changes.set(id, { cell, size: added });
    }
    bytes = size;
    refreshBatch();
  }

  function change(cell, after, group = [cell.row]) {
    const before = read(cell);
    if (equal(before, after)) return null;
    const at = { row: cell.row, column: cell.column };
    const rows = [...new Set(group)];
    if (!rows.includes(at.row) || rows.some(row => !equal(before, read({ row, column:at.column })))) {
      throw Error('待修正的值已改变，请重新核对');
    }
    write(at, rows, after);
    while (history.length > cursor) historyBytes -= history.pop().size;
    const size = cost(before) + cost(after) + rows.length * 8;
    history.push({ at, rows, before, after, size });
    historyBytes += size;
    // A single large replacement can still be undone. Every cell can also
    // be restored directly from the input, regardless of history eviction.
    while (history.length > 1 && (history.length > 100 || historyBytes > MAX_IMPORT_BYTES)) {
      historyBytes -= history.shift().size;
    }
    cursor = history.length;
    return viewCell(at);
  }

  return {
    separate,
    restoreAll,
    get data() { return view; },
    get excluded() { return data.rows.length - view.rows.length; },
    read: cell => read(sourceCell(cell)),
    original: cell => read(sourceCell(cell), source),
    has: cell => changes.has(key(sourceCell(cell))),
    get size() { return visible ? this.cells.length : changes.size; },
    get cells() {
      return [...changes.values()].filter(({ cell }) => !visible || visible.has(cell.row)).map(({ cell }) => viewCell(cell));
    },
    // A group is atomic. Restore the full file before undoing a group
    // that also touched records already saved to the separate file.
    get canUndo() { return available(history[cursor - 1]); },
    get canRedo() { return available(history[cursor]); },
    get undoCount() { return this.canUndo ? history[cursor - 1].rows.length : 0; },
    get redoCount() { return this.canRedo ? history[cursor].rows.length : 0; },
    edit(cell, value, storage) {
      if (value != null && typeof value !== 'string') throw Error('请以文本输入修正值');
      if (data.sqliteTypes) {
        if (value == null) storage = 'n';
        else if (!['t', 'i', 'r', 'b'].includes(storage)) throw Error('请选择 SQLite 存储类型');
      } else storage = undefined;
      return change(sourceCell(cell), { value, storage });
    },
    replaceMatchingText(cell, rows, value) {
      const at = sourceCell(cell);
      if (data.sqliteTypes || typeof value !== 'string' || typeof read(at).value !== 'string') {
        throw Error('批量修正仅支持相同的文本值');
      }
      return change(at, { value, storage:undefined }, rows.map(row => sourceCell({ row }).row));
    },
    restore(cell) {
      const at = sourceCell(cell);
      return change(at, read(at, source));
    },
    undo() {
      if (!available(history[cursor - 1])) return null;
      const { at, rows, before } = history[cursor - 1];
      write(at, rows, before);
      cursor--;
      return viewCell(at);
    },
    redo() {
      if (!available(history[cursor])) return null;
      const { at, rows, after } = history[cursor];
      write(at, rows, after);
      cursor++;
      return viewCell(at);
    },
  };
}
