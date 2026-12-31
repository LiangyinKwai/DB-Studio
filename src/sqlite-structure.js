import { buildKeyChanges, structureKeyChanged } from './structure-keys.js';

// SQLite folds only ASCII letters when it resolves object names.
const fold = value => value.replace(/[A-Z]/g, c => c.toLowerCase());
function quote(name) {
  if (typeof name !== 'string' || !name.trim() || /[\0\r\n]/.test(name)) throw new Error('名称不能为空或包含换行、空字符');
  return '"' + name.replaceAll('"', '""') + '"';
}

function definition(row, { create, strict, primary }) {
  const field = quote(row.name);
  const type = String(row.dataType ?? '').trim().toUpperCase();
  // Limit the editor to declarations it can represent without interpreting
  // additional constraints, generated expressions or arbitrary SQL.
  if (!/^(?:(?:TINY|SMALL|BIG)?INT|INTEGER|TEXT|BLOB|REAL|FLOAT|DOUBLE(?: PRECISION)?|BOOLEAN|DATE|DATETIME|TIME|TIMESTAMP|JSON|ANY|(?:VAR)?CHAR(?:\(\d+\))?|(?:NUMERIC|DECIMAL)(?:\(\d+(?:,\s*\d+)?\))?)$/.test(type)) {
    throw new Error(`${row.name} 的字段类型不受支持，请选择 SQLite 类型或使用 SQL 编辑器`);
  }
  if (strict && !/^(?:INT|INTEGER|REAL|TEXT|BLOB|ANY)$/.test(type)) throw new Error('STRICT 表仅支持 INT、INTEGER、REAL、TEXT、BLOB、ANY');
  if (row.comment || row.generated) throw new Error('SQLite 可视化编辑暂不支持生成列或列备注');
  if (!create && (row.primaryKey || row.identity)) throw new Error('SQLite 不能向已有表追加主键或自增字段');
  if (row.primaryKey && row.nullable) throw new Error(`主键 ${row.name} 不能设为可空`);
  const value = String(row.defaultValue ?? '').trim();
  if (row.identity) {
    if (type !== 'INTEGER' || !row.primaryKey || primary.length !== 1) throw new Error('SQLite 自增字段必须是单列 INTEGER 主键');
    if (value) throw new Error('自增主键不能同时设置默认值');
    return `${field} INTEGER PRIMARY KEY AUTOINCREMENT`;
  }
  if (!row.nullable && ((!create && !value) || /^NULL$/i.test(value))) throw new Error(`${row.name} 是非空字段，请设置非空默认值`);
  if (value) {
    const constant = /^(?:NULL|TRUE|FALSE|'(?:[^']|'')*'|X'(?:[a-f\d]{2})*'|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i;
    const current = /^(?:CURRENT_TIME|CURRENT_DATE|CURRENT_TIMESTAMP)$/i;
    if (value.includes('\0') || (!constant.test(value) && !(create && current.test(value)))) {
      throw new Error(`${row.name} 的默认值请填写单引号文本、数值、布尔值、NULL 或二进制常量${create ? '，也可填 CURRENT_TIMESTAMP 等时间常量' : '，追加列不支持动态时间'}`);
    }
  }
  return `${field} ${type}${row.nullable ? '' : ' NOT NULL'}${value ? ' DEFAULT ' + value : ''}`;
}

