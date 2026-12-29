import { button, element, reviewPager } from './dialog.js';
import { typeLabel } from './import.js';
import { aliasProblem } from './request-limits.js';

// Selection belongs to the complete list, not the currently rendered page.
// Filtering alone must never add or remove fields from the model request.
export function selectableGroup(title, items, searchable) {
  const entries = items.map(item => ({
    item, name:item.name.replace(/[\r\n]/g, ' '), selected:true,
  }));
  const group = element('section', null, 'kb-field-group');
  group.setAttribute('aria-label', title);
  const heading = element('div', null, 'kb-row');
  const count = element('strong');
  const fields = element('div', null, 'kb-field-list');
  const toolbar = element('div', null, 'kb-row kb-field-filter');
  const search = element('input');
  search.type = 'search';
  search.autocomplete = 'off';
  search.placeholder = '按原名或别名筛选…';
  search.setAttribute('aria-label', `筛选待发送的${title}`);
  const info = element('small');
  info.setAttribute('role','status');
  const pages = element('div', null, 'kb-row kb-field-pages');
  const size = 24;
  let matches = entries, page = 1;
  const pager = reviewPager(pages, {
    previous:`上一页${title}`, next:`下一页${title}`, jump:`跳至${title}页`,
  }, draw);
  function change(only) {
    if (!matches.length) return;
    const add = only || !matches.every(entry => entry.selected);
    if (only) for (const entry of entries) entry.selected = false;
    for (const entry of matches) entry.selected = add;
    draw(page);
    group.dispatchEvent(new Event('input', { bubbles:true }));
  }
  const toggle = button('全选', null, () => change(false));
  const only = button('仅选匹配', null, () => change(true));
  only.title = '只发送当前筛选的全部匹配项，取消其他勾选';
  heading.append(count, toggle);
  toolbar.append(search, only);
  toolbar.hidden = !searchable;
  group.append(heading, toolbar, info, fields, pages);

  function row(entry) {
    const { item } = entry;
    const node = element('div', null, 'kb-field-item');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = entry.selected;
    check.setAttribute('aria-label', `包含${title} ${item.name}`);
    const alias = element('input');
    alias.type = 'text';
    alias.value = entry.name;
    alias.disabled = !entry.selected;
    alias.spellcheck = false;
    alias.autocomplete = 'off';
    alias.maxLength = 512;
    alias.setAttribute('aria-label', `${title}发送名称 ${item.name}`);
    function validate() {
      const issue = entry.selected && aliasProblem(entry.name);
      alias.setAttribute('aria-invalid', String(Boolean(issue)));
      alias.title = issue || `原字段 · ${item.name}`;
    }
    check.addEventListener('input', () => {
      entry.selected = check.checked;
      alias.disabled = !entry.selected;
      validate();
    });
    alias.addEventListener('input', () => { entry.name = alias.value; validate(); });
    validate();
    node.append(check, alias, element('small',typeLabel[item.kind]));
    return node;
  }

  function describe(chosen) {
    const filtered = Boolean(search.value.trim());
    count.textContent = `${title} · ${chosen} / ${entries.length}`;
    const all = matches.every(entry => entry.selected);
    toggle.textContent = filtered ? all ? '取消匹配' : '加选匹配' : all ? '清空' : '全选';
    toggle.disabled = only.disabled = !matches.length;
    only.hidden = info.hidden = !filtered;
    if (filtered) {
      const outside = chosen - matches.filter(entry => entry.selected).length;
      info.textContent = `匹配 ${matches.length} 项${outside ? ` · 另有 ${outside} 项已选` : ''}`;
    }
  }
  function draw(index) {
    page = index;
    const start = (page - 1) * size;
    fields.replaceChildren(...matches.slice(start, start + size).map(row));
    if (!matches.length) fields.append(element('small','没有匹配的字段'));
    fields.scrollTop = 0;
    pager(page, Math.max(1, Math.ceil(matches.length / size)));
    describe(entries.filter(entry => entry.selected).length);
  }
  search.addEventListener('input', event => {
    event.stopPropagation();
    const query = search.value.trim().toLowerCase();
    matches = query ? entries.filter(entry => entry.item.name.toLowerCase().includes(query) ||
      entry.name.toLowerCase().includes(query)) : entries;
    draw(1);
  });
  pages.addEventListener('input', event => event.stopPropagation());
  function locate(id) {
    const entry = entries.find(entry => entry.item.id === id);
    if (!entry) return;
    // A filter may hide the invalid field. Keep it if the field is visible.
    if (!matches.includes(entry)) {
      search.value = '';
      matches = entries;
    }
    const index = matches.indexOf(entry);
    draw(1 + Math.floor(index / size));
    const field = fields.children[index % size].querySelector(id >= 2048 ? 'input[type=checkbox]' : 'input[type=text]');
    field.focus({ preventScroll:true });
    if (field.type === 'text') field.select();
    field.scrollIntoView({ block:'nearest', inline:'nearest' });
  }
  draw(1);
  return { group, locate, read() {
    const chosen = entries.filter(entry => entry.selected);
    describe(chosen.length);
    return chosen.map(({ item, name }) => ({ ...item, name:name.trim() }));
  } };
}
