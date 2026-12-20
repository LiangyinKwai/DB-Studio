import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCellUpdateSql, buildPrimaryKeyPredicate, getCellEditCapability, sqlTypedValueLiteral } from '../src/cell-edit.js';
import { sqlTransactionAction } from '../src/sql-execution.js';
import { readRowInput } from '../src/row-input.js';

const key = { driver: 'sqlite', schema: 'main', name: 'events', primaryKeys: ['k'], columns: ['k', 'note'] };
const update = (row, sqliteTypes, value, fields = {}) => buildCellUpdateSql({
  ...key, row, sqliteTypes, column: 'note', value, ...fields,
});

test('SQLite routes only stand-alone supported transaction statements', () => {
  for (const [sql, action] of [
    ['-- open\nBEGIN transaction;', 'begin'], ['COMMIT;', 'commit'], ['END TRANSACTION', 'commit'],
    ['ROLLBACK /* user request */ TRANSACTION;', 'rollback'], ['START TRANSACTION', null],
    ['BEGIN IMMEDIATE', null], ['BEGIN; INSERT INTO t VALUES (1);', null], ['ROLLBACK TO x', null],
    ['SELECT "BEGIN"', null], ['END; BEGIN', null], ['BEGIN WORK', null],
  ]) assert.equal(sqlTransactionAction(sql, 'sqlite'), action, sql);
  assert.equal(sqlTransactionAction('END', 'mysql'), null);
});

test('SQLite quotes identifiers and literals and preserves the full signed integer range', () => {
  const sql = update(['-9223372036854775808', null], 'in', "O'Brien\n中文", { name: 'my"table' });
  assert.match(sql, /^UPDATE OR ABORT "main"\."my""table" SET "note" = 'O''Brien\n中文'/);
  assert.match(sql, /"k" IS -9223372036854775808 AND "note" IS NULL RETURNING \*;$/);
  assert.match(update(['9223372036854775807', 'abc'], 'it', null), /SET "note" = NULL.* IS 9223372036854775807 /);
  for (const value of ['9223372036854775808', '-9223372036854775809', '1 OR 1', '1.1', '1e3', '', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => update([value, null], 'in', 'x'));
  }
  assert.throws(() => update(['one', 'abc'], 'tt', 'x\0y'));
  assert.throws(() => update(['one', 'abc'], 'tt', 'x', { schema: 'temp' }));
  assert.throws(() => update(['one', 'abc'], 'tt', null, { column: 'k' }));
});

test('SQLite uses actual storage classes for typed keys, BLOB edits and current time', () => {
  const literal = (value, type, storage) => sqlTypedValueLiteral(value, type, 'sqlite', { storage });
  const binary = { $dbStudio: 'sqlite-binary', hex: '00ff' };
  assert.match(update([binary, binary], 'bb', '0x12ab'), /SET "note" = X'12ab'.*"k" IS X'00ff'.*"note" IS X'00ff'/);
  assert.match(update([1.5, '0x00'], 'rt', '0x2a'), /SET "note" = '0x2a'.*"k" IS 1.5 /);
  assert.equal(literal('0x', 'BLOB'), "X''");
  assert.equal(literal('0x00', 'BLOB', 't'), "'0x00'");
  assert.equal(literal('00077', 'BLOB', 'i'), '77');
  assert.equal(literal('00077', 'TEXT'), "'00077'");
  assert.equal(literal('3', '', 'r'), '3.0');
  assert.equal(literal('false', 'boolean'), '0');
  assert.equal(literal('', 'text'), "''");
  assert.equal(literal(null, 'BLOB'), 'NULL');
  for (const data of ['0x7', "0xff' OR 1", 'not hex']) assert.throws(() => literal(data, 'BLOB'));
  assert.throws(() => literal('9223372036854775808', 'INTEGER'));
  const input = { dataset: { mutationValue: 'current' }, value: 'CURRENT_TIME' };
  assert.equal(readRowInput(input, 'TIME', 'sqlite').expression, 'CURRENT_TIME');
});

test('SQLite grid needs a writable base table with complete non-null primary key metadata', () => {
  const browse = { ...key, kind: 'table', columns: [
    { name: 'k', primaryKey: true }, { name: 'note', dataType: 'TEXT', nullable: true },
  ] };
  const result = { executed: true, columns: key.columns, rows: [['1', 'old']], sqliteTypes: ['it'] };
  const tab = { mode: 'write', connectionId: 'file', browse, result };
  const check = (overrides = {}) => getCellEditCapability({ ...tab, ...overrides }, { rowIndex: 0, columnIndex: 1 }, 'sqlite');
  assert.ok(check().editable && check().allowNull && check().allowEmpty);
  for (const overrides of [
    { mode: 'read' }, { browse: null, result: { ...result, editTable: browse } },
    { browse: { ...browse, kind: 'view' } }, { browse: { ...browse, primaryKeys: [] } },
    { browse: { ...browse, columns: [browse.columns[0], { ...browse.columns[1], generated: true }] } },
    { result: { ...result, sqliteTypes: [] } }, { result: { ...result, transactionRolledBack: true } },
    { result: { ...result, rows: [[null, 'a']], sqliteTypes: ['nt'] } },
  ]) assert.equal(check(overrides).editable, false);
  assert.throws(() => buildPrimaryKeyPredicate({ ...key, row: [null, 'a'], sqliteTypes: 'nt' }));
});

// Node 22.13+ can execute the exact SQL produced by the renderer without an
// installed SQLite CLI. Earlier Node releases still run the pure JS checks.
const sqlite = process.getBuiltinModule?.('node:sqlite');
test('SQLite distinguishes integer and text keys with identical display values and rejects stale data', { skip: !sqlite }, t => {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE events(k PRIMARY KEY ON CONFLICT REPLACE, note TEXT COLLATE NOCASE);
    INSERT INTO events VALUES(1, 'old'), ('1', 'old'), (X'31', 'old'), (1.5, 'old')`);
  const changes = sql => db.prepare(sql).all().length;
  assert.equal(changes(update(['1', 'old'], 'it', 'integer')), 1);
  assert.equal(changes(update(['1', 'old'], 'tt', 'text')), 1);
  assert.equal(changes(update([{ $dbStudio: 'sqlite-binary', hex: '31' }, 'old'], 'bt', 'blob')), 1);
  assert.equal(changes(update([1.5, 'old'], 'rt', 'real')), 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events WHERE typeof(k) = note').get().n, 4);
  assert.equal(changes(update(['1', 'INTEGER'], 'it', 'stale')), 0);
  assert.equal(changes(update(['1', 'integer'], 'it', 'new')), 1);
  assert.throws(() => changes(update(['1', 'text'], 'tt', '1', { column: 'k', dataType: 'INTEGER' })), /UNIQUE/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 4);
});
