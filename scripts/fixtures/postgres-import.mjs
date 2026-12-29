import assert from 'node:assert/strict';
import { correctActive } from './import-corrections.mjs';
import { chooseAppSelect } from '../app-select-driver.mjs';

// Exercise a local error on the last record, including a multi-line field.
// The optional full-size run goes through COPY, confirmation and real INSERT.
export async function checkPostgresImport({ page, dialog, load, scope, launch, layout, query }) {
  const malformed = [
    { invoice: 'invalid UUID', created_at: null },
    { created_at: '2026-02-29 02:00:00+08' },
    { amounts: ['1.125', 'bad number'] },
    { status: '收货中' },
    { labels: ['完整记录'] },
    { status: '收货中' },
    { status: '收货中' },
  ];
  await load('json', JSON.stringify(malformed));
  await scope(dialog.locator('[data-inspect]'), 'typed_events');
  const checked = await launch('inspect');
  assert.equal(checked.direct, 1);
  assert.deepEqual(checked.issues.map(({row, code, columns}) => [row, code, columns]), [
    [1, '22P02', ['invoice']], [2, '22008', ['created_at']], [3, '22P02', ['amounts']], [4, '22P02', ['status']],
    [6, '22P02', ['status']], [7, '22P02', ['status']],
  ]);
  await dialog.locator('[data-record="2"]').waitFor();
  await page.waitForFunction(() => {
    const dialog = document.querySelector('.data-import-dialog');
    const notice = dialog?.querySelector('[data-sequence]:not([hidden])');
    return notice && notice.getBoundingClientRect().bottom <= dialog.querySelector('.kb-footer').getBoundingClientRect().top;
  });
  await layout(dialog, 'conversions');
  await dialog.locator('[data-record="2"]').click();
  assert.equal(await dialog.locator('.kb-conflict-cell').innerText(), malformed[1].created_at);
  assert.ok(await dialog.locator('[data-apply]').isDisabled());
  await correctActive(page, dialog, '2024-02-29 02:00:00+08');
  const previous = dialog.locator('.kb-stale-issues');
  assert.match(await previous.innerText(), /6 条待复查/);
  assert.ok(await previous.locator('[data-download]').isHidden());
  await previous.locator('[data-record="1"]').click();
  await correctActive(page, dialog, '4489b0e2-c2fc-4d2a-9513-336cf036fa12');
  await previous.locator('[data-record="3"]').click();
  await correctActive(page, dialog, '["1.125", "2.125"]');
  assert.ok(await dialog.locator('[data-apply]').isDisabled());
  await previous.locator('[data-record="4"]').click();
  const edit = page.locator('.kb-edit-value');
  await dialog.locator('[data-edit-cell]').click();
  const select = edit.locator('[data-enum] select');
  const help = edit.locator('[data-mode-help]');
  assert.match(await help.innerText(), /不匹配/);
  assert.deepEqual(checked.enumChoices[0].labels, ['待处理','已入库',"O'Reilly",'NULL','',' 收货中 ']);
  const repeated = edit.locator('[data-repeat]');
  const together = repeated.locator('input');
  assert.ok(await repeated.isHidden());
  await chooseAppSelect(select, '4');
  assert.equal(await edit.locator('[data-value]').inputValue(), '');
  assert.ok(await repeated.isVisible());
  assert.ok(!(await together.isChecked()));
  await together.check();
  assert.ok(await edit.locator('[name=mode][value=value]').isChecked());
  await chooseAppSelect(select, '3');
  assert.ok(!(await together.isChecked()), 'a different value needs a fresh scope confirmation');
  assert.equal(await edit.locator('[data-value]').inputValue(), 'NULL');
  assert.match(await help.innerText(), /枚举文本/);
  assert.ok(await edit.locator('[name=mode][value=value]').isChecked());
  await chooseAppSelect(select, '5');
  assert.equal(await edit.locator('[data-value]').inputValue(), ' 收货中 ');
  assert.match(await help.innerText(), /原样保留/);
  assert.match(await repeated.innerText(), /第 6、7 条/);
  await together.check();
  assert.equal(await edit.locator('[data-save]').textContent(), '修正 3 条');
  await layout(edit, 'enum-choice');
  await edit.locator('[data-save]').click();
  const undo = dialog.locator('[data-undo-cell]'), redo = dialog.locator('[data-redo-cell]');
  assert.equal(await dialog.locator('.kb-edited-cell').count(), 6);
  assert.match(await undo.getAttribute('title'), /3 条/);
  await undo.click();
  assert.equal(await dialog.locator('.kb-edited-cell').count(), 3);
  assert.match(await redo.getAttribute('title'), /3 条/);
  await redo.click();
  assert.equal(await dialog.locator('.kb-edited-cell').count(), 6);
  assert.equal(await dialog.locator('.kb-edited-cell').filter({ hasText:'收货中' }).count(), 3);
  assert.equal(await dialog.locator('.kb-edited-cell').last().textContent(), '" 收货中 "');
  await layout(dialog, 'recheck');
  await scope(dialog.locator('[data-trial]'), 'typed_events');
  const fixed = await launch('import');
  assert.equal(fixed.direct, malformed.length);
  assert.ok(fixed.ticket);
  assert.ok(await previous.isHidden());
  assert.ok(await dialog.locator('[data-apply]').isEnabled());
  await undo.click();
  assert.equal(await dialog.locator('.kb-edited-cell').count(), 3);
  assert.ok(await dialog.locator('[data-apply]').isDisabled());
  await dialog.locator('[data-close]').last().click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual((await query('SELECT last_value FROM typed_events_id_seq')).rows, [['2']]);

  const large = process.env.KEYBAY_TEST_PG_LARGE === '1';
  const count = large ? 10000 : 37;
  const records = Array.from({ length: count }, (_, i) => ({
    labels: ['分组,' + i, null, '批次\n' + i], amounts: [i + 1, '0.0001'],
    bytes: i === count - 1 ? '0x00f' : '0xab cd', flag: i % 2 === 0,
    raw: { position: i + 1, notes: '本地测试 🌏' },
  }));
  const file = JSON.stringify(records);
  const started = performance.now();
  await load('json', file);
  const jump = dialog.locator('[data-jump-error]');
  await jump.waitFor();
  const opened = Math.round(performance.now() - started);
  const apply = dialog.locator('[data-apply]');
  const trial = dialog.locator('[data-trial]');
  assert.ok(await apply.isDisabled() && await trial.isDisabled());
  assert.match(await dialog.locator('.data-import-feedback').innerText(), /bytes.*十六进制/);
  assert.equal(await dialog.locator('.data-import-preview tbody tr').count(), 10);
  await jump.focus();
  await page.keyboard.press('Enter');
  await dialog.locator('.kb-selected-record:focus').waitFor();
  assert.equal(await dialog.locator('.kb-selected-record .kb-num').innerText(), String(count));
  assert.equal(await dialog.locator('.kb-conflict-cell').innerText(), '0x00f');
  await layout(dialog, 'local-error');
  const corrected = performance.now();
  await chooseAppSelect(dialog.locator('[data-source-column="2"]'), '');
  await jump.waitFor({ state: 'hidden' });
  assert.equal(await dialog.locator('.kb-conflict-cell').count(), 0);
  assert.ok(await apply.isEnabled() && await trial.isEnabled());
  if (!large) {
    await dialog.locator('[data-close]').last().click();
    return;
  }
  const remapped = Math.round(performance.now() - corrected);
  await chooseAppSelect(dialog.locator('[data-source-column="2"]'), 'bytes');
  await jump.click();
  await correctActive(page, dialog, '0x00ff');
  assert.ok(await apply.isDisabled());
  assert.equal(await dialog.locator('.kb-edited-cell').textContent(), '0x00ff');
  assert.match(await dialog.locator('.data-import-sql pre').textContent(), /省略后续内容/);
  await scope(trial, 'typed_events');
  const verified = await launch('import');
  assert.equal(verified.direct, count);
  assert.equal(verified.insertSample.rows.length, 5);
  assert.equal(verified.insertSample.rows[0][0], '3');
  assert.deepEqual(verified.insertSample.rows[0][3], { binaryBytes:2 });
  assert.equal((await query('SELECT count(*) FROM typed_events')).rows[0][0], '2');
  await apply.click();
  await dialog.waitFor({ state: 'detached' });
  const output = await query(`SELECT count(*), count(bytes), max((raw->>'position')::int),
    count(*) FILTER (WHERE labels[2] IS NULL AND amounts[2] = 0.0001)
    FROM typed_events WHERE id > 2`);
  assert.deepEqual(output.rows[0], ['10000', '10000', '10000', '10000']);
  assert.deepEqual((await query(`SELECT labels[3], raw->>'notes', encode(bytes,'hex') FROM typed_events ORDER BY id DESC LIMIT 1`)).rows,
    [['批次\n9999', '本地测试 🌏', '00ff']]);
  console.log(`PG_LARGE rows=${count} bytes=${Buffer.byteLength(file)} open_ms=${opened} remap_ms=${remapped} preview_ms=${verified.elapsedMs}`);
}

