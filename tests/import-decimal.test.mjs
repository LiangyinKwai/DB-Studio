import assert from 'node:assert/strict';
import test from 'node:test';
import { decimalChange, decimalRule } from '../src/ai/import-decimal.js';
import { mappingInput, mappingIssue, profileColumn, profileColumns, reviewMappings } from '../src/ai/import.js';
import { numericKey } from '../src/decimal.js';

const postgres = type => decimalRule('postgres', { dataType:type, postgresTypeCategory:'N' });

test('fixed decimal review is limited to known scalar types with a declared precision', () => {
  for (const dataType of ['numeric', 'money', 'float8', 'numeric(10,2)[]', '"numeric(4,2)"', 'numeric(0,0)', 'decimal(20,9999)']) {
    assert.equal(postgres(dataType), null);
  }
  for (const driver of ['sqlite', 'redis', undefined]) {
    assert.equal(decimalRule(driver, { dataType:'decimal(18,2)' }), null);
  }
  assert.equal(decimalRule('postgres', { dataType:'numeric(5,3)', postgresTypeCategory:'E' }), null);
  assert.deepEqual(postgres('pg_catalog.numeric(10)'), { precision:10, scale:0, unsigned:false });
  assert.deepEqual(postgres('DECIMAL( 2 , -3 )'), { precision:2, scale:-3, unsigned:false });
  for (const driver of ['mysql','mariadb']) {
    const rule = decimalRule(driver, {dataType:'decimal(25,2) unsigned zerofill'});
    assert.deepEqual(rule, { precision:25, scale:2, unsigned:true });
    assert.equal(decimalChange('-1.23', rule), '超出字段范围');
    assert.equal(decimalRule(driver, {dataType:'numeric(3,-1)'}), null);
  }
});

test('decimal estimates handle sign, scientific notation, ties, carry and mantissas beyond JS precision', () => {
  const rule = postgres('numeric(24,2)');
  for (const value of ['10', '0.00', 123, -0, '1.23000', '1.2e+00', '0000.000', '.10', '+001E-2', 'NaN',
    null, undefined, '', ' ', '0x21', '1,234.45', false, { raw:12 }]) assert.equal(decimalChange(value, rule), null, String(value));
  for (const [value, expected] of [
    ['9007199254740993.025','9007199254740993.03'], ['-0.0000000000001','0.00'], ['  -.005 ','-0.01'],
    ['0.005','0.01'], ['-9.995','-10.00'], ['-9.9949','-9.99'], ['1.23001','1.23'],
    ['1234567e-6','1.23'], ['00012.34e-1','1.23'], ['+12.345e+0','12.35'], ['.09995e+1','1.00'],
    ['1.2250000000000000000001','1.23'], ['1.2249999999999999999999','1.22'],
  ]) assert.equal(decimalChange(value, rule), expected, value);
  assert.equal(decimalChange('999.994', postgres('numeric(5,2)')), '999.99');
  assert.equal(decimalChange('999.995', postgres('numeric(5,2)')), '超出字段范围');
  assert.equal(decimalChange('1000', postgres('numeric(5,2)')), '超出字段范围');
});

test('negative scales, fractional precision beyond significant digits and huge exponents remain bounded', () => {
  const thousands = postgres('numeric(2,-3)');
  assert.equal(decimalChange('49000', thousands), null);
  assert.equal(decimalChange('-500', thousands), '-1000');
  assert.equal(decimalChange('99499', thousands), '99000');
  assert.equal(decimalChange('99500', thousands), '超出字段范围');
  assert.equal(decimalChange('2e-9999999999999', thousands), '0');
  assert.equal(decimalChange('2e9999999999999', thousands), '超出字段范围');
  assert.equal(decimalChange('0.001235', postgres('numeric(3,5)')), '0.00124');
  assert.equal(decimalChange('0.009995', postgres('numeric(3,5)')), '超出字段范围');
  assert.equal(decimalChange('1.49', postgres('numeric(3)')), '1');
  assert.equal(numericKey('1e' + '8'.repeat(100000)), null);
  assert.deepEqual(numericKey('3.' + '0'.repeat(100000) + 'e-0000'), numericKey(3));
});

test('late-row decimal changes block bulk adoption locally without leaking file values into a mapping request', () => {
  const data = { columns:['收入'], rows:Array.from({length:10000}, () => ['8.30']) };
  data.rows[1299] = ['-145.399982'];
  data.rows[9999] = ['99999.99'];
  const field = { name:'amount', dataType:'decimal(6,2)' };
  const profiles = profileColumns(data, 'postgres');
  const input = mappingInput(profiles, [field], ['']);
  assert.doesNotMatch(JSON.stringify(input), /145|399982|99999|checkDecimal|sample|positions|8\.30/);
  const [offer] = reviewMappings(input, [{ source:0, target:0, reason:'金额' }], profiles, [field], ['']);
  assert.match(offer.risk, /1 条可能舍入.*1 条可能超出范围/);
  const risk = mappingIssue(profiles[0], field);
  assert.equal(risk.requiresAcknowledgement, true);
  assert.deepEqual(risk.decimal.positions, [1300,10000]);
  assert.deepEqual(risk.decimal.overflows, [10000]);
  assert.equal(risk.decimal.predict(1300), '-145.40');
  assert.equal(risk.decimal.predict(10000), '超出字段范围');
  assert.equal(mappingIssue(profiles[0], { ...field, dataType:'numeric(12,6)' }), null);
  data.rows[1299] = ['-145.40'];
  data.rows[9999] = ['100.00'];
  assert.equal(mappingIssue(profileColumn(data, 0, 'postgres'), field), null);
  assert.equal(mappingIssue(profileColumn({columns:['收入'], rows:[['1.255']]}, 0, 'sqlite'), field), null);
});

test('exact long integers are not flagged for fitting fixed precision columns', () => {
  const data = { columns:['amount'], rows:[['9007199254740993']] };
  const profile = profileColumn(data, 0, 'postgres');
  assert.equal(mappingIssue(profile, {name:'amount',dataType:'numeric(20,2)'}), null);
  assert.match(mappingIssue(profile, {name:'amount',dataType:'numeric(12,2)'}).message, /超出范围/);
  assert.match(mappingIssue(profile, {name:'amount',dataType:'real'}).message, /丢失精度/);
});
