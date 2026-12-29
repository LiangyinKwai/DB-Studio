import { sqliteTransferLiteral } from '../sqlite-transfer.js';

export const typeLabel = {
  integer: '整数', real: '小数', text: '文本', blob: '二进制', numeric: '数值', date: '日期',
  boolean: '布尔', mixed: '混合', unknown: '空列', identifier: '编号文本',
};

export function targetKind(field) {
  const type = String(field.dataType || '').trim().toUpperCase();
  if (/^BIT\b/.test(type)) return /^BIT\s*\(\s*1\s*\)|^BIT$/.test(type) ? 'boolean' : 'integer';
  if (/^BOOL(?:EAN)?\b/.test(type)) return 'boolean';
  if (/^(?:VAR)?BINARY\b/.test(type)) return 'blob';
  if (/^(?:ENUM|SET|JSON|UUID)\b/.test(type)) return 'text';
  if (type.includes('INT')) return 'integer';
  if (/CHAR|CLOB|TEXT/.test(type)) return 'text';
  if (!type || type === 'ANY') return 'unknown';
  if (type.includes('BLOB')) return 'blob';
  if (/REAL|FLOA|DOUB/.test(type)) return 'real';
  if (/DATE|TIME/.test(type)) return 'date';
  if (/BOOL/.test(type)) return 'boolean';
  return 'numeric';
}

export const isRequired = field => !field.nullable && !field.identity && !field.generated && field.defaultValue == null;

function valueKind(value, storage) {
  if (storage === 'b' || value?.$dbStudio === 'sqlite-binary') return 'blob';
  if (typeof value === 'boolean') return 'boolean';
  const text = String(value).trim();
  if (/^[+-]?0\d+$/.test(text)) return 'identifier';
  if (/^[+-]?\d+$/.test(text)) return 'integer';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return 'real';
  if (/^0x(?:[\da-f]{2})*$/i.test(text)) return 'blob';
  if (/^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(text)) return 'date';
  return 'text';
}

export function profileColumns(data) {
  return data.columns.map((name, id) => {
    const kinds = new Set();
    let blanks = 0, zeroRow = 0, largeRow = 0, sample;
    data.rows.forEach((row, i) => {
      const value = row[id];
      if (value == null || value === '') { blanks++; return; }
      const kind = valueKind(value, data.sqliteTypes?.[i]?.[id]);
      if (kind === 'identifier' && !zeroRow) zeroRow = i + 1;
      if (kind === 'integer' && String(value).replace(/^[+-]/, '').length > 15 && !largeRow) largeRow = i + 1;
      kinds.add(kind);
      if (sample === undefined) sample = String(value).slice(0, 120);
    });
    if (kinds.has('integer') && (kinds.has('real') || kinds.has('identifier'))) kinds.delete('integer');
    const kind = kinds.size > 1 ? 'mixed' : [...kinds][0] || 'unknown';
    return { name, id, kind, zeroRow, largeRow, sample, blanks };
  });
}

// Never spread rows, samples, defaults, paths, or database comments into a prompt.
export function mappingInput(profiles, fields, mapping, manual = new Set()) {
  const used = new Set(mapping);
  const sources = profiles.filter(p => !mapping[p.id] && !manual.has(p.id))
    .map(({ id, name, kind }) => ({ id, name, kind }));
  const targets = fields.map((field, id) => ({ id, name: field.name, kind: targetKind(field),
    required: isRequired(field), primary: Boolean(field.primaryKey) }))
    .filter(t => !used.has(t.name) && !fields[t.id].generated);
  return { task: 'mapping', sources, targets };
}

const units = [
  [/(?:_cents?|分[)）]?$)/i, /(?:_yuan|元[)）]?$)/i],
  [/(?:_ms|毫秒)$/i, /(?:_seconds?|(?<!毫)秒)$/i],
];