// Reading a virtual field can fail after a valid INSERT and COMMIT.
export async function checkVirtualSample({ page, dialog, load, scope, launch, layout, query }) {
  const warning = dialog.locator('[data-sample-warning]');
  const sample = dialog.locator('.kb-insert-sample');
  const trial = dialog.locator('[data-trial]');
  await load('json', '[{"divisor":0}]');
  await scope(trial, 'virtual_rates');
  const insert = await launch('import');
  assert.equal(insert.direct, 1);
  assert.equal(insert.insertSample, null);
  await warning.waitFor();
  assert.match(await warning.innerText(), /未能读取新增样例/);
  assert.ok(await sample.isHidden());
  await layout(dialog, 'sample-warning');
  await dialog.locator('.data-import-preview tbody td').last().click();
  await correctActive(page, dialog, '3');
  assert.ok(await warning.isHidden());
  assert.ok(await dialog.locator('[data-apply]').isDisabled());
  await scope(trial, 'virtual_rates');
  const checked = await launch('import');
  assert.deepEqual(checked.insertSample.rows, [['2', '3', '4']]);
  await sample.waitFor();
  assert.ok(await warning.isHidden());
  await dialog.locator('[data-close]').last().click();
  await dialog.waitFor({ state:'detached' });
  assert.deepEqual((await query('SELECT id, rate FROM virtual_rates')).rows, [['1','12']]);
  console.log('PASS virtual generated columns, optional read failure and subsequent corrected sample');
}

