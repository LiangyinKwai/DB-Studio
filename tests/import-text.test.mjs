import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeDelimited, readTransferFile } from '../src/data-transfer.js';
import { detectDelimiter, readFileText } from '../src/import-text.js';

const read = (input, options) => readTransferFile(new Blob([input]), { format: 'csv', encoding: 'auto', delimiter: 'auto', ...options });

test('UTF-16 Excel text is recognized only by a byte order mark or an explicit encoding', async () => {
  for (const encoding of ['UTF-16LE', 'UTF-16BE']) {
    const bytes = Buffer.from('\ufeff编号\t备注\r\n001\t"甲,🌏"\r\n002\t\ufeff内容\r\n', 'utf16le');
    if (encoding === 'UTF-16BE') bytes.swap16();
    const parsed = await read(bytes);
    assert.deepEqual(parsed, {
      columns: ['编号', '备注'], rows: [['001', '甲,🌏'], ['002', '\ufeff内容']],
      encoding, delimiter: '\t',
    });
    await assert.rejects(read(bytes, { encoding: 'GB18030' }), /开头标记/);
    await assert.rejects(read(bytes, { format: 'json', encoding }), /UTF-8/);
    await assert.rejects(read(bytes, { format: 'sql', encoding }), /UTF-8/);
    assert.deepEqual(await read(bytes.slice(2), { encoding }), parsed);
    await assert.rejects(read(bytes.slice(0,-1)), /UTF-16/);
  }
  await assert.rejects(read(Buffer.from('id\n1', 'utf16le')), /无标记/);
  await assert.rejects(read(new Uint8Array([0xff, 0xfe, 0, 0])), /UTF-32/);
  assert.equal((await read('\ufeff\ufeffid\n1')).columns[0], '\ufeffid');
});

test('Chinese legacy encodings require a deliberate choice and never replace malformed bytes', async () => {
  for (const [encoding, hex] of [['GB18030', 'd6d0cec4'], ['Big5', 'a4a4a4e5']]) {
    const bytes = Buffer.concat([Buffer.from('id;note\n1;'), Buffer.from(hex, 'hex')]);
    await assert.rejects(read(bytes), /UTF-8/);
    const result = await read(bytes, { encoding });
    assert.deepEqual(result, { columns: ['id','note'], rows: [['1','中文']], delimiter: ';', encoding });
    await assert.rejects(read(bytes.slice(0, -1), { encoding }), /无法按/);
    await assert.rejects(read(bytes, { format: 'sql', encoding }), /UTF-8/);
  }
  await assert.rejects(read('id\n1', { encoding: 'other' }), /不支持/);
  const padded = Buffer.from([0,0,0xff,0xfe,0x61,0,0x62,0]);
  const text = await readFileText({ arrayBuffer: () => padded.subarray(2) }, 'auto');
  assert.deepEqual(text, { encoding: 'UTF-16LE', text: '\ufeffab' });
});

test('separator detection respects quoted headers, escaped quotes, multiline content and manual choices', async () => {
  for (const sep of [',', ';', '\t', '|']) {
    const text = '"first,name"' + sep + 'id\r\n"第一行""引号\r\n第二行;|\t"' + sep + '3\r\n';
    const parsed = await read(text);
    assert.deepEqual(parsed.columns, ['first,name', 'id']);
    assert.equal(parsed.delimiter, sep);
    assert.equal(parsed.rows[0][0], '第一行"引号\r\n第二行;|\t');
  }
  assert.equal(detectDelimiter('a;b,c\n1;2,3', '\t'), '\t');
  assert.equal(detectDelimiter('a;b\n1;2\none', ','), ',');
  assert.equal(detectDelimiter('a;b', ','), ',');
  assert.equal(detectDelimiter('a;b\n' + 'x'.repeat(70000) + ';1', ','), ',');
  assert.equal(detectDelimiter('a;b\n1;2\n' + 'x'.repeat(70000), ','), ';');
  const manual = await read('a;b\n1;2', { delimiter: ',' });
  assert.deepEqual(manual.columns, ['a;b']);
  assert.deepEqual(manual.rows, [['1;2']]);
  assert.throws(() => decodeDelimited('a,b\n"x\ny",1\n2,"broken'), /第 2 条数据第 2 列.*未闭合/);
  assert.throws(() => decodeDelimited('a,b\n"x\ny",1\n2'), /第 2 条数据.*应有 2 列.*实际 1 列/);
});
