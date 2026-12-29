import { element, icon, message, modal, status } from './dialog.js';
import { matchingTables, repairTables } from './repair.js';

const phaseIndex = { check: 0, copy: 0, start: 1, restore: 2, repair: 2, import: 2, inspect: 2, cleanup: 3 };
const phaseText = {
  check: '核对源库结构', copy: '只读复制', start: '启动临时实例', restore: '还原表和数据',
  import: '验证整批新增', inspect: '逐行定位冲突', repair: '运行修复后的语句', cleanup: '移除临时实例',
};

export function replicaSummary(replica) {
  if (!replica) return '';
  const parts = replica.image.split(':');
  const engine = parts[0] === 'mariadb' ? 'MariaDB' : 'MySQL';
  const version = replica.version?.split('-')[0] || parts[1];
  const source = replica.sourceVersion?.replace(/^5\.5\.5-/, '').split('-')[0];
  const label = source && version !== source ? `源库 ${source} → 副本 ${version}` : version;
  return `${engine} ${label} · ${replica.tables} 张表 · ${replica.rows.toLocaleString()} 行快照 · 副本已移除`;
}

export function tableScope(sql, context, objects) {
  const mentioned = repairTables(sql, context);
  const names = objects.filter(item => item.kind === 'table').map(item => item.name);
  return { names, selected: matchingTables(names, mentioned) };
}

