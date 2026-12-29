import test from 'node:test';
import assert from 'node:assert/strict';
import { canRepair, diagnosticCode, localRepair, normalizePatch, redactSql, validatePatch } from '../src/ai/repair.js';
import { duplicateKeys, localMappings, mappingInput, mappingRisk, profileColumns, reviewMappings } from '../src/ai/import.js';
import { keyAction, modelTarget } from '../src/ai/settings.js';
import { autoMapColumns, buildImportSql, buildInspectionRows, decodeJson } from '../src/data-transfer.js';

const objects = [{ name: 'orders', columns: [{ name: 'id' }, { name: 'name' }] }];
const table = { kind: 'table', name: 'customers', schema: 'main', columns: [
  { name: 'id', dataType: 'INTEGER', primaryKey: true, identity: true, comment: 'private-meta' },
  { name: 'name', dataType: 'TEXT', nullable: false, defaultValue: "'secret-default'" },
  { name: 'email', dataType: 'TEXT', nullable: false },
  { name: 'generated', dataType: 'TEXT', generated: true },
] };

test('settings show the actual endpoint; remote HTTP and embedded credentials are rejected', () => {
  for (const [input, output] of [
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/v1/chat/completions'],
    ['https://host.test/proxy/v1/', 'https://host.test/proxy/v1/chat/completions'],
    ['http://[::1]/chat/completions', 'http://[::1]/chat/completions'],
  ]) {
    assert.equal(modelTarget(input).url, output);
    assert.equal(modelTarget(input).modelsUrl, output.replace('/chat/completions', '/models'));
  }
  assert.equal(modelTarget('https://model.test/proxy/v1/chat/completions/').modelsUrl,
    'https://model.test/proxy/v1/models');
  assert.equal(modelTarget('docker://model-runner').modelsUrl, undefined);
  assert.equal(modelTarget('docker://model-runner').docker, true);
  for (const invalid of ['docker://other', 'file:///tmp/model', 'http://intranet', 'https://user:password@test',
    'http://localhost.example.org', 'https://example.org/x?key=secret', 'https://example.org/#other', 'https://host.test/?', 'https://host.test/#', 'https:host.test']) {
    assert.ok(modelTarget(invalid).error, invalid);
  }
  const settings = { config: { endpoint: 'https://host.test/v1' }, hasKey: true };
  const newConfig = { endpoint: 'https://host.test/other' };
  assert.throws(() => keyAction(settings, newConfig, '', false, false), /地址/);
  assert.deepEqual(keyAction(settings, settings.config, '', false), { action: 'keep' });
  assert.deepEqual(keyAction(settings, newConfig, '', true), { action: 'remove' });
  assert.deepEqual(keyAction(settings, newConfig, 'synthetic', false, false), { action: 'replace', key: 'synthetic', persist: false });
});

test('model mapping excludes values, manually assigned, generated and occupied fields', () => {
  const data = { columns: ['编号', '姓名', 'email', '附加'], rows: [['00001', 'private-label', 'person@test', 'private-other']] };
  const profiles = profileColumns(data);
  const used = autoMapColumns(data.columns, table.columns);
  const payload = mappingInput(profiles, table.columns, used, new Set([3]));
  assert.deepEqual(payload.sources.map(item => [item.id, item.kind]), [[0, 'identifier'], [1, 'text']]);
  assert.deepEqual(payload.targets.map(item => item.id), [0, 1]);
  assert.doesNotMatch(JSON.stringify(payload), /private|secret|generated|00001|email|附加|person/);
  const local = localMappings(payload);
  const review = items => reviewMappings(payload, items, profiles, table.columns, used);
  assert.deepEqual(review(local).map(item => item.name), ['id', 'name']);
  assert.match(review(local)[0].risk, /前导零/);
  for (const invalid of [[...local, local[0]], [{ ...local[0], target: 3 }], [{ ...local[0], source: 7 }],
    [{ ...local[0], target: 2 }], [{ ...local[0], reason: null }]]) assert.throws(() => review(invalid));
  assert.deepEqual(used, ['', '', 'email', '']);
});

