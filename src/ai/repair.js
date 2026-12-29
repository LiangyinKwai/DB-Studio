import { postgresCode, postgresFieldOffset } from '../sql-position.js';
import { mysqlFamily, sqlTokens } from '../sql-tokens.js';

const placeholder = /^:kb_\d+$/;
const tokenize = (sql, context) => [...sqlTokens(sql, context)];

// PostgreSQL folds only ASCII in unquoted UTF-8 identifiers.
const postgresFold = text => text.replace(/[A-Z]/g, c => c.toLowerCase());

function identifier(token) {
  if (!token) return '';
  if (token.type === 'word') return token.text;
  if (token.type === 'quoted') {
    const inner = token.text.slice(1, -1);
    const q = token.text[0];
    return q === '[' ? inner : inner.replaceAll(q + q, q);
  }
  return '';
}

// Preselect only explicit table references. A value inside double quotes, a
// column name or an alias can also happen to be the name of a private table.
function referencedTables(tokens, context = {}, references) {
  const parts = tokens.filter(t => t.type !== 'comment' && !/^\s+$/u.test(t.text));
  const tables = new Set();
  const mysql = mysqlFamily(context.dialect), pg = context.dialect === 'postgres';
  const readName = token => pg && token?.type === 'word' ? postgresFold(token.text) : identifier(token);
  const key = name => pg ? name : name.toLowerCase();
  const ctes = new Set(), fromLists = new Set();
  const openings = new Map();
  parts.forEach((token, index) => {
    const previous = parts[index - 1];
    if (mysql || pg) {
      if (token.text === ';') { ctes.clear(); openings.clear(); fromLists.clear(); return; }
      if (token.text === '(') openings.set(token.depth, index);
      // A CTE can declare columns, e.g. WITH totals(id, n) AS (...).
      // Its name may coincide with an unrelated private table.
      let next = index + 1;
      if (pg && /^NOT$/i.test(parts[next]?.text)) next++;
      if (pg && /^MATERIALIZED$/i.test(parts[next]?.text)) next++;
      if (/^AS$/i.test(token.text) && parts[next]?.text === '(') {
        const at = previous?.text === ')' ? openings.get(previous.depth + 1) - 1 : index - 1;
        const alias = readName(parts[at]);
        if (alias) ctes.add(key(alias));
      }
    }
    // Track comma joins only within a FROM list at this nesting level.
    // A comma in a select list, function call or expression is not a table.
    if (pg) {
      if (token.text === ')') fromLists.delete(token.depth + 1);
      if (/^(?:WHERE|GROUP|ORDER|LIMIT|UNION|EXCEPT|INTERSECT|OFFSET|WINDOW|HAVING|RETURNING|FOR|FETCH)$/i.test(token.text)) {
        fromLists.delete(token.depth);
      }
    }
    const commaJoin = pg && token.text === ',' && fromLists.has(token.depth);
    if (!commaJoin && (token.type !== 'word' || !/^(?:FROM|JOIN|UPDATE|INTO)$/i.test(token.text))) return;
    let at = index + 1;
    if (mysql || pg) {
      const parent = parts[openings.get(token.depth) - 1];
      if (/^FROM$/i.test(token.text)) {
        if (/^(?:EXTRACT|SUBSTRING|SUBSTR|TRIM|OVERLAY)$/i.test(parent?.text) || /^DISTINCT$/i.test(previous?.text)) return;
        if (pg) fromLists.add(token.depth);
      }
      if (/^INTO$/i.test(token.text) && !/^(?:INSERT|REPLACE|IGNORE|LOW_PRIORITY|HIGH_PRIORITY|DELAYED)$/i.test(previous?.text)) return;
      if (/^UPDATE$/i.test(token.text)) {
        if (/^(?:FOR|KEY|ON|DO)$/i.test(previous?.text)) return;
        while (mysql && /^(?:LOW_PRIORITY|IGNORE)$/i.test(parts[at]?.text)) at++;
      }
    } else if (/^UPDATE$/i.test(token.text) && /^OR$/i.test(parts[at]?.text)) at += 2;
    if (pg && /^(?:ONLY|LATERAL)$/i.test(parts[at]?.text)) at++;
    const qualified = parts[at + 1]?.text === '.';
    if (qualified) {
      if (pg && (readName(parts[at]) !== context.schema || parts[at + 3]?.text === '.')) return;
      if (mysql && context.database && identifier(parts[at]) !== context.database) return;
      at += 2;
    }
    if (pg && (parts[at + 1]?.text === '(' && !/^INTO$/i.test(token.text))) return;
    const name = readName(parts[at]);
    if (name && (qualified || !ctes.has(key(name)))) {
      tables.add(mysql || pg ? name : name.toLowerCase());
      references?.add(parts[at]);
    }
  });
  return tables;
}

