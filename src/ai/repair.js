// This lexer protects the text sent to a model. The native parser and the
// isolated engine independently check statement boundaries and permissions.
const number = /(?:0x[\da-f](?:_?[\da-f])*|0b[01]+|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?)/iy;
const word = /[\p{L}_\u0080-\uffff][\p{L}\d_$\u0080-\uffff]*/uy;
const placeholder = /^:kb_\d+$/;
const mysqlFamily = dialect => dialect === 'mysql' || dialect === 'mariadb';

function tokenize(sql, { dialect, sqlMode = '' } = {}) {
  const mysql = mysqlFamily(dialect);
  const modes = new Set(sqlMode.split(','));
  const escape = mysql && !modes.has('NO_BACKSLASH_ESCAPES');
  const ansi = mysql && modes.has('ANSI_QUOTES');
  const tokens = [];
  let i = 0, depth = 0;
  while (i < sql.length) {
    const from = i, ch = sql[i], next = sql[i + 1];
    let type = 'punctuation';
    const dash = ch === '-' && next === '-' && (!mysql || i + 2 === sql.length || /[\x00-\x20\x7f]/.test(sql[i + 2]));
    const block = ch === '/' && next === '*';
    const prefix = mysql && (ch === '_' || /[xnb]/i.test(ch))
      ? /^(?:_[\da-z]+|[xnb])(?=['"])/i.exec(sql.slice(i, i + 70))?.[0]
      : /[xX]/.test(ch) && next === "'" ? ch : '';
    if (dash || block || (mysql && ch === '#')) {
      type = 'comment';
      if (block) {
        if (mysql && /^\/\*(?:[!+]|M!)/i.test(sql.slice(i, i + 4))) throw Error('可执行注释或优化器提示请在本地核对，不发送给模型');
        const end = sql.indexOf('*/', i + 2);
        if (mysql && end < 0) throw Error('请先补齐 SQL 注释');
        i = end < 0 ? sql.length : end + 2;
      } else {
        while (i < sql.length && sql[i] !== '\n') i++;
      }
    } else if (prefix || "'\"`".includes(ch) || (!mysql && ch === '[')) {
      if (prefix) i += prefix.length;
      const delimiter = sql[i] === '[' ? ']' : sql[i];
      type = delimiter === "'" || (mysql && !ansi && delimiter === '"') ? 'value' : 'quoted';
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escape && type === 'value' && sql[i] === '\\') { i += 2; continue; }
        if (sql[i++] !== delimiter) continue;
        if (delimiter !== ']' && sql[i] === delimiter) { i++; continue; }
        closed = true;
        break;
      }
      if (!closed) throw Error('SQL 含未闭合的引号，请先在本地补齐后再请求 AI');
    } else if ((number.lastIndex = i, number.test(sql))) {
      type = 'value'; i = number.lastIndex;
    } else if ((word.lastIndex = i, word.test(sql))) {
      type = 'word'; i = word.lastIndex;
    } else if (ch === ':' && sql.startsWith(':kb_', i)) {
      i += 4;
      while (i < sql.length && /\d/.test(sql[i])) i++;
      type = 'placeholder';
    } else {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      i++;
    }
    tokens.push({ type, text: sql.slice(from, i), depth });
  }
  return tokens;
}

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
function referencedTables(tokens, context = {}) {
  const parts = tokens.filter(t => t.type !== 'comment' && !/^\s+$/u.test(t.text));
  const tables = new Set();
  const mysql = mysqlFamily(context.dialect);
  const ctes = new Set();
  const openings = new Map();
  parts.forEach((token, index) => {
    const previous = parts[index - 1];
    if (mysql) {
      if (token.text === ';') { ctes.clear(); openings.clear(); return; }
      if (token.text === '(') openings.set(token.depth, index);
      // A CTE can declare columns, e.g. WITH totals(id, n) AS (...).
      // Its name may coincide with an unrelated private table.
      if (/^AS$/i.test(token.text) && parts[index + 1]?.text === '(') {
        const at = previous?.text === ')' ? openings.get(previous.depth + 1) - 1 : index - 1;
        const alias = identifier(parts[at]);
        if (alias) ctes.add(alias.toLowerCase());
      }
    }
    if (token.type !== 'word' || !/^(?:FROM|JOIN|UPDATE|INTO)$/i.test(token.text)) return;
    let at = index + 1;
    if (mysql) {
      const parent = parts[openings.get(token.depth) - 1];
      if (/^FROM$/i.test(token.text) && /^(?:EXTRACT|SUBSTRING|SUBSTR|TRIM)$/i.test(parent?.text)) return;
      if (/^INTO$/i.test(token.text) && !/^(?:INSERT|REPLACE|IGNORE|LOW_PRIORITY|HIGH_PRIORITY|DELAYED)$/i.test(previous?.text)) return;
      if (/^UPDATE$/i.test(token.text)) {
        if (/^(?:FOR|KEY|ON)$/i.test(previous?.text)) return;
        while (/^(?:LOW_PRIORITY|IGNORE)$/i.test(parts[at]?.text)) at++;
      }
    } else if (/^UPDATE$/i.test(token.text) && /^OR$/i.test(parts[at]?.text)) at += 2;
    const qualified = parts[at + 1]?.text === '.';
    if (qualified) {
      if (mysql && context.database && identifier(parts[at]) !== context.database) return;
      at += 2;
    }
    const name = identifier(parts[at]);
    if (name && (qualified || !ctes.has(name.toLowerCase()))) tables.add(mysql ? name : name.toLowerCase());
  });
  return tables;
}

