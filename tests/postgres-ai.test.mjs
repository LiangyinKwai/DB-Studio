import { repairProblem } from '../src/ai/repair-problem.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRepair, columnChoices, diagnosticCode, localRepair, postgresFailureHint, postgresRepairableFailure,
  redactSql, repairTables, validatePatch,
} from '../src/ai/repair.js';
import { duplicateKeys, mappingInput, mappingRisk, profileColumns, targetKind } from '../src/ai/import.js';
import { issueGroups } from '../src/ai/import-preview.js';
import { confirmationTime, describeSequence, reviewTime } from '../src/ai/import-confirmation.js';
import { replicaSummary, tableScope } from '../src/ai/docker-preview.js';
import { postgresInput } from '../src/postgres-transfer.js';
import { autoMapColumns, buildImportSql, decodeJson } from '../src/data-transfer.js';

const pg = { dialect: 'postgres', database: 'shop', schema: 'public', sqlMode: 'on' };
const error = '查询必须是单条语句（42703）：column "naem" does not exist';
const products = { kind: 'table', name: 'products', schema: 'public', columns: [
  { name: 'id', dataType: 'bigint', primaryKey: true, identity: true, identityGeneration: 'always' },
  { name: 'name', dataType: 'character varying(48)', nullable: false },
  { name: 'upper_name', dataType: 'text', generated: true },
] };

test('PostgreSQL masks dollar quotes, escape strings, bit strings, Unicode, arrays and nested comments', () => {
  const sql = [
    '/* hidden /* 再嵌套 */ tail */ SELECT naem, "Secret", $$;--private$$, $秘密$O’Reilly$秘密$,',
    "E'top\\'secret', E'escaped'",
    "'\\'after', B'1101', X'FA', U&'private', N'私有', 0o721, 0x7A, 0b100, 12_345.6e-11,",
    "ARRAY['aabb','ccdd']::text[], $🎁$private$🎁$ FROM products -- another\\nnote\rWHERE id = 991;",
  ].join('\n');
  const draft = redactSql(sql, error, pg);
  assert.equal(draft.input.dialect, 'postgres');
  assert.equal(draft.input.diagnostic, 'no such column: naem');
  assert.equal(draft.comments, 2);
  assert.deepEqual([...draft.identifiers], ['products']);
  assert.match(draft.input.sql, /ARRAY\[:kb_\d+,:kb_\d+\]::text\[\]/);
  assert.doesNotMatch(JSON.stringify(draft.input), /hidden|tail|secret|嵌套|private|秘密|reilly|after|1101|'FA'|私有|721|0x|0b|345|aabb|ccdd|🎁|another|note|991/i);
  assert.equal(draft.restore(draft.input.sql.replace('naem', 'name')), sql.replace('naem', 'name'));
});

test('redaction refuses ambiguous literal rules, missing delimiters, parameters and batch payloads', () => {
  for (const sql of [
    'SELECT $$missing;', 'SELECT $字$missing;', "SELECT E'bad\\'", 'SELECT /* open /* inner */',
    'SELECT 1; SELECT 2', 'SELECT :kb_1', 'SELECT $1::text', 'SELECT "missing', 'SELECT $🎁$missing;',
  ]) assert.throws(() => redactSql(sql, error, pg), sql);
  for (const sqlMode of ['off', '', undefined]) {
    assert.throws(() => redactSql('SELECT 1;', error, { ...pg, sqlMode }), /引号/);
  }
  const sql = "SELECT naem, 'private'::text, $$also private$$ FROM products WHERE id=5;";
  const draft = redactSql(sql, error, pg);
  const fixed = draft.input.sql.replace('naem', 'name');
  for (const bad of [
    fixed.replace(':kb_1', ':kb_2'), fixed.replace(':kb_1', '$$literal$$'), fixed.replace(':kb_3', '$1'),
    fixed + ' SELECT 2;', fixed + ' /* hint */', fixed.replace(' WHERE id=:kb_3', ''),
  ]) assert.throws(() => draft.restore(bad), bad);
});

test('SQLSTATE summaries keep server data local and allow only identifiers present after redaction', () => {
  assert.equal(postgresFailureHint(error), '找不到列「naem」 · 42703');
  assert.equal(postgresFailureHint('duplicate key'), '');
  assert.equal(diagnosticCode(error, 'SELECT :kb_1 FROM products', 'postgres'), 'no such column');
  assert.equal(diagnosticCode('写入执行失败（42703）：column "naem" of relation "private" does not exist',
    'UPDATE products SET naem=:kb_1', 'postgres'), 'no such column: naem');
  assert.equal(diagnosticCode('查询失败（42P01）：relation "private.produtcs" does not exist',
    'SELECT * FROM produtcs', 'postgres'), 'no such table: produtcs');
  assert.equal(diagnosticCode('查询失败（42883）：operator does not exist: secret', '', 'postgres'), 'undefined function or operator');
  assert.equal(diagnosticCode('查询失败（23505）：duplicate key secret', 'SELECT secret', 'postgres'), 'SQL statement failed');
  assert.equal(diagnosticCode('查询失败（42601）：syntax error at or near "secret"', '', 'postgres'), 'syntax error');
});

