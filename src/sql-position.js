import { sqlTokens } from './sql-tokens.js';

// CodeMirror and the bridge use UTF-16 offsets. Display one column per
// Unicode character, including non-BMP characters such as emoji.
export function characterCount(text) {
  if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
  let length = text.length;
  for (let i = 0; i < text.length; i++) {
    if (text.codePointAt(i) > 0xffff) { length--; i++; }
  }
  return length;
}

export const postgresCode = message => /[（(]([0-9A-Z]{5})[）)](?:[：:]|\s*·)/.exec(message)?.[1];

// PostgreSQL may point to the first part of alias.field on an undefined
// column. Follow only an unambiguous two-part identifier and keep the
// original cursor for other diagnostics, method calls and longer chains.
export function postgresFieldOffset(sql, offset, message) {
  if (postgresCode(message) !== '42703' || !Number.isSafeInteger(offset) || offset < 0 ||
      offset >= sql.length || sql.length > 128 * 1024) return offset;
  const parts = [];
  let position = 0, previous;
  try {
    for (const token of sqlTokens(sql, { dialect:'postgres' })) {
      const start = position;
      position += token.text.length;
      if (token.type === 'comment' || /^\s+$/.test(token.text)) continue;
      if (start < offset) { previous = token.text; continue; }
      if (!parts.length && (start !== offset || previous === '.')) return offset;
      const name = token.type === 'word' || token.type === 'quoted';
      if (parts.length === 3) return token.text === '.' || token.text === '(' ? offset : parts[2];
      if (parts.length === 1 ? token.text !== '.' : !name) return offset;
      parts.push(start);
    }
  } catch { return offset; }
  return parts[2] ?? offset;
}

export function postgresErrorRange(sql, offset, base = 0, message) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > sql.length ||
      !Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(base + sql.length)) return null;
  // Never create a decoration across half a surrogate pair.
  if (offset > 0 && sql.codePointAt(offset - 1) > 0xffff) return null;
  offset = postgresFieldOffset(sql, offset, message);
  const from = base + offset;
  if (offset === sql.length || /[\r\n]/.test(sql[offset])) return { from, to: from };
  // Most errors point at the first character of an identifier. Avoid
  // lexing an entire large batch or decorating a long data literal.
  if (sql.length <= 128 * 1024) {
    let start = 0;
    try {
      for (const { type, text } of sqlTokens(sql, { dialect: 'postgres' })) {
        const end = start + text.length;
        if (offset < end) {
          if (start === offset && (type === 'word' || type === 'quoted') &&
              text.length <= 256 && !/[\r\n]/.test(text)) return { from, to: base + end };
          break;
        }
        start = end;
      }
    } catch {
      // PostgreSQL can report a position for incomplete quotes and comments.
    }
  }
  return { from, to: from + (sql.codePointAt(offset) > 0xffff ? 2 : 1) };
}
