// Review only known PostgreSQL scalar types and unambiguous numeric
// input layouts. Never pass a file time through the device's Date parser.
const dropZone = 1, sessionZone = 2, dateOnly = 4, precision = 8, order = 16;
const reasons = [
  [dropZone,'时区会被忽略'], [sessionZone,'使用连接时区'], [dateOnly,'只保留日期'],
  [precision,'秒精度可能变化'], [order,'月日顺序取决于 DateStyle'],
];

export const describeTime = flags =>
  reasons.filter(([bit]) => flags & bit).map(([, label]) => label).join(' · ');

function timeRule(field) {
  if (field.postgresTypeCategory && field.postgresTypeCategory !== 'D') return null;
  const type = String(field.dataType || '').trim().toLowerCase().replace(/^pg_catalog\./,'');
  if (type === 'date') return { date:true };
  const match = /^(timestamp|time)(tz)?(?:\(([0-6])\))?(?: (with|without) time zone)?$/.exec(type);
  if (!match || (match[2] && match[4])) return null;
  return { clock:match[1] === 'time', zone:Boolean(match[2] || match[4] === 'with'),
    digits:Number(match[3] ?? '6') };
}

// Constrain input length before any matching. The rehearsal remains
// authoritative for calendar validity, timezone rules and daylight saving.
function inspect(value, rule) {
  if (typeof value !== 'string' || value.length > 128) return 0;
  let text = value.trim(), flags = 0;
  if (!rule.clock) {
    const date = /^(?:\d{4}-\d{1,2}-\d{1,2}|(\d{1,2})([./-])(\d{1,2})\2\d{4})(?:[ T](.+))?$/i.exec(text);
    if (!date) return 0;
    const a = Number(date[1]), b = Number(date[3]);
    if (a !== b && a >= 1 && a <= 12 && b >= 1 && b <= 12) flags |= order;
    text = date[4]?.trim();
    if (!text) return flags | (rule.zone ? sessionZone : 0);
  }
  const clock = /^\d{1,2}:\d{2}(?::\d{2}(?:\.(\d+))?)?\s*(Z|GMT|UTC|[+-]\d{1,2}(?::?\d{2}){0,2})?$/i.exec(text);
  if (!clock) return flags;
  if (rule.date) return flags | dateOnly;
  if (rule.zone && !clock[2]) flags |= sessionZone;
  if (!rule.zone && clock[2]) flags |= dropZone;
  if (clock[1] && /[1-9]/.test(clock[1].slice(rule.digits))) flags |= precision;
  return flags;
}

// Cache only the most recent mapping per column. A correction or batch
// change replaces the profile. Keep row numbers, not duplicate file values.
export function timeCheck(rows, column, driver) {
  if (driver !== 'postgres') return undefined;
  let previous, result;
  return field => {
    if (field === previous) return result;
    const rule = timeRule(field);
    previous = field;
    result = null;
    if (!rule) return result;
    const positions = [], examples = [];
    let masks, flags = 0;
    for (let i = 0; i < rows.length; i++) {
      const mask = inspect(rows[i][column], rule);
      if (!mask) continue;
      masks ??= new Uint8Array(rows.length);
      masks[i] = mask;
      positions.push(i + 1);
      if (mask & ~flags) examples.push(i + 1);
      flags |= mask;
    }
    if (positions.length) result = {
      column, field:field.name, positions, masks, examples, flags,
      message:`${positions.length.toLocaleString()} 条 · ${describeTime(flags)}`,
    };
    return result;
  };
}

const maxChecks = 24;

// First cover each field and risk, then fill the remaining sample budget
// in round-robin order. Send only coordinates for the checked INSERT.
export function timeReview(columns) {
  if (!columns.length) return null;
  const examples = [], seen = new Set();
  function collect(property) {
    for (let i = 0; examples.length < maxChecks; i++) {
      let done = true;
      for (const column of columns) {
        const row = column[property][i];
        if (!row) continue;
        done = false;
        const key = `${column.column}:${row}`;
        if (seen.has(key)) continue;
        seen.add(key);
        examples.push({ group:column, row });
        if (examples.length === maxChecks) return;
      }
      if (done) return;
    }
  }
  collect('examples');
  collect('positions');
  const checks = examples.map(({ group, row }) => ({ row, field:group.field }));
  const total = columns.reduce((sum, group) => sum + group.positions.length, 0);
  const flags = columns.reduce((all, group) => all | group.flags, 0);
  function page(start, limit) {
    const result = [];
    for (const group of columns) {
      if (start >= group.positions.length) {
        start -= group.positions.length;
        continue;
      }
      for (let i = start; i < group.positions.length; i++) {
        result.push({ row:group.positions[i], group });
        if (result.length === limit) return result;
      }
      start = 0;
    }
    return result;
  }
  return { total, flags, examples, checks, page };
}
