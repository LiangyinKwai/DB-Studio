import { chooseServiceModel } from './model-picker.js';
import { message, modal, requestId, status } from './dialog.js';

const presets = {
  docker: 'docker://model-runner',
  ollama: 'http://127.0.0.1:11434/v1',
  studio: 'http://127.0.0.1:1234/v1',
};

export function modelTarget(endpoint) {
  if (endpoint === presets.docker) return { local: true, docker: true, url: 'Docker Desktop · Model Runner' };
  try {
    if (!/^https?:\/\//i.test(endpoint) || /[\\@?#\s]/.test(endpoint)) throw Error();
    const url = new URL(endpoint);
    if (url.search || url.hash || url.username || url.password || !['https:', 'http:'].includes(url.protocol)) throw Error();
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!local && url.protocol !== 'https:') return { error: '远程服务必须使用 HTTPS' };
    const base = url.pathname.replace(/\/+$/, '') || '/v1';
    url.pathname = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
    return { local, url: url.href, modelsUrl: new URL('../models', url).href, host: url.host };
  } catch { return { error: '请填写有效的服务地址，不要包含账号、密钥、参数或片段' }; }
}

export function keyAction(settings, config, key, clear, persist) {
  if (key) return { action: 'replace', key, persist };
  if (clear || !settings.hasKey) return { action: 'remove' };
  if (settings.config.endpoint !== config.endpoint) throw new Error('地址已改变，请移除原密钥或填写新密钥');
  return { action: 'keep' };
}

