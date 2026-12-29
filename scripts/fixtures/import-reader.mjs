import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { chooseAppSelect } from '../app-select-driver.mjs';

export async function checkImportReader({ page, choose, screenshot }) {
  const dialog = page.locator('.data-import-dialog');
  const apply = dialog.locator('[data-apply]');
  const alert = dialog.locator('[data-file-status]');
  const cancel = async () => {
    await dialog.locator('[data-close]').last().click();
    await dialog.waitFor({ state: 'detached' });
  };
  const preview = dialog.locator('.data-import-preview');
  const encoding = dialog.locator('[data-encoding]');
  const delimiter = dialog.locator('[data-delimiter]');
  for (const [codec, hex] of [['GB18030','d6d0cec4'], ['Big5','a4a4a4e5']]) {
    await choose('csv', codec + '.csv', Buffer.concat([Buffer.from('id|description\n7|'), Buffer.from(hex, 'hex')]));
    await dialog.locator('[data-file-status][data-tone="error"]').waitFor();
    assert.ok(await apply.isDisabled());
    assert.match(await alert.innerText(), /UTF-8/);
    await chooseAppSelect(encoding, codec);
    await preview.getByText('中文', { exact:true }).waitFor();
    assert.equal(await delimiter.inputValue(), '|');
    assert.match(await alert.innerText(), /竖线/);
    const mapping = dialog.locator('[data-source-column="1"]');
    await chooseAppSelect(mapping, 'note');
    assert.ok(await apply.isEnabled());
    assert.match(await dialog.locator('.data-import-sql pre').textContent(), /中文/);
    await screenshot('encoding-' + codec);
    await chooseAppSelect(encoding, 'auto');
    const confirm = page.locator('.kb-reload-file');
    await confirm.locator('.kb-footer [data-close]').click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal(await encoding.inputValue(), codec);
    assert.equal(await mapping.inputValue(), 'note');
    await cancel();
  }
  await choose('csv', 'excel.csv', Buffer.from('\ufeffid\tnote\r\n7\t"中文,🌏"\r\n', 'utf16le'));
  await preview.getByText('中文,🌏', { exact:true }).waitFor();
  assert.equal(await delimiter.inputValue(), '\t');
  assert.match(await encoding.locator('option:checked').textContent(), /UTF-16LE/);
  assert.ok(await apply.isEnabled());
  await screenshot('utf16-bom');
  await cancel();
  console.log('PASS GB18030, Big5, UTF-16LE, separator detection and keeping manual mapping');

  // Observe real module loading and termination without accessing the
  // document contents. Only the explicit cancellation test holds dispatch.
  await page.evaluate(() => {
    const stats = window.importReaderChecks = { mode: 'normal', opened: 0, ready: 0, finished: 0, closed: 0 };
    window.Worker = class extends window.Worker {
      constructor(url, options) {
        if (stats.mode === 'unsupported') throw new DOMException('Local workers disabled', 'SecurityError');
        super(url, options);
        stats.opened++;
        this.addEventListener('message', ({ data }) => { if (data.ready) stats.ready++; else stats.finished++; });
      }
      postMessage(...args) {
        if (stats.mode !== 'hold') super.postMessage(...args);
      }
      terminate() { stats.closed++; super.terminate(); }
    };
  });
  const largeJson = '[{"id":9007199254740997,"note":"长整数 🌏","payload":{"n":9007199254740999}}]' + ' '.repeat(256 * 1024);
  await page.evaluate(() => { window.importReaderChecks.mode = 'hold'; });
  await choose('json', 'cancel.json', largeJson);
  await page.waitForFunction(() => window.importReaderChecks.ready === 1);
  assert.match(await alert.innerText(), /本机读取/);
  assert.ok(await apply.isDisabled());
  await screenshot('local-read');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.importReaderChecks.closed === 1);

  for (const mode of ['normal', 'unsupported']) {
    await page.evaluate(mode => { window.importReaderChecks.mode = mode; }, mode);
    await choose('json', mode + '.json', largeJson);
    await dialog.locator('.data-import-preview tbody td').first().waitFor();
    assert.ok(await apply.isEnabled());
    const sql = await dialog.locator('.data-import-sql pre').textContent();
    assert.match(sql, /9007199254740997/);
    assert.match(sql, /"n":9007199254740999/);
    await cancel();
  }

  const book = new ExcelJS.Workbook();
  const first = book.addWorksheet('需重算');
  first.addRow(['id', 'note']);
  first.addRow([1, { formula: '1+2' }]);
  const second = book.addWorksheet('可读取');
  second.addRow(['id', 'note']);
  for (let row = 1; row <= 10000; row++) second.addRow([row, '测试-' + row]);
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  assert.ok(bytes.length > 64 * 1024);
  await page.evaluate(() => { window.importReaderChecks.mode = 'normal'; });
  await choose('xlsx', 'workbook.xlsx', bytes);
  await dialog.locator('[data-file-status][data-tone="error"]').waitFor();
  assert.match(await alert.innerText(), /B2.*缓存结果/);
  assert.ok(await apply.isDisabled());
  assert.match(await dialog.locator('.data-import-feedback').innerText(), /切换到其他工作表/);
  await screenshot('invalid-sheet');
  await chooseAppSelect(dialog.locator('[data-sheet]'), '1');
  await dialog.locator('.data-import-preview tbody td').first().waitFor();
  assert.ok(await alert.isHidden());
  assert.match(await dialog.locator('[data-format]').textContent(), /10,?000 行/);
  assert.ok(await apply.isEnabled());
  await cancel();
  const { opened, ready, finished, closed } = await page.evaluate(() => window.importReaderChecks);
  assert.deepEqual([opened, ready, finished, closed], [4, 4, 3, 4]);
  console.log('PASS local parsing, cancellation, worker fallback, exact JSON, recovery from invalid XLSX sheet to 10k rows');
}

