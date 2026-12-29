import test from 'node:test';
import assert from 'node:assert/strict';
import { canRepair, diagnosticCode, localRepair, mysqlFailureHint, mysqlRepairableFailure, redactSql, repairTables, validatePatch } from '../src/ai/repair.js';
import { duplicateKeys, mappingInput, mappingRisk, profileColumns, targetKind } from '../src/ai/import.js';
import { replicaSummary, tableScope } from '../src/ai/docker-preview.js';
import { buildImportSql } from '../src/data-transfer.js';

const mysql = { dialect: 'mysql', database: 'shop', sqlMode: 'STRICT_TRANS_TABLES' };
const maria = { dialect: 'mariadb', database: 'shop', sqlMode: 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES' };
const error = "SQL 预检查失败：Server error: `ERROR 1054 (42S22): Unknown column 'p.naem' in 'field list'`";
const products = { kind: 'table', name: 'products', schema: 'shop', columns: [
  { name: 'id', dataType: 'BIGINT UNSIGNED', primaryKey: true },
  { name: 'name', dataType: 'varchar(48)', nullable: false },
  { name: 'upper_name', dataType: 'varchar(48)', generated: true },
] };

test('MySQL repair masks numeric, prefixed, escaped and quoted literals, keeping private comments local', () => {
  const sql = [
    "# private order ID 73\rmore private",
    "SELECT p.naem, 'can\\'t share', _utf8mb4'敏感', b'0101', X'aabb', 0b110, 0xFE, 6.1e-8, `id`",
    'FROM `shop`.`products` p /* secret */ WHERE id = 11; -- customer data',
  ].join('\n');
  const draft = redactSql(sql, error, mysql);
  assert.equal(draft.input.dialect, 'mysql');
  assert.equal(draft.input.diagnostic, 'no such column: naem');
  assert.deepEqual([...draft.identifiers], ['products']);
  assert.doesNotMatch(JSON.stringify(draft.input), /private|order ID|share|敏感|0101|aabb|0b110|0xFE|6\.1e|`|shop|products|customer data|secret|field list/);
  assert.equal(draft.comments, 3);
  assert.equal(draft.restore(draft.input.sql.replace('naem','name')), sql.replace('naem','name'));
  assert.match(redactSql('SELECT 10--1 # secret', '', mysql).input.sql, /^SELECT :kb_1--:kb_2$/);
});

test('MariaDB session mode controls escaping and quoted identifiers', () => {
  const sql = 'SELECT naem, \'secret\\\', "id" FROM "products" WHERE id=9;';
  const value = redactSql(sql, error, maria);
  assert.equal(value.input.dialect, 'mariadb');
  assert.doesNotMatch(value.input.sql, /secret|products|9/);
  assert.deepEqual([...value.identifiers], ['products']);
  assert.equal(value.restore(value.input.sql.replace('naem','name')), sql.replace('naem','name'));
  assert.throws(() => redactSql(sql, error, mysql), /未闭合/);
  assert.deepEqual([...repairTables('SELECT "not_a_table" FROM products', mysql)], ['products']);
});

test('SQL repair declines ambiguous content and model changes to placeholders and write scope', () => {
  for (const sql of ['SELECT 1; SELECT 2', 'SELECT /*!40101 version() */ 1',
    'SELECT /*M!100000 2 */ 1', 'SELECT /*+ MAX_EXECUTION_TIME(1) */ id', "SELECT 'private", 'SELECT /* private']) {
    assert.throws(() => redactSql(sql, error, mysql), sql);
  }
  const src = "UPDATE products SET naem='example' WHERE id = 22 LIMIT 1;";
  const draft = redactSql(src, error, mysql);
  const fixed = draft.input.sql.replace('naem','name');
  assert.equal(draft.restore(fixed), src.replace('naem', 'name'));
  for (const bad of [fixed.replace('products','orders'), fixed.replace('id =','id <>'),
    fixed.replace(':kb_2', ':kb_1'), fixed.replace(' LIMIT :kb_3', ''),
    fixed.replace(':kb_1', "'danger'"), fixed + ' DELETE FROM products;', fixed + ' # comment']) {
    assert.throws(() => draft.restore(bad), bad);
  }
  assert.equal(canRepair('CREATE TABLE t(id INT)', mysql), false);
  assert.equal(canRepair('WITH c AS (SELECT 1) DELETE FROM products', mysql), false);
  assert.throws(() => validatePatch(src, 'DELETE FROM products WHERE id=22 LIMIT 1;', false, null, mysql));
});

test('table preselection excludes other databases, CTE aliases, ambiguous case and view names', () => {
  const objects = [products, ...['Orders','orders','private','current_rows'].map(name => ({ name, kind: 'table' })),
    { name:'summary', kind:'view' }];
  const sql = 'WITH current_rows AS (SELECT * FROM shop.products) SELECT * FROM current_rows ' +
    'JOIN other.private JOIN ORDERS JOIN summary WHERE id=1';
  assert.deepEqual(tableScope(sql, mysql, objects).selected, ['products']);
  assert.deepEqual(tableScope('SELECT * FROM `Orders`;', mysql, objects).selected, ['Orders']);
  assert.deepEqual(tableScope('SELECT * FROM Products;', mysql, objects).selected, ['products']);
});

test('local spelling and sanitized diagnostics never copy raw server details to the model', () => {
  const query = 'SELECT `naem` FROM products;';
  assert.deepEqual(localRepair(query, error, [products], mysql)?.sql, query.replace('naem','name'));
  assert.equal(diagnosticCode(error, 'SELECT :kb_1 FROM products;', mysql.dialect), 'no such column');
  assert.equal(diagnosticCode("ERROR 1146 (42S02): Table 'private.produtcs' doesn't exist", 'SELECT * FROM produtcs;', 'mariadb'), 'no such table: produtcs');
  assert.equal(diagnosticCode("Duplicate entry 'private' for key 'unique'", '', 'mysql'), 'UNIQUE constraint failed');
  assert.equal(mysqlFailureHint(error), '找不到列「naem」 · 1054');
  assert.equal(mysqlFailureHint('unrecognized problem'), '');
});

test('MySQL mapping excludes generated fields and protects precise keys and binary input', () => {
  const data = { columns: ['编号','名称'], rows: [['0001','private 1'],['1','private 2'],['9007199254740993','private 3']] };
  const profiles = profileColumns(data);
  const payload = mappingInput(profiles, products.columns, ['','']);
  assert.deepEqual(payload.targets.map(t => t.name), ['id','name']);
  assert.doesNotMatch(JSON.stringify(payload), /private|9007199254740993|upper_name/);
  assert.match(mappingRisk(profiles[0], products.columns[0]), /前导零/);
  assert.deepEqual(duplicateKeys(data, products.columns, ['id','name'], 'mysql'), [{ row:2, first:1 }]);
  for (const [dataType, kind] of [['BIT(1)','boolean'],['bit(9)','integer'],['VARBINARY(8)','blob'],
    ["ENUM('numeric','int')",'text'],['BIGINT UNSIGNED','integer'],['decimal(20,6)','numeric'],['datetime(6)','date']]) {
    assert.equal(targetKind({ dataType }), kind);
  }
  const sql = buildImportSql(data, ['id','name'], products, 'mysql');
  assert.match(sql, /^INSERT INTO `shop`\.`products` \(`id`, `name`\)\nVALUES\n/);
  assert.doesNotMatch(sql, /private|upper_name/);
  assert.match(sql, new RegExp(Buffer.from('9007199254740993').toString('hex')));
});

test('report displays the actual container patch version when it differs from the source', () => {
  const summary = replicaSummary({ image:'mysql:8.4', sourceVersion:'8.4.5', version:'8.4.13', tables:2, rows:100 });
  assert.match(summary, /源库 8\.4\.5 → 副本 8\.4\.13/);
  assert.match(summary, /2 张表 · 100 行快照 · 副本已移除/);
});

test('read-only SELECT typos can be fixed without making writes or partially committed batches eligible', () => {
  const readonly = { count:1, readOnly:true };
  const message = '当前连接仅允许只读 SQL（SELECT / WITH）';
  const typo = "# keep me\nSELEC '🧪';";
  assert.equal(mysqlRepairableFailure(typo, message, readonly), true);
  assert.equal(localRepair(typo, message, [], mysql).sql, typo.replace('SELEC', 'SELECT'));
  assert.equal(mysqlRepairableFailure('DELETE FROM products', message, readonly), false);
  assert.equal(mysqlRepairableFailure(typo, error, { count:2 }), false);
  assert.equal(mysqlRepairableFailure(typo, error, { transactionScript:true,rollback:'unknown' }), false);
  assert.equal(mysqlRepairableFailure(typo, error, { transactionScript:true,rollback:'succeeded' }), true);
  assert.equal(mysqlRepairableFailure(typo, 'Duplicate entry 1054', readonly), false);
  assert.equal(mysqlRepairableFailure(typo, error + ' 此前语句可能已提交', readonly), false);
});

test('CTE columns, expression syntax and upserts never preselect unrelated tables', () => {
  const sql = 'WITH totals(id, n) AS (SELECT id, EXTRACT(YEAR FROM created_at) FROM products) ' +
    'SELECT TRIM(prefix FROM description), SUBSTRING(description FROM pos) INTO result FROM totals';
  assert.deepEqual([...repairTables(sql, mysql)], ['products']);
  assert.deepEqual([...repairTables(sql + '; SELECT * FROM totals', mysql)], ['products', 'totals']);
  const insert = 'INSERT IGNORE INTO products(id) VALUES(1) ON DUPLICATE KEY UPDATE stock=stock+1';
  assert.deepEqual([...repairTables(insert, maria)], ['products']);
  assert.deepEqual([...repairTables('UPDATE LOW_PRIORITY IGNORE products SET id=2 WHERE id=1', mysql)], ['products']);
});

test('model suggestions cannot redirect case-sensitive, qualified or joined writes', () => {
  for (const sql of [
    'UPDATE products SET naem=1 WHERE id=2',
    'UPDATE IGNORE products SET naem=1 WHERE id=2',
    'UPDATE orders o JOIN products p ON o.id=p.id SET p.naem=1 WHERE o.id=2',
    'INSERT INTO shop.products(naem) VALUES(1)',
    'DELETE FROM products WHERE naem=1',
  ]) {
    for (const context of [mysql, maria]) {
      const draft = redactSql(sql, error, context);
      const spelling = { before: 'naem', after: 'name' };
      const fixed = draft.input.sql.replace('naem', 'name');
      assert.equal(draft.restore(fixed, spelling), sql.replace('naem', 'name'));
      assert.throws(() => draft.restore(fixed.replace('products', 'Products'), spelling), /目标表/);
    }
  }
});
