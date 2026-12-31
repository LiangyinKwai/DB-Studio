import { offerImportBatch } from './ai/import-batch.js';
import { encodeIssueFile } from './import-issues.js';
import { createImportDraft } from './import-draft.js';
import { editImportCell, enumIssueGroups, reviewCorrections, reviewDecimals } from './ai/import-cell.js';
import { ImportCellError } from './import-sql.js';
import { autoMapColumns, createImportCompiler, buildInspectionRows, MAX_IMPORT_BYTES } from './data-transfer.js';
import { encodings } from './import-text.js';
import { readImportFile } from './import-reader.js';
import { replicaSummary } from './ai/docker-preview.js';
import { sqliteImportFields } from './sqlite-transfer.js';
import { pinImportSource, reviewTime, showCountdown, showInsertSample, showSequenceWarnings } from './ai/import-confirmation.js';
import { createRecordReview } from './ai/import-preview.js';
import { createMappingEditor } from './ai/import-grid.js';
import { timeReview } from './ai/import-time.js';
import { showTimeReview } from './ai/time-review.js';
import { reviewDuplicateKeys } from './ai/import-duplicates.js';
import { duplicateKeys, mappingIssue } from './ai/import.js';
import { button, element, icon, message, modal, requestId, status } from './ai/dialog.js';

