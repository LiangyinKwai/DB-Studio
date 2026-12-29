// Run after npm run build:frontend. The renderer sends actual invoke payloads
// through a private pipe to the test binary. Only native save dialogs are stubbed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { revealObject } from '../playwright-import.mjs';

// A real confirmation-expiry test spans two ten-minute windows. Serve one
// immutable local build throughout, even if the developer rebuilds dist
// before a deferred editor or import module is requested.
const dist = fileURLToPath(new URL('../../dist', import.meta.url));
const types = {
  '.html':'text/html; charset=utf-8', '.css':'text/css', '.js':'application/javascript',
  '.svg':'image/svg+xml', '.png':'image/png',
};
const assets = new Map();
for (const file of readdirSync(dist, { recursive:true })) {
  const contentType = types[extname(file)];
  if (contentType) assets.set(resolve(dist, file), { contentType, body:readFileSync(resolve(dist, file)) });
}

export async function exerciseDatabase(browser, { test, engine, connectionId, database, schema = database, setup, verify, flow }) {
  const sqlite = engine === 'SQLite';
  const pg = engine === 'postgres';
  const origin = sqlite ? 'http://sqlite.test' : pg ? 'http://postgres.test' : 'http://mysql.test';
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
    const prefix = sqlite ? 'KEYBAY_SQLITE ' : pg ? 'KEYBAY_POSTGRES ' : 'KEYBAY_MYSQL ';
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
      request: { sql: statement, connectionId, database, schema, readOnly, sqliteBatch: sqlite },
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
      // WebKit reads a File cloned to a dedicated worker via a same-origin
      // blob URL. Let the renderer resolve that handle locally.
      if (url.protocol === 'blob:' && url.origin === origin) return route.continue();
      const path = resolve(dist, decodeURIComponent(url.pathname.slice(1)) || 'index.html');
      const asset = assets.get(path);
      if (url.origin !== origin || !asset) return route.abort();
      return route.fulfill(asset);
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
    const group = pg ? tree.locator(`.tree-schema[data-schema="${schema}"]`) : tree;
    if (pg) await group.locator('> summary [data-tree-toggle]').click();
    const openTable = async (name, { empty = false } = {}) => {
      const object = group.locator(`[data-name="${name}"][data-kind=table] .object-main`);
      await object.waitFor({ state: 'attached' });
      await revealObject(object);
      await object.dblclick();
      if (empty) {
        await page.locator('#resultGrid .db-grid-empty-title').filter({ hasText:'查询完成，暂无记录' }).waitFor();
      } else {
        await page.locator('#resultGrid [data-position="0"][data-column-index="0"]').waitFor();
      }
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
