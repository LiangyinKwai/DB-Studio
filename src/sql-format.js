import { isolateHistory } from '@codemirror/commands';
import { runLocalTask } from './local-worker.js';

async function formatSql(text, driver, signal) {
  const language = ({ mysql:'mysql', sqlite:'sqlite' })[driver] || 'postgresql';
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

// A result belongs to one immutable CodeMirror document on one tab.
// Editing, closing or changing tabs while the module loads cancels it.
export function createSqlFormatter({ button, editor, activeTab, driverForTab, notify }) {
  let job;
  function sync() {
    const tab = activeTab();
    const driver = tab && driverForTab(tab);
    if (job && (job.tab !== tab || job.view !== editor() || job.doc !== editor()?.state.doc ||
      job.connection !== tab.connectionId || job.driver !== driver)) cancel();
    button.disabled = !tab || driver === 'redis';
    button.title = driver === 'redis' ? 'Redis 命令不使用 SQL 格式化' :
      job ? '停止格式化，保留原文' : '格式化 SQL';
    const label = job ? '停止格式化' : '格式化';
    if (button.textContent !== label) button.textContent = label;
    button.setAttribute('aria-busy', String(Boolean(job)));
  }
  function cancel() {
    job?.controller.abort();
    job = null;
  }
  async function toggle() {
    if (job) { cancel(); sync(); return; }
    const tab = activeTab(), view = editor();
    if (!tab || !view || button.disabled) return;
    const doc = view.state.doc;
    const text = doc.toString();
    if (!text.trim()) return;
    const controller = new AbortController();
    const driver = driverForTab(tab);
    if (driver === 'redis') return;
    job = { tab, view, connection:tab.connectionId, driver, doc, controller };
    sync();
    try {
      const result = await formatSql(text, driver, controller.signal);
      sync();
      if (controller.signal.aborted) return;
      job = null;
      if (text !== result) view.dispatch({
        changes:{ from:0, to:doc.length, insert:result },
        annotations:isolateHistory.of('full'),
      });
      notify('SQL 已格式化');
    } catch (error) {
      if (!controller.signal.aborted) notify(`格式化失败：${error?.message || String(error)}`, 'error');
    } finally {
      if (job?.controller === controller) job = null;
      sync();
    }
  }
  button.addEventListener('click', toggle);
  return { sync, documentChanged() { if (job) sync(); } };
}
