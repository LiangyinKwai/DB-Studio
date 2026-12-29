// JSON and SQL always use strict UTF-8. Legacy encodings apply only when
// explicitly selected for a delimited file. Never replace undecodable bytes.
export const delimiters = [',', '\t', ';', '|'];
export const encodings = ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'GB18030', 'Big5'];

function byteOrderMark(buffer) {
  const bytes = new Uint8Array(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength);
  const [a, b, c, d] = bytes;
  if ((a === 0 && b === 0 && c === 0xfe && d === 0xff) ||
      (a === 0xff && b === 0xfe && c === 0 && d === 0)) {
    throw new Error('暂不支持 UTF-32，请将文件另存为 UTF-8');
  }
  if (a === 0xff && b === 0xfe) return 'UTF-16LE';
  if (a === 0xfe && b === 0xff) return 'UTF-16BE';
  if (a === 0xef && b === 0xbb && c === 0xbf) return 'UTF-8';
}

export async function readFileText(file, selection) {
  const bytes = await file.arrayBuffer?.();
  if (bytes == null) {
    if (selection && selection !== 'auto' && selection !== 'UTF-8') throw new Error('无法读取文件的原始字节');
    return { text: await file.text(), encoding: 'UTF-8' };
  }
  const mark = byteOrderMark(bytes);
  const encoding = selection === 'auto' ? mark || 'UTF-8' : selection || 'UTF-8';
  if (!encodings.includes(encoding)) throw new Error('不支持所选文件编码');
  if (mark && mark !== encoding) {
    if (!selection) throw new Error('文件编码无效，请将文件另存为 UTF-8 后重试');
    throw new Error(`文件开头标记为 ${mark}，请选择该编码或自动识别`);
  }
  let text;
  try {
    // Keep the leading mark for the format reader to strip exactly once.
    text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    if (!selection) throw new Error('文件编码无效，请将文件另存为 UTF-8 后重试');
    throw new Error(`无法按 ${encoding} 读取，请核对文件编码或另存为 UTF-8`);
  }
  if (selection === 'auto' && !mark && text.slice(0, 512).includes('\0')) {
    throw new Error('检测到零字节，请核对源文件是否为无标记的 UTF-16 文本并选择对应编码');
  }
  return { text, encoding };
}

// Require a single unambiguous separator in the header and consistent
// widths in complete sample records. Escaped "" toggles the state twice.
// The real parser still validates every row, including quotes and limits.
export function detectDelimiter(text, fallback) {
  const end = Math.min(text.length, 64 * 1024);
  let quoted = false, records = 0, header, candidate, count = 0, from = 0;
  for (let i = 0; i <= end; i++) {
    if (i === end && end < text.length) break;
    const ch = text[i];
    if (ch === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (ch === '\n' || ch === '\r' || i === end) {
      if (from === i && i === end) break;
      if (!count || (records && header !== count)) return fallback;
      header = count;
      if (++records === 24) break;
      if (ch === '\r' && text[i + 1] === '\n') i++;
      from = i + 1;
      count = 0;
    } else if (records) {
      if (candidate === ch) count++;
    } else if (delimiters.includes(ch)) {
      if (candidate && ch !== candidate) return fallback;
      candidate = ch;
      count++;
    }
  }
  return records > 1 ? candidate : fallback;
}
