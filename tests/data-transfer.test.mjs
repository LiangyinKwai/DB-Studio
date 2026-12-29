import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { autoMapColumns, buildCopiedRowsSql, buildImportSql, createExport, decodeDelimited, decodeJson, encodeDelimited, parseLosslessJson, readTransferFile } from '../src/data-transfer.js';

const data = { columns: ['id', 'note', 'value'], rows: [['9007199254740993', 'a,"b"\n中文', null], ['0002', '', '\\N'], ['3', '=SUM(A1:A2)', true]] };
const table = { schema: 'sales', name: 'items', kind: 'table', columns: [{ name: 'id', dataType: 'bigint', nullable: false, primaryKey: true }, { name: 'note', dataType: 'text', nullable: true }, { name: 'value', dataType: 'text', nullable: true }] };
const file = (name, text) => ({ name, size: new TextEncoder().encode(text).length, text: async () => text });

test('CSV and TXT retain null, empty text, literal null marker, quoted multiline values and ids', () => {
  for (const delimiter of [',', '\t', ';']) {
    const parsed = decodeDelimited(encodeDelimited(data, delimiter), delimiter);
    assert.deepEqual(parsed.columns, data.columns);
    assert.deepEqual(parsed.rows[0], data.rows[0]);
    assert.deepEqual(parsed.rows[1], data.rows[1]);
    assert.equal(parsed.rows[2][2], 'true');
  }
  assert.throws(() => decodeDelimited('a,b\n1'), /列数/);
  assert.throws(() => decodeDelimited('a\n"unclosed'), /未闭合/);
  assert.throws(() => decodeDelimited('a\n"value"extra'), /引号/);
});

test('lossless JSON retains unsafe numeric tokens and does not rewrite strings or prototype keys', () => {
  const parsed = parseLosslessJson('[{"id":9007199254740993,"decimal":1.234567890123456789,"name":"a12345678901234567","__proto__":"text"}]');
  assert.equal(parsed[0].id, '9007199254740993');
  assert.equal(parsed[0].decimal, '1.234567890123456789');
  assert.equal(parsed[0].name, 'a12345678901234567');
  const tabular = decodeJson('[{"id":9007199254740993,"note":null},{"id":"0001"}]');
  assert.deepEqual(tabular.rows, [['9007199254740993', null], ['0001', undefined]]);
  const nested = decodeJson('[{"id":9007199254740993,"payload":{"n":9007199254740995,"decimal":1.234567890123456789}}]');
  assert.equal(nested.rows[0][1], '{"n":9007199254740995,"decimal":1.234567890123456789}');
});

test('all five export formats are produced and non-XLSX formats round trip', async () => {
  for (const format of ['csv', 'txt', 'json', 'sql', 'xlsx']) {
    const output = await createExport(data, format, { table, title: 'items', driver: 'postgres' });
    assert.equal(output.name, `items.${format}`);
    if (format === 'sql') {
      assert.match(output.contents, /INSERT INTO "sales"\."items"/);
      assert.match(output.contents, /9007199254740993/);
      assert.match(output.contents, /E'a,"b"\n中文'/);
    } else if (format !== 'xlsx') {
      const parsed = await readTransferFile(file(output.name, output.contents));
      assert.deepEqual(parsed.rows[0], data.rows[0]);
    } else assert.deepEqual([...output.bytes.slice(0, 2)], [80, 75]);
  }
  await assert.rejects(createExport({ columns: ['unknown'], rows: [['value']] }, 'sql', { table }), /元数据/);
});

test('XLSX round trip preserves long text ids, null, empty strings, booleans and formula-looking strings', async () => {
  const output = await createExport(data, 'xlsx');
  const parsed = await readTransferFile({ name: 'data.xlsx', size: output.bytes.length, arrayBuffer: async () => output.bytes });
  assert.deepEqual(parsed.columns, data.columns);
  assert.deepEqual(parsed.rows, data.rows);
  const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(output.bytes);
  assert.equal(workbook.worksheets[0].getCell('B4').type, ExcelJS.ValueType.String);
});

test('XLSX supports sheet selection and cached formula results without executing formulas', async () => {
  const book = new ExcelJS.Workbook(); book.addWorksheet('Empty');
  const sheet = book.addWorksheet('Data'); sheet.addRow(['id', 'calculated']); sheet.addRow(['0001', { formula: '1+1', result: 2 }]);
  const bytes = await book.xlsx.writeBuffer(), input = { name: 'source.xlsx', size: bytes.length, arrayBuffer: async () => bytes };
  const empty = await readTransferFile(input); assert.deepEqual(empty.sheets, ['Empty', 'Data']);
  const parsed = await readTransferFile(input, { sheet: 1 }); assert.deepEqual(parsed.rows, [['0001', 2]]);
  sheet.getCell('B2').value = { formula: '1+1' };
  const missing = await book.xlsx.writeBuffer();
  await assert.rejects(readTransferFile({ ...input, arrayBuffer: async () => missing }, { sheet: 1 }), /缓存结果/);
});

