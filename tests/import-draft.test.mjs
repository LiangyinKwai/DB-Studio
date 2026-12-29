import test from 'node:test';
import assert from 'node:assert/strict';
import { tableValue } from '../src/ai/dialog.js';
import { describeImportValue, enumIssueGroups } from '../src/ai/import-cell.js';
import { createImportDraft } from '../src/import-draft.js';
import { importCellLiteral, buildImportSql, decodeJson } from '../src/data-transfer.js';
import { mappingInput, profileColumn, profileColumns } from '../src/ai/import.js';

const first = { row: 1, column: 0 }, last = { row: 2, column: 1 };
const table = {
  schema: 'public', name: 'a', kind: 'table',
  columns: [
    { name:'id', dataType:'bigint', primaryKey:true },
    { name:'value', dataType:'text', nullable:true },
  ],
};
const mapping = ['id','value'];

test('corrections are isolated, schema-aware, reversible, and preserve the original JS scalar types', () => {
  const data = decodeJson('[{"id":1,"value":true},{"id":9007199254740993}]');
  const draft = createImportDraft(data);
  assert.equal(draft.data.rows[0], data.rows[0]);
  assert.equal(draft.read(last).value, undefined);
  assert.equal(draft.edit(last, undefined), null);
  draft.edit(last, '');
  assert.notEqual(draft.data.rows[1], data.rows[1]);
  assert.equal(draft.data.rows[0], data.rows[0]);
  assert.equal(draft.size, 1);
  assert.equal(data.rows[1][1], undefined);
  assert.equal(draft.read(last).value, '');
  draft.edit(last, null);
  draft.edit(first, '00001');
  assert.equal(draft.size, 2);
  assert.ok(draft.has(first));
  assert.deepEqual(draft.cells, [last, first]);
  assert.equal(profileColumn(draft.data, 0).zeroRow, 1);
  assert.equal(profileColumn(data, 0).zeroRow, 0);
  assert.deepEqual(draft.undo(), first);
  assert.strictEqual(draft.read(first).value, 1);
  assert.equal(draft.size, 1);
  assert.deepEqual(draft.undo(), last);
  assert.equal(draft.read(last).value, '');
  assert.equal(draft.canRedo, true);
  draft.redo();
  assert.equal(draft.read(last).value, null);
  assert.match(buildImportSql(draft.data, mapping, table, 'postgres'), /9007199254740993.*NULL/);
  draft.restore(last);
  assert.equal(draft.size, 0);
  assert.equal(draft.canRedo, false);
  assert.match(buildImportSql(draft.data, mapping, table, 'postgres'), /9007199254740993.*DEFAULT/);
  assert.deepEqual(draft.data, data);
  assert.throws(() => draft.edit({ row:0, column:1 }, 'x'), /位置/);
  assert.throws(() => draft.edit(last, 9007199254740992), /文本/);
});

test('SQLite tagged exports keep storage flags synchronized across NULL, DEFAULT, BLOB and undo', () => {
  const data = { columns:['id','value'], rows:[['1','0x00'],['2',null]], sqliteTypes:['ib','in'] };
  const draft = createImportDraft(data);
  const sqlite = { ...table, schema:'main' };
  draft.edit(last,'0x4142','b');
  assert.deepEqual(draft.data.sqliteTypes, ['ib','ib']);
  assert.match(buildImportSql(draft.data, mapping, sqlite, 'sqlite'), /X'4142'/i);
  draft.edit(last,undefined);
  assert.deepEqual(draft.data.sqliteTypes, ['ib','in']);
  assert.doesNotMatch(buildImportSql(draft.data, mapping, sqlite, 'sqlite'), /DEFAULT/);
  draft.undo();
  assert.throws(() => draft.edit(first,'9','x'), /存储类型/);
  draft.edit(last, '', 't');
  assert.equal(draft.read(last).storage, 't');
  draft.restore(last);
  assert.deepEqual(draft.data, data);
});

