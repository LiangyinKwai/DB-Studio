import { element, icon, renderTable } from './dialog.js';

const steps = new Map(Object.entries({
  'Seq Scan': '顺序扫描', 'Index Scan': '索引扫描', 'Index Only Scan': '仅索引扫描',
  'Bitmap Heap Scan': '位图堆扫描', 'Bitmap Index Scan': '位图索引扫描',
  'Tid Scan': '行标识扫描', 'CTE Scan': 'CTE 扫描', 'Subquery Scan': '子查询扫描',
  'Function Scan': '函数扫描', 'Values Scan': '值列表扫描', 'Nested Loop': '嵌套循环',
  'Hash Join': '哈希连接', 'Merge Join': '合并连接', 'Sort': '排序',
  'Incremental Sort': '增量排序', 'Aggregate': '聚合', 'WindowAgg': '窗口聚合',
  'Group': '分组', 'Unique': '去重', 'Hash': '构建哈希表', 'Limit': '限制返回行数',
  'Result': '计算结果', 'Append': '合并分支', 'Merge Append': '有序合并',
  'Materialize': '物化', 'Memoize': '缓存', 'Gather': '并行汇总',
  'Insert': '新增', 'Update': '更新', 'Delete': '删除',
}));

const joins = new Map([['Left','左连接'], ['Right','右连接'], ['Full','全连接'], ['Semi','半连接'], ['Anti','反连接']]);

export function planLabel({ kind, operation, join, filtered }) {
  const name = kind === 'ModifyTable' && operation ? operation : kind;
  const method = steps.get(name) || name;
  const direction = joins.get(join);
  return [method, direction, filtered && '筛选'].filter(Boolean).join(' · ');
}

export function planNote(nodes) {
  if (nodes[0]?.kind === 'ModifyTable' && nodes[0].rows === 0) {
    return '没有 RETURNING 的写入语句通常输出 0 行。核对实际变动时，请查看上方的写入明细。';
  }
  if (nodes.some(node => node.kind === 'Seq Scan' && node.filtered)) {
    return '顺序扫描会逐行检查筛选条件。小表常用这种方式，数据量大时可核对筛选列上的索引。';
  }
  if (nodes.some(node => node.index)) {
    return '索引扫描会借助索引定位记录。预计输出行数只统计传给上级步骤的行。';
  }
  return '从下级步骤读取数据，上级步骤再进行处理。预计输出行数可能与实际结果不同。';
}

const accessTypes = new Map(Object.entries({
  system: '单行表', const: '唯一键定位', eq_ref: '唯一键关联', ref: '索引匹配',
  ref_or_null: '索引匹配或空值', range: '范围扫描', index: '全索引扫描', ALL: '全表扫描',
  fulltext: '全文检索', index_merge: '合并索引', unique_subquery: '唯一键子查询',
  index_subquery: '索引子查询', filter: '行过滤',
}));

export function mysqlStep(node) {
  const extras = [node.filtered && '筛选', node.sort && '额外排序', node.temporary && '临时表'];
  return [
    accessTypes.get(node.kind) || node.kind,
    [node.relation, node.index].filter(Boolean).join(' / ') || '—',
    node.rows?.toLocaleString('zh-CN') ?? '—',
    extras.filter(Boolean).join(' · ') || '—',
  ];
}

function attach(host, details) {
  details.addEventListener('toggle', () => { if (details.open) details.scrollIntoView({ block: 'nearest' }); });
  host.append(details);
}

function mysqlPlan(host, { nodes, truncated }) {
  const details = element('details', null, 'kb-plan kb-access');
  const heading = element('summary', `副本执行计划 · ${nodes.length} 个访问步骤${truncated ? '（部分展示）' : ''}`);
  const grid = element('div', null, 'kb-grid');
  grid.tabIndex = 0;
  grid.setAttribute('aria-label', '修复语句在 MySQL 或 MariaDB 副本中的预计访问方式');
  renderTable(grid, ['访问方式', '表或别名 / 索引', '预计检查行数', '额外处理'], nodes.map(mysqlStep));
  grid.querySelectorAll('tbody tr').forEach((row, index) => {
    row.cells[0].title = `${row.cells[0].textContent} · ${nodes[index].kind}`;
  });
  details.append(heading, grid);
  if (nodes.some(node => node.kind === 'ALL')) {
    details.append(element('small', '全表扫描在小表上很常见。处理大表时，可以先核对筛选列和关联列的索引。'));
  }
  if (nodes.some(node => node.sort)) {
    details.append(element('small', '额外排序表示索引顺序无法直接满足要求。排序可能只在内存中完成。'));
  }
  details.append(element('small', '按预演结束后的副本估算。预计检查行数指单次访问，实际返回行数见上方。'));
  attach(host, details);
}

