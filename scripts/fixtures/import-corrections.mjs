import assert from 'node:assert/strict';
import { chooseAppSelect } from '../app-select-driver.mjs';

import { duplicateKeys } from '../../src/ai/import.js';

// Compare local key normalization with actual scalar conversions in the
// disposable engine. All operands are fixed test inputs, never file data.
export async function checkKeyTypes(query, driver) {
  const pg = driver === 'postgres', sqlite = driver === 'sqlite';
  const integer = pg ? 'bigint' : sqlite ? 'INTEGER' : 'SIGNED';
  const samples = [
    ['+00123','123',integer], ['-0','0',integer],
    ['9007199254740993','9007199254740992',integer],
  ];
  if (!sqlite) samples.push(
    ['1.005','1.01','decimal(8,2)'], ['1.004','1.005','decimal(8,2)'],
    ['-0.0001','0','decimal(8,2)'], ['-2.345','-2.35','decimal(8,2)'],
    ['9007199254740993.01','9007199254740993.02','decimal(24,2)'],
  );
  if (pg) {
    samples.push(
      ['4489b0e2-c2fc-4d2a-9513-336cf036fa15','{4489B0E2C2FC4D2A9513336CF036FA15}','uuid'],
      ['x','x   ','character(7)'], ['x','x   ','character varying(7)'],
      ['OFF','0','boolean'], ['yes','t','boolean'], ['true','false','boolean'],
      ['0.0001','10E-5','numeric'],
    );
    if (Number(process.env.KEYBAY_PG_MAJOR) >= 15) samples.push(['15','20','numeric(3,-1)']);
  }
  const sql = samples.map(([a,b,type], index) =>
    `CASE WHEN CAST('${a}' AS ${type}) = CAST('${b}' AS ${type}) THEN 1 ELSE 0 END AS k${index}`);
  const [actual] = (await query('SELECT ' + sql.join(','))).rows;
  assert.equal(actual.length, samples.length);
  samples.forEach(([a,b,type], index) => {
    const dataType = type === 'SIGNED' ? 'bigint' : type;
    const matches = duplicateKeys({rows:[[a],[b]]}, [{name:'id',dataType,primaryKey:true}], ['id'], driver);
    assert.equal(matches.length, Number(actual[index]), `${driver} ${dataType}: ${a}, ${b}`);
  });
  console.log(`PASS checked ${samples.length} primary-key comparisons against ${driver} conversions`);
}

// Use the same path for a locally invalid value and a server constraint error.
export async function correctActive(page, dialog, text, { reset = false, shortcut = true } = {}) {
  const edit = page.locator('.kb-edit-value');
  await dialog.locator('[data-edit-cell]').click();
  await edit.waitFor();
  if (reset) await edit.locator('[data-restore]').click();
  else {
    await edit.locator('[name=mode][value=value]').check();
    await edit.locator('[data-value]').fill(text);
    if (shortcut) await edit.locator('[data-value]').press('ControlOrMeta+Enter');
    else await edit.locator('[data-save]').click();
  }
  await edit.waitFor({ state:'detached' });
}

