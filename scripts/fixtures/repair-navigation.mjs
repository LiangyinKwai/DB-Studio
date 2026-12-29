import assert from 'node:assert/strict';

// Two misspellings in different viewports. Reveal both, then open the
// selected replacement as an editable range without making a model call.
export async function checkRepairNavigation({ page, editor, repair, layout, postgres, capture }) {
  const run = page.locator('#runQuery'), locate = page.locator('.kb-locate');
  const mark = editor.locator('.sql-failed-statement');
  if (postgres) {
    // A scoped run must keep its selection. Offset zero starts after trimmed
    // spaces, but rows and columns are relative to the complete editor.
    const bad = "   SELECT '🐘猫', naem FROM products;";
    await editor.fill("SELECT '🎁';\n" + bad + "\nSELECT '保留';");
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+End');
    await run.click();
    await locate.waitFor();
    const column = [...bad.slice(0, bad.indexOf('naem'))].length + 1;
    assert.match(await locate.getAttribute('title'), new RegExp(`第 2 行，第 ${column} 列`));
    assert.equal(await mark.textContent(), 'naem');
    assert.match(await run.innerText(), /执行选中/);
    await locate.click();
    assert.match(await run.innerText(), /执行选中/);
    for (const preview of await page.locator('#executionSummaryRows .summary-preview .selectable-text').all()) {
      assert.ok(await preview.evaluate(node => node.clientWidth > 64), 'SQL and diagnostic remain visible');
    }
    assert.match(await page.locator('#executionSummaryRows').innerText(), /找不到列「naem」/);
    await capture('position-selected');
    await editor.fill('SELECT 1 +');
    await locate.waitFor({ state: 'detached' });
    assert.equal(await mark.count(), 0);
    assert.equal(await page.locator('.kb-fix').count(), 0);
    await run.click();
    await editor.locator('.sql-error-point').waitFor();
    assert.match(await locate.getAttribute('title'), /第 1 行，第 11 列/);
    assert.match(await page.locator('#cursorPosition').innerText(), /Ln 1, Col 11/);
    await capture('position-end');

    // A failure with no plausible spelling suggestion should still open
    // the correct viewport. A changed draft must never use stale offsets.
    const long = "SELECT '🐘',\n" + '  id,\n'.repeat(27) + '  untranslated_missing_field FROM products;';
    await editor.fill(long);
    await run.click();
    await page.locator('.kb-fix').click();
    const issue = repair.locator('[data-issue]');
    await issue.click();
    const draft = repair.locator('[data-sql]');
    assert.equal(await draft.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd)), 'untranslated_missing_field');
    assert.equal(await repair.locator('[data-before]').textContent(), long);
    const marked = repair.locator('.kb-error-token');
    assert.ok(await marked.evaluate(node => {
      const box = node.getBoundingClientRect(), parent = node.parentElement.getBoundingClientRect();
      return box.top >= parent.top && box.bottom <= parent.bottom + 1;
    }));
    assert.ok(await draft.evaluate(node => node.scrollTop > 0));
    await layout(repair, 'position-draft');
    await draft.fill('SELECT id FROM products;');
    await issue.click();
    assert.equal(await draft.inputValue(), 'SELECT id FROM products;');
    assert.ok(await draft.evaluate(node => node.selectionStart === node.selectionEnd));
    await repair.locator('[data-close]').last().click();
    await repair.waitFor({ state: 'detached' });
  }
  const columns = Array.from({ length: 32 }, (_, i) =>
    i === 9 || i === 29 ? `  naem AS label${i}` : `  id AS item${i}`);
  const sql = `SELECT\n${columns.join(',\n')}\nFROM products WHERE id = 1;`;
  await editor.fill(sql);
  await run.click();
  if (postgres) {
    await mark.waitFor();
    assert.equal(await mark.textContent(), 'naem');
    assert.match(await locate.getAttribute('title'), /第 11 行，第 3 列/);
    await page.keyboard.press('ControlOrMeta+Home');
    await locate.click();
    assert.match(await page.locator('#cursorPosition').innerText(), /Ln 11, Col 3/);
    await capture('position');
  }
  await page.locator('.kb-fix').click();
  const progress = repair.locator('[data-change-label]');
  if (postgres) {
    const repeat = repair.locator('[data-repeat-field]');
    await repeat.waitFor();
    const value = repair.locator('[data-sql]');
    assert.equal(await value.inputValue(), sql.replace('naem','name'));
    assert.equal(await repeat.innerText(), '同时修正 2 处');
    await repeat.press('Enter');
    assert.equal(await value.inputValue(), sql.replaceAll('naem','name'));
    assert.equal(await repeat.innerText(), '仅改报错位置');
    await repeat.click();
    assert.equal(await value.inputValue(), sql.replace('naem','name'));
    await repeat.click();
  }
  await progress.filter({ hasText: '差异 1 / 2' }).waitFor();
  const visible = async line => {
    for (const side of ['before', 'after']) {
      const pane = repair.locator(`[data-${side}]`);
      const row = pane.locator('.kb-change-line');
      assert.equal(await row.getAttribute('data-line'), String(line));
      assert.ok(await row.evaluate(node => {
        const r = node.getBoundingClientRect(), p = node.parentElement.getBoundingClientRect();
        return r.top >= p.top - 1 && r.bottom <= p.bottom + 1;
      }), `${side} pane, line ${line}`);
    }
  };
  await visible(11);
  // Allow WebKit to finish hiding the draft and relocating focus.
  assert.ok(await repair.evaluate(async node => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return node.contains(document.activeElement) && document.activeElement.getClientRects().length > 0;
  }), 'the active control must remain visible inside the repair dialog');
  await page.keyboard.press('F7');
  await visible(31);
  assert.equal(await progress.innerText(), '差异 2 / 2');
  await page.keyboard.press('Shift+F7');
  await visible(11);
  await repair.locator('[data-prev-change]').click();
  await visible(31);
  await layout(repair, 'changes');
  await repair.locator('[data-edit]').click();
  const draft = repair.locator('[data-sql]');
  assert.equal(await draft.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd)), 'name');
  assert.equal(await draft.evaluate(node => node.selectionStart), sql.lastIndexOf('naem'));
  assert.ok(await progress.isHidden());
  await draft.fill(sql.replaceAll('naem', 'name').replace('item1,','alias1,'));
  await repair.locator('[data-edit]').click();
  assert.equal(await progress.innerText(), '差异 1 / 3');
  assert.ok(await repair.locator('[data-accept]').isDisabled());
  await repair.locator('[data-close]').last().click();
  await repair.waitFor({ state: 'detached' });
}