export function repairTables(sql, context) {
  return referencedTables(tokenize(sql, context), context);
}

// A case-insensitive lookup is only safe when there is a single match.
export function matchingTables(names, identifiers, dialect) {
  if (dialect === 'postgres') {
    const exact = new Set(identifiers);
    return names.filter(name => exact.has(name));
  }
  const lower = new Map();
  for (const name of names) {
    const key = name.toLowerCase();
    lower.set(key, lower.has(key) ? null : name);
  }
  const matches = new Set(identifiers);
  for (const id of identifiers) {
    const name = lower.get(id.toLowerCase());
    if (name) matches.add(name);
  }
  return names.filter(name => matches.has(name));
}

// Never forward raw engine errors: constraint messages can include data,
// user-defined trigger text, a path, or a whole unexecuted script.

const postgresErrors = {
  '42601': ['SQL 语法有误，请检查关键字、引号和分隔符', 'syntax error'],
  '42703': ['找不到引用的列', 'no such column'],
  '42P01': ['找不到引用的表或别名', 'no such table'],
  '42702': ['列名有歧义，请补充表名或别名', 'ambiguous column name'],
  '42712': ['表名或别名重复', 'duplicate alias'],
  '42803': ['聚合与分组字段不匹配', 'grouping error'],
  '42804': ['字段或表达式类型不一致', 'datatype mismatch'],
  '42846': ['无法转换到目标类型', 'cannot cast'],
  '42883': ['找不到匹配的函数或运算符', 'undefined function or operator'],
  '42P10': ['列引用无效，请检查排序或冲突目标', 'invalid column reference'],
  '42P18': ['无法确定参数类型', 'indeterminate datatype'],
};
function postgresDiagnostic(message, sql, offset, allowQuoted = true) {
  const code = postgresCode(message);
  // The spelling helper also receives an already-sanitized category.
  if (/^no such (?:column|table): [\p{L}_][\p{L}\d_]{0,127}$/u.test(message)) return message;
  if (message === 'syntax error' || message.startsWith('当前连接仅允许只读 SQL')) return 'syntax error';
  const category = postgresErrors[code]?.[1];
  if (!category) return 'SQL statement failed';
  let match;
  if (code === '42703') {
    match = /\bcolumn (?:[\p{L}\d_]+\.)?"?([\p{L}_][\p{L}\d_]{0,127})"?(?: of relation "[^"]+")? does not exist/iu.exec(message)
      || /(?:字段|列)\s*(?:[\p{L}\d_]+\.)?["“]?([\p{L}_][\p{L}\d_]{0,127})["”]?\s*不存在/u.exec(message);
  } else if (code === '42P01') {
    match = /\brelation "(?:[^"]+\.)?([\p{L}_][\p{L}\d_]{0,127})" does not exist/iu.exec(message)
      || /(?:关系|表)\s*["“](?:[^"”]+\.)?([\p{L}_][\p{L}\d_]{0,127})["”]\s*不存在/u.exec(message);
  }
  const name = match?.[1] || (sql && (code === '42703' || code === '42P01') &&
    postgresNameAt(sql, postgresFieldOffset(sql, offset, message), allowQuoted));
  return name ? `${category}: ${name}` : category;
}

export function postgresRepairableFailure(sql, message, { transactionScript, rollback, count, readOnly }) {
  if (transactionScript ? rollback !== 'succeeded' : count !== 1) return false;
  if (/此前语句可能已提交|状态不确定|PG_CONNECTION_LOST|OUTCOME_UNKNOWN|查询已取消/.test(message)) return false;
  if (readOnly && message.startsWith('当前连接仅允许只读 SQL')) {
    const first = originalInfo(sql, { dialect: 'postgres' }).first;
    return Boolean(first && singleTypo(first, 'SELECT'));
  }
  return Boolean(postgresErrors[postgresCode(message)]);
}

export function postgresFailureHint(message, sql, offset) {
  if (message.startsWith('当前连接仅允许只读 SQL')) return '未识别查询关键字，请检查 SELECT 的拼写';
  const code = postgresCode(message);
  const detail = postgresErrors[code]?.[0];
  if (!detail) return '';
  const name = postgresDiagnostic(message, sql, offset).split(': ')[1];
  return `${name ? `找不到${code === '42703' ? '列' : '表'}「${name}」` : detail} · ${code}`;
}

