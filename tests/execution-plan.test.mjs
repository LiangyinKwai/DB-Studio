import test from 'node:test';
import assert from 'node:assert/strict';
import { planLabel, planNote, mysqlStep, sqliteMetrics } from '../src/ai/execution-plan.js';

test('plan labels preserve PostgreSQL node types, write operations and join directions', () => {
  assert.equal(planLabel({ kind:'ModifyTable', operation:'Delete' }), '删除');
  assert.equal(planLabel({ kind:'Hash Join', join:'Left', filtered:true }), '哈希连接 · 左连接 · 筛选');
  assert.equal(planLabel({ kind:'Index Only Scan' }), '仅索引扫描');
  assert.equal(planLabel({ kind:'Unknown' }), 'Unknown');
  assert.equal(planLabel({ kind:'constructor' }), 'constructor');
});

test('estimated output rows are distinct from the rows read during a scan', () => {
  assert.match(planNote([{ kind:'Seq Scan', filtered:true }]), /小表/);
  assert.match(planNote([{ kind:'Index Scan', index:'idx_a' }]), /索引定位/);
  assert.match(planNote([{ kind:'ModifyTable', rows:0 }]), /RETURNING/);
  assert.match(planNote([{ kind:'Result' }]), /预计输出行数/);
});

test('MySQL access steps preserve estimates and distinguish sorting from temporary tables', () => {
  assert.deepEqual(mysqlStep({ kind:'ALL', relation:'库存', rows:23000, filtered:true, sort:true }),
    ['全表扫描', '库存', '23,000', '筛选 · 额外排序']);
  assert.deepEqual(mysqlStep({ kind:'eq_ref', relation:'x', index:'PRIMARY', rows:1 }),
    ['唯一键关联', 'x / PRIMARY', '1', '—']);
  assert.deepEqual(mysqlStep({ kind:'range', relation:'tag', rows:0, temporary:true }),
    ['范围扫描', 'tag', '0', '临时表']);
});

test('SQLite counters distinguish zero work from missing values', () => {
  const metrics = sqliteMetrics({ fullscanSteps:0, sorts:1, autoIndexRows:null, vmSteps:23800 });
  assert.deepEqual(metrics.map(item => item[1]), ['0','1','—','23,800']);
});
