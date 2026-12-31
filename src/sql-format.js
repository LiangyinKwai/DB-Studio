import { isolateHistory } from '@codemirror/commands';
import { runLocalTask } from './local-worker.js';

async function formatSql(text, driver, signal) {
  const language = ({ mysql:'mysql', mariadb:'mariadb', sqlite:'sqlite' })[driver] || 'postgresql';
  const options = { language, keywordCase:'upper', tabWidth:2 };
  if (text.length >= 4096) {
    const result = await runLocalTask('sql-format-worker.js', { text, options }, signal,
      'SQL 格式化中断，请分段处理', '无法接收格式化结果');
    if (result !== null) return result;
  }
  const { format } = await import('sql-formatter');
  if (signal.aborted) throw signal.reason;
  return format(text, options);
}

// Formatting changes whitespace and keyword case. Keep the cursor at the
// same character instead of letting a whole-document change send it to 0.
function formattedCursor(source, result, cursor) {
  if (cursor === 0) return 0;
  if (cursor === source.length) return result.length;
  let next = 0;
  for (let i = 0; i < cursor && next < result.length; i++) {
    if (/\s/u.test(source[i])) continue;
    while (next < result.length && /\s/u.test(result[next])) next++;
    if (next < result.length) next++;
  }
  if (/\s/u.test(source[cursor - 1])) {
    while (next < result.length && /\s/u.test(result[next])) next++;
  }
  return next;
}

// A result belongs to one immutable CodeMirror document on one tab.
// Editing, closing or changing tabs while the module loads cancels it.
export function createSqlFormatter({ button, editor, activeTab, driverForTab, notify }) {
  let job;
  let previousTitle;
  function sync() {
    const tab = activeTab();
    const view = editor();
    const driver = tab && driverForTab(tab);
    const unavailable = !tab || !view || tab.browse || tab.structureOnly || tab.console || driver === 'redis';
    if (job && (unavailable || job.tab !== tab || job.view !== view || job.doc !== view.state.doc ||
      !job.selection.eq(view.state.selection) || job.connection !== tab.connectionId || job.driver !== driver)) cancel();
    const disabled = Boolean(unavailable || !view.state.doc.length);
    if (disabled !== button.disabled) button.disabled = disabled;
    const title = driver === 'redis' ? 'Redis 命令不使用 SQL 格式化' :
      job ? '停止格式化，保留原文' :
      !unavailable && !view.state.selection.main.empty ? '格式化选中的 SQL' : '格式化 SQL';
    if (previousTitle === title) return;
    previousTitle = button.title = title;
    const label = job ? '停止格式化' : '格式化';
    const caption = button.querySelector?.("span") || button;
    if (caption.textContent !== label) caption.textContent = label;
    button.setAttribute("aria-label", button.title);
    button.setAttribute('aria-busy', String(Boolean(job)));
  }
  function cancel() {
    job?.controller.abort();
    job = null;
  }
  async function toggle() {
    if (job) { cancel(); sync(); return; }
    sync();
    const tab = activeTab(), view = editor();
    if (!tab || !view || button.disabled) return;
    const { doc, selection } = view.state;
    const { from, to, empty, anchor, head } = selection.main;
    const text = empty ? doc.toString() : view.state.sliceDoc(from, to);
    if (!text.trim()) {
      notify(empty ? '请先输入 SQL' : '选区内没有 SQL');
      return;
    }
    const controller = new AbortController();
    const driver = driverForTab(tab);
    if (driver === 'redis') return;
    job = { tab, view, connection:tab.connectionId, driver, doc, selection, controller };
    sync();
    try {
      const result = await formatSql(empty ? text : text.trim(), driver, controller.signal);
      sync();
      if (controller.signal.aborted) return;
      job = null;
      // Keep surrounding separators and the direction of the selection.
      // Run Selected must never silently become Run All after formatting.
      const insert = empty ? result : text.slice(0, text.length - text.trimStart().length)
        + result + text.slice(text.trimEnd().length);
      if (text !== insert) {
        const end = from + insert.length;
        view.dispatch({
          changes: { from: empty ? 0 : from, to: empty ? doc.length : to, insert },
          selection: empty ? { anchor: formattedCursor(text, insert, head) }
            : anchor < head ? { anchor: from, head: end } : { anchor: end, head: from },
          annotations: isolateHistory.of('full'),
          scrollIntoView: true,
        });
      }
      notify(empty ? 'SQL 已格式化' : '已格式化选中的 SQL');
    } catch (error) {
      if (!controller.signal.aborted) notify(`格式化失败：${error?.message || String(error)}`, 'error');
    } finally {
      if (job?.controller === controller) job = null;
      sync();
    }
  }
  button.addEventListener('click', toggle);
  return { sync };
}
