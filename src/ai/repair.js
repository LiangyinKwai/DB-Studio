// SQLite uses doubled quotes and non-nesting block comments. This lexer is
// for redaction and review only. Statement boundaries and permissions belong
// to the native SQLite parser on the disposable copy.
const number = /(?:0x[\da-f](?:_?[\da-f])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?)/iy;
const word = /[\p{L}_\u0080-\uffff][\p{L}\d_$\u0080-\uffff]*/uy;
const placeholder = /^:kb_\d+$/;

function tokenize(sql) {
  const tokens = [];
  let i = 0, depth = 0;
  while (i < sql.length) {
    const from = i, ch = sql[i], next = sql[i + 1];
    let type = 'punctuation';
    if (sql.startsWith('--', i) || sql.startsWith('/*', i)) {
      type = 'comment';
      const block = next === '*';
      const end = sql.indexOf(block ? '*/' : '\n', i + 2);
      i = end < 0 ? sql.length : end + (block ? 2 : 0);
    } else if ("'\"`[".includes(ch) || (/[xX]/.test(ch) && next === "'")) {
      if (/[xX]/.test(ch)) i++;
      const delimiter = sql[i] === '[' ? ']' : sql[i];
      type = delimiter === "'" ? 'value' : 'quoted';
      i++;
      let closed = false;
      while (i < sql.length) {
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
function referencedTables(tokens) {
  const parts = tokens.filter(t => t.type !== 'comment' && !/^\s+$/u.test(t.text));
  const tables = new Set();
  parts.forEach((token, index) => {
    if (token.type !== 'word' || !/^(?:FROM|JOIN|UPDATE|INTO)$/i.test(token.text)) return;
    let at = index + 1;
    if (/^UPDATE$/i.test(token.text) && /^OR$/i.test(parts[at]?.text)) at += 2;
    if (parts[at + 1]?.text === '.') at += 2;
    const name = identifier(parts[at]);
    if (name) tables.add(name.toLowerCase());
  });
  return tables;
}

// Never forward raw engine errors: constraint messages can include data,
// user-defined trigger text, a path, or a whole unexecuted script.
export function diagnosticCode(diagnostic, masked) {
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

export function redactSql(sql, diagnostic) {
  if (sql.length > 256 * 1024) throw Error('语句太长，请缩小到 256 KiB 以内');
  const values = [];
  let comments = 0;
  const originalTokens = tokenize(sql);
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
  const input = { task: 'repair', sql: masked, diagnostic: diagnosticCode(diagnostic, masked), tables: [] };
  return { input, identifiers: referencedTables(originalTokens), count: values.length, comments,
    restore(candidate, spelling) {
      if (typeof candidate !== 'string' || !candidate.trim()) throw Error('模型没有给出可用的修复建议');
      let used = 0;
      const fixed = tokenize(candidate).map(token => {
        if (token.type === 'comment') throw Error('模型添加了 SQL 注释，建议已拒绝');
        if (token.type === 'value' || token.type === 'quoted') throw Error('模型添加了字面量或带引号的名称，请手动核对修改');
        if (token.type !== 'placeholder') return token.text;
        if (!placeholder.test(token.text) || token.text !== `:kb_${used + 1}` || used >= values.length) {
          throw Error('模型改变了占位符或顺序，已停止还原');
        }
        return values[used++];
      }).join('');
      if (used !== values.length) throw Error('模型遗漏了占位符，已保留原 SQL');
      const final = preserveLayout(originalTokens, fixed, comments);
      validatePatch(sql, final, true, spelling);
      return final;
    },
  };
}

// Keep the user's spacing and private comments when a model just changes
// words. Never guess where to reinsert comments after a structural rewrite.
function preserveLayout(originalTokens, fixed, comments) {
  const significant = t => t.type !== 'comment' && !/^\s+$/u.test(t.text);
  const from = originalTokens.filter(significant);
  const normalized = normalizePatch(from.at(-1)?.text || '', fixed);
  const to = tokenize(normalized).filter(significant);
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

function inspect(sql) {
  const tokens = tokenize(sql).filter(t => !/^\s+$/u.test(t.text) && t.type !== 'comment');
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

function originalInfo(sql) {
  try { return inspect(sql); } catch {
    // Allow editing an incomplete quoted string locally. Redaction still
    // rejects it before the model is contacted.
    return { first: sql.trim().split(/\s/)[0].toUpperCase(), keywords: [] };
  }
}

export function canRepair(sql) {
  return sql.length <= 256 * 1024 && Boolean(repairKind(originalInfo(sql)));
}

// This is a conservative check on *model* changes, independent of the
// native statement boundary, readonly and authorizer checks on the copy.
function checkWriteScope(before, proposed, spelling) {
  const simplify = (tokens, allowTypo = false) => tokens
    .filter(t => t.text !== ';')
    .map(t => t.type === 'word' ?
      (allowTypo && t.text === spelling?.before ? spelling.after : t.text).toLowerCase() : t.text);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const keywordAt = (tokens, keyword) => tokens.findIndex(t => !t.depth && t.type === 'word' && t.text.toUpperCase() === keyword);
  function destination({ first, tokens }) {
    let index = first === 'UPDATE' ? 1 : keywordAt(tokens, first === 'INSERT' ? 'INTO' : 'FROM') + 1;
    if (!index) return null;
    if (first === 'UPDATE' && tokens[index]?.text.toUpperCase() === 'OR') index += 2;
    if (!tokens[index]) return null;
    const qualified = tokens[index + 1]?.text === '.';
    return simplify(tokens.slice(index, index + (qualified ? 3 : 1)));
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

export function validatePatch(original, candidate, fromModel = false, spelling) {
  if (fromModel && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(candidate)) {
    throw Error('建议中包含不可见的控制字符，请手动修改');
  }
  if (!candidate || candidate === original) throw Error('请先修改 SQL 或获取新的建议');
  const proposed = inspect(candidate);
  if (proposed.innerSemicolon || !proposed.tokens.length) throw Error('一次只能修复一条语句');
  const before = originalInfo(original);
  const kind = repairKind(before), write = kind !== 'query';
  if (!kind || kind !== repairKind(proposed) || (!write && !['SELECT', 'WITH', 'VALUES'].includes(proposed.first))) {
    throw Error('请保持原有的查询或写入类型');
  }
  for (const clause of ['WHERE', 'LIMIT', 'HAVING']) {
    if (before.keywords.includes(clause) && !proposed.keywords.includes(clause)) throw Error(`修复不能移除 ${clause} 条件`);
  }
  if (fromModel && write) checkWriteScope(before, proposed, spelling);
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
export function localRepair(original, diagnostic, objects) {
  const match = diagnostic.match(/table .+ has no (column) named ([\p{L}_][\p{L}\d_]*)$/iu)
    || diagnostic.match(/no such (table|column): ([\p{L}_][\p{L}\d_]*)$/iu);
  if (!match || match[2].length > 128) return null;
  const [, kind, bad] = match;
  let tokens;
  try { tokens = tokenize(original); } catch { return null; }
  const referenced = referencedTables(tokens);
  const candidates = kind === 'table' ? objects.map(o => o.name) :
    objects.filter(o => referenced.has(o.name.toLowerCase())).flatMap(o => o.columns?.map(c => c.name) || []);
  const possible = candidates.filter(c => /^[\p{L}_][\p{L}\d_]*$/u.test(c) && singleTypo(bad, c));
  if (possible.length !== 1) return null;
  const name = possible[0];
  const sql = tokens.map(t => t.type === 'word' && t.text === bad ? name : t.text).join('');
  return sql === original ? null : { sql, spelling: { before: bad, after: name }, reason: `本地建议 · 将 ${bad} 改为结构中相近的 ${name}` };
}