test('PostgreSQL preselection folds unquoted names only, excluding aliases, functions, other schemas and CTEs', () => {
  const objects = ['Private', 'private', 'products', 'Products', 'totals', 'created_at', 'other'].map(name => ({ name, kind: 'table' }));
  const sql = 'WITH totals(id,n) AS NOT MATERIALIZED (SELECT id,EXTRACT(YEAR FROM created_at) FROM PUBLIC.Products) ' +
    'SELECT * FROM totals JOIN "other".private USING(id) JOIN "Private" USING(id) JOIN other() f USING(id)';
  assert.deepEqual(tableScope(sql, pg, objects).selected.sort(), ['Private', 'products']);
  assert.deepEqual(tableScope('SELECT * FROM "Products"', pg, objects).selected, ['Products']);
  assert.deepEqual(tableScope('UPDATE ONLY public.Products SET name = $a$FROM other$a$', pg, objects).selected, ['products']);
  assert.deepEqual(tableScope('INSERT INTO products(id) VALUES(1) ON CONFLICT(id) DO UPDATE SET x=1', pg, objects).selected, ['products']);
  assert.deepEqual([...repairTables('SELECT * FROM "AI 商店"."Products";', {...pg, schema:'AI 商店'})], ['Products']);
  assert.deepEqual([...repairTables('SELECT * FROM Foo$bar;', pg)], ['foo$bar']);
});

test('PostgreSQL local spelling keeps quoted identifiers, private values, comments and case-sensitive tables intact', () => {
  const sql = 'SELECT "naem", $$naem$$ FROM products /* naem */;';
  assert.equal(localRepair(sql, error, [products], pg).sql, sql.replace('"naem"', '"name"'));
  const query = 'SELECT p.naem FROM public.products p;';
  assert.equal(localRepair(query, error, [products], pg).sql, query.replace('naem', 'name'));
  assert.equal(localRepair('SELECT naem FROM other.products;', error, [products], pg), null);
  assert.equal(localRepair('SELECT naem FROM "Products";', error, [products], pg), null);
  assert.equal(localRepair('SELECT naem FROM products;', error, [products, products], pg), null);
  assert.equal(localRepair('SELECT * FROM produtcs;', '查询失败（42P01）：relation "produtcs" does not exist',
    [products], pg).sql, 'SELECT * FROM products;');
});

test('PostgreSQL repair is offered for single statements and confirmed rollbacks only', () => {
  const query = 'SELECT naem FROM products;';
  const typo = '-- keep me\nSELETC name FROM products;';
  const blocked = '当前连接仅允许只读 SQL（SELECT / WITH / EXPLAIN / SHOW / VALUES）';
  const readOnly = { count: 1, readOnly: true };
  assert.ok(postgresRepairableFailure(query, error, readOnly));
  assert.ok(postgresRepairableFailure(typo, blocked, readOnly));
  assert.equal(localRepair(typo, blocked, [products], pg).sql, typo.replace('SELETC','SELECT'));
  assert.equal(postgresRepairableFailure('DELETE FROM products;', blocked, readOnly), false);
  for (const options of [
    { count: 2 }, { count: 0 }, { transactionScript: true, rollback: 'unknown' },
    { transactionScript: true, rollback: 'failed' }, { transactionScript: true },
  ]) assert.equal(postgresRepairableFailure(query, error, options), false);
  assert.ok(postgresRepairableFailure(query, error, { transactionScript: true, rollback: 'succeeded' }));
  for (const detail of ['[PG_OUTCOME_UNKNOWN] ', '[PG_CONNECTION_LOST] ', '查询已取消', '[TX_OUTCOME_UNKNOWN] ']) {
    assert.equal(postgresRepairableFailure(query, detail + error, readOnly), false);
  }
  assert.equal(postgresRepairableFailure(query, '连接失败（08003）：secret', readOnly), false);
  assert.equal(canRepair('TRUNCATE products;', pg), false);
});

test('PostgreSQL refuses AI changes to write destinations, aliases, filters, policy and statement count', () => {
  const src = "UPDATE ONLY public.products AS p SET naem='原值' WHERE p.id=21 RETURNING p.id;";
  const draft = redactSql(src, error, pg);
  const fixed = draft.input.sql.replace('naem', 'name');
  assert.equal(draft.restore(fixed), src.replace('naem', 'name'));
  for (const bad of [
    fixed.replace('products', 'other'), fixed.replace('public','secret'), fixed.replace('ONLY ', ''),
    fixed.replace('AS p','AS q'), fixed.replace('id=', 'id<>'), fixed.replace('p.id=', 'p.no='),
    fixed.replace('RETURNING p.id', ''), fixed + ' DELETE FROM products;', fixed.replace('name=', 'name=name||'),
  ]) assert.throws(() => draft.restore(bad), bad);
  assert.throws(() => validatePatch(src, "UPDATE public.products SET name='原值';", false, null, pg));
});

