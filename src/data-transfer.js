import { importBudget, ImportCellError, reuseTextLiterals } from './import-sql.js';
import { delimiters, detectDelimiter, readFileText } from './import-text.js';
import { unpackIssueFile } from './import-issues.js';
import { postgresInput } from './postgres-transfer.js';
import { buildPrimaryKeyPredicate, sqlTypedValueLiteral, validateCellDraft } from './cell-edit.js';
import { sqliteImportFields, sqliteInserts, sqliteTarget, sqliteTransferLiteral, validateSqliteTypes } from './sqlite-transfer.js';
import { parse as parseJson, stringify as stringifyJson, isLosslessNumber } from 'lossless-json';

export const TRANSFER_FORMATS = ['sql', 'csv', 'json', 'txt', 'xlsx'];
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 10000;
const MAX_COLUMNS = 512;
const scalarText = value => value == null ? '' : ['mysql-binary', 'sqlite-binary'].includes(value?.$dbStudio) ? `0x${value.hex}` : typeof value === 'object' ? JSON.stringify(value) : String(value);
const quote = (value, driver) => {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('表名或字段名无效');
  const mark = driver === 'mysql' ? '`' : '"';
  return mark + value.replaceAll(mark, mark + mark) + mark;
};

export function encodeDelimited({ columns, rows }, delimiter = ',') {
  const cell = (value, header = false) => {
    if (value == null && !header) return '\\N';
    const text = scalarText(value);
    return (columns.length === 1 && text === '') || text === '\\N' || /["\r\n]/.test(text) || text.includes(delimiter) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [columns.map(value => cell(value, true)).join(delimiter), ...rows.map(row => row.map(value => cell(value)).join(delimiter))].join('\r\n');
}

export function decodeDelimited(source, delimiter = ',') {
  if (!delimiters.includes(delimiter)) throw new Error('分隔符无效');
  const text = source.replace(/^\uFEFF/, '');
  const matrix = [];
  let row = [], from = 0, quoted = false, inside = false, closed = false, escaped = false;
  // Slice once per cell. Appending each character creates millions of temporary
  // strings for a single large text field, especially in a quoted CSV.
  const position = () => `${matrix.length ? `第 ${matrix.length} 条数据` : '表头'}第 ${row.length + 1} 列`;
  function finishCell(end) {
    if (row.length >= MAX_COLUMNS) throw new Error(`最多导入 ${MAX_COLUMNS} 列`);
    const value = quoted ? text.slice(from + 1, end - 1) : text.slice(from, end);
    row.push(!quoted && value === '\\N' ? null : escaped ? value.replaceAll('""', '"') : value);
    quoted = closed = escaped = false;
  }
  function finishRow() {
    if (matrix.length && row.length !== matrix[0].length) {
      throw new Error(`第 ${matrix.length} 条数据的列数与表头不一致，应有 ${matrix[0].length} 列，实际 ${row.length} 列`);
    }
    matrix.push(row);
    if (matrix.length > MAX_IMPORT_ROWS + 1) throw new Error(`最多导入 ${MAX_IMPORT_ROWS} 行，请拆分文件`);
    row = [];
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inside) {
      if (ch !== '"') continue;
      if (text[i + 1] === '"') { escaped = true; i++; }
      else { inside = false; closed = true; }
    } else if (ch === delimiter || ch === '\r' || ch === '\n') {
      finishCell(i);
      if (ch !== delimiter) {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        finishRow();
      }
      from = i + 1;
    } else if (ch === '"' && i === from) {
      inside = quoted = true;
    } else if (closed || ch === '"') {
      throw new Error(`${position()}引号格式无效，请使用双引号转义字段中的引号`);
    }
  }
  if (inside) throw new Error(`${position()}存在未闭合的双引号`);
  if (from < text.length || row.length) { finishCell(text.length); finishRow(); }
  const columns = (matrix.shift() || []).map(scalarText);
  return validateTable({ columns, rows: matrix });
}

const jsonNumber = value => {
  const raw = value.value, number = Number(raw);
  // A database decimal may be smaller than JavaScript's smallest normal
  // float. Keep the exact literal instead of rounding a nonzero value to 0.
  if (Math.abs(number) < 2 ** -1022 && /[1-9]/.test(raw.split(/[eE]/, 1)[0])) return raw;
  return !Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)) || raw.replace(/\D/g, '').length > 15 ? raw : number;
};
export function parseLosslessJson(text) {
  return parseJson(text, (_key, value) => isLosslessNumber(value) ? jsonNumber(value) : value);
}
const jsonCell = value => isLosslessNumber(value) ? jsonNumber(value)
  : value && typeof value === 'object' ? stringifyJson(value) : value;

