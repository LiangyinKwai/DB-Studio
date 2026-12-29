import {
  createElement, Sparkles, Settings2, ArrowRight, FileSpreadsheet, Database, Container,
  ShieldCheck, CircleCheck, CircleAlert, X, WandSparkles, LoaderCircle,
  GitCompareArrows, Undo2, Check, LockKeyhole, Eye, Table2, FlaskConical,
  ChevronRight, Unplug, RotateCcw, FileCode2, ScanEye, ListFilter,
} from 'lucide';

const icons = {
  Sparkles, Settings2, ArrowRight, FileSpreadsheet, Database, Container, ShieldCheck, CircleCheck,
  CircleAlert, X, WandSparkles, LoaderCircle, GitCompareArrows, Undo2, Check, LockKeyhole,
  Eye, Table2, FlaskConical, ChevronRight, Unplug, RotateCcw, FileCode2, ScanEye, ListFilter,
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
  find('.kb-title p').textContent = subtitle;
  fillIcons(dialog);
  let preventClose = false;
  dialog.querySelectorAll('[data-close]').forEach(control => control.addEventListener('click', () => {
    if (!preventClose) dialog.close();
  }));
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

export function renderTable(host, columns, rows, { numbers = false, limit = 500, start = 1 } = {}) {
  const grid = element('table');
  const head = grid.createTHead().insertRow();
  if (numbers) head.append(element('th', '#', 'kb-num'));
  for (const column of columns) {
    const th = element('th', column);
    th.title = column;
    head.append(th);
  }
  const tbody = grid.createTBody();
  rows.forEach((row, index) => {
    const tr = tbody.insertRow();
    if (numbers) tr.insertCell().append(element('span', String(index + start), 'kb-num'));
    row.forEach(value => {
      const text = value === null ? 'NULL' : value === undefined ? 'DEFAULT' :
        typeof value === 'object' ? JSON.stringify(value) : String(value);
      const cell = tr.insertCell();
      if (value == null) cell.classList.add('kb-empty');
      cell.textContent = text.length <= limit ? text : text.slice(0, limit) + '…';
      cell.title = cell.textContent;
    });
  });
  host.replaceChildren(grid);
}
