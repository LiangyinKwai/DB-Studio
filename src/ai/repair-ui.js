import { shortcutLabel } from '../shortcut-labels.js';
import { replicaSummary } from './docker-preview.js';
import { problemActions, repairProblem, selectProblem } from './repair-problem.js';
import { createDiffView } from './diff.js';
import { renderChanges } from './change-sample.js';
import { renderPlan, renderSqliteStats } from './execution-plan.js';
import { button, element, icon, message, modal, renderTable, requestId, status } from './dialog.js';
import { columnChoices, localRepair, mysqlFailureHint, postgresFailureHint, normalizePatch, redactSql, validatePatch } from './repair.js';
import { requestSuggestion } from './request.js';

function renderEffects(node, { effects, total, direct }) {
  if (!effects?.length) return;
  const extra = Math.max(0, total - direct);
  const details = element('details', null, 'kb-effects');
  const title = element('summary', `按表查看写入明细 · ${effects.length} 张表 · ${total.toLocaleString()} 次行变动`);
  const grid = element('div', null, 'kb-grid');
  grid.tabIndex = 0;
  grid.setAttribute('aria-label', '副本各表写入明细');
  renderTable(grid, ['表名', '新增', '更新', '删除'], effects.map(({ table, inserted, updated, deleted }) =>
    [table, ...[inserted, updated, deleted].map(n => n ? n.toLocaleString() : '—')]));
  for (const row of grid.querySelectorAll('tbody tr')) {
    if (row.cells[3].textContent !== '—') row.cells[3].classList.add('kb-delete-count');
  }
  details.append(title, grid, element('small', '按整个预演统计。同一行多次写入会分别计数。'));
  if (extra) {
    const note = element('div', null, 'kb-status');
    status(note, `除直接写入外，还有 ${extra.toLocaleString()} 次行变动，请核对外键联动等影响。`, 'warning');
    node.append(note);
    details.open = true;
  }
  details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block:'nearest' }); });
  node.append(details);
}

function renderReport(node, result) {
  const headline = element('strong', '副本预演通过');
  headline.prepend(icon('CircleCheck', 17));
  const meta = element('div', null, 'kb-row');
  const duration = result.replica ? `${(result.elapsedMs / 1000).toFixed(1)} s` : `${Number(result.elapsedMs).toFixed(1)} ms`;
  meta.append(headline, element('span', `${duration} · 原库未修改`));
  const items = element('div', null, 'kb-metrics');
  const extra = Math.max(0, (result.total ?? result.direct) - result.direct);
  const metrics = [
    ['预演语句', result.statements],
    [result.columns.length ? '修复语句返回' : '修复语句影响', `${result.columns.length ? result.returned : result.changed}${result.truncated ? '+' : ''} 行`],
    [result.replica ? result.effects ? '直接写入' : '写入行数' : '整批直接写入', `${result.direct.toLocaleString()} 行`],
    result.replica ? ['复制的表', `${result.replica.tables} 张`] : ['额外行变动', `${extra} 次`],
  ];
  for (const [label, value] of metrics) {
    const item = element('div');
    item.append(element('small', label), element('b', value));
    items.append(item);
  }
  node.replaceChildren(meta, items);
  if (result.replica) {
    const info = element('div', replicaSummary(result.replica), 'kb-replica-note');
    info.prepend(icon('Container'));
    node.append(info);
  }
  if (result.rolledBack) node.append(element('div', '脚本以 ROLLBACK 结束，写入统计为回滚前的行变动。'));
  renderEffects(node, result);
  renderChanges(node, result);
  if (result.schemaChanged) node.append(element('div', '整批执行还会改变数据库结构，请核对其余语句。'));
  if (result.columns.length) {
    const details = element('details', null, 'kb-returned');
    const table = element('div', null, 'kb-grid');
    table.tabIndex = 0;
    table.setAttribute('aria-label', '修复语句返回样例');
    renderTable(table, result.columns, result.rows, { kind:'sample' });
    const count = (shown, total, partial = false) => shown < total || partial
      ? `${shown} / ${total.toLocaleString()}${partial ? '+' : ''}` : String(shown);
    const rows = count(result.rows.length, result.returned, result.truncated);
    const columns = count(result.columns.length, result.sample?.columnCount ?? result.columns.length);
    const label = result.rows.length ? '返回样例' : '返回列';
    details.append(element('summary', `查看第 ${result.number} 条${label} · ${rows} 行 × ${columns} 列`), table);
    if (!result.rows.length) details.append(element('small', '副本中没有匹配的记录，可核对列名和筛选条件。'));
    if (result.sample?.clipped) details.append(element('small', '较长的列名或文本仅显示前 160 个字符，末尾以 … 标记。'));
    details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block: 'nearest' }); });
    node.append(details);
  }
  renderPlan(node, result.plan);
  renderSqliteStats(node, result);
  node.hidden = false;
}