test('PostgreSQL import preserves exact keys, identity mode, NULL, DEFAULT, text escaping and generated columns', () => {
  const data = { columns: ['编号','商品名称'], rows: [['0001', "O'Reilly \\"],['1','private'],['9007199254740993','大数']] };
  const profiles = profileColumns(data);
  const payload = mappingInput(profiles, products.columns, ['','']);
  assert.deepEqual(payload.targets.map(t => t.name), ['id','name']);
  assert.doesNotMatch(JSON.stringify(payload), /private|9007199254740993|upper_name|大数/);
  assert.match(mappingRisk(profiles[0], products.columns[0]), /前导零/);
  assert.deepEqual(duplicateKeys(data, products.columns, ['id','name'], 'postgres'), [{ row:2, first:1 }]);
  const sql = buildImportSql(data, ['id','name'], products, 'postgres');
  assert.match(sql, /^INSERT INTO "public"\."products" \("id", "name"\) OVERRIDING SYSTEM VALUE\nVALUES\n/);
  assert.ok(sql.includes("E'O''Reilly \\\\'"));
  assert.match(sql, /E'9007199254740993'/);
  const byDefault = { ...products, columns: [
    {...products.columns[0], identityGeneration: 'byDefault'}, products.columns[1], { name:'extra', nullable:true },
  ] };
  const other = buildImportSql({columns:['id','name','extra'],rows:[[undefined,'A',null]]}, ['id','name','extra'], byDefault, 'postgres');
  assert.doesNotMatch(other, /OVERRIDING|upper_name/);
  assert.match(other, /\(DEFAULT, E'A', NULL\);$/);
});

test('PostgreSQL classifies common built-in column types and matches equivalent boolean keys', () => {
  for (const [dataType, kind] of [
    ['bytea','blob'],['interval','text'],['jsonb','text'],['uuid','text'],['point','text'],
    ['integer[]','text'],['boolean[]','text'],['timestamp with time zone','date'],['numeric(18,4)','numeric'],
  ]) assert.equal(targetKind({ dataType }), kind, dataType);
  assert.equal(profileColumns({columns:['bin'], rows:[['\\xABCD']]})[0].kind, 'blob');
  assert.deepEqual(duplicateKeys({ rows: [['true'],['t'],['yes'],['off'],[false]] },
    [{ name:'active', primaryKey:true, dataType:'boolean' }], ['active'], 'postgres'),
  [{ row:2, first:1 }, { row:3, first:1 }, { row:5, first:4 }]);
});

test('PostgreSQL replica summary distinguishes patch releases without printing Debian build labels', () => {
  const summary = replicaSummary({ image:'postgres:17', version:'17.12 (Debian 17.12-1)', sourceVersion:'17.10', tables:2, rows:104 });
  assert.match(summary, /PostgreSQL 源库 17\.10 → 副本 17\.12/);
  assert.doesNotMatch(summary, /Debian/);
  assert.match(summary, /2 张表 · 104 行快照 · 副本已移除/);
});

test('auto mapping reserves exact names and does not guess across duplicate headers or case variants', () => {
  const columns = [{name:'id'},{name:'ID'},{name:'Name'},{name:'note',generated:true}];
  assert.deepEqual(autoMapColumns(['Id','ID','name','note'],columns), ['','ID','Name','']);
  assert.deepEqual(autoMapColumns(['NAME','Name','id','ID'], columns), ['','Name','id','ID']);
  assert.deepEqual(autoMapColumns(['id','id','NAME'], columns), ['','','Name']);
});

test('native array values, JSON arrays and binary input keep quotes, literal NULL, precision and dimensions', () => {
  assert.equal(postgresInput('{"a",NULL,"NULL"}','text[]'), '{"a",NULL,"NULL"}');
  assert.equal(postgresInput('[0:1]={10,20}','integer[]'),'[0:1]={10,20}');
  assert.equal(postgresInput('[9007199254740993,null,"NULL"]','text[]'),'{"9007199254740993",NULL,"NULL"}');
  assert.equal(postgresInput('[[1,2],[3,4]]','bigint[]'),'{{"1","2"},{"3","4"}}');
  assert.equal(postgresInput('[]','date[]'),'{}');
  assert.equal(postgresInput('["a,b","b\\"c","x\\\\y"]','text[]'),'{"a,b","b\\"c","x\\\\y"}');
  assert.equal(postgresInput('[{"n":9007199254740993}]','jsonb[]'),'{"{\\"n\\":9007199254740993}"}');
  assert.equal(postgresInput('0x00ff','bytea'),'\\x00ff');
  assert.equal(postgresInput('0x00ff','text'),'0x00ff');
  assert.equal(postgresInput('\\x1234','bytea'),'\\x1234');
  assert.equal(postgresInput('[1,2]','jsonb'),'[1,2]');
  for (const array of ['[1,[2]]','[[1],[2,3]]','[[]]','[{}]','[invalid]','[[[[[[[0]]]]]]]']) {
    assert.throws(() => postgresInput(array,'integer[]'), array);
  }
  assert.throws(() => postgresInput('0xffa','bytea'),/偶数/);
  assert.deepEqual(duplicateKeys({rows:[['0xaB'],['\\xAb']]}, [{name:'id',dataType:'bytea',primaryKey:true}], ['id'], 'postgres'), [{row:2,first:1}]);
});

