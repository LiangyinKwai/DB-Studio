import { button, renderTable } from './dialog.js';

const recordPage = 10;
const issuePage = 50;
const format = n => n.toLocaleString();

// Use source coordinates even when a horizontal jump or page change removes
// the current TD from the DOM. Records start at one, source columns at zero.
export function movePreviewCell({ row, column }, key, records, columns, edge = false) {
  if (!records || !columns) return null;
  switch (key) {
    case 'ArrowUp': row = edge ? 1 : row - 1; break;
    case 'ArrowDown': row = edge ? records : row + 1; break;
    case 'ArrowLeft': column = edge ? 0 : column - 1; break;
    case 'ArrowRight': column = edge ? columns - 1 : column + 1; break;
    case 'Home': column = 0; if (edge) row = 1; break;
    case 'End': column = columns - 1; if (edge) row = records; break;
    case 'PageUp': row -= recordPage; break;
    case 'PageDown': row += recordPage; break;
    default: return null;
  }
  return {
    row: Math.max(1, Math.min(records, row)),
    column: Math.max(0, Math.min(columns - 1, column)),
  };
}

// Use structured fields only. Server messages may contain individual values
// and must never produce one menu option per failed record.
export function issueGroups(items) {
  const groups = new Map();
  for (const item of items) {
    const columns = item.columns || [];
    const code = item.code || '';
    const key = JSON.stringify([columns, code]);
    let group = groups.get(key);
    if (!group) {
      const hint = code && item.message?.split('（' + code + '）', 1)[0];
      const category = hint && hint.length < 24 && item.message.includes('（' + code + '）') ? hint : code;
      const label = [columns.join('、'), category].filter(Boolean).join(' · ') || '其他问题';
      group = { label, records: [] };
      groups.set(key, group);
    }
    group.records.push(item);
  }
  return [...groups.values()].sort((a, b) => b.records.length - a.records.length);
}

// Render a bounded window even for a 10,000-row source. All row numbers refer
// to original data records, never physical lines in a CSV with embedded LF.
function pager(host, label, go) {
  const step = direction => event => {
    if (event.currentTarget.getAttribute('aria-disabled') !== 'true') go(direction);
  };
  const prev = button('', 'ChevronLeft', step(-1));
  const next = button('', 'ChevronRight', step(1));
  prev.title = '上一页' + label;
  next.title = '下一页' + label;
  for (const control of [prev, next]) control.setAttribute('aria-label', control.title);
  host.append(prev, next);
  return (offset, count, size) => {
    host.hidden = size <= count;
    // Keep keyboard focus on the page trigger at either boundary.
    prev.setAttribute('aria-disabled', String(offset === 0));
    next.setAttribute('aria-disabled', String(offset + count >= size));
  };
}