export function openRepair({ ai, original, failure, current, loadObjects, preview, cancel, apply, manual, batch, context = { dialect: 'sqlite' } }) {
  const docker = context.dialect !== 'sqlite';
  const engine = context.dialect === 'postgres' ? 'PostgreSQL' : context.dialect === 'mariadb' ? 'MariaDB' : 'MySQL';
  const { dialog, find, show } = modal({
    className: 'ai-repair', title: 'SQL 修复', symbol: 'Wrench',
    subtitle: `${failure.target} · 第 ${failure.number} 条 · ${failure.location}`,
    body: `<div class="kb-status" data-diagnostic></div>
      <div class="kb-row kb-patch-tools">
        <div class="kb-note kb-grow" data-reason aria-live="polite"></div>
        <button type="button" data-repeat-field class="secondary-btn" hidden></button>
        <button type="button" data-suggest class="secondary-btn"><i data-kb-icon="MessageSquareText"></i>获取 AI 建议</button>
      </div>
      <div class="kb-row kb-sources" role="group" aria-label="为报错列选择来源" hidden>
        <small>选择来源列</small>
      </div>
      <div class="kb-row kb-disagreement" hidden>
        <span class="kb-grow"></span>
        <button type="button" class="kb-link" data-alternative></button>
      </div>
      <div class="kb-comparison">
        <section><div class="kb-code-header">
          <strong>原语句</strong><span class="kb-grow">只读</span>
          <button type="button" class="kb-link" data-issue hidden><i data-kb-icon="LocateFixed"></i>定位报错</button>
          <div data-changes class="kb-row kb-changes" role="group" aria-label="定位修复差异" hidden>
            <button type="button" class="kb-link" data-prev-change aria-label="上一个差异" aria-keyshortcuts="Shift+F7" title="上一个差异（Shift + F7）"><i data-kb-icon="ChevronLeft"></i></button>
            <button type="button" class="kb-link" data-change-label aria-live="polite"></button>
            <button type="button" class="kb-link" data-next-change aria-label="下一个差异" aria-keyshortcuts="F7" title="下一个差异（F7）"><i data-kb-icon="ChevronRight"></i></button>
          </div>
        </div>
          <pre class="selectable-text" tabindex="0" data-before aria-label="原语句"></pre></section>
        <section><div class="kb-code-header"><strong data-label>修复草稿</strong>
          <span class="kb-spacer"></span>
          <button type="button" class="kb-link" data-undo-fix hidden><i data-kb-icon="Undo2"></i>撤销修正</button>
          <button type="button" class="kb-link" data-reset>还原</button>
          <button type="button" class="kb-link" data-edit>查看差异</button></div>
          <textarea data-sql autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="修复草稿"></textarea>
          <pre class="selectable-text" tabindex="0" data-after aria-label="修复后语句" hidden></pre>
        </section>
      </div>
      <small data-plain hidden>语句较长，已切换为纯文本对照。</small>
      <div class="kb-note"><i data-kb-icon="ShieldCheck" data-size="16"></i><span data-scope></span></div>
      <section class="kb-report" data-report hidden role="status"></section>
      <div class="kb-status" role="status" data-status hidden></div>`,
    actions: `<button type="button" class="secondary-btn" data-preview disabled><i data-kb-icon="FlaskConical"></i>副本预演</button>
      <span class="kb-footnote">写回只修改草稿，SQL 需手动运行。</span><span class="kb-spacer"></span>
      <button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-accept disabled>写回编辑器</button>`,
  });
  const draft = find('[data-sql]'), before = find('[data-before]'), after = find('[data-after]');
  const edit = find('[data-edit]'), reset = find('[data-reset]'), reason = find('[data-reason]');
  const suggest = find('[data-suggest]'), run = find('[data-preview]'), accept = find('[data-accept]');
  const feedback = find('[data-status]'), report = find('[data-report]');
  const diagnostic = find('[data-diagnostic]'), undoFix = find('[data-undo-fix]');
  const from = failure.issue?.offset;
  const hint = docker && (context.dialect === 'postgres' ?
    postgresFailureHint(failure.message, original, from) : mysqlFailureHint(failure.message));
  function showDiagnostic(host, summaryText, detail, label) {
    status(host, summaryText || detail, 'error');
    if (!summaryText) return;
    const details = element('details', null, 'kb-diagnostic');
    const summary = element('summary');
    summary.append(element('span', summaryText), element('span', label));
    details.append(summary, element('div', detail, 'selectable-text'));
    host.lastElementChild.replaceWith(details);
  }
  showDiagnostic(diagnostic, hint, failure.message, '原始错误');
  find('[data-scope]').textContent = manual
    ? '存在未提交的事务。请先提交或回滚，再从原报错处重新打开修复。'
    : docker ? `在本机 Docker 的 ${engine} 隔离副本预演${batch ? '完整事务脚本' : '当前语句'}。请先核对复制范围。预演期间只读源库。`
    : `仅在 SQLite 内存副本中预演${batch ? '原执行范围内的整批 SQL' : '当前语句'}。副本上限 32 MiB，预演通过仍需核对结果是否符合预期。`;
  const locate = find('[data-issue]');
  const issue = failure.issue?.range;
  const to = issue && from + (issue.to - issue.from);
  function markIssue() {
    if (!issue) return;
    const mark = element('mark', original.slice(from, to), 'kb-error-token');
    before.replaceChildren(original.slice(0, from), mark, original.slice(to));
  }
  function revealIssue(focus) {
    const mark = before.querySelector('.kb-error-token');
    if (!mark) return;
    const rect = mark.getClientRects()[0];
    if (rect) before.scrollTop += rect.top - before.getBoundingClientRect().top + (rect.height - before.clientHeight) / 2;
    if (!draft.hidden && draft.value === original) {
      if (focus) draft.focus({ preventScroll: true });
      draft.setSelectionRange(from, to);
      draft.scrollTop = before.scrollTop;
    }
  }
  draft.value = original;
  before.textContent = original;
  markIssue();
  locate.hidden = !issue;
  locate.addEventListener('click', () => { touched = true; revealIssue(true); });
  let reviewed, job, proposal, local, modelProposal, objects = [], touched = false, stopping = false, requesting = false;
  const alternative = find('[data-alternative]'), disagreement = find('.kb-disagreement');
  const repeat = find('[data-repeat-field]');
  const sources = find('.kb-sources');
  const choices = new Map();
  const text = () => normalizePatch(original, draft.value);
  const valid = () => dialog.open && current();
  function sync() {
    const changed = text() !== original && Boolean(text());
    repeat.disabled = Boolean(job) || !valid();
    reset.disabled = Boolean(job) || (!changed && draft.value === original);
    draft.disabled = edit.disabled = alternative.disabled = undoFix.disabled = Boolean(job);
    suggest.disabled = Boolean(job) || requesting || !valid();
    for (const control of choices.values()) control.disabled = Boolean(job) || !valid();
    run.disabled = stopping || requesting || (!job && (manual || !changed || !valid()));
    accept.disabled = Boolean(job) || !valid() || reviewed == null || reviewed !== text();
  }
  const comparison = createDiffView(dialog);
  function setEdit(editing, selectChange = false) {
    draft.hidden = !editing;
    locate.hidden = !issue || !editing;
    if (editing) {
      comparison.edit(draft, original, selectChange);
      markIssue();
      if (!selectChange) revealIssue(false);
    }
    after.hidden = editing;
    edit.textContent = editing ? '查看差异' : '编辑草稿';
    find('[data-label]').textContent = editing ? '修复草稿' : '修复后';
    find('[data-plain]').hidden = editing || comparison.render(original, text(), context.dialect);
  }
  if (docker) run.replaceChildren(icon('Container'), 'Docker 预演');
  run.title = shortcutLabel('在副本中验证当前草稿（⌘ Enter）');
  dialog.addEventListener('keydown', event => {
    if (!event.isComposing && !event.repeat && (event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!run.disabled && !job) run.click();
    }
  });
  function changed() {
    reviewed = null;
    undoFix.onclick = null;
    undoFix.hidden = true;
    report.hidden = true;
    report.replaceChildren();
    status(feedback, '');
    describeDraft();
  }
  function describeDraft() {
    const showingLocal = local && (proposal === local || (local.group && proposal === local.group));
    repeat.hidden = !showingLocal || !local.group || draft.value !== proposal.sql;
    if (!repeat.hidden) {
      repeat.textContent = proposal === local ? `同时修正 ${local.group.count} 处` : '仅改报错位置';
    }
    disagreement.hidden = !local || !modelProposal || (!showingLocal && proposal !== modelProposal) ||
      (showingLocal ? proposal : local).sql === modelProposal.sql || text() !== proposal?.sql;
    if (!disagreement.hidden) {
      disagreement.querySelector('span').textContent = showingLocal ?
        '当前查看本地建议，模型给出了不同改法。' : `模型建议与本地拼写候选 ${local.spelling.after} 不同，请核对字段含义。`;
      alternative.textContent = showingLocal ? '查看模型建议' : '查看本地建议';
    }
    const currentSql = text();
    const selected = proposal?.sql === currentSql ? proposal : null;
    sources.hidden = !choices.size || (currentSql !== original && !choices.has(selected));
    for (const [choice, control] of choices) control.setAttribute('aria-pressed', String(choice === selected));
    reason.textContent = selected ? selected.reason : currentSql !== original
      ? '本地草稿已更改，请重新预演。' : choices.size
        ? '这些来源都有同名列。选择后可查看差异，再到副本验证结果。'
        : '编辑修复草稿后，可在副本中验证。';
    sync();
  }
  function propose(value) {
    proposal = value;
    draft.value = value.sql;
    setEdit(false);
    changed();
  }
  repeat.addEventListener('click', () => {
    if (job || !valid() || repeat.hidden || draft.value !== proposal?.sql) return;
    touched = true;
    propose(proposal === local ? local.group : local);
  });
  alternative.addEventListener('click', () => propose(proposal === modelProposal ? local : modelProposal));
  draft.addEventListener('input', () => { touched = true; changed(); });
  edit.addEventListener('click', () => {
    touched = true;
    setEdit(draft.hidden, true);
    if (!draft.hidden) draft.focus();
  });
  reset.addEventListener('click', () => {
    touched = true;
    draft.value = original;
    setEdit(true); changed(); draft.focus();
  });
  const catalog = loadObjects().then(items => {
    if (!valid()) return;
    objects = items;
    for (const choice of columnChoices(original, failure.message, objects, context, from)) {
      const control = button('', null, () => {
        if (job || !valid() || text() === choice.sql) return;
        propose(choice);
        control.focus({ preventScroll:true });
      }, 'secondary-btn');
      const value = element('code', choice.label);
      value.dir = 'ltr';
      control.append(value);
      control.title = `${choice.label} · ${choice.table}`;
      control.setAttribute('aria-label', `${choice.label}，来源表 ${choice.table}`);
      choices.set(choice, control);
      sources.append(control);
    }
    local = localRepair(original, failure.message, objects, context, from);
    if (!touched && local && document.activeElement !== draft) propose(local);
    // Metadata can arrive after manual edits or even a completed rehearsal.
    // Updating source choices must not invalidate a still-current report.
    else if (choices.size) describeDraft();
  }).catch(() => {
    if (valid() && !job && !reviewed) status(feedback, '表结构暂时不可用，可继续编辑或仅发送脱敏语句', 'warning');
  });
  suggest.addEventListener('click', async () => {
    if (requesting || job || !valid()) return;
    const beforeRequest = draft.value;
    touched = true;
    requesting = true;
    sync();
    let applied = false;
    try {
      const redacted = redactSql(original, failure.message, context, from);
      await catalog;
      if (!valid()) return;
      if (draft.value !== beforeRequest) {
        status(feedback, '草稿已更改，本次请求已取消。', 'warning');
        return;
      }
      const result = await requestSuggestion({
        ai, input: redacted.input, objects, identifiers: redacted.identifiers, current: () => valid() && draft.value === beforeRequest,
        privacy: `已替换 ${redacted.count} 处字面量或引号内容，已移除 ${redacted.comments} 条注释。只发送这一条语句、错误类别和勾选的表结构。请检查名称中是否含敏感信息。`,
      });
      if (!valid() || !result || draft.value !== beforeRequest) return;
      const { value, model } = result;
      if (!value.sql) throw Error(value.reason || '模型未给出确定的修复建议');
      const sql = redacted.restore(value.sql, result.payload.spelling);
      modelProposal = { sql, reason: `${model} · ${value.reason}` };
      propose(modelProposal);
      applied = true;
    } catch (error) {
      status(feedback, message(error), 'error');
      feedback.scrollIntoView({ block:'nearest' });
    } finally {
      requesting = false;
      sync();
      if (valid() && applied) (run.disabled ? edit : run).focus();
      else if (valid() && !dialog.contains(document.activeElement)) suggest.focus({ preventScroll:true });
    }
  });
  function showPreviewFailure(error) {
    const where = error?.statement?.number ? ` · 第 ${error.statement.number} 条` : '';
    const raw = draft.value;
    const problem = repairProblem(original, raw, error, objects, context);
    const hint = problem && postgresFailureHint(error.message, text(), error.sqlOffset);
    if (hint) {
      showDiagnostic(feedback, `预演未通过 · ${hint} · 原库未修改`, error.message, '副本错误');
    } else {
      status(feedback, `预演未通过${where} · ${message(error)}。原库未修改。`, 'error');
    }
    if (!problem) return;
    const currentDraft = () => !job && valid() && draft.value === raw;
    const locateDraft = () => {
      if (!currentDraft()) return;
      touched = true;
      if (draft.hidden) setEdit(true);
      selectProblem(draft, problem);
    };
    problemActions(feedback, problem, locateDraft, fix => {
      if (!currentDraft()) return;
      const previous = proposal;
      touched = true;
      proposal = fix;
      draft.value = fix.value;
      setEdit(false);
      changed();
      undoFix.hidden = false;
      undoFix.onclick = () => {
        if (job || !valid() || draft.value !== fix.value) return;
        proposal = previous;
        draft.value = raw;
        setEdit(true);
        changed();
        showPreviewFailure(error);
        locateDraft();
      };
      run.focus({ preventScroll: true });
    });
  }
  run.addEventListener('click', async () => {
    if (job) {
      stopping = true;
      run.textContent = '正在停止…';
      sync();
      void cancel(job);
      return;
    }
    const sql = text();
    if (!valid() || manual) return;
    try {
      validatePatch(original, sql, false, undefined, context);
      reviewed = null; report.hidden = true;
      setEdit(false);
      job = requestId();
      sync();
      run.textContent = '停止预演';
      status(feedback, docker ? '正在核对 Docker 隔离预演范围…' : '正在创建独立副本并执行 SQL…', 'pending');
      if (docker) await catalog;
      if (!valid() || stopping) {
        status(feedback, stopping ? '已停止预演，草稿已保留。' : '原语句或连接已改变，请重新打开修复窗口。', 'warning');
        return;
      }
      const result = await preview(sql, job, objects);
      if (!result) {
        status(feedback, '已取消预演，草稿已保留。');
        return;
      }
      if (!valid() || sql !== text()) return;
      if (stopping) throw Error('已停止预演');
      if (result.number !== failure.number) throw Error('语句位置已改变，请重新执行原脚本');
      reviewed = sql;
      status(feedback, '');
      renderReport(report, result);
      report.scrollIntoView({ block: 'nearest' });
    } catch (error) {
      if (stopping) status(feedback, '已停止预演，草稿已保留。');
      else if (valid() && sql === text()) showPreviewFailure(error);
      else status(feedback, '原语句或连接已改变，请重新打开修复窗口。', 'warning');
      feedback.scrollIntoView({ block: 'nearest' });
    } finally {
      job = null;
      stopping = false;
      run.replaceChildren(icon(docker ? 'Container' : 'FlaskConical'), reviewed ? '重新预演' : docker ? 'Docker 预演' : '副本预演');
      sync();
    }
  });
  accept.addEventListener('click', () => {
    if (job || reviewed == null || reviewed !== text() || !valid()) return;
    try { apply(reviewed); dialog.close(); } catch (error) { status(feedback, message(error), 'error'); }
  });
  dialog.addEventListener('close', () => { if (job) void cancel(job); });
  show();
  changed();
  // WebKit focuses the textarea on setSelectionRange. Set the initial
  // button focus afterwards so an asynchronous local suggestion cannot
  // leave keyboard events on the body when it hides the draft.
  revealIssue(false);
  suggest.focus({ preventScroll: true });
  return dialog;
}
