import assert from 'node:assert/strict';
import { decimalChange, decimalRule } from '../../src/ai/import-decimal.js';
import { correctActive } from './import-corrections.mjs';

// Only fixed synthetic literals enter this query. Check the same boundary
// from both directions, including exact halves and carries through nines.
async function checkServerConversions(query, postgres) {
  const cases = [];
  for (const scale of [0, 2, 6]) {
    for (const whole of ['0', '9', '9007199254740993']) {
      for (const sign of ['', '-']) {
        for (const tail of ['49999', '50000', '50001', '99999']) {
          cases.push([`DECIMAL(28,${scale})`, `${sign}${whole}.${'9'.repeat(scale)}${tail}`]);
        }
      }
    }
  }
  if (postgres && Number(process.env.KEYBAY_PG_MAJOR) >= 15) {
    for (const value of ['-12500','-12550','-49.5','4900.1','49.99','50','149.99','150','9949']) cases.push(['NUMERIC(3,-2)', value]);
    for (const value of ['.000015','-.000015','0.00000001','9.994e-3']) cases.push(['NUMERIC(3,5)', value]);
  }
  for (let offset = 0; offset < cases.length; offset += 24) {
    const chunk = cases.slice(offset, offset + 24);
    const columns = chunk.map(([type, input], index) => {
      const converted = `CAST('${input}' AS ${type})`;
      return `${postgres ? converted + '::text' : 'CAST(' + converted + ' AS CHAR)'} AS value_${index}`;
    });
    const actual = (await query('SELECT ' + columns.join(', '))).rows[0];
    assert.equal(actual.length, chunk.length);
    chunk.forEach(([dataType, input], index) => {
      const rule = decimalRule(postgres ? 'postgres' : 'mysql', { dataType });
      // A multiple of 100 already fits NUMERIC(3,-2); a null forecast
      // deliberately means no value change, not a NULL database value.
      assert.equal(decimalChange(input, rule) ?? input, actual[index], `${input} as ${dataType}`);
    });
  }
  console.log(`PASS checked ${cases.length} decimal estimates against server conversions`);
}

// Compare the local estimate to a read-only conversion by the real server,
// then verify the confirmation applies only to the user's final draft.
export async function checkDecimalImport({ page, dialog, load, launch, scope, layout, query, postgres }) {
  await checkServerConversions(query, postgres);
  const trial = dialog.locator('[data-trial]'), apply = dialog.locator('[data-apply]');
  const risk = dialog.locator('[data-risk]'), ack = risk.locator('[data-ack]');
  const details = risk.getByRole('button', { name:'核对 amount 的数值精度' });
  const review = page.locator('.kb-corrections[open]');
  const open = values => load('json', JSON.stringify(values.map(amount => ({ amount }))));
  const count = async () => (await query('SELECT COUNT(*) FROM price_quotes')).rows[0][0];
  const cast = literal => {
    const exact = `CAST('${literal}' AS DECIMAL(24,2))`;
    return postgres ? `${exact}::text` : `CAST(${exact} AS CHAR)`;
  };
  await open([...Array(30).fill('1.235'), '9007199254740993.025', '-9.995', '10000000000000000000000', '3.300']);
  await dialog.locator('[data-jump-risk]').click();
  await dialog.locator('[data-ack]:focus').waitFor();
  assert.ok(await apply.isDisabled());
  assert.match(await risk.innerText(), /32 条可能舍入，1 条可能超出范围/);
  await layout(dialog, 'decimal-risk');
  await details.click();
  await review.locator('[data-next]').click();
  assert.equal(await review.locator('[data-pages] span').innerText(), '31–33 / 33');
  const prices = await review.locator('tbody td:last-child').allTextContents();
  assert.deepEqual(prices, ['9007199254740993.03','-10.00','超出字段范围']);
  const real = await query(`SELECT ${cast('9007199254740993.025')} AS big_price, ${cast('-9.995')} AS small_price`);
  assert.deepEqual(real.rows[0], prices.slice(0, 2));
  assert.deepEqual(await review.locator('tbody tr').first().locator('mark').allTextContents(), ['25','3']);
  await layout(review, 'decimal-comparison');
  const overflow = review.getByRole('checkbox', { name:'只看超出范围' });
  await overflow.check();
  assert.equal(await review.locator('tbody tr').count(), 1);
  assert.match(await review.locator('tbody td').first().textContent(), /33/);
  assert.equal(await review.locator('tbody td').last().textContent(), '超出字段范围');
  await overflow.uncheck();
  await review.locator('[data-next]').click();
  await review.locator('tbody button').first().press('Enter');
  await review.waitFor({ state:'detached' });
  assert.equal(await dialog.locator('.kb-current-cell:focus').textContent(), '9007199254740993.025');
  await correctActive(page, dialog, '9007199254740993.02');
  assert.match(await risk.innerText(), /31 条可能舍入/);
  await dialog.locator('[data-undo-cell]').click();
  assert.match(await risk.innerText(), /32 条可能舍入/);
  await dialog.locator('[data-close]').last().click();
  await dialog.waitFor({state:'detached'});
  assert.equal(await count(), '1');

  await open(['-0.005', '9.9900']);
  assert.match(await risk.innerText(), /1 条可能舍入/);
  if (postgres) {
    await scope(trial, 'price_quotes');
    const rounded = await launch('import');
    assert.deepEqual(rounded.insertSample.rows, [['2','-0.01'],['3','9.99']]);
    await dialog.locator('.import-trial[data-tone=success]').waitFor();
    assert.ok(await apply.isDisabled(), 'database acceptance does not clear precision warnings');
    assert.equal(await count(), '1');
  }
  await ack.check();
  assert.ok(await apply.isEnabled());
  await details.click();
  await review.locator('tbody button').first().click();
  await correctActive(page, dialog, '-0.02');
  assert.ok(await risk.isHidden());
  assert.ok(!await ack.isChecked());
  assert.ok(await dialog.locator('.kb-insert-sample').isHidden());
  assert.ok(await apply.isDisabled(), 'changing precision must revoke the old confirmation');
  await scope(trial, 'price_quotes');
  const fixed = await launch('import');
  assert.equal(fixed.direct, 2);
  assert.equal(await count(), '1');
  await apply.click();
  await dialog.waitFor({ state:'detached' });
  const column = postgres ? 'amount::text' : 'CAST(amount AS CHAR)';
  const written = await query(`SELECT ${column} FROM price_quotes ORDER BY id`);
  assert.deepEqual(written.rows, [['12.00'],['-0.02'],['9.99']]);
  console.log('PASS exact decimal forecasts, overflow, pagination, correction and fresh confirmation');
}