function mysqlDiagnostic(message) {
  const name = /Unknown column '([^']+)'/i.exec(message);
  const table = /Table '([^']+)' (?:doesn't exist|does not exist)/i.exec(message);
  const missing = (name || table)?.[1].split('.').at(-1);
  if (missing && /^[\p{L}_][\p{L}\d_]{0,127}$/u.test(missing)) {
    return `no such ${name ? 'column' : 'table'}: ${missing}`;
  }
  if (/syntax|1064|^当前连接仅允许只读 SQL/i.test(message)) return 'syntax error';
  if (/1062|duplicate entry/i.test(message)) return 'UNIQUE constraint failed';
  if (/145[12]|foreign key constraint/i.test(message)) return 'FOREIGN KEY constraint failed';
  if (/ambiguous/i.test(message)) return 'ambiguous column name';
  if (/^no such (?:column|table): [\p{L}_][\p{L}\d_]{0,127}$/iu.test(message)) return message;
  return 'SQL statement failed';
}

function mysqlFailureCode(message) {
  return /\b(?:ERROR\s+)?(1052|1054|1064|1066|1136|1146|1149|1241|1305|1364|1582|3065)\s*\([0-9A-Z]{5}\)/i.exec(message)?.[1];
}

export function mysqlRepairableFailure(sql, message, { transactionScript, rollback, count, readOnly }) {
  if (transactionScript ? rollback !== 'succeeded' : count !== 1) return false;
  if (/此前语句可能已提交|状态不确定|MYSQL_CONNECTION_LOST|TX_OUTCOME_UNKNOWN/.test(message)) return false;
  if (readOnly && message.startsWith('当前连接仅允许只读 SQL')) {
    // Only allow a one-character typo in SELECT. An intentionally blocked
    // write in a read-only tab must never lead to a repair action.
    const first = originalInfo(sql, { dialect: 'mysql' }).first;
    return Boolean(first && singleTypo(first, 'SELECT'));
  }
  return Boolean(mysqlFailureCode(message)) || /unknown column|syntax error|doesn't exist/i.test(message);
}

// The full server message stays available locally, even when the model
// only gets the category and a name already present in the masked query.
export function mysqlFailureHint(message) {
  if (message.startsWith('当前连接仅允许只读 SQL')) return '未识别查询关键字，请检查 SELECT 的拼写';
  const code = mysqlFailureCode(message);
  if (!code) return '';
  const known = mysqlDiagnostic(message);
  const name = known.startsWith('no such ') ? known.split(': ')[1] : null;
  const hints = {
    1052: '列名有歧义，请补充表名或别名',
    1054: name ? `找不到列「${name}」` : '找不到引用的列',
    1064: 'SQL 语法有误，请检查关键字、引号和分隔符',
    1066: '表名或别名重复',
    1136: '写入的值与列数不一致',
    1146: name ? `找不到表「${name}」` : '找不到引用的表',
    1149: 'SQL 语法有误',
    1241: '操作数的列数不符合要求',
    1305: '找不到引用的函数或存储过程',
    1364: '缺少没有默认值的必填字段',
    1582: '函数参数个数不正确',
    3065: '排序字段与 DISTINCT 查询结果不一致',
  };
  return `${hints[code]} · ${code}`;
}

