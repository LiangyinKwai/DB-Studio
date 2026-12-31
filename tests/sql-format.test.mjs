import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';
import { format } from 'sql-formatter';
import { createSqlFormatter } from '../src/sql-format.js';

function setup(doc, selection, tab = {}) {
  const notices = [];
  const caption = {};
  const button = {
    querySelector: () => caption,
    setAttribute(key, value) { this[key] = value; },
    addEventListener(key, handler) { this[key] = handler; },
  };
  const view = {
    state: EditorState.create({ doc, selection, extensions: [history()] }),
    dispatch: spec => {
      view.state = view.state.update(spec).state;
      formatter.sync();
    },
  };
  const formatter = createSqlFormatter({
    button, editor: () => view, activeTab: () => tab,
    driverForTab: () => tab.driver ?? 'postgres', notify: message => notices.push(message),
  });
  formatter.sync();
  return { view, button, caption, notices };
}

const formatted = text => format(text, {language: 'postgresql', keywordCase: 'upper', tabWidth: 2});

test('formatting a selection keeps its execution scope, surrounding SQL and undo boundary', async () => {
  const before = 'delete from expired;';
  const query = "select '富🌙',price from items;";
  const after = 'update items set price=0;';
  const source = before + '\n  ' + query + '\n' + after;
  for (const reversed of [false, true]) {
    const start = before.length, end = source.length - after.length;
    const selection = reversed ? { anchor: end, head: start } : { anchor: start, head: end };
    const { view, button } = setup(source, selection);
    assert.equal(button.title, '格式化选中的 SQL');
    await button.click();
    const selected = view.state.selection.main;
    assert.equal(selected.anchor > selected.head, reversed);
    assert.equal(view.state.sliceDoc(selected.from, selected.to), '\n  ' + formatted(query) + '\n');
    assert.equal(view.state.sliceDoc(0, selected.from), before);
    assert.equal(view.state.sliceDoc(selected.to), after);
    assert.equal(undo(view), true);
    assert.equal(view.state.doc.toString(), source);
    assert.equal(view.state.selection.main.anchor, selection.anchor);
    assert.equal(view.state.selection.main.head, selection.head);
    assert.equal(undo(view), false);
  }
});

test('formatting a draft keeps a cursor next to its token and keeps the toolbar icon', async () => {
  const source = 'select id,name from products where id = 808';
  for (const cursor of [0, source.indexOf('name') + 2, source.indexOf('products'), source.length]) {
    const { view, button, caption } = setup(source, { anchor: cursor });
    const running = button.click();
    assert.equal(button['aria-busy'], 'true');
    assert.equal(caption.textContent, '停止格式化');
    await running;
    const result = formatted(source);
    assert.equal(view.state.doc.toString(), result);
    assert.equal(view.state.selection.main.empty, true);
    const expected = cursor === 0 ? 0 : cursor === source.length ? result.length
      : cursor === source.indexOf('products') ? result.indexOf('products') : result.indexOf('name') + 2;
    assert.equal(view.state.selection.main.head, expected);
    assert.equal(caption.textContent, '格式化');
    assert.equal(button['aria-busy'], 'false');
    assert.equal(button.textContent, undefined);
  }
});

test('formatting cannot run on hidden SQL for table, structure or Redis tabs', async () => {
  for (const tab of [{ browse: {} }, { structureOnly: true }, { driver: 'redis' }, { console: true }]) {
    const { view, button, notices } = setup('select 42;', undefined, tab);
    assert.equal(button.disabled, true);
    await button.click();
    assert.equal(view.state.doc.toString(), 'select 42;');
    assert.deepEqual(notices, []);
  }
});

test('a stale formatter cannot replace a changed selection, changed document or cancelled request', async () => {
  for (const change of ['selection', 'document', 'cancel']) {
    const { view, button, notices } = setup('select 42;', { anchor: 0, head: 10 });
    const running = button.click();
    if (change === 'cancel') await button.click();
    else if (change === 'selection') view.dispatch({selection: {anchor: 4}});
    else view.dispatch({changes: {from: 0, insert: '-- changed\n'}});
    const current = view.state;
    await running;
    assert.equal(view.state, current);
    assert.equal(button['aria-busy'], 'false');
    assert.deepEqual(notices, []);
  }
});

test('an empty selection of whitespace never falls through to formatting the entire draft', async () => {
  const source = 'select 42;\n  delete from items;';
  const { view, button, notices } = setup(source, {anchor: 10, head: 13});
  await button.click();
  assert.equal(view.state.doc.toString(), source);
  assert.deepEqual(notices, ['选区内没有 SQL']);
});
