import assert from 'node:assert/strict';
import { format } from 'sql-formatter';
import { editorText, waitForEditorDraft } from '../playwright-import.mjs';

const formatted = text => format(text, { language:'postgresql', keywordCase:'upper', tabWidth:2 });

export async function checkSqlFormatting(page) {
  const editor = page.locator('#sqlEditor .cm-content');
  const button = page.locator('#formatQuery');
  const idle = () => page.locator('#formatQuery[aria-busy="false"]').waitFor();
  const draft = 'select id,name from products where id = 808';
  // Hold only the first on-demand module request. A late import must not
  // replace edits made while it was loading.
  const chunks = /\/src\/chunks\/[^/]+\.js$/;
  let release;
  const pause = new Promise(done => { release = done; });
  await page.route(chunks, async route => { await pause; await route.continue(); }, { times:1 });
  try {
    await editor.fill('select 1');
    const delayed = page.waitForRequest(chunks);
    await button.click();
    await delayed;
    await editor.fill(draft);
    await idle();
  } finally {
    release();
  }
  await page.waitForLoadState('networkidle');
  assert.equal(await editorText(editor), draft);
  await button.click();
  await idle();
  assert.equal(await editorText(editor),formatted(draft));
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await waitForEditorDraft(page,draft);

  await page.evaluate(() => {
    const stats = window.formatChecks = { mode:'hold', started:0, terminated:0 };
    window.Worker = class extends window.Worker {
      constructor(url, options) {
        if (stats.mode === 'unsupported') throw new DOMException('No module workers','SecurityError');
        super(url,options);
      }
      postMessage(...args) {
        stats.started++;
        if (stats.mode !== 'hold') super.postMessage(...args);
      }
      terminate() { stats.terminated++; super.terminate(); }
    };
  });
  const long = `/* ${('本机 SQL ').repeat(640)} */ select 1 as n, '🌏' as note`;
  await editor.fill(long);
  await button.click();
  await page.waitForFunction(() => window.formatChecks.started === 1);
  assert.equal(await button.innerText(),'停止格式化');
  await button.click();
  await idle();
  // CodeMirror virtualizes long lines horizontally. The persisted draft
  // holds the entire document even when only its suffix is in the DOM.
  await waitForEditorDraft(page,long);
  await button.click();
  await page.waitForFunction(() => window.formatChecks.started === 2);
  await page.locator('#addQueryTab').click();
  await page.waitForFunction(() => window.formatChecks.terminated === 2);
  await idle();
  await editor.fill('select 42');
  await page.locator('.query-tab .tab-select').filter({hasText:'source.sql'}).click();
  await waitForEditorDraft(page,long);
  for (const mode of ['regular','unsupported']) {
    await page.evaluate(mode => { window.formatChecks.mode = mode; }, mode);
    await button.click();
    await idle();
    await waitForEditorDraft(page,formatted(long));
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await waitForEditorDraft(page,long);
  }
  assert.deepEqual(await page.evaluate(() => window.formatChecks),
    {mode:'unsupported',started:3,terminated:3});
  console.log('PASS deferred SQL formatting, stale edits, cancellation, tab switch, worker, local fallback and single undo');
}