test('wide offline mappings keep source order and discard both sides of ambiguous alias groups', () => {
  const sources = Array.from({ length: 512 }, (_, i) => ({ id: i * 2, name: `列_Ａ-${i}` }));
  const targets = Array.from({ length: 1600 }, (_, i) => ({ id: i + 7, name: `列a.${i}` })).reverse();
  sources[0].name = '电子邮件';
  sources[1].name = 'Ｅｍａｉｌ';
  sources[2].name = '创建时间';
  sources[3].name = ' / - ';
  sources[4].name = '客户编号';
  targets.push({ id: 2000, name: 'email_address' }, { id: 2001, name: 'created_at' },
    { id: 2002, name: 'CreatedAt' }, { id: 2003, name: '_' }, { id: 2004, name: 'Customer.Code' });
  const proposals = localMappings({ sources, targets });
  assert.deepEqual(proposals[0], { source: 8, target: 2004, reason: '中英文字段常用别名' });
  assert.deepEqual(proposals.slice(1), sources.slice(5).map(({ id }) => ({
    source: id, target: id / 2 + 7, reason: '忽略大小写与分隔符后同名',
  })));
});

test('offline proposals abstain on collisions, and warn about units, identifiers and lost precision', () => {
  const input = (a, b) => localMappings({ sources: a.map((name,id) => ({ id,name })), targets: b.map((name,id) => ({ id,name })) });
  assert.deepEqual(input(['编号', '序号'], ['id']), []);
  assert.deepEqual(input(['邮箱'], ['email', 'email_address']), []);
  assert.equal(input(['createdAt'], ['created_at'])[0].target, 0);
  assert.deepEqual(input(['地址'], ['phone']), []);
  assert.match(mappingRisk({ name: '金额（元）' }, { name: 'amount_cents', dataType: 'INTEGER' }), /单位/);
  assert.match(mappingRisk({ name: '订单编号' }, { name: 'name', dataType: 'text' }), /含义/);
  const [profile] = profileColumns({ columns: ['code'], rows: [[null], ['9007199254740993']] });
  assert.match(mappingRisk(profile, { name: 'code', dataType: 'REAL' }), /第 2 条.*精度/);
  assert.match(mappingRisk(profile, { name: 'code', dataType: 'TEXT' }), /空值/);
  assert.equal(mappingRisk(profile, { name: 'code', dataType: 'TEXT', nullable: true }), '');
});

test('duplicate analysis uses compound SQLite key values, normalized integers and skips missing keys', () => {
  const columns = [{ name: 'company', primaryKey: true, dataType: 'TEXT' }, ...table.columns];
  const data = { columns: ['company', 'id'], rows: [
    ['ab', '007'], ['ab', '7'], ['a', '7'], ['a', null], ['a', undefined], ['a', null],
    ['a', '9007199254740992'], ['a', '9007199254740993'], ['a', '9007199254740992'],
  ] };
  assert.deepEqual(duplicateKeys(data, columns, data.columns), [{ row: 2, first: 1 }, { row: 9, first: 7 }]);
  assert.deepEqual(duplicateKeys(data, columns, ['', 'id']), []);
});

test('row inspection uses the same quoting, validation and sparse value rules as import', () => {
  const input = decodeJson(JSON.stringify([{ name: "Bob's\\n;SELECT 1", email: 'a' }, { name:'Amy', email:'b' }, { email: 'c' }]));
  const rows = buildInspectionRows(input, input.columns, table);
  assert.equal(rows.length, 3);
  rows.forEach((row, i) => assert.equal(row + ';', buildImportSql({ ...input, rows:[input.rows[i]] }, input.columns, table, 'sqlite')));
  assert.throws(() => buildInspectionRows(input, ['name', ''], table), /必填/);
});