test('typed imports use PostgreSQL literals for booleans and text input for JSONB or text columns', () => {
  const table = {kind:'table', schema:'public', name:'typed', columns:[
    {name:'flag', dataType:'boolean'}, {name:'raw',dataType:'jsonb'},{name:'text',dataType:'text'},{name:'values',dataType:'bigint[]'},
  ]};
  const data = decodeJson('[{"flag":true,"raw":false,"text":true,"values":[9007199254740993,2]}]');
  const sql = buildImportSql(data, data.columns, table, 'postgres');
  assert.ok(sql.endsWith("(true, E'false', E'true', E'{\"9007199254740993\",\"2\"}');"), sql);
});

test('PostgreSQL sequence forecasts and expiry are presented without rounding keys', () => {
  const future = describeSequence({ column:'序列号', next:'9007199254740995', collision:'9007199254740999', position:'3' });
  assert.match(future, /序列号.*9007199254740995.*第 3 次.*9007199254740999/);
  assert.match(describeSequence({ column:'id', next:'-1', collision:'-1', position:'1' }), /下一个编号 -1 已被占用/);
  assert.match(describeSequence({ column:'id', next:null }), /序列已用尽/);
  assert.deepEqual([600000,59901,3100,1,0,-1].map(confirmationTime), ['10:00','1:00','0:04','0:01','0:00','0:00']);
});

test('Problem filters group by field and diagnostic, never by raw row values', () => {
  const duplicate = { columns:['id'], code:'23505', message:'唯一值重复（23505）· details' };
  const items = [
    { row:1, columns:['name'], code:'23502', message:'必填列缺少值（23502）· details' },
    { row:2, ...duplicate }, { row:3, ...duplicate, message:'unique violation' },
    { row:4, message:'private-1' }, { row:5, message:'private-2' },
  ];
  assert.deepEqual(issueGroups(items).map(g => [g.label, g.records.map(i => i.row)]), [
    ['id · 唯一值重复',[2,3]], ['其他问题',[4,5]], ['name · 必填列缺少值',[1]],
  ]);
});

test('PostgreSQL continued escapes redact all parts and mask boolean constants', () => {
  const text = "SELECT naem,E'first' -- comment\r\n'\\';second',FALSE, true FROM products;";
  const draft = redactSql(text, error, pg);
  assert.equal(draft.count, 4);
  assert.doesNotMatch(draft.input.sql, /first|second|comment|true|false/i);
  assert.equal(draft.restore(draft.input.sql.replace('naem','name')), text.replace('naem','name'));
  assert.throws(() => redactSql("SELECT E'x' /*\n*/ '\\'; SELECT 2;", error, pg), /一条/);
});

test('PostgreSQL keeps aliases, casts, missing table names and write destinations distinct', () => {
  for (const sql of [
    'SELECT naem.naem FROM products AS naem;',
    'SELECT naem.naem FROM products naem;',
    'SELECT naem.naem AS naem FROM products AS naem;',
  ]) assert.equal(localRepair(sql, error, [products], pg).sql, sql.replace('.naem', '.name'));
  const missing = '查询失败（42P01）：relation "produtcs" does not exist';
  const sql = 'SELECT produtcs, name FROM produtcs;';
  assert.equal(localRepair(sql, missing, [products], pg).sql, sql.replace('FROM produtcs', 'FROM products'));
  assert.equal(localRepair('DELETE FROM produtcs WHERE id=1;', missing, [products], pg), null);
  assert.equal(localRepair('SELECT * FROM other.produtcs;', missing, [products], pg), null);
  assert.equal(localRepair('SELECT naem(), x::naem FROM products;', error, [products], pg), null);
  assert.equal(postgresFailureHint('查询失败（42703）：字段 “naem” 不存在'), '找不到列「naem」 · 42703');
  assert.equal(postgresFailureHint('查询失败（42P01）：关系 "public.produtcs" 不存在'), '找不到表「produtcs」 · 42P01');
});

test('PostgreSQL preselection covers comma joins, skipping expression commas and DISTINCT FROM', () => {
  const sql = 'SELECT id, private FROM products p, public.tags t, other.secret, fn(t.x,t.y) f ' +
    'WHERE p.name IS DISTINCT FROM private ORDER BY t.id, private;';
  assert.deepEqual([...repairTables(sql, pg)], ['products','tags']);
  const nested = 'SELECT (SELECT id FROM lines, codes) FROM products, (SELECT 2) p, LATERAL f(p.id) x';
  assert.deepEqual([...repairTables(nested, pg)], ['lines','codes','products']);
});

