import { bindPaletteInput, paletteFeedback, selectPaletteOption } from './command-palette-input.js';

const normalizeSearch = (value) => String(value ?? "").normalize("NFKC").toLocaleLowerCase().trim();

/** Match every search term and prefer titles over supplementary search metadata. */
export function filterCommands(commands, query = "") {
  const search = normalizeSearch(query);
  if (!search) return commands.slice();
  const terms = search.split(/\s+/u).filter(Boolean);
  return commands
    .map((command, index) => {
      const title = normalizeSearch(command.title);
      const keywords = normalizeSearch(Array.isArray(command.keywords) ? command.keywords.join(" ") : command.keywords);
      const description = normalizeSearch(command.description);
      const group = normalizeSearch(command.group);
      let score = 0;
      for (const term of terms) {
        if (title === term) score += 120;
        else if (title.startsWith(term)) score += 100;
        else if (title.includes(term)) score += 80;
        else if (keywords.includes(term)) score += 50;
        else if (description.includes(term)) score += 25;
        else if (group.includes(term)) score += 10;
        else return null;
      }
      if (search && title === search) score += 100;
      return { command, index, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ command }) => command);
}

export function groupCommands(commands, query) {
  const groups = new Map();
  for (const command of filterCommands(commands, query)) {
    const name = command.group || "操作";
    if (!groups.has(name)) groups.set(name, { name, members: [], disabled: true });
    const group = groups.get(name);
    group.members.push(command);
    if (!command.disabled) group.disabled = false;
  }
  // On the launcher, a whole group of query tools may be unavailable.
  // Keep it searchable without pushing usable connections below the fold.
  const grouped = [...groups.values()];
  return normalizeSearch(query) ? grouped : grouped.sort((a, b) => Number(a.disabled) - Number(b.disabled));
}

let paletteSequence = 0;

