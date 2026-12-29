import test from 'node:test';
import assert from 'node:assert/strict';
import { characterCount, postgresErrorRange } from '../src/sql-position.js';

test('PostgreSQL offsets cover the indicated token and preserve the executed selection', () => {
  const prefix = "SELECT '🎁';\n   ";
  const sql = "/* 🎋 */ SELECT '🧪',\n  naem, \"错\"\"列\" FROM products;";
  const script = prefix + sql + '\nCOMMIT;';
  for (const text of ['naem', '"错""列"', 'FROM', ';', '🧪']) {
    const offset = sql.indexOf(text);
    const { from, to } = postgresErrorRange(sql, offset, prefix.length);
    assert.equal(script.slice(from, to), text);
    assert.equal(from, script.indexOf(text, prefix.length));
  }
  assert.equal(characterCount('🍐新列🌱'), 4);
  assert.equal(characterCount('id, price'), 9);
});

test('end of input and incomplete tokens do not invent or split a range', () => {
  const sql = "SELECT '🐈";
  const offset = sql.indexOf("'");
  assert.deepEqual(postgresErrorRange(sql, offset), { from: offset, to: offset + 1 });
  assert.deepEqual(postgresErrorRange(sql, sql.length), { from: sql.length, to: sql.length });
  assert.deepEqual(postgresErrorRange('SELECT\n', 6), { from: 6, to: 6 });
  for (const invalid of [undefined, NaN, -1, null, 3.5, sql.length + 1, sql.length - 1, '1']) {
    assert.equal(postgresErrorRange(sql, invalid), null);
  }
  assert.equal(postgresErrorRange(sql, 1, Number.MAX_SAFE_INTEGER), null);
  const long = 'SELECT ' + 'a'.repeat(160000);
  assert.deepEqual(postgresErrorRange(long, 7), { from: 7, to: 8 });
});

test('PostgreSQL undefined-column cursors refine simple alias references and preserve all other offsets', () => {
  const message = '查询失败（42703）：Spalte unbekannt';
  const base = 15;
  for (const sql of ['SELECT a.naem', 'SELECT "🧪".naem', 'SELECT a /* x */ .\nnaem']) {
    const from = sql.indexOf('naem');
    assert.deepEqual(postgresErrorRange(sql, 7, base, message), { from:base+from, to:base+from+4 });
    assert.deepEqual(postgresErrorRange(sql, from, base, message), { from:base+from, to:base+from+4 });
  }
  for (const sql of ['SELECT a.b.c', 'SELECT a.*', 'SELECT a.name()', 'SELECT a.']) {
    assert.deepEqual(postgresErrorRange(sql, 7, base, message), { from:22, to:23 });
  }
  assert.deepEqual(postgresErrorRange('SELECT a.naem', 7, base, '查询失败（42P01）：relation missing'), { from:22, to:23 });
});
