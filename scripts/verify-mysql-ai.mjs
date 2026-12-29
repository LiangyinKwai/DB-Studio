// Run via verify-mysql-preview.sh, never against an existing profile.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { chromium, setTabReadOnly } from './playwright-import.mjs';
import { chooseAppSelect } from './app-select-driver.mjs';
import { exerciseDatabase } from './fixtures/database-bridge.mjs';
import { configureDockerModel } from './fixtures/docker-model.mjs';

const engine = process.env.KEYBAY_FIXTURE_ENGINE;
const database = process.env.MYSQL_DATABASE;
const flow = process.argv[2] === 'docker-ai' ? 'docker-ai' : 'ui';
const shots = process.env.KEYBAY_AI_SCREENSHOTS;
assert.ok(['mysql', 'mariadb'].includes(engine));
assert.match(database, /^kb_trial_[a-f0-9]{16}$/);

async function setup(run) {
  await run(`CREATE TABLE products(id INT PRIMARY KEY, name VARCHAR(48) NOT NULL UNIQUE,
    upper_name VARCHAR(48) AS (UPPER(name)) STORED) ENGINE=InnoDB`);
  await run("INSERT INTO products(id,name) VALUES (1,'手工笔记本')");
  await run(`CREATE TABLE order_items(product_id INT PRIMARY KEY,
    FOREIGN KEY(product_id) REFERENCES products(id)) ENGINE=InnoDB`);
  await run('INSERT INTO order_items(product_id) VALUES(1)');
}

