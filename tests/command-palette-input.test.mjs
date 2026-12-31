import assert from 'node:assert/strict';
import test from 'node:test';
import { bindPaletteInput, selectPaletteOption } from '../src/command-palette-input.js';

function palette(items = [{}, {disabled: true}, {}]) {
  const input = new EventTarget(), dialog = new EventTarget();
  dialog.open = true;
  const actions = [];
  let current = items.findIndex(item => !item.disabled);
  bindPaletteInput({
    input, dialog, items: () => items, selected: () => current, select: index => { current = index; },
    render: () => actions.push('render'),
    close: () => actions.push('close'),
    confirm: (index, structure) => actions.push([index, !!structure]),
  });
  const key = (key, mods) => input.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }, mods));
  return { input, dialog, actions, key, current: () => current };
}

test('palette navigation wraps, skips unavailable items, and supports a secondary Shift+Enter action', () => {
  const { key, current, actions } = palette([{}, {disabled: true}, {}, {}, {disabled:true}]);
  for (const [name, expected] of [['ArrowUp', 3], ['ArrowDown', 0], ['ArrowDown', 2], ['End', 3], ['Home', 0]]) {
    assert.equal(key(name), false);
    assert.equal(current(), expected);
  }
  assert.equal(key('ArrowDown', {ctrlKey:true}), true);
  assert.equal(key('End', {shiftKey:true}), true);
  assert.equal(current(), 0);
  key('Enter', {shiftKey:true});
  assert.deepEqual(actions, [[0, true]]);
});

test('empty or entirely disabled palettes never dispatch the default action', () => {
  for (const entries of [[], [{disabled:true}]]) {
    const { key, current, actions } = palette(entries);
    for (const name of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter']) key(name);
    assert.equal(current(), -1);
    assert.deepEqual(actions, []);
  }
});

test('Chinese IME confirmation and cancellation never trigger a palette action', () => {
  const { key, input, dialog, current, actions } = palette();
  input.dispatchEvent(new Event('compositionstart'));
  input.dispatchEvent(new Event('input'));
  key('ArrowDown');
  key('Enter');
  assert.equal(key('Escape'), false);
  dialog.dispatchEvent(new Event('cancel'));
  assert.deepEqual(actions, []);
  assert.equal(current(), 0);
  input.dispatchEvent(new Event('compositionend'));
  key('Enter', { isComposing:true });
  key('Enter', { keyCode:229 });
  assert.deepEqual(actions, ['render']);
  key('Enter');
  dialog.dispatchEvent(new Event('cancel'));
  assert.deepEqual(actions, ['render', [0, false], 'close']);
});

test('visual selection and aria-activedescendant move together and clear on an empty result', () => {
  const attributes = new Map();
  const rows = new Map();
  for (const id of ['first','next']) {
    rows.set(id, {
      id, setAttribute(name, value) { this[name] = value; },
      scrollIntoView(options) { this.scroll = options.block; },
    });
  }
  const input = {
    getAttribute: key => attributes.get(key),
    setAttribute: (key, value) => attributes.set(key, value),
    removeAttribute: key => attributes.delete(key),
    ownerDocument: { getElementById: id => rows.get(id) },
  };
  selectPaletteOption(input, rows.get('first'), false);
  selectPaletteOption(input, rows.get('next'), true);
  assert.equal(rows.get('first')['aria-selected'], 'false');
  assert.equal(rows.get('first').scroll, undefined);
  assert.equal(rows.get('next')['aria-selected'], 'true');
  assert.equal(rows.get('next').scroll, 'nearest');
  assert.equal(attributes.get('aria-activedescendant'), 'next');
  selectPaletteOption(input, null, false);
  assert.equal(rows.get('next')['aria-selected'], 'false');
  assert.equal(attributes.has('aria-activedescendant'), false);
});
