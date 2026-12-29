import { autoMapColumns, buildImportSql, buildInspectionRows, readTransferFile } from './data-transfer.js';
import { replicaSummary } from './ai/mysql-preview.js';
import { sqliteImportFields } from './sqlite-transfer.js';
import { createMappingEditor } from './ai/import-grid.js';
import { duplicateKeys, mappingIssue } from './ai/import.js';
import { element, icon, message, modal, renderTable, requestId, status } from './ai/dialog.js';

export function openDataImport({ file, format, table, driver, targetLabel, ai, onPreview, cancelPreview, onDiscard, saveIssues, onApply, onComplete }) {
  const sqlite = driver === 'sqlite', docker = driver === 'mysql';
  const smart = sqlite || docker;
  if (sqlite) table = { ...table, columns: sqliteImportFields(table) };
  const { dialog, find, show, lock } = modal({
    className: 'data-import-dialog', title: smart ? '智能导入' : '导入数据', subtitle: docker ? '仅新增记录 · 可在本机 Docker 隔离预演' : '仅新增记录，保留已有数据', symbol: 'FileSpreadsheet',
    body: `<div class="kb-source-panel">
      <div class="kb-file"><small data-format></small><strong class="data-import-file kb-ellipsis"></strong></div>
      <i data-kb-icon="ArrowRight" data-size="18"></i>
      <div class="kb-file"><small>目标表</small><strong class="data-import-target kb-ellipsis"></strong></div>
      <div class="data-import-options">
        <label data-delimiter-label>分隔符<select data-delimiter aria-label="分隔符"><option value=",">逗号</option><option value="\t">制表符</option><option value=";">分号</option></select></label>
        <label data-sheet-label hidden>工作表<select data-sheet aria-label="工作表"></select></label>
      </div>
    </div>
    <section class="kb-mapping" aria-label="字段映射"></section>
    <div class="kb-row kb-preview-toolbar"><strong>数据预览</strong><small data-range></small>
      <span class="kb-spacer"></span><button class="kb-link" type="button" data-inspect hidden><i data-kb-icon="ScanEye"></i>逐行检查</button>
    </div>
    <div class="data-import-preview kb-grid" tabindex="0" aria-label="导入数据预览"></div>
    <div class="kb-row kb-import-links"><details class="data-import-sql"><summary>查看 INSERT SQL</summary><pre class="selectable-text" tabindex="0"></pre></details>
      <details class="kb-import-help"><summary>文件与空值规则</summary>
        <div>首行为字段名。CSV 和 TXT 中未加引号的 \\N 表示 NULL。空字符串单独保留，跳过列或省略 JSON 属性即可使用默认值。
          <span data-sqlite-note>SQLite 的 BLOB 请用 0x 开头的十六进制文本。长整数请在 Excel 中存为文本。</span>
        </div></details></div>
    <div class="kb-status" data-duplicate hidden role="status"></div>
    <div data-risk class="kb-risk" hidden><ul></ul><label class="kb-check"><input type="checkbox" data-ack><span></span></label></div>
    <section class="kb-issues" hidden>
      <div class="kb-row"><strong></strong><button type="button" class="kb-link" data-download>导出问题行 JSON</button></div>
      <div class="kb-grid" tabindex="0" aria-label="问题行"></div>
      <small>按数据记录从 1 开始编号。只检查即时约束，延迟外键和整批结果以试导入为准。</small>
    </section>
    <div class="import-trial kb-status" role="status" hidden></div>
    <div class="kb-replica-note" hidden></div>`,
    actions: `<button type="button" class="secondary-btn" data-trial disabled><i data-kb-icon="FlaskConical"></i>试导入</button>
      <div class="data-import-feedback kb-grow" role="status" aria-live="polite"></div>
      <button type="button" class="kb-link" data-jump-risk hidden>核对风险</button>
      <button class="secondary-btn" type="button" data-close>取消</button>
      <button class="primary-btn" type="button" data-apply disabled>确认导入</button>`,
  });
  const trial = find('[data-trial]'), inspect = find('[data-inspect]'), report = find('.import-trial');
  const issues = find('.kb-issues'), download = find('[data-download]');
  const delimiter = find('[data-delimiter]'), sheet = find('[data-sheet]');
  const mappingPanel = find('.kb-mapping'), preview = find('.data-import-preview');
  const feedback = find('.data-import-feedback'), apply = find('[data-apply]');
  const ack = find('[data-ack]'), risk = find('[data-risk]'), duplicate = find('[data-duplicate]');
  const sqlPreview = find('.data-import-sql pre'), formatLabel = find('[data-format]');
  const setLabel = (selector, text) => { const node = find(selector); node.textContent = text; node.title = text; };
  setLabel('.data-import-target', targetLabel);
  setLabel('.data-import-file', file.name);
  find('[data-sqlite-note]').hidden = !smart;
  if (docker) {
    find('[data-sqlite-note]').textContent = '二进制字段使用 0x 开头的十六进制文本。Excel 长整数请存为文本。';
    find('.kb-issues small').textContent = '从第一条数据开始编号。已通过的记录仅保留在本次检查的副本中，正式导入前请重新试导入。';
  }
  find('[data-delimiter-label]').hidden = !['csv', 'txt'].includes(format);
  delimiter.value = format === 'txt' ? '\t' : ',';
  const replica = find('.kb-replica-note');
  trial.hidden = !smart;
  inspect.hidden = !onPreview;
  trial.title = onPreview ? docker ? '先确认复制范围，再在同版本 Docker 实例验证新增记录' : '在独立内存副本中验证全部数据，数据库上限 32 MiB' : '结束当前手动事务后可试导入';
  inspect.title = '在独立副本逐条定位唯一键及其他即时约束冲突';
  let data, mapping = [], sql = '', busy, generation = 0, editor, assisted = 0, approved = false;
  let job, conflicts = [], pendingCount = 0, compileError = "";
  const jumpRisk = find('[data-jump-risk]');
  jumpRisk.addEventListener('click', () => { ack.focus(); risk.scrollIntoView({ block: 'center' }); });
  function notify(text, error = false) {
    feedback.textContent = text;
    feedback.title = text;
    feedback.classList.toggle('error', error);
  }
  let ticket = '', needsNewTrial = false, outcomeUnknown = false, expiresAt = 0, expiryTimer;
  function clearTicket() {
    clearTimeout(expiryTimer);
    expiresAt = 0;
    if (ticket) onDiscard?.(ticket);
    ticket = '';
    replica.hidden = true;
    replica.replaceChildren();
  }
  function expireTicket() {
    if (!ticket || !dialog.open || busy) return;
    clearTicket();
    approved = false;
    needsNewTrial = true;
    status(report, '上次预演已过期，映射已保留。请重新试导入。', 'warning');
    showState();
  }
  const mustPreview = () => Boolean((assisted || needsNewTrial) && onPreview && !approved);
  function sync() {
    if (outcomeUnknown) {
      apply.disabled = trial.disabled = inspect.disabled = sheet.disabled = delimiter.disabled = ack.disabled = true;
      mappingPanel.inert = true;
      apply.textContent = '请先核对结果';
      lock(false);
      return;
    }
    apply.disabled = Boolean(busy || pendingCount || conflicts.length || !sql || mustPreview() || (!risk.hidden && !ack.checked));
    jumpRisk.hidden = risk.hidden || ack.checked;
    jumpRisk.disabled = Boolean(busy);
    trial.disabled = Boolean(pendingCount || !sql || !onPreview || (busy && busy !== 'preview'));
    inspect.disabled = Boolean(pendingCount || !sql || !onPreview || (busy && busy !== 'inspect'));
    apply.textContent = busy === 'apply' ? '正在导入…' :
      docker && approved ? `确认写入原库 · ${data.rows.length.toLocaleString()} 行` : '确认导入';
    trial.replaceChildren(icon(docker ? 'Container' : 'FlaskConical'), busy === 'preview' ? '停止试导入' :
      approved ? '重新试导入' : docker ? 'Docker 试导入' : '试导入');
    inspect.replaceChildren(icon('ScanEye'), busy === 'inspect' ? '停止检查' : '逐行检查');
    trial.classList.toggle('kb-recommended', mustPreview());
    delimiter.disabled = sheet.disabled = download.disabled = Boolean(busy);
    mappingPanel.inert = Boolean(busy);
    ack.disabled = Boolean(busy);
    lock(busy === 'apply');
  }
  function readyText() {
    if (pendingCount) return `请采纳或忽略剩余 ${pendingCount} 项建议，再核对导入数据`;
    if (compileError) return compileError;
    if (conflicts.length) return `有 ${conflicts.length} 条问题记录，请修正后重新试导入`;
    if (mustPreview() && !assisted) return '请重新试导入后确认写入';
    if (mustPreview()) return `已采纳 ${assisted} 项建议，请先在副本试导入`;
    if (smart && !onPreview) return '手动事务中，提交或回滚后可使用副本预演';
    return `${data.rows.length.toLocaleString()} 行 · ${mapping.filter(Boolean).length} 个目标字段${approved ? ' · 副本已验证' : ''}`;
  }
  function invalidate() {
    clearTicket();
    // After opting into Docker, changing a field must not silently switch
    // the same import back to an unverified direct write.
    approved = false;
    conflicts = [];
    issues.hidden = risk.hidden = true;
    ack.checked = false;
    status(report, '');
    status(duplicate, '');
  }
  function showState() {
    notify(readyText(), Boolean(compileError && !pendingCount));
    sync();
  }
  function compile(next, count, pending) {
    pendingCount = pending;
    compileError = '';
    mapping = next;
    assisted = count;
    invalidate();
    try {
      sql = buildImportSql(data, mapping, table, driver);
      sqlPreview.textContent = sql.length > 16000 ? sql.slice(0, 16000) + '\n-- 预览已省略后续内容，导入将使用全部数据。' : sql;
      if (smart) {
        const duplicates = duplicateKeys(data, table.columns, mapping, driver);
        if (duplicates.length) {
          const { row, first } = duplicates[0];
          status(duplicate, `文件中有 ${duplicates.length} 条主键重复记录。第 ${row} 条与第 ${first} 条相同，请核对原文件。`, 'warning');
        }
        const fields = new Map(table.columns.map(field => [field.name, field]));
        const risks = [];
        for (const profile of editor.profiles) {
          const field = fields.get(mapping[profile.id]);
          const issue = field && mappingIssue(profile, field);
          if (issue?.requiresAcknowledgement) {
            risks.push(element('li', `${profile.name} → ${field.name} · ${issue.message}`));
          }
        }
        if (risks.length) {
          risk.hidden = false;
          find('[data-risk] ul').replaceChildren(...risks);
          find('[data-risk] span').textContent = `已核对 ${risks.length} 列类型或单位风险，确认按当前值导入，不自动换算`;
        }
      }
    } catch (error) {
      sql = ''; sqlPreview.textContent = '';
      compileError = message(error);
    }
    showState();
  }
  async function load() {
    const ticket = ++generation;
    const current = () => ticket === generation && dialog.open;
    sql = ''; data = null; pendingCount = assisted = 0; compileError = ''; mapping = []; mappingPanel.replaceChildren(); preview.replaceChildren();
    sqlPreview.textContent = ''; find('[data-range]').textContent = '';
    formatLabel.textContent = format.toUpperCase();
    invalidate(); sync(); notify('正在读取文件…');
    try {
      const parsed = await readTransferFile(file, { format, delimiter: delimiter.value, sheet: Number(sheet.value || 0) });
      if (!current()) return;
      data = parsed;
      if (parsed.sheets) {
        const index = sheet.value || '0';
        sheet.replaceChildren(...parsed.sheets.map((name, i) => new Option(name, String(i))));
        sheet.value = index;
        find('[data-sheet-label]').hidden = parsed.sheets.length < 2;
      }
      if (parsed.error) throw Error(parsed.error);
      if (!data.rows.length) throw Error('没有可导入的数据行，请检查文件或工作表');
      const size = data.rows.length;
      formatLabel.textContent = `${format.toUpperCase()} · ${size.toLocaleString()} 行 · ${data.columns.length} 列`;
      find('[data-range]').textContent = size > 10 ? `前 10 行，共 ${size.toLocaleString()} 行` : `全部 ${size} 行`;
      renderTable(preview, data.columns, data.rows.slice(0, 10), { numbers: true });
      editor = createMappingEditor({ host: mappingPanel, data, fields: table.columns, smart: smart && (!docker || Boolean(onPreview)),
        ai: onPreview ? ai : null, current, changed: compile,
        pendingChanged(count) {
          if (pendingCount === count) return;
          pendingCount = count;
          showState();
        },
      });
      editor.start(autoMapColumns(data.columns, table.columns));
    } catch (error) { if (current()) notify(`读取失败：${message(error)}`, true); }
  }
  delimiter.addEventListener('change', load);
  sheet.addEventListener('change', load);
  ack.addEventListener('change', sync);
  for (const details of dialog.querySelectorAll('details')) {
    details.addEventListener('toggle', () => {
      if (details.open) details.scrollIntoView({ block: 'nearest' });
    });
  }
  function cancelJob() {
    if (job) void cancelPreview?.(job);
    job = null;
  }
  dialog.addEventListener('close', () => { generation++; cancelJob(); clearTicket(); });
  async function rehearse(locate) {
    if (busy) { if (job) cancelJob(); return; }
    if (!sql || !onPreview || pendingCount) return;
    if (docker) needsNewTrial = true;
    clearTicket();
    approved = false;
    busy = locate ? 'inspect' : 'preview';
    issues.hidden = true;
    job = requestId();
    sync();
    notify(readyText());
    status(report, docker ? '正在核对 Docker 隔离预演范围…' : locate ? '正在副本中逐条核对…' : '正在内存副本中验证，不写入原库…', 'pending');
    report.scrollIntoView({ block: 'nearest' });
    try {
      const rows = locate && sqlite ? buildInspectionRows(data, mapping, table) : undefined;
      const result = await onPreview({ sql: rows ? '' : sql, rowCount: data.rows.length, rows, locate, queryId: job });
      if (!dialog.open || !job) {
        if (result?.ticket) onDiscard?.(result.ticket);
        if (!dialog.open) return;
      }
      if (!result) {
        issues.hidden = !conflicts.length;
        status(report, '已取消预演，当前映射已保留。');
        return;
      }
      if (result.replica) {
        replica.hidden = false;
        replica.replaceChildren(icon('Container'), replicaSummary(result.replica));
      }
      if (!job) throw Error('操作已停止');
      if (locate) {
        conflicts = result.issues;
        if (conflicts.length) {
          const problemRows = conflicts.slice(0, 100).map(issue => [issue.row, issue.message]);
          find('.kb-issues strong').textContent = `发现 ${conflicts.length} 条问题记录${conflicts.length > 100 ? ' · 显示前 100 条' : ''}`;
          renderTable(find('.kb-issues .kb-grid'), ['数据序号', '原因'], problemRows);
          download.hidden = !saveIssues;
          issues.hidden = false;
        }
        status(report, conflicts.length ? '检查完成，未写入原库。请修正原文件或调整映射后重新试导入。' :
          '未发现逐行冲突。请试导入以检查整批写入和延迟约束。', conflicts.length ? 'warning' : 'success');
      } else {
        const { direct, total, elapsedMs } = result;
        if (docker && !result.ticket) throw Error('缺少隔离预演确认，请重新试导入');
        if (direct !== data.rows.length || result.issues != null) throw Error('预演写入行数与原文件不一致');
        const extra = total > direct ? `，触发器等额外产生 ${total - direct} 次行变动` : '';
        const duration = docker ? `${(elapsedMs / 1000).toFixed(1)} s` : `${Number(elapsedMs).toFixed(1)} ms`;
        status(report, `试导入通过 · 写入 ${direct} 行${extra} · ${duration}。原库未修改，正式导入时将重新校验。`, 'success');
        conflicts = [];
        ticket = result.ticket || '';
        if (ticket) {
          expiresAt = Date.now() + result.validForMs;
          expiryTimer = setTimeout(expireTicket, result.validForMs);
          replica.append(element('span', `· 确认有效期 ${Math.floor(result.validForMs / 60000)} 分钟`));
        }
        approved = true;
      }
      notify(readyText());
    } catch (error) {
      issues.hidden = !conflicts.length;
      status(report, `${locate ? '逐行检查失败' : '试导入未通过'} · ${message(error)}。原库未修改。`, 'error');
    } finally {
      busy = job = null;
      sync();
      (replica.hidden ? report : replica).scrollIntoView({ block: 'nearest' });
    }
  }
  trial.addEventListener('click', () => void rehearse(false));
  inspect.addEventListener('click', () => void rehearse(true));
  download.addEventListener('click', async () => {
    if (!conflicts.length || !saveIssues || busy) return;
    const records = conflicts.map(({ row, message }) => ({
      row, message, values: data.rows[row - 1], omitted: data.rows[row - 1].flatMap((v, i) => v === undefined ? [i] : []),
    }));
    try {
      const saved = await saveIssues(JSON.stringify({ columns: data.columns, records }));
      if (saved) notify('问题行已导出到本机');
    } catch (error) { notify(message(error), true); }
  });
  apply.addEventListener('click', async () => {
    if (busy || !sql || apply.disabled) return;
    if (ticket && Date.now() >= expiresAt) return expireTicket();
    busy = 'apply'; sync();
    status(report, '');
    let outcome;
    try {
      if (docker && (approved || assisted || needsNewTrial) && !ticket) throw Error('请先完成隔离试导入');
      outcome = await onApply({ sql, rowCount: data.rows.length, ticket });
    } catch (error) {
      clearTicket();
      approved = false;
      const detail = message(error);
      if (detail.includes('[TX_OUTCOME_UNKNOWN]')) {
        outcomeUnknown = true;
        notify('提交结果待核对，请关闭窗口并刷新原表。', true);
        status(report, detail.replace('[TX_OUTCOME_UNKNOWN]', '').trim(), 'error');
      } else notify(`导入失败 · ${detail}。映射已保留，请核对后重试。`, true);
      return;
    } finally { busy = null; sync(); }
    dialog.close();
    await onComplete?.(outcome);
  });
  show();
  void load();
  return dialog;
}
