import { button, element, icon, renderTable } from './dialog.js';

// The two sides are row versions in the private copy. A row that has
// no matching key on the other side is not an SQL NULL or a DEFAULT.
function collapseLongValues(tr, field, cells, name) {
  if (!cells.some(cell => cell.textContent.length > 80)) return;
  for (const cell of cells) {
    cell.replaceChildren(element('span', cell.textContent, 'kb-change-text'));
  }
  const expand = button('展开', null, () => {
    const open = tr.classList.toggle('kb-values-open');
    expand.textContent = open ? '收起' : '展开';
    expand.setAttribute('aria-expanded', String(open));
    expand.setAttribute('aria-label', `${expand.textContent} ${name} 的样例`);
  });
  expand.setAttribute('aria-label', `展开 ${name} 的样例`);
  expand.setAttribute('aria-expanded', 'false');
  field.append(expand);
}

function displayRow(grid, row, rolledBack) {
  const { before, after, columns, keys } = row;
  const values = columns.map((name, i) => [name, before?.[i], after?.[i]]);
  renderTable(grid, ['字段', '执行前', rolledBack ? '回滚前' : '执行后'], values, { kind:'sample' });
  const rows = grid.querySelectorAll('tbody tr');
  let changed = 0;
  rows.forEach((tr, i) => {
    const [field, left, right] = tr.cells;
    field.textContent = field.title = columns[i];
    if (keys.includes(columns[i])) {
      field.append(element('span', '主键', 'kb-key-tag'));
      field.title += ' · 主键';
    }
    if (!before || !after) {
      const empty = before ? right : left;
      if (i === 0) {
        empty.title = '未配对';
        empty.replaceChildren(element('span', empty.title));
        empty.rowSpan = rows.length;
        empty.classList.add('kb-no-row');
      } else empty.remove();
    } else if (row.changed?.includes(columns[i]) || left.textContent !== right.textContent) {
      changed++;
      tr.classList.add('kb-value-changed');
      if (left.textContent === right.textContent) {
        const flag = element('span', '内容不同', 'kb-value-tag');
        flag.title = '样例显示相同，副本中的完整值不同';
        field.append(flag);
      } else field.append(element('span', '有变化', 'kb-sr-only'));
    }
    collapseLongValues(tr, field, !before ? [right] : !after ? [left] : [left, right], columns[i]);
  });
  return changed;
}

export function renderChanges(node, { changeSample: sample, rolledBack }) {
  if (sample === undefined) return;
  if (!sample || !sample.rows.length) {
    node.append(element('small', !sample
      ? '未能读取前后样例，仍可核对写入统计。'
      : '执行前后没有可对照的行版本。中途写入仍计入统计。'));
    return;
  }
  const { rows, total } = sample;
  const details = element('details', null, 'kb-row-changes');
  const count = rows.length === total ? String(total) : `${rows.length} / ${total.toLocaleString()}`;
  const title = element('summary', `副本数据对照 · ${count} 组样例`);
  const bar = element('div', null, 'kb-row kb-change-bar');
  const table = element('bdi', null, 'kb-grow kb-ellipsis');
  const side = element('span', null, 'kb-change-side');
  const controls = element('div', null, 'kb-row kb-change-nav');
  const index = element('span');
  const grid = element('div', null, 'kb-grid');
  const note = element('small');
  grid.tabIndex = 0;
  grid.setAttribute('role', 'region');
  const previous = button('', 'ChevronLeft', () => show(current - 1));
  const next = button('', 'ChevronRight', () => show(current + 1));
  previous.title = '上一组样例';
  next.title = '下一组样例';
  for (const action of [previous, next]) action.setAttribute('aria-label', action.title);
  controls.append(previous, index, next);
  controls.hidden = rows.length === 1;
  bar.append(icon('Table2'), table, side, controls);
  details.append(title, bar, grid, note);
  let current = 0;
  function show(position) {
    if (position < 0 || position >= rows.length) return;
    current = position;
    const row = rows[current];
    const paired = row.before && row.after;
    const kind = paired ? '同主键' : row.before ? '仅执行前' : rolledBack ? '仅回滚前' : '仅执行后';
    const changed = displayRow(grid, row, rolledBack);
    table.textContent = table.title = row.table;
    side.textContent = paired && changed ? `${kind} · ${changed} 列有变化` : kind;
    side.dataset.side = paired ? 'pair' : row.before ? 'before' : 'after';
    index.textContent = `${current + 1} / ${rows.length}`;
    grid.setAttribute('aria-label', `${row.table} 的前后对照，第 ${current + 1} 组，共 ${rows.length} 组`);
    // Keep the clicked control focused at either end of the list.
    previous.setAttribute('aria-disabled', String(current === 0));
    next.setAttribute('aria-disabled', String(current === rows.length - 1));
    grid.scrollTop = grid.scrollLeft = 0;
    const hints = [rolledBack ? '对照整个脚本回滚前的状态。' : '对照整批执行前后的状态。'];
    if (!paired) hints.push('未按主键配对的记录分开展示。');
    else if (!changed) hints.push('所示字段的值相同，仍可能发生过写入。');
    if (grid.querySelector('.kb-value-tag')) hints.push('样例相同但完整值不同的字段已标记。');
    if (row.columns.length < row.columnCount) hints.push(`显示 ${row.columns.length} / ${row.columnCount} 列。`);
    if (row.clipped) hints.push('长文本保留前 160 个字符。');
    if ([row.before, row.after].some(values => values?.some(v => v?.binaryBytes != null))) hints.push('二进制仅显示长度。');
    note.textContent = hints.join(' ');
  }
  details.addEventListener('keydown', event => {
    if (event.target === title || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        rows.length < 2 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    show(current + (event.key === 'ArrowLeft' ? -1 : 1));
  });
  details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block:'nearest' }); });
  node.append(details);
  show(0);
  details.open = true;
}