export async function checkImportDraft({ page, dialog, scope, launch, layout, load, get, family }) {
  const preview = dialog.locator('.data-import-preview'), edit = page.locator('.kb-edit-value');
  const apply = dialog.locator('[data-apply]'), trial = dialog.locator('[data-trial]');
  const cell = (row, column) => preview.locator('tbody tr').nth(row - 1).locator('td').nth(column + 1);
  const source = Array.from({ length:12 }, (_, index) => [index + 30, `名称 ${index + 1}`].join(','));
  await load('csv', ['id,name', ...source].join('\n'));
  const target = dialog.locator('.data-import-target');
  assert.equal(await target.innerText(), 'products');
  assert.ok(await target.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await cell(10, 0).dblclick();
  await edit.locator('[name=mode][value=null]').check();
  await edit.locator('[data-save]').click();
  await edit.locator('[data-error][data-tone=error]').waitFor();
  await edit.locator('[name=mode][value=value]').check();
  await edit.locator('[data-value]').fill('42');
  await edit.locator('[data-save]').click();
  await edit.waitFor({ state:'detached' });
  assert.ok(await apply.isDisabled());
  assert.equal(await preview.locator('.kb-edited-cell').innerText(), '42');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('F2');
  await edit.waitFor();
  assert.equal(await edit.locator('[data-value]').inputValue(), '名称 11');
  await edit.locator('[data-value]').fill("本地修正 '🌱'\n第二行");
  await layout(edit, 'correction');
  await edit.locator('[data-save]').click();
  await edit.waitFor({ state:'detached' });
  assert.match(await dialog.locator('[data-revision-count]').innerText(), /2 个值/);
  await dialog.locator('[data-undo-cell]').click();
  assert.equal(await cell(1, 1).textContent(), '名称 11');
  await dialog.locator('[data-redo-cell]').click();
  assert.equal(await cell(1, 1).textContent(), "本地修正 '🌱'\n第二行");
  await layout(dialog, 'draft');
  await dialog.locator('[data-compare-cells]').click();
  const review = page.locator('.kb-corrections');
  await layout(review, 'comparison');
  assert.equal(await review.locator('tbody tr').count(), 2);
  assert.deepEqual((await review.locator('tbody tr').first().locator('td').allTextContents()).slice(1),
    ['id → id', '"39"', '"42"']);
  assert.match(await review.innerText(), /名称 11/);
  await review.getByRole('button', { name:'定位第 11 条的第 2 列' }).click();
  await review.waitFor({ state:'detached' });
  await preview.locator('.kb-current-cell:focus').waitFor();
  await chooseAppSelect(dialog.locator('[data-delimiter]'), ';');
  const reload = page.locator('.kb-reload-file');
  await reload.locator('.kb-footer [data-close]').click();
  await reload.waitFor({ state:'detached' });
  assert.equal(await dialog.locator('[data-delimiter]').inputValue(), ',');
  await scope(trial);
  const confirmed = await launch('import');
  assert.equal(confirmed.direct, 12);
  assert.ok(await apply.isEnabled());
  const ticket = confirmed.ticket;
  await dialog.locator('[data-next-cell]').click();
  assert.equal(await preview.locator('.kb-current-cell').innerText(), '42');
  await correctActive(page, dialog, '43');
  assert.ok(await apply.isDisabled(), 'correcting a value revokes the previous write confirmation');
  assert.equal(await dialog.locator('.kb-header time').count(), 0);
  assert.ok(await dialog.locator('.import-trial').isHidden());
  await correctActive(page, dialog, '', { reset: true });
  assert.equal(await preview.locator('.kb-current-cell').innerText(), '39');
  assert.ok(get(`discard_${family}_preview`).some(c => c.args.id === ticket));
  await chooseAppSelect(dialog.locator('[data-delimiter]'), ';');
  await reload.locator('[data-reload]').click();
  await reload.waitFor({ state:'detached' });
  await dialog.locator('[data-revisions]').waitFor({ state:'hidden' });
  assert.equal(await dialog.locator('[data-delimiter]').inputValue(), ';');
  assert.equal(await dialog.locator('.kb-edited-cell').count(), 0);
  await dialog.locator('.kb-footer [data-close]').click();
  await dialog.waitFor({ state:'detached' });
}

// Existing saved report can be reused without a second file dialog.
// Restoring excluded rows must invalidate a successful one-row trial.
export async function checkRestoreBatch({ page, dialog, saved, layout, scope, launch, get, family }) {
  const count = saved.length;
  const deferred = JSON.parse(saved.at(-1).contents).records.length;
  const prompt = page.locator('.kb-split-import');
  const apply = dialog.locator('[data-apply]');
  const split = dialog.locator('[data-separate]');
  await split.click();
  assert.equal(await prompt.locator('[data-full-count]').innerText(), String(deferred + 1));
  assert.equal(await prompt.locator('[data-deferred-count]').innerText(), String(deferred));
  assert.equal(await prompt.locator('[data-batch-count]').innerText(), '1');
  await layout(prompt, 'separate');
  await page.keyboard.press('Escape');
  await prompt.waitFor({state:'detached'});
  assert.ok(await dialog.locator('.kb-active-batch').isHidden());
  assert.ok(await apply.isDisabled());
  await split.click();
  await prompt.locator('[data-confirm-split]').click();
  await prompt.waitFor({state:'detached'});
  assert.equal(saved.length, count);
  assert.equal(await dialog.locator('.data-import-preview tbody tr').count(), 1);
  assert.equal(await dialog.locator('.data-import-preview tbody .kb-num').innerText(), '1 / 1');
  assert.match(await dialog.locator('.kb-active-batch').innerText(), /本批处理 1 条/);
  assert.ok(await dialog.locator('[data-duplicate]').isHidden());
  assert.ok(await dialog.locator('.kb-issues').isHidden());
  assert.ok(await apply.isDisabled());
  await layout(dialog, 'reduced');
  const trial = dialog.locator('[data-trial]');
  let ticket;
  if (scope) {
    await scope(trial);
    const result = await launch('import');
    assert.equal(result.direct, 1);
    ticket = result.ticket;
  } else {
    await trial.click();
    await dialog.locator('.import-trial').filter({hasText:'试导入通过'}).waitFor();
    if (await dialog.locator('[data-ack]').isVisible()) await dialog.locator('[data-ack]').check();
  }
  await dialog.locator('[data-apply]:enabled').waitFor();
  assert.match(await apply.innerText(), /1 行/);
  assert.match(await dialog.locator('.data-import-feedback').innerText(), new RegExp(`另存 ${deferred} 行`));
  await dialog.locator('[data-restore-all]').click();
  assert.ok(await dialog.locator('.kb-active-batch').isHidden());
  assert.ok(await dialog.locator('.import-trial').isHidden());
  assert.ok(await apply.isDisabled());
  assert.ok(await dialog.locator('[data-trial]').isEnabled());
  assert.equal(await dialog.locator('.data-import-preview tbody tr').count(), Math.min(10, deferred + 1));
  assert.equal(await dialog.locator('.kb-header time').count(), 0);
  if (ticket) assert.ok(get(`discard_${family}_preview`).some(c => c.args.id === ticket));
}

// A saved issue file is untrusted input. Reopen it through the actual file
// picker, keep ordinals visible, then request a new native check.
export async function checkIssueReplay({ page, dialog, saved, load, layout, scope, launch }) {
  const raw = saved.at(-1).contents;
  const { records } = JSON.parse(raw);
  assert.equal(records[0].row, 2);
  await load('json', raw);
  if (!scope) {
    for (const [i, field] of ['id','name'].entries()) {
      await chooseAppSelect(dialog.locator(`[data-source-column="${i}"]`), field);
    }
  }
  const apply = dialog.locator('[data-apply]');
  assert.ok(await apply.isDisabled());
  assert.ok(await dialog.locator('[data-download]').isHidden());
  assert.match(await dialog.locator('.kb-issue-toolbar strong').innerText(), /文件中的问题/);
  assert.match(await dialog.locator('.kb-recheck').innerText(), /取自文件/);
  const first = dialog.locator('[data-record="1"]');
  assert.match(await first.getAttribute('aria-label'), /原文件第 2 条/);
  await first.click();
  assert.equal(await dialog.locator('.kb-selected-record .kb-num').innerText(), '1 / 2');
  assert.equal(await dialog.locator('.kb-current-cell').innerText(), records[0].values[0]);
  await layout(dialog, 'issue-file');
  await correctActive(page, dialog, '19');
  assert.ok(await apply.isDisabled());
  if (scope) {
    await scope(dialog.locator('[data-inspect]'));
    const result = await launch('inspect');
    assert.deepEqual(result.issues.map(i => i.row), records.slice(1).map((_, i) => i + 2));
    // Cancelling the OS save dialog must keep every row and the exact
    // inspection, even if the report originated in a previously saved file.
    await page.evaluate(() => {
      const invoke = window.__fixture;
      window.__fixture = (command, ...args) => {
        if (command !== 'save_text_file') return invoke(command, ...args);
        window.__fixture = invoke;
        return {value:false};
      };
    });
    const prompt = page.locator('.kb-split-import');
    await dialog.locator('[data-separate]').click();
    await prompt.locator('[data-confirm-split]').click();
    await prompt.locator('.kb-status').filter({hasText:'已取消保存'}).waitFor();
    assert.ok(await dialog.locator('.kb-active-batch').isHidden());
    assert.ok(await apply.isDisabled());
    await layout(prompt, 'separate-cancel');
    await prompt.locator('[data-confirm-split]').click();
    await prompt.waitFor({state:'detached'});
    const exported = JSON.parse(saved.at(-1).contents);
    assert.deepEqual(exported.records.map(i => i.row), records.slice(1).map(i => i.row));
    assert.ok(await apply.isDisabled());
    assert.equal(await dialog.locator('.data-import-preview tbody .kb-num').innerText(), '1 / 2');
    assert.equal(await dialog.locator('.data-import-preview tbody .kb-edited-cell').innerText(), '19');
    assert.doesNotMatch(await dialog.locator('.data-import-sql pre').textContent(), /手工笔记本|已有编号 4/);
    await scope(dialog.locator('[data-trial]'));
    const approved = await launch('import');
    assert.equal(approved.direct, 1);
    await layout(dialog, 'remaining');
    await apply.click();
    await dialog.waitFor({ state:'detached' });
    await page.locator('#refreshTableData:enabled').waitFor();
    return approved.ticket;
  } else {
    await dialog.locator('[data-trial]').click();
    await dialog.locator('.import-trial').filter({hasText:'试导入通过'}).waitFor();
    assert.ok(await dialog.locator('.kb-issues').isHidden());
    assert.ok(await apply.isEnabled());
  }
  await dialog.locator('[data-close]').last().click();
  await dialog.waitFor({ state:'detached' });
}

export async function checkDuplicateReview({ page, dialog, layout, load }) {
  const rows = ['id,name,备注字段', '31,玻璃杯,包裹甲','31,玻璃杯,包裹乙','32,铜壶,相同'];
  for (let id = 40; id < 49; id++) rows.push(`${id},测试 ${id},相同`);
  rows.push('32,瓷壶,相同', '0031,<em>不同</em>,包裹甲');
  await load('csv', rows.join('\n'));
  const warning = dialog.locator('[data-duplicate]');
  const compare = page.locator('.kb-duplicates');
  const enter = warning.getByRole('button', { name:'核对重复' });
  await enter.click();
  await compare.waitFor();
  assert.match(await compare.locator('.kb-title p').innerText(), /2 组主键 · 3 条重复记录 · 2 条/);
  assert.equal(await compare.locator('.kb-key-tag').count(), 1);
  assert.equal(await compare.locator('.kb-unmapped.kb-duplicate-diff').count(), 1);
  assert.match(await compare.locator('[role=status]').innerText(), /其他映射值相同/);
  const filter = compare.locator('[data-conflicts] input');
  await filter.check();
  assert.match(await compare.locator('[role=status]').innerText(), /1 个字段值不同/);
  assert.match(await compare.locator('thead th').last().textContent(), /第 13 条/);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width:690, height:520 });
  await layout(compare, 'duplicate-filter');
  await page.setViewportSize(viewport);
  await compare.locator('[data-next]').click();
  assert.equal(await compare.locator('em').count(), 0);
  assert.match(await compare.innerText(), /<em>不同<\/em>/);
  assert.match(await compare.innerText(), /输入不同/);
  assert.deepEqual(await compare.locator('tbody tr').first().locator('mark').allTextContents(), ['', '00']);
  await filter.uncheck();
  const jump = compare.locator('[data-pages] input');
  await jump.fill('3');
  await jump.press('Enter');
  assert.match(await compare.locator('thead th').last().textContent(), /第 14 条/);
  const cells = compare.locator('.kb-duplicate-cell');
  const first = cells.first();
  await first.focus();
  await first.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  assert.match(await compare.locator('button:focus').textContent(), /<em>不同<\/em>/);
  await layout(compare, 'duplicate-keys');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await compare.waitFor({ state:'detached' });
  const active = dialog.locator('.kb-current-cell:focus');
  await active.waitFor();
  assert.equal(await active.textContent(), '0031');
  await correctActive(page, dialog, '52');
  assert.match(await warning.innerText(), /2 条记录/);
  await dialog.locator('[data-undo-cell]').click();
  assert.match(await warning.innerText(), /3 条记录/);
  await enter.click();
  await compare.locator('[data-next]').click();
  await compare.getByRole('button', {name:/定位第 3 条的第 2 列/}).click();
  await active.waitFor();
  assert.equal(await active.textContent(), '铜壶');
  await dialog.locator('.kb-footer [data-close]').click();
  await dialog.waitFor({ state:'detached' });
  console.log('PASS duplicate keys, value filter, escaped markup, jump, both source cells and undo');
}
