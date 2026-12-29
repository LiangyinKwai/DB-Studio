import { button, element, icon, message, modal, requestId, status } from './dialog.js';
import { modelTarget, openAiSettings } from './settings.js';
import { typeLabel, targetKind } from './import.js';
import { localRepair, matchingTables } from './repair.js';

function selectableGroup(title, items) {
  const group = element('section', null, 'kb-field-group');
  const heading = element('div', null, 'kb-row');
  const count = element('strong');
  const fields = element('div', null, 'kb-field-list');
  const toggle = button('全选', null, () => {
    const select = !entries.every(entry => entry.check.checked);
    entries.forEach(({ check, alias }) => { check.checked = select; alias.disabled = !select; });
    group.dispatchEvent(new Event('input', { bubbles: true }));
  });
  heading.append(count, toggle);
  const entries = items.map(item => {
    const node = element('div', null, 'kb-field-item');
    const check = element('input');
    check.type = 'checkbox'; check.checked = true;
    check.setAttribute('aria-label', `包含${title} ${item.name}`);
    const alias = element('input');
    alias.type = 'text'; alias.value = item.name; alias.spellcheck = false;
    alias.autocomplete = 'off'; alias.maxLength = 512;
    alias.setAttribute('aria-label', `${title}发送名称 ${item.name}`);
    alias.title = `原字段 · ${item.name}`;
    check.addEventListener('input', () => { alias.disabled = !check.checked; });
    const kind = element('small', typeLabel[item.kind]);
    node.append(check, alias, kind);
    fields.append(node);
    return { check, alias, item };
  });
  group.append(heading, fields);
  return { group, read() {
    const chosen = entries.filter(entry => entry.check.checked);
    count.textContent = `${title} · ${chosen.length} / ${entries.length}`;
    toggle.textContent = chosen.length === entries.length ? '清空' : '全选';
    return chosen.map(({ item, alias }) => ({ ...item, name: alias.value.trim() }));
  } };
}