test('sparse XLSX keeps row numbers, empty cells, cached zero and false, and merged values', async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Data');
  sheet.addRow(['id', 'count', 'repeated', 'checked', 'note']);
  sheet.getCell('A2').value = '90071992547409930';
  sheet.getCell('B2').value = { formula: '2-2', result: 0 };
  sheet.mergeCells('B2:C2');
  sheet.getCell('D2').value = { formula: '2=1', result: false };
  sheet.getCell('E4').value = '末列';
  const read = async () => readTransferFile({ name: 'table.xlsx', arrayBuffer: () => book.xlsx.writeBuffer() });
  assert.deepEqual((await read()).rows, [
    ['90071992547409930', 0, 0, false, null],
    [null, null, null, null, null],
    [null, null, null, null, '末列'],
  ]);
  sheet.getCell('A4').value = 9007199254740992;
  await assert.rejects(read(), /A4.*精度/);
  sheet.getCell('A4').value = { formula: '1+2' };
  await assert.rejects(read(), /A4.*缓存结果/);
});

test('sparse XLSX enforces full sheet dimensions before expanding rows', async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Sparse');
  sheet.addRow(['id']);
  sheet.getCell('A10001').value = 10000;
  const read = () => readTransferFile({ name: 'table.xlsx', arrayBuffer: () => book.xlsx.writeBuffer() });
  const result = await read();
  assert.equal(result.rows.length, 10000);
  assert.deepEqual(result.rows.at(-1), [10000]);
  sheet.getRow(2).getCell(513).value = 'too wide';
  assert.match((await read()).error, /512/);
  const tall = book.addWorksheet('Tall');
  tall.getCell('A10002').value = 'too tall';
  assert.match((await readTransferFile({ name: 'table.xlsx', arrayBuffer: () => book.xlsx.writeBuffer() }, { sheet: 1 })).error, /10000/);
});

test('field mapping validates duplicates, missing required fields, JSON and nullability before writes', () => {
  assert.deepEqual(autoMapColumns(['ID', 'note', 'unknown'], table.columns), ['id', 'note', '']);
  assert.throws(() => buildImportSql(data, ['', 'note', 'value'], table), /必填字段.*id/);
  assert.throws(() => buildImportSql(data, ['id', 'id', ''], table), /同一个目标/);
  assert.throws(() => buildImportSql({ columns: ['id'], rows: [[null]] }, ['id'], table), /不允许.*NULL/);
  const jsonTable = { ...table, columns: [...table.columns, { name: 'payload', dataType: 'jsonb', nullable: true }] };
  assert.throws(() => buildImportSql({ columns: ['id', 'payload'], rows: [['1', '{bad']] }, ['id', 'payload'], jsonTable), /JSON 格式/);
});