test('the change list survives bounded undo eviction and never enters the mapping prompt', () => {
  const data = { columns:mapping, rows:[[1,'a'],[2,'b']] };
  const draft = createImportDraft(data);
  draft.edit(first, '0001');
  for (let i = 0; i < 150; i++) draft.edit(last, '本地修正-' + i);
  const payload = mappingInput(profileColumns(draft.data), table.columns, ['', ''], new Set());
  assert.doesNotMatch(JSON.stringify(payload), /本地修正|0001/);
  let steps = 0;
  while (draft.undo()) steps++;
  assert.equal(steps, 100);
  draft.restore(first);
  draft.restore(last);
  assert.equal(draft.size, 0);
  assert.deepEqual(draft.data, data);
});

test('single-cell validation and batch compilation share typed dialect literals', () => {
  assert.throws(() => importCellLiteral('0x123', { dataType:'bytea' }, 'postgres'), /十六进制/);
  assert.throws(() => importCellLiteral(undefined, table.columns[0], 'postgres'), /缺少必填/);
  assert.throws(() => importCellLiteral(null, table.columns[0], 'mysql'), /NULL/);
  assert.throws(() => importCellLiteral('2.5', table.columns[0], 'sqlite', 'i'), /整数/);
  for (const driver of ['postgres','mysql','sqlite']) {
    const text = "a',NULL); -- 这只是文本";
    const tableInfo = driver === 'sqlite' ? { ...table, schema:'main' } : table;
    const sql = buildImportSql({ columns:mapping, rows:[[1,text]] }, mapping, tableInfo, driver);
    assert.ok(sql.includes(importCellLiteral(text, table.columns[1], driver)));
  }
});

test('the local change list distinguishes omitted values, NULL, literals, BLOBs and newlines', () => {
  const show = value => describeImportValue({ value });
  assert.deepEqual([null, undefined, 'NULL', '', 'x\ny'].map(show),
    ['NULL', '默认值', '"NULL"', '""', '"x\\ny"']);
  assert.equal(describeImportValue({ value: '0xFF', storage:'b' }), 'BLOB · "0xFF"');
  assert.ok(show('a'.repeat(30000)).length < 320);
});

test('preview values preserve SQL null, text, spacing, binary summaries and whole Unicode characters', () => {
  for (const kind of ['import','sample']) {
    const show = value => tableValue(value, { kind });
    assert.deepEqual([null,'NULL','null','',undefined,'DEFAULT','"NULL"',' 收货中 ','普通文字'].map(show),
      ['NULL','"NULL"','"null"','""','DEFAULT','"DEFAULT"','"\\"NULL\\""','" 收货中 "','普通文字']);
    assert.equal(tableValue('1🍐3', { kind, limit:2 }), '1…');
    assert.equal(tableValue('1🍐3', { kind, limit:3 }), '1🍐…');
    assert.equal(show('BLOB · 3 B'), '"BLOB · 3 B"');
  }
  assert.equal(tableValue({ binaryBytes:3 }, { kind:'sample' }), 'BLOB · 3 B');
  assert.equal(tableValue('a\nb', { kind:'sample' }), '"a\\nb"');
  assert.equal(tableValue('a\nb'), 'a\nb');
});