export async function checkColumnChoices({ page, editor, repair, layout, scope, launch, sandbox, get }) {
  const query = `SELECT name FROM products p JOIN products AS "对比" ON "对比".id = 11 WHERE p.id = 1;`;
  await editor.fill(query);
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').click();
  await repair.locator('[data-diagnostic]').filter({ hasText:'42702' }).waitFor();
  const choices = repair.locator('.kb-sources');
  const options = choices.locator('button');
  await choices.waitFor();
  assert.deepEqual(await options.allTextContents(), ['p.name','"对比".name']);
  const accept = repair.locator('[data-accept]'), trial = repair.locator('[data-preview]');
  assert.ok(await trial.isDisabled());
  assert.equal(await repair.locator('[data-sql]').inputValue(), query);
  assert.ok(await choices.evaluate(node => {
    const [a,b] = node.querySelectorAll('button');
    return b.getBoundingClientRect().left - a.getBoundingClientRect().right < 20;
  }));
  await layout(repair, 'qualifiers');
  const viewport = page.viewportSize();
  await page.setViewportSize({ width:750, height:540 });
  await layout(repair, 'qualifiers-compact');
  await page.setViewportSize(viewport);
  await options.first().press('Enter');
  assert.equal(await repair.locator('[data-after]').textContent(), query.replace('name', 'p.name'));
  await scope(trial);
  assert.deepEqual((await launch('repair')).rows, [['手工笔记本']]);
  assert.ok(await accept.isEnabled());
  await options.last().click();
  assert.equal(await options.first().getAttribute('aria-pressed'), 'false');
  assert.equal(await options.last().getAttribute('aria-pressed'), 'true');
  assert.ok(await accept.isDisabled());
  assert.ok(await repair.locator('[data-report]').isHidden());
  assert.equal(await repair.locator('[data-after]').textContent(), query.replace('name', '"对比".name'));
  await layout(repair, 'qualified');
  await scope(trial);
  assert.deepEqual((await launch('repair')).rows, [['陶瓷咖啡杯']]);
  assert.ok(await accept.isEnabled());
  await repair.locator('[data-edit]').click();
  await repair.locator('[data-sql]').fill(query.replace('name', 'p.id'));
  assert.ok(await choices.isHidden());
  assert.ok(await accept.isDisabled());
  await repair.locator('[data-reset]').click();
  await choices.waitFor();
  assert.ok(await trial.isDisabled());
  await repair.locator('[data-close]').last().click();
  await repair.waitFor({ state:'detached' });

  // Quoted aliases and capitalization are significant in PostgreSQL.
  // Even a successful query returning no rows can confirm the column name.
  const mixed = 'SELECT "NAME" /* "NAME" */ FROM products WHERE id = 0;';
  await editor.fill(mixed);
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').click();
  await repair.locator('[data-reason]').filter({ hasText:'大小写' }).waitFor();
  assert.equal(await repair.locator('[data-after]').textContent(), mixed.replace('"NAME"', '"name"'));
  await scope(trial);
  const empty = await launch('repair');
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.columns, ['name']);
  const sample = repair.locator('.kb-returned');
  await sample.locator('summary').click();
  assert.equal(await sample.locator('th').textContent(), 'name');
  assert.match(await sample.innerText(), /没有匹配的记录/);
  await layout(repair, 'no-rows');
  await repair.locator('[data-close]').last().click();
  await repair.waitFor({ state:'detached' });

  // Both aliases refer to the same table, with identical misspellings.
  // A real 42703 points to the qualifier, including in translated messages.
  const repeated = `SELECT '🌱' AS label, "对 比" /* naem */ . "naem", p.naem
FROM products p JOIN products AS "对 比" ON "对 比".id=11 WHERE p.id=1;`;
  const first = repeated.replace('"naem"', '"name"');
  const fixed = first.replace('p.naem', 'p.name');
  await editor.fill(repeated);
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').waitFor();
  assert.equal((await editor.locator('.sql-failed-statement').allTextContents()).join(''), '"naem"');
  await page.locator('.kb-fix').click();
  await repair.locator('[data-reason]').filter({ hasText:'来源表 products' }).waitFor();
  assert.equal(await repair.locator('[data-sql]').inputValue(), first);
  const reads = get('execute_query').length;
  await layout(repair, 'qualified-typo');
  await scope(trial);
  await sandbox.locator('[data-start]').click();
  await sandbox.waitFor({ state:'detached', timeout:75000 });
  const failure = get('preview_postgres').at(-1).error;
  assert.equal(failure.sqlOffset, first.indexOf('p.naem'));
  const jump = repair.locator('[data-draft-location]');
  await jump.click();
  const draft = repair.locator('[data-sql]');
  assert.equal(await draft.evaluate(node => node.value.slice(node.selectionStart,node.selectionEnd)), 'naem');
  const fix = repair.locator('[data-draft-fix]');
  assert.equal(await fix.getAttribute('aria-label'), '改为 name');
  await fix.click();
  assert.equal(await draft.inputValue(), fixed);
  await scope(trial);
  assert.deepEqual((await launch('repair')).rows, [['🌱','陶瓷咖啡杯','手工笔记本']]);
  assert.ok(await accept.isEnabled());
  assert.equal(get('execute_query').length, reads);
  await repair.locator('[data-close]').last().click();
  await repair.waitFor({ state:'detached' });
  console.log('PASS PostgreSQL qualified corrections, two separate aliases, original query untouched');
}

