// A wide import may have hundreds of selects with exactly the same
// choices. Inactive controls only need the placeholder and current value.
// Each open menu reuses the catalog, including its search index.
const catalogs = new WeakMap();
const normalizeOption = text => text.normalize('NFKC').toLocaleLowerCase();

export function createSelectCatalog(entries) {
  const choices = entries.map(([value, label], i) => ({
    value, label, index: i + 1, search: normalizeOption(label),
  }));
  const byValue = new Map(choices.map(choice => [choice.value, choice]));
  function prepare(select, value) {
    const item = byValue.get(value);
    const skip = select.options[0];
    if (item) select.replaceChildren(skip, new Option(item.label, item.value, false, true));
    else select.replaceChildren(skip);
  }
  const catalog = { choices, byValue, prepare };
  return (select, value) => {
    // Small menus stay native and complete, including any programmatic
    // readers of select.options outside the renderer.
    if (entries.length <= 96) {
      for (const { label, value } of choices) select.add(new Option(label, value));
      select.value = value;
    } else {
      catalogs.set(select, catalog);
      if (value) prepare(select, value);
    }
  };
}

/** Theme-aware, searchable single selects. The original select remains the data
 * source so dynamically generated forms keep their change/validation behavior. */
export function initAppSelects(root = document.body) {
  const controls = new WeakMap();
  let active = null, sequence = 0;
  function enhance(select) {
    if (controls.has(select) || select.multiple || select.size > 1) return;
    const catalog = catalogs.get(select);
    const trigger = document.createElement('button');
    trigger.type = 'button'; trigger.className = 'app-select-trigger';
    trigger.dataset.selectId = select.id || `app-select-${++sequence}`;
    trigger.setAttribute('aria-haspopup', 'listbox'); trigger.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span'); label.className = 'app-select-value'; trigger.append(label);
    const chevron = document.createElement('span'); chevron.className = 'app-select-chevron'; chevron.setAttribute('aria-hidden', 'true'); trigger.append(chevron);
    select.after(trigger); select.classList.add('app-select-source'); select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
    let panel, search, list, highlighted = -1, shown = [];
    function sync() {
      trigger.hidden = select.hidden;
      trigger.disabled = select.disabled;
      label.textContent = select.selectedOptions[0]?.label || '请选择';
      let accessible = select.getAttribute('aria-label');
      if (!accessible && select.labels?.length) {
        const copy = select.labels[0].cloneNode(true); copy.querySelectorAll('select,button').forEach(node => node.remove());
        accessible = copy.textContent.trim();
      }
      trigger.setAttribute('aria-label', `${accessible || '选择选项'}：${label.textContent}`);
      trigger.title = select.title || label.textContent;
      if (panel && (select.hidden || select.disabled || !select.isConnected || !trigger.getClientRects().length)) close();
      if (panel) render();
    }
    const selectedIndex = () => catalog ? catalog.byValue.get(select.value)?.index ?? 0 : select.selectedIndex;
    const options = () => catalog ? [
      { index: 0, value: '', label: select.options[0].label, search: normalizeOption(select.options[0].label) },
      ...catalog.choices,
    ] : [...select.options].map((option, index) => {
      const group = option.parentElement?.tagName === 'OPTGROUP' ? option.parentElement : null;
      return { index, label: option.label, disabled: option.disabled || group?.disabled, hidden: option.hidden || group?.hidden, group: group?.label || '' };
    });
    function position() {
      const rect = trigger.getBoundingClientRect(), width = Math.min(Math.max(rect.width, 216), window.innerWidth - 16);
      active.anchor = rect;
      const below = window.innerHeight - rect.bottom - 12, above = rect.top - 12;
      panel.style.width = `${width}px`; panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      const upward = below < 240 && above > below;
      panel.style.maxHeight = `${Math.max(80, Math.min(360, upward ? above : below))}px`;
      panel.style.top = upward ? 'auto' : `${rect.bottom + 6}px`;
      panel.style.bottom = upward ? `${window.innerHeight - rect.top + 6}px` : 'auto';
    }
    function highlight() {
      const current = list.querySelector(`[data-index="${highlighted}"]`);
      const previous = list.querySelector('.active');
      if (previous !== current) {
        previous?.classList.remove('active');
        current?.classList.add('active');
      }
      if (!current) return search.removeAttribute('aria-activedescendant');
      search.setAttribute('aria-activedescendant', current.id);
      // A popover still has DOM ancestors. Only move its options viewport.
      const bounds = list.getBoundingClientRect(), item = current.getBoundingClientRect();
      if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
      else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
    }
    function render() {
      const query = normalizeOption(search.value.trim());
      const selected = selectedIndex();
      shown = options().filter(option => !option.hidden &&
        (!query || (option.search ?? normalizeOption(`${option.label} ${option.group}`)).includes(query)));
      if (!shown.some(option => option.index === highlighted && !option.disabled)) highlighted = shown.find(option => !option.disabled)?.index ?? -1;
      const items = document.createDocumentFragment();
      let group, block;
      // Keep all choices searchable and in the accessibility tree. Browsers
      // can defer layout of offscreen blocks, including long wrapping labels.
      const grouped = catalog && shown.length > 128;
      const blockSize = 48;
      for (const [i, option] of shown.entries()) {
        if (grouped && i % blockSize === 0) {
          block = document.createElement('div');
          block.className = 'app-select-block';
          block.style.setProperty('--option-count', Math.min(blockSize, shown.length - i));
          items.append(block);
        }
        if (option.group && option.group !== group) { const heading = document.createElement('div'); heading.className = 'app-select-group'; heading.textContent = option.group; items.append(heading); }
        group = option.group;
        const row = document.createElement('div'); row.className = 'app-select-option'; row.id = `${list.id}-${option.index}`; row.dataset.index = option.index;
        if (catalog) row.dataset.value = option.value;
        row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(option.index === selected));
        row.setAttribute('aria-disabled', String(Boolean(option.disabled)));
        const check = document.createElement('span'); check.className = 'app-select-check'; check.textContent = option.index === selected ? '✓' : ''; check.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span'); text.textContent = option.label; row.append(check, text); row.title = option.label;
        (block || items).append(row);
      }
      if (!shown.length) { const empty = document.createElement('div'); empty.className = 'app-select-empty'; empty.textContent = '没有匹配的选项'; items.append(empty); }
      list.replaceChildren(items);
      highlight();
    }
    function close(focus = false) {
      if (!panel) return;
      panel.remove();
      panel = list = search = null;
      shown = [];
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-controls');
      if (active?.trigger === trigger) active = null;
      if (focus && trigger.isConnected && !trigger.disabled) trigger.focus();
    }
    function choose(index) {
      const option = options()[index];
      if (!option || option.disabled || option.hidden) return;
      const changed = selectedIndex() !== index;
      close(true);
      // Updating a live panel used to rebuild the entire menu twice just
      // before removing it. The value setters also refresh the trigger.
      if (catalog) select.value = option.value;
      else select.selectedIndex = index;
      if (changed) { select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    function open() {
      sync(); if (trigger.disabled || trigger.hidden) return;
      active?.close();
      panel = document.createElement('div'); panel.className = 'app-select-panel'; panel.setAttribute('popover', 'manual');
      search = document.createElement('input'); search.type = 'search'; search.className = 'app-select-search'; search.placeholder = '搜索选项…'; search.autocomplete = 'off';
      search.setAttribute('aria-label', '搜索下拉选项'); search.setAttribute('role', 'combobox'); search.setAttribute('aria-expanded', 'true'); search.setAttribute('aria-autocomplete', 'list');
      list = document.createElement('div'); list.className = 'app-select-options'; list.id = `${trigger.dataset.selectId}-options`; list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', trigger.getAttribute('aria-label')); search.setAttribute('aria-controls', list.id); trigger.setAttribute('aria-controls', list.id);
      panel.append(search, list); (select.closest('dialog') || root).append(panel);
      panel.showPopover?.(); trigger.setAttribute('aria-expanded', 'true');
      active = { trigger, close, sync, panel }; highlighted = selectedIndex();
      position(); render(); search.focus({ preventScroll: true });
      let composing = false;
      search.addEventListener('compositionstart', () => { composing = true; });
      search.addEventListener('compositionend', event => {
        composing = false;
        if (event.target === search) render();
      });
      search.addEventListener('input', event => {
        if (event.target === search && !composing && !event.isComposing) render();
      });
      list.addEventListener('pointerdown', event => {
        if (event.target.closest('[data-index]')) event.preventDefault();
      });
      list.addEventListener('pointermove', event => {
        const row = event.target.closest('[data-index]');
        if (!row || row.getAttribute('aria-disabled') === 'true') return;
        const index = Number(row.dataset.index);
        if (index !== highlighted) { highlighted = index; highlight(); }
      });
      list.addEventListener('click', event => {
        const row = event.target.closest('[data-index]');
        if (row) { event.preventDefault(); choose(Number(row.dataset.index)); }
      });
      panel.addEventListener('keydown', event => {
        if (composing || event.isComposing || event.keyCode === 229) {
          if (event.key === 'Escape') event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
        else if (event.key === 'Tab') { close(true); }
        else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (highlighted >= 0) choose(highlighted); }
        else if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.stopPropagation();
          event.preventDefault(); const enabled = shown.filter(option => !option.disabled), at = enabled.findIndex(option => option.index === highlighted);
          highlighted = enabled[event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 : Math.max(0, Math.min(enabled.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.index ?? -1;
          highlight();
        }
      });
    }
    trigger.addEventListener('click', event => { event.preventDefault(); if (panel) close(true); else open(); });
    trigger.addEventListener('keydown', event => { if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); } });
    select.addEventListener('change', sync);
    // JS assignments to value/selectedIndex do not generate DOM mutations.
    for (const key of ['value', 'selectedIndex']) {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, key);
      Object.defineProperty(select, key, {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(value) {
          if (catalog && key === 'value' && select.value !== value) catalog.prepare(select, value);
          descriptor.set.call(this, value);
          sync();
        },
      });
    }
    controls.set(select, { sync }); sync();
  }
  root.querySelectorAll('select').forEach(enhance);
  const observer = new MutationObserver(records => {
    const changed = new Set();
    for (const record of records) {
      // Menu contents are renderer-owned and never contain native selects.
      if (record.target.closest?.('.app-select-panel')) continue;
      const select = record.target.closest?.('select'); if (select) changed.add(select);
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches('select')) enhance(node);
        node.querySelectorAll('select').forEach(enhance);
      }
    }
    changed.forEach(select => controls.get(select)?.sync());
    if (active && (!active.trigger.isConnected || !active.trigger.getClientRects().length)) active.close();
  });
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'disabled', 'selected', 'label', 'value', 'aria-label', 'title'] });
  document.addEventListener('pointerdown', event => { if (active && !active.panel.contains(event.target) && !active.trigger.contains(event.target)) active.close(); }, true);
  // A previous dialog can finish closing after a new one has opened.
  document.addEventListener('close', event => {
    if (active && event.target.contains(active.trigger)) active.close();
  }, true);
  root.addEventListener('reset', event => queueMicrotask(() => event.target.querySelectorAll('select').forEach(select => controls.get(select)?.sync())));
  window.addEventListener('resize', () => active?.close());
  document.addEventListener('scroll', event => {
    if (!active || !event.target.contains(active.trigger)) return;
    // Scrolling a mapping into view can enqueue a scroll event *before*
    // the click which opens its picker. Only close if the anchor moved.
    const { trigger, anchor } = active;
    const rect = trigger.getBoundingClientRect();
    if (rect.left !== anchor.left || rect.top !== anchor.top || rect.bottom !== anchor.bottom) active.close();
  }, true);
}