function validateTable(data) {
  if (!Array.isArray(data.columns) || !data.columns.length || data.columns.length > MAX_COLUMNS || data.columns.some(column => typeof column !== 'string' || !column.trim() || column.includes('\0'))) throw new Error(`首行必须有字段名，最多 ${MAX_COLUMNS} 列`);
  if (!Array.isArray(data.rows) || data.rows.length > MAX_IMPORT_ROWS) throw new Error(`最多导入 ${MAX_IMPORT_ROWS} 行，请拆分文件`);
  data.rows.forEach((row, index) => { if (!Array.isArray(row) || row.length !== data.columns.length) throw new Error(`第 ${index + 2} 行列数与表头不一致`); });
  return data;
}

export function decodeJson(text) {
  const input = parseJson(text.replace(/^\uFEFF/, ''));
  const report = unpackIssueFile(input, MAX_IMPORT_ROWS);
  const source = report || input;
  if (source && !Array.isArray(source) && Array.isArray(source.columns) && Array.isArray(source.rows)) {
    const data = validateTable({ columns: source.columns, rows: source.rows });
    if (report) {
      data.sourceRows = report.sourceRows;
      data.issueHistory = report.issueHistory;
    }
    if (source.sqliteTypes != null) {
      data.sqliteTypes = source.sqliteTypes;
      validateSqliteTypes(data);
    }
    data.rows = data.rows.map((row, i) => row.map((value, j) => {
      if (data.sqliteTypes?.[i][j] === 'b' && value?.$dbStudio === 'sqlite-binary') {
        if (typeof value.hex !== 'string') throw new Error(`第 ${i + 1} 行 SQLite BLOB 格式无效`);
        return `0x${value.hex}`;
      }
      return jsonCell(value);
    }));
    return data;
  }
  if (!Array.isArray(source) || !source.length || source.some(row => !row || typeof row !== 'object' || Array.isArray(row) || isLosslessNumber(row))) throw new Error('JSON 需要为对象数组，或包含 columns、rows 的表格对象');
  if (source.length > MAX_IMPORT_ROWS) throw new Error(`最多导入 ${MAX_IMPORT_ROWS} 行，请拆分文件`);
  const keys = new Set();
  for (const row of source) {
    for (const name of Object.keys(row)) {
      keys.add(name);
      if (keys.size > MAX_COLUMNS) throw new Error(`最多导入 ${MAX_COLUMNS} 列`);
    }
  }
  const columns = [...keys];
  return validateTable({ columns, rows: source.map(row => columns.map(column => Object.hasOwn(row, column) ? jsonCell(row[column]) : undefined)) });
}

async function excel() { const module = await import('exceljs'); return module.default || module; }
function excelValue(cell, formulaType) {
  // ExcelJS drops falsy cached results (0 and false) from cell.value.
  const formula = cell.type === formulaType;
  const value = formula ? cell.result : cell.value;
  if (formula && value == null) throw new Error('XLSX 公式没有缓存结果，请先在 Excel 中计算并保存');
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value ?? null;
  if (typeof value === 'number') { if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error('XLSX 中有精度不可靠的数字，请将长整数在源文件中存为文本'); return value; }
  if (value instanceof Date) return value.toISOString();
  if (value.richText) return value.richText.map(part => part.text).join('');
  if (value.hyperlink) return value.text || value.hyperlink;
  throw new Error('XLSX 包含不支持的单元格或错误值，请先在源文件中处理');
}

