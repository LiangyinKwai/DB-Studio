import { format } from 'sql-formatter';

// Only SQL text and formatting options enter this local worker.
self.onmessage = ({ data: { text, options } }) => {
  try {
    self.postMessage({ result:format(text, options) });
  } catch (error) {
    self.postMessage({ error:error?.message || '无法格式化 SQL' });
  }
};
self.postMessage({ ready:true });
