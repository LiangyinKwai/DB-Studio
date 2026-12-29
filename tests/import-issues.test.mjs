import test from 'node:test';
import assert from 'node:assert/strict';
import { buildImportSql, decodeJson, MAX_IMPORT_ROWS } from '../src/data-transfer.js';
import { createImportDraft } from '../src/import-draft.js';
import { encodeIssueFile } from '../src/import-issues.js';

const issue = row => ({ row, code:'23505', message:'编号已经存在', columns:['id'], constraint:'items_pkey' });
const columns = ['id', 'text', 'extra', 'flag'];
const original = {
  columns,
  rows: [
    ['1', 'already accepted', 'private', true],
    ['9007199254740995', '', undefined, false],
    ['3', '行\n二', null, undefined],
  ],
};
const table = { schema: 'shop', name: 'items', kind: 'table',
  columns: columns.map((name, i) => ({ name, nullable: true, dataType: ['bigint','text','text','boolean'][i] })) };

test('problem files reopen just failed records with NULL, DEFAULT, exact IDs and original ordinals intact', () => {
  const encoded = encodeIssueFile(original, [issue(2), issue(3)]);
  assert.doesNotMatch(encoded, /private|already accepted/);
  const reopened = decodeJson(encoded);
  assert.deepEqual(reopened.rows, original.rows.slice(1));
  assert.deepEqual(reopened.sourceRows, [2, 3]);
  assert.deepEqual(reopened.issueHistory.map(item => [item.row, item.columns]), [[1,['id']], [2,['id']]]);
  assert.equal(buildImportSql(reopened, columns, table, 'postgres'),
    buildImportSql({columns, rows:original.rows.slice(1)}, columns, table, 'postgres'));
  const draft = createImportDraft(reopened);
  draft.edit({row:2, column:0}, '1234');
  const next = decodeJson(encodeIssueFile(draft.data, [issue(2)]));
  assert.deepEqual(next.sourceRows, [3]);
  assert.equal(next.issueHistory[0].row, 1);
  assert.deepEqual(next.rows, [['1234', '行\n二', null, undefined]]);
  assert.equal(reopened.rows[1][0], '3');
});

test('SQLite storage classes follow the exported rows, including blobs', () => {
  const data = { columns, rows: [['0','x','y',null], ['9007199254740993', '0x00f1', '2.75',null]], sqliteTypes:['ittn', 'ibrn'] };
  const recovered = decodeJson(encodeIssueFile(data, [{row:2, message:'duplicate value'}]));
  assert.deepEqual(recovered.rows, [data.rows[1]]);
  assert.deepEqual(recovered.sqliteTypes, ['ibrn']);
  assert.deepEqual(recovered.issueHistory[0].columns, []);
  const draft = createImportDraft(recovered);
  draft.edit({row:1, column:1}, 'raw', 't');
  assert.deepEqual(decodeJson(encodeIssueFile(draft.data, [issue(1)])).sqliteTypes, ['itrn']);
});

test('unversioned issue reports can be reopened without importing untrusted flags or losing JSON numbers', () => {
  const recovered = decodeJson('{"columns":["payload","n"],"records":[{"row":27,"values":[{"n":9007199254740995},9007199254740997],"omitted":[],"message":"<input>","mapping":["id"],"enumChoices":["a"]}],"approved":true,"ticket":"not a ticket","sql":"DROP TABLE data"}');
  assert.deepEqual(recovered.rows, [['{"n":9007199254740995}', '9007199254740997']]);
  assert.deepEqual(recovered.sourceRows, [27]);
  assert.deepEqual(Object.keys(recovered).sort(), ['columns','issueHistory','rows','sourceRows']);
  assert.equal(recovered.issueHistory[0].enumChoices, undefined);
  assert.equal(recovered.issueHistory[0].message, '<input>');
});

test('reject ambiguous recovery documents and never replace non-null cells with DEFAULT', () => {
  const valid = JSON.parse(encodeIssueFile(original, [issue(2)]));
  const fail = data => assert.throws(() => decodeJson(JSON.stringify(data)), /问题行|存储类型/);
  for (const patch of [{version:2}, {version:'1'}, {records:[]}, {rows:[]}, {sqliteTypes:['x']},
    {records:[...valid.records, ...valid.records]}, {records:[null]}, {columns:['x']}]) {
    fail({...valid, ...patch});
  }
  for (const patch of [{row:-1}, {row:0}, {row:'2'}, {row:MAX_IMPORT_ROWS + 1},
    {message:null}, {columns:[42]}, {omitted:undefined}, {omitted:[2,2]}, {omitted:[1]}, {omitted:['2']},
    {omitted:[4]}, {omitted:[-1]}, {omitted:[0.5]}, {values:'1,2'}]) {
    fail({...valid, records:[{...valid.records[0], ...patch}]});
  }
  assert.throws(() => encodeIssueFile(original, [issue(10)]), /位置/);
});

