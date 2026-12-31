import { createElement, ChevronRight, Folder, FolderOpen, FolderInput, ListPlus,
  FolderPlus, Layers, Inbox, Pencil, Plus, Trash2, ArrowUp, ArrowDown, X, Check, Search } from 'lucide';
import { connectionEndpoint, driverName } from './database-drivers.js';
import { createConnectionGroupStore } from './connection-groups.js';
import { createSelectCatalog } from './app-select.js';

const escape = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const icon = name => createElement(name, { width: 15, height: 15, 'aria-hidden': true, 'stroke-width': 1.7 }).outerHTML;
const folder = icon(Folder), inbox = icon(Inbox), chevron = icon(ChevronRight);
const nameOf = group => group?.name ?? '未分组';
const bySearch = (text, query) => {
  const normalized = text.normalize('NFKC').toLowerCase();
  return query.trim().normalize('NFKC').toLowerCase().split(/\s+/).every(term => normalized.includes(term));
};
const action = (id, label, glyph) => `<button class="icon-btn" type="button" data-group-action="${id}" title="${label}" aria-label="${label}">${icon(glyph)}</button>`;
const searchField = label => `<label class="group-filter">${icon(Search)}<input type="search" placeholder="${label}" aria-label="${label}" autocomplete="off"></label>`;

