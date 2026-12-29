import test from 'node:test';
import assert from 'node:assert/strict';
import { duplicateKeys } from '../src/ai/import.js';
import { duplicateReview, duplicateValueParts } from '../src/ai/import-duplicates.js';

const primary = (dataType, name = 'id') => ({ name, dataType, primaryKey:true });
const pairs = (field, input, driver = 'postgres') =>
  duplicateKeys({ rows:input.map(value => [value]) }, [field], [field.name], driver);
const two = [{ first:1, row:2 }];

test('PostgreSQL UUID representations and fixed-length padding warn without folding text or arrays', () => {
  const uuid = '4489b0e2-c2fc-4d2a-9513-336cf036fa15';
  assert.deepEqual(pairs(primary('uuid'), [uuid, '{4489B0E2C2FC4D2A9513336CF036FA15}',
    '4489-b0e2-c2fc-4d2a-9513-336c-f036-fa15', uuid+'-']), [...two,{ first:1,row:3 }]);
  assert.deepEqual(pairs(primary('uuid[]'), [uuid, uuid.toUpperCase()]), []);
  assert.deepEqual(pairs(primary('character(10)'), ['x ','x', 'x\t']), two);
  assert.deepEqual(pairs(primary('character varying(10)'), ['x ','x']), []);
  assert.deepEqual(pairs(primary('varchar'), ['Abc','abc']), []);
  assert.deepEqual(pairs({ ...primary('uuid'), postgresTypeCategory:'E' }, [uuid,uuid.toUpperCase()]), []);
});

test('numeric keys compare at target scale with no floating point and no exponent expansion', () => {
  assert.deepEqual(pairs(primary('numeric'), ['9007199254740993.00','90071992547409930e-1',
    '9007199254740992','9.007199254740992E+15']), [...two,{ first:3,row:4 }]);
  for (const driver of ['postgres','mysql','mariadb']) {
    assert.deepEqual(pairs(primary('DECIMAL(6,2)'), ['1.005','1.01','1.004','1e0','1.015','1.02'], driver),
      [...two,{ first:3, row:4 },{ first:5, row:6 }]);
  }
  assert.deepEqual(pairs(primary('numeric(5,-1)'), ['-15','-20','-14']),two);
  assert.deepEqual(pairs(primary('numeric(2,1)'), ['10.0','99999','1e999999999','9.95']),[]);
  assert.deepEqual(pairs(primary('text'), ['1.2','1.20']), []);
  assert.deepEqual(pairs(primary('numeric[]'), ['1','1.0']), []);
});

test('integer matches handle whitespace and signs, including long leading zeros', () => {
  const input = ['-0','+000', ' 00043 ',43,'-43','-0043','0'.repeat(100000)+'43'];
  for (const [driver, type] of [['postgres','bigint'],['mysql','INT(11) UNSIGNED'],['mariadb','INTEGER']]) {
    assert.deepEqual(pairs(primary(type), input, driver),
      [...two,{ first:3,row:4 },{ first:5,row:6 },{ first:3,row:7 }]);
  }
});

test('composite keys, omitted keys, exact repeats and other field conflicts keep independent source coordinates', () => {
  const data = { columns:['raw','店铺','金额','编号','未使用','同名','同名'], rows:[
    ['abc','X','8.01','010','N','a','first'],
    ['abc','X','8.01','10','Y','a','first'],
    ['abc','Y','8.01','10','Y','a','first'],
    ['abc','X','8.01','10','N','a','last'],
    ['abc','X','8.01',null,'N','a','first'],
    ['abc','X','8.01',undefined,'N','a','first'],
    ['abc','Y','8.01','10','Y','a','first'],
  ] };
  const fields = [primary('int'),primary('text','shop'),{name:'amount'},{name:'name'}];
  const mapping = ['', 'shop','amount','id','','','name'];
  const found = duplicateKeys(data, fields, mapping, 'postgres');
  assert.deepEqual(found,[...two,{first:1,row:4},{first:3,row:7}]);
  const review = duplicateReview(data, fields, mapping, found);
  assert.equal(review.groups,2);
  assert.deepEqual(review.conflicts,[found[1]]);
  assert.deepEqual(review.compare(found[1]).map(f=>f.column),[1,3,6,2,0,4,5]);
  assert.deepEqual(review.compare(found[0]).filter(f=>f.different).map(f=>f.column),[3,4]);
  assert.deepEqual(duplicateKeys(data, fields, ['','','amount','id','','','name'], 'postgres'),[]);
  assert.equal(data.rows[0][3],'010');
});

test('NULL, omitted, empty strings, storage tags and equal long prefixes compare as distinct local values', () => {
  const a = '茶'.repeat(350);
  const data = { columns:['id','a','b','c','d'], rows:[
    ['1',null,undefined,'1',a+'x'],['1','',null,'1',a+'y'],
  ], sqliteTypes:['inntt','itnit'] };
  const review = duplicateReview(data, [primary('INTEGER')], data.columns, two);
  assert.equal(review.conflicts.length,1);
  assert.deepEqual(review.compare(two[0]).map(f=>f.different),[false,true,true,true,true]);
});

test('long differences show the changed suffix without splitting Unicode or hiding NULL/storage changes', () => {
  const label = (value, storage = 't') => ({ value, storage });
  const prefix = '📦'.repeat(10001);
  const [first, next] = duplicateValueParts(label(prefix+'🍵 / 尾'), label(prefix+'🍇 / 尾'));
  assert.equal(first[1], '🍵');
  assert.equal(next[1], '🍇');
  assert.equal(first[2], ' / 尾"');
  assert.ok(first.join('').length < 90);
  assert.doesNotMatch(first.join(''), /\\u[dD][89a-fA-F]/);
  assert.deepEqual(duplicateValueParts(label('31'),label('0031')).map(parts => parts[1]), ['', '00']);
  assert.deepEqual(duplicateValueParts(label(null,'n'),label('NULL')).map(parts => parts[1]), ['NULL','TEXT · "NULL"']);
  assert.deepEqual(duplicateValueParts(label('1','i'),label('1')).map(parts => parts[1]), ['INTEGER · "1"','TEXT · "1"']);
  assert.equal(duplicateValueParts(label('Z'.repeat(119)+'🎁'), label('🥛'))[0].join(''), 'TEXT · "'+'Z'.repeat(119)+'…"');
});
