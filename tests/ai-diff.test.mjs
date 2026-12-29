import assert from 'node:assert/strict';
import test from 'node:test';
import { changeRanges } from '../src/ai/diff.js';

test('SQL repair pairs changed spans on both sides and uses editor UTF-16 coordinates', () => {
  const before = "SELECT '🧭',\n  naem,\n  id,\n  naem FROM t;";
  const after = before.replaceAll('naem', 'label');
  const ranges = changeRanges(before, after);
  assert.deepEqual(ranges.map(({ before, after }) => [before.line, after.line]), [[2, 2], [4, 4]]);
  for (const range of ranges) {
    assert.equal(before.slice(range.before.from, range.before.to), 'naem');
    assert.equal(after.slice(range.after.from, range.after.to), 'label');
  }
  assert.equal(ranges[1].after.from, after.lastIndexOf('label'));
});

test('SQL repair keeps a matching anchor for inserts, deletes and multiline replacements', () => {
  const old = 'SELECT a,\n c\nFROM t;';
  const fixed = 'SELECT a,\n b,\n c\nFROM t;';
  const [add] = changeRanges(old, fixed);
  const [del] = changeRanges(fixed, old);
  assert.equal(add.before.from, add.before.to);
  assert.equal(del.after.from, del.after.to);
  assert.equal(fixed.slice(add.after.from, add.after.to), fixed.slice(del.before.from, del.before.to));
  const changes = changeRanges(old, fixed.replace('t;', 'products;'));
  assert.equal(changes.at(-1).after.line, 4);
  assert.equal(changes.at(-1).before.line, 3);
  assert.deepEqual(changeRanges(old, old), []);
  assert.equal(changeRanges(old, fixed.repeat(2000)), null);
});