// Only the local group store is written here. A profile can move without
// opening a connection, editing credentials or changing the active database.
export function createConnectionGroups({ list, button, filter, getProfiles, onChange, onError, onNew, driverIcon }) {
  const store = createConnectionGroupStore();
  const dialog = document.createElement('dialog');
  dialog.className = 'connection-groups-dialog';
  dialog.setAttribute('aria-labelledby', 'connectionGroupsTitle');
  dialog.innerHTML = `
    <header class="dialog-header"><h2 id="connectionGroupsTitle">连接分组</h2>${action('close', '关闭分组管理', X)}</header>
    <div class="organizer-body">
      <aside class="group-sidebar">
        <nav aria-label="按分组筛选" class="connection-group-settings"></nav>
        <button class="quiet-btn" data-group-action="add">${icon(FolderPlus)}新建分组</button>
      </aside>
      <section class="group-content">
        <div class="group-heading">
          <strong></strong>
          <button class="quiet-btn" data-group-action="cancel" hidden>取消添加</button>
          <div data-group-tools>
            ${action('browse', '添加已有连接', ListPlus)}
            ${action('up', '上移分组', ArrowUp)}${action('down', '下移分组', ArrowDown)}
            ${action('rename', '重命名分组', Pencil)}${action('remove', '删除分组', Trash2)}
          </div>
        </div>
        ${searchField('搜索连接名称、地址或驱动')}
        <div class="group-selection">
          <label><input type="checkbox" data-all aria-label="全选当前结果"><span></span></label>
          <button class="quiet-btn" type="button" data-group-action="move">${icon(FolderInput)}移动到分组</button>
        </div>
        <div class="connection-group-members scroll-area"></div>
      </section>
    </div>
    <footer class="dialog-actions"><span role="status" aria-live="polite"></span><button class="primary-btn" data-group-action="close">完成</button></footer>`;
  const editor = document.createElement('dialog');
  editor.className = 'group-edit-dialog';
  editor.setAttribute('aria-labelledby', 'groupEditTitle');
  editor.innerHTML = `<form>
    <header class="dialog-header"><h2 id="groupEditTitle"></h2></header>
    <p></p><input name="name" maxlength="60" required autocomplete="off" aria-label="分组名称" placeholder="分组名称">
    <div role="alert"></div><div class="dialog-actions">
    <button type="button" class="secondary-btn" data-cancel>取消</button><button class="primary-btn" type="submit"></button></div></form>`;
  const picker = document.createElement('dialog');
  picker.className = 'group-move-dialog';
  picker.setAttribute('aria-labelledby', 'groupMoveTitle');
  picker.innerHTML = `<header class="dialog-header"><h2 id="groupMoveTitle">移动到分组</h2>${action('close', '取消移动', X)}</header>
    <p></p>${searchField('查找分组')}<div class="group-options scroll-area"></div>
    <div role="alert"></div><button type="button" data-group-action="add" class="quiet-btn">${icon(FolderPlus)}新建分组并移动</button>`;
  document.body.append(dialog, editor, picker);
  const settings = dialog.querySelector('nav'), members = dialog.querySelector('.connection-group-members');
  const search = dialog.querySelector('input[type=search]'), feedback = dialog.querySelector('[role=status]');
  const all = dialog.querySelector('[data-all]'), tools = dialog.querySelector('[data-group-tools]');
  const heading = dialog.querySelector('.group-heading strong'), move = dialog.querySelector('[data-group-action=move]');
  const moveFilter = picker.querySelector('input'), destinations = picker.querySelector('.group-options');
  const form = editor.querySelector('form'), name = form.elements.name;
  const selected = new Set();
  let scope = null, visible = [], pendingMove = [], edit, adding = false;
  const currentGroup = () => store.snapshot().groups.find(g => g.id === scope);
  function updateSelection() {
    all.checked = visible.length > 0 && selected.size === visible.length;
    all.indeterminate = selected.size > 0 && selected.size < visible.length;
    all.disabled = !visible.length;
    all.nextElementSibling.textContent = selected.size ? `已选 ${selected.size} 项` : `全选 · ${visible.length} 个连接`;
    move.disabled = !selected.size;
  }
  function renderMembers() {
    const query = search.value, profiles = getProfiles();
    visible = profiles.filter(p => (scope === null || (scope === store.groupFor(p.id)) !== adding)
      && bySearch(`${p.name} ${connectionEndpoint(p)} ${driverName(p)} ${store.nameFor(p.id)}`, query));
    // A filtered bulk action must never touch a hidden row.
    selected.clear();
    const assign = createSelectCatalog(store.snapshot().groups.map(g => [g.id, g.name]));
    members.innerHTML = visible.map(p => {
      const description = `${driverName(p)} · ${connectionEndpoint(p)}`;
      return `<div class="connection-group-member">
        <label><input type="checkbox" data-pick="${escape(p.id)}" aria-label="选择 ${escape(p.name)}">
        <span class="connection-driver-icon" data-driver="${escape(p.provider || p.driver || 'postgres')}">${driverIcon(p.provider || p.driver)}</span>
        <span title="${escape(p.name + ' · ' + description)}"><strong>${escape(p.name)}</strong><small>${escape(description)}</small></span></label>
        ${adding ? `<span class="source-group">${escape(store.nameFor(p.id))}</span>`
          : `<select data-group-connection="${escape(p.id)}" aria-label="${escape(p.name)}的分组"><option value="">未分组</option></select>`}</div>`;
    }).join('');
    for (const select of members.querySelectorAll('select')) assign(select, store.groupFor(select.dataset.groupConnection));
    if (!visible.length) {
      members.innerHTML = query.trim()
        ? '<div class="group-placeholder">没有匹配的连接<button data-group-action="clear" class="quiet-btn">清除搜索</button></div>'
        : adding ? '<div class="group-placeholder">所有连接都已在这个分组中</div>'
        : `<div class="group-placeholder">${icon(FolderOpen)}${scope === null ? '还没有保存连接' : '分组内暂无连接'}
          ${scope && profiles.length ? '<button data-group-action="browse" class="secondary-btn">从全部连接中选择</button>' : ''}
          <button data-group-action="new" class="quiet-btn">新建连接</button></div>`;
    }
    updateSelection();
  }
  function render() {
    const { groups } = store.snapshot(), profiles = getProfiles();
    const counts = new Map();
    for (const p of profiles) {
      const id = store.groupFor(p.id);
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    const index = groups.findIndex(g => g.id === scope);
    if (scope && index < 0) scope = null;
    const nav = (id, label, glyph, size) => `<button type="button" ${id === null ? 'data-every' : `data-group-id="${escape(id)}"`}
      aria-pressed="${id === scope}" title="${escape(label)}">${glyph}<span>${escape(label)}</span><small>${size}</small></button>`;
    settings.innerHTML = nav(null, '全部连接', icon(Layers), profiles.length)
      + nav('', '未分组', inbox, counts.get('') || 0)
      + groups.map(g => nav(g.id, g.name, folder, counts.get(g.id) || 0)).join('');
    heading.title = heading.textContent = scope === null ? '全部连接'
      : adding ? `添加到「${nameOf(groups[index])}」` : nameOf(groups[index]);
    tools.hidden = !scope || adding;
    dialog.querySelector('[data-group-action=cancel]').hidden = !adding;
    move.innerHTML = icon(FolderInput) + (adding ? '移入此分组' : '移动到分组');
    move.classList.toggle('primary-btn', adding);
    move.classList.toggle('quiet-btn', !adding);
    tools.querySelector('[data-group-action=up]').disabled = index <= 0;
    tools.querySelector('[data-group-action=down]').disabled = index >= groups.length - 1;
    renderMembers();
  }
  function refresh(message) {
    onChange();
    if (!dialog.open) return;
    feedback.textContent = message;
    render();
  }
  function openManager(id = null) {
    adding = false;
    scope = id;
    search.value = '';
    feedback.textContent = '';
    render();
    dialog.showModal();
    settings.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
    search.focus();
  }
  function editGroup(mode, ids = []) {
    const target = currentGroup();
    const removing = mode === 'remove', creating = mode === 'add';
    edit = { mode, ids, target };
    editor.querySelector('h2').textContent = removing ? '删除分组？' : creating ? '新建分组' : '重命名分组';
    const note = editor.querySelector('p');
    const count = removing ? getProfiles().filter(p => store.groupFor(p.id) === target.id).length : 0;
    note.textContent = removing ? `将删除「${target.name}」。${count ? `${count} 个连接会移至「未分组」，连接配置保持不变。` : '分组内没有连接。'}`
      : ids.length ? `创建后将移入 ${ids.length} 个连接。` : '';
    note.hidden = !note.textContent;
    name.hidden = name.disabled = removing;
    name.value = mode === 'rename' ? target.name : '';
    editor.querySelector('[role=alert]').textContent = '';
    const submit = form.querySelector('[type=submit]');
    submit.className = removing ? 'danger-btn' : 'primary-btn';
    submit.textContent = removing ? '删除分组' : creating ? '创建' : '保存名称';
    editor.showModal();
    if (removing) form.querySelector('[data-cancel]').focus();
    else { name.focus(); name.select(); }
  }
  form.querySelector('[data-cancel]').onclick = () => editor.close();
  form.onsubmit = event => {
    event.preventDefault();
    const { mode, ids, target } = edit;
    try {
      if (mode === 'add') scope = store.add(name.value, ids);
      if (mode === 'remove') { store.remove(target.id); scope = null; }
      if (mode === 'rename') store.rename(target.id, name.value);
    } catch (error) {
      editor.querySelector('[role=alert]').textContent = error.message;
      if (!name.disabled) name.focus();
      return;
    }
    editor.close();
    if (picker.open) picker.close();
    adding = false;
    search.value = '';
    refresh(mode === 'remove' ? '已删除分组' : mode === 'rename' ? '已保存名称' : '已创建分组');
    if (dialog.open) settings.querySelector('[aria-pressed=true]').focus();
    else restoreConnection(ids[0]);
  };
  function renderDestinations() {
    const { groups } = store.snapshot();
    const options = [...groups, { id:'', name:'未分组' }].filter(g => bySearch(g.name, moveFilter.value));
    destinations.innerHTML = options.map(g => {
      const current = pendingMove.every(id => store.groupFor(id) === g.id);
      return `<button type="button" data-destination="${escape(g.id)}" ${current ? 'disabled' : ''}>
        ${g.id ? folder : inbox}<span>${escape(g.name)}</span>${current ? icon(Check) : ''}</button>`;
    }).join('') || '<div class="group-placeholder">没有匹配的分组</div>';
  }
  function openMove(ids) {
    pendingMove = ids;
    moveFilter.value = '';
    picker.querySelector('p').textContent = ids.length === 1 ? getProfiles().find(p => p.id === ids[0])?.name : `已选 ${ids.length} 个连接`;
    picker.querySelector('[role=alert]').textContent = '';
    renderDestinations();
    picker.showModal();
    moveFilter.focus();
  }
  function restoreConnection(id) {
    const card = [...list.querySelectorAll('[data-connection-id]')].find(el => el.dataset.connectionId === id);
    if (card?.getClientRects().length) card.focus();
    else (card?.closest('details')?.querySelector('summary') || button).focus();
  }
  moveFilter.oninput = renderDestinations;
  moveFilter.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'Enter') {
      const next = destinations.querySelectorAll('button:enabled');
      if (event.key === 'ArrowDown') next[0]?.focus();
      else if (next.length === 1 && moveFilter.value.trim()) next[0].click();
      event.preventDefault();
    }
  };
  picker.querySelector('[data-group-action=close]').onclick = () => picker.close();
  picker.querySelector('[data-group-action=add]').onclick = () => editGroup('add', pendingMove);
  destinations.onclick = event => {
    const item = event.target.closest('[data-destination]');
    if (!item) return;
    let count;
    try { count = store.moveMany(pendingMove, item.dataset.destination); }
    catch (error) { picker.querySelector('[role=alert]').textContent = error.message; return; }
    picker.close();
    refresh(`已将 ${count} 个连接移至「${store.nameFor(pendingMove[0])}」`);
    if (dialog.open) search.focus();
    else restoreConnection(pendingMove[0]);
  };
  dialog.onclick = event => {
    const element = event.target.closest('button');
    if (!element) return;
    const action = element.dataset.groupAction;
    if (action === 'close') return dialog.close();
    if (action === 'move' && adding) {
      let count;
      try { count = store.moveMany(selected, scope); }
      catch (error) { feedback.textContent = error.message; return; }
      adding = false;
      search.value = '';
      refresh(`已移入 ${count} 个连接`);
      search.focus();
      return;
    }
    if (action === 'move') return openMove([...selected]);
    if (action === 'new') { dialog.close(); return onNew(scope || ''); }
    if (['add', 'rename', 'remove'].includes(action)) return editGroup(action);
    if (action === 'up' || action === 'down') {
      try { store.reorder(scope, action === 'up' ? -1 : 1); }
      catch (error) { feedback.textContent = error.message; return; }
      refresh('分组顺序已保存');
      const current = settings.querySelector('[aria-pressed=true]');
      current.scrollIntoView({ block: 'nearest' });
      if (element.disabled) current.focus();
    }
    if (element.parentElement === settings || action === 'browse' || action === 'cancel') {
      adding = action === 'browse';
      if (element.parentElement === settings) scope = element.dataset.groupId ?? null;
      search.value = '';
      feedback.textContent = '';
      members.scrollTop = 0;
      render();
      if (adding) search.focus();
      else settings.querySelector('[aria-pressed=true]').focus();
    }
    if (action === 'clear') { search.value = ''; renderMembers(); search.focus(); }
  };
  dialog.addEventListener('cancel', event => {
    if (!adding) return;
    event.preventDefault();
    dialog.querySelector('[data-group-action=cancel]').click();
  });
  search.oninput = () => { members.scrollTop = 0; renderMembers(); };
  for (const input of [search, moveFilter]) input.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !input.value || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    input.value = '';
    input.oninput();
  });
  all.onchange = () => {
    selected.clear();
    for (const box of members.querySelectorAll('[data-pick]')) {
      box.checked = all.checked;
      if (all.checked) selected.add(box.dataset.pick);
    }
    updateSelection();
  };
  members.onchange = event => {
    const box = event.target.closest('[data-pick]');
    if (box) {
      if (box.checked) selected.add(box.dataset.pick);
      else selected.delete(box.dataset.pick);
      updateSelection();
      return;
    }
    const select = event.target.closest('select');
    if (!select) return;
    const id = select.dataset.groupConnection, index = visible.findIndex(p => p.id === id);
    try { store.move(id, select.value); refresh(`已移至「${store.nameFor(id)}」`); }
    catch (error) { feedback.textContent = error.message; renderMembers(); }
    queueMicrotask(() => {
      const rows = members.querySelectorAll('.app-select-trigger');
      (rows[Math.min(index, rows.length - 1)] || search).focus({ preventScroll: true });
    });
  };
  button.addEventListener('click', () => openManager());
  // Arrow keys browse without opening a connection. Alt+arrows are handled
  // by the reorder controller and composition keys stay with the IME.
  const plain = event => !(event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
    event.altKey || event.metaKey || event.ctrlKey || event.shiftKey);
  const visibleRows = selector => [...list.querySelectorAll(selector)].filter(node => node.getClientRects().length);
  filter.addEventListener('keydown', event => {
    if (!plain(event) || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    const results = visibleRows('[data-connection-id]');
    if (!results.length) return;
    event.preventDefault();
    if (event.key === 'Enter' && filter.value.trim() && results.length === 1) results[0].click();
    else results.at(event.key === 'ArrowUp' ? -1 : 0).focus();
  });
  list.addEventListener('keydown', event => {
    if (!plain(event) || !event.target.matches('summary, [data-connection-id]')) return;
    const group = event.target.closest('details');
    if (event.key === 'Escape') { event.preventDefault(); filter.focus(); return; }
    if (group && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      const summary = group.querySelector('summary');
      event.preventDefault();
      if (event.target !== summary) {
        if (event.key === 'ArrowLeft') summary.focus();
      } else if (group.open !== (event.key === 'ArrowRight')) summary.click();
      else if (group.open) group.querySelector('[data-connection-id]')?.focus();
      return;
    }
    if (!['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const rows = visibleRows('summary, [data-connection-id]');
    const index = rows.indexOf(event.target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
      index + (event.key === 'ArrowUp' ? -1 : 1);
    (next < 0 ? filter : rows[next])?.focus();
  });
  list.addEventListener('click', event => {
    const manage = event.target.closest('[data-manage-group]');
    if (manage) return openManager(manage.dataset.manageGroup);
    const add = event.target.closest('[data-new-in-group]');
    if (add) return onNew(add.dataset.newInGroup);
    const summary = event.target.closest('.connection-group > summary');
    if (!summary || !list.contains(summary)) return;
    event.preventDefault();
    const details = summary.parentElement, open = !details.open;
    try {
      if (details.dataset.searching !== 'true') {
        if (event.altKey) store.collapseAll(!open);
        else store.collapse(details.dataset.connectionGroup, !open);
      }
      if (event.altKey) for (const group of list.querySelectorAll('details')) group.open = open;
      else details.open = open;
    } catch (error) { onError(error); }
  });
  return {
    open: id => id ? openMove([id]) : openManager(),
    nameFor: store.nameFor, groupFor: store.groupFor, groups: () => store.snapshot().groups,
    moveTo: store.move,
    render(profiles, renderCard, query) {
      const { groups, collapsed } = store.snapshot();
      if (!groups.length) return profiles.map(renderCard).join('');
      const searching = Boolean(query.trim()), buckets = new Map(groups.map(g => [g.id, []]));
      buckets.set('', []);
      for (const profile of profiles) buckets.get(store.groupFor(profile.id)).push(profile);
      return [...groups, { id: '', name: '未分组' }].map(group => {
        const items = buckets.get(group.id);
        if (!items.length && searching) return '';
        const id = escape(group.id), title = escape(group.name);
        return `<div class="connection-folder">
          <details class="connection-group" data-connection-group="${id}" data-searching="${searching}"${searching || !collapsed.includes(group.id) ? ' open' : ''}>
            <summary title="${title} · Alt 点击可全部展开或收起">${chevron}${id ? folder : inbox}<span class="connection-group-name">${title}</span><small>${items.length}</small></summary>
            <div class="connection-group-items">${items.length ? items.map(renderCard).join('') : '<p class="connection-group-empty">拖动连接到这里</p>'}</div>
          </details>
          <div class="folder-actions">
            <button class="icon-btn" data-new-in-group="${id}" title="在「${title}」中新建连接" aria-label="在「${title}」中新建连接">${icon(Plus)}</button>
            <button class="icon-btn" data-manage-group="${id}" title="管理「${title}」" aria-label="管理「${title}」">${icon(Pencil)}</button>
          </div></div>`;
      }).join('');
    },
  };
}
