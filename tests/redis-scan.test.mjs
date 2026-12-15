import test from 'node:test';
import assert from 'node:assert/strict';
import { keysPattern, scanMatchingKeys } from '../src/redis-scan.js';

test('KEYS keeps exactly one Redis pattern including quotes and escapes', () => {
  for (const pattern of ['shopify:event:*', '"foo bar:*"', "''", String.raw`a\ b\*`, String.raw`"a\"b"`])
    assert.equal(keysPattern('kEyS ' + pattern), pattern);
  for (const invalid of ['KEYS', 'KEYS a b', 'KEYS "a', 'KEYS a\\', 'KEYS *\nDEL a', 'HKEYS x'])
    assert.equal(keysPattern(invalid), null);
});

test('SCAN continues through empty pages, preserves cursor precision and deduplicates', async () => {
  const pages = [['18446744073709551615', []], ['2', ['x']], ['0', ['x', 'y']]];
  const calls = [], progress = [];
  const result = await scanMatchingKeys('abc:*', async sql => {
    calls.push(sql);
    return { raw: pages.shift() };
  }, () => false, (...args) => progress.push(args));
  assert.deepEqual(calls, ['0', '18446744073709551615', '2'].map(cursor => 'SCAN ' + cursor + ' MATCH abc:* COUNT 500'));
  assert.deepEqual(result.raw, ['x', 'y']);
  assert.deepEqual(progress, [[1, 0], [2, 1], [3, 2]]);
  assert.equal(result.truncated, false);
});

test('SCAN stops after cancellation, oversized output or invalid replies', async () => {
  let count = 0;
  const scan = (response, cancel = () => false) => scanMatchingKeys('*', async () => {
    count++;
    return response;
  }, cancel, () => {});
  await assert.rejects(scan({ raw: ['1', []] }, () => count > 0), /取消/);
  assert.equal(count, 1);
  await assert.rejects(scan({ raw: ['invalid', []] }), /游标/);
  await assert.rejects(scan({ raw: 'QUEUED' }), /游标/);
  const result = await scan({ raw: ['12', ['a', 'x'.repeat(600000)]] });
  assert.deepEqual(result.raw, ['a']);
  assert.equal(result.truncatedReason, 'result_size');
  assert.equal((await scan({ raw: ['12', ['partial']], truncated: true })).truncated, true);
  const capped = await scan({ raw: ['12', Array.from({ length: 10001 }, (_, i) => String(i))] });
  assert.equal(capped.rowCount, 10000);
  assert.equal(capped.truncatedReason, 'row_limit');
});
