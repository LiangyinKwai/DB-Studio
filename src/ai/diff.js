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
      if (value) line.append(changed ? element(marker, value) : css ? element('span', value, css) : value);
    });
    at = end;
  }
  host.replaceChildren(fragment);
}

export function renderDiff(before, after, original, patch, dialect = 'sqlite') {
  const diff = Math.max(original.length, patch.length) <= 32000
    ? diffWordsWithSpace(original, patch, { timeout: 60, maxEditLength: 1000 }) : undefined;
  const lines = Math.max(...[original, patch].map(text => text.split('\n').reduce((n, row) => n + Math.max(1, Math.ceil(row.length / 48)), 0)));
  before.closest('.kb-comparison').style.setProperty('--kb-code-height', `${Math.min(10, Math.max(4, lines + 1)) * 23 + 28}px`);
  if (!diff) {
    before.textContent = original;
    after.textContent = patch;
    return false;
  }
  const minus = [], plus = [];
  let from = 0, to = 0;
  for (const { value, added, removed } of diff) {
    if (removed) minus.push({ from, to: from + value.length });
    if (added) plus.push({ from: to, to: to + value.length });
    if (!added) from += value.length;
    if (!removed) to += value.length;
  }
  renderCode(before, original, minus, 'del', dialect);
  renderCode(after, patch, plus, 'ins', dialect);
  return true;
}
