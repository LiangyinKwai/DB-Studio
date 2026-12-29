// Exercise macOS module workers with the release assets, tauri:// origin and
// actual app CSP. No connection profile, model, browser install or user files.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ExcelJS from 'exceljs';

if (process.platform !== 'darwin') throw Error('This test requires macOS with Swift and WebKit.');
const root = fileURLToPath(new URL('../', import.meta.url));
const { app } = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const book = new ExcelJS.Workbook();
const sheet = book.addWorksheet('Data');
sheet.addRow(['id', 'amount']);
for (let id = 1; id <= 10000; id++) sheet.addRow([id, { formula:'1-1', result:0 }]);
const xlsx = Buffer.from(await book.xlsx.writeBuffer()).toString('base64');

// Bundled below, runs entirely inside a non-persistent WKWebView.
async function verify(readImportFile, runLocalTask, base64) {
  const events = [];
  const report = text => window.webkit.messageHandlers.report.postMessage(text);
  window.Worker = class extends window.Worker {
    constructor(url, options) {
      super(url, options);
      events.push('opened');
      this.addEventListener('message', ({ data }) => events.push(data.ready ? 'ready' : data.error ? 'error' : 'result'));
      this.addEventListener('error', event => events.push(event.message));
    }
    terminate() { events.push('closed'); super.terminate(); }
  };
  try {
    const read = (file, format) => readImportFile(file, { format }, new AbortController().signal);
    const csv = new File(['id,note\n9,本机', ' '.repeat(270000)], 'data.csv');
    const text = await read(csv, 'csv');
    if (text.rows[0][0] !== '9' || text.rows[0][1].trim() !== '本机') throw Error('CSV contents');
    const bytes = Uint8Array.from(atob(base64), x => x.charCodeAt(0));
    const excel = await read(new File([bytes], 'data.xlsx'), 'xlsx');
    if (excel.rows.length !== 10000 || excel.rows.at(-1)[1] !== 0) throw Error('XLSX contents');
    const format = (text, language, signal) => runLocalTask('sql-format-worker.js',
      { text, options:{ language, keywordCase:'upper', tabWidth:2 } }, signal, 'interrupted', 'failed');
    const sql = Array.from({ length:350 }, (_, id) => 'select amount from orders where id = ' + id + ';').join('\n');
    for (const language of ['postgresql', 'mysql', 'sqlite']) {
      const result = await format(sql, language, new AbortController().signal);
      if (result?.split('SELECT').length !== 351 || !result.includes('id = 349')) throw Error('incomplete ' + language);
    }
    const controller = new AbortController();
    const pending = format(sql, 'postgresql', controller.signal);
    controller.abort();
    try {
      await pending;
      throw Error('cancel not observed');
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
    for (const [expected, count] of [['result', 5], ['closed', 6], ['opened', 6]]) {
      if (events.filter(value => value === expected).length !== count) throw Error('worker events ' + expected);
    }

    // Some embedded engines accept construction but emit neither ready nor error.
    let closed = false;
    window.Worker = class {
      postMessage() { throw Error('unexpected dispatch'); }
      terminate() { closed = true; }
    };
    const recovered = await read(csv, 'csv');
    if (!closed || recovered.rows[0][0] !== '9') throw Error('startup timeout fallback');
    report('PASS WKWebView CSV, 10k XLSX, three SQL dialects, abort, worker cleanup and startup fallback');
  } catch (error) {
    report('FAIL ' + error + ' [' + events.join(', ') + ']');
  }
}

const dir = mkdtempSync(join(tmpdir(), 'keybay-workers-'));
try {
  const probe = join(dir, 'probe.js');
  await build({
    stdin: { resolveDir:root, contents:`
      import { readImportFile } from './src/import-reader.js';
      import { runLocalTask } from './src/local-worker.js';
      (${verify.toString()})(readImportFile, runLocalTask, ${JSON.stringify(xlsx)});
    ` },
    bundle:true, platform:'browser', format:'esm', minify:true, target:'es2022', outfile:probe,
  });
  execFileSync('swift', ['scripts/fixtures/worker-webview.swift', probe, app.security.csp], {
    cwd:root, stdio:'inherit', timeout:120000,
  });
} finally {
  rmSync(dir, { recursive:true, force:true });
}
