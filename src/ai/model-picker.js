import { element, icon, message, modal, requestId, status } from './dialog.js';

// Discovery is a separate, explicit GET. The parent retains its editable
// configuration until a result is chosen and the user saves the settings.
export function chooseServiceModel({ ai, request, current, local }) {
  const id = requestId(), listId = `${id}-models`;
  const { find, dialog, show } = modal({
    className: 'kb-model-picker', title: '选择服务端模型', symbol: 'ListFilter',
    subtitle: '仅填入模型名称，返回设置后可测试连接',
    body: `<div class="kb-model-route"><strong>GET</strong><code class="selectable-text"></code></div>
      <div class="kb-note" data-privacy><i data-kb-icon="ShieldCheck" data-size="16"></i><span></span></div>
      <section data-picker-results hidden>
        <div class="kb-row"><label for="${id}-filter">搜索模型 ID</label><small data-count role="status"></small></div>
        <input type="search" id="${id}-filter" role="combobox" aria-expanded="true" aria-autocomplete="list"
          aria-controls="${listId}" placeholder="按名称筛选，按 ↑ ↓ 选择，回车使用" autocomplete="off" spellcheck="false">
        <div class="kb-model-options" id="${listId}" role="listbox" aria-label="服务端模型"></div>
        <small data-limited hidden>仅显示部分模型。找不到时，可返回设置手动填写模型 ID。</small>
      </section>
      <div class="kb-status" role="status" data-result hidden></div>`,
    actions: `<span class="kb-spacer"></span>
      <button type="button" data-close class="secondary-btn">取消</button>
      <button type="button" data-read class="primary-btn">读取列表</button>
      <button type="button" data-use-model class="primary-btn" hidden>使用所选模型</button>`,
  });
  const credential = { remove:'不携带密钥', keep:'使用该地址已保存的密钥', replace:'使用本次填写的密钥' };
  find('code').textContent = request.reviewedUrl;
  find('[data-privacy] span').textContent =
    `向${local ? '本机' : '远程'}服务读取模型列表，${credential[request.credential.action]}。不会发送 SQL、表结构或文件内容。`;
  const results = find('section'), input = find('input'), list = find('[role=listbox]');
  const read = find('[data-read]'), use = find('[data-use-model]'), cancel = find('.kb-footer [data-close]');
  const feedback = find('[data-result]'), count = find('[data-count]');
  const tick = icon('Check');
  let pending = false, chosen, names = [], visible = [], active = -1;

  function highlight(index) {
    const previous = list.children[active];
    if (previous) previous.setAttribute('aria-selected', 'false');
    active = index;
    const row = list.children[active];
    use.disabled = !row;
    if (!row) { input.removeAttribute('aria-activedescendant'); return; }
    row.setAttribute('aria-selected', 'true');
    row.append(tick);
    input.setAttribute('aria-activedescendant', row.id);
    row.scrollIntoView({ block:'nearest' });
  }
  function filter() {
    const needle = input.value.trim().toLowerCase();
    visible = names.filter(name => name.toLowerCase().includes(needle));
    count.textContent = `${visible.length} / ${names.length} 个模型`;
    list.replaceChildren(...visible.map((name, index) => {
      const row = element('div');
      row.id = `${listId}-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.append(element('bdi', name));
      if (name === current) row.append(element('small', '当前填写'));
      row.addEventListener('click', () => { highlight(index); input.focus({ preventScroll:true }); });
      return row;
    }));
    active = -1;
    status(feedback, visible.length ? '' : '没有匹配的模型，请更换关键词');
    list.hidden = !visible.length;
    input.setAttribute('aria-expanded', String(Boolean(visible.length)));
    highlight(visible.length ? Math.max(0, visible.indexOf(current)) : -1);
  }
  input.addEventListener('input', filter);
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    // Clear the filter first, including the no-results state. A second Esc
    // uses the dialog's normal cancellation path.
    if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      input.value = '';
      filter();
      return;
    }
    if (!visible.length) return;
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      const height = list.children[active]?.offsetHeight || list.clientHeight;
      const step = Math.max(1, Math.floor(list.clientHeight / height) - 1);
      highlight(Math.max(0, Math.min(visible.length - 1, active + (event.key === 'PageDown' ? step : -step))));
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(Math.max(0, Math.min(visible.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1))));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) use.click();
    }
  });
  use.addEventListener('click', () => {
    if (active < 0 || !visible[active]) return;
    chosen = visible[active];
    dialog.close();
  });
  read.addEventListener('click', async () => {
    if (pending) return;
    pending = read.disabled = true;
    cancel.textContent = '停止并关闭';
    status(feedback, '正在读取模型列表…', 'pending');
    try {
      const result = await ai({ kind: 'listModels', id, request });
      if (!dialog.open) return;
      names = result.names;
      if (!names.length) {
        status(feedback, '未找到可选模型，可返回设置手动填写模型名称。', 'warning');
        return;
      }
      find('[data-limited]').hidden = !result.truncated;
      find('[data-privacy]').hidden = read.hidden = true;
      use.hidden = results.hidden = false;
      filter();
      input.focus({ preventScroll: true });
    } catch (error) {
      if (dialog.open) status(feedback, message(error), 'error');
    } finally {
      pending = read.disabled = false;
      cancel.textContent = '取消';
      read.textContent = '重新读取';
      if (dialog.open && !read.hidden) read.focus();
    }
  });
  const closed = new Promise(resolve => dialog.addEventListener('close', () => {
    if (pending) void ai({ kind:'cancel', id }).catch(() => {});
    resolve(chosen);
  }, { once: true }));
  show();
  return closed;
}