test('PostgreSQL repair paths agree on statement, CTE and query restrictions', () => {
  for (const sql of [
    'SELECT name INTO staging FROM products;', 'SELECT 1; SELECT 2;',
    'WITH d AS (DELETE FROM products RETURNING *) SELECT * FROM d;',
    'SELECT current_setting(pg_setting) FROM pg_catalog.pg_tables;',
    "SELECT nextval('table_seq');", 'SELECT ' + '汉'.repeat(90000),
  ]) assert.equal(canRepair(sql, pg), false);
  const draft = redactSql("SELECT naem,'line\\r\\n' FROM products;", error, pg);
  const fixed = draft.input.sql.replace('naem','name');
  assert.throws(() => draft.restore(fixed.replace(':kb_1', 'E:kb_1')), /边界/);
  assert.throws(() => draft.restore(fixed.replace('FROM', 'INTO other FROM')), /类型/);
  const multiline = "SELECT naem,'line\r\nnext' FROM products;";
  const raw = redactSql(multiline, error, pg);
  assert.equal(raw.restore(raw.input.sql.replace('naem','name')), multiline.replace('naem','name'));
});

test('PostgreSQL bytea accepts whole-byte whitespace and rejects split bytes without losing duplicate checks', () => {
  assert.equal(postgresInput('0x01 23 45\nAB\tcd','bytea'),'\\x012345ABcd');
  assert.equal(postgresInput('\\x\nFE FF','bytea'),'\\xFEFF');
  assert.equal(postgresInput('0x','bytea'),'\\x');
  for (const input of ['0xa b', '0xa3 b c','\\x0l','0xai']) assert.throws(() => postgresInput(input,'bytea'),/十六进制/);
  assert.deepEqual(duplicateKeys({rows:[['0x00 AB'],['\\x00ab']]}, [{name:'id',dataType:'bytea',primaryKey:true}], ['id'], 'postgres'), [{row:2,first:1}]);
});

test('PostgreSQL decimal inputs smaller than a JavaScript float retain exact nonzero text', () => {
  const data = decodeJson('[{"n":1e-400},{"n":-1.23e-317},{"n":0.0}]');
  assert.deepEqual(data.rows, [['1e-400'],['-1.23e-317'],[0]]);
  const table = {...products, columns:[{name:'n',dataType:'numeric'}]};
  const sql = buildImportSql(data,['n'],table,'postgres');
  assert.match(sql, /E'1e-400'/);
  assert.throws(() => buildImportSql(data,[],table,'postgres'), /映射不完整/);
  assert.throws(() => buildImportSql({columns:['n'],rows:[[]]},['n'],table,'postgres'), /列数/);
});

test('PostgreSQL localized errors can use an exact local cursor without disclosing values', () => {
  const message = '查询校验失败（42703）：la colonne demandée est introuvable';
  const sql = "SELECT '🧪', 'naem', /* naem */ NAEM FROM products;";
  const fix = offset => localRepair(sql, message, [products], pg, offset);
  assert.equal(fix(sql.indexOf('NAEM')).sql, sql.replace('NAEM', 'name'));
  for (const bad of [sql.indexOf('naem'), sql.lastIndexOf('naem'), sql.indexOf('NAEM') + 1, -1, undefined]) {
    assert.equal(fix(bad), null);
  }
  const quoted = 'SELECT "naem" FROM products';
  assert.equal(localRepair(quoted, message, [products], pg, 7).sql, 'SELECT "name" FROM products');
  assert.equal(redactSql(quoted, message, pg, 7).input.diagnostic, 'no such column');
  assert.equal(redactSql('SELECT naem FROM products', message, pg, 7).input.diagnostic, 'no such column: naem');
  assert.equal(postgresFailureHint(message, quoted, 7), '找不到列「naem」 · 42703');
  assert.equal(postgresFailureHint(message, sql, sql.indexOf('naem')), '找不到引用的列 · 42703');
  const table = 'SELECT id FROM produtcs';
  assert.equal(localRepair(table, '查询失败（42P01）：Tabelle fehlt', [products], pg,
    table.indexOf('produtcs')).sql, 'SELECT id FROM products');
  assert.equal(localRepair('SELECT naem.id FROM products', message, [products], pg, 7), null);
  assert.equal(localRepair(sql, message, [products, products], pg, sql.indexOf('NAEM')), null);
});

test('copy and import clocks include receipt delays, laptop sleep and clock changes', () => {
  const receipt = { validForMs:600000, expiresAtMs:1000000 };
  let wall = 410000, mono = 22;
  const timer = data => reviewTime(data, () => wall, () => mono);
  const remaining = timer(receipt);
  assert.equal(remaining(), 590000);
  mono += 11000;
  assert.equal(remaining(), 579000);
  wall -= 1000;
  assert.equal(remaining(), 579000);
  wall = 990000;
  assert.equal(remaining(), 10000);
  wall = 900000;
  assert.equal(remaining(), 10000);
  mono += 3000;
  assert.equal(remaining(), 7000);
  mono += 7000;
  assert.equal(remaining(), 0);
  wall = 1000000;
  assert.equal(remaining(), 0);
  const delayed = timer(receipt);
  wall = 405000;
  assert.equal(remaining(), 0);
  assert.equal(delayed(), 0);
  const reversed = timer(receipt);
  wall = 350000;
  assert.equal(reversed(), 0);
  wall = 400000;
  const monotonic = timer(receipt);
  mono += 600000;
  assert.equal(monotonic(), 0);
  assert.equal(timer({ validForMs:600000 })(), 0);
  assert.equal(timer({ ...receipt, expiresAtMs:NaN })(), 0);
});

