import { redisKeyTypePresentation } from './redis-key-icons.js';
import { initRedisDialog, redisLocation, redisTtlSummary } from './redis-ui.js';

export const redisTypeActions = Object.freeze({
  string: [['ttl', '设置过期时间']],
  hash: [['add', '添加字段'], ['remove', '删除字段'], ['ttl', '设置过期时间']],
  list: [['add', '追加到尾部'], ['prepend', '插入到头部'], ['ttl', '设置过期时间']],
  set: [['add', '添加成员'], ['remove', '移除成员'], ['ttl', '设置过期时间']],
  zset: [['add', '添加成员'], ['score', '修改分数'], ['remove', '移除成员'], ['ttl', '设置过期时间']],
  stream: [['add', '追加消息'], ['remove', '删除消息'], ['ttl', '设置过期时间']],
});

const targetsEntry = action => action === 'remove' || action === 'score';
const entryIdentity = (type, row) => type === 'hash' ? row?.field : type === 'stream' ? row?.id : row?.member;

// Native text fields strip newlines and textareas normalize CRLF. Use the
// original loaded string for mutations, never the editor's display copy.
export function redisOperationTarget({ keyType, entries }, { action, field, value, selection }) {
  if (action === 'ttl') return { field: '', value: '' };
  if (!targetsEntry(action)) return { field: ['hash', 'stream'].includes(keyType) ? field : '', value };
  const hash = keyType === 'hash';
  const identity = selection === '' ? (hash ? field : value) : entryIdentity(keyType, entries?.[selection]);
  if (typeof identity !== 'string') throw new Error('找不到所选条目，请重新选择');
  return hash ? { field: identity, value: '' } : { field: '', value: identity };
}

function entryLabel(identity) {
  if (identity === '') return '（空字符串）';
  return /\s{2}|^\s|\s$|[\r\n\t]/.test(identity) ? JSON.stringify(identity) : identity;
}

function operationHint(type, mode) {
  if (mode === 'ttl') return '';
  if (mode === 'remove') {
    if (type === 'stream') return '仅删除所选消息，保留消息流。';
    return type === 'hash' ? '删除最后一个字段时，Redis 会同时删除此 Key。' : '移除最后一个成员时，Redis 会同时删除此 Key。';
  }
  if (mode === 'score') return '仅修改所选成员的分数。';
  if (type === 'hash') return '已有字段不会被覆盖。双击表格中的值可修改。';
  if (type === 'stream') return '追加单字段消息，ID 由 Redis 生成。';
  if (type === 'list' && mode === 'prepend') return '原有元素的下标将增加 1。';
  if (type === 'set') return '相同成员只保留一份。';
  if (type === 'zset') return '已有成员请使用「修改分数」。';
  return '';
}