export async function checkEncodedImport({ page, query, scope, launch, layout }) {
  const dialog = page.locator('.data-import-dialog');
  const apply = dialog.locator('[data-apply]');
  const encoding = dialog.locator('[data-encoding]');
  const table = scope ? 'products' : 'orders';
  const actual = async () => (await query(`SELECT name FROM ${table} WHERE id=20`)).rows;
  assert.deepEqual(await actual(), []);
  await page.locator('#dataImportButton').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-import-format="csv"]').click();
  await (await chooser).setFiles({ name: 'legacy.csv', mimeType: 'text/csv',
    buffer: Buffer.concat([Buffer.from('id;name\r\n20;'), Buffer.from('d6d0cec4', 'hex')]) });
  await dialog.locator('[data-file-status][data-tone="error"]').waitFor();
  assert.ok(await apply.isDisabled());
  await chooseAppSelect(encoding, 'GB18030');
  await dialog.locator('.data-import-preview').getByText('中文', { exact:true }).waitFor();
  assert.equal(await dialog.locator('[data-delimiter]').inputValue(), ';');
  const trial = dialog.locator('[data-trial]');
  if (scope) {
    await scope(trial);
    assert.equal((await launch('import')).direct, 1);
  } else await trial.click();
  await dialog.locator('.import-trial').filter({ hasText: '试导入通过' }).waitFor();
  const scrolled = await dialog.locator('.kb-body').evaluate(body => {
    body.scrollTop = body.scrollHeight;
    return body.scrollTop > 24;
  });
  if (scrolled) {
    const jump = dialog.locator('.kb-header .kb-source-jump');
    await jump.waitFor();
    assert.match(await jump.innerText(), /legacy\.csv/);
    assert.equal(await jump.locator('bdi').last().textContent(), table);
    await layout?.(dialog, 'encoding');
    await jump.click();
    await dialog.locator('.kb-source-panel:focus').waitFor();
    await jump.waitFor({ state:'hidden' });
  }
  if (scope) assert.ok(await dialog.locator('.kb-header time').isVisible());
  assert.deepEqual(await actual(), []);
  await chooseAppSelect(encoding, 'UTF-8');
  const guard = page.locator('.kb-reload-file');
  await guard.locator('.kb-footer [data-close]').click();
  await guard.waitFor({ state:'detached' });
  assert.equal(await encoding.inputValue(), 'GB18030');
  if (await dialog.locator('[data-number-ack]').isVisible()) await dialog.locator('[data-number-ack]').check();
  await apply.click();
  await dialog.waitFor({ state:'detached' });
  assert.deepEqual(await actual(), [['中文']]);
  console.log('PASS GB18030 decoding, preserving review on cancel and exact confirmed write');
}