test('redaction removes comments, single and double quoted values, blobs, dates, hex and exponents', () => {
  const source = "SELECT naem, 'O''Brien;--private', X'DEAD', 12.34e-3, 0xFF, .7, 4_567, \"secret\", [private field], `token` FROM orders /* comment */ WHERE id = 9; -- hidden";
  const safe = redactSql(source, "SQLite：no such column: naem");
  assert.equal(safe.count, 10);
  assert.equal(safe.comments, 2);
  assert.equal(safe.input.diagnostic, 'no such column: naem');
  assert.doesNotMatch(JSON.stringify(safe.input), /Brien|DEAD|12\.34|private|comment|hidden|token|secret|0xFF/);
  const final = safe.restore(safe.input.sql.replace('naem', 'name'));
  assert.match(final, /SELECT name, 'O''Brien;--private'/);
  assert.match(final, /WHERE id = 9;/);
  assert.equal(final, source.replace('naem', 'name'));
  assert.throws(() => safe.restore(safe.input.sql.replace('naem', 'name, other')), /注释/);
  assert.equal(diagnosticCode('custom trigger disclosed my-secret', safe.input.sql), 'SQLite statement failed');
  assert.equal(diagnosticCode('SQLite：UNIQUE constraint failed: secret_table.hidden', ''), 'UNIQUE constraint failed');
  assert.throws(() => redactSql("SELECT 'unclosed", ''), /未闭合/);
  assert.throws(() => redactSql('SELECT :kb_1', ''), /占位符/);
});

test('model output cannot append SQL, move, omit or duplicate protected values, or introduce hidden controls', () => {
  const safe = redactSql("SELECT naem FROM orders WHERE name='secret' AND id=2;", 'no such column: naem');
  const valid = safe.input.sql.replace('naem','name');
  assert.equal(safe.restore(valid), "SELECT name FROM orders WHERE name='secret' AND id=2;");
  for (const invalid of [valid.replace(':kb_2', ':kb_1'), valid.replace(':kb_1', ':kb_2'), valid.replace(' AND id=:kb_2',''),
    valid.replace(':kb_1', "':kb_1'"), valid + 'DROP TABLE orders;', valid + ' --', valid.replace('name FROM', 'na\u202eme FROM'),
    valid.replace('name FROM', 'name, 404 FROM'), valid.replace('WHERE','OR')]) {
    assert.throws(() => safe.restore(invalid), invalid);
  }
  assert.equal(normalizePatch('SELECT x;', ' SELECT y '), 'SELECT y;');
  assert.equal(normalizePatch('SELECT x', 'SELECT y;'), 'SELECT y');
  assert.doesNotThrow(() => validatePatch("SELECT x;", "SELECT 'x;y';"));
});

test('model write suggestions preserve operation, table and WHERE predicate, including qualified targets', () => {
  const source = "UPDATE main.orders SET naem='private' WHERE id = 7;";
  const safe = redactSql(source, 'no such column: naem');
  const fixed = safe.input.sql.replace('naem', 'name');
  assert.equal(safe.restore(fixed), source.replace('naem', 'name'));
  for (const statement of [fixed.replace('orders', 'other'), fixed.replace('main', 'temp'),
    fixed.replace('id =', 'id <>'), fixed.replace('WHERE', 'HAVING'), fixed.replace('id =', 'id OR id ='),
    fixed.replace('UPDATE', 'DELETE'), fixed.replace('SET', 'OR REPLACE SET'), fixed.replace('SET', 'SET n=NULL,') + 'SELECT 1;']) {
    assert.throws(() => safe.restore(statement), statement);
  }
  const typo = redactSql("DELETE FROM orders WHERE naem='value';", 'no such column: naem');
  const proposal = typo.input.sql.replace('naem','name');
  assert.throws(() => typo.restore(proposal), /WHERE/);
  assert.equal(typo.restore(proposal, { before:'naem', after:'name' }), "DELETE FROM orders WHERE name='value';");
  assert.throws(() => validatePatch('DELETE FROM t', 'DELETE FROM orders', true), /目标表|WHERE/);
});

