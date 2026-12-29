import test from 'node:test';
import assert from 'node:assert/strict';
import { runLocalTask } from '../src/local-worker.js';

function start(t) {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const events = [];
  const controller = new AbortController();
  const original = ['document', 'Worker'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  let worker;
  globalThis.document = { baseURI: 'tauri://localhost/index.html' };
  globalThis.Worker = class {
    constructor(url, { type }) {
      events.push([url.href, type]);
      worker = this;
    }
    postMessage(value) { events.push(value); }
    terminate() { events.push('closed'); }
  };
  const task = runLocalTask('import-worker.js', 'file', controller.signal, 'interrupted', 'unreadable');
  assert.deepEqual(events.shift(), ['tauri://localhost/src/import-worker.js', 'module']);
  return { events, worker, task, controller };
}

test('worker startup that never signals readiness permits local fallback without sending the file', async t => {
  const { task, events } = start(t);
  t.mock.timers.tick(60000);
  assert.equal(await task, null);
  assert.deepEqual(events, ['closed']);
});

test('a worker can outlive the startup deadline and receives its payload only once', async t => {
  const { task, events, worker } = start(t);
  worker.onmessage({ data:{ ready:true } });
  worker.onmessage({ data:{ ready:true } });
  t.mock.timers.tick(60000);
  worker.onmessage({ data:{ result:'rows' } });
  assert.equal(await task, 'rows');
  assert.deepEqual(events, ['file', 'closed']);
});

test('failure after dispatch cannot silently retry on the UI thread', async t => {
  const { task, worker, events } = start(t);
  worker.onmessage({ data:{ ready:true } });
  worker.onerror({ preventDefault() {} });
  await assert.rejects(task, /interrupted/);
  assert.deepEqual(events, ['file', 'closed']);
});

test('cancellation before readiness prevents a deferred fallback', async t => {
  const { controller, task, events } = start(t);
  controller.abort();
  await assert.rejects(task, { name:'AbortError' });
  t.mock.timers.tick(60000);
  assert.deepEqual(events, ['closed']);
});
