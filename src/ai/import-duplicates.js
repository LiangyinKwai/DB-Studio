import { button, element, modal, reviewPager } from './dialog.js';
import { describeImportValue } from './import-cell.js';

// Compare input values as they appear in this draft. Key matching is a
// separate, type-aware operation. Never silently pick or discard a row.
export function duplicateReview(data, fields, mapping, pairs) {
  const primary = new Set(fields.filter(field => field.primaryKey).map(field => field.name));
  const columns = data.columns.map((source, column) => ({
    source, column, target:mapping[column], key:primary.has(mapping[column]),
  }));
  // Only keep counts and row numbers across pages, even for wide files.
  function differs({ first, row }, column) {
    return !Object.is(data.rows[first - 1][column], data.rows[row - 1][column]) ||
      data.sqliteTypes?.[first - 1]?.[column] !== data.sqliteTypes?.[row - 1]?.[column];
  }
  const others = columns.filter(field => field.target && !field.key);
  const conflicts = pairs.filter(pair => others.some(field => differs(pair, field.column)));
  const groups = new Set(pairs.map(pair => pair.first)).size;
  function compare(pair) {
    const priority = field => field.key ? 0 : field.target ? field.different ? 1 : 2 : 3;
    return columns.map(field => ({ ...field, different:differs(pair, field.column) }))
      .sort((a, b) => priority(a) - priority(b));
  }
  return { groups, conflicts, compare };
}


