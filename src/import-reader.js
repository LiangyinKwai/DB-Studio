import { runLocalTask } from './local-worker.js';
import { MAX_IMPORT_BYTES, readTransferFile } from './data-transfer.js';

// Keep small files on the fast path. An XLSX container expands in memory,
// so move it off the UI thread at a lower threshold than plain text.
export async function readImportFile(file, options, signal) {
  if (signal.aborted) throw signal.reason;
  const threshold = options.format === 'xlsx' ? 64 * 1024 : 256 * 1024;
  if (file.size >= threshold && file.size <= MAX_IMPORT_BYTES && typeof Worker === 'function') {
    const result = await runLocalTask('import-worker.js', { file, options }, signal,
      '文件读取中断，请检查文件或拆分后重试', '无法接收文件数据，请拆分后重试');
    if (signal.aborted) throw signal.reason;
    if (result) return result;
  }
  return readTransferFile(file, options);
}
