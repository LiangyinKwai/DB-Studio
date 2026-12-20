import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoMapColumns, buildCopiedRowsSql, buildImportSql, createExport,
  decodeJson, readTransferFile, MAX_IMPORT_ROWS,
} from '../src/data-transfer.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
const blob = hex => ({ $dbStudio: 'sqlite-binary', hex });
const table = {
  schema: 'main', name: 'a"b', kind: 'table', primaryKeys: ['id'],
  columns: [
    { name: 'id', dataType: 'INTEGER', primaryKey: true, nullable: false },
    { name: 'name', dataType: 'TEXT', nullable: false, defaultValue: "'draft'" },
    { name: 'bytes', dataType: 'BLOB', nullable: true },
    { name: 'derived', dataType: 'TEXT', generated: true },
  ],
};
const importSql = (data, target = table, mapping = autoMapColumns(data.columns, target.columns)) =>
  buildImportSql(data, mapping, target, 'sqlite');
const single = (column, value) => ({ columns: [column], rows: [[value]] });
const source = {
  columns: ['id', 'name', 'bytes', 'derived'],
  rows: [
    ['-9223372036854775808', "'; DROP TABLE sentinel; --\n中文", blob('00ff'), 'ignored'],
    ['9223372036854775807', '', blob(''), 'ignored'],
    ['2', '\\N', null, 'ignored'],
  ],
  sqliteTypes: ['itbt', 'itbt', 'itnt'],
};
const asFile = output => ({
  name: output.name, size: output.bytes?.length ?? new TextEncoder().encode(output.contents).length,
  text: async () => output.contents, arrayBuffer: async () => output.bytes,
});
function setup(t) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE sentinel(x);
    CREATE TABLE "a""b"(id INTEGER PRIMARY KEY ON CONFLICT REPLACE NOT NULL,
      name TEXT NOT NULL DEFAULT 'draft', bytes BLOB, derived TEXT AS (upper(name))); `);
  return db;
}

test('SQLite mapping rejects invalid targets and malformed cells before writing', () => {
  assert.deepEqual(autoMapColumns(['NAME', 'ignored', 'derived', 'bytes'], table.columns), ['name', '', '', 'bytes']);
  assert.throws(() => importSql(source, { ...table, schema: 'temp' }), /main/);
  assert.throws(() => importSql(source, { ...table, kind: 'view' }), /数据表/);
  assert.throws(() => importSql(source, table, ['id']), /映射/);
  assert.throws(() => importSql(source, table, ['id', 'name', 'name', '']), /同一个目标/);
  assert.throws(() => importSql(source, table, ['id', 'name', 'bytes', 'derived']), /生成列/);
  assert.throws(() => importSql(single('name', null)), /第 1 行 name.*NULL/);
  assert.throws(() => importSql(single('name', 'a\0b')), /空字符/);
  for (const value of ['9223372036854775808', '-9223372036854775809', '1; DELETE FROM x', '1e9', 9007199254740992]) {
    assert.throws(() => importSql(single('id', value)), /第 1 行 id/);
  }
  for (const value of ['0x1', "0xff'); DROP TABLE t; --", blob('zz'), '1234']) {
    assert.throws(() => importSql(single('bytes', value)), /第 1 行 bytes/);
  }
  assert.throws(() => importSql({ ...source, sqliteTypes: ['itb'] }), /存储类型/);
  assert.throws(() => importSql({ ...single('name', '0); DROP TABLE t;'), sqliteTypes: ['r'] }), /浮点数/);
  assert.throws(() => importSql({ ...single('name', 'not null'), sqliteTypes: ['n'] }), /存储类型/);
  assert.throws(() => importSql(single('name', 'a'), { ...table, primaryKeys: ['id', 'name'] }), /必填字段.*id/);
  assert.throws(() => importSql(single('name', 'a'), { ...table, definition: 'CREATE TABLE x(id INTEGER PRIMARY KEY) WITHOUT ROWID' }), /必填字段.*id/);
  assert.throws(() => importSql({ columns: ['name'], rows: Array(MAX_IMPORT_ROWS + 1).fill(['x']) }), /10000/);
  assert.throws(() => importSql(single('name', '界'.repeat(2800000))), /8 MiB/);
});

test('SQLite CSV, TXT, JSON, XLSX and SQL round-trip through the live engine', { skip: !sqlite }, async t => {
  const db = setup(t);
  for (const format of ['csv', 'txt', 'json', 'xlsx', 'sql']) {
    db.exec('DELETE FROM "a""b"');
    const output = await createExport(source, format, { table, driver: 'sqlite' });
    const file = await readTransferFile(asFile(output));
    const sql = format === 'sql' ? file.sql : importSql(file);
    assert.match(sql, /INSERT OR ABORT INTO "main"\."a""b"/);
    assert.doesNotMatch(sql, /"derived"/);
    db.exec(sql);
    const actual = db.prepare(`SELECT CAST(id AS TEXT) AS id, name, bytes, derived FROM "a""b" ORDER BY id`).all();
    assert.deepEqual(actual.map(({ id, name, bytes }) => [id, name, bytes && Buffer.from(bytes).toString('hex')]), [
      [source.rows[0][0], source.rows[0][1], '00ff'], ['2', '\\N', null], [source.rows[1][0], '', ''],
    ], format);
    assert.equal(actual[1].derived, '\\N');
    assert.equal(db.prepare('SELECT count(*) AS n FROM sentinel').get().n, 0);
    assert.throws(() => db.exec(importSql(decodeJson('[{"id":3,"name":"new"},{"id":2,"name":"replacement"}]'))), /UNIQUE/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM "a""b"').get().n, 3);
    assert.equal(db.prepare('SELECT name FROM "a""b" WHERE id=2').get().name, '\\N');
  }
});

test('SQLite sparse JSON omits fields and preserves trigger/identity order without DEFAULT cells', { skip: !sqlite }, t => {
  const db = setup(t);
  const sql = importSql(decodeJson('[{"name":"first"},{},{},{"bytes":"0x42"},{"name":"last","bytes":null}]'));
  assert.doesNotMatch(sql, /\(DEFAULT/);
  db.exec(sql);
  assert.deepEqual(db.prepare('SELECT id, name, hex(bytes) AS b FROM "a""b" ORDER BY id').all().map(row => Object.values(row)), [
    [1, 'first', ''], [2, 'draft', ''], [3, 'draft', ''], [4, 'draft', '42'], [5, 'last', ''],
  ]);
  const manual = decodeJson('[{"external":9223372036854775807,"data":{"$dbStudio":"sqlite-binary","hex":"00ff"},"comment":"ok"}]');
  db.exec(importSql(manual, table, ['id', 'bytes', 'name']));
  assert.equal(db.prepare(`SELECT hex(bytes) AS b FROM "a""b" WHERE id = 9223372036854775807`).get().b, '00FF');
});

test('SQLite one-column CSV/TXT retain trailing empty text, literal null markers and SQL null', async () => {
  const data = { columns: ['name'], rows: [[null], ['\\N'], ['']] };
  for (const format of ['csv', 'txt']) {
    const output = await createExport(data, format, { driver: 'sqlite' });
    assert.deepEqual((await readTransferFile(asFile(output))).rows, data.rows);
  }
  assert.throws(() => decodeJson(JSON.stringify([{ ...Object.fromEntries(Array.from({ length: 513 }, (_, i) => [String(i), i])) }])), /512/);
});

test('SQLite SQL and JSON preserve heterogeneous storage classes and copy exact-key updates', { skip: !sqlite }, async t => {
  const db = setup(t);
  db.exec('CREATE TABLE mixed(k PRIMARY KEY ON CONFLICT REPLACE, value)');
  const target = { ...table, name: 'mixed', primaryKeys: ['k'], columns: [{ name: 'k', primaryKey: true }, { name: 'value', nullable: true }] };
  const mixed = {
    columns: ['k', 'value'], rows: [['1', '9223372036854775807'], ['1', '0001'], [blob('31'), blob('00')], [1.5, 1], ['x', null]],
    sqliteTypes: ['ii', 'tt', 'bb', 'rr', 'tn'],
  };
  for (const format of ['sql', 'json']) {
    db.exec('DELETE FROM mixed');
    const output = await createExport(mixed, format, { driver: 'sqlite', table: target });
    db.exec(format === 'sql' ? output.contents : importSql(decodeJson(output.contents), target));
    assert.deepEqual(db.prepare('SELECT typeof(k), typeof(value), quote(value) FROM mixed ORDER BY rowid').all().map(row => Object.values(row)), [
      ['integer', 'integer', '9223372036854775807'], ['text', 'text', "'0001'"], ['blob', 'blob', "X'00'"],
      ['real', 'real', '1.0'], ['text', 'null', 'NULL'],
    ]);
  }
  const edited = { columns: mixed.columns, rows: [['1', 'changed']], sqliteTypes: ['tt'] };
  const update = buildCopiedRowsSql(edited, target, 'sqlite', 'update');
  assert.match(update, /^UPDATE OR ABORT/);
  db.exec(update);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mixed WHERE value='changed' AND typeof(k)='text'").get().n, 1);
  assert.throws(() => db.exec(buildCopiedRowsSql(edited, target, 'sqlite', 'insert')), /UNIQUE/);
  assert.throws(() => buildCopiedRowsSql({ ...edited, sqliteTypes: undefined }, target, 'sqlite', 'update'), /存储类型/);
});