async function mockModel(page, server, payloads) {
  server.on('request', async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const prompt = JSON.parse(raw).messages.at(-1).content;
    const input = JSON.parse(prompt);
    payloads.push({ input, raw });
    const reply = input.task === 'mapping' ? { mappings: [
      { source: 0, target: 0, reason: '商品编号对应主键' },
      { source: 1, target: 1, reason: '商品名称对应文本字段' },
    ] } : { sql: input.sql.replace('naem', 'name'), reason: '更正列名拼写，保留筛选条件' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = page.locator('.ai-settings');
  await page.locator('#aiSettings').click();
  await settings.locator('[data-enabled]').check();
  await settings.locator('[data-preset=custom]').click();
  await settings.locator('#ai-endpoint').fill(`http://127.0.0.1:${server.address().port}/v1`);
  await settings.locator('[data-model]').fill('keybay-test');
  await settings.locator('[data-save]').click();
  await settings.waitFor({ state: 'detached' });
}

async function verify({ page, openTable, calls, query, saved }, server) {
  const dialog = page.locator('.data-import-dialog');
  const repair = page.locator('.ai-repair');
  const sandbox = page.locator('.kb-sandbox');
  const start = sandbox.locator('[data-start]');
  const apply = dialog.locator('[data-apply]');
  const get = command => calls.filter(c => c.command === command);
  const products = async () => (await query('SELECT id,name FROM products ORDER BY id')).rows;
  const original = await products();
  const payloads = [];
  async function layout(panel, name) {
    await panel.waitFor();
    assert.ok(await panel.evaluate(node => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      const footer = node.querySelector('.kb-footer').getBoundingClientRect();
      const body = node.querySelector('.kb-body');
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
        footer.bottom <= innerHeight && body.scrollWidth <= body.clientWidth + 1;
    }), name);
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await panel.screenshot({ path: resolve(shots, `${engine}-${name}.png`) });
  }
  async function load(format, data) {
    await page.locator('#dataImportButton').click();
    const picker = page.waitForEvent('filechooser');
    await page.locator(`[data-import-format="${format}"]`).click();
    await (await picker).setFiles({ name: '春季新品.' + format, mimeType: 'application/octet-stream', buffer: Buffer.from(data) });
    if (format !== 'sql') await dialog.locator('.data-import-preview tbody tr').first().waitFor();
  }
  async function request(panel, task) {
    await panel.locator('[data-suggest]').click();
    const consent = page.locator('.ai-consent');
    await consent.locator('[data-send]:enabled').waitFor();
    await layout(consent, task + '-consent');
    await consent.locator('[data-send]').click();
    await consent.waitFor({ state: 'detached', timeout: 70000 });
    const { args: { action }, value } = calls.findLast(c => c.command === 'ai_request' && c.args.action.kind === 'suggest');
    assert.equal(action.input.task, task);
    if (task === 'repair') {
      assert.equal(action.input.dialect, engine);
      assert.match(action.input.sql, /:kb_1/);
    } else {
      assert.deepEqual(action.input.targets.map(field => field.name), ['id','name']);
    }
    assert.doesNotMatch(JSON.stringify(action.input), /春季新品|手工笔记本|陶瓷咖啡杯|order_items|kb_trial_/);
    return value;
  }
  async function scope(trigger) {
    const count = get('preview_mysql').length;
    await trigger.click();
    await sandbox.locator('[data-start]:enabled').filter({ hasText: '创建副本' }).waitFor();
    const info = get('mysql_preview_plan').at(-1).value;
    assert.equal(info.image, engine === 'mysql' ? 'mysql:8.4' : 'mariadb:11.4');
    assert.deepEqual(info.tables.map(t => [t.name, t.dependency]).sort(), [['order_items',true],['products',false]]);
    assert.equal(get('preview_mysql').length, count);
  }
  async function launch(task) {
    await start.click();
    await sandbox.locator('[data-phase]').filter({ hasText: '启动临时实例' }).waitFor();
    await layout(sandbox, task + '-progress');
    await sandbox.waitFor({ state: 'detached', timeout: 75000 });
    const done = get('preview_mysql').at(-1);
    assert.equal(done.args.request.task, task);
    assert.ok(done.value, done.error);
    return done.value;
  }

  if (flow === 'docker-ai') await configureDockerModel(page);
  else await mockModel(page, server, payloads);
  await openTable('products');
  await setTabReadOnly(page, false);
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('上新清单').addRows([['商品编号','商品名称'],[11,'陶瓷咖啡杯'],[12,'旅行随行杯'],[13,'彩色铅笔套装']]);
  await load('xlsx', await workbook.xlsx.writeBuffer());
  const { mappings } = await request(dialog, 'mapping');
  assert.deepEqual(mappings.map(m => [m.source,m.target]).sort(), [[0,0],[1,1]]);
  await layout(dialog, 'mapping');
  await dialog.locator('[data-bulk]').click();
  assert.ok(await apply.isDisabled());
  const trial = dialog.locator('[data-trial]');
  if (flow === 'ui') {
    await scope(trial);
    await start.click();
    await sandbox.locator('[data-phase]').filter({ hasText: '启动临时实例' }).waitFor();
    await start.click();
    await sandbox.waitFor({ state: 'detached', timeout: 30000 });
    assert.equal(get('cancel_query').at(-1).value, true);
    assert.ok(await apply.isDisabled());
    assert.deepEqual(await products(), original);
  }
  if (flow === 'ui') {
    // Simulate returning to a suspended laptop. Don't wait ten real minutes
    // or change the host clock. Only this test page uses Playwright's clock.
    await page.clock.install();
    await scope(trial);
    const initial = await launch('import');
    assert.equal(initial.validForMs, 600000);
    await dialog.locator('[data-apply]:enabled').waitFor();
    await page.clock.fastForward(initial.validForMs + 100);
    await dialog.locator('.import-trial').filter({ hasText: '已过期' }).waitFor();
    assert.ok(await apply.isDisabled());
    assert.equal(await dialog.locator('[data-source-column="1"]').inputValue(), 'name');
    assert.equal(get('apply_mysql_import').length, 0);
  }
  await scope(trial);
  await layout(sandbox, 'scope');
  const result = await launch('import');
  assert.equal(result.direct, 3);
  assert.equal(result.replica.rows, 2);
  assert.ok(result.ticket);
  await dialog.locator('.import-trial[data-tone=success]').waitFor();
  await layout(dialog, 'trial');
  assert.match(await apply.innerText(), /确认写入原库 · 3 行/);
  assert.deepEqual(await products(), original);
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  const confirmed = get('apply_mysql_import');
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].args.confirmation.ticket, result.ticket);
  const written = [...original, ['11','陶瓷咖啡杯'],['12','旅行随行杯'],['13','彩色铅笔套装']];
  assert.deepEqual(await products(), written);
  await page.locator('#refreshTableData:enabled').waitFor();

  await page.setViewportSize({ width: 1060, height: 680 });
  await page.locator('#themeButton').click();
  await page.locator('[data-theme-option="dark"]').click();
  if (flow === 'ui') {
    await load('csv', 'id,name\n21,测试样品\n11,已有编号\n22,手工笔记本');
    assert.ok(await apply.isEnabled(), 'manual mapping can be imported directly before choosing Docker');
    // Simulate a missing local tag once. Retrying must check again using the
    // real Docker daemon, without attempting a copy or changing the source.
    const tag = engine === 'mysql' ? 'mysql:8.4' : 'mariadb:11.4';
    const beforeRetry = get('preview_mysql').length;
    await page.evaluate(tag => {
      const invoke = window.__fixture;
      window.__fixture = (command, ...args) => {
        if (command !== 'mysql_preview_plan') return invoke(command, ...args);
        window.__fixture = invoke;
        return { error: '本机缺少同版本镜像，请先运行 docker pull ' + tag };
      };
    }, tag);
    await trial.click();
    await sandbox.locator('[data-status]').filter({ hasText: 'docker pull ' + tag }).waitFor();
    assert.equal(await start.innerText(), '重新检查');
    await scope(start);
    assert.equal(get('preview_mysql').length, beforeRetry);
    await sandbox.locator('.kb-footer [data-close]').click();
    await sandbox.waitFor({ state: 'detached' });
    await dialog.locator('.import-trial').filter({ hasText: '已取消预演' }).waitFor();
    assert.ok(await apply.isDisabled(), 'cancelling cannot silently enable a direct write');
    const nameColumn = dialog.locator('[data-source-column="1"]');
    await chooseAppSelect(nameColumn, '');
    await chooseAppSelect(nameColumn, 'name');
    assert.ok(await apply.isDisabled(), 'remapping still requires a fresh rehearsal');
    assert.deepEqual(await products(), written);
    await scope(dialog.locator('[data-inspect]'));
    const result = await launch('inspect');
    assert.ok(!result.ticket);
    assert.deepEqual(result.issues.map(issue => issue.row), [2,3]);
    await dialog.locator('[data-download]').waitFor();
    await layout(dialog, 'conflicts');
    await dialog.locator('[data-download]').click();
    await dialog.locator('.data-import-feedback').filter({ hasText: '已导出' }).waitFor();
    assert.deepEqual(JSON.parse(saved.at(-1).contents).records.map(i => i.row), [2,3]);
    assert.ok(await apply.isDisabled());
    await dialog.locator('[data-close]').last().click();
    assert.deepEqual(await products(), written);
  }

  const sql = 'SELECT naem FROM products WHERE id = 1;';
  await load('sql', sql);
  const editor = page.locator('#sqlEditor .cm-content');
  await editor.getByText('SELECT', { exact: true }).first().waitFor();
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').click();
  await repair.locator('[data-diagnostic]').filter({ hasText: '1054' }).waitFor();
  assert.doesNotMatch(await repair.locator('[data-diagnostic]').innerText(), /必须是单条/);
  const diagnostic = repair.locator('[data-diagnostic]');
  assert.match(await diagnostic.innerText(), /找不到列「naem」/);
  await diagnostic.locator('summary').click();
  assert.match(await diagnostic.innerText(), /Unknown column/);
  await diagnostic.locator('summary').click();
  const fix = await request(repair, 'repair');
  assert.match(fix.sql, /^SELECT\s+name\s+FROM\s+products\s+WHERE\s+id\s*=\s*:kb_1\s*;?$/i);
  assert.ok(await repair.locator('[data-accept]').isDisabled());
  await scope(repair.locator('[data-preview]'));
  await layout(sandbox, 'repair-scope');
  await sandbox.locator('[data-adjust]').click();
  await sandbox.locator('input[type=search]').fill('products');
  assert.equal(await sandbox.locator('.kb-table-list input:checked').count(), 1);
  await layout(sandbox, 'select');
  await start.click();
  await sandbox.locator('[data-start]:enabled').filter({ hasText: '创建副本' }).waitFor();
  const returned = await launch('repair');
  assert.deepEqual(returned.rows, [['手工笔记本']]);
  await repair.locator('[data-report] summary').click();
  await layout(repair, 'repair');
  await repair.locator('[data-accept]').click();
  await repair.waitFor({ state:'detached' });
  const compact = s => s.toLowerCase().replace(/[\s;]/g, '');
  assert.equal(compact(await editor.innerText()), compact(sql.replace('naem','name')));
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForFunction(() => document.querySelector('#sqlEditor .cm-content').innerText.includes('naem'));
  assert.equal((await editor.innerText()).trim(), sql);
  assert.equal(get('execute_mutation').length, 0);
  assert.deepEqual(await products(), written);
  if (flow === 'ui') {
    assert.deepEqual(payloads.map(p => p.input.task), ['mapping','repair']);
    assert.doesNotMatch(JSON.stringify(payloads), /春季新品|手工笔记本|陶瓷咖啡杯|order_items|kb_trial_/);

    // Keep surrounding statements and emoji offsets intact when repairing a
    // selection in a read-only tab. The local fix should not call the model.
    await setTabReadOnly(page, true);
    const typo = 'SELEC name FROM products WHERE id = 1;';
    const selected = "SELECT '🎁';\n" + typo + "\nSELECT '保留';";
    await editor.fill(selected);
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+End');
    await page.locator('#runQuery').click();
    await page.locator('.kb-fix').click();
    assert.equal(get('execute_query').at(-1).args.request.sql, typo);
    await repair.locator('[data-after]').filter({ hasText: 'SELECT' }).waitFor();
    await scope(repair.locator('[data-preview]'));
    const local = await launch('repair');
    assert.deepEqual(local.rows, [['手工笔记本']]);
    await repair.locator('[data-accept]').click();
    await repair.waitFor({ state: 'detached' });
    assert.equal(await editor.innerText(), selected.replace('SELEC name', 'SELECT name'));
    assert.equal(get('execute_mutation').length, 0);
    assert.equal(payloads.length, 2);
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForFunction(() => document.querySelector('#sqlEditor .cm-content').innerText.includes('SELEC name'));
    assert.equal(await editor.innerText(), selected);

    // This is a real failed transaction. The INSERT must roll back. Only
    // the failed UPDATE is sent for repair; the entire script runs in Docker.
    await setTabReadOnly(page, false);
    const failed = "UPDATE products SET naem = '新名称' WHERE id = 1;";
    const script = [
      'BEGIN;', "INSERT INTO products(id,name) VALUES(22,'🧪 测试');", '# 只在本机保留',
      failed, 'SELECT name FROM products WHERE id = 22;', 'ROLLBACK;',
    ].join('\n');
    await editor.fill(script);
    await page.locator('#runQuery').click();
    await page.locator('.kb-fix').click();
    assert.equal(get('execute_mutation').at(-1).error.rollback, 'succeeded');
    assert.equal(get('execute_mutation').at(-1).error.statement.number, 3);
    assert.deepEqual(await products(), written);
    await request(repair, 'repair');
    assert.doesNotMatch(JSON.stringify(payloads.at(-1)), /只在本机|新名称|🧪|INSERT INTO/);
    await scope(repair.locator('[data-preview]'));
    const report = await launch('repair');
    assert.equal(report.direct, 2);
    assert.equal(report.statements, 5);
    assert.equal(report.rolledBack, true);
    await layout(repair, 'transaction');
    await repair.locator('[data-accept]').click();
    await repair.waitFor({ state:'detached' });
    assert.equal(await editor.innerText(), script.replace('naem','name'));
    assert.deepEqual(await products(), written);
    assert.equal(get('execute_mutation').length, 1, 'accept must not execute');
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForFunction(() => document.querySelector('#sqlEditor .cm-content').innerText.includes('naem'));
    assert.equal(await editor.innerText(), script);

    // An autocommit prefix can already be permanent. Never offer to replay it.
    await editor.fill("INSERT INTO products(id,name) VALUES(23,'已生效');\n" + failed);
    await page.locator('#runQuery').click();
    await page.locator('#runQuery:enabled').waitFor();
    assert.equal(get('execute_mutation').length, 2);
    assert.match(get('execute_mutation').at(-1).error, /此前语句可能已提交/);
    assert.equal(await page.locator('.kb-fix').count(), 0);
    assert.deepEqual(await products(), [...written, ['23','已生效']]);
  }
}
const browser = await chromium.launch({ headless: true, executablePath: process.env.DB_STUDIO_CHROME });
const server = createServer();
try {
  await exerciseDatabase(browser, {
    test: 'mysql_preview::tests::workspace_test::workspace', engine, connectionId: 'preview-test', database,
    flow, setup, verify: fixture => verify(fixture, server),
  });
} finally {
  server.close();
  await browser.close();
}
