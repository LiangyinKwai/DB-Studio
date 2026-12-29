import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { editorText, setTabReadOnly } from '../playwright-import.mjs';

// Synchronize on server activity, not a sleep on the browser side. The
// observer is a separate connection to the same disposable database.
export async function checkPostgresStop({ page, editor, query, get, products, written }) {
  const run = page.locator('#runQuery');
  const stop = page.locator('#stopQuery');
  const message = page.locator('#queryMessage');
  const aiBefore = get('ai_request').length;
  async function interrupt(sql, command, keyboard = false) {
    await editor.fill(sql);
    await run.click();
    const deadline = Date.now() + 5000;
    while (true) {
      const { rows } = await query(`SELECT 1 FROM pg_catalog.pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
          AND wait_event = 'PgSleep' AND query LIKE '%pg_sleep(15)%' LIMIT 1`);
      if (rows.length) break;
      assert.ok(Date.now() < deadline, 'the current PostgreSQL query did not start');
      await delay(20);
    }
    assert.ok(await stop.isEnabled());
    const started = Date.now();
    if (keyboard) await stop.press('Enter');
    else await stop.click();
    await message.filter({hasText:'查询已取消'}).waitFor();
    assert.ok(Date.now() - started < 6000, 'Stop must interrupt the server before the sleep ends');
    assert.ok(await stop.isDisabled());
    assert.ok(await run.isEnabled());
    assert.equal(await editorText(editor), sql);
    const call = get(command).at(-1);
    // The command socket may report the interruption before the separate
    // control socket closes. Match both responses by the same query ID.
    const reply = () => get('cancel_query').find(c => c.args.queryId === call.args.request.queryId);
    const until = Date.now() + 3000;
    while (!reply() && Date.now() < until) await delay(10);
    assert.ok(reply()?.value, 'cancel must reach the matching query registration');
    return call.error;
  }
  await setTabReadOnly(page, true);
  assert.equal(await interrupt('SELECT pg_sleep(15);', 'execute_query'), '查询已取消');
  await setTabReadOnly(page, false);
  const batch = "UPDATE products SET name = '批次应撤销' WHERE id = 1; SELECT pg_sleep(15);";
  assert.equal(await interrupt(batch, 'execute_mutation', true), '查询已取消');
  assert.deepEqual(await products(), written);
  const script = [
    'BEGIN;', "UPDATE products SET name = '本次修改应撤销' WHERE id = 1;",
    'SELECT pg_sleep(15);', 'COMMIT;',
  ].join('\n');
  const error = await interrupt(script, 'execute_mutation');
  assert.equal(error.rollback, 'succeeded');
  assert.equal(error.statement.number, 3);
  assert.match(await message.textContent(), /回滚成功/);
  assert.deepEqual(await products(), written);

  // The same SQLSTATE can mean statement_timeout. Keep the native reason
  // visible without offering a spelling fix for an execution interruption.
  await editor.fill("SET statement_timeout = '60ms'; SELECT pg_sleep(3);");
  await run.click();
  await page.locator('#executionSummary .summary-failure').waitFor();
  const timedOut = get('execute_mutation').at(-1).error;
  assert.match(timedOut, /（57014）：服务器中止语句/);
  assert.ok(await page.locator('.kb-fix').isHidden());
  assert.equal(get('ai_request').length, aiBefore);
  await editor.fill('SELECT 761;');
  await run.click();
  await page.locator('#resultGrid [data-grid-cell]').filter({ hasText:'761' }).first().waitFor();
  assert.deepEqual(await products(), written);
  console.log('PASS Stop interrupted read, autocommit batch via Enter and transactional write, confirmed rollback, localized server timeout and subsequent execution');
}
