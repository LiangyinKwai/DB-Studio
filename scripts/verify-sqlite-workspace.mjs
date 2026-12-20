// Run after build:frontend with Node 22.19+ and Playwright. Only the Tauri bridge
// is simulated. SQLite executes the grid's actual SQL in a disposable database.
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium, revealObject, setTabReadOnly } from './playwright-import.mjs';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const profile = { id: 'sqlite-test', name: 'SQLite test', driver: 'sqlite', sqlitePath: ':memory:', database: 'main', host: '', port: 0, user: '' };
const definition = 'CREATE TABLE orders (tenant TEXT NOT NULL, id INTEGER NOT NULL, status TEXT, PRIMARY KEY (tenant, id) ON CONFLICT REPLACE)';
const table = {
  id: 'orders', name: 'orders', qualifiedName: 'main.orders', schema: 'main', kind: 'table',
  columns: [
    { name: 'tenant', dataType: 'TEXT', primaryKey: true, nullable: false },
    { name: 'id', dataType: 'INTEGER', primaryKey: true, nullable: false },
    { name: 'status', dataType: 'TEXT', nullable: true },
  ],
};
const nextPath = '/tmp/fixture-only-next.sqlite';
let db = new DatabaseSync(':memory:');
// Neighbours share one part of the key and the original value, so using only
// one key column or rounding the integer would update the wrong record.
db.exec(`${definition};
  INSERT INTO orders VALUES ('a', 9007199254740993, 'open'),
                            ('a', 9007199254740994, 'open'),
                            ('b', 9007199254740993, 'open');`);