function tablePicker(objects, identifiers) {
  const section = element('section', null, 'kb-schema-picker');
  const head = element('div', null, 'kb-row');
  section.append(head);
  const tables = objects.filter(t => t.name && t.columns?.length && t.columns.length <= 512);
  const names = new Set(matchingTables(tables.map(table => table.name), identifiers));
  tables.sort((a, b) => Number(names.has(b.name)) - Number(names.has(a.name)));
  const chosen = new Set(tables.filter(t => names.has(t.name)).slice(0, 12));
  const title = element('strong');
  const clear = button('全部移除', null, () => {
    chosen.clear();
    render();
    section.dispatchEvent(new Event('input', { bubbles: true }));
  });
  head.append(title, clear);
  const search = element('input');
  search.type = 'search'; search.placeholder = '按名称查找表或视图'; search.autocomplete = 'off';
  search.setAttribute('aria-label', '查找可选表结构');
  const list = element('div', null, 'kb-table-list');
  function render() {
    const needle = search.value.trim().toLowerCase();
    list.replaceChildren();
    tables.filter(t => t.name.toLowerCase().includes(needle)).slice(0, 100).forEach(t => {
      const item = element('label', null, 'kb-check');
      const check = element('input');
      check.type = 'checkbox'; check.checked = chosen.has(t);
      check.disabled = !check.checked && chosen.size >= 12;
      check.addEventListener('input', () => {
        if (check.checked) chosen.add(t); else chosen.delete(t);
        list.querySelectorAll('input').forEach(node => { node.disabled = !node.checked && chosen.size >= 12; });
      });
      const name = element('span', t.name);
      name.title = t.name;
      item.append(check, icon('Table2', 14), name, element('small', `${t.columns.length} 列`));
      list.append(item);
    });
    if (!list.childElementCount) list.append(element('small', '没有匹配的表，可只发送脱敏语句'));
  }
  search.addEventListener('input', render);
  render();
  search.hidden = tables.length < 6;
  section.append(search, list);
  return { section, read() {
    title.textContent = `附带表结构 · 已选 ${chosen.size} / 12`;
    clear.disabled = !chosen.size;
    return [...chosen].map(table => ({ name: table.name,
      columns: table.columns.map((field, id) => ({ id, name: field.name, kind: targetKind(field) })) }));
  } };
}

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
      <div data-content></div>
      <details class="kb-payload"><summary>查看发送内容</summary><pre class="selectable-text" tabindex="0"></pre></details>
      <div data-status class="kb-status" role="status"></div>`,
    actions: `<span class="kb-footnote">仅获取建议，模型没有数据库访问权限</span>
      <span class="kb-spacer"></span><button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-send disabled><i data-kb-icon="Sparkles"></i>发送并获取建议</button>`,
  });
  const content = find('[data-content]'), feedback = find('[data-status]'), send = find('[data-send]');
  const configure = find('[data-configure]'), details = find('details'), payloadView = find('pre');
  const name = find('[data-name]'), url = find('[data-url]');
  find('[data-privacy]').textContent = privacy;
  let read, settings, pending, result = null;
  if (mapping) {
    const sources = selectableGroup('文件列', input.sources), targets = selectableGroup('目标列', input.targets);
    content.className = 'kb-field-groups';
    content.append(sources.group, targets.group);
    read = () => ({ task: 'mapping', sources: sources.read(), targets: targets.read() });
  } else {
    const picker = tablePicker(objects, identifiers);
    const preview = element('pre', input.sql, 'kb-masked selectable-text');
    preview.tabIndex = 0;
    content.className = 'kb-repair-scope';
    content.append(element('strong', '脱敏后的失败语句'), preview, element('code', input.diagnostic), picker.section);
    const hint = element('small');
    content.append(hint);
    read = () => {
      const tables = picker.read();
      const suggestion = localRepair(input.sql, input.diagnostic, tables, { dialect: input.dialect });
      const spelling = suggestion?.keyword ? null : suggestion?.spelling;
      hint.hidden = !spelling;
      hint.textContent = spelling ? `附带本地拼写候选 · ${spelling.before} → ${spelling.after}` : '';
      return { ...input, tables, ...(spelling ? { spelling } : {}) };
    };
  }
  function refresh() {
    const payload = read();
    const json = JSON.stringify(payload, null, 2);
    payloadView.textContent = json;
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
    find('summary').textContent = `查看发送内容 · ${bytes.toLocaleString()} 字节`;
    let problem = '';
    if (mapping && (!payload.sources.length || !payload.targets.length)) problem = '请至少选择一列文件字段和一列目标字段';
    else if (mapping && [...payload.sources, ...payload.targets].some(f => !f.name)) problem = '发送名称不能为空';
    else if (bytes > 96 * 1024) problem = '发送内容超过 96 KiB，请减少字段或表结构';
    else if (settings && !settings.config.enabled) problem = '请先在模型设置中启用 AI 建议';
    else if (settings?.keyMode === 'session' && !settings.hasKey) problem = '会话密钥已清除，请重新填写或选择无密钥服务';
    send.disabled = Boolean(problem || !settings || pending);
    status(feedback, problem, problem ? 'warning' : '');
    return payload;
  }
  content.addEventListener('input', refresh);
  function renderModel(data) {
    settings = data;
    const { config } = settings;
    const target = modelTarget(config.endpoint);
    name.textContent = config.enabled ? config.model : 'AI 建议未启用';
    url.textContent = `${target.local ? '本机' : '远程'} · ${target.url || config.endpoint}`;
    name.title = name.textContent; url.title = url.textContent;
    refresh();
    if (data.warning) status(feedback, data.warning, 'warning');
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
  details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block: 'nearest' }); });
  name.textContent = '正在读取模型设置…';
  configure.disabled = true;
  ai({ kind: 'settings' }).then(data => {
    if (dialog.open) renderModel(data);
  }).catch(error => status(feedback, message(error), 'error')).finally(() => { configure.disabled = false; });
  return closed;
}