function readWorksheet(worksheet, sheets, formulaType) {
  const rowCount = worksheet.rowCount;
  if (!rowCount) return { columns: [], rows: [], sheets };
  // columnCount walks the entire sheet. Read it once, and avoid creating
  // empty ExcelJS cells for gaps in sparse rows.
  const tooLarge = { columns: [], rows: [], sheets, error: '工作表过大，请限制为 10000 行、512 列以内' };
  if (rowCount > MAX_IMPORT_ROWS + 1) return tooLarge;
  const columnCount = worksheet.columnCount;
  if (columnCount > MAX_COLUMNS) return tooLarge;
  function values(index) {
    const row = Array(columnCount).fill(null);
    worksheet.findRow(index)?.eachCell((cell, column) => {
      try { row[column - 1] = excelValue(cell.master, formulaType); }
      catch (error) { throw new Error(`单元格 ${cell.address}：${error.message}`); }
    });
    return row;
  }
  const columns = values(1).map(scalarText);
  const rows = Array.from({ length: rowCount - 1 }, (_, index) => values(index + 2));
  return { ...validateTable({ columns, rows }), sheets };
}

export async function readTransferFile(file, { format = file.name.split('.').at(-1).toLowerCase(), sheet = 0, encoding, delimiter = format === 'txt' ? '\t' : ',' } = {}) {
  if (file.size > MAX_IMPORT_BYTES) throw new Error('文件不能超过 20 MiB，请拆分后导入');
  if (format === 'xlsx') {
    const Excel = await excel(); const workbook = new Excel.Workbook();
    await workbook.xlsx.load(await file.arrayBuffer());
    const sheets = workbook.worksheets.map(sheet => sheet.name), worksheet = workbook.worksheets[sheet];
    if (!worksheet) throw new Error('XLSX 没有可读取的工作表');
    try { return readWorksheet(worksheet, sheets, Excel.ValueType.Formula); }
    catch (error) {
      // Keep the selector usable when only the current sheet is invalid.
      error.sheets = sheets;
      throw error;
    }
  }
  const delimited = format === 'csv' || format === 'txt';
  const input = await readFileText(file, delimited ? encoding : undefined);
  const { text } = input;
  if (format === 'json') return decodeJson(text);
  if (delimited) {
    const separator = delimiter === 'auto' ? detectDelimiter(text, format === 'txt' ? '\t' : ',') : delimiter;
    const table = decodeDelimited(text, separator);
    if (encoding || delimiter === 'auto') {
      table.encoding = input.encoding;
      table.delimiter = separator;
    }
    return table;
  }
  if (format === 'sql') return { sql: text.replace(/^\uFEFF/, '') };
  throw new Error('支持 SQL、CSV、JSON、TXT、XLSX 文件');
}

const required = field => !field.nullable && !field.identity && !field.generated && field.defaultValue == null;
export function autoMapColumns(source, fields) {
  const writable = fields.filter(field => !field.generated);
  const unique = (names, key) => {
    const index = new Map();
    for (const name of names) index.set(key(name), index.has(key(name)) ? null : name);
    return index;
  };
  const identity = name => name;
  const fold = name => name.toLowerCase();
  const exact = unique(source, identity), inputs = unique(source, fold);
  const targets = unique(writable.map(f => f.name), fold);
  const names = new Set(writable.map(f => f.name));
  // An exact match must never be displaced by an earlier folded match.
  // Leave duplicate headers and case-sensitive ambiguities for explicit review.
  return source.map(column => {
    if (!exact.get(column)) return '';
    if (names.has(column)) return column;
    const key = fold(column);
    return inputs.get(key) && targets.get(key) || '';
  });
}

const converter = (driver, literal) => (input, field, budget) =>
  importCellLiteral(input, field, driver, undefined, literal, budget);

export function buildImportSql(data, mapping, table, driver = 'postgres', valueLiteral = sqlTypedValueLiteral) {
  return compileImport(data, mapping, table, driver, converter(driver, valueLiteral));
}

// The editor may revisit the same values repeatedly while mapping columns,
// correcting cells or undoing. Always recheck the mapping and rebuild the
// complete SQL. SQLite has per-cell storage tags and a separate compiler.
export function createImportCompiler(table, driver) {
  const convert = converter(driver, sqlTypedValueLiteral);
  const reuse = reuseTextLiterals(convert);
  return (data, mapping) => compileImport(data, mapping, table, driver, data.rows?.length >= 512 ? reuse : convert);
}