const statuses = () => db.prepare('SELECT status FROM orders ORDER BY tenant, id').all().map(row => row.status);
const queries = [], transactions = [], writes = [], errors = [];
function invoke(command, args) {
  switch (command) {
    case 'list_connections': return [profile];
    case 'save_connection': {
      const saved = args.request.profile;
      assert.equal(saved.id, profile.id);
      assert.equal(saved.sqlitePath, nextPath);
      assert.equal(db.isTransaction, false);
      // The path exists only in the form. A second in-memory DB represents
      // the new file and has a different result for the same query.
      db.close();
      db = new DatabaseSync(':memory:');
      db.exec(`${definition}; INSERT INTO orders VALUES ('z', 1, 'other database');`);
      return Object.assign(profile, saved);
    }
    case 'connect_connection': return { connected: true, connectionId: profile.id };
    case 'list_databases':
    case 'list_schemas': return [{ name: 'main', current: true }];
    case 'get_query_context': return { database: 'main', defaultSchema: 'main', searchPath: ['main'] };
    case 'get_schema_objects': return [table];
    case 'get_object_details':
    case 'get_object_ddl_details': return { ...table, definition, indexes: [], constraints: [] };
    case 'begin_transaction':
    case 'rollback_transaction':
    case 'commit_transaction': {
      assert.equal(args.connectionId, profile.id);
      assert.equal(args.database, 'main');
      const action = command.split('_')[0];
      db.exec(action);
      transactions.push(action);
      return true;
    }
    case 'execute_query':
    case 'execute_mutation': {
      const request = args.request;
      assert.equal(request.connectionId, profile.id);
      assert.equal(request.database, 'main');
      assert.equal(request.schema, 'main');
      assert.equal(request.expectedTransaction, db.isTransaction);
      const write = command === 'execute_mutation';
      if (write) {
        assert.equal(request.readOnly, false);
        assert.match(request.sql, /^(?:INSERT OR ABORT INTO|UPDATE OR ABORT|DELETE FROM)\s+"main"\."orders"\s/i);
      } else {
        assert.match(request.sql, /^SELECT\s/i);
        queries.push(request);
      }
      const statement = db.prepare(request.sql);
      statement.setReadBigInts(true);
      const columns = statement.columns().map(column => column.name);
      if (write && columns.length) assert.deepEqual(request.expectedColumns, columns);
      const records = columns.length ? statement.all() : [];
      const count = columns.length ? records.length : Number(statement.run().changes);
      if (write) {
        assert.equal(count, request.expectedAffectedRows, request.sql);
        writes.push(request);
      }
      const sqliteTypes = records.map(record => Object.values(record).map(value => typeof value === 'bigint' ? 'i' : 't').join(''));
      const rows = records.map(record => Object.values(record).map(value => typeof value === 'bigint' ? String(value) : value));
      return { columns, rows, sqliteTypes, row_count: count, elapsed_ms: 1 };
    }
    default: throw new Error('Unexpected SQLite command ' + command);
  }
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.DB_STUDIO_CHROME });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = resolve(dist, decodeURIComponent(url.pathname.slice(1)) || 'index.html');
    if (url.origin !== 'http://sqlite.test' || !path.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path });
  });
  await page.addInitScript(() => {
    window.__DB_STUDIO_FIXTURE__ = true;
    window.__TAURI__ = { core: { invoke: (...args) => window.__fixture(...args) } };
  });
  await page.exposeFunction('__fixture', (command, args) => {
    try { return invoke(command, args); }
    catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed: orders.tenant, orders.id/.test(error.message)) throw error;
      // UI error handling can otherwise turn a failed assertion into a timeout.
      console.error(command, args, error);
      errors.push(error.message);
      throw error;
    }
  });
  await page.goto('http://sqlite.test/');
  await page.locator('[data-connection-id="sqlite-test"]').click();
  await page.locator('.tree-database[data-database="main"] > summary [data-tree-toggle]').click();
  const orders = page.locator('[data-object-id="orders"] .object-main');
  await revealObject(orders);
  await orders.dblclick();

  const status = page.locator('#resultGrid [data-position="0"][data-column-index="2"]');
  const begin = page.locator('#beginTransaction');
  async function checkLocked() {
    await status.waitFor();
    assert.ok(await begin.isHidden() && await begin.isDisabled());
    assert.ok(await page.locator('#saveTableChanges').isDisabled());
    assert.ok(await page.locator('#newRow').isHidden());
    assert.ok(await page.locator('#deleteRows').isHidden());
    await status.click({ button: 'right' });
    await page.locator('[data-cell-action="inspect"]').click();
    await page.locator('#cellModal').waitFor();
    assert.ok(!await page.locator('#cellValue').isEditable());
    assert.ok(await page.locator('#saveCell').isHidden());
    await page.locator('#closeCell').click();
  }
  async function saveStatus(value) {
    const before = writes.length;
    await status.dblclick();
    await page.locator('.db-grid-edit-input').fill(value);
    await page.locator('#saveTableChanges').click();
    await page.locator('#saveTableChanges:disabled').waitFor();
    assert.equal(writes.length, before + 1);
    assert.match(writes.at(-1).sql, /\bRETURNING\s+\*\s*;?\s*$/i);
    assert.equal(await status.innerText(), value);
    assert.deepEqual(statuses(), [value, 'open', 'open']);
  }
  async function transaction(action) {
    await page.locator(`#${action}Transaction`).click();
    const active = action === 'begin';
    await page.locator(`#transactionState[data-active="${active}"]`).waitFor();
    assert.equal(db.isTransaction, active);
    assert.equal(transactions.at(-1), action);
    assert.equal(await begin.isVisible(), !active);
    assert.equal(await page.locator('#commitTransaction').isVisible(), active);
    assert.equal(await page.locator('#rollbackTransaction').isVisible(), active);
  }
  const field = name => page.locator(`[data-mutation-column="${name}"]`);
  async function submitRows(operation, expectedStatuses) {
    const before = writes.length, reads = queries.length;
    await page.locator('#applyMutation').click();
    if (operation === 'DELETE') await page.locator('#confirmActionAccept').click();
    await page.locator('#mutationModal').waitFor({ state: 'hidden' });
    await page.waitForFunction(expected => {
      const cells = [...document.querySelectorAll('#resultGrid [data-column-index="2"][data-position]')];
      return cells.length === expected.length && cells.every((cell, i) => cell.innerText === expected[i]);
    }, expectedStatuses);
    assert.equal(writes.length, before + 1);
    assert.ok(writes.at(-1).sql.startsWith(operation));
    assert.equal(writes.at(-1).expectedAffectedRows, operation === 'DELETE' ? 2 : 1);
    assert.ok(queries.length > reads && queries.at(-1).expectedTransaction, operation + ' should refresh inside the transaction');
    assert.deepEqual(statuses(), expectedStatuses);
  }

  await checkLocked();
  assert.equal(queries[0].readOnly, true);
  assert.equal(writes.length, 0);
  await setTabReadOnly(page, false);
  await transaction('begin');
  await saveStatus("didn't ship");
  await transaction('rollback');
  await status.waitFor({ state: 'hidden' });
  assert.deepEqual(statuses(), ['open', 'open', 'open']);
  await page.locator('#refreshTableData').click();
  await status.waitFor();
  assert.equal(await status.innerText(), 'open');

  await transaction('begin');
  await saveStatus("O'Brien 已签收");
  await transaction('commit');
  const reads = queries.length;
  await page.locator('#refreshTableData').click();
  await page.locator('#refreshTableData:enabled').waitFor();
  assert.ok(queries.length > reads);
  assert.equal(await status.innerText(), "O'Brien 已签收");
  const committed = ["O'Brien 已签收", 'open', 'open'];
  assert.deepEqual(statuses(), committed);

  await transaction('begin');
  await page.locator('#newRow').click();
  // A conflicting key must leave the original record and this transaction intact,
  // even though this table's default conflict policy would silently replace it.
  await field('tenant').fill('a');
  await field('id').fill('9007199254740993');
  await field('status').fill('duplicate');
  await page.locator('#applyMutation').click();
  await page.locator('#mutationFeedback.error').filter({ hasText: 'UNIQUE constraint failed' }).waitFor();
  assert.ok(db.isTransaction);
  assert.deepEqual(statuses(), committed);
  await field('tenant').fill('c');
  await field('id').fill('9007199254740995');
  await field('status').fill('added');
  await submitRows('INSERT', [...committed, 'added']);
  await page.locator('[data-select-row="3"]').click();
  await page.locator('#editRow').click();
  assert.equal(await field('id').inputValue(), '9007199254740995');
  await field('id').fill('9007199254740997');
  await field('status').fill('edited');
  await submitRows('UPDATE', [...committed, 'edited']);
  assert.equal(await page.locator('#resultGrid [data-position="3"][data-column-index="1"]').innerText(), '9007199254740997');
  await page.locator('[data-select-row="1"]').click();
  await page.locator('[data-select-row="3"]').click({ modifiers: ['Meta'] });
  await page.locator('#deleteRows').click();
  await submitRows('DELETE', [committed[0], 'open']);
  await transaction('rollback');
  await status.waitFor({ state: 'hidden' });
  await page.locator('#refreshTableData').click();
  await page.locator('[data-select-row="2"]').waitFor();
  assert.deepEqual(statuses(), committed);
  await setTabReadOnly(page, true);
  await checkLocked();

  // SQL commands and toolbar buttons must share one connection-level transaction.
  // A read-only tab may observe pending edits but cannot start a transaction.
  const tabId = () => page.locator('.query-tab.active').getAttribute('data-tab-id');
  const switchTo = id => page.locator(`.query-tab[data-tab-id="${id}"] .tab-select`).click();
  async function runSql(sql) {
    await page.locator('#sqlEditor .cm-content').fill(sql);
    await page.locator('#runQuery').click();
  }
  async function switchFile(blockedBy) {
    await page.locator('#connectionList [data-edit-id="sqlite-test"]').click();
    await page.locator('#sqliteFile').fill(nextPath);
    await page.locator('#saveConnection').click();
    if (blockedBy) {
      await page.locator('#connectionFeedback').filter({ hasText: blockedBy }).waitFor();
      assert.equal(profile.sqlitePath, ':memory:');
      await page.locator('#cancelConnection').click();
    }
    await page.locator('#connectionModal').waitFor({ state: 'hidden' });
  }
  const grid = await tabId();
  await page.locator('#openTableSql').click();
  const reader = await tabId();
  await runSql('BEGIN;');
  await page.locator('#toast').filter({ hasText: '只读' }).waitFor();
  assert.equal(db.isTransaction, false);

  await switchTo(grid);
  await setTabReadOnly(page, false);
  await page.locator('#openTableSql').click();
  const writer = await tabId();
  await setTabReadOnly(page, false);
  await runSql('BEGIN TRANSACTION;');
  await page.locator('#transactionState[data-active="true"]').waitFor();
  await switchFile('事务');
  await switchTo(grid);
  await page.locator('#transactionState[data-active="true"]').waitFor();
  await saveStatus('pending');
  await switchTo(reader);
  const select = 'SELECT * FROM "main"."orders" ORDER BY tenant, id;';
  await runSql(select);
  await status.filter({ hasText: 'pending' }).waitFor();
  assert.equal(queries.at(-1).readOnly, true);
  assert.equal(queries.at(-1).expectedTransaction, true);
  await switchTo(writer);
  await runSql('ROLLBACK;');
  await page.locator('#transactionState[data-active="false"]').waitFor();
  await switchTo(reader);
  await status.waitFor({ state: 'hidden' });
  await runSql(select);
  await status.filter({ hasText: committed[0] }).waitFor();
  assert.equal(queries.at(-1).expectedTransaction, false);
  assert.deepEqual(statuses(), committed);
  assert.deepEqual(transactions, ['begin', 'rollback', 'begin', 'commit', 'begin', 'rollback', 'begin', 'rollback']);

  // A file change must not silently discard pending edits, or carry the old
  // grid and its write permissions over to another database with the same schema.
  await switchTo(writer);
  const draft = "SELECT * FROM orders WHERE status = 'draft';";
  await page.locator('#sqlEditor .cm-content').fill(draft);
  await switchTo(grid);
  await page.locator('#refreshTableData').click();
  await status.filter({ hasText: committed[0] }).dblclick();
  await page.locator('.db-grid-edit-input').fill('unsaved');
  await switchFile('单元格修改');
  await page.locator('#discardTableChanges').click();
  assert.equal(await status.innerText(), committed[0]);
  await switchFile();
  assert.equal(profile.sqlitePath, nextPath);
  for (const id of [grid, reader, writer]) {
    await switchTo(id);
    await page.locator('#resultGrid [data-grid-cell]').first().waitFor({ state: 'hidden' });
    assert.ok(await begin.isHidden());
    await page.locator('.query-tab.active .tab-select').click({ button: 'right' });
    assert.equal(await page.locator('#tabReadOnly').getAttribute('aria-checked'), 'true');
    await page.keyboard.press('Escape');
  }
  assert.equal(await page.locator('#sqlEditor .cm-content').innerText(), draft);
  await switchTo(grid);
  await page.locator('#refreshTableData').click();
  await status.filter({ hasText: 'other database' }).waitFor();
  assert.equal(queries.at(-1).readOnly, true);
  assert.equal(writes.length, 6);
  assert.deepEqual(errors, []);
  console.log('SQLite workspace passed: read-only, composite key cells, row insert/edit/delete, cross-tab SQL, rollback, commit, refresh and file switching');
} finally {
  await browser.close();
  db.close();
}
