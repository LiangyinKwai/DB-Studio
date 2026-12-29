import { sqliteMatch, sqliteValueLiteral } from './sqlite-edit.js';

// Shared, DOM-free rules for inline and dialog editing. Values and primary keys
// must come from the captured result, never the currently visible grid.
export function cellColumnName(column) {
  return typeof column === 'string' ? column : typeof column?.name === 'string' ? column.name : '';
}

const busyFlags = ['running', 'refreshing', 'paging', 'changingTransaction', 'confirming', 'resolvingTarget', 'cellSaving', 'cellBatchSaving'];
const emptyTextType = dataType => /^(?:(?:pg_catalog\.)?(?:text|character(?: varying)?|varchar|char|bpchar)|(?:tinytext|mediumtext|longtext))(?:\b|\()/i.test(String(dataType || '').trim());
const jsonType = (dataType) => /^(?:pg_catalog\.)?jsonb?$/i.test(String(dataType || '').trim());
const safeKeyValue = (value) => typeof value === 'string' || typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
const mysqlExactNumericType = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric)\b/i;
const postgresExactNumericType = /^(?:pg_catalog\.)?(?:smallint|int2|int|integer|int4|bigint|int8|(?:decimal|numeric)(?:\(\d+(?:,\s*-?\d+)?\))?)$/i;
const exactDecimalText = /^-?\d+(?:\.\d+)?$/;
const safeTypedKey = (value, dataType, driver) => {
  if (driver === 'mysql' && mysqlExactNumericType.test(dataType || '')) {
    return typeof value === 'boolean' || (safeKeyValue(value) && exactDecimalText.test(String(value)));
  }
  if (safeKeyValue(value)) return true;
  if (driver !== 'mysql' || value?.$dbStudio !== 'mysql-binary' || !/^(?:binary|varbinary|tinyblob|blob|mediumblob|longblob)\b/i.test(dataType || '')) return false;
  try { sqlTypedValueLiteral(value, dataType, driver); return true; } catch { return false; }
};
const validIdentifier = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const uniqueIndex = (columns, name) => {
  const index = columns.indexOf(name);
  return index >= 0 && columns.lastIndexOf(name) === index ? index : -1;
};

