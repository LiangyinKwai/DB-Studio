import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { editorText, setTabReadOnly, waitForEditorDraft } from '../playwright-import.mjs';
import { configureDockerModel } from './docker-model.mjs';

// Opt-in accuracy smoke test. The model must already be installed. A model
// answer is judged by field IDs, SQL semantics and actual copy results.
export async function verifyDockerAi({ page, openTable, calls, query, run }) {
  const model = process.env.KEYBAY_DOCKER_MODEL;
  const shots = process.env.KEYBAY_AI_SCREENSHOTS;
  async function snap(name) {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: resolve(shots, 'docker-' + name + '.png') });
  }
  await configureDockerModel(page, snap);
  await run("CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO products VALUES (1, '手工笔记本');");
  await page.locator('#refreshSchema').click();
  await page.locator('[data-object-id="products"]').waitFor({ state: 'attached' });
  await openTable('products');
  await setTabReadOnly(page, false);
  async function load(format, text) {
    await page.locator('#dataImportButton').click();
    const picker = page.waitForEvent('filechooser');
    await page.locator(`[data-import-format="${format}"]`).click();
    await (await picker).setFiles({ name: '春季新品.' + format, mimeType: 'text/plain', buffer: Buffer.from(text) });
  }
  const request = async selector => {
    await page.locator(selector + ' [data-suggest]').click();
    const consent = page.locator('.ai-consent');
    await consent.locator('[data-send]:enabled').waitFor();
    await snap(selector === '.ai-repair' ? 'repair-scope' : 'import-scope');
    await consent.locator('[data-send]').click();
    await consent.waitFor({ state: 'detached', timeout: 70000 });
    return calls.findLast(c => c.command === 'ai_request' && c.args.action.kind === 'suggest').value;
  };
  await load('csv', '商品编号,商品名称\n11,陶瓷咖啡杯\n12,旅行随行杯\n13,彩色铅笔套装');
  const dialog = page.locator('.data-import-dialog');
  const { mappings } = await request('.data-import-dialog');
  await snap('mapping');
  assert.deepEqual(mappings.map(m => [m.source, m.target]).sort(), [[0,0],[1,1]]);
  await dialog.locator('[data-bulk]').click();
  await dialog.locator('[data-trial]').click();
  await dialog.locator('.import-trial[data-tone=success]').waitFor();
  await snap('trial');
  await dialog.locator('[data-close]').last().click();
  const sql = 'SELECT naem FROM products WHERE id = 1;';
  await load('sql', sql);
  const editor = page.locator('#sqlEditor .cm-content');
  await editor.getByText('SELECT', { exact: true }).first().waitFor();
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').click();
  const fix = await request('.ai-repair');
  assert.match(fix.sql, /^SELECT\s+name\s+FROM\s+products\s+WHERE\s+id\s*=\s*:kb_1\s*;?$/i);
  await page.locator('.ai-repair [data-preview]').click();
  const report = page.locator('.ai-repair [data-report]');
  await report.locator('.kb-returned summary').click();
  const result = calls.findLast(c => c.command === 'preview_sqlite_repair').value;
  assert.deepEqual(result.rows, [['手工笔记本']]);
  assert.deepEqual(result.sample, { columnCount:1, clipped:false });
  assert.equal(await report.locator('.kb-returned tbody td').innerText(), '手工笔记本');
  await report.locator('.kb-sqlite-stats summary').click();
  assert.ok(result.sqliteStats.vmSteps > 0);
  assert.match(await report.locator('.kb-sqlite-stats').innerText(), /虚拟机步数/);
  await snap('repair');
  await page.locator('.ai-repair [data-accept]').click();
  const fixed = await editorText(editor);
  await waitForEditorDraft(page, fixed);
  assert.equal(fixed.trim().replace(/\s/g, '').toLowerCase(), sql.replace('naem','name').replace(/\s/g, '').toLowerCase());
  assert.equal(calls.filter(c => c.command === 'execute_mutation').length, 0);
  assert.deepEqual((await query('SELECT * FROM products')).rows, [['1', '手工笔记本']]);
  console.log(`PASS Docker ${model}: mapped 2 columns, rehearsed 3 rows, fixed query returned expected value`);
}