export function createRedisKeyOperations({ apply, onError = console.error }) {
  const dialog = document.createElement('dialog'); dialog.className = 'redis-operation-dialog redis-form-dialog';
  dialog.setAttribute('aria-labelledby', 'redisOperationTitle');
  dialog.innerHTML = `<form><div class="dialog-header"><div><h2 id="redisOperationTitle">操作 Key</h2><p class="redis-dialog-location"></p></div><button type="button" class="icon-btn" data-close aria-label="关闭 Redis 操作">×</button></div>
    <div class="redis-target-card"><span class="redis-target-type"></span><code class="redis-operation-target"></code></div>
    <label class="redis-action-switch">切换操作<select name="action"></select></label>
    <label data-picker>选择已加载的条目<select data-entry-picker><option value="">手动填写</option></select></label>
    <code class="redis-entry-preview" hidden></code>
    <label data-field>字段名称<input name="field" autocomplete="off" spellcheck="false"></label>
    <label data-value><span data-value-label>值</span><textarea name="value" rows="3" spellcheck="false"></textarea></label>
    <label data-score>分数<input name="score" type="number" step="any" value="0" required><small class="form-note">支持小数和负数，保存后按分数排序。</small></label>
    <div data-ttl><p class="redis-current-ttl"></p><label>有效期（秒）<input name="ttl" type="number" min="0" max="2147483647" step="1" value="0" required></label><div class="redis-ttl-presets" aria-label="常用有效期"><button type="button" data-ttl-preset="0">永久</button><button type="button" data-ttl-preset="60">1 分钟</button><button type="button" data-ttl-preset="600">10 分钟</button><button type="button" data-ttl-preset="3600">1 小时</button><button type="button" data-ttl-preset="86400">1 天</button></div><p class="form-note">0 表示永久；设置有效期从操作成功时开始计时。</p></div>
    <p class="redis-operation-hint form-note" data-hint></p><p class="dialog-feedback error" role="status" aria-live="polite"></p>
    <div class="dialog-actions"><button type="button" class="secondary-btn" data-close>取消</button><button class="primary-btn" type="submit">添加</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form'), action = form.elements.action, picker = dialog.querySelector('[data-entry-picker]');
  const feedback = dialog.querySelector('.dialog-feedback'), submit = form.querySelector('[type=submit]');
  const preview = dialog.querySelector('.redis-entry-preview');
  let context, busy = false;
  const modal = initRedisDialog(dialog, { canClose: () => !busy, onClose: () => { context = null; } });
  const actionLabel = () => redisTypeActions[context.keyType].find(([value]) => value === action.value)?.[1] || '操作 Key';
  function selectEntry(row = {}) {
    form.elements.field.value = row.field ?? '';
    form.elements.value.value = row.member ?? row.id ?? row.value ?? '';
    form.elements.score.value = row.score ?? '0';
  }
  function syncIdentityFields() {
    preview.hidden = true;
    preview.textContent = '';
    if (!targetsEntry(action.value)) return;
    const chosen = picker.value !== '';
    if (context.keyType === 'hash') dialog.querySelector('[data-field]').hidden = chosen;
    else dialog.querySelector('[data-value]').hidden = chosen;
    if (chosen) {
      const identity = entryIdentity(context.keyType, context.entries[picker.value]);
      if (identity?.length > 36 || /[\r\n\t]|^\s|\s$/.test(identity)) {
        preview.textContent = JSON.stringify(identity);
        preview.hidden = false;
      }
    }
  }
  function render() {
    const type = context.keyType, mode = action.value, remove = mode === 'remove', ttl = mode === 'ttl';
    dialog.classList.toggle('redis-stream-remove', type === 'stream' && remove);
    const field = type === 'hash' || (type === 'stream' && mode === 'add');
    for (const [name, visible] of Object.entries({ field: !ttl && field, value: !ttl && !(type === 'hash' && remove), score: type === 'zset' && ['add', 'score'].includes(mode), ttl })) {
      dialog.querySelector(`[data-${name}]`).hidden = !visible;
      form.elements[name].disabled = !visible;
    }
    dialog.querySelector('.redis-action-switch').hidden = context.onlyTtl || redisTypeActions[type].length === 1;
    form.elements.field.required = !ttl && field && !remove;
    form.elements.value.required = type === 'stream' && remove;
    form.elements.value.rows = type === 'stream' && remove ? 1 : 3;
    form.elements.value.placeholder = type === 'stream' && remove ? '例如 1730000000000-0' : ['set', 'zset'].includes(type) ? '输入成员，可包含空格和换行' : '输入内容，允许空字符串';
    dialog.querySelector('[data-value-label]').textContent = type === 'stream' && remove ? '消息 ID' : ['set', 'zset'].includes(type) ? '成员' : type === 'stream' ? '字段值' : '值';
    dialog.querySelector('[data-picker]').hidden = !(targetsEntry(mode) && context.entries?.length);
    picker.replaceChildren(new Option('手动填写', ''));
    if (targetsEntry(mode)) {
      picker.append(...(context.entries || []).map((row, index) => {
        const value = entryLabel(entryIdentity(type, row) ?? '');
        const label = value.length > 65 ? `${value.slice(0, 40)}…${value.slice(-20)}` : value;
        return new Option(label, String(index));
      }));
      const index = context.entries?.indexOf(context.selected);
      if (index >= 0) picker.value = String(index);
      selectEntry(index >= 0 ? context.selected : undefined);
    } else if (!ttl) {
      selectEntry(context.addDraft);
    }
    context.mode = mode;
    syncIdentityFields();
    dialog.querySelector('[data-hint]').textContent = operationHint(type, mode);
    dialog.querySelector('#redisOperationTitle').textContent = actionLabel();
    submit.textContent = ttl ? '保存有效期' : actionLabel();
    submit.className = remove ? 'danger-btn' : 'primary-btn'; feedback.textContent = '';
  }
  action.addEventListener('change', () => {
    if (['add', 'prepend'].includes(context.mode)) {
      context.addDraft = { field: form.elements.field.value, value: form.elements.value.value, score: form.elements.score.value };
    }
    render();
  });
  picker.addEventListener('change', () => {
    selectEntry(picker.value === '' ? undefined : context.entries[picker.value]);
    syncIdentityFields();
  });
  dialog.querySelectorAll('[data-ttl-preset]').forEach(button => button.addEventListener('click', () => { form.elements.ttl.value = button.dataset.ttlPreset; syncPresets(); }));
  function syncPresets() { dialog.querySelectorAll('[data-ttl-preset]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.ttlPreset === form.elements.ttl.value))); }
  form.elements.ttl.addEventListener('input', syncPresets);
  form.addEventListener('input', () => { feedback.textContent = ''; });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!context || busy || !form.reportValidity()) return;
    const entry = context, enabled = [...form.elements].filter(control => !control.disabled);
    try {
      const target = redisOperationTarget(entry, { action: action.value, field: form.elements.field.value,
        value: form.elements.value.value, selection: picker.value });
      const operation = { action: action.value, ...target, score: form.elements.score.disabled ? 0 : Number(form.elements.score.value),
        ttl: form.elements.ttl.disabled ? 0 : Number(form.elements.ttl.value) };
      busy = true; enabled.forEach(control => { control.disabled = true; });
      await apply(entry, operation); busy = false; modal.close();
    }
    catch (error) { feedback.textContent = error?.message || String(error); onError(error); }
    finally { busy = false; enabled.forEach(control => { control.disabled = false; }); }
  });
  return { open(entry, initialAction) {
    if (busy || !redisTypeActions[entry.keyType]) return;
    context = { ...entry, onlyTtl: initialAction === 'ttl' }; form.reset();
    dialog.querySelector('.redis-dialog-location').textContent = redisLocation(entry);
    dialog.querySelector('.redis-target-type').innerHTML = redisKeyTypePresentation(entry.keyType).icon;
    dialog.querySelector('.redis-operation-target').textContent = entry.key;
    dialog.querySelector('.redis-current-ttl').textContent = `当前：${redisTtlSummary(entry.ttl)}`;
    action.replaceChildren(...redisTypeActions[entry.keyType].map(([value, text]) => new Option(text, value)));
    if (redisTypeActions[entry.keyType].some(([value]) => value === initialAction)) action.value = initialAction;
    form.elements.ttl.value = String(Math.max(0, entry.ttl || 0));
    render(); syncPresets(); modal.open();
    (form.querySelector('[data-field]:not([hidden]) input, [data-value]:not([hidden]) textarea, [data-ttl]:not([hidden]) input') || action).focus();
  } };
}
