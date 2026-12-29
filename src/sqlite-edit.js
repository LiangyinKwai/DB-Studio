// SQLite values can have a different storage class in each row. In the IPC
// response both INTEGER and TEXT arrive as strings to preserve i64 precision.
const integer = /^-?\d+$/;
const real = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const classes = { i: 'integer', r: 'real', b: 'blob', t: 'text' };

function int64(text) {
  if (text.length > 20 || !integer.test(text)) throw new Error('SQLite 整数格式无效');
  const n = BigInt(text);
  if (n < -(1n << 63n) || n >= (1n << 63n)) throw new Error('数值超出 SQLite 64 位整数范围');
  return n.toString();
}

function blob(hex) {
  if (typeof hex !== 'string' || hex.length % 2 || /[^a-f\d]/i.test(hex)) throw new Error('二进制字段需要 0x 开头的偶数位十六进制文本');
  return `X'${hex}'`;
}

function textLiteral(value) {
  if (/\p{Cs}/u.test(value)) throw new Error('单元格包含无效 Unicode 字符');
  if (value.includes('\0')) throw new Error('SQLite 文本不能包含空字符');
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqliteValueLiteral(value, dataType = '', storage) {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value?.$dbStudio === 'sqlite-binary') return blob(value.hex);
  if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return String(value);
  if (typeof value !== 'string') throw new Error('无法安全表示 SQLite 值');
  if (storage === 'b' || ((!storage || storage === 'n') && /^blob$/i.test(dataType))) {
    return blob(/^0x/i.test(value) ? value.slice(2) : null);
  }
  if (/^bool(?:ean)?$/i.test(dataType) && /^(true|false)$/i.test(value)) return /^true$/i.test(value) ? '1' : '0';
  // Preserve the existing numeric class in columns without type affinity.
  // For other columns let SQLite apply affinity to a quoted literal.
  if (storage === 'r' && real.test(value)) {
    if (!Number.isFinite(Number(value))) throw new Error('SQLite 浮点数超出范围');
    return /[.e]/i.test(value) ? value : `${value}.0`;
  }
  if ((storage === 'i' || /int|numeric|decimal/i.test(dataType)) && integer.test(value.trim())) {
    return int64(value.trim().replace(/^(-?)0+(?=\d)/, '$1'));
  }
  return textLiteral(value);
}

export function sqliteMatch(quotedColumn, value, storage, { allowNull = false } = {}) {
  let literal;
  if (storage === 'i' && typeof value === 'string') literal = int64(value);
  else if (storage === 'r' && Number.isFinite(value)) literal = /[.e]/i.test(String(value)) ? String(value) : `${value}.0`;
  else if (storage === 't' && typeof value === 'string') literal = textLiteral(value);
  else if (storage === 'b' && value?.$dbStudio === 'sqlite-binary') literal = blob(value.hex);
  else if (allowNull && storage === 'n' && value === null) return `${quotedColumn} IS NULL`;
  else throw new Error('SQLite 主键或存储类型无效，请刷新数据');
  const binary = storage === 't' ? ' COLLATE BINARY' : '';
  return `typeof(${quotedColumn}) = '${classes[storage]}' AND ${quotedColumn}${binary} IS ${literal}`;
}
