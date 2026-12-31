import { shortcutLabel } from '../shortcut-labels.js';
import { importCellLiteral } from '../data-transfer.js';
import { button, element, modal, status, message, renderTable, tableValue } from './dialog.js';

const modeOf = value => value === null ? 'null' : value === undefined ? 'default' : 'value';
const textStorage = value => value === 'n' || !value ? 't' : value;

// Capture only unambiguous enum conversion errors from the last completed
// inspection. Do not expand a group when another value is edited to match.
export function enumIssueGroups(draft, issues, mapping, choices) {
  const fields = new Map();
  for (const type of choices) {
    const labels = new Set(type.labels);
    for (const name of type.columns) {
      const column = mapping.indexOf(name);
      if (column >= 0) fields.set(name, { column, labels });
    }
  }
  const byColumn = new Map();
  for (const { row, code, columns } of issues) {
    if (code !== '22P02' || columns?.length !== 1) continue;
    const field = fields.get(columns[0]);
    if (!field) continue;
    const column = field.column;
    const { value } = draft.read({ row, column });
    if (typeof value !== 'string' || field.labels.has(value)) continue;
    if (!byColumn.has(column)) byColumn.set(column, new Map());
    const groups = byColumn.get(column);
    if (!groups.has(value)) groups.set(value, new Set());
    groups.get(value).add(row);
  }
  return cell => {
    const { value } = draft.read(cell);
    const rows = byColumn.get(cell.column)?.get(value);
    if (!rows?.has(cell.row) || rows.size < 2) return [];
    return [...rows].filter(row => draft.read({ row, column:cell.column }).value === value);
  };
}