test('INSERT handles both dialects, generated fields, ALWAYS identity and missing default values', () => {
  const metadata = { ...table, columns: [{ ...table.columns[0], identity: true, identityGeneration: 'always' }, { ...table.columns[1], defaultValue: "'draft'" }, { name: 'computed', generated: true }] };
  const source = { columns: ['id', 'note'], rows: [['9007199254740993', undefined], ['0002', "a'b\\c"]] };
  const pg = buildImportSql(source, ['id', 'note'], metadata);
  assert.match(pg, /OVERRIDING SYSTEM VALUE/); assert.match(pg, /DEFAULT/); assert.match(pg, /E'a''b\\\\c'/);
  const mysql = buildImportSql(source, ['id', 'note'], metadata, 'mysql');
  assert.match(mysql, /INSERT INTO `sales`\.`items`/); assert.match(mysql, /CONVERT\(X'/);
  assert.throws(() => buildImportSql(source, ['id', 'computed'], metadata), /生成列/);
});

test('copied rows use readable SQL literals without changing numeric precision or string values', () => {
  const source = {
    columns: ['id', 'code', 'amount', 'label', 'day', 'path', 'binary'],
    rows: [['9007199254740993', '0002', '123456789.123456789012345678', "中文 'book'", '2026-11-20', "a\\b\n", '0x00ff']],
  };
  for (const driver of ['mysql', 'postgres']) {
    const metadata = {
      ...table,
      primaryKeys: ['id', 'code'],
      columns: [
        table.columns[0], { name: 'code', dataType: 'varchar(10)' },
        { name: 'amount', dataType: 'numeric(30,18)' }, { name: 'label', dataType: 'text' },
        { name: 'day', dataType: 'date' }, { name: 'path', dataType: 'text' },
        { name: 'binary', dataType: driver === 'mysql' ? 'varbinary(10)' : 'text' },
      ],
    };
    const mysql = driver === 'mysql';
    const prefix = mysql ? '_utf8mb4' : '';
    const path = mysql ? "CONVERT(X'615c620a' USING utf8mb4)" : "E'a\\\\b\n'";
    const binary = mysql ? "X'00ff'" : "'0x00ff'";
    const insert = buildCopiedRowsSql(source, metadata, driver, 'insert');
    assert.ok(insert.endsWith(`(9007199254740993, '0002', 123456789.123456789012345678, ${prefix}'中文 ''book''', '2026-11-20', ${path}, ${binary});`), insert);
    const update = buildCopiedRowsSql(source, metadata, driver, 'update');
    assert.ok(update.includes(` = ${prefix}'中文 ''book'''`), update);
    assert.ok(update.endsWith(mysql
      ? "WHERE `id` <=> 9007199254740993 AND `code` <=> '0002';"
      : `WHERE "id" IS NOT DISTINCT FROM 9007199254740993 AND "code" IS NOT DISTINCT FROM '0002';`), update);
  }
});

test('malformed and oversized files are rejected rather than truncated', async () => {
  await assert.rejects(readTransferFile({ ...file('big.csv', 'id\n1'), size: 21 * 1024 * 1024 }), /20 MiB/);
  assert.throws(() => decodeJson('[1,2]'), /对象数组/);
  assert.throws(() => decodeJson('{"columns":["id"],"rows":[[1,2]]}'), /列数/);
  await assert.rejects(createExport({ columns: ['value'], rows: [['a'.repeat(32768)]] }, 'xlsx'), /32767/);
});

test('delimited values retain adjacent quotes, empty last fields, CR, LF and separator characters', () => {
  const cases = ['"', '""', ' a ', 'a""""b', '', '💎', '𝕦', '\t,;', '终\r\n下一行', '\n', '\r', null, '\\N'];
  for (const separator of ['\t', ',', ';']) {
    const source = { columns: ['a', 'b', 'c'], rows: cases.flatMap(x => cases.map(y => [x, y, ''])) };
    const text = encodeDelimited(source, separator);
    assert.deepEqual(decodeDelimited('\ufeff' + text + '\r\n', separator), source);
    assert.deepEqual(decodeDelimited(text, separator), source);
  }
  for (const invalid of ['a\n""q', 'a\n"""', 'a\n"""a', 'a\nb"c', 'a\n"a" ', 'a\n"a"\t']) {
    assert.throws(() => decodeDelimited(invalid), /引号/);
  }
});

test('malformed input is rejected before replacing invalid bytes or unpaired UTF-16 surrogates', async () => {
  const bytes = new Uint8Array([0x69, 0x64, 10, 0xf0, 0x9f, 0xa6]);
  for (const format of ['csv', 'json', 'txt', 'sql']) {
    await assert.rejects(readTransferFile(new Blob([bytes]), { format }), /UTF-8/);
  }
  const input = new Blob(['\ufeffid,note\n1,🧭\r\n2,\ufeff文本']);
  assert.deepEqual((await readTransferFile(input, { format: 'csv' })).rows, [['1','🧭'], ['2','\ufeff文本']]);
  for (const driver of ['postgres', 'mysql', 'sqlite']) {
    const target = { ...table, schema: 'main' };
    const invalid = decodeJson('[{"id":"1","note":"\\ud800"}]');
    assert.throws(() => buildImportSql(invalid, invalid.columns, target, driver), /Unicode/);
    const valid = { columns: ['id', 'note'], rows: [['1', '\ufeff🧭']] };
    const sql = buildImportSql(valid, valid.columns, target, driver);
    assert.ok(sql.includes(driver === 'mysql' ? 'efbbbff09fa7ad' : '\ufeff🧭'));
  }
});

test('typed validation identifies the original cell even with repeated headers or missing JSON values', () => {
  const source = { columns: ['name', 'name', 'id'], rows: [['one', '二', '1'], ['two', null, '2']] };
  const target = { ...table, schema: 'main', columns: [{ name: 'id', dataType: 'text', nullable: false }] };
  for (const driver of ['postgres', 'mysql', 'sqlite']) {
    for (const value of [undefined, null]) {
      source.rows[1][1] = value;
      assert.throws(() => buildImportSql(source, ['', 'id', ''], target, driver), error => {
        assert.equal(error.row, 2);
        assert.equal(error.column, 1);
        assert.doesNotMatch(error.message, /two/);
        return true;
      });
    }
  }
});

test('SQL size limit includes multibyte names, delimiters and final semicolon and stops at the first oversized row', () => {
  const target = { ...table, name: '订单', schema: 'main', columns: [{ name: '名称', dataType: 'text' }] };
  const source = { columns: ['名称'], rows: [['🧭'], ['']] };
  const sql = driver => buildImportSql(source, source.columns, target, driver);
  const limit = 8 * 1024 * 1024;
  for (const driver of ['postgres', 'sqlite', 'mysql']) {
    source.rows = [['🧭'], ['']];
    const room = limit - Buffer.byteLength(sql(driver));
    const length = driver === 'mysql' ? Math.floor(room / 2) : room;
    source.rows[1][0] = 'a'.repeat(length);
    const output = sql(driver);
    assert.equal(Buffer.byteLength(output), limit - (driver === 'mysql' ? room % 2 : 0));
    if (driver === 'mysql') assert.ok(output.includes('61'.repeat(4000)));
    source.rows[1][0] += 'a';
    const unseen = [''];
    Object.defineProperty(unseen, 0, { get() { throw Error('unexpected lookup after size limit'); } });
    source.rows.push(unseen);
    assert.throws(() => sql(driver), /8 MiB/);
  }
});