export function getCellEditCapability(tab, { column, columnIndex, rowIndex } = {}, driver = 'postgres') {
  const deny = (reason) => ({ editable: false, reason, allowNull: false, dataType: '' });
  if (!tab || !validIdentifier(tab.connectionId)) return deny('请先选择数据库连接');
  if (tab.mode !== 'write') return deny('当前查询已锁定为只读');
  if (busyFlags.some((flag) => tab[flag])) return deny('请等待当前操作完成后再编辑');
  const result = tab.result;
  if (result?.schemaChanged) return deny('表结构已改变，请刷新数据后再编辑');
  if (result?.transactionOutcomeUnknown) return deny(`${result.writeOutcomeUnknown ? '写入' : '事务'}结果未知，请刷新并核对数据库后再编辑`);
  if (result?.transactionRolledBack) return deny('事务已回滚，请刷新结果后再编辑');
  if (!result?.executed) return deny('请先加载数据后再编辑');
  if (result.connectionId && result.connectionId !== tab.connectionId) return deny('结果所属连接已改变，请重新加载数据');
  if (!Array.isArray(result.columns) || !Array.isArray(result.rows) ||
      !Number.isInteger(columnIndex) || !Number.isInteger(rowIndex) || columnIndex < 0 || rowIndex < 0 ||
      columnIndex >= result.columns.length || rowIndex >= result.rows.length) return deny('当前单元格已失效，请重新加载数据');
  const columns = result.columns.map(cellColumnName);
  const name = columns[columnIndex];
  const row = result.rows[rowIndex];
  if (!validIdentifier(name) || (column !== undefined && column !== name) || uniqueIndex(columns, name) < 0 ||
      !Array.isArray(row) || row.length !== columns.length || row[columnIndex] === undefined) return deny('无法确定此单元格对应的字段');

  if (driver === 'redis') {
    if (result.redisValueTruncated) return deny('当前值仅为截断预览，不能编辑；请分段读取完整数据');
    const editableColumn = tab.redisType === 'zset' ? 'score' : 'value';
    if (typeof tab.redisKey !== 'string' || name !== editableColumn || !['string', 'hash', 'list', 'zset'].includes(tab.redisType)) {
      return deny(tab.redisType === 'stream' ? '消息内容不可修改，可通过消息操作追加或删除' : tab.redisType === 'set' ? '集合成员可通过成员操作添加或移除' : '可编辑字符串、哈希值、列表值和有序集合分数；标识列不可修改');
    }
    if (row[columnIndex] === null) return deny('当前 Redis 值已失效，请重新加载数据');
    if (tab.redisType === 'hash') {
      const fieldIndex = uniqueIndex(columns, 'field');
      if (fieldIndex < 0 || typeof row[fieldIndex] !== 'string') return deny('无法确定要编辑的 Redis 字段');
    }
    if (tab.redisType === 'list') {
      const index = uniqueIndex(columns, 'index');
      if (index < 0 || !Number.isSafeInteger(row[index]) || row[index] < 0) return deny('列表下标无效，请刷新数据');
    }
    if (tab.redisType === 'zset') {
      const index = uniqueIndex(columns, 'member');
      if (index < 0 || typeof row[index] !== 'string') return deny('无法确定有序集合成员');
      return { editable: true, reason: '', allowNull: false, allowEmpty: false, dataType: 'redis-score' };
    }
    return { editable: true, reason: '', allowNull: false, allowEmpty: true, dataType: '' };
  }

  if (!['postgres', 'mysql', 'sqlite'].includes(driver)) return deny('此数据库暂不支持单元格编辑');
  const browse = tab.browse || result.editTable;
  if (!browse || !['table', 'partitioned_table'].includes(browse.kind)) return deny(result.editReason || '查询结果需能确认原表、字段和完整主键后才能编辑');
  if (!validIdentifier(browse.schema) || !validIdentifier(browse.name) ||
      (browse.connectionId && browse.connectionId !== tab.connectionId)) return deny('无法确认当前表的执行位置');
  if (driver === 'sqlite' && (!tab.browse || browse.schema !== 'main' || browse.kind !== 'table' || (browse.database && browse.database !== 'main'))) return deny('请从 main 数据表打开网格后再编辑');
  const metadata = Array.isArray(browse.columns) ? browse.columns.filter((item) => item.name === name) : [];
  if (metadata.length !== 1) return deny('请先加载完整表结构后再编辑');
  const field = metadata[0];
  if (driver === 'mysql' && /^(?:geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)\b/i.test(field.dataType || '')) return deny('空间字段请使用 ST_GeomFromText 等 MySQL SQL 函数修改');
  if (driver === 'sqlite' && result.sqliteTypes?.[rowIndex]?.length !== columns.length) return deny('结果缺少 SQLite 存储类型，请刷新数据');
  const primaryKeys = browse.primaryKeys;
  if (!Array.isArray(primaryKeys) || !primaryKeys.length) return deny('当前表没有主键，无法安全定位要更新的行');
  if (field.generated) return deny('生成字段由数据库维护，不可修改');
  if (field.identity && driver === 'postgres' && field.identityGeneration !== 'byDefault') return deny('此 PostgreSQL 字段为 GENERATED ALWAYS identity，数据库仅允许写入 DEFAULT');
  if (new Set(primaryKeys).size !== primaryKeys.length || primaryKeys.some((key) => !validIdentifier(key)) ||
      browse.columns.some((item) => item.primaryKey && !primaryKeys.includes(item.name))) {
    return deny('主键信息不完整，请重新加载表结构');
  }
  for (const key of primaryKeys) {
    const index = uniqueIndex(columns, key);
    if (driver === 'sqlite') {
      if (index < 0 || !browse.columns.some(field => field.name === key && field.primaryKey)) return deny('主键信息不完整，请刷新数据');
      try { sqliteMatch(quoteIdentifier(key, driver), row[index], result.sqliteTypes?.[rowIndex]?.[index]); }
      catch { return deny('缺少有效主键或存储类型，无法安全定位要更新的行'); }
    } else if (index < 0 || !safeTypedKey(row[index], browse.columns.find(field => field.name === key)?.dataType, driver)) return deny('结果缺少有效主键，无法安全定位要更新的行');
  }
  return { editable: true, reason: '', allowNull: !primaryKeys.includes(name) && !field.primaryKey && field.nullable === true, allowEmpty: emptyTextType(field.dataType) || (driver === 'sqlite' && result.sqliteTypes?.[rowIndex]?.[columnIndex] === 't'), dataType: field.dataType || '' };
}

