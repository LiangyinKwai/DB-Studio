import assert from 'node:assert/strict';
import test from 'node:test';
import { redisValueForCopy, redisTtlSummary, redisLocation } from '../src/redis-ui.js';
import { redisOperationTarget } from '../src/redis-key-operations.js';

test('Redis removals and score edits use the exact selected identity, not the sanitized form value', () => {
  const input = { action: 'remove', field: 'ab', value: 'a\nb', selection: '1' };
  assert.deepEqual(redisOperationTarget({ keyType: 'hash', entries: [{ field: 'ab' }, { field: 'a\r\nb' }] }, input),
    { field: 'a\r\nb', value: '' });
  for (const [keyType, action] of [['set', 'remove'], ['zset', 'remove'], ['zset', 'score']]) {
    assert.deepEqual(redisOperationTarget({ keyType, entries: [{ member: 'a\nb' }, { member: 'a\r\nb' }] }, { ...input, action }),
      { field: '', value: 'a\r\nb' });
  }
  assert.deepEqual(redisOperationTarget({ keyType: 'stream', entries: [{ id: '12-0' }, { id: '21-0' }] }, input),
    { field: '', value: '21-0' });
});

test('a missing Redis target cannot silently become an empty-string deletion', () => {
  const context = { keyType: 'set', entries: [{ member: '' }] };
  const input = { action: 'remove', field: '', value: 'manual' };
  assert.throws(() => redisOperationTarget(context, { ...input, selection: '2' }), /重新选择/);
  assert.equal(redisOperationTarget(context, { ...input, selection: '0' }).value, '');
  assert.equal(redisOperationTarget(context, { ...input, selection: '' }).value, 'manual');
});

test('Redis adds never reuse a picker target and TTL never includes hidden fields', () => {
  const selected = { keyType: 'hash', entries: [{ field: 'existing' }] };
  const input = { field: 'new', value: 'new data', selection: '0' };
  assert.deepEqual(redisOperationTarget(selected, { ...input, action: 'add' }), { field: 'new', value: 'new data' });
  assert.deepEqual(redisOperationTarget(selected, { ...input, action: 'ttl' }), { field: '', value: '' });
});

test('copy Redis values preserves exact string content and refuses partial or missing data', () => {
  for (const raw of ['', '  中文\r\n🙂 ', '{"id":9007199254740993}']) assert.equal(redisValueForCopy({ keyType: 'string', raw }), raw);
  assert.equal(redisValueForCopy({ keyType: 'hash', raw: ['field', 'value'] }), '[\n  "field",\n  "value"\n]');
  assert.throws(() => redisValueForCopy({ keyType: 'list', partial: true, raw: ['subset'] }), /部分内容/);
  assert.throws(() => redisValueForCopy({ keyType: 'string', truncated: true, raw: 'prefix' }), /部分内容/);
  assert.throws(() => redisValueForCopy({ keyType: 'none', raw: null }), /过期/);
});
test('Redis dialog target and TTL distinguish permanent, expired and unread metadata', () => {
  assert.equal(redisLocation({ connectionName: '开发', database: 15 }), '开发 · DB 15');
  assert.equal(redisTtlSummary(-1), '永久保留');
  assert.equal(redisTtlSummary(-2), 'Key 已不存在');
  assert.match(redisTtlSummary(600), /600 秒/);
  assert.match(redisTtlSummary(undefined), /尚未读取/);
});
