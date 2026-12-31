import assert from 'node:assert/strict';
import test from 'node:test';
import { formatShortcut } from '../src/shortcut-labels.js';

test('Mac shortcut labels retain command symbols', () => {
  for (const platform of ['MacIntel', 'macOS', 'MacPPC', 'iPad']) {
    assert.equal(formatShortcut('⌘ K · ⌘ ⇧ P', platform), '⌘ K · ⌘ ⇧ P');
  }
});

test('Windows and Linux shortcut labels replace every command symbol', () => {
  for (const platform of ['Win32', 'Windows', 'Linux x86_64', 'Linux', '']) {
    assert.equal(formatShortcut('⌘ K · ⌘ ⇧ P', platform), 'Ctrl K · Ctrl Shift P');
  }
});

test('formatting has no implicit navigator dependency and preserves non-command shortcut text', () => {
  assert.equal(formatShortcut('Enter / F2 / Alt+↑', 'Windows'), 'Enter / F2 / Alt+↑');
  assert.equal(formatShortcut('⌘ S'), 'Ctrl S');
  assert.equal(formatShortcut(null, 'MacIntel'), '');
});

test('dual-platform and multi-key shortcuts stay readable on each platform', () => {
  const label = '⌘/Ctrl+S · ⌘ / Ctrl 多选 · Ctrl 或 ⌘ + Enter · ⌘ ⇧ K · ⌥ ↵';
  assert.equal(formatShortcut(label, 'MacIntel'), '⌘+S · ⌘ 多选 · ⌘ + Enter · ⌘ ⇧ K · ⌥ ↵');
  for (const platform of ['Linux x86_64', 'Win32']) {
    const translated = formatShortcut(label, platform);
    assert.equal(translated, 'Ctrl+S · Ctrl 多选 · Ctrl + Enter · Ctrl Shift K · Alt Enter');
    assert.equal(formatShortcut(translated, platform), translated);
  }
});
