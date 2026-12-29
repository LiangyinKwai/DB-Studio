import { element, modal } from './dialog.js';
import { typeLabel, targetKind } from './import.js';

// Edits are made on a local copy. Closing the sheet, including Escape,
// never changes the parent request.
export function chooseRepairColumns(table, current, related, apply) {
  const { dialog, find, show } = modal({
    className:'kb-schema-columns', title:'选择附带列', subtitle:table.name, symbol:'Table2',
    body:`<div class="kb-note">只控制附带的表结构。脱敏 SQL 中未加引号的名称仍会发送，请核对发送内容。</div>
      <div class="kb-row">
        <input class="kb-grow" type="search" autocomplete="off" spellcheck="false"
          aria-label="筛选可附带的列" placeholder="搜索列名">
        <button type="button" class="kb-link" data-related>按语句勾选</button>
        <button type="button" class="kb-link" data-all>全选</button>
        <button type="button" class="kb-link" data-clear>清空</button>
      </div>
      <div class="kb-field-list" role="group" aria-label="可附带的字段"></div>
      <small data-hint></small>`,
    actions:`<span class="kb-footnote kb-grow" data-total role="status"></span>
      <button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-use>使用所选列</button>`,
  });
  const selected = new Set(current ?? table.columns.map((_, id) => id));
  const list = find('.kb-field-list'), search = find('input[type=search]');
  const use = find('[data-use]'), match = find('[data-related]');
  const all = find('[data-all]'), clear = find('[data-clear]');
  match.disabled = !related.size;
  find('[data-hint]').textContent = related.size ?
    `「按语句勾选」将改选脱敏 SQL 中的同名列和可用拼写候选，共 ${related.size} 列。` :
    '脱敏 SQL 中没有匹配的列名或拼写候选，可手动勾选。';
  let shown = [];
  const sync = () => {
    use.disabled = !selected.size;
    find('[data-total]').textContent = selected.size ?
      `已选 ${selected.size} / ${table.columns.length} 列` : '请至少选择一列，或返回取消勾选整张表';
    all.disabled = !shown.some(id => !selected.has(id));
    clear.disabled = !shown.some(id => selected.has(id));
  };
  function render() {
    const needle = search.value.trim().toLowerCase();
    all.textContent = needle ? '全选匹配' : '全选';
    clear.textContent = needle ? '清空匹配' : '清空';
    const fragment = document.createDocumentFragment();
    shown = [];
    table.columns.forEach((field, id) => {
      if (needle && !field.name.toLowerCase().includes(needle)) return;
      shown.push(id);
      const row = element('label', null, 'kb-field-item');
      const check = element('input');
      check.type = 'checkbox';
      check.checked = selected.has(id);
      check.setAttribute('aria-label', `附带列 ${field.name}`);
      check.addEventListener('input', () => {
        if (check.checked) selected.add(id);
        else selected.delete(id);
        sync();
      });
      const name = element('span', field.name);
      name.title = field.name;
      row.append(check, name, element('small', typeLabel[targetKind(field)]));
      fragment.append(row);
    });
    list.replaceChildren(shown.length ? fragment : element('small', '没有匹配的列，请调整搜索内容。'));
    sync();
  }
  search.addEventListener('input', () => { list.scrollTop = 0; render(); });
  all.addEventListener('click', () => { shown.forEach(id => selected.add(id)); render(); });
  clear.addEventListener('click', () => { shown.forEach(id => selected.delete(id)); render(); });
  match.addEventListener('click', () => {
    selected.clear();
    related.forEach(id => selected.add(id));
    search.value = '';
    list.scrollTop = 0;
    render();
  });
  use.addEventListener('click', () => {
    if (!selected.size) return;
    dialog.close();
    apply(selected);
  });
  render();
  show();
  search.focus();
}
