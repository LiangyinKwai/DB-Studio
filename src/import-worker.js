import { readTransferFile } from './data-transfer.js';

// One local file per worker. No connection, schema, prompt or credentials
// cross this boundary. Closing the import dialog terminates the worker.
self.onmessage = async ({ data: { file, options } }) => {
  try {
    const result = await readTransferFile(file, options);
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error?.message || '无法读取文件', sheets: error?.sheets });
  }
};
self.postMessage({ ready: true });
