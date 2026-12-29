import { button, element, icon, reviewPager } from './dialog.js';
import { matchingTables } from './repair.js';
import { relatedColumns, repairSchema } from './repair-metadata.js';
import { chooseRepairColumns } from './repair-columns.js';

// Paging and searching change the view only. The request is always built
// from the same set shown by "仅看已选", including its column filters.
export function tablePicker(objects, identifiers, input) {
  const filters = new Map();
  const tables = objects.filter(t => t.name && t.columns?.length && t.columns.length <= 512);
  const names = new Set(matchingTables(tables.map(t => t.name), identifiers, input.dialect));
  tables.sort((a, b) => Number(names.has(b.name)) - Number(names.has(a.name)));
  const chosen = new Set(tables.filter(t => names.has(t.name)).slice(0, 12));
  const section = element('section', null, 'kb-schema-picker');
  const head = element('div', null, 'kb-row');
  const title = element('strong', null, 'kb-grow');
  const search = element('input');
  search.type = 'search';
  search.placeholder = '按名称查找表或视图';
  search.autocomplete = 'off';
  search.setAttribute('aria-label', '查找可选表结构');
  const list = element('div', null, 'kb-table-list');
  const info = element('small');
  info.setAttribute('role', 'status');
  const pages = element('div', null, 'kb-row kb-field-pages');
  const size = 24;
  let matches = tables, page = 1, reviewing = false;
  const pager = reviewPager(pages, {
    previous:'上一页表结构', next:'下一页表结构', jump:'跳至表结构页',
  }, index => { page = index; render(); });

  function notify() {
    section.dispatchEvent(new Event('input', { bubbles:true }));
  }
  const review = button('仅看已选', null, () => {
    reviewing = !reviewing;
    render();
  });
  const clear = button('全部移除', null, () => {
    chosen.clear();
    render();
    notify();
    if (!search.hidden) search.focus();
  });
  head.append(title, review, clear);
  section.append(head, search, info, list, pages);

  function describe() {
    title.textContent = `附带表结构 · 已选 ${chosen.size} / 12`;
    clear.disabled = review.disabled = !chosen.size;
    review.hidden = tables.length < 6;
    review.textContent = reviewing ? '返回列表' : '仅看已选';
    search.hidden = reviewing || tables.length < 6;
    info.hidden = reviewing || (matches === tables && tables.length <= size);
    if (!info.hidden) {
      const outside = chosen.size - visible().filter(t => chosen.has(t)).length;
      const count = matches === tables ? `共 ${tables.length} 项` : `匹配 ${matches.length} 项`;
      info.textContent = count + (outside ? ` · 当前页外还有 ${outside} 项已选` : '');
    }
  }
  function visible() {
    return reviewing ? [...chosen] : matches.slice((page - 1) * size, page * size);
  }
  function row(t, index) {
    const item = element('div', null, 'kb-row kb-table-option');
    const label = element('label', null, 'kb-check kb-grow');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = chosen.has(t);
    check.disabled = !check.checked && chosen.size >= 12;
    check.addEventListener('input', event => {
      if (check.checked) chosen.add(t); else chosen.delete(t);
      if (reviewing) {
        event.stopPropagation();
        render();
        notify();
        const remaining = list.querySelectorAll('input');
        const next = reviewing ? remaining[Math.min(index, remaining.length - 1)] : search;
        next.focus();
      } else {
        update();
        list.querySelectorAll('input').forEach(node => { node.disabled = !node.checked && chosen.size >= 12; });
        describe();
      }
    });
    const name = element('span', t.name);
    name.title = t.name;
    label.append(check, icon('Table2', 14), name);
    const count = element('small', `${t.columns.length} 列`);
    const adjust = button('', null, () => {
      const { spelling } = repairSchema(input, [...chosen], new Map());
      chooseRepairColumns(t, filters.get(t), relatedColumns(input, t, spelling), selected => {
        if (!section.isConnected || !chosen.has(t)) return;
        if (selected.size === t.columns.length) filters.delete(t); else filters.set(t, selected);
        update();
        notify();
        adjust.focus({ preventScroll:true });
      });
    });
    adjust.setAttribute('aria-label', `选择 ${t.name} 附带的列`);
    adjust.title = '选择发送的列名和类型';
    function update() {
      const total = t.columns.length, selected = filters.get(t)?.size ?? total;
      count.hidden = check.checked;
      adjust.hidden = !check.checked;
      adjust.replaceChildren(`${selected} / ${total} 列`, icon('ChevronRight', 13));
    }
    update();
    item.append(label, count, adjust);
    return item;
  }

  function render() {
    if (!chosen.size) reviewing = false;
    list.replaceChildren(...visible().map(row));
    if (!list.childElementCount) list.append(element('small', '没有匹配的表，可只发送脱敏语句'));
    list.scrollTop = 0;
    pager(reviewing ? 1 : page, reviewing ? 1 : Math.max(1, Math.ceil(matches.length / size)));
    describe();
  }
  search.addEventListener('input', event => {
    event.stopPropagation();
    const needle = search.value.trim().toLowerCase();
    matches = needle ? tables.filter(t => t.name.toLowerCase().includes(needle)) : tables;
    page = 1;
    render();
  });
  pages.addEventListener('input', event => event.stopPropagation());
  render();
  return { section, read: () => repairSchema(input, [...chosen], filters) };
}