export function sqliteStructurePlan(details, rows, keys, { create = false, tableComment = details.comment ?? '', validateExpression } = {}) {
  if (details.schema !== 'main' || (!create && (details.kind !== 'table' || /^\s*CREATE\s+VIRTUAL\b/i.test(details.definition)))) {
    throw new Error('仅支持编辑 SQLite main 中的普通表');
  }
  if (create ? details.comment : tableComment !== (details.comment ?? '')) throw new Error('SQLite 不支持表备注');
  const name = create ? details.name?.trim() : details.name;
  if (!name) throw new Error('请输入表名');
  if (/^sqlite_/i.test(name)) throw new Error('sqlite_ 是 SQLite 保留的表名前缀');
  const table = `"main".${quote(name)}`;
  const kept = rows.filter(row => !row.removed);
  if (!kept.length || kept.every(row => row.generated)) throw new Error('请至少保留一个普通字段');
  const originals = details.columns || [];
  const oldNames = new Set(originals.map(column => fold(column.name)));
  const names = new Set();
  for (const row of kept) {
    try {
      quote(row.name);
      const key = fold(row.name);
      if (names.has(key)) throw new Error(`字段名重复：${row.name}`);
      if (key !== fold(row.original?.name || '') && oldNames.has(key)) throw new Error(`字段名 ${row.name} 已存在，请分步修改`);
      names.add(key);
    } catch (error) {
      throw Object.assign(error, { column: row, field: 'name' });
    }
  }
  if (!create && keys?.constraints?.some(structureKeyChanged)) throw new Error('SQLite 修改已有约束需要重建表，请使用 SQL 编辑器');
  const dependent = keys?.indexes?.find(index => !index.removed && index.columns.some(column => column.removed));
  if (dependent) throw new Error(`待删除字段仍被索引 ${dependent.name} 使用，请在索引页修改或删除该索引`);
  if (keys?.constraints?.some(row => !row.removed && !['unique', 'check', 'foreign_key'].includes(row.kind) && structureKeyChanged(row))) {
    throw new Error('请在字段页设置主键');
  }
  const changes = buildKeyChanges({ ...details, name }, rows, keys, {
    mysql: false, sqlite: true, q: quote, validateExpression,
  });
  const primary = kept.filter(row => row.primaryKey);
  const statements = [...changes.dropIndexes];
  let changed = 0, dropped = 0;
  if (create) {
    const fields = kept.map(row => definition(row, { create, primary }));
    if (primary.length && !primary.some(row => row.identity)) fields.push(`PRIMARY KEY (${primary.map(row => quote(row.name)).join(', ')})`);
    fields.push(...changes.addClauses, ...changes.foreignKeys);
    statements.push(`CREATE TABLE ${table} (\n  ${fields.join(',\n  ')}\n);`);
    changed = kept.length;
  } else {
    // Native ALTER preserves the original DDL, constraints and dependent objects.
    // A failed dependency check must abort the complete batch in the backend.
    const strict = /\)\s*(?:WITHOUT\s+ROWID\s*,\s*)?STRICT(?:\s*,\s*WITHOUT\s+ROWID)?\s*;?$/i.test(details.definition);
    const alter = clause => { statements.push(`ALTER TABLE ${table} ${clause};`); changed++; };
    // ADD before DROP keeps at least one ordinary column at every step.
    for (const row of kept) {
      if (!row.original) alter(`ADD COLUMN ${definition(row, { create, strict })}`);
    }
    let index = 0;
    for (const row of rows) {
      if (!row.original) continue;
      const old = originals[index++];
      if (!old || row.original.name !== old.name) throw new Error('SQLite 不支持直接调整字段顺序');
      if (row.removed) {
        if (old.primaryKey) throw new Error('SQLite 不支持直接删除主键字段');
        alter(`DROP COLUMN ${quote(old.name)}`);
        dropped++;
      } else {
        if (['dataType', 'defaultValue', 'nullable', 'primaryKey', 'identity', 'generated', 'comment'].some(key => (row[key] ?? '') !== (old[key] ?? ''))) {
          throw new Error('SQLite 仅支持直接修改已有字段的名称，其他属性需要重建表');
        }
        if (old.name !== row.name) alter(`RENAME COLUMN ${quote(old.name)} TO ${quote(row.name)}`);
      }
    }
    if (index !== originals.length) throw new Error('表结构已改变，请刷新后再编辑');
  }
  statements.push(...changes.createIndexes);
  return { name, sql: statements.join('\n'), changed, dropped, tableCommentChanged: false,
    indexesChanged: changes.indexesChanged, constraintsChanged: changes.constraintsChanged, keysDropped: changes.keysDropped };
}