// Metadata is read on open. The user explicitly approves the scope, including
// extra foreign-key dependencies, before any rows enter a local container.
export function openMysqlPreview({ call, target, request, context, scopeSql, objects = [], guard }) {
  const repair = request.task === 'repair';
  const inspect = request.task === 'inspect';
  const action = repair ? '验证修复' : inspect ? '逐行检查' : '试导入';
  const scope = repair ? tableScope(scopeSql, context, objects) : { names: [], selected: [request.table] };
  const selected = new Set(scope.selected);
  const { dialog, find, show, lock } = modal({
    className: 'kb-sandbox', title: 'Docker 隔离预演', symbol: 'Container',
    subtitle: `${action} · ${target.database}`,
    body: `<div class="kb-route">
        <div><i data-kb-icon="Database" data-size="19"></i><div class="kb-grow"><small>源库 · 只读快照</small><strong data-source></strong></div></div>
        <i data-kb-icon="ArrowRight" data-size="17"></i>
        <div><i data-kb-icon="Container" data-size="19"></i><div class="kb-grow"><small>本机镜像 · 网络隔离</small><strong data-image></strong></div></div>
      </div>
      <section class="kb-copy">
        <div class="kb-row">
          <strong data-total>复制范围</strong><span class="kb-spacer"></span>
          <small data-estimate></small>
          <button class="kb-link" data-adjust type="button" hidden>调整范围</button>
        </div>
        <div data-picker hidden>
          <input type="search" aria-label="查找待复制表" placeholder="查找当前库的基表" autocomplete="off">
          <div class="kb-table-list"></div>
          <small>最多选 12 张表，外键关联表会自动加入。请包含脚本引用的所有表。</small>
        </div>
        <div class="kb-copy-list" data-tables></div>
        <details data-environment hidden><summary>查看版本与会话设置</summary><div class="selectable-text"></div></details>
      </section>
      <div class="kb-note kb-copy-note"><i data-kb-icon="ShieldCheck" data-size="17"></i>
        <span>复制所列 InnoDB 表的结构和数据到本机临时容器，结束后移除。数据行不会发送给 AI。最多 12 张表、20,000 行、32 MiB，不支持触发器或跨库外键。</span>
      </div>
      <div data-steps hidden><div class="kb-steps"></div><div class="kb-row"><span role="status" data-phase></span><time></time></div></div>
      <div data-status class="kb-status" role="status" hidden></div>`,
    actions: `<span class="kb-footnote kb-grow" data-summary></span>
      <button type="button" class="secondary-btn" data-close>取消</button>
      <button type="button" class="primary-btn" data-start disabled>创建副本并${action}</button>`,
  });
  const findAll = s => dialog.querySelectorAll(s);
  const start = find('[data-start]'), feedback = find('[data-status]'), summary = find('[data-summary]');
  const adjust = find('[data-adjust]'), picker = find('[data-picker]'), search = find('[type=search]');
  const tables = find('[data-tables]'), steps = find('[data-steps]'), environment = find('[data-environment]');
  const setText = (selector, text) => { const node = find(selector); node.textContent = text; node.title = text; };
  const clear = id => { if (id) void call('discard_mysql_preview', { id }).catch(() => {}); };
  const buttons = ['只读复制', '启动副本', '还原并验证', '清理'].map((name, index) => {
    const item = element('div');
    item.append(element('b', index + 1), element('span', name));
    find('.kb-steps').append(item);
    return item;
  });
  let plan, expires = 0, running = false, stopping = false, revision = 0, result = null, failure;
  adjust.hidden = !repair || !scope.names.length;
  setText('[data-source]', target.database);
  setText('[data-image]', '检查本机镜像…');
  summary.textContent = repair ? '仅验证草稿，不会在源库执行' : `${request.rowCount.toLocaleString()} 条待${inspect ? '检查' : '导入'}数据`;
  const done = new Promise((resolve, reject) => dialog.addEventListener('close', () => {
    revision++;
    clear(plan?.planId);
    if (failure) reject(failure); else resolve(result);
  }, { once: true }));

  function list() {
    const candidates = scope.names.filter(name => name.toLowerCase().includes(search.value.trim().toLowerCase()));
    candidates.sort((a,b) => Number(selected.has(b)) - Number(selected.has(a)));
    const rows = candidates.slice(0, 100).map(name => {
      const row = element('label', null, 'kb-check');
      const check = element('input');
      check.type = 'checkbox';
      check.checked = selected.has(name);
      check.disabled = !check.checked && selected.size >= 12;
      check.addEventListener('change', () => {
        if (check.checked) selected.add(name); else selected.delete(name);
        findAll('.kb-table-list input').forEach(node => { node.disabled = !node.checked && selected.size >= 12; });
        find('[data-total]').textContent = `已选 ${selected.size} 张表`;
      });
      const label = element('span', name);
      label.title = name;
      row.append(check, icon('Table2', 15), label);
      return row;
    });
    find('.kb-table-list').replaceChildren(...(rows.length ? rows : [element('small', '没有匹配的表')]));
    find('[data-total]').textContent = `已选 ${selected.size} 张表`;
  }
  search.addEventListener('input', list);
  function choose() {
    revision++;
    clear(plan?.planId); plan = null;
    environment.hidden = tables.hidden = true;
    status(feedback, '');
    find('[data-estimate]').textContent = '';
    adjust.hidden = picker.hidden = false;
    adjust.textContent = '恢复初选';
    start.disabled = false; start.textContent = '重新核对范围';
    list();
    search.focus();
  }
  adjust.addEventListener('click', () => {
    if (!picker.hidden) { selected.clear(); scope.selected.forEach(name => selected.add(name)); search.value = ''; }
    choose();
  });

  async function load() {
    const seq = ++revision;
    clear(plan?.planId); plan = null;
    picker.hidden = true; tables.hidden = false;
    adjust.textContent = '调整范围';
    start.disabled = true; start.textContent = `创建副本并${action}`;
    tables.replaceChildren();
    find('[data-total]').textContent = '复制范围';
    status(feedback, '读取表定义、外键关系和本机镜像…', 'pending');
    try {
      guard();
      const info = await call('mysql_preview_plan', { target, tables: [...selected] });
      if (seq !== revision || !dialog.open) { clear(info.planId); return; }
      plan = info;
      expires = Date.now() + info.validForMs;
      if (repair && (info.mode !== context.sqlMode || !info.image.startsWith(context.dialect + ':'))) {
        throw Error('数据库方言或引号规则已改变，请重新执行原语句。');
      }
      const family = info.image.startsWith('mariadb:') ? 'MariaDB' : 'MySQL';
      setText('[data-source]', `${family} ${info.version.split('-')[0]}`);
      setText('[data-image]', info.image);
      const estimate = info.tables.reduce((total, t) => total + t.estimate, 0);
      find('[data-total]').textContent = `复制范围 · ${info.tables.length} 张表`;
      const incomplete = info.tables.some(t => !t.estimate);
      find('[data-estimate]').textContent = incomplete ? '部分表暂无行数统计' :
        info.tables.length ? `估计 ${estimate.toLocaleString()} 行` : '';
      // Show the selected tables first, followed by the foreign-key closure.
      for (const table of [...info.tables].sort((a, b) => Number(a.dependency) - Number(b.dependency))) {
        const line = element('div', null, 'kb-row');
        const label = element('strong', table.name, 'kb-grow kb-ellipsis');
        label.title = table.name;
        line.append(icon('Table2'), label, element('small', table.dependency ? '外键关联' : repair ? '已选择' : '导入目标'),
          element('span', table.estimate ? `约 ${table.estimate.toLocaleString()} 行` : '待核实'));
        tables.append(line);
      }
      if (!info.tables.length) tables.append(element('small','未选择基表，仅在空实例中验证。可手动添加所需表。'));
      environment.hidden = false;
      environment.querySelector('div').textContent = `源库 ${info.version} · 排序规则 ${info.collation}\nSQL 模式  ${info.mode || '空'}`;
      if (info.writeBlock && !repair) throw Error(info.writeBlock);
      const warning = estimate > info.maxRows ? '估计行数超过限制。若实际数据超限，将停止复制。' : '';
      status(feedback, info.writeBlock || warning, 'warning');
    } catch (error) {
      if (seq !== revision || !dialog.open) return;
      if (!plan) setText('[data-image]', '未完成检查');
      clear(plan?.planId); plan = null;
      status(feedback, message(error), 'error');
      start.textContent = '重新检查';
    } finally { if (seq === revision) start.disabled = false; }
  }
  function stop() {
    if (!running || stopping) return;
    stopping = start.disabled = true;
    start.textContent = '正在停止…';
    void call('cancel_query', { queryId: request.queryId }).catch(() => {});
  }
  dialog.addEventListener('cancel', event => {
    if (running) { event.preventDefault(); stop(); }
  });
  start.addEventListener('click', async () => {
    if (running) return stop();
    if (!plan || Date.now() >= expires) return load();
    running = true; lock(true);
    adjust.hidden = true;
    environment.open = false;
    steps.hidden = false;
    status(feedback, '');
    start.textContent = '停止预演';
    start.className = 'secondary-btn';
    find('.kb-footer [data-close]').hidden = true;
    const since = performance.now();
    let timer, last = '';
    function progress(data) {
      const stage = data?.stage || 'check';
      const index = phaseIndex[stage] ?? 0;
      if (last !== stage) {
        buttons.forEach((item,i) => {
          item.dataset.state = i < index ? 'done' : i === index ? 'current' : '';
          if (i === index) item.setAttribute('aria-current', 'step');
          else item.removeAttribute('aria-current');
          item.firstChild.replaceChildren(i < index ? icon('Check', 13) : i === index ? icon('LoaderCircle', 13) : String(i + 1));
        });
        last = stage;
      }
      const info = [phaseText[stage], data?.table, data?.count ? `${data.count.toLocaleString()} ${stage === 'repair' ? '条语句' : '行'}` : ''].filter(Boolean);
      const text = stopping ? '正在停止并清理临时实例…' : info.join(' · ');
      if (find('[data-phase]').textContent !== text) find('[data-phase]').textContent = text;
      find('time').textContent = `${((performance.now() - since) / 1000).toFixed(1)} s`;
    }
    async function update() {
      const data = await call('mysql_preview_progress', { queryId: request.queryId }).catch(() => null);
      if (!running) return;
      if (data) {
        progress(data);
        if (stopping) void call('cancel_query', { queryId: request.queryId }).catch(() => {});
      }
      timer = setTimeout(update, 280);
    }
    progress(null);
    steps.scrollIntoView({ block:'nearest' });
    timer = setTimeout(update, 120);
    try {
      guard();
      const report = await call('preview_mysql', { target, request: { ...request, planId: plan.planId } });
      try {
        guard();
        if (!stopping) result = report;
      } finally { if (!result) clear(report?.ticket); }
    } catch (error) {
      // A stop request must not hide a failure to remove the container.
      if (!stopping || message(error) !== '已停止预演，原库未写入') failure = error;
    } finally {
      running = false; clearTimeout(timer);
      lock(false); dialog.close();
    }
  });
  show();
  void load();
  return done;
}