export async function checkTimeReview({ page, dialog, load, scope, launch, layout, query, get }) {
  const name = 'booking_times';
  const example = {
    wall:'2026-03-31T23:59:59.9999-04:00', occurred_at:'2026-01-02 02:36:06',
    scheduled:'03/04/2026', local_clock:'14:10:39.9+08:00',
  };
  await load('json', JSON.stringify(Array.from({length:27}, () => example)));
  const review = page.locator('.kb-times'), trial = dialog.locator('[data-trial]');
  const notice = dialog.locator('[data-time-risk]');
  const open = notice.getByRole('button', { name:'核对时间' });
  const apply = dialog.locator('[data-apply]');
  assert.match(await notice.innerText(), /108 个日期时间值/);
  assert.match(await notice.innerText(), /时区会被忽略/);
  assert.equal(await apply.isEnabled(), true);
  const aiBefore = get('ai_request').length;
  await open.click();
  assert.equal(await review.locator('thead th').count(), 4);
  assert.equal(await review.locator('tbody tr').count(), 24);
  await layout(review, 'times-local');
  await review.locator('.kb-footer [data-close]').click();
  await scope(trial, name);
  const report = await launch('import');
  const calls = get('preview_postgres');
  const checks = calls.at(-1).args.request.timeChecks;
  assert.equal(checks.length,24);
  assert.deepEqual(checks.slice(0,4),Object.keys(example).map(field => ({row:1,field})));
  assert.ok(checks.every(check => Object.keys(check).sort().join(',') === 'field,row'));
  assert.equal(report.timeReview.samples.length,24);
  const [wall, instant, scheduled, time] = report.timeReview.samples;
  assert.equal(wall.value,'2026-04-01T00:00:00');
  assert.equal(time.value,'14:10:40');
  assert.match(scheduled.value,/^2026-(03-04|04-03)$/);
  assert.ok(instant.utc);
  assert.match(await notice.innerText(),/已核对 24 个转换样例/);
  await open.click();
  assert.ok(await review.locator('[data-time-examples] input').isChecked());
  assert.match(await review.locator('.kb-title p').innerText(),/DateStyle/);
  assert.ok((await review.innerText()).includes('UTC ' + instant.utc));
  await layout(review, 'times');
  const initial = page.viewportSize();
  for (const [width, tag] of [[730,'compact'], [390,'stacked']]) {
    await page.setViewportSize({width,height:560});
    await layout(review, `times-${tag}`);
    assert.ok(await review.locator('.kb-grid').evaluate(grid =>
      grid.scrollWidth <= grid.clientWidth + 1 &&
      [...grid.querySelectorAll('tbody td')].every(cell => cell.scrollWidth <= cell.clientWidth + 1)
    ), `${width}px timestamp comparison must fit without horizontal scrolling`);
    assert.equal(await review.locator('tbody tr').first().locator('td').nth(2).textContent(),example.wall);
    assert.equal(await review.locator('tbody tr').first().locator('td').nth(4).textContent(),wall.value);
  }
  await page.setViewportSize(initial);
  await review.locator('[data-time-examples] input').uncheck();
  const jump = review.locator('[data-pages] input');
  await jump.fill('5');
  await jump.press('Enter');
  await review.getByRole('button', { name:'定位第 27 条的 local_clock' }).click();
  const current = dialog.locator('.kb-current-cell:focus');
  await current.waitFor();
  assert.equal(await current.textContent(),example.local_clock);
  await correctActive(page,dialog,'14:10:40');
  assert.match(await notice.innerText(),/107 个日期时间值/);
  assert.doesNotMatch(await notice.innerText(),/已核对/);
  assert.ok(await apply.isDisabled());
  await dialog.locator('[data-undo-cell]').click();
  await scope(trial, name);
  const fresh = await launch('import');
  assert.notEqual(report.ticket,fresh.ticket);
  assert.equal(get('ai_request').length,aiBefore);
  assert.deepEqual((await query('SELECT count(*) FROM booking_times')).rows,[['0']]);
  await apply.click();
  await dialog.waitFor({state:'detached'});
  const [actual] = (await query(`SELECT to_json(wall)#>>'{}', to_json(occurred_at)#>>'{}',
    to_json(occurred_at AT TIME ZONE 'UTC')#>>'{}',to_json(scheduled)#>>'{}',
    to_json(local_clock)#>>'{}',count(*) OVER () FROM booking_times WHERE id>0 ORDER BY id LIMIT 1`)).rows;
  assert.deepEqual(actual,[wall.value,instant.value,instant.utc,scheduled.value,time.value,'27']);
  await page.locator('#refreshTableData:enabled').waitFor();
  console.log('PASS temporal risks, limited coordinate request, UTC, date order, stale report, re-preview and confirmed values');
}