export function repairTables(sql, context) {
  return referencedTables(tokenize(sql, context), context);
}

// A case-insensitive lookup is only safe when there is a single match.
export function matchingTables(names, identifiers) {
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

export function diagnosticCode(diagnostic, masked, dialect) {
  if (mysqlFamily(dialect)) {
    const generic = mysqlDiagnostic(String(diagnostic));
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

export function redactSql(sql, diagnostic, context = {}) {
  if (sql.length > 256 * 1024) throw Error('语句太长，请缩小到 256 KiB 以内');
  const values = [];
  let comments = 0;
  const originalTokens = tokenize(sql, context);
  if (mysqlFamily(context.dialect) && inspect(sql, context).innerSemicolon) {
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
  const input = { task: 'repair', sql: masked, diagnostic: diagnosticCode(diagnostic, masked, context.dialect), tables: [] };
  if (mysqlFamily(context.dialect)) input.dialect = context.dialect;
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
      validatePatch(sql, final, true, spelling, context);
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
  let text = sql.replace(/\r\n?/g, '\n').trim();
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

function repairKind({ first, keywords }) {
  if (!first) return null;
  if (['INSERT', 'UPDATE', 'DELETE'].includes(first)) return first;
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

export function canRepair(sql, context) {
  return sql.length <= 256 * 1024 && Boolean(repairKind(originalInfo(sql, context)));
}

// This is a conservative check on *model* changes, independent of the
// native statement boundary, readonly and authorizer checks on the copy.
function checkWriteScope(before, proposed, spelling, context) {
  const simplify = (tokens, allowTypo = false) => tokens
    .filter(t => t.text !== ';')
    .map(t => t.type === 'word' ?
      (allowTypo && t.text === spelling?.before ? spelling.after : t.text).toLowerCase() : t.text);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const keywordAt = (tokens, keyword) => tokens.findIndex(t => !t.depth && t.type === 'word' && t.text.toUpperCase() === keyword);
  function destination({ first, tokens }) {
    const mysql = mysqlFamily(context?.dialect);
    // On case-sensitive servers even a change in capitalization can redirect
    // a write. Protect modifiers, aliases and all joined targets as well.
    if (mysql && first !== 'INSERT') {
      const end = keywordAt(tokens, first === 'UPDATE' ? 'SET' : 'WHERE');
      return end > 1 ? tokens.slice(1, end).map(t => t.text) : null;
    }
    let index = first === 'UPDATE' ? 1 : keywordAt(tokens, first === 'INSERT' ? 'INTO' : 'FROM') + 1;
    if (!index) return null;
    if (first === 'UPDATE' && tokens[index]?.text.toUpperCase() === 'OR') index += 2;
    if (!tokens[index]) return null;
    const qualified = tokens[index + 1]?.text === '.';
    const target = tokens.slice(index, index + (qualified ? 3 : 1));
    return mysql ? target.map(t => t.text) : simplify(target);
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
    if (token.text.toLowerCase() === other.text.toLowerCase()) return true;
    const change = [token.text, other.text];
    if (replacement) return same(change, replacement);
    replacement = change;
    return spelling ? same(change, [spelling.before, spelling.after]) : singleTypo(...change);
  });
  if (!compatible || !replacement) throw Error('写入建议仅允许修正一个拼写错误，请手动核对字段、值和写入范围');
}

export function validatePatch(original, candidate, fromModel = false, spelling, context) {
  if (fromModel && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(candidate)) {
    throw Error('建议中包含不可见的控制字符，请手动修改');
  }
  if (!candidate || candidate === original) throw Error('请先修改 SQL 或获取新的建议');
  const proposed = inspect(candidate, context);
  if (proposed.innerSemicolon || !proposed.tokens.length) throw Error('一次只能修复一条语句');
  const before = originalInfo(original, context);
  const kind = repairKind(before), write = kind !== 'query';
  if (!kind || kind !== repairKind(proposed) || (!write && !['SELECT', 'WITH', 'VALUES'].includes(proposed.first))) {
    throw Error('请保持原有的查询或写入类型');
  }
  for (const clause of ['WHERE', 'LIMIT', 'HAVING']) {
    if (before.keywords.includes(clause) && !proposed.keywords.includes(clause)) throw Error(`修复不能移除 ${clause} 条件`);
  }
  if (fromModel && write) checkWriteScope(before, proposed, spelling, context);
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

// Only suggest unquoted, unqualified identifiers when a single catalog
// candidate is one edit away. Never rewrite literals or ambiguous matches.
export function localRepair(original, diagnostic, objects, context = {}) {
  if (mysqlFamily(context.dialect)) {
    diagnostic = mysqlDiagnostic(diagnostic);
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
  const referenced = new Set(matchingTables(objects.map(o => o.name), referencedTables(tokens, context)));
  const candidates = kind === 'table' ? objects.map(o => o.name) :
    objects.filter(o => referenced.has(o.name)).flatMap(o => o.columns?.map(c => c.name) || []);
  const possible = candidates.filter(c => /^[\p{L}_][\p{L}\d_]*$/u.test(c) && singleTypo(bad, c));
  if (possible.length !== 1) return null;
  const name = possible[0];
  const sql = tokens.map(t => {
    if (t.type === 'word' && t.text === bad) return name;
    if (mysqlFamily(context.dialect) && t.type === 'quoted' && t.text[0] === '`' && identifier(t) === bad) {
      return '`' + name + '`';
    }
    return t.text;
  }).join('');
  return sql === original ? null : { sql, spelling: { before: bad, after: name }, reason: `本地建议 · 将 ${bad} 改为结构中相近的 ${name}` };
}