export function sqliteMetrics(stats) {
  return [
    ['顺序扫描步数', stats.fullscanSteps],
    ['排序次数', stats.sorts],
    ['临时索引写入行数', stats.autoIndexRows],
    ['虚拟机步数', stats.vmSteps],
  ].map(([label, value]) => [label, value?.toLocaleString('zh-CN') ?? '—']);
}

export function renderSqliteStats(host, { sqliteStats, truncated, number }) {
  if (!sqliteStats) return;
  const details = element('details', null, 'kb-plan kb-sqlite-stats');
  const metrics = element('div', null, 'kb-metrics');
  for (const [label, text] of sqliteMetrics(sqliteStats)) {
    const item = element('div');
    item.append(element('small', label), element('b', text));
    metrics.append(item);
  }
  const scope = truncated ? '（仅读取到截断位置）' : '';
  details.append(element('summary', `SQLite 副本执行统计 · 第 ${number} 条${scope}`), metrics);
  const hint = sqliteStats.autoIndexRows > 0
    ? 'SQLite 临时创建了索引。如果经常执行这条查询，可以核对关联列的索引。'
    : sqliteStats.sorts > 0
      ? '本次预演使用了额外排序。对于大结果集，可以检查索引能否满足排序要求。'
      : '扫描步数记录遍历时向前移动的次数。虚拟机步数表示 SQLite 执行的指令数。';
  details.append(element('small', hint));
  attach(host, details);
}

const formatCost = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });

export function renderPlan(host, plan) {
  if (!plan?.nodes?.length) return;
  if (plan.format === 'mysql') return mysqlPlan(host, plan);
  const { nodes, truncated } = plan;
  const details = element('details', null, 'kb-plan');
  const heading = element('summary', `副本执行计划 · ${nodes.length} 个步骤${truncated ? '（部分展示）' : ''}`);
  const grid = element('div', null, 'kb-grid');
  grid.tabIndex = 0;
  grid.setAttribute('aria-label', '修复语句在 PostgreSQL 副本中的预计执行计划');
  renderTable(grid, ['执行步骤', '表 / 索引', '预计输出行数', '估算总成本'], nodes.map(node => [
    planLabel(node),
    [node.relation, node.index].filter(Boolean).join(' / ') || '—',
    node.rows?.toLocaleString('zh-CN') ?? '—',
    Number.isFinite(node.cost) ? formatCost.format(node.cost) : '—',
  ]));
  const rows = [...grid.querySelectorAll('tbody tr')];
  const collapsed = new Set();
  function sync() {
    let foldedDepth = Infinity;
    rows.forEach((row, i) => {
      const depth = nodes[i].depth;
      if (depth <= foldedDepth) foldedDepth = Infinity;
      row.hidden = depth > foldedDepth;
      if (!row.hidden && collapsed.has(i)) foldedDepth = depth;
    });
  }
  rows.forEach((row, i) => {
    const step = nodes[i], first = row.cells[0];
    const name = first.textContent;
    first.title = `${name} · ${step.kind}`;
    first.style.setProperty('--depth', String(step.depth));
    if (nodes[i + 1]?.depth > step.depth) {
      const toggle = element('button', name, 'kb-plan-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', 'true');
      toggle.prepend(icon('ChevronRight', 13));
      toggle.addEventListener('click', () => {
        if (!collapsed.delete(i)) collapsed.add(i);
        toggle.setAttribute('aria-expanded', String(!collapsed.has(i)));
        sync();
        if (!collapsed.has(i)) details.scrollIntoView({ block: 'nearest' });
      });
      first.replaceChildren(toggle);
    } else {
      first.classList.add('kb-plan-leaf');
    }
  });
  details.append(heading, grid, element('small', planNote(nodes)),
    element('small', '成本包含下级步骤，计量单位由规划器定义。副本与源库的统计信息和配置可能不同。'));
  attach(host, details);
}