// Display the area around the first difference, even for very long text
// with the same prefix. Keep quotes and storage tags outside the emphasis.
export function duplicateValueParts(first, next) {
  const a = first.value, b = next.value;
  const plain = entry => ['', describeImportValue(entry), ''];
  if (typeof a !== 'string' || typeof b !== 'string' || first.storage !== next.storage || a === b) {
    return [plain(first), plain(next)];
  }
  const low = (text, index) => index > 0 && index < text.length &&
    text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
  let prefix = 0, suffix = 0;
  const length = Math.min(a.length, b.length);
  while (prefix < length && a[prefix] === b[prefix]) prefix++;
  if (low(a, prefix) || low(b, prefix)) prefix--;
  while (suffix < length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (low(a, a.length - suffix) || low(b, b.length - suffix)) suffix--;
  const quoted = text => JSON.stringify(text).slice(1, -1);
  function parts(entry) {
    const text = entry.value;
    let start = text.length > 120 ? Math.max(0, prefix - 32) : 0;
    if (low(text, start)) start--;
    let end = Math.min(text.length, start + 120);
    if (low(text, end)) end--;
    const split = Math.min(text.length - suffix, end);
    return [
      describeImportValue({ ...entry, value:'' }).slice(0, -1) +
        (start ? '…' : '') + quoted(text.slice(start, prefix)),
      quoted(text.slice(prefix, split)),
      quoted(text.slice(split, end)) + (end < text.length ? '…' : '') + '"',
    ];
  }
  return [parts(first), parts(next)];
}

const format = n => n.toLocaleString();

// Clicking either value returns to that cell in the import editor. Neither
// side is a preferred winner, and reviewing a pair never changes the SQL.
export function reviewDuplicateKeys({ draft, fields, mapping, pairs, reveal }) {
  if (!pairs.length) return;
  const data = draft.data;
  const { groups, conflicts, compare } = duplicateReview(data, fields, mapping, pairs);
  const { dialog, find, show } = modal({
    className:'kb-duplicates', title:'核对重复主键', symbol:'GitCompareArrows',
    subtitle:`${format(groups)} 组主键 · ${format(pairs.length)} 条重复记录 · ${format(conflicts.length)} 条内容不同`,
    body:`<div class="kb-row kb-duplicate-bar">
        <strong role="status"></strong>
        <label class="kb-check" data-conflicts><input type="checkbox">只看非主键差异</label>
      </div>
      <div class="kb-grid" role="region" aria-label="重复主键记录对照"></div>
      <div class="kb-note"><i data-kb-icon="ShieldCheck"></i><span>只在本机核对本批数据，不会删除记录。单击或按 Enter 定位单元格。未映射列不计入筛选，实际冲突以数据库检查为准。</span></div>`,
    actions:`<div class="kb-row" data-pages hidden></div><span class="kb-spacer"></span>
      <button class="primary-btn" type="button" data-close>返回导入</button>`,
  });
  const grid = find('.kb-grid'), filter = find('[data-conflicts] input');
  const pager = reviewPager(find('[data-pages]'), {
    previous:'上一条重复记录', jump:'跳至第几条重复记录', next:'下一条重复记录',
  }, number => draw(number - 1));
  find('[data-conflicts]').hidden = !conflicts.length || conflicts.length === pairs.length;
  let visible = pairs;
  function rowLabel(row) {
    const original = data.sourceRows?.[row - 1];
    return `第 ${format(row)} 条` + (original && original !== row ? `（原第 ${format(original)} 条）` : '');
  }
  function draw(index) {
    const pair = visible[index];
    const items = compare(pair);
    const count = items.filter(item => item.different && !item.key && item.target).length;
    find('[role=status]').textContent = count ? `除主键外，${count} 个字段值不同` : '其他映射值相同';
    const columns = ['文件列 → 目标字段', `首次 · ${rowLabel(pair.first)}`, `重复 · ${rowLabel(pair.row)}`];
    const table = element('table');
    const head = table.createTHead().insertRow();
    for (const label of columns) head.append(element('th', label));
    const body = table.createTBody();
    for (const { column, source, target, key, different } of items) {
      const row = body.insertRow();
      if (different) row.classList.add('kb-duplicate-diff');
      if (!target) row.classList.add('kb-unmapped');
      const field = row.insertCell();
      field.append(element('bdi', `${source} → ${target || '未映射'}`));
      if (key) field.append(element('span', '主键', 'kb-key-tag'));
      if (different) field.append(element('span', key ? '输入不同' : '值不同', 'kb-value-tag'));
      const values = [pair.first, pair.row].map(row => draft.read({ row, column }));
      const parts = different ? duplicateValueParts(...values) : null;
      for (const at of [pair.first, pair.row]) {
        const cell = { row:at, column };
        const side = at === pair.first ? 0 : 1;
        const label = parts ? parts[side].join('') : describeImportValue(values[side]);
        const link = button(label, null, () => {
          dialog.close();
          reveal(cell);
        }, 'kb-duplicate-cell');
        if (parts) {
          const [prefix, change, suffix] = parts[side];
          link.replaceChildren(prefix, element('mark', change), suffix);
        }
        link.tabIndex = row.sectionRowIndex === 0 && at === pair.row ? 0 : -1;
        const action = `定位第 ${at} 条的第 ${column + 1} 列`;
        link.setAttribute('aria-label', `${action}，${label}`);
        link.title = action + '\n' + label;
        row.insertCell().append(link);
      }
    }
    grid.replaceChildren(table);
    grid.scrollTop = grid.scrollLeft = 0;
    pager(index + 1, visible.length);
  }
  // One tab stop across the grid, including for 512-column files.
  grid.addEventListener('focusin', event => {
    const active = grid.querySelector('button[tabindex="0"]');
    if (active) active.tabIndex = -1;
    event.target.tabIndex = 0;
  });
  grid.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !event.target.matches('button')) return;
    const cell = event.target.closest('td'), rows = grid.querySelector('tbody').rows;
    const index = cell.parentElement.sectionRowIndex;
    const moves = {
      ArrowUp:[index - 1, cell.cellIndex], ArrowDown:[index + 1, cell.cellIndex],
      ArrowLeft:[index, 1], ArrowRight:[index, 2], Home:[0, cell.cellIndex], End:[rows.length - 1, cell.cellIndex],
    };
    if (!Object.hasOwn(moves, event.key)) return;
    event.preventDefault();
    const [i, col] = moves[event.key];
    rows[i]?.cells[col].firstElementChild.focus();
  });
  filter.addEventListener('change', () => {
    visible = filter.checked ? conflicts : pairs;
    draw(0);
  });
  draw(0);
  show();
}