test('local typo correction never edits literals or applies when the catalog is ambiguous', () => {
  const sql = "SELECT naem FROM orders WHERE name='naem';";
  const corrected = localRepair(sql, 'SQLite：no such column: naem', objects);
  assert.equal(corrected.sql, "SELECT name FROM orders WHERE name='naem';");
  assert.equal(localRepair(sql, 'SQLite：no such column: naem', objects.concat(objects)), null);
  assert.equal(localRepair(sql, 'no such column: naem', []), null);
  assert.equal(localRepair('SELECT * FROM odrers;', 'no such table: odrers', objects).sql, 'SELECT * FROM orders;');
});

test('repair scopes schema disclosure to table references and recognizes missing INSERT columns', () => {
  const source = 'SELECT alias, private, "notes", a.name FROM main.orders AS a JOIN [events] e ON a.id=e.id WHERE a.type="billing"';
  assert.deepEqual([...redactSql(source, '').identifiers], ['orders', 'events']);
  assert.deepEqual([...redactSql('UPDATE OR ABORT "orders" SET col=1', '').identifiers], ['orders']);
  const missing = 'SQLite：table orders has no column named naem';
  const insert = "INSERT INTO orders(naem) VALUES ('secret')";
  assert.equal(localRepair(insert, missing, objects).sql, insert.replace('naem', 'name'));
  assert.equal(redactSql(insert, missing).input.diagnostic, 'table orders has no column named naem');
  assert.equal(diagnosticCode(missing, 'INSERT INTO other(name) VALUES(:kb_1)'), 'has no column named');
});

test('unsupported operations cannot become reads, SELECT spelling mistakes remain repairable', () => {
  for (const sql of ['DROP TABLE missing', 'ALTER TABLE foo', 'ATTACH x', 'BEGIN', 'PRAGMA xyz',
    'WITH x AS (SELECT * FROM orders) DELETE FROM orders WHERE id IN (SELECT id FROM x)']) {
    assert.equal(canRepair(sql), false, sql);
    assert.throws(() => validatePatch(sql, 'SELECT name FROM orders'));
  }
  assert.equal(canRepair('WITH x AS (VALUES(1)) SELECT * FROM x'), true);
  for (const word of ['SELCT', 'SEELECT', 'SELETC', 'SELXCT']) {
    assert.doesNotThrow(() => validatePatch(word + ' 1', 'SELECT 1', true));
  }
});

test('model write suggestions cannot add a row, conflict policy or expression or change a second column', () => {
  const cases = [
    ["UPDATE orders SET naem='private' WHERE id=7", [
      'UPDATE orders SET name=:kb_1,admin=TRUE WHERE id=:kb_2',
      'UPDATE orders SET name=random() || :kb_1 WHERE id=:kb_2',
      'UPDATE orders SET code=:kb_1 WHERE id=:kb_2',
      'UPDATE orders SET name=:kb_1 FROM users WHERE id=:kb_2',
    ]],
    ["INSERT INTO orders(naem) VALUES('private')", [
      'INSERT INTO orders(name) VALUES(:kb_1),(NULL)',
      'INSERT OR IGNORE INTO orders(name) VALUES(:kb_1)',
      'INSERT INTO orders(name) SELECT :kb_1 FROM orders',
      'INSERT INTO orders(name) VALUES(:kb_1) ON CONFLICT DO NOTHING',
    ]],
  ];
  for (const [source, proposals] of cases) {
    const input = redactSql(source, '');
    const pair = { before: 'naem', after: 'name' };
    assert.equal(input.restore(input.input.sql.replace('naem','name'), pair), source.replace('naem','name'));
    for (const proposal of proposals) assert.throws(() => input.restore(proposal, pair), proposal);
  }
});
