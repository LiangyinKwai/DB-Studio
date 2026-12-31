import { button, element, message, modal, requestId, status } from './dialog.js';
import { modelTarget, openAiSettings } from './settings.js';
import { selectableGroup } from './mapping-fields.js';
import { requestBytes, requestIssue } from './request-limits.js';
import { tablePicker } from './repair-tables.js';

// No request is sent on open, configuration save or field selection. Keep a
// snapshot of the exact reviewed payload, including user-provided aliases.
export function requestSuggestion({ ai, input, objects = [], identifiers, privacy, current }) {
  const mapping = input.task === 'mapping';
  const { dialog, find, show } = modal({
    className: 'ai-consent', title: mapping ? 'AI 建议映射' : 'AI 修复建议',
    subtitle: '核对发送范围', symbol: 'ScanEye',
    body: `<section class="kb-model">
        <div class="kb-grow"><strong data-name></strong><small data-url></small></div>
        <button type="button" class="secondary-btn" data-configure><i data-kb-icon="Settings2"></i>模型设置</button>
      </section>
      <div class="kb-note"><i data-kb-icon="ShieldCheck" data-size="17"></i><span data-privacy></span></div>
      <div data-content></div>`,
    actions: `<div data-status class="kb-status" role="status"></div>
      <details class="kb-payload"><summary>查看发送内容</summary><pre class="selectable-text" tabindex="0"></pre></details>
      <span class="kb-footnote">仅获取建议，模型没有数据库访问权限</span>
      <div class="kb-row">
        <button type="button" class="secondary-btn" data-close>取消</button>
        <button type="button" class="primary-btn" data-send disabled><i data-kb-icon="Send"></i>发送并获取建议</button>
      </div>`,
  });
  const content = find('[data-content]'), feedback = find('[data-status]'), send = find('[data-send]');
  const configure = find('[data-configure]'), details = find('details'), payloadView = find('pre');
  const name = find('[data-name]'), url = find('[data-url]');
  find('[data-privacy]').textContent = privacy;
  let read, groups, settings, pending, settingsError = '', result = null;
  if (mapping) {
    const searchable = Math.max(input.sources.length, input.targets.length) > 8;
    const sources = selectableGroup('文件列', input.sources, searchable);
    const targets = selectableGroup('目标列', input.targets, searchable);
    groups = { sources, targets };
    content.className = 'kb-field-groups';
    content.append(sources.group, targets.group);
    read = () => ({ task: 'mapping', sources: sources.read(), targets: targets.read() });
  } else {
    const picker = tablePicker(objects, identifiers, input);
    const preview = element('pre', input.sql, 'kb-masked selectable-text');
    preview.tabIndex = 0;
    content.className = 'kb-repair-scope';
    const diagnostic = element('div', null, 'kb-row kb-request-diagnostic');
    const hint = element('small');
    diagnostic.append(element('code', input.diagnostic), hint);
    content.append(element('strong', '脱敏后的失败语句'), preview, diagnostic, picker.section);
    read = () => {
      const { tables, spelling } = picker.read();
      hint.hidden = !spelling;
      hint.textContent = spelling ? `附带本地拼写候选 · ${spelling.before} → ${spelling.after}` : '';
      return { ...input, tables, ...(spelling ? { spelling } : {}) };
    };
  }
  function refresh() {
    const payload = read();
    payloadView.textContent = JSON.stringify(payload, null, 2);
    const bytes = requestBytes(payload);
    find('summary').textContent = `查看发送内容 · ${bytes.toLocaleString()} 字节`;
    const issue = requestIssue(payload, bytes);
    let problem = issue?.message;
    if (!problem && settings && !settings.config.enabled) problem = '请先在模型设置中启用 AI 建议';
    if (!problem && settings?.keyMode === 'session' && !settings.hasKey) problem = '会话密钥已清除，请重新填写或选择无密钥服务';
    send.disabled = Boolean(problem || !settings || pending);
    status(feedback, problem || settingsError, problem ? 'warning' : settingsError ? 'error' : '');
    if (issue?.side) {
      feedback.append(button('定位字段', 'LocateFixed', () => groups[issue.side].locate(issue.id)));
    }
    return payload;
  }
  content.addEventListener('input', refresh);
  function renderModel(data) {
    settingsError = '';
    settings = data;
    const { config } = settings;
    const target = modelTarget(config.endpoint);
    name.textContent = config.enabled ? config.model : 'AI 建议未启用';
    url.textContent = `${target.local ? '本机' : '远程'} · ${target.url || config.endpoint}`;
    name.title = name.textContent; url.title = url.textContent;
    refresh();
    if (data.warning && feedback.hidden) status(feedback, data.warning, 'warning');
  }
  configure.addEventListener('click', async () => {
    const updated = await openAiSettings(ai);
    if (dialog.open && updated) renderModel(updated);
  });
  function stop() {
    if (pending) void ai({ kind: 'cancel', id: pending }).catch(() => {});
    pending = null;
  }
  send.addEventListener('click', async () => {
    if (pending || !settings || !current()) {
      status(feedback, '原来的文件、语句或连接已改变，请关闭后重试', 'error');
      send.disabled = true;
      return;
    }
    const payload = refresh();
    if (send.disabled) return;
    pending = requestId();
    send.disabled = configure.disabled = true;
    content.inert = true;
    dialog.setAttribute('aria-busy', 'true');
    status(feedback, '正在获取建议，关闭窗口可停止请求…', 'pending');
    try {
      const value = await ai({ kind: 'suggest', id: pending, revision: settings.revision, input: payload });
      if (!dialog.open || !pending) return;
      if (!current()) throw Error('来源已改变，已忽略本次建议');
      result = { value, payload, model: settings.config.model };
      dialog.close();
    } catch (error) {
      if (dialog.open) status(feedback, message(error), 'error');
    } finally {
      pending = null;
      send.disabled = configure.disabled = content.inert = false;
      dialog.removeAttribute('aria-busy');
    }
  });
  const closed = new Promise(resolve => dialog.addEventListener('close', () => { stop(); resolve(result); }, { once: true }));
  refresh();
  show();
  name.textContent = '正在读取模型设置…';
  configure.disabled = true;
  ai({ kind: 'settings' }).then(data => {
    if (dialog.open) renderModel(data);
  }).catch(error => {
    if (!dialog.open) return;
    name.textContent = '未能读取模型设置';
    url.textContent = '打开模型设置可重试';
    settingsError = message(error);
    refresh();
  }).finally(() => { configure.disabled = false; });
  return closed;
}
