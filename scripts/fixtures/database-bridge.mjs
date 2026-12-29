// Run after npm run build:frontend. The renderer sends actual invoke payloads
// through a private pipe to the test binary. Only native save dialogs are stubbed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { revealObject } from '../playwright-import.mjs';

const dist = fileURLToPath(new URL('../../dist', import.meta.url));

export async function exerciseDatabase(browser, { test, engine, connectionId, database, setup, verify, flow }) {
  const sqlite = engine === 'SQLite';
  const origin = sqlite ? 'http://sqlite.test' : 'http://mysql.test';
  const child = spawn('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--bin', 'db-studio',
    test, '--', '--exact', '--ignored', '--nocapture'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const stopped = once(child, 'close');
  const waiting = new Map();
  const ready = new Promise((resolve, reject) => waiting.set(0, { resolve, reject }));
  child.once('close', code => {
    for (const { reject } of waiting.values()) reject(new Error(`${engine} test process exited (${code})`));
    waiting.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const prefix = sqlite ? 'KEYBAY_SQLITE ' : 'KEYBAY_MYSQL ';
    const offset = line.indexOf(prefix);
    if (offset < 0) return;
    const reply = JSON.parse(line.slice(offset + prefix.length));
    const id = reply.ready ? 0 : reply.id;
    waiting.get(id)?.resolve(reply);
    waiting.delete(id);
  });
  let sequence = 0;
  const calls = [], saved = [], errors = [];
  function invoke(command, args = {}) {
    if (command === 'save_text_file' || command === 'save_binary_file') {
      saved.push(args);
      return { value: true };
    }
    const id = ++sequence;
    const promise = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    child.stdin.write(JSON.stringify({ command, args, id }) + '\n');
    return promise;
  }
  async function sql(statement, readOnly) {
    const { value, error } = await invoke(readOnly ? 'execute_query' : 'execute_mutation', {
      request: { sql: statement, connectionId, database, schema: database, readOnly, sqliteBatch: sqlite },
    });
    if (error) throw new Error(JSON.stringify(error));
    return value;
  }
  const query = text => sql(text, true);
  const run = text => sql(text, false);
  let page;
  try {
    await ready;
    await setup(run);
    page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const path = resolve(dist, decodeURIComponent(url.pathname.slice(1)) || 'index.html');
      if (url.origin !== origin || !path.startsWith(dist + sep)) return route.abort();
      return route.fulfill({ path });
    });
    await page.addInitScript(() => {
      window.__DB_STUDIO_FIXTURE__ = true;
      window.__TAURI__ = { core: { invoke: async (...args) => {
        const { value, error } = await window.__fixture(...args);
        if (error) throw error;
        return value;
      } } };
    });
    await page.exposeFunction('__fixture', async (command, args) => {
      const result = await invoke(command, args);
      calls.push({ command, args, ...result });
      return result;
    });
    await page.goto(origin + '/');
    await page.locator(`[data-connection-id="${connectionId}"]`).click();
    const tree = page.locator(`.tree-database[data-database="${database}"]`);
    await tree.locator('> summary [data-tree-toggle]').click();
    const openTable = async name => {
      const object = tree.locator(`[data-name="${name}"][data-kind=table] .object-main`);
      await object.waitFor({ state: 'attached' });
      await revealObject(object);
      await object.dblclick();
      await page.locator('#resultGrid [data-position="0"][data-column-index="0"]').waitFor();
    };
    await verify({ page, query, run, openTable, saved, calls });
    assert.deepEqual(errors, []);
    console.log(`PASS ${engine} ${flow} (renderer + Rust)`);
  } catch (err) {
    console.error('Last calls:', calls.slice(-5).map(({command,error}) => [command,error]), errors);
    if (page) console.error((await page.locator('body').innerText().catch(() => '')).slice(-800));
    throw err;
  } finally {
    await page?.close();
    child.stdin.end();
    const [code] = await stopped;
    if (code) throw new Error(`${engine} bridge failed (${code})`);
  }
}