export function mappingIssue(profile, field) {
  const confirm = message => ({ message, requiresAcknowledgement: true });
  const caution = message => ({ message, requiresAcknowledgement: false });
  const target = targetKind(field);
  const meaning = name => /(?:编号|编码|序号|(?:^|[_-])id|Id|ID|[Cc]ode)$/u.test(name) ? 'identifier'
    : /(?:名称|姓名|[Nn]ame)$/u.test(name) ? 'name' : null;
  const left = meaning(profile.name), right = meaning(field.name);
  if (left && right && left !== right) return confirm('编号和名称含义不同，请核对字段');
  if (profile.zeroRow && ['real', 'integer', 'numeric', 'date', 'boolean'].includes(target)) {
    return confirm(`第 ${profile.zeroRow} 条含前导零，数值列会丢失前导零`);
  }
  if (profile.largeRow && ['real', 'numeric'].includes(target)) return confirm(`第 ${profile.largeRow} 条为长整数，可能丢失精度`);
  if (units.some(pair => pair.some((re, i) => re.test(profile.name) && pair[1 - i].test(field.name)))) return confirm('计量单位不同，需要手动换算');
  if (target === 'blob' && !['blob', 'unknown'].includes(profile.kind)) return caution('二进制字段需要十六进制文本');
  if (profile.blanks && isRequired(field)) return caution(`有 ${profile.blanks} 个空值或空字符串，请核对`);
  return null;
}

export function mappingRisk(profile, field) {
  return mappingIssue(profile, field)?.message || '';
}

export function reviewMappings(input, proposals, profiles, fields, mapping) {
  const sources = new Set(input.sources.map(item => item.id));
  const targets = new Set(input.targets.map(item => item.id));
  if (!Array.isArray(proposals)) throw Error('模型没有返回有效的映射');
  return proposals.map(({ source, target, reason }) => {
    if (!sources.delete(source) || !targets.delete(target) || mapping[source] || mapping.includes(fields[target]?.name)
      || !fields[target] || fields[target].generated || typeof reason !== 'string' || !reason.trim()) {
      throw Error('建议与当前字段不匹配，请重新获取');
    }
    return { source, target, name: fields[target].name, reason, risk: mappingRisk(profiles[source], fields[target]) };
  });
}

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s_./-]/gu, '');
const synonyms = [
  ['id', '编号', '序号'], ['name', '名称', '姓名'], ['customername', '客户名称', '客户姓名'],
  ['customercode', '客户编码', '客户编号'], ['orderid', '订单编号', '订单号'],
  ['email', 'emailaddress', '邮箱', '电子邮件'], ['mobile', 'mobilephone', '手机号', '手机号码'],
  ['phone', 'telephone', '电话', '联系电话'], ['createdat', '创建时间'], ['updatedat', '更新时间'],
  ['address', '地址'], ['amount', '金额'], ['note', '备注'], ['status', '状态'],
];

// Offline fallback intentionally abstains if either direction is ambiguous.
export function localMappings(input) {
  const candidates = input.sources.map(source => {
    const name = normalize(source.name);
    const aliases = synonyms.find(group => group.includes(name)) || [];
    const targets = input.targets.filter(t => normalize(t.name) === name || aliases.includes(normalize(t.name)));
    if (targets.length !== 1) return null;
    const target = targets[0];
    return { source: source.id, target: target.id,
      reason: normalize(target.name) === name ? '忽略大小写与分隔符后同名' : '中英文字段常用别名' };
  }).filter(Boolean);
  return candidates.filter(item => candidates.filter(other => other.target === item.target).length === 1);
}

function comparableKey(value, field, storage, driver) {
  if (driver !== 'mysql') return sqliteTransferLiteral(value, field, storage);
  if (/^(?:tinyint|smallint|mediumint|int|integer|bigint|bit)\b/i.test(field.dataType) && /^[+-]?\d+$/.test(String(value))) {
    return BigInt(value).toString();
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function duplicateKeys(data, fields, mapping, driver = 'sqlite') {
  const keys = fields.filter(field => field.primaryKey).map(field => ({ field, id: mapping.indexOf(field.name) }));
  if (!keys.length || keys.some(k => k.id < 0)) return [];
  const seen = new Map(), duplicates = [];
  data.rows.forEach((row, i) => {
    if (keys.some(k => row[k.id] == null)) return;
    let key;
    try {
      key = JSON.stringify(keys.map(({ field, id }) => comparableKey(row[id], field, data.sqliteTypes?.[i]?.[id], driver)));
    } catch { return; } // The ordinary compiler reports invalid typed values.
    if (seen.has(key)) duplicates.push({ row: i + 1, first: seen.get(key) });
    else seen.set(key, i + 1);
  });
  return duplicates;
}