// Corrections are local data values. Even text resembling a SQL expression
// goes through the regular literal encoder during the next compilation.
export function editImportCell({ draft, cell, field, driver, current, onChange, choices, matches = [] }) {
  const entry = draft.read(cell), original = draft.original(cell);
  const name = draft.data.columns[cell.column];
  const typed = Boolean(driver === 'sqlite' && draft.data.sqliteTypes);
  const { dialog, find, show } = modal({
    className: 'kb-edit-value', title: '修正导入值', symbol: 'FileSpreadsheet',
    subtitle: `第 ${cell.row.toLocaleString()} 条 · ${name} → ${field ? field.name + ' · ' + field.dataType : '未映射，当前会跳过'}`,
    body: `<section class="kb-original-value"><small>文件原值</small><pre class="selectable-text"></pre></section>
      <div class="kb-row kb-value-mode" role="radiogroup" aria-label="写入方式">
        <label><input type="radio" name="mode" value="value">指定值</label>
        <label><input type="radio" name="mode" value="null">NULL</label>
        <label><input type="radio" name="mode" value="default">使用默认值</label>
        <span class="kb-spacer"></span>
        <label data-typed hidden>存储类型<select aria-label="SQLite 存储类型">
          <option value="t">TEXT</option><option value="i">INTEGER</option>
          <option value="r">REAL</option><option value="b">BLOB</option>
        </select></label>
      </div>
      ${choices ? '<label data-enum><span></span><select aria-label="副本枚举值"></select></label>' : ''}
      <textarea data-value aria-label="修正后的值" placeholder="留空表示空字符串" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
      <div class="kb-note" data-mode-help></div>
      <label class="kb-check kb-repeat-enum" data-repeat hidden>
        <input type="checkbox" aria-describedby="kb-repeat-scope">
        <span><b></b><small id="kb-repeat-scope"></small></span>
      </label>
      <div class="kb-status" role="alert" data-error hidden></div>
      <div class="kb-note"><i data-kb-icon="ShieldCheck" data-size="16"></i>只修改本次导入。原文件和数据库保持不变，关闭导入窗口后不保留修正。</div>`,
    actions: `<button type="button" class="kb-link" data-restore><i data-kb-icon="Undo2"></i>还原文件原值</button>
      <span class="kb-spacer"></span>
      <button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-save title="应用修正（${shortcutLabel("⌘ Enter")}）">应用修正</button>`,
  });
  const input = find('[data-value]'), storage = find('[data-typed] select'), error = find('[data-error]');
  const save = find('[data-save]'), restore = find('[data-restore]');
  find('pre').textContent = tableValue(original.value, { kind:'import', limit:300 });
  find('[data-typed]').hidden = !typed;
  restore.hidden = !draft.has(cell);
  const mode = () => find('input[name=mode]:checked').value;
  find(`input[value="${modeOf(entry.value)}"]`).checked = true;
  input.value = entry.value == null ? '' : String(entry.value);
  const initial = entry.value == null ? '' : String(entry.value);
  storage.value = textStorage(entry.storage);
  const picker = find('[data-enum] select');
  const repeat = find('[data-repeat]'), include = repeat.querySelector('input');
  const total = matches.length.toLocaleString();
  if (matches.length > 1) {
    const other = matches.filter(row => row !== cell.row);
    repeat.querySelector('b').textContent = `同时修正本列另外 ${other.length.toLocaleString()} 个相同错误`;
    repeat.querySelector('small').textContent = `上次检查的第 ${other.slice(0, 6).join('、')} 条${other.length > 6 ? '等' : ''}。共 ${total} 条，可一次撤销。`;
  }
  include.addEventListener('change', () => {
    save.textContent = include.checked ? `修正 ${total} 条` : '应用修正';
  });
  find('[data-mode-help]').setAttribute('aria-live', 'polite');
  // HTML normalizes line endings. Keep the catalog value itself until the
  // user types, so even a label containing CR or CRLF is selected verbatim.
  let exact = initial;
  if (choices) {
    find('[data-enum] span').textContent = `上次逐行检查 · ${choices.name} · ${choices.labels.length} 个枚举值`;
    picker.append(new Option('手动输入', ''));
    choices.labels.forEach((label, i) => picker.append(new Option(JSON.stringify(label), String(i))));
    picker.selectedIndex = choices.labels.indexOf(initial) + 1;
    picker.addEventListener('change', () => {
      if (picker.selectedIndex) {
        exact = choices.labels[picker.selectedIndex - 1];
        input.value = exact;
      } else {
        exact = input.value;
        input.focus();
        input.select();
      }
      sync();
    });
  }

  function sync() {
    const value = mode();
    status(error, '');
    input.hidden = storage.disabled = value !== 'value';
    if (choices) find('[data-enum]').hidden = input.hidden;
    // Scope must be explicitly reselected after changing the replacement.
    include.checked = false;
    save.textContent = '应用修正';
    repeat.hidden = matches.length < 2 || input.hidden || !picker?.selectedIndex || exact === initial;
    save.disabled = value === modeOf(entry.value) && (value !== 'value' ||
      (exact === initial && storage.value === textStorage(entry.storage)));
    find('[data-mode-help]').textContent = value === 'null' ? '明确写入 NULL，需要目标字段允许空值。' :
      value === 'default' ? '由数据库填入默认值。没有默认值的可空字段通常会得到 NULL。' :
      choices && !picker.selectedIndex ? '与上次副本中的枚举值不匹配。请选择候选，或手动输入后重新试导入。' :
      choices && exact === 'NULL' ? '已选中枚举文本 "NULL"。要写入空值，请切换到 NULL。' :
      choices && exact !== exact.trim() ? '该枚举值包含首尾空白，导入时会原样保留。' :
      choices && exact ? '已匹配上次副本中的枚举值。应用修正后，请重新试导入。' :
      !input.value ? '当前将写入空字符串。需要空值时请选择 NULL。' :
      typed && storage.value === 'b' ? '以 0x 开头，每两个十六进制字符表示一个字节。' :
      '输入实际内容，保留空格和换行。无需添加 SQL 引号。';
  }
  function finish(revert) {
    if (!current()) { dialog.close(); return; }
    let changed;
    try {
      if (revert) changed = draft.restore(cell);
      else {
        const value = mode() === 'null' ? null : mode() === 'default' ? undefined : exact;
        const tag = value == null ? 'n' : storage.value;
        if (field) importCellLiteral(value, field, driver, typed ? tag : undefined);
        changed = !repeat.hidden && include.checked && choices?.labels.includes(value)
          ? draft.replaceMatchingText(cell, matches, value) : draft.edit(cell, value, tag);
      }
    } catch (reason) {
      status(error, message(reason), 'error');
      if (!input.hidden) input.focus();
      return;
    }
    dialog.close();
    if (changed) onChange(changed);
  }
  input.addEventListener('input', () => {
    exact = input.value;
    if (choices) picker.selectedIndex = choices.labels.indexOf(exact) + 1;
    sync();
  });
  storage.addEventListener('change', sync);
  dialog.querySelectorAll('[name=mode]').forEach(radio => radio.addEventListener('change', sync));
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      save.click();
    }
  });
  save.addEventListener('click', () => finish(false));
  restore.addEventListener('click', () => finish(true));
  sync();
  show();
  if (input.hidden) find('[name=mode]:checked').focus();
  else input.focus();
  return dialog;
}

const storageName = { t:'TEXT', i:'INTEGER', r:'REAL', b:'BLOB' };

// Quote text for comparison so a string "NULL", an empty string and SQL
// NULL stay distinguishable. Do not stringify a large original cell in full.
export function describeImportValue({ value, storage }) {
  if (value == null) return value === null ? 'NULL' : '默认值';
  const type = storageName[storage];
  const end = typeof value === 'string' && value.length > 300 &&
    value.charCodeAt(299) >= 0xd800 && value.charCodeAt(299) <= 0xdbff ? 299 : 300;
  let label = typeof value === 'string' ? JSON.stringify(value.slice(0, end)) : String(value);
  if (typeof value === 'string' && value.length > 300) label += '…';
  return type ? `${type} · ${label}` : label;
}

export function reviewCorrections(draft, mapping, reveal) {
  const cells = draft.cells.sort((a, b) => a.row - b.row || a.column - b.column);
  showValueChanges(draft, mapping, cells, reveal);
}