export function openDataImport({ file, format, table, driver, targetLabel, ai, onPreview, cancelPreview, onDiscard, saveIssues, onApply, onComplete }) {
  const sqlite = driver === 'sqlite', postgres = driver === 'postgres', docker = driver === 'mysql' || postgres;
  const smart = sqlite || docker, ordinary = !postgres || table.kind === 'table';
  if (sqlite) table = { ...table, columns: sqliteImportFields(table) };
  const { dialog, find, show, lock } = modal({
    className: 'data-import-dialog', title: '导入数据', subtitle: docker && onPreview ? '仅新增记录 · 可在本机 Docker 隔离预演' : '仅新增记录，保留已有数据', symbol: 'FileSpreadsheet',
    body: `<div class="kb-source-panel">
      <div class="kb-file"><small data-format></small><strong class="data-import-file kb-ellipsis"></strong></div>
      <i data-kb-icon="ArrowRight" data-size="18"></i>
      <div class="kb-file"><small class="data-import-location kb-ellipsis"></small><strong class="data-import-target"></strong></div>
      <div class="data-import-options">
        <label data-encoding-label>编码<select data-encoding aria-label="文件编码"><option value="auto">自动识别</option></select></label>
        <label data-delimiter-label>分隔符<select data-delimiter aria-label="分隔符"><option value=",">逗号</option><option value="\t">制表符</option><option value=";">分号</option><option value="|">竖线</option></select></label>
        <label data-sheet-label hidden>工作表<select data-sheet aria-label="工作表"></select></label>
      </div>
    </div>
    <div class="kb-row kb-active-batch" role="status" hidden>
      <i data-kb-icon="FileSpreadsheet"></i><span class="kb-grow"></span>
      <button type="button" class="kb-link" data-restore-all>恢复整批</button>
    </div>
    <div class="kb-status" data-file-status role="status" hidden></div>
    <section class="kb-mapping" aria-label="字段映射"></section>
    <div class="kb-row kb-preview-toolbar"><strong>数据预览</strong><small data-range role="status"></small>
      <div data-record-pages class="kb-row kb-pager" hidden></div>
      <input type="text" inputmode="numeric" maxlength="6" aria-label="跳至数据序号，按回车定位" title="输入数据序号后按回车定位" data-row-jump hidden>
      <span class="kb-spacer"></span>
      <button class="kb-link" type="button" data-back-to-issues hidden>返回问题列表</button>
      <button class="kb-link" type="button" data-locate-field aria-keyshortcuts="Alt+ArrowUp" disabled><i data-kb-icon="LocateFixed"></i>定位映射</button>
      <button class="kb-link" type="button" data-edit-cell disabled>修正单元格</button>
      <button class="kb-link" type="button" data-inspect hidden><i data-kb-icon="ScanEye"></i>逐行检查</button>
    </div>
    <div class="data-import-preview kb-grid" tabindex="0" aria-label="导入数据预览，方向键选择单元格，Home 和 End 定位首尾列，PageUp 和 PageDown 翻页，回车修正，Alt 加上箭头定位映射"></div>
    <div class="kb-row kb-revisions" data-revisions hidden>
      <span data-revision-count class="kb-grow" role="status"></span>
      <button class="kb-link" type="button" data-compare-cells><i data-kb-icon="GitCompareArrows"></i>核对修正</button>
      <button class="kb-link" type="button" data-next-cell>下一处</button>
      <button class="kb-link" type="button" data-undo-cell><i data-kb-icon="Undo2"></i>撤销修正</button>
      <button class="kb-link" type="button" data-redo-cell>重做</button>
    </div>
    <div class="kb-row kb-import-links"><details class="data-import-sql"><summary>查看 INSERT SQL</summary><pre class="selectable-text" tabindex="0"></pre></details>
      <details class="kb-import-help"><summary>文件与空值规则</summary>
        <div>首行为字段名。CSV 和 TXT 中未加引号的 \\N 表示 NULL。空字符串单独保留，跳过列或省略 JSON 属性即可使用默认值。
          <span data-sqlite-note>SQLite 的 BLOB 请用 0x 开头的十六进制文本。长整数请在 Excel 中存为文本。</span>
        </div></details></div>
    <div class="kb-status" data-duplicate hidden role="status"></div>
    <div data-risk class="kb-risk" hidden><ul></ul><label class="kb-check"><input type="checkbox" data-ack><span></span></label></div>
    <section class="kb-issues" hidden>
      <div class="kb-row kb-issue-toolbar"><strong role="status"></strong><div data-issue-pages class="kb-row kb-pager" hidden></div>
        <select aria-label="按目标字段和原因筛选问题" data-issue-filter hidden></select>
        <span class="kb-spacer"></span><button type="button" class="kb-link" data-download>导出问题行 JSON</button>
        <button type="button" class="secondary-btn" data-separate hidden>分开处理</button></div>
      <div class="kb-grid" tabindex="0" aria-label="问题行"></div>
      <small class="kb-recheck" hidden>下列为上次检查的位置。可逐条修正后重新检查，当前结果以新的试导入为准。</small>
      <small data-issue-note>按数据记录从 1 开始编号。只检查即时约束，延迟外键和整批结果以试导入为准。</small>
    </section>
    <div class="import-trial kb-status" role="status" hidden></div>
    <div class="kb-replica-note" hidden></div>
    <details class="kb-insert-sample" hidden></details>
    <div class="kb-status" data-sample-warning role="status" hidden></div>
    <div class="kb-status" data-time-risk role="status" hidden></div>
    <div class="kb-note" data-sequence hidden><i data-kb-icon="CircleAlert" data-size="16"></i><span></span></div>
    <section class="kb-risk kb-sequence-risk" data-number-risk hidden aria-label="自增编号预警">
      <div data-number-list></div>
      <label class="kb-check" hidden><input type="checkbox" data-number-ack>我已核对下次自动取号的风险，仍要按当前编号导入</label>
    </section>`,
    actions: `<button type="button" class="secondary-btn" data-trial disabled><i data-kb-icon="FlaskConical"></i>试导入</button>
      <div class="data-import-feedback kb-grow" role="status" aria-live="polite"></div>
      <button type="button" class="kb-link" data-jump-error hidden><i data-kb-icon="LocateFixed"></i>定位原值</button>
      <button type="button" class="kb-link" data-jump-risk hidden>核对风险</button>
      <button class="secondary-btn" type="button" data-close>取消</button>
      <button class="primary-btn" type="button" data-apply disabled>确认导入</button>`,
  });
  const trial = find('[data-trial]'), inspect = find('[data-inspect]'), report = find('.import-trial');
  const issues = find('.kb-issues'), download = find('[data-download]');
  const batch = find('.kb-active-batch'), restoreAll = find('[data-restore-all]'), split = find('[data-separate]');
  const delimiter = find('[data-delimiter]'), sheet = find('[data-sheet]'), encoding = find('[data-encoding]');
  const delimited = ['csv', 'txt'].includes(format);
  for (const name of encodings) encoding.add(new Option(name, name));
  const mappingPanel = find('.kb-mapping');
  const canEdit = () => dialog.open && draft && !busy && !outcomeUnknown;
  const review = createRecordReview(find, {
    edit, changed, canEdit, locateField: index => editor?.locateField(index), review: reveal => reviewCorrections(draft, mapping, reveal),
  });
  const feedback = find('.data-import-feedback'), apply = find('[data-apply]');
  const ack = find('[data-ack]'), risk = find('[data-risk]'), duplicate = find('[data-duplicate]');
  const sqlPreview = find('.data-import-sql pre'), formatLabel = find('[data-format]');
  const setLabel = (selector, text) => { const node = find(selector); node.textContent = text; node.title = text; };
  setLabel('.data-import-location', `目标表 · ${targetLabel}`);
  setLabel('.data-import-target', table.name);
  setLabel('.data-import-file', file.name);
  pinImportSource(find, file.name, targetLabel, table.name);
  find('[data-sqlite-note]').hidden = !smart;
  if (postgres) {
    find('[data-sqlite-note]').textContent = 'bytea 可用 \\x 或 0x 开头的十六进制文本。数组支持 JSON 数组和 PostgreSQL 原生格式。Excel 长整数请存为文本。';
  } else if (docker) {
    find('[data-sqlite-note]').textContent = '二进制字段使用 0x 开头的十六进制文本。Excel 长整数请存为文本。';
    find('[data-issue-note]').textContent = '从第一条数据开始编号。已通过的记录仅保留在本次检查的副本中，正式导入前请重新试导入。';
  }
  find('[data-delimiter-label]').hidden = find('[data-encoding-label]').hidden = !delimited;
  delimiter.value = format === 'txt' ? '\t' : ',';
  const replica = find('.kb-replica-note');
  const sample = find('.kb-insert-sample'), sampleWarning = find('[data-sample-warning]');
  const timeRisk = find('[data-time-risk]');
  let timeInputs = null;
  function displayTimes(conversion) {
    showTimeReview(timeRisk, timeInputs, conversion, draft, review.reveal, canEdit);
  }
  const sequence = find('[data-sequence]');
  const numberRisk = find('[data-number-risk]'), numberAck = find('[data-number-ack]');
  const numberLabel = numberAck.closest('label');
  const unchecked = () => !risk.hidden && !ack.checked ? ack :
    !numberRisk.hidden && !numberLabel.hidden && !numberAck.checked ? numberAck : null;
  trial.hidden = !smart;
  inspect.hidden = !onPreview;
  trial.title = onPreview ? docker ? '先确认复制范围，再在同主版本 Docker 实例验证新增记录' : '在独立内存副本中验证全部数据，数据库上限 32 MiB' : '结束当前手动事务后可试导入';
  if (!ordinary) trial.title = '分区表暂不支持隔离预演';
  inspect.title = '在独立副本逐条定位唯一键及其他即时约束冲突';
  let data, draft, compileSql, mapping = [], sql = '', busy, generation = 0, editor, assisted = 0, approved = false;
  let job, savedFor, conflicts = [], enumChoices = [], matchingIssues, pendingCount = 0, compileError = null;
  const jumpRisk = find('[data-jump-risk]');
  jumpRisk.addEventListener('click', () => {
    const field = unchecked();
    field?.focus();
    field?.closest('.kb-risk').scrollIntoView({ block: 'center' });
  });
  function notify(text, error = false) {
    feedback.textContent = text;
    feedback.title = text;
    feedback.classList.toggle('error', error);
  }
  let ticket = '', needsNewTrial = false, outcomeUnknown = false, remaining, stopCountdown;
  function clearTicket() {
    stopCountdown?.();
    stopCountdown = null;
    showInsertSample(sample, null);
    status(sampleWarning, '');
    displayTimes();
    if (!numberRisk.hidden) sequence.hidden = !find('[data-sequence] span').textContent;
    numberRisk.hidden = numberLabel.hidden = true;
    numberAck.checked = false;
    find('[data-number-list]').replaceChildren();
    remaining = null;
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
    review.sync();
    timeRisk.inert = duplicate.inert = Boolean(busy || outcomeUnknown);
    split.hidden = !saveIssues || !conflicts.length || Boolean(draft?.excluded) || conflicts.length >= data.rows.length;
    split.disabled = restoreAll.disabled = Boolean(busy || pendingCount || outcomeUnknown);
    if (outcomeUnknown) {
      apply.disabled = trial.disabled = inspect.disabled = sheet.disabled = encoding.disabled = delimiter.disabled = ack.disabled = true;
      mappingPanel.inert = true;
      apply.textContent = '请先核对结果';
      lock(false);
      return;
    }
    apply.disabled = Boolean(busy || pendingCount || conflicts.length || !sql || mustPreview() || unchecked());
    jumpRisk.hidden = !unchecked();
    jumpRisk.disabled = Boolean(busy);
    trial.disabled = Boolean(pendingCount || !sql || !onPreview || (busy && busy !== 'preview'));
    inspect.disabled = Boolean(pendingCount || !sql || !onPreview || (busy && busy !== 'inspect'));
    apply.textContent = busy === 'apply' ? '正在导入…' :
      (docker || draft?.excluded) && approved ? `确认写入原库 · ${data.rows.length.toLocaleString()} 行` : '确认导入';
    trial.replaceChildren(icon(docker ? 'Container' : 'FlaskConical'), busy === 'preview' ? '停止试导入' :
      approved ? '重新试导入' : docker ? 'Docker 试导入' : '试导入');
    inspect.replaceChildren(icon('ScanEye'), busy === 'inspect' ? '停止检查' : '逐行检查');
    trial.classList.toggle('kb-recommended', mustPreview());
    delimiter.disabled = encoding.disabled = sheet.disabled = download.disabled = Boolean(busy);
    mappingPanel.inert = Boolean(busy);
    ack.disabled = numberAck.disabled = Boolean(busy);
    risk.inert = Boolean(busy);
    lock(busy === 'apply');
  }
  function readyText() {
    if (pendingCount) return `请采纳或忽略剩余 ${pendingCount} 项建议，再核对导入数据`;
    if (compileError) return message(compileError);
    if (conflicts.length) return `有 ${conflicts.length} 条问题记录，请修正后重新试导入`;
    if (approved && draft?.excluded) return `本批 ${data.rows.length.toLocaleString()} 行已验证 · 另存 ${draft.excluded.toLocaleString()} 行`;
    if (mustPreview() && draft?.excluded) return `本批 ${data.rows.length.toLocaleString()} 行，请重新试导入`;
    if (mustPreview() && !assisted) return '请重新试导入后确认写入';
    if (mustPreview()) return `已采纳 ${assisted} 项建议，请先在副本试导入`;
    if (!ordinary) return '分区表暂不支持隔离预演，可手动映射导入';
    if (smart && !onPreview) return '手动事务中，提交或回滚后可使用副本预演';
    return `${data.rows.length.toLocaleString()} 行 · ${mapping.filter(Boolean).length} 个目标字段${approved ? ' · 副本已验证' : ''}`;
  }
  function invalidate(keepLocations = false) {
    timeInputs = null;
    clearTicket();
    // After opting into Docker, changing a field must not silently switch
    // the same import back to an unverified direct write.
    approved = false;
    savedFor = null;
    conflicts = [];
    if (!keepLocations) {
      enumChoices = [];
      matchingIssues = null;
    }
    review.clearIssues(keepLocations);
    if (data?.issueHistory && !review.hasIssues) {
      review.setIssues(data.issueHistory, mapping, { fromFile: true });
    }
    issues.hidden = !review.hasIssues;
    risk.hidden = sequence.hidden = true;
    find('[data-risk] ul').replaceChildren();
    find('[data-sequence] span').textContent = '';
    ack.checked = false;
    status(report, '');
    status(duplicate, '');
  }
  function showState() {
    review.setInvalidCell(compileError instanceof ImportCellError ? compileError : null, pendingCount);
    notify(readyText(), Boolean(compileError && !pendingCount));
    sync();
  }
  function edit(cell) {
    const currentDraft = draft;
    const field = table.columns.find(item => item.name === mapping[cell.column]);
    editImportCell({
      draft, cell, field, driver, onChange: changed,
      choices: field && enumChoices.find(type => type.columns.includes(field.name)),
      matches: matchingIssues?.(cell),
      current: () => currentDraft === draft && canEdit(),
    });
  }
  function changed(cell) {
    if (!cell) return;
    if (onPreview) needsNewTrial = true;
    compile(mapping, assisted, pendingCount, cell.column);
    review.refresh(cell);
  }
  function compile(next, count, pending, editedColumn = null) {
    pendingCount = pending;
    compileError = null;
    mapping = next;
    assisted = count;
    // Revoke any prior approval before deriving samples and risks. Even an
    // invalid edit cannot leave a previous SQL string eligible for writing.
    sql = '';
    invalidate(editedColumn != null);
    try {
      if (editedColumn != null) editor.refreshColumn(editedColumn);
      sql = compileSql(data, mapping);
      sqlPreview.textContent = sql.length > 16000 ? sql.slice(0, 16000) + '\n-- 预览已省略后续内容，导入将使用全部数据。' : sql;
      if (postgres) {
        const generated = table.columns.filter(field => field.identity || /\bnextval\s*\(/i.test(field.defaultValue));
        if (generated.length) {
          const explicit = generated.some(field => mapping.includes(field.name));
          sequence.hidden = false;
          find('[data-sequence] span').textContent = explicit ?
            '已映射自增列。显式写入编号不会自动推进序列，请核对后续编号是否会冲突。' :
            '自增编号由原库分配。正式导入即使回滚，已分配的序列值也不会回退。';
        }
      }
      if (smart) {
        const duplicates = duplicateKeys(data, table.columns, mapping, driver);
        if (duplicates.length) {
          const { row, first } = duplicates[0];
          status(duplicate, `本批有 ${duplicates.length.toLocaleString()} 条记录的主键可能重复，例如第 ${row} 条与第 ${first} 条。`, 'warning');
          duplicate.append(button('核对重复', 'GitCompareArrows', () => {
            if (canEdit()) reviewDuplicateKeys({
              draft, mapping, fields:table.columns, pairs:duplicates, reveal:review.reveal,
            });
          }));
        }
        const fields = new Map(table.columns.map(field => [field.name, field]));
        const risks = [], times = [];
        for (const profile of editor.profiles) {
          const field = fields.get(mapping[profile.id]);
          const issue = field && mappingIssue(profile, field);
          if (issue?.time) times.push(issue.time);
          if (issue?.requiresAcknowledgement) {
            const item = element('li', `${profile.name} → ${field.name} · ${issue.message}`);
            if (issue.decimal) {
              const link = button('核对数值', 'GitCompareArrows', () => {
                if (canEdit()) reviewDecimals(draft, mapping, profile.id, issue.decimal, field.dataType, review.reveal);
              });
              link.setAttribute('aria-label', `核对 ${field.name} 的数值精度`);
              item.append(link);
            }
            risks.push(item);
          }
        }
        timeInputs = timeReview(times);
        displayTimes();
        if (risks.length) {
          risk.hidden = false;
          find('[data-risk] ul').replaceChildren(...risks);
          find('[data-risk] span').textContent = `已核对 ${risks.length} 列的类型、精度或单位风险，确认按当前值导入`;
        }
      }
    } catch (error) {
      sql = ''; sqlPreview.textContent = '';
      compileError = error;
    }
    showState();
  }
  function showRows() {
    data = draft.data;
    const size = data.rows.length;
    const label = draft.excluded ? '本批' : data.issueHistory ? '问题行' : format.toUpperCase();
    formatLabel.textContent = `${label} · ${size.toLocaleString()} 行 · ${data.columns.length} 列`;
    batch.hidden = !draft.excluded;
    batch.querySelector('span').textContent = draft.excluded ?
      `本批处理 ${size.toLocaleString()} 条，已另存 ${draft.excluded.toLocaleString()} 条问题记录待修正` : '';
    review.reset(draft);
  }
  function switchBatch() {
    needsNewTrial = true;
    showRows();
    editor.replaceRows(data);
    find('.kb-body').scrollTop = 0;
    // Wait until the split dialog has released its modal focus.
    requestAnimationFrame(() => {
      if (!canEdit()) return;
      const target = batch.hidden ? trial : restoreAll;
      if (!target.disabled) target.focus({ preventScroll: true });
    });
  }
  split.addEventListener('click', () => {
    if (split.disabled || split.hidden || !canEdit()) return;
    const inspected = conflicts;
    offerImportBatch({
      fileName: file.name, data, issues: inspected,
      saved: savedFor === inspected, save: saveIssues,
      current: () => canEdit() && conflicts === inspected && !pendingCount,
      separate: () => { draft.separate(inspected); switchBatch(); },
    });
  });
  restoreAll.addEventListener('click', () => {
    if (!canEdit() || !draft.excluded || restoreAll.disabled) return;
    draft.restoreAll();
    switchBatch();
  });
  const fileStatus = find('[data-file-status]');
  let loadedOptions, reader, manualDelimiter = false;
  function showSheets(names) {
    if (!names) return;
    sheet.replaceChildren(...names.map((name, i) => new Option(name, String(i))));
    sheet.value = loadedOptions.sheet;
    find('[data-sheet-label]').hidden = names.length < 2;
  }
  async function load(control) {
    reader?.abort();
    reader = new AbortController();
    if (control === delimiter) manualDelimiter = true;
    loadedOptions = { delimiter: delimiter.value, encoding: encoding.value, sheet: sheet.value || '0' };
    encoding.options[0].textContent = '自动识别';
    const ticket = ++generation;
    const current = () => ticket === generation && dialog.open;
    sql = '';
    data = draft = editor = compileSql = compileError = null;
    pendingCount = assisted = 0;
    mapping = [];
    mappingPanel.replaceChildren();
    review.reset();
    sqlPreview.textContent = '';
    batch.hidden = true;
    formatLabel.textContent = format.toUpperCase();
    invalidate(); sync();
    const size = file.size >= 1048576 ? `${(file.size / 1048576).toFixed(1)} MiB` : `${Math.ceil(file.size / 1024)} KiB`;
    dialog.classList.add('kb-no-rows');
    status(fileStatus, `正在本机读取 ${format.toUpperCase()} 文件 · ${size}`, 'pending');
    notify('关闭窗口可取消读取');
    try {
      const options = { format, sheet: Number(loadedOptions.sheet) };
      if (delimited) {
        options.encoding = loadedOptions.encoding;
        options.delimiter = manualDelimiter ? loadedOptions.delimiter : 'auto';
      }
      const parsed = await readImportFile(file, options, reader.signal);
      if (!current()) return;
      showSheets(parsed.sheets);
      if (parsed.error) throw Error(parsed.error);
      if (!parsed.rows.length) throw Error('没有可导入的数据行，请检查文件或工作表');
      draft = createImportDraft(parsed);
      compileSql = createImportCompiler(table, driver);
      dialog.classList.remove('kb-no-rows');
      status(fileStatus, '');
      if (delimited) {
        if (encoding.value === 'auto') encoding.options[0].textContent = `自动 · ${parsed.encoding}`;
        delimiter.value = loadedOptions.delimiter = parsed.delimiter;
        if (!manualDelimiter && parsed.delimiter !== (format === 'csv' ? ',' : '\t')) {
          const name = delimiter.selectedOptions[0].text;
          status(fileStatus, `已根据表头和数据行选择${name}分隔。请核对预览，必要时可在上方调整分隔符。`);
        }
      }
      showRows();
      if (data.issueHistory && onPreview) needsNewTrial = true;
      editor = createMappingEditor({ host: mappingPanel, data, driver, fields: table.columns, smart: smart && (!docker || Boolean(onPreview)),
        ai: onPreview ? ai : null, current, changed: compile, previewColumn: review.previewColumn,
        pendingChanged(count) {
          if (pendingCount === count) return;
          pendingCount = count;
          showState();
        },
      });
      editor.start(autoMapColumns(data.columns, table.columns));
    } catch (error) {
      if (!current()) return;
      showSheets(error.sheets);
      status(fileStatus, `读取失败：${message(error)}`, 'error');
      notify(sheet.options.length > 1 ? '可切换到其他工作表' :
        delimited ? '可在上方更换编码或分隔符' : '请检查源文件后重试', true);
    } finally {
      if (current()) reader = null;
    }
  }
  function reload(event) {
    const control = event.target;
    const remapped = draft && autoMapColumns(data.columns, table.columns).some((name, i) => name !== mapping[i]);
    if (!draft || !(draft.size || draft.excluded || remapped || assisted || pendingCount || approved || conflicts.length)) {
      return void load(control);
    }
    const next = control.value;
    control.value = control === sheet ? loadedOptions.sheet : control === encoding ? loadedOptions.encoding : loadedOptions.delimiter;
    if (control.value === next) return;
    const before = draft;
    const prompt = modal({
      className: 'kb-reload-file', title: control === sheet ? '切换工作表' : control === encoding ? '更换文件编码' : '更换分隔符',
      subtitle: file.name, symbol: 'FileSpreadsheet',
      body: '<p class="kb-note" data-note></p>',
      actions: `<button type="button" class="secondary-btn" data-close>保留当前数据</button>
        <button type="button" class="primary-btn" data-reload>放弃修正并切换</button>`,
    });
    prompt.find('[data-note]').textContent = draft.excluded ?
      '切换后会重新读取整份文件，本批范围、映射和修正不会保留。已另存的问题文件仍在本机。' :
      draft.size ? `切换后会重新读取文件。当前映射和 ${draft.size} 处修正不会保留。` :
        '切换后会重新读取文件。当前字段映射、建议和检查结果不会保留。';
    if (!draft.size && !draft.excluded) prompt.find('[data-reload]').textContent = '重新读取并切换';
    prompt.find('[data-reload]').addEventListener('click', () => {
      prompt.dialog.close();
      if (draft === before && canEdit()) { control.value = next; void load(control); }
    });
    prompt.show();
    prompt.dialog.querySelector('.kb-footer [data-close]').focus();
  }
  encoding.addEventListener('change', reload);
  delimiter.addEventListener('change', reload);
  sheet.addEventListener('change', reload);
  ack.addEventListener('change', sync);
  numberAck.addEventListener('change', sync);
  for (const details of dialog.querySelectorAll('details')) {
    details.addEventListener('toggle', () => {
      // Keep the sequence warning below the inserted sample in view when space permits.
      if (details.open && dialog.open) details.scrollIntoView({ block: details === sample ? 'start' : 'nearest' });
    });
  }
  function cancelJob() {
    if (job) void cancelPreview?.(job);
    job = null;
  }
  dialog.addEventListener('close', () => { generation++; reader?.abort(); cancelJob(); clearTicket(); });
  async function rehearse(locate) {
    if (busy) {
      if (job) {
        cancelJob();
        const stop = locate ? inspect : trial;
        stop.disabled = true;
        stop.textContent = '正在停止…';
        status(report, '正在停止，已保留当前映射和修正。', 'pending');
      }
      return;
    }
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
      const result = await onPreview({
        sql: rows ? '' : sql, rowCount: data.rows.length, rows, locate, queryId: job,
        ...(!locate && timeInputs ? { timeChecks:timeInputs.checks } : {}),
      });
      if (!dialog.open || !job) {
        if (result?.ticket) onDiscard?.(result.ticket);
        if (!dialog.open) return;
        issues.hidden = !review.hasIssues;
        status(report, '已停止预演，当前映射和修正已保留。');
        return;
      }
      if (!result) {
        issues.hidden = !review.hasIssues;
        status(report, '已取消预演，当前映射已保留。');
        return;
      }
      if (result.replica) {
        replica.hidden = false;
        replica.replaceChildren(icon('Container'), replicaSummary(result.replica));
      }
      if (locate) {
        conflicts = result.issues;
        enumChoices = postgres ? result.enumChoices || [] : [];
        matchingIssues = enumChoices.length ? enumIssueGroups(draft, conflicts, mapping, enumChoices) : null;
        review.setIssues(conflicts, mapping);
        if (conflicts.length) {
          download.hidden = !saveIssues;
          issues.hidden = false;
        }
        status(report, conflicts.length ? '检查完成，未写入原库。可定位并修正单元格，或调整映射后重新试导入。' :
          '未发现逐行冲突。请试导入以检查整批写入和延迟约束。', conflicts.length ? 'warning' : 'success');
      } else {
        const { direct, total, elapsedMs } = result;
        if (docker && !result.ticket) throw Error('缺少隔离预演确认，请重新试导入');
        if (direct !== data.rows.length || result.issues != null) throw Error('预演写入行数与本批数据不一致');
        const extra = total > direct ? `，触发器等额外产生 ${total - direct} 次行变动` : '';
        const duration = docker ? `${(elapsedMs / 1000).toFixed(1)} s` : `${Number(elapsedMs).toFixed(1)} ms`;
        status(report, `试导入通过 · 写入 ${direct} 行${extra} · ${duration}。原库未修改，正式导入时将重新校验。`, 'success');
        conflicts = [];
        enumChoices = [];
        matchingIssues = null;
        review.clearIssues();
        ticket = result.ticket || '';
        if (ticket) {
          remaining = reviewTime(result);
          stopCountdown = showCountdown(find('.kb-head-actions'), remaining, expireTicket);
          if (postgres) {
            showInsertSample(sample, result.insertSample, direct);
            displayTimes(result.timeReview);
            if (result.insertSample === null) {
              status(sampleWarning, '副本写入已通过，但未能读取新增样例。请核对生成列是否可正常查询，再决定是否导入。', 'warning');
            }
          }
          if (postgres && result.sequenceWarnings?.length) {
            numberRisk.hidden = false;
            sequence.hidden = true;
            numberLabel.hidden = !showSequenceWarnings(find('[data-number-list]'), result.sequenceWarnings, mapping, editor.locateField);
          }
        }
        approved = true;
      }
      notify(readyText());
    } catch (error) {
      if (ticket) clearTicket();
      issues.hidden = !review.hasIssues;
      if (!job) status(report, '已停止预演，当前映射和修正已保留。');
      else status(report, `${locate ? '逐行检查失败' : '试导入未通过'} · ${message(error)}。原库未修改。`, 'error');
    } finally {
      busy = job = null;
      // The app may have been suspended while the report was in transit.
      if (ticket && !remaining()) expireTicket();
      sync();
      // The shared select enhancement changes the filter height after the
      // current task. Scroll the body after layout so the footer never cuts
      // through a sequence warning or its acknowledgement.
      requestAnimationFrame(() => {
        if (!dialog.open || busy || report.hidden) return;
        const body = find('.kb-body');
        body.scrollTop = body.scrollHeight;
      });
    }
  }
  trial.addEventListener('click', () => void rehearse(false));
  inspect.addEventListener('click', () => void rehearse(true));
  download.addEventListener('click', async () => {
    if (!conflicts.length || !saveIssues || busy) return;
    const inspected = conflicts;
    busy = 'export';
    sync();
    try {
      const contents = encodeIssueFile(data, inspected);
      const saved = await saveIssues(contents);
      if (saved && inspected === conflicts) {
        savedFor = inspected;
        notify(new Blob([contents]).size <= MAX_IMPORT_BYTES ? '问题行已导出，可用 JSON 导入重新打开' :
          '问题行已导出，文件超过 20 MiB，请拆分后再导入');
      }
    } catch (error) { notify(message(error), true); }
    finally { busy = null; sync(); }
  });
  apply.addEventListener('click', async () => {
    if (busy || !sql || apply.disabled) return;
    if (ticket && !remaining()) return expireTicket();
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
      if (/\[(?:TX|PG)_OUTCOME_UNKNOWN\]/.test(detail)) {
        outcomeUnknown = true;
        notify('提交结果待核对，请关闭窗口并刷新原表。', true);
        status(report, detail.replace(/\[(?:TX|PG)_OUTCOME_UNKNOWN\]/g, '').trim(), 'error');
      } else notify(`导入失败 · ${detail}。映射已保留，请核对后重试。`, true);
      return;
    } finally { busy = null; sync(); }
    dialog.close();
    await onComplete?.(outcome, draft.excluded);
  });
  show();
  void load();
  return dialog;
}