export function buildInspectionRows(data, mapping, table) {
  return compileImport(data, mapping, table, 'sqlite', null, true);
}

// Share the exact dialect conversions between the cell editor and the final
// compilation. Never splice a text draft directly into an INSERT.
export function importCellLiteral(original, field, driver, storage, valueLiteral = sqlTypedValueLiteral, budget = importBudget()) {
  if (original === undefined) {
    if (required(field)) throw new Error('缺少必填字段');
    return 'DEFAULT';
  }
  if (driver === 'sqlite') return sqliteTransferLiteral(original, field, storage);
  let value = original === null ? null : scalarText(original);
  if (driver === 'postgres') value = postgresInput(value, field.dataType);
  validateCellDraft(value, { dataType: field.dataType, allowNull: field.nullable === true });
  const bool = typeof original === 'boolean' && (driver !== 'postgres' || /^(?:bool|boolean)$/i.test(field.dataType));
  return valueLiteral(bool ? original : value, field.dataType, driver, budget);
}

function compileImport(data, mapping, table, driver, convert, individual = false) {
  if (driver === 'sqlite') sqliteTarget(table);
  else if (!['postgres', 'mysql'].includes(driver) || !['table', 'partitioned_table'].includes(table.kind)) throw new Error('仅支持导入 PostgreSQL/MySQL/SQLite 数据表');
  validateTable(data);
  if (!Array.isArray(mapping) || mapping.length !== data.columns.length) throw new Error('源列和目标字段映射不完整');
  if (!data.rows.length) throw new Error('文件没有可导入的数据行');
  const fields = driver === 'sqlite' ? sqliteImportFields(table) : table.columns || [];
  const selected = mapping.map((name, index) => ({ field: fields.find(field => field.name === name), index, name })).filter(item => item.name);
  if (!selected.length) throw new Error('至少映射一个字段');
  if (new Set(selected.map(item => item.name)).size !== selected.length) throw new Error('多个源列不能映射到同一个目标字段');
  if (selected.some(item => !item.field || item.field.generated)) throw new Error('目标字段无效，生成列不能导入');
  for (const field of fields) if (required(field) && !selected.some(item => item.name === field.name)) throw new Error(`缺少必填字段：${field.name}`);
  if (driver === 'sqlite') return sqliteInserts(data, selected, table, required, individual);
  const override = driver === 'postgres' && selected.some(({ field }) => field.identity && field.identityGeneration !== 'byDefault') ? ' OVERRIDING SYSTEM VALUE' : '';
  const target = `${quote(table.schema, driver)}.${quote(table.name, driver)}`;
  const names = selected.map(item => quote(item.name, driver)).join(', ');
  const header = `INSERT INTO ${target} (${names})${override}\nVALUES\n`;
  const budget = importBudget();
  budget.add(header);
  const chunks = [header];
  for (const [index, row] of data.rows.entries()) {
    const values = selected.map(({ field, index: column }) => {
      try {
        return convert(row[column], field, budget);
      } catch (error) { throw new ImportCellError(index, column, field.name, error.message); }
    });
    const chunk = (index ? ',\n(' : '(') + values.join(', ') + ')';
    budget.add(chunk);
    chunks.push(chunk);
  }
  return chunks.join('') + ';';
}

export function buildCopiedRowsSql(data, table, driver, operation) {
  return buildSelectedRowsSql(data, table, driver, operation, (value, dataType, dialect) =>
    sqlTypedValueLiteral(value, dataType, dialect, { readable: true }));
}