test('PostgreSQL suggests the exact identifier case without folding quoted or non-ASCII names', () => {
  const items = { ...products, columns:[{ name:'itemName' }] };
  const missing = '查询失败（42703）：column "itemname" does not exist';
  const sql = "SELECT itemName, 'itemName' FROM products;";
  assert.equal(localRepair(sql, missing, [items], pg).sql, sql.replace('itemName','"itemName"'));
  assert.equal(localRepair('SELECT "itemname" FROM products', missing, [items], pg).sql, 'SELECT "itemName" FROM products');
  const conflict = { ...items, columns:[...items.columns,{ name:'ItemName' }] };
  assert.equal(localRepair(sql, missing, [conflict], pg), null);
  assert.equal(localRepair('SELECT * FROM users', '查询失败（42P01）：relation "users" does not exist',
    [{ ...products, name:'Users' }], pg).sql, 'SELECT * FROM "Users"');
  assert.equal(localRepair('SELECT ÄBC FROM products', '查询失败（42703）：column "Äbc" does not exist',
    [{ ...products, columns:[{ name:'äbc' }] }], pg), null);
});

test('PostgreSQL offers exact, local ambiguous-column choices without picking an alias', () => {
  const message = '查询失败（42702）：Spaltenverweis ist mehrdeutig';
  const sql = `SELECT '🐘', /* id */ "id", p.id FROM public.products p LEFT JOIN products AS "对比" ON p.id = "对比".id;`;
  const items = columnChoices(sql, message, [products], pg, sql.indexOf('"id"'));
  assert.deepEqual(items.map(item => item.label), ['p."id"','"对比"."id"']);
  for (const choice of items) {
    assert.equal(choice.table, 'products');
    assert.equal(choice.sql, sql.replace('"id"', choice.label));
    assert.doesNotThrow(() => validatePatch(sql, choice.sql, false, undefined, pg));
  }
  const other = { ...products, name:'items' };
  const plain = 'SELECT NAME FROM products JOIN items ON products.id = items.id;';
  assert.deepEqual(columnChoices(plain, message, [products,other], pg, 7).map(item => item.label),
    ['products.NAME','items.NAME']);
  for (const offset of [null,undefined,-1,sql.indexOf("'"),sql.indexOf('/*'),sql.indexOf('p.id')+2,sql.indexOf('"id"')+1]) {
    assert.deepEqual(columnChoices(sql, message, [products], pg, offset), []);
  }
  assert.deepEqual(columnChoices(sql, error, [products], pg, sql.indexOf('"id"')), []);
  assert.deepEqual(columnChoices(sql, message, [products], { dialect:'mysql' }, sql.indexOf('"id"')), []);
});

test('ambiguous-column choices skip writes, mixed scopes, missing catalogs and complex joins', () => {
  const message = '执行失败（42702）：列有歧义';
  for (const query of [
    'SELECT id FROM products p JOIN products q USING (id)',
    'SELECT id FROM products p JOIN products q ON true; SELECT 1',
    'SELECT id FROM products p JOIN other.products q ON true',
    'SELECT id FROM products p JOIN products p ON true',
    'SELECT id FROM products p JOIN missing q ON true',
    'SELECT id FROM products p JOIN products q(k,v) ON true',
    'SELECT id FROM products p JOIN (SELECT * FROM products) q ON true',
    'SELECT id FROM products p JOIN products q ON true WHERE EXISTS (SELECT 1)',
    'SELECT id FROM products p JOIN products q ON true UNION SELECT 1',
    'SELECT id FROM products p NATURAL JOIN products q',
    'WITH a AS (SELECT * FROM products) SELECT id FROM products p JOIN products q ON true',
    'UPDATE products SET name = id FROM products p JOIN products q ON true',
    'DELETE FROM products USING products p WHERE id = 1',
  ]) {
    assert.deepEqual(columnChoices(query, message, [products], pg, query.indexOf('id')), [], query);
  }
});

test('catalog categories keep enum names, arrays and bit strings out of numeric mapping warnings', () => {
  const fields = [
    ['"shipment"."priorityInt"', 'E', 'text'], ['stage', 'E', 'text'],
    ['int4range','R','text'], ['integer[]','A','text'], ['bit varying(8)','V','text'],
    ['interval','T','text'], ['boolean','B','boolean'], ['timestamp with time zone','D','date'],
    ['bigint','N','integer'], ['numeric(10,4)','N','numeric'], ['double precision','N','real'],
    ['pg_catalog.bytea','U','blob'], ['jsonb','U','text'],
  ];
  for (const [dataType, postgresTypeCategory, kind] of fields) {
    assert.equal(targetKind({dataType, postgresTypeCategory}), kind, dataType);
  }
  const profile = profileColumns({columns:['flag'],rows:[['0001']]})[0];
  const field = { name:'status',dataType:'"internal"."priorityInt"',postgresTypeCategory:'E',nullable:true };
  assert.equal(mappingRisk(profile, field), '');
  const input = mappingInput([profile], [field], ['']);
  assert.equal(input.targets[0].kind, 'text');
  assert.doesNotMatch(JSON.stringify(input), /internal|priorityInt|0001|postgresTypeCategory/);
});

