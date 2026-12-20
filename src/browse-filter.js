import { cellColumnName, quoteIdentifier, sqlValueLiteral } from './cell-edit.js';

// A refresh can change both column positions and row identities.
export function refreshedFilters(filters, previous, current) {
  const names = current.map(cellColumnName);
  return filters.flatMap(filter => {
    const name = cellColumnName(previous[filter.column]);
    const column = names.indexOf(name);
    return name && column >= 0 && column === names.lastIndexOf(name) ? [{ ...filter, column }] : [];
  });
}

const comparisons = new Map(Object.entries({
  equal: '=', notEqual: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=',
}));
const numericType = /^(?:tinyint|smallint|mediumint|int|integer|bigint|int[248]|decimal|numeric|real|float[48]?|double|(?:small|big)?serial)\b/i;

export function browseFilterSql(browse, driver, columns, filters, search = '') {
  const quote = name => quoteIdentifier(name, driver);
  const literal = value => sqlValueLiteral(String(value), driver, { readable: true });
  const types = new Map((browse.columns || []).map(field => [field.name, field.dataType]));
  const fields = columns.map(column => {
    const name = cellColumnName(column);
    const id = quote(name);
    const text = `CAST(${id} AS ${driver === 'mysql' ? 'CHAR' : 'TEXT'})`;
    return { id, text, type: types.get(name) || column.dataType };
  });
  // Substring searches treat % and _ literally, just like the grid.
  const contains = (text, value) => driver === 'mysql'
    ? `LOCATE(LOWER(${literal(value)}), LOWER(${text})) > 0`
    : `${driver === "sqlite" ? "INSTR" : "STRPOS"}(LOWER(${text}), LOWER(${literal(value)})) > 0`;
  const conditions = filters.map(({ column, operator, value }) => {
    const { id, text, type } = fields[column];
    switch (operator) {
      case 'isNull': return `${id} IS NULL`;
      case 'notNull': return `${id} IS NOT NULL`;
      case 'empty': return `${driver === "sqlite" ? "LENGTH" : "CHAR_LENGTH"}(${text}) = 0`;
      case 'notEmpty': return `${driver === "sqlite" ? "LENGTH" : "CHAR_LENGTH"}(${text}) > 0`;
      case 'contains': return contains(text, value);
      case 'notContains': return `NOT (${contains(text, value)})`;
    }
    const op = comparisons.get(operator);
    if (!op) throw new Error('不支持的筛选条件');
    const number = String(value).trim();
    if (numericType.test(type) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(number))
      return `${id} ${op} ${number}`;
    return `LOWER(${text}) ${op} LOWER(${literal(value)})`;
  });
  // Global search includes the grid's display label for null cells.
  if (search.trim()) {
    const any = fields.map(({ text }) => contains(`COALESCE(${text}, 'NULL')`, search.trim()));
    conditions.push(`(\n    ${any.join('\n    OR ')}\n  )`);
  }
  if (!conditions.length) throw new Error('没有可复制的筛选条件');
  return `SELECT *\nFROM ${quote(browse.schema)}.${quote(browse.name)}\nWHERE ${conditions.join('\n  AND ')};`;
}

// Order by every primary-key field. A partial composite key still permits ties.
export function tablePageSql({ schema, name, page, pageSize, primaryKeys }, driver) {
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(pageSize) ||
      pageSize < 1 || pageSize >= 1000 || !Number.isSafeInteger(page * pageSize)) {
    throw new Error("分页范围无效");
  }
  const quote = field => quoteIdentifier(field, driver);
  const order = primaryKeys?.length ? `\nORDER BY ${primaryKeys.map(quote).join(", ")}` : "";
  return `SELECT *\nFROM ${quote(schema)}.${quote(name)}${order}\nLIMIT ${pageSize + 1} OFFSET ${page * pageSize};`;
}