test('all 10,000 issue ordinals survive repeated export with a single cell corrected', () => {
  const data = { columns:['id'], rows:Array.from({length:MAX_IMPORT_ROWS}, (_, i) => [String(i + 1)]) };
  const reopened = decodeJson(encodeIssueFile(data, data.rows.map((_,i) => issue(i + 1))));
  assert.equal(reopened.sourceRows.at(-1), MAX_IMPORT_ROWS);
  const draft = createImportDraft(reopened);
  draft.edit({row:MAX_IMPORT_ROWS,column:0}, '0');
  assert.deepEqual(decodeJson(encodeIssueFile(draft.data, [issue(MAX_IMPORT_ROWS)])).rows, [['0']]);
});

test('an explicit split never sends deferred rows to SQL, while restoring keeps all edits and original ordinals', () => {
  const draft = createImportDraft({...original, sourceRows:[1,9,24]});
  draft.edit({row:2, column:0}, '991');
  const saved = encodeIssueFile(draft.data, [issue(2)]);
  draft.separate([issue(2)]);
  assert.equal(draft.excluded, 1);
  assert.equal(draft.size, 0);
  assert.deepEqual(draft.data.sourceRows, [1,24]);
  assert.equal(draft.canUndo, false);
  assert.equal(draft.undo(), null);
  assert.deepEqual(draft.read({row:2,column:0}).value, '3');
  assert.throws(() => draft.edit({row:3, column:1}, 'no third row'), /位置/);
  const next = draft.edit({row:2,column:1}, 'selected');
  assert.deepEqual(next, {row:2,column:1});
  assert.deepEqual(draft.cells, [next]);
  assert.equal(draft.has(next), true);
  assert.equal(draft.original(next).value, '行\n二');
  const sql = buildImportSql(draft.data, columns, table, 'postgres');
  assert.match(sql, /selected/);
  assert.doesNotMatch(sql, /991/);
  assert.deepEqual(draft.undo(), next);
  assert.equal(draft.canUndo, false);
  assert.deepEqual(draft.redo(), next);
  const rejected = decodeJson(encodeIssueFile(draft.data, [issue(2)]));
  assert.deepEqual(rejected.sourceRows, [24]);
  assert.deepEqual(rejected.rows, [['3','selected',null,undefined]]);
  draft.restoreAll();
  assert.equal(draft.excluded, 0);
  assert.equal(draft.size, 2);
  assert.deepEqual(draft.data.sourceRows, [1,9,24]);
  assert.deepEqual(draft.undo(), {row:3,column:1});
  assert.deepEqual(draft.undo(), {row:2,column:0});
  assert.deepEqual(draft.data.rows, original.rows);
  assert.equal(decodeJson(saved).rows[0][0], '991');
});

test('reduced batches keep SQLite tags with their rows and atomic enum changes cannot affect excluded rows', () => {
  const sqlite = createImportDraft({ columns:['v'], rows:[['0x01'],['12'],['0x02']], sqliteTypes:['b','i','b'] });
  sqlite.separate([issue(1)]);
  assert.deepEqual(sqlite.data.sqliteTypes, ['i','b']);
  sqlite.edit({row:2,column:0}, '', 't');
  assert.deepEqual(sqlite.data.sqliteTypes, ['i','t']);
  sqlite.restore({row:2,column:0});
  assert.deepEqual(sqlite.data.sqliteTypes, ['i','b']);
  sqlite.undo();
  sqlite.restoreAll();
  assert.deepEqual(sqlite.data.sqliteTypes, ['b','i','t']);
  const draft = createImportDraft({ columns:['status'], rows:[['x'],['x'],['x']] });
  const cell = {row:1,column:0};
  draft.replaceMatchingText(cell, [1,2,3], 'y');
  draft.separate([issue(1)]);
  assert.equal(draft.canUndo, false);
  assert.equal(draft.undo(), null);
  draft.replaceMatchingText(cell, [1,2], 'z');
  assert.deepEqual(draft.data.rows, [['z'],['z']]);
  draft.restoreAll();
  assert.deepEqual(draft.data.rows, [['y'],['z'],['z']]);
  draft.undo(); draft.undo();
  assert.deepEqual(draft.data.rows, [['x'],['x'],['x']]);
});

test('batch selection rejects invalid, duplicate, empty and nested splits without mutation', () => {
  const draft = createImportDraft(original);
  for (const rows of [[],[1,2,3],[0],[2,2],[4],[0.5],['1']]) {
    assert.throws(() => draft.separate(rows.map(issue)));
    assert.equal(draft.excluded, 0);
    assert.deepEqual(draft.data, original);
  }
  draft.separate([issue(1)]);
  assert.throws(() => draft.separate([issue(1)]));
  assert.deepEqual(draft.data.sourceRows, [2,3]);
});
