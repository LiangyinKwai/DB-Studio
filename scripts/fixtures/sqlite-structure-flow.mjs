import assert from 'node:assert/strict';
import { chooseAppSelect } from '../app-select-driver.mjs';

export async function verifySqliteStructure({ page, query, run, openTable }) {
  const dialog = page.locator('.sqlite-structure-editor');
  const field = (index, name) => dialog.locator(`[data-field-row="${index}"][data-field="${name}"]`);
  const button = name => dialog.getByRole('button', { name, exact: true });
  const tab = name => dialog.getByRole('tab', { name, exact: true }).click();
  const preview = () => dialog.locator('.structure-sql-preview pre').innerText();
  const addField = async (index, name) => {
    await button('＋ 添加字段').click();
    await field(index, 'name').fill(name);
  };
  const addIndex = async (name, column) => {
    await tab('索引');
    await button('＋ 添加索引').click();
    const card = dialog.locator('.structure-key-card[open]').last();
    await card.getByLabel('索引名称').fill(name);
    await chooseAppSelect(card.locator('select[aria-label="添加索引或约束字段"]'), column);
    return card;
  };
  const invoices = () => query('SELECT * FROM invoices ORDER BY id');
  const indexes = () => query("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='invoices' ORDER BY name");
  const confirm = page.locator('#confirmActionAccept');
  const cancel = page.locator('#confirmActionCancel');

  await page.locator('.tree-database[data-database="main"] > summary').click({ button: 'right' });
  await page.locator('#objectContextMenu [data-context-action="create-table"]').click();
  await dialog.getByLabel('表名', { exact: true }).fill('invoices');
  assert.equal(await field(0, 'dataType').inputValue(), 'INTEGER');
  assert.ok(await field(0, 'identity').isChecked());
  await addField(1, 'label');
  await addField(2, 'obsolete');
  await addIndex('invoice_label', '1');
  await dialog.locator('.structure-sql-preview summary').click();
  const createSql = await preview();
  assert.match(createSql, /CREATE TABLE "main"\."invoices" \([\s\S]*"id" INTEGER PRIMARY KEY AUTOINCREMENT/);
  assert.match(createSql, /CREATE INDEX "main"\."invoice_label" ON "invoices" \("label"\);/);
  await button('创建表').click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual((await indexes()).rows, [['invoice_label']]);
  await run("INSERT INTO invoices(label, obsolete) VALUES ('first', 'old'), ('second', 'old')");
  const original = await invoices();
  assert.deepEqual(original.columns, ['id', 'label', 'obsolete']);

  const edit = page.locator('[data-edit-structure]');
  await edit.click();
  await page.locator('#confirmActionTitle').filter({ hasText: 'SQLite' }).waitFor();
  await cancel.click();
  assert.ok(await dialog.isHidden());
  await edit.click();
  await confirm.click();
  assert.ok(await field(1, 'dataType').isDisabled());
  assert.ok(await field(1, 'nullable').isDisabled());
  assert.ok(await field(0, 'name').locator('xpath=ancestor::tr').getByRole('button', { name: '删除' }).isDisabled());
  await field(1, 'name').fill('title');
  await field(2, 'name').locator('xpath=ancestor::tr').getByRole('button', { name: '删除' }).click();
  await addField(3, 'status');
  await field(3, 'nullable').uncheck();
  assert.ok(await button('保存').isDisabled());
  await field(3, 'defaultValue').fill("'pending'");
  const added = await addIndex('invoice_status', '3');
  const kind = added.locator('.structure-key-form select').first();
  await chooseAppSelect(kind, 'unique');
  const editSql = await preview();
  assert.match(editSql, /RENAME COLUMN "label" TO "title"/);
  assert.match(editSql, /DROP COLUMN "obsolete"/);
  assert.match(editSql, /ADD COLUMN "status" TEXT NOT NULL DEFAULT 'pending'/);
  assert.match(editSql, /CREATE UNIQUE INDEX "main"\."invoice_status"/);
  assert.doesNotMatch(editSql, /(?:DROP|CREATE) TABLE/);

  await button('保存').click();
  await page.locator('#confirmActionMessage').filter({ hasText: '删除 1 列' }).waitFor();
  await cancel.click();
  assert.equal(await preview(), editSql);
  assert.deepEqual((await invoices()).rows, original.rows);

  // Both records receive the same default. The final UNIQUE index must fail,
  // rolling back all preceding ALTERs and preserving the draft for correction.
  await button('保存').click();
  await confirm.click();
  await dialog.locator('.dialog-feedback.error').filter({ hasText: /UNIQUE/i }).waitFor();
  assert.equal(await preview(), editSql);
  const restored = await invoices();
  assert.deepEqual(restored.columns, original.columns);
  assert.deepEqual(restored.rows, original.rows);
  assert.deepEqual((await indexes()).rows, [['invoice_label']]);
  await chooseAppSelect(kind, 'ordinary');
  await button('保存').click();
  await confirm.click();
  await dialog.waitFor({ state: 'detached' });
  const updated = await invoices();
  assert.deepEqual(updated.columns, ['id', 'title', 'status']);
  assert.deepEqual(updated.rows, [['1', 'first', 'pending'], ['2', 'second', 'pending']]);
  assert.deepEqual((await indexes()).rows, [['invoice_label'], ['invoice_status']]);
  await openTable('invoices');
  await page.locator('#resultGrid [data-position="1"][data-column-index="2"]').filter({ hasText: 'pending' }).waitFor();
}