function buildSelectedRowsSql(data, table, driver, operation, valueLiteral) {
  if (driver === 'sqlite') {
    sqliteTarget(table);
    validateTable(data);
    validateSqliteTypes(data);
  } else if (!['postgres', 'mysql'].includes(driver) || !['table', 'partitioned_table'].includes(table?.kind)) throw new Error('需要能够识别来源的数据表');
  if (!data.rows.length) throw new Error('请选择要复制的数据行');
  const fields = data.columns.map(name => {
    const field = table.columns.find(item => item.name === name);
    if (!field) throw new Error(`缺少字段 ${name} 的元数据，请刷新后重试`);
    return field;
  });
  if (new Set(data.columns).size !== data.columns.length || data.rows.some(row => row.length !== fields.length || fields.some((_, index) => row[index] === undefined))) {
    throw new Error('结果中的字段或行数据不完整');
  }
  if (operation === 'insert') {
    const mapping = fields.map(field => field.generated ? '' : field.name);
    const excerpt = { ...table, columns: table.columns.map(field => ({ ...field, nullable: true })) };
    return buildImportSql(data, mapping, excerpt, driver, valueLiteral);
  }
  if (operation !== 'update') throw new Error('SQL 格式无效');
  const primaryKeys = table.primaryKeys || [];
  const keyTypes = Object.fromEntries(table.columns.map(field => [field.name, field.dataType]));
  const updated = fields.map((field, index) => ({ field, index })).filter(({ field }) =>
    !primaryKeys.includes(field.name) && !field.generated &&
    !(driver === 'postgres' && field.identity && field.identityGeneration !== 'byDefault'));
  if (!updated.length) throw new Error('所选行没有可更新的非主键字段');
  const qualified = driver === 'sqlite' ? sqliteTarget(table) : `${quote(table.schema, driver)}.${quote(table.name, driver)}`;
  const sql = data.rows.map((row, rowIndex) => {
    const sqliteTypes = data.sqliteTypes?.[rowIndex];
    const where = buildPrimaryKeyPredicate({ primaryKeys, columns: data.columns, row, driver, keyTypes, valueLiteral, sqliteTypes });
    const set = updated.map(({ field, index }) => {
      const literal = driver === 'sqlite' ? sqliteTransferLiteral(row[index], field, sqliteTypes?.[index]) : valueLiteral(row[index], field.dataType, driver);
      return `${quote(field.name, driver)} = ${literal}`;
    });
    return `UPDATE ${driver === 'sqlite' ? 'OR ABORT ' : table.only && driver === 'postgres' ? 'ONLY ' : ''}${qualified}\nSET ${set.join(', ')}\nWHERE ${where};`;
  }).join('\n\n');
  if (new TextEncoder().encode(sql).length > 8 * 1024 * 1024) throw new Error('生成的 SQL 超过 8 MiB，请分批复制');
  return sql;
}

export async function createExport(data, format, { table, driver = 'postgres', title = 'query' } = {}) {
  if (!TRANSFER_FORMATS.includes(format)) throw new Error('导出格式无效');
  const name = `${title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'query'}.${format}`;
  if (format === 'xlsx') {
    const Excel = await excel(); const workbook = new Excel.Workbook();
    workbook.creator = 'Keybay'; const sheet = workbook.addWorksheet('Data');
    const matrix = [data.columns, ...data.rows].map(row => row.map(value => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error('数据含不可靠的整数，请重新查询并以文本返回');
      const cell = value == null ? null : typeof value === 'object' ? scalarText(value) : value;
      if (typeof cell === 'string' && cell.length > 32767) throw new Error('单元格超过 XLSX 的 32767 字符限制，请使用 JSON 导出');
      return cell;
    }));
    sheet.addRows(matrix); sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: data.columns.length } };
    sheet.columns.forEach((column, index) => { column.width = Math.min(48, Math.max(12, data.columns[index].length + 4)); });
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    return { name, bytes: new Uint8Array(await workbook.xlsx.writeBuffer()), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  }
  let contents;
  if (format === 'json') {
    if (driver === 'sqlite') validateSqliteTypes(data);
    contents = JSON.stringify({ format: 'db-studio', version: 1, columns: data.columns, rows: data.rows,
      sqliteTypes: driver === 'sqlite' ? data.sqliteTypes : undefined }, null, 2);
  }
  else if (format === 'sql') {
    if (!table) throw new Error('请从表数据页导出 INSERT SQL');
    // Export may intentionally contain only selected columns. Missing required
    // columns are valid for an excerpt, and are checked when importing it.
    contents = data.rows.length ? '-- Keybay 数据导出；生成列由数据库维护。\n' + buildSelectedRowsSql(data, table, driver, 'insert', sqlTypedValueLiteral) : '-- 没有可导出的数据\n';
  } else contents = '\uFEFF' + encodeDelimited(data, format === 'txt' ? '\t' : ',');
  return { name, contents, mime: format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8' };
}
