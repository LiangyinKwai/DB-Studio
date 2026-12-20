import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chooseAppSelect } from '../app-select-driver.mjs';
import { setTabReadOnly } from '../playwright-import.mjs';

// A real loopback HTTP endpoint, with deterministic responses and only
// synthetic inputs. Never contacts a configured service or reads a user key.
export async function verifySqliteAi({ page, query, run, openTable, saved, calls }) {
  const received = [];
  const token = 'fixture-secret-only-in-header';
  let mode = 'normal';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const text = body.messages.at(-1).content;
    const input = text.startsWith('{') ? JSON.parse(text) : null;
    received.push({ method: req.method, path: req.url, auth: req.headers.authorization, raw, body, input });
    if (mode === 'auth') { res.writeHead(401); res.end('Invalid token: ' + token); return; }
    if (mode === 'redirect') { res.writeHead(307, { Location: '/other' }); res.end(); return; }
    const mappings = [
      { source: 0, target: 0, reason: '业务编号匹配主键' },
      { source: 1, target: 1, reason: '名称字段 <b>name</b>' },
    ];
    if (mode === 'duplicate') mappings[1].target = 0;
    let content = 'OK';
    if (input?.task === 'mapping') content = JSON.stringify({ mappings });
    if (input?.task === 'repair') {
      let sql = input.sql.replace('naem', 'name');
      if (mode === 'extra') sql += ' DELETE FROM orders;';
      if (mode === 'missing') sql = sql.replace(':kb_2', ':kb_1');
      content = JSON.stringify({ sql, reason: '字段名拼写有误，保留原筛选条件' });
    }
    if (mode === 'bad') content = '<html>invalid response</html>';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const shots = process.env.KEYBAY_AI_SCREENSHOTS;
  async function inspectLayout(selector, name) {
    const panel = page.locator(selector);
    await panel.waitFor();
    assert.ok(await panel.evaluate(node => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      const footer = node.querySelector('.kb-footer').getBoundingClientRect();
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
        footer.bottom <= innerHeight && node.querySelector('.kb-body').scrollWidth <= node.querySelector('.kb-body').clientWidth + 1;
    }), name);
    if (shots) {
      await mkdir(shots, { recursive: true });
      await panel.screenshot({ path: resolve(shots, name + '.png') });
    }
  }
  const settings = page.locator('.ai-settings');
  const dialog = page.locator('.data-import-dialog');
  const consent = page.locator('.ai-consent');
  const repair = page.locator('.ai-repair');
  const field = index => dialog.locator(`[data-source-column="${index}"]`);
  const send = consent.locator('[data-send]');
  const runCount = () => calls.filter(c => c.command === 'execute_mutation').length;
  const config = settings.locator('#ai-endpoint');
  const key = settings.locator('#ai-api-key');
  const tests = settings.locator('[data-test]');
  const save = settings.locator('[data-save]');
  const trial = dialog.locator('[data-trial]');
  const apply = dialog.locator('[data-apply]');
  const accept = repair.locator('[data-accept]');
  const original = await query('SELECT id,name FROM orders');
  const contents = async () => (await query('SELECT id,name FROM orders ORDER BY id')).rows;
  async function file(format, text) {
    await page.locator('#dataImportButton').click();
    const picker = page.waitForEvent('filechooser');
    await page.locator(`[data-import-format="${format}"]`).click();
    await (await picker).setFiles({ name: 'sensitive-file-name.' + format, mimeType: 'text/plain', buffer: Buffer.from(text) });
    if (format !== 'sql') await dialog.locator('.data-import-preview tbody tr').first().waitFor();
  }
  async function askForMapping() {
    await dialog.locator('[data-suggest]').click();
    await consent.locator('[data-configure]:enabled').waitFor();
    await consent.getByRole('textbox', { name: '文件列发送名称 私有标签' }).fill('商品名称');
    await consent.getByRole('checkbox', { name: '包含文件列 绝密备注' }).uncheck();
    await consent.locator('summary').click();
    const payload = JSON.parse(await consent.locator('.kb-payload pre').innerText());
    assert.deepEqual(payload.sources.map(s => s.name), ['商品编号', '商品名称']);
    assert.deepEqual(payload.targets.map(t => t.name), ['id', 'name']);
    return payload;
  }
  try {
    assert.equal(calls.filter(c => c.command === 'ai_request').length, 0);
    await openTable('orders');
    await setTabReadOnly(page, false);
    await file('csv', '商品编号,私有标签,绝密备注,data\n7,private-row-a,never-send,0x00ff\n8,private-row-b,never-send,0x0001');
    assert.equal(await field(3).inputValue(), 'data');
    await dialog.locator('[data-suggest]').click();
    await consent.locator('[data-configure]:enabled').click();
    await settings.locator('[data-enabled]:enabled').waitFor();
    assert.ok(!await settings.locator('[data-enabled]').isChecked());
    assert.equal(received.length, 0);
    await settings.locator('[data-enabled]').check();
    await settings.locator('[data-preset="custom"]').click();
    await config.fill('http://example.org/v1');
    await settings.locator('[data-model]').fill('keybay-test');
    await tests.click();
    await settings.locator('[data-status]').filter({ hasText: 'HTTPS' }).waitFor();
    assert.equal(received.length, 0);
    await config.fill(endpoint + '/');
    await key.fill(token);
    mode = 'auth';
    await tests.click();
    await settings.locator('[data-status]').filter({ hasText: '401' }).waitFor();
    assert.ok(!(await settings.innerText()).includes(token));
    mode = 'redirect';
    await tests.click();
    await settings.locator('[data-status]').filter({ hasText: '重定向' }).waitFor();
    assert.equal(received.length, 2);
    mode = 'normal';
    await tests.click();
    await settings.locator('[data-status]').filter({ hasText: '连接成功' }).waitFor();
    await inspectLayout('.ai-settings', 'settings');
    await save.click();
    await settings.waitFor({ state: 'detached' });
    assert.equal(received.length, 3);
    assert.ok(received.every(request => request.input === null));
    await send.waitFor();
    assert.ok(await send.isEnabled());
    await page.keyboard.press('Escape');
    await consent.waitFor({ state: 'detached' });
    const expected = await askForMapping();
    await inspectLayout('.ai-consent', 'review');
    assert.equal(received.length, 3);
    mode = 'duplicate';
    await send.click();
    await consent.locator('[data-status]').filter({ hasText: '重复' }).waitFor();
    assert.deepEqual(received.at(-1).input, expected);
    assert.doesNotMatch(received.at(-1).raw, /never-send|private-row|私有标签|绝密备注|sensitive-file|upper_name|original|00ff/);
    assert.equal(await field(0).inputValue(), '');
    mode = 'normal';
    await send.click();
    await dialog.locator('[data-take="0"]').waitFor();
    assert.equal(await dialog.locator('.kb-review b').count(), 0);
    await inspectLayout('.data-import-dialog', 'suggestions');
    await dialog.locator('[data-take="0"]').click();
    await dialog.locator('[data-revert="0"]').click();
    assert.equal(await field(0).inputValue(), '');
    await chooseAppSelect(field(0), 'id');
    await dialog.locator('[data-bulk]').click();
    assert.equal(await field(1).inputValue(), 'name');
    assert.ok(await apply.isDisabled());
    await trial.click();
    await dialog.locator('.import-trial[data-tone=success]').waitFor();
    assert.deepEqual(await contents(), original.rows);
    await inspectLayout('.data-import-dialog', 'import');
    await chooseAppSelect(field(3), '');
    assert.ok(await apply.isDisabled());
    assert.ok(await dialog.locator('.import-trial').isHidden());
    await trial.click();
    await dialog.locator('.import-trial[data-tone=success]').waitFor();
    assert.equal(runCount(), 0);
    await apply.click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(runCount(), 1);
    const written = [['7', 'private-row-a'], ['8', 'private-row-b'], ...original.rows];
    assert.deepEqual(await contents(), written);
    await page.locator('#refreshTableData:enabled').waitFor();

    await page.setViewportSize({ width: 1060, height: 680 });
    await page.locator('#themeButton').click();
    await page.locator('[data-theme-option="dark"]').click();
    await file('csv', '编号,名称\n0009,new\n8,duplicate\n9,duplicate2');
    await dialog.locator('[data-local]').click();
    await dialog.locator('[data-bulk]').click();
    assert.equal(await field(0).inputValue(), '', 'risky mapping cannot be taken in bulk');
    await dialog.locator('[data-take="0"]').click();
    await dialog.locator('[data-duplicate]').filter({ hasText: '第 3 条' }).waitFor();
    await dialog.locator('[data-inspect]').click();
    await dialog.locator('[data-download]').waitFor();
    assert.equal(await dialog.locator('.kb-issues tbody tr').count(), 2);
    await inspectLayout('.data-import-dialog', 'conflicts');
    await dialog.locator('[data-download]').click();
    await dialog.locator('.data-import-feedback').filter({ hasText: '已导出' }).waitFor();
    assert.deepEqual(JSON.parse(saved.at(-1).contents).records.map(i => i.row), [2, 3]);
    await dialog.locator('[data-ack]').check();
    assert.ok(await apply.isDisabled());
    await dialog.locator('[data-close]').last().click();
    assert.deepEqual(await contents(), written);

    await page.locator('#aiSettings').click();
    await settings.locator('[data-test]:enabled').waitFor();
    assert.equal(await key.inputValue(), '');
    assert.equal(await config.inputValue(), endpoint);
    await config.fill(endpoint + '/other');
    const authorized = received.length;
    await tests.click();
    await settings.locator('[data-status]').filter({ hasText: '地址已改变' }).waitFor();
    assert.equal(received.length, authorized);
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    const sql = "INSERT INTO orders(name) VALUES ('prefix😀');\n-- comment-secret\nUPDATE orders SET naem = 'changed-secret' WHERE id = 7;\nSELECT name FROM orders;";
    await file('sql', sql);
    const editor = page.locator('#sqlEditor .cm-content');
    await editor.getByText('UPDATE', { exact: true }).first().waitFor();
    await setTabReadOnly(page, false);
    await page.locator('#runQuery').click();
    await page.locator('.kb-fix').click();
    const prior = runCount();
    await repair.locator('[data-suggest]').click();
    await consent.locator('[data-send]:enabled').waitFor();
    await inspectLayout('.ai-consent', 'scope');
    mode = 'missing';
    await send.click();
    await repair.locator('[data-status]').filter({ hasText: '占位符' }).waitFor();
    const sent = received.at(-1);
    assert.doesNotMatch(sent.raw, /prefix😀|changed-secret|comment-secret|private-row|sensitive-file|SELECT name/);
    assert.doesNotMatch(JSON.stringify(sent.input), /original/);
    assert.equal(sent.input.sql, 'UPDATE orders SET naem = :kb_1 WHERE id = :kb_2;');
    assert.deepEqual(sent.input.tables.map(t => t.name), ['orders']);
    assert.ok(await accept.isDisabled());
    mode = 'extra';
    await repair.locator('[data-suggest]').click();
    await send.click();
    await repair.locator('[data-status]').filter({ hasText: '一条语句' }).waitFor();
    mode = 'normal';
    await repair.locator('[data-suggest]').click();
    await send.click();
    await repair.locator('[data-reason]').filter({ hasText: '字段名拼写' }).waitFor();
    assert.match(await repair.locator('[data-after]').innerText(), /name = 'changed-secret' WHERE id = 7;/);
    assert.ok(await accept.isDisabled());
    await repair.locator('[data-preview]').click();
    await repair.locator('[data-report]').waitFor();
    assert.ok(await accept.isEnabled());
    assert.deepEqual(await contents(), written);
    await inspectLayout('.ai-repair', 'repair');
    await repair.locator('[data-edit]').click();
    const draft = repair.locator('[data-sql]');
    const correct = await draft.inputValue();
    await draft.fill(correct.replace('name', 'still_missing'));
    assert.ok(await accept.isDisabled());
    assert.ok(await repair.locator('[data-report]').isHidden());
    await repair.locator('[data-preview]').click();
    await repair.locator('[data-status]').filter({ hasText: '预演未通过' }).waitFor();
    assert.ok(await accept.isDisabled());
    await repair.locator('[data-edit]').click();
    await draft.fill(correct);
    await repair.locator('[data-preview]').click();
    await repair.locator('[data-accept]:enabled').click();
    await repair.waitFor({ state: 'detached' });
    assert.equal(await editor.innerText(), sql.replace('naem', 'name'));
    assert.equal(runCount(), prior);
    assert.deepEqual(await contents(), written);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForFunction(() => document.querySelector('#sqlEditor .cm-content').innerText.includes('naem'));
    assert.equal(await editor.innerText(), sql);
    assert.ok(received.every(({ path, method, body, raw, auth }) => path === '/v1/chat/completions' && method === 'POST'
      && body.model === 'keybay-test' && body.stream === false && auth === 'Bearer ' + token && !raw.includes(token)));
    assert.ok(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes(token));
    assert.ok(!calls.filter(c => c.command === 'ai_request').some(call => JSON.stringify(call.value || '').includes(token)));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
