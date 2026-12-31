import { shortcutLabel } from './shortcut-labels.js';

// The footer should only advertise actions that currently work. With no
// matches, offer a way back to the list without dismissing the dialog.
export function paletteFeedback(input, list, hints, render) {
  for (const key of hints.querySelectorAll('kbd')) key.textContent = shortcutLabel(key.textContent);
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.tabIndex = 0;
  reset.className = 'palette-reset';
  reset.textContent = '清空搜索';
  reset.hidden = true;
  hints.after(reset);
  reset.addEventListener('click', () => {
    input.value = '';
    render();
    input.focus({ preventScroll: true });
  });
  return (hasMatches, canConfirm = hasMatches, canReset = true) => {
    list.hidden = !hasMatches;
    input.setAttribute('aria-expanded', String(hasMatches));
    hints.hidden = !canConfirm;
    reset.hidden = !canReset || canConfirm || !input.value;
  };
}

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
  dialog.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (!event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        input.focus({ preventScroll: true });
        input.select();
      }
      return;
    }
    if (event.key !== 'Tab') return;
    // A top-layer dialog can still tab to browser chrome in a WebView.
    const controls = [...dialog.querySelectorAll('input, button:not([role="option"])')]
      .filter(node => !node.disabled && node.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
    }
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
