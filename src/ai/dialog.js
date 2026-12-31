import {
  createElement, ArrowRightLeft, Send, MessageSquareText, Settings2, ArrowRight, FileSpreadsheet, Database, Container,
  ShieldCheck, CircleCheck, CircleAlert, X, Wrench, LoaderCircle, Clock3,
  GitCompareArrows, Undo2, Check, LockKeyhole, Eye, Table2, FlaskConical,
  ChevronLeft, ChevronRight, LocateFixed, Unplug, RotateCcw, FileCode2, ScanEye, ListFilter,
} from 'lucide';

const icons = {
  ArrowRightLeft, Send, MessageSquareText, Settings2, ArrowRight, FileSpreadsheet, Database, Container, ShieldCheck, CircleCheck,
  CircleAlert, X, Wrench, LoaderCircle, Clock3, GitCompareArrows, Undo2, Check, LockKeyhole,
  Eye, Table2, FlaskConical, ChevronLeft, ChevronRight, LocateFixed, Unplug, RotateCcw, FileCode2, ScanEye, ListFilter,
};

export function icon(name, size = 15) {
  return createElement(icons[name], {
    width: size, height: size, 'aria-hidden': true, 'stroke-width': 1.8,
    class: 'kb-icon' + (name === 'LoaderCircle' ? ' kb-spinner' : ''),
  });
}

export function fillIcons(root) {
  root.querySelectorAll('[data-kb-icon]').forEach(node =>
    node.replaceWith(icon(node.dataset.kbIcon, Number(node.dataset.size || 15))));
}

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function button(label, symbol, action, className = 'kb-link') {
  const node = element('button', label, className);
  node.type = 'button';
  if (symbol) node.prepend(icon(symbol));
  node.addEventListener('click', action);
  return node;
}

export function status(node, text, tone = '') {
  node.dataset.tone = tone;
  node.hidden = !text;
  const glyph = { error: 'CircleAlert', warning: 'CircleAlert', success: 'CircleCheck', pending: 'LoaderCircle' }[tone];
  node.replaceChildren();
  if (glyph) node.append(icon(glyph));
  if (text) node.append(element('span', text, 'selectable-text'));
}

export const message = error => error?.message || String(error || '操作失败');
let sequence = 0;
export const requestId = () => `kb-ai-${Date.now()}-${++sequence}`;

