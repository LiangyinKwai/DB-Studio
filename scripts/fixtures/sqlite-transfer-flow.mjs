import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { chooseAppSelect } from '../app-select-driver.mjs';
import { setTabReadOnly } from '../playwright-import.mjs';
import { checkEncodedImport } from './import-reader.mjs';
import { readTransferFile } from '../../src/data-transfer.js';

// All writes use the renderer's file chooser, field mapping and Rust mutation
// command. The bridge's direct read is an independent check after each action.
export async function verifySqliteTransfer({ page, query, run, openTable, saved, calls }) {
  const dialog = page.locator('.data-import-dialog');
  const apply = dialog.locator('[data-apply]');
  const field = index => dialog.locator(`[data-source-column="${index}"]`);
  const contents = async () => (await query(`SELECT CAST(id AS TEXT), name,
    CASE WHEN data IS NULL THEN NULL ELSE hex(data) END, upper_name FROM orders ORDER BY id`)).rows;
  const original = ['9007199254740993', 'original', '00FF', 'ORIGINAL'];

  async function choose(format, input) {
    await page.locator('#dataImportButton').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator(`[data-import-format="${format}"]`).click();
    await (await chooser).setFiles({
      name: `orders.${format}`, buffer: Buffer.from(input),
      mimeType: format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/plain',
    });
    await dialog.locator('.data-import-preview tbody tr').first().waitFor();
  }
  async function confirm(count, pending = false) {
    const start = calls.length;
    if (pending) assert.ok(await trial.isDisabled());
    await apply.click();
    await dialog.waitFor({ state: 'detached' });
    const toast = page.locator('#toast').filter({ hasText: `已导入 ${count} 行` });
    await toast.waitFor();
    assert.equal((await toast.innerText()).includes('尚未提交事务'), pending);
    await page.locator('#refreshTableData:enabled').waitFor();
    const writes = calls.slice(start).filter(call => call.command === 'execute_mutation');
    assert.equal(writes.length, 1);
    const request = writes[0].args.request;
    assert.equal(request.sqliteBatch, true);
    assert.equal(request.expectedSqliteChanges, count);
    assert.equal(request.expectedTransaction, pending);
  }

  await run(`CREATE TABLE events(name TEXT);
    CREATE TRIGGER audit_order AFTER INSERT ON orders BEGIN INSERT INTO events VALUES (NEW.name); END;`);
  const events = async () => (await query('SELECT name FROM events ORDER BY rowid')).rows.flat();
  const trial = dialog.locator('[data-trial]');
  const report = dialog.locator('.import-trial');
  await openTable('orders');
  assert.ok(await page.locator('[data-import-format="json"]').isDisabled(), 'read-only grid must block data imports');
  await setTabReadOnly(page, false);

  // Two different field lists force two INSERT statements. A conflict in
  // statement two must leave no trace of statement one, and allow remapping.
  await choose('json', JSON.stringify([
    { id: 7, name: 'first', alternative: 'mapped one', upper_name: 'discarded' },
    { id: 8, name: 'original', alternative: 'mapped two', data: '0x0142' },
  ]));
  assert.equal(await field(3).inputValue(), '', 'skip generated fields');
  assert.equal(await dialog.locator('option[value="upper_name"]').count(), 0);
  assert.equal((await dialog.locator('.data-import-sql pre').textContent()).match(/INSERT OR ABORT/g)?.length, 2);
  await trial.click();
  await report.filter({ hasText: /试导入未通过.*UNIQUE/i }).waitFor();
  assert.deepEqual(await contents(), [original]);
  assert.deepEqual(await events(), []);
  await apply.click();
  await dialog.locator('.data-import-feedback.error').filter({ hasText: /UNIQUE/i }).waitFor();
  assert.deepEqual(await contents(), [original], 'partial import leaked after a constraint failure');
  assert.equal(await field(1).inputValue(), 'name');
  await chooseAppSelect(field(1), '');
  assert.ok(await apply.isDisabled(), 'unmapped NOT NULL field must block import');
  await chooseAppSelect(field(2), 'name');
  assert.ok(await report.isHidden());
  await trial.click();
  await report.filter({ hasText: /试导入通过.*写入 2 行.*额外产生 2 次/ }).waitFor();
  assert.deepEqual(await contents(), [original]);
  assert.deepEqual(await events(), []);
  assert.equal(calls.filter(call => call.command === 'preview_sqlite_import').length, 2);
  await confirm(2);
  assert.deepEqual(await events(), ['mapped one', 'mapped two']);
  const committed = [['7', 'mapped one', null, 'MAPPED ONE'], ['8', 'mapped two', '0142', 'MAPPED TWO'], original];
  assert.deepEqual(await contents(), committed);

  // The first row has NULL in the BLOB position. Selecting the original row
  // catches a mismatch between the projected rows and SQLite storage types.
  const row = page.locator('#resultGrid .db-grid-row').filter({ hasText: '9007199254740993' });
  await row.locator('[data-select-row]').click();
  for (const format of ['sql', 'json', 'csv', 'txt', 'xlsx']) {
    const before = saved.length;
    await page.locator('#resultMore').click();
    await page.locator(`[data-export-format="${format}"]`).click();
    await page.locator('#toast').filter({ hasText: `已导出 1 行 · ${format.toUpperCase()}` }).waitFor();
    assert.equal(saved.length, before + 1);
    const output = saved.at(-1);
    assert.ok(output.fileName.endsWith('.' + format));
    if (format === 'sql') {
      assert.match(output.contents, /INSERT OR ABORT INTO "main"\."orders"/);
      assert.match(output.contents, /\(9007199254740993, 'original', X'00ff'\)/i);
      assert.doesNotMatch(output.contents, /upper_name|mapped one|mapped two/);
    } else {
      const file = await readTransferFile({
        name: output.fileName, size: output.contents.length,
        text: async () => output.contents, arrayBuffer: async () => Buffer.from(output.contents),
      });
      assert.deepEqual(file.columns, ['id', 'name', 'data', 'upper_name']);
      assert.deepEqual(file.rows, [['9007199254740993', 'original', '0x00ff', 'ORIGINAL']]);
      if (format === 'json') assert.deepEqual(file.sqliteTypes, ['itbt']);
    }
  }

  await page.locator('#beginTransaction').click();
  await page.locator('#transactionState[data-active="true"]').waitFor();
  await choose('csv', 'external_id,label,data\r\n9007199254740995,"pending, import",0xff');
  await chooseAppSelect(field(0), 'id');
  await chooseAppSelect(field(1), 'name');
  await confirm(1, true);
  const cell = name => page.locator('#resultGrid').getByRole('gridcell', { name, exact: true });
  await cell('pending, import').waitFor();
  await choose('txt', 'name\tdata\npending text\t\\N\n文本\t0x');
  await confirm(2, true);
  await cell('pending text').waitFor();
  await cell('文本').first().waitFor();
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Data');
  sheet.addRows([['id', 'name', 'data'], ['9007199254740999', 'pending sheet', '0xf012']]);
  await choose('xlsx', await book.xlsx.writeBuffer());
  await confirm(1, true);
  await cell('pending sheet').waitFor();
  await cell('9007199254740999').waitFor();
  assert.ok(await page.locator('#commitTransaction').isVisible());
  await page.locator('#rollbackTransaction').click();
  await page.locator('#transactionState[data-active="false"]').waitFor();
  assert.deepEqual(await contents(), committed, 'manual rollback must discard a successful import');

  // A rollback invalidates the displayed result. Reload before importing.
  await page.locator('#refreshTableData:enabled').click();
  await cell('mapped one').waitFor();

  // Correct an exported storage-tagged BLOB and preserve the incoming i64.
  const source = JSON.stringify({
    columns: ['id','name','data'], rows: [['9007199254740997','草稿值',null]], sqliteTypes: ['itn'],
  });
  await choose('json', source);
  const edit = page.locator('.kb-edit-value');
  const blob = dialog.locator('.data-import-preview tbody td').last();
  await blob.dblclick();
  await edit.locator('[name=mode][value=value]').check();
  await chooseAppSelect(edit.locator('select'), 'b');
  await edit.locator('[data-value]').fill('0x0');
  await edit.locator('[data-save]').click();
  await edit.locator('[data-error][data-tone=error]').waitFor();
  await edit.locator('[data-value]').fill('0x0000ff');
  await edit.locator('[data-save]').click();
  await edit.waitFor({ state:'detached' });
  assert.ok(await apply.isDisabled());
  assert.equal(await blob.innerText(), '0x0000ff');
  await trial.click();
  await report.filter({ hasText: '试导入通过' }).waitFor();
  assert.ok(await apply.isEnabled());
  await dialog.locator('[data-undo-cell]').click();
  assert.ok(await apply.isDisabled());
  assert.equal(await blob.innerText(), 'NULL');
  await dialog.locator('[data-redo-cell]').click();
  await dialog.locator('.data-import-preview tbody td').nth(2).dblclick();
  await edit.locator('[data-value]').fill("保留引号'🌱");
  await edit.locator('[data-save]').click();
  await edit.waitFor({ state:'detached' });
  assert.ok(await apply.isDisabled());
  await trial.click();
  await report.filter({ hasText: '试导入通过' }).waitFor();
  assert.deepEqual(await contents(), committed);
  await confirm(1);
  assert.deepEqual((await query("SELECT CAST(id AS TEXT),name,typeof(data),hex(data) FROM orders WHERE id=9007199254740997")).rows,
    [['9007199254740997',"保留引号'🌱",'blob','0000FF']]);
  await checkEncodedImport({ page, query });
}
