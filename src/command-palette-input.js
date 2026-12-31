// All three search dialogs keep keyboard focus in the input. Moving through
// a long list should touch only the old and new rows.
export function selectPaletteOption(input, option, scroll) {
  const previousId = input.getAttribute('aria-activedescendant');
  if (previousId && previousId !== option?.id) {
    input.ownerDocument.getElementById(previousId)?.setAttribute('aria-selected', 'false');
  }
  if (!option) {
    input.removeAttribute('aria-activedescendant');
    return;
  }
  option.setAttribute('aria-selected', 'true');
  input.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
}

function move(items, current, key) {
  const step = key === 'ArrowUp' || key === 'End' ? -1 : 1;
  let index = key === 'Home' ? -1 : key === 'End' ? items.length : current;
  for (let i = 0; i < items.length; i++) {
    index = (index + step + items.length) % items.length;
    if (!items[index].disabled) return index;
  }
  return -1;
}

export function bindPaletteInput({ input, dialog, render, items, selected, select, confirm, close, signal }) {
  const options = { signal };
  // In some WebViews keydown.isComposing is false on the confirming key.
  // Don't execute a command, dismiss the dialog or filter incomplete text.
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; }, options);
  input.addEventListener('compositionend', () => {
    composing = false;
    if (dialog.open) render();
  }, options);
  input.addEventListener('input', event => {
    if (!composing && !event.isComposing) render();
  }, options);
  input.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.preventDefault();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const index = selected();
      const item = items()[index];
      if (item && !item.disabled) confirm(index, event.shiftKey);
    } else if (!event.shiftKey && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const index = move(items(), selected(), event.key);
      if (index >= 0) select(index);
    }
  }, options);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!composing) close();
  }, options);
  dialog.addEventListener('close', () => {
    if (!dialog.open) composing = false;
  }, options);
}
