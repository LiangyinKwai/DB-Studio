import { sqlDialect } from '../database-drivers.js';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { diffWordsWithSpace } from 'diff';
import { element } from './dialog.js';

function renderCode(host, text, changes, marker, dialect) {
  const tokens = [];
  highlightTree(sqlDialect(dialect).language.parser.parse(text), classHighlighter, (from, to, css) => {
    tokens.push({ from, to, css });
  });
  // Intersect token and change spans without treating SQL as HTML. Line
  // numbers are CSS annotations so copying a query never includes the gutter.
  const fragment = document.createDocumentFragment();
  let line, number = 0, i = 0, j = 0;
  function newLine() {
    line = element('span', null, 'kb-code-line');
    line.dataset.line = String(++number);
    fragment.append(line);
  }
  newLine();
  for (let at = 0; at < text.length; ) {
    while (tokens[i]?.to <= at) i++;
    while (changes[j]?.to <= at) j++;
    const token = tokens[i], change = changes[j];
    const boundary = span => !span ? text.length : at < span.from ? span.from : span.to;
    const end = Math.min(boundary(token), boundary(change));
    const changed = change?.from <= at;
    const css = token?.from <= at ? token.css : '';
    text.slice(at, end).split('\n').forEach((value, index) => {
      if (index) newLine();
      if (!value) return;
      if (changed) {
        const mark = element(marker, value);
        mark.dataset.change = String(change.id);
        line.append(mark);
      } else line.append(css ? element('span', value, css) : value);
    });
    at = end;
  }
  host.replaceChildren(fragment);
}

// Adjacent removals and additions form one replacement. Keep an empty
// range on the opposite side of an insertion/deletion so navigation and
// selection remain aligned even when the two panes have different heights.
export function changeRanges(original, patch) {
  if (Math.max(original.length, patch.length) > 32000) return null;
  const diff = diffWordsWithSpace(original, patch, { timeout: 60, maxEditLength: 1000 });
  if (!diff) return null;
  const ranges = [];
  let left = 0, right = 0, leftLine = 1, rightLine = 1, active;
  for (const { value, added, removed } of diff) {
    if (!added && !removed) active = null;
    else if (!active) {
      const id = ranges.length;
      active = {
        before: { id, from: left, to: left, line: leftLine },
        after: { id, from: right, to: right, line: rightLine },
      };
      ranges.push(active);
    }
    const lines = value.split('\n').length - 1;
    if (!added) { left += value.length; leftLine += lines; }
    if (!removed) { right += value.length; rightLine += lines; }
    if (removed) active.before.to = left;
    if (added) active.after.to = right;
  }
  return ranges;
}

export function createDiffView(dialog) {
  const find = selector => dialog.querySelector(selector);
  const before = find('[data-before]'), after = find('[data-after]');
  const controls = find('[data-changes]');
  const prev = find('[data-prev-change]'), next = find('[data-next-change]');
  const label = find('[data-change-label]');
  let ranges = [], current = 0;

  // Scroll events from a programmatic jump must not undo the alignment.
  const automatic = new WeakMap();
  function scroll(pane, top) {
    pane.scrollTop = top;
    automatic.set(pane, pane.scrollTop);
  }
  for (const pane of [before, after]) {
    pane.addEventListener('scroll', () => {
      if (after.hidden || automatic.get(pane) === pane.scrollTop) return;
      automatic.delete(pane);
      const other = pane === before ? after : before;
      const range = pane.scrollHeight - pane.clientHeight;
      if (range > 0) scroll(other, pane.scrollTop / range * (other.scrollHeight - other.clientHeight));
    });
  }

  function reveal(pane, { id, line }) {
    pane.querySelector('.kb-change-line')?.classList.remove('kb-change-line');
    const target = pane.querySelector(`[data-change="${id}"]`) || pane.querySelector(`[data-line="${line}"]`);
    if (!target) return;
    if (ranges.length > 1) target.closest('.kb-code-line').classList.add('kb-change-line');
    const rect = target.getClientRects()[0];
    if (!rect) return;
    const offset = rect.top - pane.getBoundingClientRect().top;
    scroll(pane, pane.scrollTop + offset + (rect.height - pane.clientHeight) / 2);
  }

  function go(index) {
    if (!ranges.length || after.hidden) return;
    current = (index + ranges.length) % ranges.length;
    const range = ranges[current];
    label.textContent = ranges.length === 1 ? `差异 · 第 ${range.after.line} 行` : `差异 ${current + 1} / ${ranges.length}`;
    label.title = `定位差异 · 原语句第 ${range.before.line} 行，修复后第 ${range.after.line} 行`;
    reveal(before, range.before);
    reveal(after, range.after);
  }
  prev.addEventListener('click', () => go(current - 1));
  next.addEventListener('click', () => go(current + 1));
  label.addEventListener('click', () => go(current));
  dialog.addEventListener('keydown', event => {
    if (controls.hidden || event.key !== 'F7' || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    event.preventDefault();
    go(current + (event.shiftKey ? -1 : 1));
  });

  function render(original, patch, dialect) {
    const changes = changeRanges(original, patch);
    const lines = Math.max(...[original, patch].map(text => text.split('\n')
      .reduce((n, row) => n + Math.max(1, Math.ceil(row.length / 48)), 0)));
    before.closest('.kb-comparison').style.setProperty('--kb-code-height', `${Math.min(10, Math.max(4, lines + 1)) * 23 + 28}px`);
    ranges = changes || [];
    controls.hidden = !ranges.length;
    if (!changes) {
      before.textContent = original;
      after.textContent = patch;
      return false;
    }
    renderCode(before, original, changes.map(change => change.before), 'del', dialect);
    renderCode(after, patch, changes.map(change => change.after), 'ins', dialect);
    prev.hidden = next.hidden = changes.length < 2;
    if (changes.length === 1 && [before, after].every(pane => pane.scrollHeight <= pane.clientHeight)) controls.hidden = true;
    go(0);
    return true;
  }

  function edit(draft, original, selectChange) {
    controls.hidden = true;
    const range = ranges[current]?.after;
    const position = after.scrollTop;
    before.textContent = original;
    if (selectChange && range) {
      const prefix = draft.value.length - draft.value.trimStart().length;
      draft.setSelectionRange(prefix + range.from, prefix + range.to);
      draft.scrollTop = position;
    }
    ranges = [];
  }
  return { render, edit };
}