// The first local suggestion fixes naem. Only the isolated PostgreSQL
// worker sees the second misspelling, with a new position inside the draft.
export async function checkPostgresDraftFailure({ page, editor, repair, layout, scope, launch, sandbox, get }) {
  const sql = "SELECT naem,\n" + "  id,\n".repeat(18) + "  '🌱' AS label, idd FROM products WHERE id = 1;";
  const first = sql.replace('naem', 'name');
  const padded = '\n  ' + first + '  ';
  const fixed = first.replace('idd', 'id');
  await editor.fill(sql);
  await page.locator('#runQuery').click();
  await page.locator('.kb-fix').click();
  await repair.locator('[data-after]').waitFor();
  await repair.locator('[data-edit]').click();
  const draft = repair.locator('[data-sql]');
  assert.equal(await draft.inputValue(), first);
  await draft.fill(padded);
  const trial = repair.locator('[data-preview]'), apply = repair.locator('[data-accept]');
  const jump = repair.locator('[data-draft-location]');
  const fix = repair.locator('[data-draft-fix]'), undo = repair.locator('[data-undo-fix]');
  const reads = get('execute_query').length;
  await scope(trial);
  await sandbox.locator('[data-start]').click();
  await sandbox.waitFor({ state:'detached', timeout:75000 });
  const failed = get('preview_postgres').at(-1);
  assert.equal(failed.error.sqlOffset, first.indexOf('idd'));
  assert.match(failed.error.message, /42703/);
  assert.ok(!failed.value);
  assert.ok(await apply.isDisabled());
  assert.match(await jump.innerText(), /第 21 行，第 17 列/);
  assert.equal(await fix.getAttribute('aria-label'), '改为 id');
  const details = repair.locator('[data-status] .kb-diagnostic');
  assert.match(await details.locator('summary').innerText(), /找不到列「idd」/);
  await details.locator('summary').click();
  assert.match(await details.innerText(), /第 1 条/);
  await details.locator('summary').click();
  await layout(repair, 'replica-error');
  await jump.click();
  const selection = async () => draft.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd));
  assert.equal(await selection(), 'idd');
  assert.ok(await draft.evaluate(node => node.scrollTop > 0 && document.activeElement === node));
  await layout(repair, 'replica-position');
  await fix.click();
  assert.ok(await jump.isHidden());
  assert.equal(await draft.inputValue(), padded.replace('idd', 'id'));
  assert.ok(await apply.isDisabled());
  await undo.click();
  assert.equal(await draft.inputValue(), padded);
  assert.equal(await selection(), 'idd');
  await fix.click();
  await scope(trial);
  const result = await launch('repair');
  assert.equal(result.rows[0][0], '手工笔记本');
  assert.equal(result.returned, 1);
  assert.equal(get('preview_postgres').at(-1).args.request.patch.sql, fixed);
  assert.ok(await apply.isEnabled());
  await undo.click();
  assert.equal(await selection(), 'idd');
  assert.ok(await apply.isDisabled());
  await draft.fill(fixed);
  assert.ok(await jump.isHidden());
  assert.ok(await undo.isHidden());
  assert.ok(await apply.isDisabled());
  assert.equal(get('execute_query').length, reads);
  await repair.locator('[data-close]').last().click();
  await repair.waitFor({ state:'detached' });
}