export function createRecordReview(find, { edit, changed, review, canEdit, locateField }) {
  const preview = find('.data-import-preview'), range = find('[data-range]');
  const problems = find('.kb-issues .kb-grid'), heading = find('.kb-issues strong');
  const filter = find('[data-issue-filter]'), download = find('[data-download]');
  let groups = [], visible = [];
  const back = find('[data-back-to-issues]'), jump = find('[data-row-jump]');
  const jumpError = find('[data-jump-error]');
  const locateButton = find('[data-locate-field]');
  const editButton = find('[data-edit-cell]'), revisions = find('[data-revisions]');
  const undo = find('[data-undo-cell]'), redo = find('[data-redo-cell]'), nextChange = find('[data-next-cell]');
  const compare = find('[data-compare-cells]');
  const recheck = find('.kb-recheck'), staleNote = recheck.textContent;
  let draft, active, invalidCell, stale = false, imported = false;
  let data, offset = 0, firstIssue = 0, sourceLink, conflicts = [], mapping = [];
  const rows = pager(find('[data-record-pages]'), '数据', direction => show(offset + recordPage * direction));
  const pages = pager(find('[data-issue-pages]'), '问题', direction => list(firstIssue + issuePage * direction));

  function sync() {
    const enabled = draft && canEdit();
    locateButton.disabled = editButton.disabled = !enabled || !active;
    undo.disabled = !enabled || !draft.canUndo;
    redo.disabled = !enabled || !draft.canRedo;
    undo.title = draft?.undoCount > 1 ? `一次撤销上次的 ${format(draft.undoCount)} 条修正` : '撤销上次修正';
    redo.title = draft?.redoCount > 1 ? `一次重做 ${format(draft.redoCount)} 条修正` : '重做修正';
    compare.disabled = nextChange.disabled = !enabled || !draft.size;
    revisions.hidden = !draft || (!draft.size && !draft.canRedo);
    if (!revisions.hidden) {
      find('[data-revision-count]').textContent = draft.size ?
        `已修正 ${format(draft.size)} 个值 · 仅本次导入有效` : '已还原全部文件原值';
    }
  }

  function select(cell, focus = false) {
    const td = preview.querySelector('tbody')?.rows[cell.row - offset - 1]?.cells[cell.column + 1];
    if (!td) return;
    active = cell;
    const last = preview.querySelector('.kb-current-cell');
    if (last) {
      last.classList.remove('kb-current-cell');
      last.removeAttribute('aria-current');
      last.tabIndex = -1;
    }
    preview.tabIndex = -1;
    const head = preview.querySelector('thead tr');
    head.querySelector('.kb-current-heading')?.classList.remove('kb-current-heading');
    head.cells[cell.column + 1].classList.add('kb-current-heading');
    td.classList.add('kb-current-cell');
    td.setAttribute('aria-current', 'true');
    td.tabIndex = 0;
    editButton.title = `修正第 ${format(cell.row)} 条 · ${data.columns[cell.column]}（Enter 或 F2）`;
    locateButton.title = `定位「${data.columns[cell.column]}」的字段映射（Alt + ↑）`;
    locateButton.disabled = editButton.disabled = !canEdit();
    if (focus) {
      td.focus({ preventScroll: true });
      td.scrollIntoView({ block:'nearest', inline:'nearest' });
    }
  }

  function reveal(cell) {
    const start = Math.floor((cell.row - 1) / recordPage) * recordPage;
    if (start !== offset) show(start);
    select(cell, true);
  }

  function openCell() {
    if (active && canEdit()) edit(active);
  }
  function locateActive() {
    if (active && canEdit()) locateField(active.column);
  }
  locateButton.addEventListener('click', locateActive);
  editButton.addEventListener('click', openCell);
  compare.addEventListener('click', () => { if (canEdit()) review(reveal); });
  undo.addEventListener('click', () => { if (canEdit()) changed(draft.undo()); });
  redo.addEventListener('click', () => { if (canEdit()) changed(draft.redo()); });
  nextChange.addEventListener('click', () => {
    if (!draft?.size) return;
    const cells = draft.cells;
    const at = cells.findIndex(c => c.row === active?.row && c.column === active?.column);
    reveal(cells[(at + 1) % cells.length]);
  });
  function clicked(event) {
    const td = event.target.closest('td');
    if (!td?.cellIndex || !canEdit()) return;
    select({ row: offset + td.parentElement.sectionRowIndex + 1, column: td.cellIndex - 1 });
    if (window.getSelection()?.isCollapsed) td.focus({ preventScroll: true });
    if (event.type === 'dblclick') openCell();
  }
  preview.addEventListener('click', clicked);
  preview.addEventListener('dblclick', clicked);
  preview.addEventListener('keydown', event => {
    if (!data || !canEdit() || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    const edge = event.metaKey || event.ctrlKey;
    if (event.altKey) {
      if (!edge && event.key === 'ArrowUp' && active) { event.preventDefault(); locateActive(); }
      return;
    }
    if (!edge && (event.key === 'Enter' || event.key === 'F2')) {
      event.preventDefault();
      if (event.repeat) return;
      if (!active) select({ row: offset + 1, column: 0 });
      openCell();
      return;
    }
    const next = movePreviewCell(active || { row: offset + 1, column: 0 },
      event.key, data.rows.length, data.columns.length, edge);
    if (!next) return;
    event.preventDefault();
    reveal(next);
  });

  function show(start = 0, selected) {
    if (!data?.rows.length) return;
    const size = data.rows.length;
    offset = Math.max(0, Math.min(start, Math.floor((size - 1) / recordPage) * recordPage));
    const end = Math.min(offset + recordPage, size);
    rows(offset, recordPage, size);
    jump.hidden = size <= recordPage;
    jump.value = '';
    jump.setCustomValidity('');
    jump.placeholder = '跳至第几条';
    range.textContent = size <= recordPage ? `全部 ${size} 行` : `${format(offset + 1)}–${format(end)} / ${format(size)} 行`;
    renderTable(preview, data.columns, data.rows.slice(offset, end), { numbers: true, start: offset + 1, kind: 'import' });
    preview.tabIndex = 0;
    const table = preview.querySelector('table');
    table.setAttribute('aria-rowcount', String(size + 1));
    for (const tr of table.tBodies[0].rows) tr.setAttribute('aria-rowindex', String(offset + tr.sectionRowIndex + 2));
    if (data.sourceRows) {
      const label = preview.querySelector('th');
      label.classList.add('kb-origin');
      label.textContent = '本次 / 原序号';
      const numbers = preview.querySelectorAll('tbody .kb-num');
      numbers.forEach((number, index) => {
        const source = data.sourceRows[offset + index];
        number.textContent += ` / ${source}`;
        number.title = `原文件第 ${source} 条数据`;
      });
    }
    active = null;
    locateButton.disabled = editButton.disabled = true;
    locateButton.title = '先选择要核对的单元格';
    editButton.title = '先选择单元格，或双击直接修正';
    if (draft.size) {
      const rows = preview.querySelector('tbody').rows;
      for (let row = offset + 1; row <= end; row++) {
        for (let column = 0; column < data.columns.length; column++) {
          if (!draft.has({ row, column })) continue;
          const cell = rows[row - offset - 1].cells[column + 1];
          cell.classList.add('kb-edited-cell');
          cell.title = '已修正 · ' + cell.title;
        }
      }
    }
    preview.scrollTop = 0;
    if (!selected) return;
    const row = preview.querySelector('tbody').rows[selected.row - offset - 1];
    row.classList.add('kb-selected-record');
    let first;
    const indexes = selected.column != null ? [selected.column] :
      (selected.columns || []).map(target => mapping.indexOf(target));
    for (const index of indexes) {
      if (index < 0 || index >= data.columns.length) continue;
      const cell = row.cells[index + 1];
      cell.classList.add('kb-conflict-cell');
      first ||= cell;
    }
    select({ row: selected.row, column: first ? first.cellIndex - 1 : 0 });
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    (first || row).scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  function locate(item, link) {
    sourceLink = link;
    back.hidden = !link;
    show(Math.floor((item.row - 1) / recordPage) * recordPage, item);
  }

  jump.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || !data) return;
    event.preventDefault();
    const row = Number(jump.value);
    if (!Number.isSafeInteger(row) || row < 1 || row > data.rows.length) {
      jump.setCustomValidity(`请输入 1 到 ${format(data.rows.length)} 之间的数据序号`);
      jump.reportValidity();
      return;
    }
    locate(invalidCell?.row === row ? invalidCell : conflicts.find(issue => issue.row === row) || { row });
  });
  jump.addEventListener('input', () => jump.setCustomValidity(''));
  jumpError.addEventListener('click', () => {
    if (invalidCell) locate(invalidCell);
  });
  back.addEventListener('click', () => {
    if (sourceLink?.isConnected) {
      sourceLink.focus({ preventScroll: true });
      sourceLink.scrollIntoView({ block: 'center' });
    }
  });

  function list(start = 0) {
    firstIssue = start;
    const window = visible.slice(start, start + issuePage);
    const total = visible.length;
    pages(start, issuePage, total);
    const count = total > issuePage ? ` · ${format(start + 1)}–${format(start + window.length)}` : '';
    const label = total === conflicts.length ? `发现 ${format(total)} 条问题记录` :
      `筛选结果 ${format(total)} / ${format(conflicts.length)} 条`;
    const origin = imported ? '文件中的问题' : '上次检查';
    heading.textContent = stale ? `${origin} · ${format(total)} 条待复查${count}` : label + count;
    download.textContent = total === conflicts.length ? '导出问题行 JSON' : `导出全部 ${format(conflicts.length)} 条问题`;
    const columns = visible.some(item => item.columns?.length);
    const labels = columns ? ['数据序号', '目标字段', '原因'] : ['数据序号', '原因'];
    const cells = window.map(item => [item.row, ...(columns ? [item.columns?.join('、') || '—'] : []), item.message]);
    renderTable(problems, labels, cells);
    problems.scrollTop = 0;
    const body = problems.querySelector('tbody');
    window.forEach((item, index) => {
      const link = button(`第 ${format(item.row)} 条`, 'LocateFixed', () => locate(item, link));
      const source = data.sourceRows?.[item.row - 1];
      link.title = link.ariaLabel = source ? `定位本次第 ${item.row} 条，原文件第 ${source} 条` : `定位第 ${item.row} 条原始数据`;
      link.dataset.record = item.row;
      body.rows[index].cells[0].replaceChildren(link);
    });
    back.hidden = true;
    sourceLink = null;
  }

  filter.addEventListener('change', () => {
    visible = filter.value ? groups[Number(filter.value)].records : conflicts;
    list();
  });

  function clearIssues(keepLocations = false) {
    invalidCell = null;
    jumpError.hidden = true;
    stale = keepLocations && conflicts.length > 0;
    find('.kb-issues').classList.toggle('kb-stale-issues', stale);
    recheck.hidden = !stale;
    if (!stale) imported = false;
    recheck.textContent = imported
      ? '这些原因取自文件，仅供参考。点击序号定位本次数据，修正后请重新检查或试导入。'
      : staleNote;
    find('[data-issue-note]').hidden = stale;
    if (stale) {
      download.hidden = true;
      list(firstIssue);
      return;
    }
    visible = conflicts = [];
    groups = [];
    filter.hidden = true;
    filter.replaceChildren();
    mapping = [];
    sourceLink = null;
    back.hidden = true;
    problems.replaceChildren();
    preview.querySelectorAll('.kb-selected-record, .kb-conflict-cell').forEach(cell =>
      cell.classList.remove('kb-selected-record', 'kb-conflict-cell'));
  }

  return {
    reset(next) {
      draft = next;
      data = draft?.data;
      active = null;
      preview.replaceChildren();
      clearIssues();
      range.textContent = jump.value = '';
      jump.hidden = true;
      jump.setCustomValidity('');
      rows(0, recordPage, 0);
      if (next) show();
    },
    clearIssues,
    reveal,
    previewColumn(column) {
      if (canEdit()) reveal({ row: active?.row ?? offset + 1, column });
    },
    sync,
    get hasIssues() { return conflicts.length > 0; },
    refresh(cell) {
      show(Math.floor((cell.row - 1) / recordPage) * recordPage);
      select(cell, true);
      sync();
    },
    setInvalidCell(error, pending) {
      invalidCell = error && { row: error.row, column: error.column };
      jumpError.hidden = !invalidCell || Boolean(pending);
      if (!invalidCell) return;
      jumpError.title = `定位第 ${error.row} 条数据中的「${data.columns[error.column]}」`;
      jumpError.setAttribute('aria-label', jumpError.title);
    },
    setIssues(items, fields, { fromFile = false } = {}) {
      clearIssues();
      imported = fromFile;
      visible = conflicts = items;
      mapping = fields;
      if (!items.length) return;
      groups = issueGroups(items);
      if (groups.length > 1) {
        filter.replaceChildren(new Option('全部字段和原因', ''), ...groups.map(({label, records}, index) =>
          new Option(`${label}（${format(records.length)}）`, String(index))));
        filter.hidden = false;
      }
      if (fromFile) {
        firstIssue = 0;
        clearIssues(true);
      } else list();
    },
  };
}
