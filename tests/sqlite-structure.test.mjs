import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCreateTablePlan, buildStructurePlan, createStructureDraft, searchColumnTypes, structureFingerprint } from '../src/structure-editor.js';
import { newStructureKey, structureKeyDrafts } from '../src/structure-keys.js';
import { createDefaultSql, isIdentityType } from '../src/create-table-fields.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
const column = (name, fields = {}) => ({ name, dataType: 'TEXT', nullable: true, ...fields });
const id = column('id', { dataType: 'INTEGER', nullable: false, primaryKey: true });
const table = { name: 'orders', schema: 'main', kind: 'table', columns: [id, column('label'), column('old')] };
const key = (kind, name, columns, options = {}) => ({ ...newStructureKey(kind), name, columns, ...options });
const create = (columns, keys, target = table) => buildCreateTablePlan(target, columns, 'sqlite', keys);
const edit = (details, rows, keys) => buildStructurePlan(details, rows, 'sqlite', '', keys);

test('SQLite type picker, identity and literal defaults use native syntax', () => {
  assert.equal(searchColumnTypes('sqlite', '整数')[0].value, 'INTEGER');
  assert.equal(isIdentityType('integer', 'sqlite'), true);
  assert.equal(isIdentityType('bigint', 'sqlite'), false);
  const value = createDefaultSql('text', "D:\\it's; -- fine", 'sqlite');
  assert.equal(value, "'D:\\it''s; -- fine'");
  const plan = create([{ ...id, identity: true }, column('name', { defaultValue: value })], undefined, { ...table, name: 'it"s' });
  assert.match(plan.sql, /CREATE TABLE "main"\."it""s" \(\n  "id" INTEGER PRIMARY KEY AUTOINCREMENT,/);
  assert.ok(plan.sql.includes('DEFAULT ' + value));
  assert.equal(plan.changed, 2);
});

test('SQLite create rejects extra SQL, invalid identities, names, types and mismatched constraints', () => {
  for (const dataType of ['INTEGER PRIMARY KEY', 'TEXT, extra BLOB', "TEXT); DROP TABLE t; --", 'TEXT /* extra */']) {
    assert.throws(() => create([column('v', { dataType })]), /类型/);
  }
  for (const defaultValue of ["'x' UNIQUE", "0); DROP TABLE t; --", 'X\'ab1\'', '1, other BLOB', '(SELECT 1)', "'a\0b'"]) {
    assert.throws(() => create([column('v', { defaultValue })]), /默认值/);
  }
  assert.throws(() => create([id, column('ID')]), /重复/);
  assert.throws(() => create([id], undefined, { ...table, name: 'SQLITE_orders' }), /保留/);
  assert.throws(() => create([id], undefined, { ...table, schema: 'temp' }), /main/);
  assert.throws(() => create([{ ...id, identity: true }, { ...id, name: 'b' }]), /单列/);
  assert.throws(() => create([{ ...id, identity: true, dataType: 'INT' }]), /INTEGER/);
  assert.throws(() => create([{ ...id, identity: true, defaultValue: '1' }]), /默认值/);
  const check = key('check', 'age', [], { expression: 'id > 0); DROP TABLE orders;--' });
  assert.throws(() => create([id], { constraints: [check], indexes: [] }), /检查表达式/);
  const fk = key('foreign_key', 'fk', [id], { referenceSchema: 'attached', referenceTable: 't', referenceColumns: 'id' });
  assert.throws(() => create([id], { constraints: [fk], indexes: [] }), /同一数据库/);
});

test('SQLite ALTER never silently rebuilds the table or changes protected attributes', () => {
  const rows = createStructureDraft(table);
  assert.equal(edit(table, rows).sql, '');
  for (const change of [{ nullable: false }, { dataType: 'BLOB' }, { defaultValue: '1' }, { primaryKey: true }]) {
    assert.throws(() => edit(table, [rows[0], { ...rows[1], ...change }, rows[2]]), /重建/);
  }
  assert.throws(() => edit(table, [{ ...rows[0], removed: true }, ...rows.slice(1)]), /主键/);
  for (const fields of [{ nullable: false }, { nullable: false, defaultValue: 'NULL' }, { defaultValue: 'CURRENT_TIMESTAMP' }]) {
    assert.throws(() => edit(table, [...rows, column('next', fields)]), /默认值/);
  }
  assert.throws(() => edit({ ...table, kind: 'view' }, rows), /普通表/);
  assert.throws(() => edit({ ...table, definition: 'CREATE VIRTUAL TABLE orders USING fts5(label)' }, rows), /普通表/);
  const strict = { ...table, definition: 'CREATE TABLE orders(id INTEGER, label TEXT, old TEXT) STRICT' };
  assert.throws(() => edit(strict, [...rows, column('v', { dataType: 'NUMERIC' })]), /STRICT/);
  assert.notEqual(structureFingerprint(table), structureFingerprint(strict));
});

test('SQLite preserves automatic, expression and partial indexes while allowing ordinary indexes', () => {
  const details = { ...table, indexes: [
    { name: 'sqlite_autoindex_orders_1', definition: '自动索引', unique: true },
    { name: 'expr', definition: 'CREATE INDEX expr ON orders(lower(label))' },
    { name: 'partial', definition: 'CREATE INDEX partial ON orders(label) WHERE old IS NULL' },
    { name: 'simple', definition: 'CREATE INDEX "simple" ON "orders" ("label", id)' },
  ] };
  const rows = createStructureDraft(details);
  const keys = structureKeyDrafts(details, rows, 'sqlite');
  assert.equal(edit(details, rows, keys).sql, '');
  for (const index of keys.indexes.slice(0, 3)) {
    assert.ok(index.managed);
    index.removed = true;
    assert.throws(() => edit(details, rows, keys), /高级选项/);
    index.removed = false;
  }
  const simple = keys.indexes.at(-1);
  assert.deepEqual(simple.columns, [rows[1], rows[0]]);
  rows[1].removed = true;
  assert.throws(() => edit(details, rows, keys), /索引 simple/);
  simple.removed = true;
  assert.match(edit(details, rows, keys).sql, /^DROP INDEX "main"\."simple";\nALTER TABLE .* DROP COLUMN "label";$/);
  rows[1].removed = false;
  assert.equal(edit(details, rows, keys).sql, 'DROP INDEX "main"."simple";');
  simple.removed = false;
  simple.unique = true;
  assert.equal(edit(details, rows, keys).sql, 'DROP INDEX "main"."simple";\nCREATE UNIQUE INDEX "main"."simple" ON "orders" ("label", "id");');
});

test('SQLite executes generated composite constraints and indexes', { skip: !sqlite }, t => {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE tenants(id INTEGER PRIMARY KEY); INSERT INTO tenants VALUES (1);');
  const tenant = { ...id, name: 'tenant' };
  const note = column('label', { defaultValue: "'it''s ok'" });
  const keys = {
    indexes: [key('index', 'label_idx', [note])],
    constraints: [
      key('unique', 'order_label', [note]),
      key('check', 'positive', [], { expression: 'id > 0' }),
      key('foreign_key', 'tenant_fk', [tenant], { referenceTable: 'tenants', referenceColumns: 'id', onDelete: 'CASCADE' }),
    ],
  };
  const plan = create([tenant, id, note, column('created', { defaultValue: 'CURRENT_TIMESTAMP' })], keys);
  db.exec(plan.sql);
  assert.equal(plan.constraintsChanged, 3);
  assert.equal(plan.indexesChanged, 1);
  db.exec('INSERT INTO orders(tenant, id) VALUES (1, 42)');
  assert.equal(db.prepare('SELECT label FROM orders').get().label, "it's ok");
  assert.throws(() => db.exec('INSERT INTO orders(tenant, id) VALUES (1, 43)'), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO orders(tenant, id, label) VALUES (1, -1, 'invalid')"), /CHECK/);
  db.exec('DELETE FROM tenants');
  assert.equal(db.prepare('SELECT count(*) AS n FROM orders').get().n, 0);
});

test('SQLite native ALTER preserves records, indexes and triggers and allows transaction rollback', { skip: !sqlite }, t => {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE orders(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, old TEXT);
    CREATE INDEX original ON orders(label);
    CREATE TABLE audit(value TEXT);
    CREATE TRIGGER log_update AFTER UPDATE OF label ON orders BEGIN INSERT INTO audit VALUES (NEW.label); END;
    INSERT INTO orders(label) VALUES ('original');`);
  const rows = createStructureDraft(table);
  rows[1].name = 'value';
  rows[2].removed = true;
  rows.push(column('enabled', { dataType: 'INTEGER', nullable: false, defaultValue: '1' }));
  const keys = { indexes: [key('index', 'added', [rows[3]])], constraints: [] };
  const plan = edit(table, rows, keys);
  assert.equal(plan.changed, 3);
  assert.equal(plan.dropped, 1);
  assert.doesNotMatch(plan.sql, /(?:CREATE|DROP) TABLE/);
  db.exec('BEGIN; ' + plan.sql);
  assert.deepEqual({ ...db.prepare('SELECT * FROM orders').get() }, { id: 1, value: 'original', enabled: 1 });
  assert.equal(db.prepare("SELECT name FROM pragma_index_info('original')").get().name, 'value');
  db.exec("UPDATE orders SET value = 'edited'");
  assert.equal(db.prepare('SELECT value FROM audit').get().value, 'edited');
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT label FROM orders').get().label, 'original');
  assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_index_list('orders') WHERE name='added'").get().n, 0);
});