export function reviewDecimals(draft, mapping, column, rule, type, reveal) {
  const overflows = new Set(rule.overflows);
  const cells = rule.positions.map(row => ({ row, column, overflow: overflows.has(row) }));
  showValueChanges(draft, mapping, cells, reveal, { ...rule, type });
}

// Highlight only complete numeric values. Keep text delimiters outside the
// highlight and never reconstruct values from a shortened cell.
function highlightRounding(before, after) {
  const source = before.textContent, target = after.textContent;
  const quoted = source.startsWith('"') && source.endsWith('"');
  const raw = quoted ? source.slice(1, -1) : source;
  if (!/^[+-]?[\d.]+$/.test(raw) || target.endsWith('…')) return;
  let prefix = 0;
  while (prefix < raw.length && raw[prefix] === target[prefix]) prefix++;
  const quote = quoted ? '"' : '';
  if (prefix < raw.length) before.replaceChildren(quote + raw.slice(0, prefix), element('mark', raw.slice(prefix)), quote);
  if (prefix < target.length) after.replaceChildren(target.slice(0, prefix), element('mark', target.slice(prefix)));
}

function showValueChanges(draft, mapping, cells, reveal, decimal) {
  if (!cells.length) return;
  const { dialog, find, show } = modal({
    className:'kb-corrections', title:decimal ? '核对数值精度' : '核对修正', symbol:'GitCompareArrows',
    subtitle:decimal ? `${decimal.type} · ${decimal.message}` :
      `本次修改了 ${cells.length.toLocaleString()} 个值，文件原值保持不变`,
    body:`<div class="kb-grid" tabindex="0"></div><div class="kb-note"></div>`,
    actions:`<div class="kb-row" data-pages>
      <button type="button" class="kb-link" data-prev aria-label="上一页修正"><i data-kb-icon="ChevronLeft"></i></button>
      <span role="status"></span>
      <button type="button" class="kb-link" data-next aria-label="下一页修正"><i data-kb-icon="ChevronRight"></i></button>
      </div><span class="kb-spacer"></span>
      <label class="kb-check" data-only-overflows hidden><input type="checkbox">只看超出范围</label>
      <button type="button" class="primary-btn" data-close>返回导入</button>`,
  });
  const grid = find('.kb-grid'), prev = find('[data-prev]'), next = find('[data-next]');
  grid.setAttribute('aria-label', decimal ? '当前值与预计写入值对照' : '修正前后对照');
  find('.kb-note').textContent = decimal ?
    '按目标字段精度在本机估算。点击数据序号可定位修正，不会自动更改原值。请在副本试导入后核对结果。' :
    '点击数据序号可返回对应单元格。引号表示文本，长值仅显示开头。未映射的列不会写入。';
  let start = 0, visible = cells;
  const pageSize = 30;
  if (decimal) {
    grid.classList.add('kb-decimal-changes');
    if (decimal.overflows.length && decimal.overflows.length < cells.length) {
      const filter = find('[data-only-overflows]');
      filter.hidden = false;
      filter.querySelector('input').addEventListener('change', event => {
        visible = event.target.checked ? cells.filter(cell => cell.overflow) : cells;
        start = 0;
        draw();
      });
    }
  }
  function draw() {
    const items = visible.slice(start, start + pageSize);
    const columns = ['数据序号','文件列 → 目标字段', ...(decimal ? ['当前值', '预计写入值'] : ['原值', '修正后'])];
    renderTable(grid, columns, items.map(cell => [
      cell.row, `${draft.data.columns[cell.column]} → ${mapping[cell.column] || '未映射'}`,
      describeImportValue(decimal ? draft.read(cell) : draft.original(cell)),
      decimal ? decimal.predict(cell.row) : describeImportValue(draft.read(cell)),
    ]));
    const rows = grid.querySelector('tbody').rows;
    items.forEach((cell, i) => {
      const link = button(`第 ${cell.row.toLocaleString()} 条`, 'LocateFixed', () => {
        dialog.close();
        reveal(cell);
      });
      link.title = `定位第 ${cell.row} 条的第 ${cell.column + 1} 列`;
      link.setAttribute('aria-label', link.title);
      rows[i].cells[0].replaceChildren(link);
      if (!mapping[cell.column]) rows[i].classList.add('kb-unmapped');
      if (cell.overflow) rows[i].cells[3].classList.add('kb-overflow');
      else if (decimal) highlightRounding(rows[i].cells[2], rows[i].cells[3]);
    });
    grid.scrollTop = grid.scrollLeft = 0;
    prev.disabled = start === 0;
    next.disabled = start + pageSize >= visible.length;
    find('[data-pages]').hidden = visible.length <= pageSize;
    find('[data-pages] span').textContent = `${start + 1}–${start + items.length} / ${visible.length}`;
  }
  prev.addEventListener('click', () => { start -= pageSize; draw(); });
  next.addEventListener('click', () => { start += pageSize; draw(); });
  draw();
  show();
}