export function validateCellDraft(value, { dataType = '', allowNull = false } = {}) {
  if (value === null) {
    if (!allowNull) throw new Error('此字段不允许设为 NULL');
    return null;
  }
  if (typeof value !== 'string') throw new Error('单元格内容必须为文本或 NULL');
  if (dataType === 'redis-score' && (!value.trim() || !Number.isFinite(Number(value)))) throw new Error('分数必须为有限数值');
  if (jsonType(dataType)) {
    try { JSON.parse(value); }
    catch { throw new Error('JSON 格式无效，请修正后再保存'); }
  }
  // Parsing is validation only: serializing would round large JSON integers,
  // rewrite whitespace and erase the distinction between text and SQL NULL.
  return value;
}

export function quoteIdentifier(value, driver) {
  if (!validIdentifier(value)) throw new Error('表名、字段名和主键名不能为空或包含空字符');
  const quote = driver === 'mysql' ? '`' : '"';
  return quote + value.replaceAll(quote, quote + quote) + quote;
}

const utf8 = new TextEncoder();
const hexPairs = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, '0'));
function textHex(bytes) {
  if (typeof bytes.toHex === 'function') return bytes.toHex();
  // Older WebViews lack Uint8Array.toHex. Keep the large path in typed
  // arrays instead of allocating one JS string or array slot per byte.
  if (bytes.length < 512) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += hexPairs[bytes[i]];
    return hex;
  }
  const out = new Uint8Array(2 * bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const pair = hexPairs[bytes[i]];
    out[i * 2] = pair.charCodeAt(0);
    out[i * 2 + 1] = pair.charCodeAt(1);
  }
  return new TextDecoder().decode(out);
}

export function sqlValueLiteral(value, driver = 'postgres', { readable = false, checkSize } = {}) {
  if (driver === 'sqlite') return sqliteValueLiteral(value);
  if (!['postgres', 'mysql'].includes(driver)) throw new Error('此数据库暂不支持数据写入');
  if (value === null) return 'NULL';
  if (typeof value === 'number' || typeof value === 'boolean') {
    if (!safeKeyValue(value)) throw new Error('主键值无法安全表示，请重新加载数据');
    return String(value);
  }
  if (value && typeof value === 'object') {
    try { value = JSON.stringify(value); }
    catch { throw new Error('JSON 数据无法序列化'); }
  }
  if (typeof value !== 'string') throw new Error('写入内容必须为文本、数值、布尔值、JSON 或 NULL');
  if (/\p{Cs}/u.test(value)) throw new Error('单元格包含无效 Unicode 字符');
  if (readable && !/[\\\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    const prefix = driver === 'mysql' && /[^\x00-\x7f]/.test(value) ? '_utf8mb4' : '';
    return `${prefix}'${value.replaceAll("'", "''")}'`;
  }
  if (driver === 'mysql') {
    // Backslashes and control characters need a mode-independent representation.
    const bytes = utf8.encode(value);
    checkSize?.(bytes.length * 2 + "CONVERT(X'' USING utf8mb4)".length);
    return `CONVERT(X'${textHex(bytes)}' USING utf8mb4)`;
  }
  if (value.includes('\0')) throw new Error('PostgreSQL 文本不能包含空字符');
  checkSize?.(value.length + 3);
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}

export function sqlTypedValueLiteral(value, dataType = '', driver = 'postgres', options) {
  if (driver === 'sqlite') return sqliteValueLiteral(value, dataType, options?.storage);
  if (options?.readable && typeof value === 'string' && exactDecimalText.test(value) &&
      (driver === 'mysql' ? mysqlExactNumericType.test(dataType) : driver === 'postgres' && postgresExactNumericType.test(dataType))) {
    return value;
  }
  if (driver !== 'mysql' || value === null) return sqlValueLiteral(value, driver, options);
  if (typeof value === 'boolean' && !dataType) return sqlValueLiteral(value, driver);
  if (typeof value === 'boolean') {
    if (/^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bool|boolean|bit)\b/i.test(dataType)) return value ? '1' : '0';
    value = String(value);
  }
  if (/^(?:geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)\b/i.test(dataType)) throw new Error('空间数据请使用 MySQL 原生 SQL 和 ST_GeomFromWKB 导入，不能直接写入内部字节');
  if (/^(?:binary|varbinary|tinyblob|blob|mediumblob|longblob)\b/i.test(dataType)) {
    let hex;
    if (value && typeof value === 'object' && value.$dbStudio === 'mysql-binary') hex = value.hex;
    else if (typeof value === 'string') {
      if (/^0x/i.test(value)) hex = value.slice(2);
      else { try { const encoded = JSON.parse(value); if (encoded.$dbStudio === 'mysql-binary') hex = encoded.hex; } catch {} }
    }
    if (typeof hex !== 'string' || hex.length % 2 || /[^a-f\d]/i.test(hex)) throw new Error('二进制字段需要 0x 开头的偶数位十六进制文本');
    return `X'${hex}'`;
  }
  const bit = String(dataType).match(/^bit(?:\((\d+)\))?$/i);
  if (bit) {
    const text = typeof value === 'boolean' ? value ? '1' : '0' : String(value);
    if (!/^\d+$/.test(text) || BigInt(text) >= 1n << BigInt(bit[1] || 1)) throw new Error(`BIT 字段超出 ${bit[1] || 1} 位范围`);
    return text;
  }
  if (/^(?:bool(?:ean)?\b|tinyint\(1\)(?=\s|$))/i.test(dataType) && (typeof value === 'boolean' || /^(?:true|false)$/i.test(String(value)))) return String(value).toLowerCase() === 'true' ? '1' : '0';
  return sqlValueLiteral(value, driver, options);
}