test('repeated enum errors stay limited to an inspected column, row, exact text and error code', () => {
  const source = {
    columns:['source','other'],
    rows:[['bad','bad'],['bad','bad'],['bad ','bad'],['bad','bad'],['bad','bad'],
      ['valid','bad'],['bad','bad'],[null,'bad'],['other','bad']],
  };
  const draft = createImportDraft(source);
  const issue = (row, columns = ['state'], code = '22P02') => ({ row, columns, code });
  const groups = enumIssueGroups(draft, [issue(1),issue(2),issue(2),issue(3),issue(4,['state','other']),
    issue(5,['state'],'23505'),issue(6),issue(7,['other']),issue(8),issue(9)],
  ['state','other'], [{columns:['state','other'],labels:['valid','NULL','']}]);
  assert.deepEqual(groups(first), [1,2]);
  for (let row = 3; row <= 9; row++) assert.deepEqual(groups({row,column:0}), []);
  assert.deepEqual(groups({row:7,column:1}), []);
  draft.edit({row:9,column:0},'bad');
  assert.deepEqual(groups(first), [1,2]);
  assert.deepEqual(groups({row:9,column:0}), []);
  draft.edit({row:2,column:0},'changed');
  assert.deepEqual(groups(first), [1]);
  assert.throws(() => draft.replaceMatchingText(first,[1,2],'valid'), /已改变/);
  assert.equal(draft.read(first).value, 'bad');
  draft.undo();
  assert.deepEqual(groups(first), [1,2]);
  draft.replaceMatchingText(first, groups(first), 'NULL');
  assert.equal(draft.size, 3);
  assert.equal(draft.undoCount, 2);
  assert.deepEqual(draft.data.rows.slice(0,3), [['NULL','bad'],['NULL','bad'],['bad ','bad']]);
  assert.deepEqual(draft.undo(), first);
  assert.equal(draft.size, 1);
  assert.equal(draft.redoCount, 2);
  assert.deepEqual(draft.redo(), first);
  assert.equal(draft.size, 3);
  assert.equal(draft.data.rows[8][0], 'bad');
  assert.equal(source.rows[1][0], 'bad');
});

test('group correction is atomic on oversized, stale and invalid ranges, including group undo', () => {
  const draft = createImportDraft({ columns:['tag'], rows:[['原值'],['原值'],['原值'],['合法']] });
  draft.edit({row:4,column:0}, '原值');
  assert.throws(() => draft.replaceMatchingText(first, [1,2,3,4], '文'.repeat(2 * 1024 * 1024)), /20 MiB/);
  assert.throws(() => draft.replaceMatchingText(first, [1,2,5], '合法'), /位置/);
  assert.throws(() => draft.replaceMatchingText(first, [2,3], '合法'), /已改变/);
  assert.throws(() => draft.replaceMatchingText(first, [1,2], null), /文本/);
  assert.equal(draft.size, 1);
  assert.equal(draft.undoCount, 1);
  assert.equal(draft.data.rows.flat().every(v => v === '原值'), true);
  draft.replaceMatchingText(first, [1,2,2,3,4], '合法');
  assert.equal(draft.size, 3);
  assert.equal(draft.undoCount, 4);
  draft.undo();
  assert.equal(draft.size, 1);
  assert.equal(draft.read({ row:4, column:0 }).value, '原值');
  draft.undo();
  assert.equal(draft.size, 0);
  assert.equal(draft.read({ row:4, column:0 }).value, '合法');
  draft.redo();
  draft.redo();
  assert.equal(draft.size, 3);
});

test('a full 10,000-row correction stays one history action and is invalidated by a later edit', () => {
  const source = { columns:['status'], rows:Array.from({length:10000}, () => ['待 确认']) };
  const draft = createImportDraft(source);
  const groups = enumIssueGroups(draft, source.rows.map((_, i) => ({
    row:i+1, columns:['status'], code:'22P02',
  })), source.columns, [{ columns:['status'], labels:['待确认'] }]);
  const at = { row:9998, column:0 };
  draft.replaceMatchingText(at, groups(at), '待确认');
  assert.equal(draft.size, 10000);
  assert.equal(draft.undoCount, 10000);
  assert.equal(draft.read(first).value, '待确认');
  assert.deepEqual(draft.undo(), at);
  assert.equal(draft.size, 0);
  assert.equal(draft.redoCount, 10000);
  assert.deepEqual(draft.data, source);
  draft.edit(at, '其他');
  assert.equal(draft.canRedo, false);
  assert.equal(groups(first).length, 9999);
});
