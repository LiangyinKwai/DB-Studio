import assert from 'node:assert/strict';
import { setTabReadOnly } from '../playwright-import.mjs';
import { chooseAppSelect } from '../app-select-driver.mjs';

export async function verifySqliteBatch({ page, query, run, openTable, saved, calls }) {
  await run(`WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<1001)
    INSERT INTO orders(id, name) SELECT n, 'row-'||n FROM nums;`);
  await openTable('orders');
  const firstCell = page.locator('#resultGrid [data-position="0"][data-column-index="0"]');
  const currentRows = async () => (await query('SELECT count(*) FROM orders')).rows[0][0];
  const editor = page.locator('#sqlEditor .cm-content');
  const summary = page.locator('#executionSummaryRows tr');
  const marked = editor.locator('.sql-failed-statement');
  const runButton = page.locator('#runQuery');
  async function execute(text) {
    if (text) await editor.fill(text);
    const before = calls.length;
    await runButton.click();
    await page.locator('#runQuery:enabled').waitFor();
    const call = calls.slice(before).find(({args}) => args?.request?.sqliteBatch);
    assert.ok(call, 'SQLite editor must use native batch parsing');
    return call;
  }

  async function exportWhole() {
    await page.locator('#resultMore').click();
    await page.locator('#exportWholeTable').click();
    const select = page.locator('#wholeTableFormat');
    if (await select.isVisible()) await select.selectOption('json');
    else await chooseAppSelect(select, 'json');
    await page.locator('#wholeTableModal [value="export"]').click();
  }

  // A schema update outside the editor must invalidate the captured catalog.
  await run('CREATE INDEX orders_by_name ON orders(name);');
  await exportWhole();
  await page.locator('#toast').filter({ hasText: /结构已改变/ }).waitFor();
  assert.equal(saved.length, 0);
  await page.locator('#refreshTableData').click();
  await page.locator('#refreshTableData:enabled').waitFor();
  await page.locator('[data-select-row="0"]').click();
  await exportWhole();
  await page.locator('#toast').filter({ hasText: /已导出.*1002/ }).waitFor();
  const all = JSON.parse(saved[0].contents);
  assert.equal(all.rows.length, 1002);
  assert.equal(all.sqliteTypes.length, 1002);
  assert.ok(all.rows.some(row => row[0] === '9007199254740993'));
  assert.equal((await firstCell.innerText()).trim(), '1');
  await run(`WITH RECURSIVE nums(n) AS (VALUES(1002) UNION ALL SELECT n+1 FROM nums WHERE n<10000)
    INSERT INTO orders(id, name) SELECT n, 'row-'||n FROM nums;`);
  await exportWhole();
  await page.locator('#toast').filter({ hasText: /未保存文件/ }).waitFor();
  assert.equal(saved.length, 1, 'overflow cannot save a truncated file');
  await run('DELETE FROM orders WHERE id < 9007199254740993;');

  const script = `-- 名称含分号
CREATE TABLE audit(item TEXT);
CREATE TRIGGER on_insert AFTER INSERT ON orders BEGIN
  INSERT INTO audit VALUES (NEW.name || ';one');
  INSERT INTO audit VALUES (NEW.name || ';two');
END;
INSERT INTO orders(name) VALUES ('O''Brien;张');
SELECT item FROM audit ORDER BY rowid;`;
  await page.locator('#dataImportButton').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-import-format="sql"]').click();
  await (await chooser).setFiles({ name: 'setup.sql', mimeType: 'text/plain', buffer: Buffer.from(script) });
  await editor.getByText('CREATE', { exact: true }).first().waitFor();
  const auditCount = async () => (await query("SELECT count(*) FROM sqlite_schema WHERE name='audit'")).rows[0][0];
  assert.equal(await auditCount(), '0', 'opening a file is never execution');
  const denied = await execute();
  assert.equal(denied.command, 'execute_query');
  assert.ok(denied.error);
  assert.equal(await auditCount(), '0');
  await setTabReadOnly(page, false);
  const created = await execute();
  assert.equal(created.value?.statement_count, 4, JSON.stringify(created.error));
  assert.ok(created.value.sqliteSchemaChanged);
  await page.locator('[data-object-id="audit"]').waitFor({ state: 'attached' });
  assert.equal(await firstCell.innerText(), "O'Brien;张;one");
  await page.locator('#messageTab').click();
  assert.equal(await summary.count(), 4);
  assert.match(await summary.nth(1).innerText(), /CREATE TRIGGER/);

  const fail = "INSERT INTO orders(name) VALUES ('original');";
  const bad = `INSERT INTO orders(name) VALUES ('回滚😀;x');\n-- 跳过注释\n${fail}\nDELETE FROM orders;`;
  const failed = await execute(bad);
  assert.equal(failed.error.statement.number, 2);
  assert.equal(failed.error.rollback, 'succeeded');
  assert.equal((await marked.allTextContents()).join(''), fail);
  assert.equal(await currentRows(), '2');
  assert.match(await page.locator('#resultMeta').innerText(), /第 3 行.*回滚成功/);

  await page.locator('#beginTransaction').click();
  await page.locator('#transactionState[data-active="true"]').waitFor();
  await execute("INSERT INTO orders(name) VALUES ('prior');");
  const kept = await execute(bad);
  assert.equal(kept.error.rollback, 'savepoint');
  assert.equal(await currentRows(), '3');
  assert.equal(await page.locator('#transactionState').getAttribute('data-active'), 'true');
  await page.locator('#rollbackTransaction').click();
  await page.locator('#transactionState[data-active="false"]').waitFor();
  assert.equal(await currentRows(), '2');
  const reverted = await execute("BEGIN; DELETE FROM orders; SELECT count(*) FROM orders; ROLLBACK;");
  assert.equal(reverted.value.transaction_script, 'rollback');
  assert.equal(await firstCell.innerText(), '0');
  assert.match(await page.locator('#resultMeta').innerText(), /已回滚/);
  assert.equal(await currentRows(), '2');
  const committed = await execute("BEGIN; INSERT INTO orders(name) VALUES ('committed'); END;");
  assert.equal(committed.value.transaction_script, 'commit');
  assert.equal(await currentRows(), '3');

  await setTabReadOnly(page, true);
  await execute(Array.from({ length: 105 }, (_, i) => `SELECT ${i + 1};`).join('\n'));
  assert.equal(await firstCell.innerText(), '105');
  await page.locator('#messageTab').click();
  assert.equal(await summary.count(), 100);
  await page.locator('#summaryPager').getByText('下一页').click();
  assert.equal(await summary.count(), 5);
  assert.equal(await summary.first().locator('td').first().innerText(), '101');
}
