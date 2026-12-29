import assert from 'node:assert/strict';

export async function selectRepairFields({ page, consent, layout, full }) {
  const metadata = async () => JSON.parse(await consent.locator('.kb-payload pre').textContent());
  const original = await metadata();
  assert.deepEqual(original.tables.map(table => table.name), ['products']);
  assert.deepEqual(original.tables[0].columns.map(field => field.name), ['id','name','upper_name']);
  const adjust = consent.getByRole('button', { name:'选择 products 附带的列' });
  const sheet = page.locator('.kb-schema-columns[open]');
  const use = sheet.locator('[data-use]');
  if (full) {
    await adjust.press('Enter');
    await sheet.locator('[data-clear]').click();
    assert.ok(await use.isDisabled());
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state:'detached' });
    assert.deepEqual(await metadata(), original);
    await adjust.click();
    const filter = sheet.locator('input[type=search]');
    await filter.fill('name');
    assert.equal(await sheet.getByRole('checkbox').count(), 2);
    await sheet.locator('[data-clear]').click();
    await use.click();
    assert.deepEqual((await metadata()).tables[0].columns.map(field => field.name), ['id']);
    assert.equal((await metadata()).spelling, undefined);
    await adjust.click();
    assert.equal(await sheet.locator('input:checked').count(), 1);
  } else {
    await adjust.click();
  }
  await sheet.locator('[data-related]').click();
  assert.equal(await sheet.locator('input:checked').count(), 2);
  assert.ok(!await sheet.getByRole('checkbox', {name:'附带列 upper_name'}).isChecked());
  await layout(sheet, 'repair-columns');
  await use.click();
  await sheet.waitFor({ state:'detached' });
  assert.equal(await adjust.textContent(), '2 / 3 列');
  if (full) {
    const products = consent.getByRole('checkbox', { name:'products', exact:true });
    await products.uncheck();
    assert.deepEqual((await metadata()).tables, []);
    await products.check();
  }
  const reviewed = await metadata();
  assert.deepEqual(reviewed.tables[0].columns.map(field => field.name), ['id','name']);
  assert.deepEqual(reviewed.spelling, {before:'naem',after:'name'});
  return reviewed;
}

// Populate a real catalog that exceeds the old 100-match display ceiling.
// Browsing, filtering and removing a table must not mutate the other
// reviewed tables or leak any of the transient metadata into the request.
export async function checkTableReview({ consent, inspectLayout }) {
  const picker = consent.locator('.kb-schema-picker');
  const read = async () => JSON.parse(await consent.locator('.kb-payload pre').textContent());
  const baseline = await read();
  const disclosure = consent.locator('.kb-payload summary');
  const send = consent.locator('[data-send]');
  const visible = node => {
    const rect = node.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && document.elementFromPoint(rect.left + 6, rect.top + 6)?.closest('button,summary') === node;
  };
  assert.ok(await disclosure.evaluate(visible));
  await disclosure.press('Enter');
  assert.ok(await send.evaluate(visible));
  assert.ok(await consent.locator('.kb-payload pre').isVisible());
  await inspectLayout('.ai-consent', 'repair-request');
  await disclosure.press('Enter');
  const cancel = consent.locator('.kb-footer [data-close]');
  const focused = node => node === document.activeElement && node.matches(':focus-visible');
  await disclosure.press('Tab');
  assert.ok(await cancel.evaluate(focused), 'Tab should reach Cancel after disclosure');
  await cancel.press('Tab');
  assert.ok(await send.evaluate(focused), 'Tab should reach Send without triggering it');
  await send.press('Shift+Tab');
  assert.ok(await cancel.evaluate(focused), 'Shift+Tab should return to Cancel');
  const filter = picker.getByRole('searchbox');
  await filter.fill('review_table_');
  assert.match(await picker.innerText(), /匹配 120 项.*还有 1 项已选/);
  assert.equal(await picker.getByRole('checkbox').count(), 24);
  await filter.press('Tab');
  assert.ok(await picker.getByRole('checkbox').first().evaluate(focused), 'Tab should reach the first filtered table');
  const pageNumber = picker.getByRole('spinbutton', {name:'跳至表结构页'});
  await pageNumber.fill('5');
  await pageNumber.press('Enter');
  assert.deepEqual(await read(), baseline);
  const last = picker.getByRole('checkbox', {name:'review_table_119', exact:true});
  await last.check();
  const selected = await read();
  assert.deepEqual(selected.tables.map(t => t.name), ['orders','review_table_119']);
  await picker.getByRole('button', { name:'仅看已选' }).click();
  assert.equal(await picker.getByRole('checkbox').count(), 2);
  await inspectLayout('.ai-consent', 'repair-review');
  await picker.getByRole('button', { name:'返回列表' }).click();
  assert.equal(await pageNumber.inputValue(), '5');
  assert.equal(await filter.inputValue(), 'review_table_');
  assert.ok(await last.isChecked());
  await filter.fill('未匹配的表名');
  assert.deepEqual(await read(), selected);
  await picker.getByRole('button', { name:'仅看已选' }).click();
  await last.press('Space');
  assert.ok(await picker.getByRole('checkbox',{name:'orders',exact:true}).evaluate(n => n === document.activeElement));
  assert.deepEqual(await read(), baseline);
  await picker.getByRole('button', { name:'返回列表' }).click();
  await filter.fill('');
  const available = picker.getByRole('checkbox');
  for (let i = 1; i < 12; i++) await available.nth(i).check();
  assert.ok(await available.nth(12).isDisabled());
  await picker.getByRole('button', {name:'下一页表结构'}).click();
  assert.ok(await available.first().isDisabled());
  assert.equal((await read()).tables.length, 12);
  await picker.getByRole('button', {name:'全部移除'}).click();
  assert.deepEqual((await read()).tables, []);
  await picker.getByRole('button', {name:'上一页表结构'}).click();
  await picker.getByRole('checkbox',{name:'orders',exact:true}).check();
  assert.deepEqual(await read(), baseline);
  console.log('PASS repair consent across 120 tables, page jump, selected review, column retention and 12-table cap');
}
