import { characterCount, postgresErrorRange } from '../sql-position.js';
import { button, element } from './dialog.js';
import { columnChoices, localRepair, normalizePatch, validatePatch } from './repair.js';

// The server saw the normalized draft, not the full original batch or
// textarea whitespace. A trailing semicolon may have been synthesized.
export function repairProblem(original, raw, error, objects, context) {
  if (context?.dialect !== 'postgres' || typeof error?.message !== 'string') return null;
  const sql = normalizePatch(original, raw);
  const range = postgresErrorRange(sql, error.sqlOffset, 0, error.message);
  if (!range) return null;
  const offset = range.from;
  const start = raw.length - raw.trimStart().length;
  const end = raw.trimEnd().length;
  const from = Math.min(end, start + range.from);
  const to = Math.min(end, start + range.to);
  const prefix = raw.slice(0, from);
  const line = prefix.split('\n').length;
  const column = characterCount(prefix.slice(prefix.lastIndexOf('\n') + 1)) + 1;

  const fixes = [];
  const options = columnChoices(sql, error.message, objects, context, offset);
  const spelling = localRepair(sql, error.message, objects, context, offset);
  if (spelling) options.push(spelling);
  for (const fix of options) {
    // Do not offer a general rewrite while pointing at just one token.
    const left = sql.slice(0, range.from), right = sql.slice(range.to);
    if (!fix.sql.startsWith(left) || !fix.sql.endsWith(right)) continue;
    const replacement = fix.sql.slice(left.length, fix.sql.length - right.length);
    if (!replacement || replacement.length > 256 || from === to) continue;
    try {
      validatePatch(original, fix.sql, false, undefined, context);
      const value = prefix + replacement + raw.slice(to);
      if (normalizePatch(original, value) === fix.sql) fixes.push({ ...fix, value, replacement });
    } catch { /* Keep the position even when a suggestion breaks a guard. */ }
  }
  return { from, to, line, column, fixes };
}

// Measure using the same wrapping, tabs and font as the textarea. A line
// count multiplied by line-height is insufficient for long wrapped SQL.
export function selectProblem(draft, { from, to }) {
  const mirror = element('pre', null, 'selectable-text');
  mirror.setAttribute('aria-hidden', 'true');
  Object.assign(mirror.style, {
    position:'absolute', visibility:'hidden', pointerEvents:'none', overflow:'hidden',
    top:'0', left:'0', height:'auto', width:draft.clientWidth + 'px',
  });
  const marker = element('span', draft.value.slice(from, to) || '\u200b');
  mirror.append(draft.value.slice(0, from), marker, draft.value.slice(to));
  draft.parentElement.append(mirror);
  const box = marker.getBoundingClientRect();
  const top = box.top - mirror.getBoundingClientRect().top;
  mirror.remove();
  draft.focus({ preventScroll:true });
  draft.setSelectionRange(from, to);
  draft.scrollTop = Math.max(0, top - (draft.clientHeight - box.height) / 2);
  draft.scrollIntoView({ block:'nearest' });
}

export function problemActions(host, problem, locate, use) {
  const actions = element('div', null, 'kb-row kb-draft-actions');
  const jump = button(`定位草稿 · 第 ${problem.line} 行，第 ${problem.column} 列`, 'LocateFixed', locate);
  jump.dataset.draftLocation = '';
  actions.append(jump, element('span', null, 'kb-spacer'));
  if (problem.fixes.length) actions.append(element('small', '本地建议'));
  for (const fix of problem.fixes) {
    const apply = button('', null, () => use(fix), 'secondary-btn');
    apply.dataset.draftFix = '';
    const text = element('code', fix.replacement);
    text.dir = 'ltr';
    apply.append('改为 ', text);
    apply.title = fix.reason;
    apply.setAttribute('aria-label', '改为 ' + fix.replacement);
    actions.append(apply);
  }
  host.append(actions);
}
