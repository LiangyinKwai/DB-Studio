import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export function modelListFixture(token) {
  const gets = [];
  let mode = 'normal', waiting = false, stopped = false;
  function respond(req, res, raw) {
    gets.push({ path:req.url, raw, auth:req.headers.authorization });
    if (mode === 'redirect') { res.writeHead(307, { Location:'/other' }); res.end(); return; }
    if (mode === 'auth') { res.writeHead(401); res.end('bad key: ' + token); return; }
    if (mode === 'unsupported') { res.writeHead(404); res.end('unavailable'); return; }
    if (mode === 'slow') {
      waiting = true;
      res.once('close', () => { stopped = true; });
      return;
    }
    res.writeHead(200, { 'content-type':'application/json' });
    if (mode === 'oversized') { res.end('x'.repeat(512 * 1024 + 1)); return; }
    if (mode === 'empty') { res.end('{"data":[]}'); return; }
    const names = ['local/小模型', 'keybay-test-lite', 'keybay-test', 'keybay-test', 'bad\nid',
      '<b>fixture</b>', token, ...Array.from({ length:520 }, (_, n) => `custom/model-${n}`)];
    res.end(JSON.stringify({ data:names.map(id => ({ id, owner:'private-owner', unrelated:token })) }));
  }
  async function check({ page, settings, endpoint, inspectLayout }) {
    const field = settings.locator('[data-model]');
    const open = settings.locator('[data-choose-model]');
    const picker = page.locator('.kb-model-picker');
    const read = picker.locator('[data-read]');
    const feedback = picker.locator('[data-result]');
    const use = picker.locator('[data-use-model]');
    assert.equal(gets.length, 0);
    await field.fill('');
    await open.click();
    await picker.waitFor();
    assert.equal(await picker.locator('code').textContent(), endpoint + '/models');
    assert.match(await picker.innerText(), /使用本次填写的密钥/);
    assert.ok(!(await picker.innerText()).includes(token));
    assert.equal(gets.length, 0, 'request requires explicit approval');
    await inspectLayout('.kb-model-picker', 'model-request');
    let expected = 0;
    for (const [response, text] of [
      ['redirect','重定向'], ['auth','401'], ['unsupported','手动填写'], ['oversized','512 KiB'], ['empty','未找到可选模型'],
    ]) {
      mode = response;
      await read.click();
      await feedback.filter({ hasText:text }).waitFor();
      assert.equal(gets.length, ++expected);
      assert.ok(!(await picker.innerText()).includes(token));
    }
    mode = 'slow';
    await read.click();
    await feedback.filter({ hasText:'正在读取' }).waitFor();
    for (let i = 0; i < 200 && !waiting; i++) await delay(25);
    assert.ok(waiting);
    await page.keyboard.press('Escape');
    await picker.waitFor({ state:'detached' });
    for (let i = 0; i < 200 && !stopped; i++) await delay(25);
    assert.ok(stopped, 'the HTTP request must actually close');
    assert.equal(await field.inputValue(), '');
    mode = 'normal';
    const size = page.viewportSize();
    await page.setViewportSize({ width:1060, height:680 });
    await open.click();
    await read.click();
    const search = picker.getByRole('combobox');
    await search.waitFor();
    const options = picker.getByRole('option');
    assert.equal(await options.count(), 512);
    assert.equal(await picker.locator('[role=option] b').count(), 0);
    assert.doesNotMatch(await picker.innerText(), /fixture-secret|private-owner/);
    assert.ok(await picker.locator('[data-limited]').isVisible());
    await inspectLayout('.kb-model-picker', 'model-picker');
    await search.fill('no-match-at-all');
    assert.ok(await use.isDisabled());
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    assert.equal(await options.count(), 512);
    const first = await options.first().getAttribute('id');
    await search.press('PageDown');
    assert.notEqual(await search.getAttribute('aria-activedescendant'), first);
    await search.press('PageUp');
    assert.equal(await search.getAttribute('aria-activedescendant'), first);
    await search.fill('KEYBAY-TEST');
    assert.equal(await options.count(), 2);
    await search.press('ArrowDown');
    assert.equal(await picker.locator('[aria-selected=true] bdi').textContent(), 'keybay-test');
    await search.press('Enter');
    await picker.waitFor({ state:'detached' });
    assert.equal(await field.inputValue(), 'keybay-test');
    assert.equal(gets.length, expected + 2);
    assert.ok(gets.every(req => req.path === '/v1/models' && !req.raw && req.auth === 'Bearer ' + token));
    await page.setViewportSize(size);
    console.log('PASS model list consent, no prompt, no redirect, bounded results, cancellation and keyboard selection');
  }
  return { respond, check };
}