// Only static application markup enters these templates. All model and file
// content goes through textContent/value, including in native title attributes.
export function modal({ className, title, subtitle, symbol, body, actions }) {
  const dialog = element('dialog', null, `kb-dialog ${className}`);
  const titleId = `kb-title-${++sequence}`;
  dialog.setAttribute('aria-labelledby', titleId);
  if (subtitle) dialog.setAttribute('aria-describedby', `${titleId}-description`);
  dialog.innerHTML = `<div class="kb-shell">
    <header class="kb-header">
      <div class="kb-symbol"></div>
      <div class="kb-title"><h2 id="${titleId}"></h2><p></p></div>
      <div class="kb-head-actions"></div>
      <button class="icon-btn kb-close" type="button" data-close aria-label="关闭" title="关闭（Esc）"><i data-kb-icon="X" data-size="18"></i></button>
    </header>
    <div class="kb-body">${body}</div>
    <footer class="kb-footer">${actions}</footer>
  </div>`;
  const find = selector => dialog.querySelector(selector);
  find('.kb-symbol').append(icon(symbol, 20));
  find('h2').textContent = title;
  find('.kb-title p').id = `${titleId}-description`;
  find('.kb-title p').textContent = subtitle;
  find('.kb-title p').title = subtitle;
  fillIcons(dialog);
  let preventClose = false;
  dialog.querySelectorAll('[data-close]').forEach(control => control.addEventListener('click', () => {
    if (!preventClose) dialog.close();
  }));
  // Native search inputs differ across WebKit and Chromium. Consume the
  // first Esc in a populated filter before it can close the parent sheet.
  dialog.addEventListener('keydown', event => {
    const input = event.target;
    if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.keyCode === 229 ||
        !input.matches('input[type=search]:not(.app-select-search)') || input.closest('dialog') !== dialog) return;
    if (!input.value && !event.repeat) return;
    event.preventDefault();
    if (event.repeat) return;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles:true }));
  });
  dialog.addEventListener('cancel', event => { if (preventClose) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  function lock(value) {
    preventClose = value;
    dialog.querySelectorAll('[data-close]').forEach(node => { node.disabled = value; });
  }
  function show() {
    document.body.append(dialog);
    dialog.showModal();
  }
  return { dialog, find, show, lock };
}

// Keep SQL NULL and DEFAULT distinct from file text, including enum labels.
// Clip before quoting so a large cell never produces a second large string.
export function tableValue(value, { kind = 'plain', limit = 500 } = {}) {
  if (value === null) return 'NULL';
  if (value === undefined) return 'DEFAULT';
  if (kind === 'sample' && Number.isSafeInteger(value?.binaryBytes)) return `BLOB · ${value.binaryBytes} B`;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  let end = Math.min(limit, text.length);
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
  let prefix = text.slice(0, end);
  if (typeof value === 'string' && kind !== 'plain' &&
      (/^(?:NULL|DEFAULT|空字符串|默认值)?$/i.test(prefix) || /^"|^\s|\s$|^BLOB · /.test(prefix) ||
       (kind === 'sample' && /[\n\r\t]/.test(prefix)))) prefix = JSON.stringify(prefix);
  return prefix + (end === text.length ? '' : '…');
}

export function renderTable(host, columns, rows, { numbers = false, limit, start = 1, kind } = {}) {
  const grid = element('table');
  const head = grid.createTHead().insertRow();
  if (numbers) head.append(element('th', '#', 'kb-num'));
  for (const column of columns) {
    const th = element('th', column);
    th.scope = 'col';
    th.title = column;
    head.append(th);
  }
  const tbody = grid.createTBody();
  rows.forEach((row, index) => {
    const tr = tbody.insertRow();
    if (numbers) tr.insertCell().append(element('span', String(index + start), 'kb-num'));
    row.forEach(value => {
      const cell = tr.insertCell();
      if (value == null || (kind === 'sample' && typeof value === 'object')) cell.classList.add('kb-empty');
      cell.textContent = tableValue(value, { kind, limit });
      cell.title = value === null ? 'SQL NULL' : value === undefined ? '使用默认值' : cell.textContent;
    });
  });
  host.replaceChildren(grid);
}

// One-based navigation shared by local record and field reviews. A
// boundary button remains focusable for keyboard and screen-reader users.
export function reviewPager(host, { previous, jump, next }, go) {
  let page = 1, pages = 1;
  const input = element('input');
  input.type = 'number';
  input.min = input.step = '1';
  input.setAttribute('aria-label', jump);
  const count = element('span');
  function select(value) {
    if (Number.isInteger(value) && value > 0 && value <= pages && value !== page) go(value);
    input.value = page;
  }
  const prev = button('', 'ChevronLeft', () => select(page - 1));
  const following = button('', 'ChevronRight', () => select(page + 1));
  prev.title = previous;
  following.title = next;
  prev.dataset.prev = following.dataset.next = '';
  prev.setAttribute('aria-label', previous);
  following.setAttribute('aria-label', next);
  input.addEventListener('change', () => select(input.valueAsNumber));
  input.addEventListener('keydown', event => {
    if (!event.isComposing && event.keyCode !== 229 && event.key === 'Enter') {
      event.preventDefault();
      select(input.valueAsNumber);
      input.select();
    }
  });
  host.append(prev, input, count, following);
  return (index, total) => {
    page = index;
    pages = total;
    host.hidden = pages <= 1;
    prev.setAttribute('aria-disabled', String(index === 1));
    following.setAttribute('aria-disabled', String(index === pages));
    input.value = index;
    input.max = pages;
    count.textContent = `/ ${pages.toLocaleString()}`;
  };
}
