import { MAX_CONSOLE_OUTPUT_BYTES } from './redis-console-history.js';

export function isKeysCommand(sql) {
  return /^(?:keys|"keys"|'keys')(?:\s|$)/i.test(sql.trim());
}

// Keep the original argument spelling for the backend Redis tokenizer, including
// quoted spaces, escaped wildcards and empty patterns. Reject extra arguments.
export function keysPattern(sql) {
  if (!isKeysCommand(sql)) return null;
  const pattern = sql.trim().replace(/^\S+\s*/, '');
  if (!pattern) return null;
  let quote = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (++i === pattern.length) return null;
    } else if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) return null;
  }
  return quote ? null : pattern;
}

export function scanCommand(pattern, cursor = '0') {
  return `SCAN ${cursor} MATCH ${pattern} COUNT 500`;
}

export async function scanMatchingKeys(pattern, execute, cancelled, progress) {
  const started = performance.now();
  const keys = new Set();
  let cursor = '0', pages = 0, bytes = 4, reason = null;
  do {
    if (cancelled()) throw new Error('扫描已取消');
    const page = await execute(scanCommand(pattern, cursor));
    if (cancelled()) throw new Error('扫描已取消');
    if (page.truncated) { reason = 'result_size'; break; }
    const [next, batch] = Array.isArray(page.raw) ? page.raw : [];
    if (!Array.isArray(batch) || !/^[0-9]+$/.test(String(next)) ||
        !(typeof next === 'string' || Number.isSafeInteger(next)) || !batch.every(key => typeof key === 'string'))
      throw new Error('无法读取 SCAN 游标或 Key 列表');
    if (cursor !== '0' && cursor === String(next)) throw new Error('SCAN 游标未前进，已停止扫描');
    cursor = String(next);
    for (const key of batch) {
      if (keys.has(key)) continue;
      // Budget for the pretty-printed JSON retained in console history.
      bytes += 2 * (JSON.stringify(key).length + 4);
      if (bytes > MAX_CONSOLE_OUTPUT_BYTES) { reason = 'result_size'; break; }
      if (keys.size >= 10000) { reason = 'row_limit'; break; }
      keys.add(key);
    }
    progress(++pages, keys.size);
  } while (!reason && cursor !== '0');
  const raw = [...keys];
  return { raw, columns: ['index', 'result'], rows: raw.map((key, index) => [index, key]),
    rowCount: keys.size, elapsedMs: performance.now() - started, pages,
    truncated: Boolean(reason), truncatedReason: reason };
}