export function buildPrimaryKeyPredicate({ primaryKeys, columns, row, driver, sqliteTypes, keyTypes = {}, valueLiteral = sqlTypedValueLiteral }) {
  const q = (identifier) => quoteIdentifier(identifier, driver);
  if (!Array.isArray(columns) || !Array.isArray(row) || columns.length !== row.length) throw new Error('结果字段和行数据不完整');
  const names = columns.map(cellColumnName);
  if (!Array.isArray(primaryKeys) || !primaryKeys.length || new Set(primaryKeys).size !== primaryKeys.length) {
    throw new Error('缺少完整主键，无法安全定位要更新的行');
  }
  return primaryKeys.map((key) => {
    q(key);
    const index = uniqueIndex(names, key);
    if (driver === 'sqlite' && index >= 0) return sqliteMatch(q(key), row[index], sqliteTypes?.[index]);
    if (index < 0 || !safeTypedKey(row[index], keyTypes[key], driver)) throw new Error('结果缺少有效主键，无法安全定位要更新的行');
    const original = row[index];
    // A MySQL string-to-number comparison can round BIGINT or DECIMAL keys.
    const literal = driver === 'mysql' && mysqlExactNumericType.test(keyTypes[key] || '') && typeof original !== 'boolean'
      ? String(original) : valueLiteral(original, keyTypes[key], driver);
    return `${q(key)} ${driver === 'mysql' ? '<=>' : 'IS NOT DISTINCT FROM'} ${literal}`;
  }).join(' AND ');
}

export function buildCellUpdateSql({ schema, name, only = false, column, primaryKeys, columns, row, value, driver = 'postgres', dataType, capability, sqliteTypes, keyTypes = {} } = {}) {
  if (!['postgres', 'mysql', 'sqlite'].includes(driver)) throw new Error('此数据库暂不支持单元格编辑');
  if (value !== null && typeof value !== 'string') throw new Error('单元格内容必须为文本或 NULL');
  const q = (identifier) => quoteIdentifier(identifier, driver);
  const table = `${q(schema)}.${q(name)}`;
  q(column);
  let predicate = buildPrimaryKeyPredicate({ primaryKeys, columns, row, driver, keyTypes, sqliteTypes });
  const index = uniqueIndex(columns.map(cellColumnName), column);
  if (index < 0) throw new Error('结果中缺少唯一对应的待编辑字段');
  if (primaryKeys.includes(column) && value === null) throw new Error('主键不能设为 NULL');
  if (driver === 'sqlite') {
    if (schema !== 'main') throw new Error('SQLite 仅支持 main 数据表');
    if (!primaryKeys.includes(column)) predicate += ` AND ${sqliteMatch(q(column), row[index], sqliteTypes?.[index], { allowNull: true })}`;
    const literal = sqliteValueLiteral(value, dataType || capability?.dataType, sqliteTypes?.[index]);
    return `UPDATE OR ABORT ${table} SET ${q(column)} = ${literal} WHERE ${predicate} RETURNING *;`;
  }
  return `UPDATE ${only && driver === 'postgres' ? 'ONLY ' : ''}${table} SET ${q(column)} = ${sqlTypedValueLiteral(value, dataType || capability?.dataType, driver)} WHERE ${predicate};`;
}
