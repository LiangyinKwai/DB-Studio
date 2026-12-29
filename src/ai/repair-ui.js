import { replicaSummary } from './mysql-preview.js';
import { renderDiff } from './diff.js';
import { element, icon, message, modal, renderTable, requestId, status } from './dialog.js';
import { localRepair, mysqlFailureHint, normalizePatch, redactSql, validatePatch } from './repair.js';
import { requestSuggestion } from './request.js';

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
    [result.replica ? '写入行数' : '整批直接写入', `${result.direct} 行`],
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
  if (result.rolledBack) node.append(element('div', '脚本以 ROLLBACK 结束，以上为回滚前的行变动。'));
  if (result.schemaChanged) node.append(element('div', '整批执行还会改变数据库结构，请核对其余语句。'));
  if (result.columns.length && result.rows.length) {
    const details = element('details');
    const table = element('div', null, 'kb-grid');
    table.tabIndex = 0;
    renderTable(table, result.columns, result.rows);
    details.append(element('summary', `查看第 ${result.number} 条返回样例 · 最多 5 行 × 8 列`), table);
    details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block: 'nearest' }); });
    node.append(details);
  }
  node.hidden = false;
}

export function openRepair({ ai, original, failure, current, loadObjects, preview, cancel, apply, manual, batch, context = { dialect: 'sqlite' } }) {
  const docker = context.dialect !== 'sqlite';
  const engine = context.dialect === 'mariadb' ? 'MariaDB' : 'MySQL';
  const { dialog, find, show } = modal({
    className: 'ai-repair', title: 'SQL 修复', symbol: 'WandSparkles',
    subtitle: `${failure.target} · 第 ${failure.number} 条 · 第 ${failure.line} 行`,
    body: `<div class="kb-status" data-diagnostic></div>
      <div class="kb-row kb-patch-tools">
        <div class="kb-note kb-grow" data-reason aria-live="polite"></div>
        <button type="button" data-suggest class="secondary-btn"><i data-kb-icon="Sparkles"></i>获取 AI 建议</button>
      </div>
      <div class="kb-row kb-disagreement" hidden>
        <span class="kb-grow"></span>
        <button type="button" class="kb-link" data-alternative></button>
      </div>
      <div class="kb-comparison">
        <section><div class="kb-code-header"><strong>原语句</strong><span>只读</span></div>
          <pre class="selectable-text" tabindex="0" data-before aria-label="原语句"></pre></section>
        <section><div class="kb-code-header"><strong data-label>修复草稿</strong>
          <span class="kb-spacer"></span>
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
  const diagnostic = find('[data-diagnostic]');
  const hint = docker && mysqlFailureHint(failure.message);
  status(diagnostic, hint || failure.message, 'error');
  if (hint) {
    const details = element('details', null, 'kb-diagnostic');
    const summary = element('summary');
    summary.append(element('span', hint), element('span', '原始错误'));
    details.append(summary, element('div', failure.message, 'selectable-text'));
    diagnostic.lastElementChild.replaceWith(details);
  }
  find('[data-scope]').textContent = manual
    ? '存在未提交的事务。请先提交或回滚，再从原报错处重新打开修复。'
    : docker ? `在本机 Docker 的 ${engine} 隔离副本预演${batch ? '完整事务脚本' : '当前语句'}。请先核对复制范围。预演期间只读源库。`
    : `仅在 SQLite 内存副本中预演${batch ? '原执行范围内的整批 SQL' : '当前语句'}。副本上限 32 MiB，预演通过仍需核对结果是否符合预期。`;
  draft.value = original;
  before.textContent = original;
  let reviewed, job, proposal, local, modelProposal, objects = [], touched = false, stopping = false;
  const alternative = find('[data-alternative]'), disagreement = find('.kb-disagreement');
  const text = () => normalizePatch(original, draft.value);
  const valid = () => dialog.open && current();
  function sync() {
    const changed = text() !== original && Boolean(text());
    reset.disabled = Boolean(job) || (!changed && draft.value === original);
    draft.disabled = edit.disabled = suggest.disabled = alternative.disabled = Boolean(job);
    run.disabled = stopping || (!job && (manual || !changed || !valid()));
    accept.disabled = Boolean(job) || !valid() || reviewed == null || reviewed !== text();
  }
  function setEdit(editing) {
    draft.hidden = !editing;
    after.hidden = editing;
    edit.textContent = editing ? '查看差异' : '编辑草稿';
    find('[data-label]').textContent = editing ? '修复草稿' : '修复后';
    find('[data-plain]').hidden = editing || renderDiff(before, after, original, text(), context.dialect);
    if (editing) before.textContent = original;
  }
  for (const source of [before, after]) {
    source.addEventListener('scroll', () => {
      if (after.hidden) return;
      const other = source === before ? after : before;
      const range = source.scrollHeight - source.clientHeight;
      if (range > 0) other.scrollTop = source.scrollTop / range * (other.scrollHeight - other.clientHeight);
    });
  }
  if (docker) run.replaceChildren(icon('Container'), 'Docker 预演');
  run.title = '在副本中验证当前草稿（Ctrl 或 ⌘ + Enter）';
  dialog.addEventListener('keydown', event => {
    if (!event.isComposing && !event.repeat && (event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!run.disabled && !job) run.click();
    }
  });
  function changed() {
    reviewed = null;
    report.hidden = true;
    report.replaceChildren();
    status(feedback, '');
    disagreement.hidden = !local || !modelProposal || local.sql === modelProposal.sql || text() !== proposal?.sql;
    if (!disagreement.hidden) {
      const showingLocal = proposal === local;
      disagreement.querySelector('span').textContent = showingLocal ?
        '当前查看本地建议，模型给出了不同改法。' : `模型建议与本地拼写候选 ${local.spelling.after} 不同，请核对字段含义。`;
      alternative.textContent = showingLocal ? '查看模型建议' : '查看本地建议';
    }
    reason.textContent = proposal?.sql === text() ? proposal.reason : text() === original
      ? '可以先在右侧修改，也可以请求模型建议。' : '本地草稿已更改，请重新预演。';
    sync();
  }
  function propose(value) {
    proposal = value;
    draft.value = value.sql;
    setEdit(false);
    changed();
  }
  alternative.addEventListener('click', () => propose(proposal === local ? modelProposal : local));
  draft.addEventListener('input', () => { touched = true; changed(); });
  edit.addEventListener('click', () => {
    touched = true;
    setEdit(draft.hidden);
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
    local = localRepair(original, failure.message, objects, context);
    if (!touched && local) propose(local);
  }).catch(() => {
    if (valid()) status(feedback, '表结构暂时不可用，可继续编辑或仅发送脱敏语句', 'warning');
  });
  suggest.addEventListener('click', async () => {
    touched = true;
    try {
      const redacted = redactSql(original, failure.message, context);
      suggest.disabled = true;
      await catalog;
      if (!valid()) return;
      const result = await requestSuggestion({
        ai, input: redacted.input, objects, identifiers: redacted.identifiers, current: valid,
        privacy: `已替换 ${redacted.count} 处字面量或引号内容，已移除 ${redacted.comments} 条注释。只发送这一条语句、错误类别和勾选的表结构。请检查名称中是否含敏感信息。`,
      });
      if (!valid() || !result) return;
      const { value, model } = result;
      if (!value.sql) throw Error(value.reason || '模型未给出确定的修复建议');
      const sql = redacted.restore(value.sql, result.payload.spelling);
      modelProposal = { sql, reason: `${model} · ${value.reason}` };
      propose(modelProposal);
      run.focus();
    } catch (error) {
      status(feedback, message(error), 'error');
    } finally { sync(); }
  });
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
      const where = error?.statement?.number ? ` · 第 ${error.statement.number} 条` : '';
      status(feedback, `预演未通过${where} · ${message(error)}。原库未修改。`, 'error');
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
  suggest.focus();
  return dialog;
}