export function openAiSettings(ai) {
  const { dialog, find, show, lock } = modal({
    className: 'ai-settings', title: 'AI 模型设置', subtitle: '字段映射与 SQL 修复共用此模型', symbol: 'Settings2',
    body: `<form autocomplete="off" class="ai-settings-form">
      <fieldset disabled>
        <label class="ai-enable"><span><strong>启用 AI 建议</strong><small>每次请求都先核对发送内容</small></span>
          <input type="checkbox" role="switch" data-enabled aria-label="启用 AI 建议"></label>
        <div class="ai-field">
          <div class="kb-row"><label for="ai-endpoint">服务地址</label>
            <div class="ai-presets" aria-label="本地服务地址">
              <button type="button" data-preset="docker" title="通过本机 Docker Desktop 读取已安装的模型">Docker</button>
              <button type="button" data-preset="ollama">Ollama</button>
              <button type="button" data-preset="studio">LM Studio</button>
              <button type="button" data-preset="custom">自定义</button>
            </div>
          </div>
          <input id="ai-endpoint" type="url" required spellcheck="false" placeholder="https://example.com/v1" maxlength="2048" aria-describedby="ai-service">
          <small id="ai-service" data-service></small>
        </div>
        <div class="ai-field-pair">
          <div class="ai-field ai-model-picker">
            <div class="kb-row"><label for="ai-model-name">模型名称</label>
              <button type="button" class="kb-link" data-refresh hidden>读取已安装模型</button>
              <button type="button" class="kb-link" data-choose-model hidden>选择服务端模型</button></div>
            <input id="ai-model-name" data-model type="text" aria-label="模型名称" spellcheck="false" placeholder="输入已部署的模型 ID" maxlength="256">
            <select aria-label="已安装的 Docker 模型" data-installed hidden></select>
          </div>
          <label class="ai-field">超时（秒）<input data-timeout type="number" min="5" max="180" step="1" required></label>
        </div>
        <div class="ai-field" data-credentials>
          <div class="kb-row"><label for="ai-api-key">API 密钥 <small>可选</small></label>
            <button class="kb-link" type="button" data-clear hidden>移除原密钥</button>
          </div>
          <input id="ai-api-key" type="password" maxlength="4096" spellcheck="false" autocomplete="new-password">
          <div class="kb-row"><label class="kb-check"><input type="checkbox" data-persist>存入系统钥匙串</label>
            <small data-key-state></small></div>
        </div>
      </fieldset>
    </form>
    <div class="kb-note"><i data-kb-icon="ShieldCheck" data-size="17"></i><span>使用 Chat Completions 接口。测试只发送固定短消息，保存时不联网。</span></div>`,
    actions: `<div class="kb-status" data-status role="status" aria-live="polite"></div>
      <button type="button" class="secondary-btn" data-retry hidden>重新读取设置</button>
      <button type="button" class="secondary-btn" data-test disabled>测试连接</button>
      <span class="kb-spacer"></span>
      <button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-save disabled>保存设置</button>`,
  });
  const form = find('form'), fieldset = find('fieldset'), feedback = find('[data-status]');
  const endpoint = find('#ai-endpoint'), model = find('[data-model]'), key = find('#ai-api-key');
  const timeout = find('[data-timeout]'), enabled = find('[data-enabled]'), persist = find('[data-persist]');
  const test = find('[data-test]'), save = find('[data-save]'), clear = find('[data-clear]');
  let settings, result = null, pending = null, remove = false, custom = '';
  const installed = find('[data-installed]'), refresh = find('[data-refresh]'), choose = find('[data-choose-model]');
  let keyEndpoint = '', stopping = false, modelLoad = null;
  const draftModels = new Map();
  const trimmed = () => endpoint.value.trim().replace(/\/+$/, '');
  function showInfo() {
    const addr = trimmed(), target = modelTarget(addr);
    if (modelLoad && !target.docker) {
      // A slow local discovery must not block testing a different service,
      // or unlock its settings when the old response eventually arrives.
      modelLoad = null;
      refresh.disabled = save.disabled = test.disabled = false;
    }
    const discarded = Boolean(key.value && keyEndpoint !== addr);
    if (discarded) key.value = '';
    keyEndpoint = addr;
    const preset = Object.keys(presets).find(id => presets[id] === addr) || 'custom';
    if (preset === 'custom') custom = addr;
    draftModels.set(preset, model.value);
    dialog.querySelectorAll('[data-preset]').forEach(node => node.setAttribute('aria-pressed', String(node.dataset.preset === preset)));
    const note = find('[data-service]');
    note.dataset.tone = target.error ? 'error' : '';
    endpoint.setAttribute('aria-invalid', String(Boolean(target.error)));
    note.textContent = target.error || (target.docker ? 'Docker Desktop · 通过本机套接字连接，无需密钥或开放端口' : `${target.local ? '本机' : '远程'} · POST ${target.url}`);
    refresh.hidden = !target.docker;
    choose.hidden = !target.modelsUrl;
    choose.title = target.modelsUrl ? `核对请求并读取 GET ${target.modelsUrl}` : '';
    const useList = target.docker && installed.options.length > 1;
    installed.hidden = !useList;
    model.hidden = Boolean(useList);
    refresh.textContent = useList ? '刷新列表' : '读取已安装模型';
    find('[data-credentials]').hidden = target.docker && !settings.hasKey;
    if (target.docker) key.value = '';
    key.disabled = Boolean(target.docker);
    if (useList) {
      // A refresh must not erase a saved model or a draft typed while
      // Docker was responding. Keep it visible until the user replaces it.
      if (model.value && !Array.from(installed.options).some(item => item.value === model.value)) {
        installed.add(new Option(`${model.value}（未在本机找到）`, model.value));
      }
      if (installed.value !== model.value) installed.value = model.value;
    }
    const kept = settings.hasKey && !remove && !key.value;
    clear.hidden = !settings.hasKey || Boolean(key.value);
    clear.textContent = remove ? '保留原密钥' : '移除原密钥';
    key.placeholder = kept ? '已设置，留空保留原密钥' : '本地服务无需密钥时留空';
    persist.disabled = !key.value;
    const moved = kept && settings.config.endpoint !== addr;
    const keyNote = find('[data-key-state]');
    keyNote.dataset.tone = moved ? 'warning' : '';
    keyNote.textContent = moved ? '地址已改变，不能沿用原密钥' : kept ? (settings.keyMode === 'session' ? '本次会话有效' : '已存入钥匙串') :
      key.value ? (persist.checked ? '保存时写入钥匙串' : '退出 Keybay 即清除') :
      remove ? '保存后移除' : settings.keyMode === 'session' && !settings.hasKey ? '请重新填写会话密钥' : '不保存明文密钥';
    if (!key.value) persist.checked = kept && settings.keyMode === 'keychain';
    status(feedback, discarded ? '服务地址已改变，已清除本次输入的密钥' : '', 'warning');
  }
  choose.addEventListener('click', async () => {
    if (!settings || pending || !form.reportValidity()) return;
    const address = trimmed(), target = modelTarget(address);
    if (!target.modelsUrl) return;
    try {
      const credential = keyAction(settings, { endpoint:address }, key.value, remove, false);
      const request = { revision:settings.revision, endpoint:address, reviewedUrl:target.modelsUrl,
        timeoutSecs:timeout.valueAsNumber, credential };
      const selected = await chooseServiceModel({ ai, request, current:model.value.trim(), local:target.local });
      if (!selected || !dialog.open || trimmed() !== address) return;
      model.value = selected;
      showInfo();
      model.focus();
      status(feedback, '已填入模型名称，可测试连接。保存后生效。', 'success');
    } catch (error) { status(feedback, message(error), 'error'); }
  });
  async function readDocker() {
    if (refresh.disabled || pending) return;
    const request = modelLoad = Symbol();
    refresh.disabled = save.disabled = test.disabled = true;
    status(feedback, '正在读取本机模型…', 'pending');
    const before = model.value;
    try {
      const names = await ai({ kind: 'dockerModels' });
      if (!dialog.open || modelLoad !== request) return;
      installed.replaceChildren(new Option('选择已安装的模型', ''), ...names.map(name => new Option(name, name)));
      installed.hidden = !names.length;
      if (names.length === 1 && model.value === before && !before) model.value = names[0];
      showInfo();
      if (!names.length) status(feedback, '未找到模型，请先在 Docker Desktop 下载模型后刷新。', 'warning');
    } catch (error) {
      if (dialog.open && modelLoad === request) status(feedback, message(error), 'error');
    } finally {
      if (modelLoad === request) {
        modelLoad = null;
        refresh.disabled = test.disabled = save.disabled = false;
      }
    }
  }
  installed.addEventListener('change', () => { model.value = installed.value; showInfo(); });
  refresh.addEventListener('click', readDocker);
  dialog.querySelectorAll('[data-preset]').forEach(node => node.addEventListener('click', () => {
    endpoint.value = presets[node.dataset.preset] || custom;
    model.value = draftModels.get(node.dataset.preset) || '';
    showInfo();
    if (node.dataset.preset === 'docker') { void readDocker(); return; }
    endpoint.focus(); endpoint.select();
  }));
  clear.addEventListener('click', () => { remove = !remove; showInfo(); });
  form.addEventListener('input', event => { if (event.target !== installed) showInfo(); });
  form.addEventListener('submit', event => { event.preventDefault(); save.click(); });
  function stop() {
    if (!pending || stopping) return;
    stopping = test.disabled = true;
    status(feedback, '正在停止测试…', 'pending');
    void ai({ kind: 'cancel', id: pending }).catch(() => {});
  }
  async function submit(check) {
    if (pending) { if (check) stop(); return; }
    if (!settings || refresh.disabled || !form.reportValidity()) return;
    try {
      const config = { enabled: enabled.checked, endpoint: trimmed(), model: model.value.trim(), timeoutSecs: timeout.valueAsNumber };
      const target = modelTarget(config.endpoint);
      if (target.error) { endpoint.focus(); throw Error(target.error); }
      if (!config.model && (check || config.enabled)) {
        if (model.hidden) {
          installed.nextElementSibling?.focus();
          throw Error('请选择已安装的 Docker 模型');
        }
        model.focus();
        throw Error('请填写模型名称');
      }
      const draft = { revision: settings.revision, config, credential: keyAction(settings, config, key.value, remove, persist.checked) };
      fieldset.disabled = save.disabled = true;
      lock(!check);
      test.disabled = !check;
      if (check) {
        pending = requestId();
        test.textContent = '停止测试';
        status(feedback, '正在等待模型回复…', 'pending');
        await ai({ kind: 'test', id: pending, draft });
        if (!stopping) status(feedback, '连接成功，模型已响应。保存后生效。', 'success');
      } else {
        status(feedback, '正在保存设置…', 'pending');
        result = await ai({ kind: 'save', draft });
        key.value = '';
        dialog.close();
      }
    } catch (error) {
      status(feedback, message(error), 'error');
    } finally {
      if (stopping) status(feedback, '已停止测试');
      stopping = false;
      pending = null;
      test.textContent = '测试连接';
      test.disabled = save.disabled = fieldset.disabled = false;
      lock(false);
    }
  }
  test.addEventListener('click', () => void submit(true));
  save.addEventListener('click', () => void submit(false));
  const closed = new Promise(resolve => dialog.addEventListener('close', () => {
    key.value = ''; stop(); resolve(result);
  }, { once: true }));
  const retry = find('[data-retry]');
  async function loadSettings() {
    retry.disabled = true;
    status(feedback, '正在读取本机设置…', 'pending');
    try {
      const data = await ai({ kind: 'settings' });
      if (!dialog.open) return;
      settings = data;
      const { config } = settings;
      enabled.checked = config.enabled;
      endpoint.value = config.endpoint;
      model.value = config.model;
      timeout.value = String(config.timeoutSecs);
      test.hidden = false;
      retry.hidden = true;
      fieldset.disabled = save.disabled = test.disabled = false;
      showInfo();
      (config.enabled ? model : enabled).focus();
    } catch (error) {
      if (!dialog.open) return;
      status(feedback, message(error), 'error');
      test.hidden = true;
      retry.hidden = retry.disabled = false;
      retry.focus();
    }
  }
  retry.addEventListener('click', loadSettings);
  show();
  void loadSettings();
  return closed;
}