// A local test model receives only the reviewed aliases and numeric IDs.
// The field picker itself must keep the rest of the file on this machine.
async function checkWideConsent({ page, dialog, layout, get, payloads }) {
  const panel = page.locator('.ai-consent');
  await dialog.locator('[data-suggest]').click();
  const send = panel.locator('[data-send]');
  await panel.locator('[data-send]:enabled').waitFor();
  const group = panel.locator('.kb-field-group');
  const source = group.first(), target = group.last();
  const read = async () => JSON.parse(await panel.locator('.kb-payload pre').textContent());
  const original = await read();
  assert.equal(original.sources.length,512);
  assert.equal(original.targets.length,511);
  assert.equal(await panel.locator('.kb-field-item').count(),48);
  await layout(panel,'wide-consent');
  await source.getByRole('button',{name:'下一页文件列'}).click();
  const alias = source.getByRole('textbox',{name:'文件列发送名称 Attr 24',exact:true});
  await alias.fill('列'.repeat(171));
  assert.ok(await send.isDisabled());
  assert.match(await panel.locator('[data-status]').innerText(),/512 字节/);
  await source.locator('input[type=search]').fill('不匹配的名称');
  assert.equal(await alias.count(), 0);
  await panel.getByRole('button',{name:'定位字段'}).click();
  assert.ok(await alias.evaluate(n => n === document.activeElement));
  assert.equal(await source.locator('input[type=search]').inputValue(), '');
  assert.ok(await send.isDisabled());
  await alias.fill('业务代号');
  await source.getByRole('button',{name:'上一页文件列'}).click();
  await source.locator('input[type=search]').fill('业务代号');
  assert.equal(await alias.inputValue(),'业务代号');
  assert.match(await source.innerText(),/另有 511 项已选/);
  assert.equal((await read()).sources.length,512);
  await source.getByRole('button',{name:'仅选匹配'}).click();
  await target.locator('input[type=search]').fill('attr_509');
  await target.getByRole('button',{name:'仅选匹配'}).click();
  await target.getByRole('button',{name:'取消匹配'}).click();
  assert.ok(await send.isDisabled());
  await target.getByRole('button',{name:'加选匹配'}).click();
  await target.getByRole('textbox',{name:'目标列发送名称 attr_509'}).fill('业务代码');
  const actual = await read();
  assert.deepEqual(actual.sources,[{...original.sources[24],name:'业务代号'}]);
  assert.deepEqual(actual.targets,[{...original.targets.at(-1),name:'业务代码'}]);
  assert.doesNotMatch(JSON.stringify(actual),/attr_|Attr |v509/);
  await layout(panel,'wide-consent-filtered');
  await send.click();
  await panel.waitFor({state:'detached'});
  const sent = get('ai_request').findLast(call => call.args.action.kind === 'suggest');
  assert.deepEqual(sent.args.action.input,actual);
  assert.deepEqual(payloads.at(-1).input,actual);
  await dialog.locator('[data-take="24"]').waitFor();
  await dialog.locator('[data-skip]').click();
  console.log('PASS 512-column consent, off-page selection, name budgets and alias-only transport');
}

