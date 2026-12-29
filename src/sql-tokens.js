// Token boundaries used by editor routing and AI redaction. Keep tokens lazy
// when classifying large batches. The backend validates SQL independently.
const number = /(?:0x[\da-f](?:_?[\da-f])*|0b[01](?:_?[01])*|0o[0-7](?:_?[0-7])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?)/iy;
const word = /[\p{L}_\u0080-\u{10ffff}][\p{L}\d_$\u0080-\u{10ffff}]*/uy;
const dollarQuote = /\$(?:[\p{L}_\u0080-\u{10ffff}][\p{L}\d_\u0080-\u{10ffff}]*)?\$/uy;
export const mysqlFamily = dialect => dialect === 'mysql' || dialect === 'mariadb';

export function* sqlTokens(sql, { dialect, sqlMode = '' } = {}) {
  const mysql = mysqlFamily(dialect), pg = dialect === 'postgres';
  const modes = new Set(sqlMode.split(','));
  const escape = mysql && !modes.has('NO_BACKSLASH_ESCAPES');
  const ansi = mysql && modes.has('ANSI_QUOTES');
  let i = 0, depth = 0, continueEscape = false, newline = false;
  while (i < sql.length) {
    const from = i, ch = sql[i], next = sql[i + 1];
    let type = 'punctuation';
    const dash = ch === '-' && next === '-' && (!mysql || i + 2 === sql.length || /[\x00-\x20\x7f]/.test(sql[i + 2]));
    const block = ch === '/' && next === '*';
    const prefix = pg ? /^(?:[ebxn](?=')|u&(?=['"]))/i.exec(sql.slice(i, i + 3))?.[0]
      : mysql && (ch === '_' || /[xnb]/i.test(ch))
      ? /^(?:_[\da-z]+|[xnb])(?=['"])/i.exec(sql.slice(i, i + 70))?.[0]
      : /[xX]/.test(ch) && next === "'" ? ch : '';
    if (dash || block || (mysql && ch === '#')) {
      type = 'comment';
      if (block && pg) {
        let level = 1;
        i += 2;
        while (i < sql.length && level) {
          if (sql.startsWith('/*', i)) { level++; i += 2; }
          else if (sql.startsWith('*/', i)) { level--; i += 2; }
          else i++;
        }
        if (level) throw Error('请先补齐 SQL 注释');
      } else if (block) {
        if (mysql && /^\/\*(?:[!+]|M!)/i.test(sql.slice(i, i + 4))) throw Error('可执行注释或优化器提示请在本地核对，不发送给模型');
        const end = sql.indexOf('*/', i + 2);
        if (mysql && end < 0) throw Error('请先补齐 SQL 注释');
        i = end < 0 ? sql.length : end + 2;
      } else {
        while (i < sql.length && sql[i] !== '\n' && !(pg && sql[i] === '\r')) i++;
      }
    } else if (pg && ch === '$' && (dollarQuote.lastIndex = i, dollarQuote.test(sql))) {
      const delimiter = sql.slice(i, dollarQuote.lastIndex);
      const end = sql.indexOf(delimiter, dollarQuote.lastIndex);
      if (end < 0) throw Error('请先补齐 PostgreSQL 美元引号');
      type = 'value';
      i = end + delimiter.length;
    } else if (pg && ch === '$' && /\d/.test(next)) {
      throw Error('未绑定的 PostgreSQL 参数请先在本地处理');
    } else if (prefix || "'\"".includes(ch) || (!pg && (ch === '`' || (!mysql && ch === '[')))) {
      const pgEscape = pg && (/^e$/i.test(prefix) || (continueEscape && newline && ch === "'"));
      if (pg) { continueEscape = pgEscape; newline = false; }
      if (prefix) i += prefix.length;
      const delimiter = sql[i] === '[' ? ']' : sql[i];
      type = delimiter === "'" || (mysql && !ansi && delimiter === '"') ? 'value' : 'quoted';
      i++;
      let closed = false;
      while (i < sql.length) {
        if ((escape || pgEscape) && type === 'value' && sql[i] === '\\') { i += 2; continue; }
        if (sql[i++] !== delimiter) continue;
        if (delimiter !== ']' && sql[i] === delimiter) { i++; continue; }
        closed = true;
        break;
      }
      if (!closed) throw Error('SQL 含未闭合的引号，请先在本地补齐后再请求 AI');
    } else if ((number.lastIndex = i, number.test(sql))) {
      type = 'value'; i = number.lastIndex;
    } else if ((word.lastIndex = i, word.test(sql))) {
      i = word.lastIndex;
      type = pg && /^(?:true|false)$/i.test(sql.slice(from, i)) ? 'value' : 'word';
    } else if (ch === ':' && sql.startsWith(':kb_', i)) {
      i += 4;
      while (i < sql.length && /\d/.test(sql[i])) i++;
      type = 'placeholder';
    } else {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      i++;
    }
    // E strings continue across whitespace with a newline, including line
    // comments. A block comment or another token ends that string.
    if (pg && continueEscape) {
      if (ch === '\n' || ch === '\r') newline = true;
      else if (!dash && !/[ \t\v\f]/.test(ch) && !(type === 'value' && (prefix || ch === "'"))) {
        continueEscape = false;
      }
    }
    yield { type, text: sql.slice(from, i), depth };
  }
}

// CodeMirror treats a non-ASCII dollar tag as an identifier and can also
// take a dollar embedded in a table name for the beginning of a string.
export function postgresKeywords(sql) {
  const words = [];
  let start = true;
  try {
    for (const token of sqlTokens(sql, { dialect: 'postgres' })) {
      if (token.type === 'comment' || /^\s+$/.test(token.text)) continue;
      if (token.text === ';') { start = true; continue; }
      if (start) {
        words.push(token.type === 'word' && /^[a-z]+$/i.test(token.text) ? token.text.toUpperCase() : 'SQL');
        start = false;
      }
    }
    return words;
  } catch {
    // Keep the editor able to execute incomplete statements and display
    // server diagnostics. Redaction separately rejects malformed input.
    return null;
  }
}