test('replica failure points into the exact raw draft and proposes one localized replacement', () => {
  const original = 'SELECT idd, name FROM products;';
  const raw = "  \n  SELECT '🐘', id,\n 🐣 AS tag, naem FROM products  \n";
  const sql = raw.trim() + ';', offset = sql.indexOf('naem');
  for (const message of ['第 1 条 · PostgreSQL（42703）· column "naem" does not exist',
    '第 3 条 · PostgreSQL（42703）· Spalte »naem« existiert nicht']) {
    const problem = repairProblem(original, raw, {message,sqlOffset:offset}, [products], pg);
    assert.equal(raw.slice(problem.from, problem.to), 'naem');
    assert.equal(problem.line, 3);
    assert.equal(problem.column, [...' 🐣 AS tag, '].length + 1);
    assert.equal(problem.fixes.length, 1);
    assert.equal(problem.fixes[0].value, raw.replace('naem','name'));
    assert.equal(problem.fixes[0].sql, sql.replace('naem','name'));
  }
});

test('replica corrections never alter other tokens or approve missing positions', () => {
  const original = 'SELECT missing FROM products;';
  const raw = 'SELECT naem, naem FROM products;';
  const offset = raw.indexOf('naem');
  const problem = repairProblem(original, raw, {message:error, sqlOffset:offset}, [products], pg);
  assert.deepEqual(problem.fixes.map(fix => fix.value), ['SELECT name, naem FROM products;'],
    'a repeated spelling must only change at the exact server offset');
  for (const sqlOffset of [undefined,-1,NaN,raw.length + 1]) {
    assert.equal(repairProblem(original, raw, {message:error, sqlOffset}, [products], pg), null);
  }
  assert.equal(repairProblem(original, raw, {message:error, sqlOffset:offset}, [products], {dialect:'sqlite'}), null);
  const last = '  SELECT id +  \n';
  const missing = repairProblem(original, last, {message:'PostgreSQL（42601）· syntax error',sqlOffset:'SELECT id +'.length}, [], pg);
  assert.equal(missing.from, last.trimEnd().length);
  assert.equal(missing.from, missing.to);
  assert.deepEqual(missing.fixes, []);
});

test('ambiguous preview fields present aliases as alternatives, keeping other edits and WHERE intact', () => {
  const original = 'SELECT naem FROM products p JOIN products q ON p.id = q.id WHERE p.id = 1;';
  const raw = original.replace('naem','name');
  const result = repairProblem(original, raw, {
    message:'第 1 条 · PostgreSQL（42702）· référence ambiguë', sqlOffset:raw.indexOf('name'),
  }, [products], pg);
  assert.deepEqual(result.fixes.map(f => f.replacement), ['p.name','q.name']);
  assert.equal(result.fixes[1].value, original.replace('naem','q.name'));
  const unsafe = raw.split(' WHERE')[0] + ';';
  assert.deepEqual(repairProblem(original, unsafe, {
    message:'PostgreSQL（42702）· référence ambiguë', sqlOffset:unsafe.indexOf('name'),
  }, [products], pg).fixes, []);
});

test('qualified missing columns respect the exact relation and reported field across localized diagnostics', () => {
  const second = { ...products, name:'orders', columns:[...products.columns, {name:'naem'}] };
  const sql = `SELECT '🎁', "售 价" /* note */ .naem, q.naem FROM public.products AS "售 价" JOIN orders q ON q.id="售 价".id;`;
  const offset = sql.indexOf('"售 价"');
  const expected = sql.replace('.naem', '.name');
  for (const message of ['查询失败（42703）：la colonne est absente', 'PostgreSQL（42703）· column p.naem does not exist']) {
    for (const at of [offset, sql.indexOf('naem')]) {
      const result = localRepair(sql, message, [products, second], pg, at);
      assert.equal(result.sql, expected);
      assert.match(result.reason, /来源表 products/);
      const problem = repairProblem('SELECT naem FROM products;', sql, {message, sqlOffset:at}, [products, second], pg);
      assert.equal(sql.slice(problem.from, problem.to), 'naem');
      assert.deepEqual(problem.fixes.map(fix => fix.value), [expected]);
    }
    assert.equal(localRepair(sql, message, [products, second], pg, sql.indexOf('q.naem')), null);
    assert.equal(localRepair(sql, message, [products], pg, offset), null);
  }
  const hidden = 'SELECT p."naem" FROM products p';
  const message = '查询失败（42703）：Spalte unbekannt';
  assert.equal(localRepair(hidden, message, [products], pg, 7).sql, 'SELECT p."name" FROM products p');
  const input = redactSql(hidden, message, pg, 7).input;
  assert.equal(input.diagnostic, 'no such column');
  assert.doesNotMatch(JSON.stringify(input), /naem/);
});

