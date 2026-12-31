import test from 'node:test';
import assert from 'node:assert/strict';
import { movePreviewCell } from '../src/ai/import-preview.js';

test('import preview moves by record page and retains its column on partial pages', () => {
  const start = { row: 7, column: 8 };
  const full = movePreviewCell(start, 'PageDown', 19, 12);
  assert.deepEqual(full, { row: 17, column: 8 });
  assert.deepEqual(movePreviewCell(full, 'PageUp', 19, 12), start);
  assert.deepEqual(movePreviewCell(full, 'PageDown', 19, 12), { row: 19, column: 8 });
  assert.deepEqual(movePreviewCell(start, 'PageUp', 19, 12), { row: 1, column: 8 });
});

test('Home and End use the current row, modifier jumps use the full source', () => {
  const move = (key, modifier) => movePreviewCell({ row: 53, column: 13 }, key, 10000, 512, modifier);
  assert.deepEqual(move('Home'), { row: 53, column: 0 });
  assert.deepEqual(move('End'), { row: 53, column: 511 });
  assert.deepEqual(move('Home', true), { row: 1, column: 0 });
  assert.deepEqual(move('End', true), { row: 10000, column: 511 });
  assert.deepEqual(move('ArrowUp', true), { row: 1, column: 13 });
  assert.deepEqual(move('ArrowDown', true), { row: 10000, column: 13 });
  assert.deepEqual(move('ArrowLeft', true), move('Home'));
  assert.deepEqual(move('ArrowRight', true), move('End'));
});

test('preview navigation preserves copy shortcuts and cannot select row headers or missing records', () => {
  const first = { row: 1, column: 0 };
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
    assert.deepEqual(movePreviewCell(first, key, 1, 1), first);
  }
  assert.equal(movePreviewCell(first, 'c', 100, 100, true), null);
  assert.equal(movePreviewCell(first, 'ArrowDown', 0, 100), null);
  assert.equal(movePreviewCell(first, 'ArrowRight', 1, 0), null);
});