/** Creates a local dialog. The caller owns global shortcuts and available actions. */
export function createCommandPalette({ getCommands, onError = console.error, title = '快速操作', subtitle = '', placeholder = '搜索命令、连接或查询…', emptyTitle = '未找到匹配的操作', emptyDescription = '可按操作名称、连接名或数据库名搜索。', actionLabel = '执行' }) {
  const prefix = `command-palette-${++paletteSequence}`;
  const dialog = document.createElement("dialog");
  dialog.className = "command-palette";
  dialog.setAttribute("aria-labelledby", `${prefix}-title`);
  dialog.innerHTML = `
    <div class="command-palette-heading">
      <h2 id="${prefix}-title"></h2>
      <span></span>
    </div>
    <div class="command-palette-search">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
      <input type="text" role="combobox" aria-label="搜索快速操作" aria-autocomplete="list" aria-controls="${prefix}-list" aria-expanded="false" placeholder="输入命令或名称…" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button type="button" class="command-palette-close" tabindex="0" aria-label="关闭快速操作" title="关闭（Esc）"><kbd>Esc</kbd></button>
    </div>
    <div class="command-palette-results" id="${prefix}-list" role="listbox" aria-label="可用操作"></div>
    <div class="command-palette-empty" hidden>
      <strong></strong>
      <span></span>
    </div>
    <div class="command-palette-footer">
      <span><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>↵</kbd> 执行</span>
      <span class="command-palette-count" role="status" aria-live="polite" aria-atomic="true"></span>
    </div>`;
  document.body.append(dialog);

  const input = dialog.querySelector("input");
  const results = dialog.querySelector(".command-palette-results");
  const empty = dialog.querySelector(".command-palette-empty");
  const count = dialog.querySelector(".command-palette-count");
  dialog.querySelector('h2').textContent = title;
  dialog.querySelector('.command-palette-heading > span').textContent = subtitle;
  results.setAttribute('aria-label', title);
  dialog.querySelector('.command-palette-close').setAttribute('aria-label', `关闭${title}`);
  input.placeholder = placeholder;
  input.setAttribute('aria-label', `搜索${title}`);
  dialog.querySelector('.command-palette-footer > span:first-child').lastChild.textContent = ` ${actionLabel}`;
  let commands = [];
  let visible = [];
  let selectedIndex = -1;
  let previousFocus = null;

  const restoreFocus = () => {
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    const target = previousFocus;
    previousFocus = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
  };

  const close = () => {
    if (!dialog.open) return;
    dialog.close();
    restoreFocus();
  };

  const select = (index, scroll = true) => {
    selectedIndex = index;
    const option = index < 0 ? null : results.querySelector(`[data-index="${index}"]`);
    selectPaletteOption(input, option, scroll);
  };

  const run = (index) => {
    const command = visible[index];
    if (!command || command.disabled || typeof command.run !== "function") return;
    close();
    try {
      Promise.resolve(command.run()).catch(onError);
    } catch (error) {
      onError(error);
    }
  };

  const render = () => {
    const groups = groupCommands(commands, input.value);
    // Keep keyboard movement in the same order as the grouped visual results.
    visible = groups.flatMap(group => group.members);
    results.replaceChildren();
    let index = 0;
    for (const { name, members, disabled } of groups) {
      const group = document.createElement("div");
      group.className = "command-palette-group";
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", name);
      const heading = document.createElement("div");
      heading.className = "command-palette-group-title";
      heading.textContent = disabled ? `${name} · 暂不可用` : name;
      heading.setAttribute("aria-hidden", "true");
      group.append(heading);
      for (const command of members) {
        const optionIndex = index++;
        const option = document.createElement("button");
        option.type = "button";
        option.className = "command-palette-option";
        option.id = `${prefix}-option-${optionIndex}`;
        option.dataset.index = String(optionIndex);
        option.tabIndex = -1;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");
        option.setAttribute("aria-disabled", String(Boolean(command.disabled)));
        option.disabled = Boolean(command.disabled);
        const copy = document.createElement("span");
        copy.className = "command-palette-copy";
        const title = document.createElement("span");
        title.className = "command-palette-option-title";
        title.textContent = command.title;
        title.title = command.title;
        copy.append(title);
        if (command.description) {
          const description = document.createElement("span");
          description.className = "command-palette-description";
          description.textContent = command.description;
          description.title = command.description;
          copy.append(description);
        }
        option.append(copy);
        if (command.shortcut) {
          const shortcut = document.createElement("kbd");
          shortcut.className = "command-palette-shortcut";
          shortcut.textContent = command.shortcut;
          option.append(shortcut);
        }
        option.addEventListener("pointermove", () => {
          if (!command.disabled && selectedIndex !== optionIndex) select(optionIndex, false);
        });
        // Keep input focus so typing can continue immediately after pointer navigation.
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        option.addEventListener("click", () => run(optionIndex));
        group.append(option);
      }
      results.append(group);
    }
    empty.hidden = visible.length > 0;
    if (!visible.length) {
      empty.querySelector('strong').textContent = commands.length ? '没有匹配项' : emptyTitle;
      empty.querySelector('span').textContent = commands.length ? '调整关键词或清空搜索。' : emptyDescription;
    }
    count.textContent = `${visible.length} 项`;
    results.scrollTop = 0;
    const first = visible.findIndex(command => !command.disabled);
    feedback(visible.length > 0, first >= 0);
    select(first, dialog.open);
  };

  const feedback = paletteFeedback(input, results, dialog.querySelector(".command-palette-footer > span"), render);
  const open = (initialQuery = "", trigger = document.activeElement) => {
    try {
      commands = getCommands();
      if (!dialog.open) previousFocus = trigger;
      input.value = String(initialQuery ?? "");
      render();
      if (!dialog.open) dialog.showModal();
      input.focus({ preventScroll: true });
      if (selectedIndex > 0) select(selectedIndex);
    } catch (error) {
      onError(error);
    }
  };

  bindPaletteInput({
    input, dialog, render, items: () => visible, selected: () => selectedIndex,
    select, confirm: run, close,
  });
  dialog.querySelector(".command-palette-close").addEventListener("click", close);
  dialog.addEventListener("close", () => {
    if (!dialog.open) restoreFocus();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
  });

  return { open, close, toggle: () => dialog.open ? close() : open() };
}