test('qualified spelling abstains on unknown aliases, ambiguous scopes, casts, functions and non-matching locations', () => {
  const message = '查询失败（42703）：Spalte unbekannt';
  for (const sql of [
    'SELECT p.naem FROM products q',
    'SELECT p.naem FROM products p JOIN products p ON true',
    'SELECT p.naem FROM products p JOIN products q USING(id)',
    'SELECT p.naem FROM products p WHERE EXISTS (SELECT 1)',
    'SELECT p.naem FROM other.products p',
    'SELECT p.naem FROM products p(x,y,z)',
    'SELECT p.naem() FROM products p',
    'SELECT p.naem.id FROM products p',
    'SELECT public.p.naem FROM products p',
    'SELECT 1::p.naem FROM products p',
    'SELECT name COLLATE p.naem FROM products p',
    'WITH p AS (SELECT * FROM products) SELECT p.naem FROM p',
    'UPDATE products p SET name=p.naem',
  ]) assert.equal(localRepair(sql, message, [products], pg, sql.indexOf('p.naem')), null, sql);
  const self = 'SELECT p.naem, q.naem FROM products p JOIN products q ON p.id=q.id';
  assert.equal(localRepair(self, message, [products], pg, self.indexOf('q.naem')).sql, self.replace('q.naem','q.name'));
  assert.equal(localRepair(self, error, [products], pg, self.indexOf('p.id')), null);
  assert.equal(localRepair(self, error, [products], pg, self.indexOf('naem') + 1), null);
});

test('grouped spelling is explicit and limited to bare columns in the same projection', () => {
  const query = "SELECT naem, 'naem', id AS naem, naem AS label, upper(naem) FROM products WHERE naem='naem';";
  const fix = sql => localRepair(sql, error, [products], pg, sql.indexOf('naem'));
  const result = fix(query);
  assert.equal(result.sql, query.replace('naem', 'name'));
  assert.equal(result.group.count, 2);
  assert.equal(result.group.sql, "SELECT name, 'naem', id AS naem, name AS label, upper(naem) FROM products WHERE naem='naem';");
  for (const sql of [
    "SELECT naem, p.naem FROM products p", "SELECT naem, true AS naem FROM products",
    "SELECT naem, naem + 1 FROM products", "SELECT naem FROM products WHERE naem = 1",
    "SELECT naem, naem FROM products p JOIN products q ON p.id=q.id",
    "UPDATE products SET naem=1 WHERE naem = 2",
  ]) assert.equal(fix(sql)?.group, undefined, sql);
});

test('model write corrections use the PostgreSQL cursor even when two tables spell a field the same way', () => {
  const text = "/* 🥝 */ UPDATE products p SET naem = s.naem || '🫖' FROM staging s WHERE p.id=s.id;";
  const cursor = text.indexOf('naem');
  const spelling = { before:'naem', after:'name' };
  for (const detail of [error, '请求失败（42703）：la colonne est introuvable']) {
    const patch = redactSql(text, detail, pg, cursor);
    const sql = patch.input.sql;
    assert.equal(patch.restore(sql.replace('naem','name'), spelling), text.replace('naem','name'));
    for (const wrong of [sql.replace('s.naem','s.name'), sql.replaceAll('naem','name')]) {
      assert.throws(() => patch.restore(wrong, spelling), /错误字段/);
    }
    const source = redactSql(text, detail, pg, text.indexOf('s.naem'));
    assert.equal(source.restore(sql.replace('s.naem','s.name'), spelling), text.replace('s.naem','s.name'));
    assert.throws(() => source.restore(sql.replace('naem','name'), spelling), /错误字段/);
  }
  const ambiguous = redactSql(text, error, pg);
  assert.throws(() => ambiguous.restore(ambiguous.input.sql.replace('naem','name')), /错误字段/);
  const wrong = redactSql(text, error, pg, text.indexOf('products'));
  assert.throws(() => wrong.restore(wrong.input.sql.replace('naem','name')), /错误字段/);
  assert.doesNotThrow(() => validatePatch(text, text.replaceAll('naem','name'), false, undefined, pg));
});

test('PostgreSQL unquoted non-ASCII fields stay case sensitive in model write checks', () => {
  for (const text of [
    'UPDATE products SET naem = Журнал WHERE id=1;',
    'UPDATE products SET naem = name WHERE Журнал=2;',
    'INSERT INTO products (naem, Журнал) VALUES (1, 2);',
  ]) {
    const patch = redactSql(text, error, pg, text.indexOf('naem'));
    const correct = patch.input.sql.replace('naem','name');
    assert.equal(patch.restore(correct), text.replace('naem','name'));
    assert.throws(() => patch.restore(correct.replace('Журнал','журнал')), /错误字段|WHERE/);
  }
});
