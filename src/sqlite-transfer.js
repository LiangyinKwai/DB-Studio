import { quoteIdentifier } from './cell-edit.js';
import { sqliteValueLiteral } from './sqlite-edit.js';

const q = name => quoteIdentifier(name, 'sqlite');
const integer = /^[+-]?\d+$/;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export function sqliteTarget(table) {
  if (table?.kind !== 'table' || (table.schema && table.schema !== 'main') ||
      (table.database && table.database !== 'main')) throw new Error('SQLite 仅支持 main 中的数据表');
  return `"main".${q(table.name)}`;
}

// A single INTEGER PRIMARY KEY in a rowid table can be omitted, even when
// PRAGMA table_xinfo reports NOT NULL for an explicitly declared constraint.
export function sqliteImportFields(table) {
  const fields = table.columns || [];
  const keys = table.primaryKeys || fields.filter(field => field.primaryKey).map(field => field.name);
  if (keys.length !== 1 || /\bWITHOUT\s+ROWID\b/i.test(table.definition || '')) return fields;
  return fields.map(field => field.name === keys[0] && /^integer$/i.test(field.dataType?.trim())
    ? { ...field, identity: true } : field);
}

export function validateSqliteTypes({ columns, rows, sqliteTypes }) {
  if (sqliteTypes == null) return;
  if (!Array.isArray(sqliteTypes) || sqliteTypes.length !== rows.length ||
      sqliteTypes.some(types => typeof types !== 'string' || types.length !== columns.length || /[^tirnb]/.test(types))) {
    throw new Error('SQLite 存储类型与行列不匹配，请检查文件或刷新数据');
  }
}

// IPC sends i64 as decimal text and REAL as a JS number. A declared type
// alone cannot distinguish INTEGER 1, REAL 1.0, TEXT '1' and BLOB X'31'.
export function sqliteTransferLiteral(value, field, storage) {
  const type = field.dataType?.trim() || '';
  if (value === null) {
    if (storage && storage !== 'n') throw new Error('SQLite 存储类型与空值不符');
    if (!field.nullable && !field.identity) throw new Error('此字段不允许设为 NULL');
    return 'NULL';
  }
  if (storage === 'n' || (storage === 't' && typeof value !== 'string')) throw new Error('SQLite 存储类型与值不符');
  if (storage === 't') return sqliteValueLiteral(value, '', 't');
  if (storage === 'b' || (!storage && /^blob$/i.test(type))) {
    // Untagged JSON object rows encode nested values as JSON text.
    if (typeof value === 'string' && value.startsWith('{')) {
      let encoded;
      try { encoded = JSON.parse(value); } catch { /* invalid BLOB below */ }
      if (encoded?.$dbStudio === 'sqlite-binary') value = encoded;
    }
    if (typeof value !== 'string' && value?.$dbStudio !== 'sqlite-binary') throw new Error('BLOB 需要 0x 开头的十六进制文本');
    return sqliteValueLiteral(value, '', 'b');
  }
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (storage === 'r' || (!storage && /^(real|double(?: precision)?|float)$/i.test(type))) {
    if (!decimal.test(text) || !Number.isFinite(Number(text))) throw new Error('SQLite 浮点数格式无效或超出范围');
    return sqliteValueLiteral(text, '', 'r');
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new Error('数字精度不可靠，请将长整数以文本导入');
  }
  if (storage === 'i' || /int/i.test(type)) {
    if (!storage && typeof value === 'boolean') return value ? '1' : '0';
    if (!integer.test(text)) throw new Error('SQLite 整数格式无效');
    return sqliteValueLiteral(text.replace(/^\+/, ''), '', 'i');
  }
  return sqliteValueLiteral(value, type);
}

export function sqliteInserts(data, selected, table, required, individual = false) {
  const target = sqliteTarget(table);
  validateSqliteTypes(data);
  const encoder = new TextEncoder();
  const mapped = selected.map(item => ({ ...item, quoted: q(item.name) }));
  const chunks = [];
  let bytes = 1;
  let previous = '';
  // SQLite has no per-cell DEFAULT keyword. Group only consecutive rows
  // with the same field list so rowid allocation and triggers stay ordered.
  for (const [index, row] of data.rows.entries()) {
    const names = [], values = [];
    for (const { field, index: column, quoted } of mapped) {
      const value = row[column];
      if (value === undefined) {
        if (required(field)) throw new Error(`第 ${index + 1} 行缺少必填字段 ${field.name}`);
        continue;
      }
      names.push(quoted);
      try { values.push(sqliteTransferLiteral(value, field, data.sqliteTypes?.[index]?.[column])); }
      catch (error) { throw new Error(`第 ${index + 1} 行 ${field.name}：${error.message}`); }
    }
    const columns = names.join(', ');
    const prefix = index && !individual ? ';\n' : '';
    let chunk;
    if (!columns) chunk = `${prefix}INSERT OR ABORT INTO ${target} DEFAULT VALUES`;
    else {
      const start = !individual && columns === previous ? ',\n' : `${prefix}INSERT OR ABORT INTO ${target} (${columns}) VALUES\n`;
      chunk = `${start}(${values.join(', ')})`;
    }
    previous = columns;
    bytes += encoder.encode(chunk).length;
    if (bytes > 8 * 1024 * 1024) throw new Error('生成的 SQL 超过 8 MiB，请拆分文件后导入');
    chunks.push(chunk);
  }
  return individual ? chunks : chunks.join('') + ';';
}
