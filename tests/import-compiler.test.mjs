import assert from 'node:assert/strict';
import test from 'node:test';
import { buildImportSql, createImportCompiler } from '../src/data-transfer.js';
import { createImportDraft } from '../src/import-draft.js';
import { importBudget, reuseTextLiterals } from '../src/import-sql.js';

for (const driver of ['postgres', 'mysql']) {
  test(driver + ' repeated imports remain identical to fresh SQL after editing, remapping, excluding and undoing', () => {
    const fields = [
      { name:'one', dataType:'text', nullable:true },
      { name:'two', dataType:driver === 'postgres' ? 'text[]' : 'varbinary(200)', nullable:true },
    ];
    const target = { schema:'sales', name:'events', kind:'table', columns:fields };
    const value = driver === 'postgres' ? '["A",null,"NULL","O\'Reilly","🌏"]' : '0x00fe12';
    const corrected = driver === 'postgres' ? '["B","🌇"]' : '0x00ff';
    const draft = createImportDraft({ columns:['a','b'], rows:Array.from({length:540}, () => [value, value]) });
    const mapping = ['one', 'two'];
    const build = createImportCompiler(target, driver);
    const check = (map = mapping) => {
      const sql = build(draft.data, map);
      assert.equal(sql, buildImportSql(draft.data, map, target, driver));
      return sql;
    };
    const before = check();
    check(['two', 'one']);
    check(['', 'one']);
    assert.throws(() => build(draft.data, ['two','two']), /同一个目标/);
    const cell = { row:540, column:1 };
    draft.edit(cell, corrected);
    const after = check();
    assert.notEqual(before, after);
    draft.undo();
    assert.equal(check(), before);
    draft.redo();
    assert.equal(check(), after);
    draft.separate([{ row:1 }, { row:18 }]);
    check();
    draft.restoreAll();
    assert.equal(check(), after);
    draft.edit(cell, driver === 'postgres' ? '[invalid]' : '0xf');
    assert.throws(() => check(), error => error.row === 540 && error.column === 1);
    fields[1].dataType = 'text';
    check();
    fields[1].nullable = false;
    for (const missing of [null, undefined]) {
      draft.edit(cell, missing);
      assert.throws(() => check(), /第 540 行/);
    }
    fields[1].nullable = true;
    check();
    fields[1].generated = true;
    assert.throws(() => check(), /生成列/);
  });
}

test('repeated text never bypasses the UTF-8 SQL size limit', () => {
  const target = { schema:'public', name:'events', kind:'table', columns:[{ name:'v', dataType:'text' }] };
  const build = createImportCompiler(target, 'postgres');
  const text = '数'.repeat(5462);
  const data = { columns:['v'], rows:Array.from({ length:512 }, () => [text]) };
  assert.throws(() => build(data, ['v']), /8 MiB/);
  data.rows[0][0] = '';
  assert.equal(build(data, ['v']), buildImportSql(data, ['v'], target));
});

test('only successful conversions of identical strings for the same type can be reused', () => {
  const budget = importBudget();
  const field = { dataType: 'text' };
  let calls = 0;
  const convert = reuseTextLiterals(input => {
    calls++;
    if (input === 'bad') throw Error('bad input');
    return String(input);
  });
  const use = input => convert(input, field, budget);
  use(''); use(''); use('A'); use('A');
  assert.equal(calls, 2);
  field.dataType = 'bytea';
  use('A'); use('A');
  for (const input of [null, undefined, false, { mutable: 1 }]) { use(input); use(input); }
  assert.throws(() => use('bad'));
  assert.throws(() => use('bad'));
  assert.equal(calls, 13);
});
