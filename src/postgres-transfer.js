import { parse, stringify, isLosslessNumber } from 'lossless-json';

// The last layer always uses the same E-string literal compiler as the grid.
// Only normalize values whose PostgreSQL target supplies an unambiguous type.
export function hexBytes(text) {
  if (!/^(?:0x|\\x)/i.test(text)) return null;
  const hex = text.slice(2);
  // Whitespace is legal between whole bytes, never inside a byte.
  if (!/[^a-f\d]/i.test(hex)) return hex.length % 2 === 0 ? hex : null;
  let half = false;
  for (const ch of hex) {
    if (/[\da-f]/i.test(ch)) half = !half;
    else if (half || !/[ \t\r\n]/.test(ch)) return null;
  }
  return half ? null : hex.replace(/[ \t\r\n]/g, '');
}

function bytea(text) {
  if (!/^(?:0x|\\x)/i.test(text)) return text;
  const hex = hexBytes(text);
  if (hex == null) throw Error('bytea 需要偶数位十六进制文本，空白只能在字节之间');
  return '\\x' + hex;
}

function arrayText(input, elementType) {
  const json = /^jsonb?$/i.test(elementType);
  const binary = /^bytea$/i.test(elementType);
  const separator = /^box$/i.test(elementType) ? ';' : ',';
  const widths = [];
  let dimensions;
  const encode = (value, depth) => {
    if (Array.isArray(value)) {
      if (depth >= 6) throw Error('PostgreSQL 数组最多支持 6 个维度');
      if (!value.length && depth) throw Error('多维数组不能含空的子数组');
      widths[depth] ??= value.length;
      if (widths[depth] !== value.length) throw Error('多维数组的子数组长度必须一致');
      return '{' + value.map(item => encode(item, depth + 1)).join(separator) + '}';
    }
    dimensions ??= depth;
    if (dimensions !== depth) throw Error('数组中各元素的维度必须一致');
    if (value === null) return 'NULL';
    if (!json && typeof value === 'object' && !isLosslessNumber(value)) {
      throw Error('仅 json[] 或 jsonb[] 字段可以包含对象');
    }
    const text = json ? stringify(value) : binary ? bytea(String(value)) : String(value);
    return '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
  };
  return encode(input, 0);
}

export function postgresInput(text, dataType = '') {
  if (text == null) return text;
  const type = dataType.trim().replace(/^pg_catalog\./i, '');
  if (/^bytea$/i.test(type)) return bytea(text);
  if (!type.endsWith('[]')) return text;
  // Keep native array syntax, including explicit lower bounds, untouched.
  const start = text.trimStart();
  if (!start.startsWith('[') || /^\[\s*[+-]?\d+\s*:/.test(start)) return text;
  let values;
  try { values = parse(text); } catch { throw Error('无法识别数组，请使用 JSON 数组或 PostgreSQL 数组文本'); }
  return arrayText(values, type.slice(0, -2));
}
