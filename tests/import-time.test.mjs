import assert from 'node:assert/strict';
import test from 'node:test';
import { mappingInput, mappingIssue, profileColumns } from '../src/ai/import.js';
import { describeTime, timeCheck, timeReview } from '../src/ai/import-time.js';

const inspect = (type, data, postgresTypeCategory = 'D') =>
  timeCheck(data.map(value => [value]), 0, 'postgres')({ name:'meeting', dataType:type, postgresTypeCategory });
const local = 'timestamp without time zone';
const zoned = 'timestamp with time zone';

test('timestamps use the target type, explicit offset and scale, never the desktop time zone', () => {
  const values = ['2026-02-01T23:23:13.000Z', '2026-01-02 22:23+08',
    '2026-01-02 22:23:24-03:30','2026-04-03 12:34:56.0041', '2026-04-03',
    '  2026-04-03 11:00 UTC  ',null,undefined,'','now', 'infinity'];
  const wall = inspect('timestamp(3) without time zone', values);
  assert.deepEqual(wall.positions,[1,2,3,4,6]);
  assert.deepEqual(wall.examples,[1,4]);
  assert.match(describeTime(wall.masks[0]),/时区会被忽略/);
  assert.match(describeTime(wall.masks[3]),/精度/);
  assert.deepEqual(inspect(zoned,values).positions,[4,5]);
  assert.deepEqual(inspect('pg_catalog.timestamptz(3)',values).positions,[4,5]);
  assert.equal(inspect(local,['2026-04-01T12:43:21.1234560']), null);
  assert.match(inspect('timestamp(0)', ['2026-04-01 12:43:21.3Z']).message,/时区会被忽略 · 秒精度/);
});

test('day/month ambiguity, date-only targets and clocks skip relative expressions or unrelated columns', () => {
  const dates = ['03/04/2026','12.01.2026','06-11-2025','01/01/2022',
    '18/12/2025', '2026-02-01T14:00:00+08:00','03/04/2026 12:00', '2026-01-21', '1-02/2025'];
  const date = inspect('date', dates);
  assert.deepEqual(date.positions, [1,2,3,6,7]);
  assert.match(describeTime(date.masks[0]),/DateStyle/);
  assert.match(describeTime(date.masks[5]),/只保留日期/);
  assert.match(describeTime(date.masks[6]),/只保留日期 · 月日/);
  assert.deepEqual(inspect('time(2) without time zone', ['08:02+0300','09:00:00.12','09:00:00.123']).positions,[1,3]);
  assert.deepEqual(inspect('timetz', ['08:12:56+09:00','09:00']).positions,[2]);
  assert.equal(inspect('date[]',dates,'A'),null);
  assert.equal(inspect('date',dates,'E'),null);
  assert.equal(inspect('text',dates),null);
  assert.equal(timeCheck([],0,'mysql'),undefined);
  assert.equal(timeCheck([],0,'sqlite'),undefined);
});

test('time risks are advisory, stay in the editor and invalidate with remapping or a new profile', () => {
  const data = {columns:['预约'], rows:[['2026-04-03T09:00:00+08:00']]};
  const fields = [{name:'meeting',dataType:local},{name:'instant',dataType:zoned}];
  const profiles = profileColumns(data, 'postgres');
  const issue = mappingIssue(profiles[0],fields[0]);
  assert.equal(issue.requiresAcknowledgement,false);
  assert.match(issue.message,/忽略/);
  assert.equal(mappingIssue(profiles[0],fields[1]),null);
  const payload = JSON.stringify(mappingInput(profiles,fields,[]));
  assert.doesNotMatch(payload,/2026|08:00|时区|sample|checkTime/);
  data.rows[0][0] = '2026-04-03T09:00:00';
  assert.equal(mappingIssue(profileColumns(data, 'postgres')[0],fields[0]),null);
});

test('bounded coordinate sampling prioritizes fields and late risks before filling the first page', () => {
  const rows = Array.from({length:10000},() => ['2026-02-01T23:23:13Z','03/04/2026']);
  rows.at(-1)[0] = '2026-12-31T23:59:59.9999';
  const review = timeReview([
    timeCheck(rows,0,'postgres')({name:'wall',dataType:'timestamp(3)'}),
    timeCheck(rows,1,'postgres')({name:'day',dataType:'date'}),
  ]);
  assert.equal(review.total,20000);
  assert.equal(review.checks.length,24);
  assert.equal(new Set(review.checks.map(c => JSON.stringify(c))).size,24);
  assert.deepEqual(review.checks.slice(0,3),[
    { row:1,field:'wall' }, { row:1,field:'day' }, { row:10000,field:'wall' },
  ]);
  assert.deepEqual(review.page(9999,3).map(({row, group}) => [row, group.column]),[[10000,0],[1,1],[2,1]]);
  assert.equal(review.page(19999,24).length,1);
  assert.equal(timeReview([]),null);
});