export function diagnosticCode(diagnostic, masked, dialect, sql, offset) {
  if (mysqlFamily(dialect) || dialect === 'postgres') {
    const generic = dialect === 'postgres'
      ? postgresDiagnostic(String(diagnostic), sql, offset, false)
      : mysqlDiagnostic(String(diagnostic));
    if (generic.startsWith('no such ')) {
      const name = generic.split(': ')[1];
      return masked.split(/[^\p{L}0-9_]+/u).includes(name) ? generic : generic.split(':')[0];
    }
    return generic;
  }
  const message = String(diagnostic).replace(/^SQLite[：:]\s*/i, '');
  const missing = message.match(/^table ([\p{L}_][\p{L}\d_]*) has no column named ([\p{L}_][\p{L}\d_]*)$/iu);
  if (missing && missing.slice(1).every(part => masked.split(/[^\p{L}0-9_]+/u).includes(part))) {
    return `table ${missing[1]} has no column named ${missing[2]}`;
  }
  const match = message.match(/^(no such (?:column|table|function)|ambiguous column name|near|table)\s*:?\s*"?([\p{L}_][\p{L}0-9_.]*)/iu);
  if (match && masked.split(/[^\p{L}0-9_.]+/u).includes(match[2])) {
    if (match[1] === 'near') return `syntax error near ${match[2]}`;
    if (match[1] !== 'table') return `${match[1]}: ${match[2]}`;
  }
  const reason = ['no such column', 'no such table', 'no such function', 'ambiguous column name',
    'syntax error', 'incomplete input', 'unrecognized token', 'misuse of aggregate',
    'wrong number of arguments', 'has no column named', 'datatype mismatch', 'UNIQUE constraint failed',
    'FOREIGN KEY constraint failed', 'NOT NULL constraint failed', 'CHECK constraint failed',
    'constraint failed', 'no such collation sequence', 'ORDER BY term out of range',
    'GROUP BY term out of range', 'cannot be used as a function'].find(text => message.toLowerCase().includes(text.toLowerCase()));
  return reason || 'SQLite statement failed';
}

export function redactSql(sql, diagnostic, context = {}, offset) {
  if (!withinRepairLimit(sql)) throw Error('语句太长，请缩小到 256 KiB 以内');
  const values = [];
  let comments = 0;
  const originalTokens = tokenize(sql, context);
  const pg = context.dialect === 'postgres';
  if (pg && context.sqlMode !== 'on') throw Error('请先核对 PostgreSQL 的字符串引号规则');
  if ((mysqlFamily(context.dialect) || pg) && inspect(sql, context).innerSemicolon) {
    throw Error('一次只能发送一条失败语句，请核对原始执行范围');
  }
  const masked = originalTokens.map(token => {
    if (token.type === 'comment') { comments++; return ' '; }
    // Double quotes may be string literals with SQLite DQS enabled.
    if (token.type === 'value' || token.type === 'quoted') {
      values.push(token.text);
      return `:kb_${values.length}`;
    }
    if (token.type === 'placeholder') throw Error('SQL 已含 :kb_ 占位符，请先在本地调整');
    return token.text;
  }).join('').trim();
  const input = { task: 'repair', sql: masked, diagnostic: diagnosticCode(diagnostic, masked, context.dialect, sql, offset), tables: [] };
  if (mysqlFamily(context.dialect) || pg) input.dialect = context.dialect;
  return { input, identifiers: referencedTables(originalTokens, context), count: values.length, comments,
    restore(candidate, spelling) {
      if (typeof candidate !== 'string' || !candidate.trim()) throw Error('模型没有给出可用的修复建议');
      let used = 0;
      const fixed = tokenize(candidate, context).map(token => {
        if (token.type === 'comment') throw Error('模型添加了 SQL 注释，建议已拒绝');
        if (token.type === 'value' || token.type === 'quoted') throw Error('模型添加了字面量或带引号的名称，请手动核对修改');
        if (token.type !== 'placeholder') return token.text;
        if (!placeholder.test(token.text) || token.text !== `:kb_${used + 1}` || used >= values.length) {
          throw Error('模型改变了占位符或顺序，已停止还原');
        }
        return values[used++];
      }).join('');
      if (used !== values.length) throw Error('模型遗漏了占位符，已保留原 SQL');
      const final = preserveLayout(originalTokens, fixed, comments, context);
      // Verify boundaries *after* substitution. A new prefix or an adjacent
      // identifier can change the meaning of an otherwise intact placeholder.
      const restored = tokenize(final, context).filter(t => t.type === 'value' || t.type === 'quoted');
      if (restored.length !== values.length || restored.some((t, i) => t.text !== values[i])) {
        throw Error('模型改变了原始值或带引号名称的边界，已停止还原');
      }
      const columnIndex = pg && postgresCode(diagnostic) === '42703'
        ? failedWriteColumn(sql, originalTokens, diagnostic, offset) : undefined;
      validatePatch(sql, final, true, spelling, context, columnIndex);
      return final;
    },
  };
}

// Keep the user's spacing and private comments when a model just changes
// words. Never guess where to reinsert comments after a structural rewrite.
function preserveLayout(originalTokens, fixed, comments, context) {
  const significant = t => t.type !== 'comment' && !/^\s+$/u.test(t.text);
  const from = originalTokens.filter(significant);
  const normalized = normalizePatch(from.at(-1)?.text || '', fixed);
  const to = tokenize(normalized, context).filter(significant);
  if (from.length === to.length && from.every((t, i) =>
    t.text === to[i].text || (t.type === 'word' && to[i].type === 'word'))) {
    let index = 0;
    return originalTokens.map(t => significant(t) ? to[index++].text : t.text).join('');
  }
  if (comments) throw Error('修复会改变注释所在位置，请在本地编辑并保留原注释');
  return normalized;
}

export function normalizePatch(original, sql) {
  let text = sql.trim();
  if (text && original.endsWith(';') && !text.endsWith(';')) text += ';';
  else if (!original.endsWith(';') && text.endsWith(';')) text = text.slice(0, -1).trimEnd();
  return text;
}

function inspect(sql, context) {
  const tokens = tokenize(sql, context).filter(t => !/^\s+$/u.test(t.text) && t.type !== 'comment');
  const innerSemicolon = tokens.slice(0, -1).some(t => t.text === ';');
  const keywords = tokens.filter(t => !t.depth && t.type === 'word').map(t => t.text.toUpperCase());
  return { innerSemicolon, keywords, first: keywords[0], tokens };
}

function repairKind({ first, keywords, tokens, innerSemicolon }, context) {
  if (!first || innerSemicolon) return null;
  const pg = context?.dialect === 'postgres';
  if (pg && tokens?.some(t => t.type === 'word' &&
    /^(?:PG_.*|INFORMATION_SCHEMA|SET_CONFIG|NEXTVAL|SETVAL|CURRVAL|LASTVAL|LO_IMPORT|LO_EXPORT|DBLINK)$/i.test(t.text))) return null;
  if (['INSERT', 'UPDATE', 'DELETE'].includes(first)) return first;
  if (pg && tokens?.some(t => t.type === 'word' && /^(?:INSERT|UPDATE|DELETE|MERGE|INTO)$/i.test(t.text))) return null;
  if (first === 'WITH' && keywords.some(word => ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(word))) return null;
  return ['SELECT', 'WITH', 'VALUES'].includes(first) || singleTypo(first, 'SELECT') ? 'query' : null;
}

function originalInfo(sql, context) {
  try { return inspect(sql, context); } catch {
    // Allow editing an incomplete quoted string locally. Redaction still
    // rejects it before the model is contacted.
    return { first: sql.trim().split(/\s/)[0].toUpperCase(), keywords: [] };
  }
}

function withinRepairLimit(sql) {
  return sql.length <= 256 * 1024 && new TextEncoder().encode(sql).length <= 256 * 1024;
}

export function canRepair(sql, context) {
  return withinRepairLimit(sql) && Boolean(repairKind(originalInfo(sql, context), context));
}

// A token position in the original SQL survives masking, unlike a byte or
// character offset. Never infer a location from the model's SQL. If an old
// diagnostic has no cursor, require a unique, unquoted occurrence.
function failedWriteColumn(sql, tokens, diagnostic, offset) {
  const { parts, at, field } = pgPartsAt(tokens, postgresFieldOffset(sql, offset, diagnostic));
  if (!/^(?:INSERT|UPDATE|DELETE)$/i.test(parts[0]?.text)) return undefined;
  const name = postgresDiagnostic(diagnostic, sql, offset, false).split(': ')[1];
  if (Number.isSafeInteger(offset)) {
    return field?.type === 'word' && (!name || postgresFold(field.text) === name) ? at : -1;
  }
  if (!name) return -1;
  const matches = token => token.type === 'word' && postgresFold(token.text) === name;
  const first = parts.findIndex(matches);
  return first >= 0 && !parts.slice(first + 1).some(matches) ? first : -1;
}

// This is a conservative check on *model* changes, independent of the
// native statement boundary, readonly and authorizer checks on the copy.
function checkWriteScope(before, proposed, spelling, context, columnIndex) {
  const fold = context?.dialect === 'postgres' ? postgresFold : text => text.toLowerCase();
  const simplify = (tokens, allowTypo = false) => tokens
    .filter(t => t.text !== ';')
    .map(t => t.type === 'word' ?
      fold(allowTypo && t.text === spelling?.before ? spelling.after : t.text) : t.text);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const keywordAt = (tokens, keyword) => tokens.findIndex(t => !t.depth && t.type === 'word' && t.text.toUpperCase() === keyword);
  function destination({ first, tokens }) {
    const mysql = mysqlFamily(context?.dialect);
    // On case-sensitive servers even a change in capitalization can redirect
    // a write. Protect modifiers, aliases and all joined targets as well.
    if ((mysql || context?.dialect === 'postgres') && first !== 'INSERT') {
      const end = keywordAt(tokens, first === 'UPDATE' ? 'SET' : 'WHERE');
      return end > 1 ? tokens.slice(1, end).map(t => t.text) : null;
    }
    let index = first === 'UPDATE' ? 1 : keywordAt(tokens, first === 'INSERT' ? 'INTO' : 'FROM') + 1;
    if (!index) return null;
    if (first === 'UPDATE' && tokens[index]?.text.toUpperCase() === 'OR') index += 2;
    if (!tokens[index]) return null;
    const qualified = tokens[index + 1]?.text === '.';
    const target = tokens.slice(index, index + (qualified ? 3 : 1));
    return mysql || context?.dialect === 'postgres' ? target.map(t => t.text) : simplify(target);
  }
  const oldTarget = destination(before);
  if (!oldTarget || !same(oldTarget, destination(proposed))) {
    throw Error('模型尝试更改写入目标表，请手动核对修改');
  }
  if (before.first !== 'INSERT') {
    const from = keywordAt(before.tokens, 'WHERE'), to = keywordAt(proposed.tokens, 'WHERE');
    if (from < 0 || to < 0) throw Error('模型不能建议无 WHERE 的批量改写，请手动核对');
    const oldWhere = before.tokens.slice(from), newWhere = simplify(proposed.tokens.slice(to));
    if (!same(simplify(oldWhere), newWhere) && !same(simplify(oldWhere, true), newWhere)) {
      throw Error('模型改变了 WHERE 条件，已拦截建议，请手动核对修改范围');
    }
  }
  // Ordered placeholders alone would still allow an extra row, assignment,
  // expression or conflict policy. Allow one consistent spelling fix only.
  const old = before.tokens, next = proposed.tokens;
  let replacement;
  const compatible = old.length === next.length && old.every((token, i) => {
    const other = next[i];
    if (token.type !== other.type) return false;
    if (token.type !== 'word') return token.text === other.text;
    if (fold(token.text) === fold(other.text)) return true;
    if (columnIndex !== undefined && columnIndex !== i) {
      throw Error('写入建议只能修改 PostgreSQL 指出的错误字段，请手动核对其他位置');
    }
    const change = [token.text, other.text];
    if (replacement) return same(change, replacement);
    replacement = change;
    return spelling ? same(change, [spelling.before, spelling.after]) : singleTypo(...change);
  });
  if (!compatible || !replacement) throw Error('写入建议仅允许修正一个拼写错误，请手动核对字段、值和写入范围');
}

export function validatePatch(original, candidate, fromModel = false, spelling, context, columnIndex) {
  if (fromModel && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(candidate)) {
    throw Error('建议中包含不可见的控制字符，请手动修改');
  }
  if (!candidate || candidate === original) throw Error('请先修改 SQL 或获取新的建议');
  const proposed = inspect(candidate, context);
  if (proposed.innerSemicolon || !proposed.tokens.length) throw Error('一次只能修复一条语句');
  const before = originalInfo(original, context);
  const kind = repairKind(before, context), write = kind !== 'query';
  if (!kind || kind !== repairKind(proposed, context) || (!write && !['SELECT', 'WITH', 'VALUES'].includes(proposed.first))) {
    throw Error('请保持原有的查询或写入类型');
  }
  for (const clause of ['WHERE', 'LIMIT', 'HAVING']) {
    if (before.keywords.includes(clause) && !proposed.keywords.includes(clause)) throw Error(`修复不能移除 ${clause} 条件`);
  }
  if (fromModel && write) checkWriteScope(before, proposed, spelling, context, columnIndex);
}

function singleTypo(input, name) {
  let a = input.toLowerCase(), b = name.toLowerCase();
  if (a.length < 3 || a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  if (a.length !== b.length) return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

// Some PostgreSQL servers localize their diagnostics. Use the reported
// cursor only for an exact identifier token in the original, never inside
// a literal, a comment or a masked model request.
function postgresNameAt(sql, offset, allowQuoted) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= sql.length) return '';
  let start = 0, candidate;
  try {
    for (const token of sqlTokens(sql, { dialect:'postgres' })) {
      if (start === offset) {
        candidate = token.type === 'word' ? postgresFold(token.text) : allowQuoted ? identifier(token) : '';
        if (!/^[\p{L}_][\p{L}\d_]{0,127}$/u.test(candidate)) return '';
      } else if (candidate && token.type !== 'comment' && !/^\s+$/u.test(token.text)) {
        // A cursor on a qualifier does not identify the missing field.
        return token.text === '.' ? '' : candidate;
      } else if (!candidate && start > offset) return '';
      start += token.text.length;
    }
  } catch { return ''; }
  return candidate || '';
}

const readPgName = token => token?.type === 'word' ? postgresFold(token.text) : identifier(token);

function pgPartsAt(tokens, offset) {
  const parts = [];
  let pos = 0, at = -1;
  for (const token of tokens) {
    if (token.type !== 'comment' && !/^\s+$/u.test(token.text)) {
      if (pos === offset) at = parts.length;
      parts.push(token);
    }
    pos += token.text.length;
  }
  return { parts, at, field:parts[at] };
}

// One flat SELECT with unique source names. Neither guessing a source by
// similarity nor resolving aliases through another query scope is safe.
function selectSources(parts, references, objects, context, field) {
  if (!/^SELECT$/i.test(parts[0]?.text)) return [];
  if (parts.some((t, i) => (t.text === ';' && i !== parts.length - 1) ||
      (i > 0 && t.type === 'word' && /^(?:SELECT|UNION|INTERSECT|EXCEPT|WITH|INTO|LATERAL|NATURAL|USING|TABLESAMPLE)$/i.test(t.text)))) return [];

  const joins = parts.filter(t => t.depth === 0 && /^(?:FROM|JOIN)$/i.test(t.text));
  if (joins.length < 1 || joins.length > 12 || joins.length !== references.size) return [];
  const aliases = new Set(), sources = [];
  const stop = /^(?:JOIN|CROSS|INNER|LEFT|RIGHT|FULL|ON|WHERE|GROUP|HAVING|ORDER|WINDOW|LIMIT|OFFSET|FETCH|FOR)$/i;
  for (const ref of references) {
    const index = parts.indexOf(ref);
    const table = readPgName(ref);
    const matches = objects.filter(o => o.name === table && o.kind === 'table' && (!o.schema || o.schema === context.schema));
    if (ref.depth || matches.length !== 1 || field === ref) return [];
    let next = index + 1;
    const explicit = /^AS$/i.test(parts[next]?.text);
    if (explicit) next++;
    const alias = parts[next];
    const qualified = explicit || (alias && alias.text !== ';' && !stop.test(alias.text));
    const source = qualified ? alias : ref;
    const key = readPgName(source);
    if (!key || /[\p{Cc}\p{Cf}]/u.test(key) || aliases.has(key) || source === field) return [];
    if (qualified && parts[next + 1] && parts[next + 1].text !== ';' && !stop.test(parts[next + 1].text)) return [];
    aliases.add(key);
    sources.push({ key, label:source.text, table:matches[0] });
  }
  return sources;
}

// Suggest explicit qualifiers only for a server-reported ambiguous column
// in one simple SELECT scope. Never choose a source on the user's behalf.
// The cursor selects one token, even if the same name occurs elsewhere.
export function columnChoices(sql, message, objects, context, offset) {
  if (context?.dialect !== 'postgres' || postgresCode(message) !== '42702' ||
      !Number.isSafeInteger(offset) || offset < 0 || offset >= sql.length || !withinRepairLimit(sql)) return [];
  let tokens;
  try { tokens = tokenize(sql, context); } catch { return []; }
  const { parts, at, field } = pgPartsAt(tokens, offset);
  if (at < 1 || parts[at - 1].text === '.' || ['.', '('].includes(parts[at + 1]?.text)) return [];
  const name = readPgName(field);
  if (!name || /[\p{Cc}\p{Cf}]/u.test(name)) return [];
  const references = new Set(), choices = [];
  referencedTables(tokens, context, references);
  for (const source of selectSources(parts, references, objects, context, field)) {
    if (!source.table.columns?.some(column => column.name === name)) continue;
    const label = `${source.label}.${field.text}`, table = source.table.name;
    choices.push({
      label, table,
      sql: sql.slice(0, offset) + label + sql.slice(offset + field.text.length),
      reason: `已选择 ${label}，来源表为 ${table}。仅修改报错位置。`,
    });
  }
  return choices.length >= 2 && choices.length <= 6 ? choices : [];
}

// Opt-in only. Limit a group to bare projection fields in a single-table
// SELECT, without extending the edit into aliases, joins or other clauses.
function repeatedProjection(parts, field, references, objects, context) {
  if (references.size !== 1 || selectSources(parts, references, objects, context, field).length !== 1) return null;
  const end = parts.findIndex(token => !token.depth && /^FROM$/i.test(token.text));
  const fields = new Set();
  for (let i = 1; i < end; i++) {
    const item = parts[i];
    if (item.depth || item.type !== field.type || readPgName(item) !== readPgName(field)) continue;
    if (i !== 1 && parts[i - 1].text !== ',') continue;
    if (/^(?:AS|FROM|,)$/i.test(parts[i + 1].text)) fields.add(item);
  }
  return fields.has(field) && fields.size > 1 ? fields : null;
}

// Only suggest a single catalog candidate one edit away.
// Never rewrite literals or ambiguous matches.
export function localRepair(original, diagnostic, objects, context = {}, errorOffset) {
  const pg = context.dialect === 'postgres';
  if (mysqlFamily(context.dialect) || pg) {
    if (pg) errorOffset = postgresFieldOffset(original, errorOffset, diagnostic);
    diagnostic = pg ? postgresDiagnostic(diagnostic, original, errorOffset) : mysqlDiagnostic(diagnostic);
    if (diagnostic === 'syntax error' || diagnostic === 'SQL statement failed') {
      let tokens;
      try { tokens = tokenize(original, context); } catch { return null; }
      const first = tokens.find(t => t.type !== 'comment' && !/^\s+$/u.test(t.text));
      if (first?.type === 'word' && singleTypo(first.text, 'SELECT')) {
        return { sql: tokens.map(t => t === first ? 'SELECT' : t.text).join(''),
          spelling: { before: first.text, after: 'SELECT' }, keyword: true, reason: '本地建议 · 修正 SELECT 的拼写' };
      }
    }
  }
  const match = diagnostic.match(/table .+ has no (column) named ([\p{L}_][\p{L}\d_]*)$/iu)
    || diagnostic.match(/no such (table|column): ([\p{L}_][\p{L}\d_]*)$/iu);
  if (!match || match[2].length > 128) return null;
  const [, kind, bad] = match;
  let tokens;
  try { tokens = tokenize(original, context); } catch { return null; }
  const references = new Set();
  const mentioned = referencedTables(tokens, context, references);
  const referenced = new Set(matchingTables(objects.map(o => o.name), mentioned, context.dialect));
  if (pg && kind === 'table' && repairKind(originalInfo(original, context), context) !== 'query') return null;
  let candidates = kind === 'table' ? objects.map(o => o.name) :
    objects.filter(o => referenced.has(o.name)).flatMap(o => o.columns?.map(c => c.name) || []);
  let exact, sourceName, repeat;
  if (pg && kind === 'column' && Number.isSafeInteger(errorOffset)) {
    const { parts, at, field } = pgPartsAt(tokens, errorOffset);
    if (at < 1 || readPgName(field) !== bad) return null;
    exact = field;
    if (parts[at - 1].text === '.') {
      if (at < 3 || /^(?:[.:]|COLLATE|AS)$/i.test(parts[at - 3].text)) return null;
      const alias = readPgName(parts[at - 2]);
      const source = selectSources(parts, references, objects, context, field).find(item => item.key === alias);
      if (!source) return null;
      sourceName = source.table.name;
      candidates = source.table.columns?.map(c => c.name) || [];
    } else {
      repeat = repeatedProjection(parts, field, references, objects, context);
    }
    if (candidates.includes(bad)) return null;
  }
  const possible = candidates.filter(c => /^[\p{L}_][\p{L}\d_]*$/u.test(c) &&
    (singleTypo(bad, c) || (pg && bad !== c && postgresFold(bad) === postgresFold(c))));
  if (possible.length !== 1) return null;
  const name = possible[0];
  const excluded = new Set();
  if (pg && kind === 'column') {
    // Leave relation names, aliases, qualifiers, casts and functions alone.
    const parts = tokens.filter(t => t.type !== 'comment' && !/^\s+$/.test(t.text));
    parts.forEach((t, i) => {
      const previous = parts[i - 1], next = parts[i + 1];
      if (references.has(t) || references.has(previous) || /^(?:AS|COLLATE)$/i.test(previous?.text) ||
        previous?.text === ':' || next?.text === '.' || next?.text === '(') excluded.add(t);
    });
  }
  const rewrite = group => tokens.map(t => {
    if (exact && t !== exact && !group?.has(t)) return t.text;
    if (pg && (kind === 'table' ? !references.has(t) : excluded.has(t))) return t.text;
    if (pg && t.type === 'quoted' && identifier(t) === bad) return `"${name}"`;
    if (t.type === 'word' && (pg ? postgresFold(t.text) : t.text) === bad) {
      return pg && postgresFold(name) !== name ? `"${name}"` : name;
    }
    if (mysqlFamily(context.dialect) && t.type === 'quoted' && t.text[0] === '`' && identifier(t) === bad) {
      return '`' + name + '`';
    }
    return t.text;
  }).join('');
  const reason = pg && postgresFold(bad) === postgresFold(name)
    ? `本地建议 · 按表结构保留「${name}」的大小写`
    : `本地建议 · 将 ${bad} 改为结构中相近的 ${name}`;
  const sql = rewrite();
  if (sql === original) return null;
  const result = {
    sql, spelling: { before: bad, after: name },
    reason: sourceName ? `${reason} · 来源表 ${sourceName}，仅修改报错位置` : reason,
  };
  if (repeat) {
    result.reason += ' · 当前仅修改报错位置';
    result.group = {
      sql: rewrite(repeat), count:repeat.size,
      reason: `${reason} · 已修改查询列表中的 ${repeat.size} 处`,
    };
  }
  return result;
}