// Keep a full page of 32 field mappings cheap even at the 512-column
// boundary. Check behavior and node counts, not machine-dependent timings.
export async function checkWideImport({ page, dialog, load, scope, launch, layout, query, get, payloads }) {
  const input = Object.fromEntries(Array.from({length:512}, (_,i) => [`Attr ${i}`, `v${i}`]));
  await load('json', JSON.stringify([input]));
  await checkWideConsent({ page, dialog, layout, get, payloads });
  const before = get('ai_request').length;
  const source = i => dialog.locator(`[data-source-column="${i}"]`);
  const mapping = dialog.locator('.kb-mapping'), options = mapping.locator('select option');
  const offer = mapping.locator('[data-local]'), accept = mapping.locator('[data-bulk]');
  const trigger = mapping.locator('[data-row="0"] .app-select-trigger');
  await trigger.waitFor();
  assert.equal(await options.count(),32);
  await trigger.press('ArrowDown');
  const picker = page.locator('.app-select-search');
  await picker.press('End');
  await picker.press('Enter');
  assert.equal(await source(0).inputValue(),'attr_509');
  await offer.click();
  await accept.click();
  await mapping.locator('[data-undo]').click();
  assert.equal(await source(0).inputValue(),'attr_509','undo must preserve manual choices');
  assert.equal(await source(1).inputValue(),'');
  await chooseAppSelect(source(0),'');
  await chooseAppSelect(source(0),'attr_0');
  await offer.click();
  assert.match(await accept.innerText(),/509/);
  await accept.click();
  assert.equal(await options.count(),64);
  assert.match(await mapping.locator('[data-count]').innerText(),/510 \/ 512/);
  const search = mapping.locator('[data-search]');
  await search.fill('Attr 509');
  assert.equal(await source(509).inputValue(),'attr_509');
  await mapping.locator('.app-select-trigger').click();
  await picker.fill('attr_510');
  assert.equal(await page.locator('.app-select-panel [role="option"]').count(),0);
  await picker.press('Escape');
  assert.equal(await source(509).inputValue(),'attr_509');
  const cell = dialog.locator('.data-import-preview td.kb-current-cell');
  const preview = mapping.locator('.kb-preview-field');
  await preview.click();
  assert.equal(await cell.textContent(),'v509');
  assert.equal(await dialog.locator('th.kb-current-heading').textContent(),'Attr 509');
  assert.ok(await cell.evaluate(td => {
    const grid = td.closest('.kb-grid').getBoundingClientRect(), box = td.getBoundingClientRect();
    const header = td.closest('table').querySelector('thead th').getBoundingClientRect();
    const number = td.parentElement.cells[0].getBoundingClientRect();
    return number.left >= grid.left && number.right <= box.left && box.right <= grid.right &&
      box.top >= header.bottom - 1;
  }), 'jumped value must be visible below the sticky header');
  await layout(dialog, 'wide-mapping');
  await cell.press('Alt+ArrowUp');
  await mapping.locator('[data-row="509"] .app-select-trigger:focus').waitFor();
  assert.equal(await search.inputValue(),'Attr 509');
  await preview.click();
  await cell.press('ArrowLeft');
  await dialog.locator('[data-locate-field]').click();
  await mapping.locator('[data-row="508"] .app-select-trigger:focus').waitFor();
  assert.equal(await search.inputValue(),'');
  assert.equal(await source(508).inputValue(),'attr_508');
  await scope(dialog.locator('[data-trial]'), 'wide_import');
  const report = await launch('import');
  assert.equal(report.direct,1);
  assert.equal(report.insertSample.columnCount,512);
  await mapping.locator('[data-row="509"] .kb-preview-field').click();
  assert.equal(await cell.textContent(),'v509');
  assert.ok(await dialog.locator('[data-apply]').isEnabled(), 'viewing the mapping must not invalidate approval');
  assert.equal(get('ai_request').length,before);
  assert.deepEqual((await query('SELECT count(*) FROM wide_import')).rows,[['0']]);
  await dialog.locator('[data-apply]').click();
  await dialog.waitFor({state:'detached'});
  const actual = await query('SELECT id::text,attr_0,attr_1,attr_509,attr_510 FROM wide_import');
  assert.deepEqual(actual.rows,[['1','v0','v1','v509','V1']]);
  await page.locator('#refreshTableData:enabled').waitFor();
  console.log('PASS 512-column rehearsal and write, shared choices, search, keyboard, undo and generated column');
}
