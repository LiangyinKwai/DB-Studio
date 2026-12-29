// One local task per worker. Returning null before "ready" lets WebViews
// without module worker support fall back to the main thread. Once a task
// starts, never repeat the same failed work on the UI thread.
export async function runLocalTask(module, payload, signal, interrupted, unreadable) {
  if (signal.aborted) throw signal.reason;
  if (typeof Worker !== 'function') return null;
  let worker;
  try {
    // This helper may itself live in a shared chunk. Worker entry points
    // are always emitted beside main.js under the app's local src/ path.
    worker = new Worker(new URL('./src/' + module, document.baseURI), { type: 'module' });
  } catch {
    return null;
  }
  let cancel, startup;
  try {
    return await new Promise((resolve, reject) => {
      // Some WebViews accept the constructor but never start the module.
      // A startup deadline is safe until the first payload is sent. A
      // long-running parse or format must never run a second time.
      startup = setTimeout(() => resolve(null), 8000);
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      let started = false;
      worker.onerror = event => {
        event.preventDefault();
        if (started) reject(new Error(interrupted));
        else resolve(null);
      };
      worker.onmessageerror = () => reject(new Error(unreadable));
      worker.onmessage = ({ data }) => {
        if (data.ready) {
          if (started) return;
          clearTimeout(startup);
          try {
            worker.postMessage(payload);
            started = true;
          } catch { resolve(null); }
        } else if (data.error) {
          reject(Object.assign(new Error(data.error), { sheets: data.sheets }));
        } else resolve(data.result);
      };
    });
  } finally {
    clearTimeout(startup);
    signal.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
