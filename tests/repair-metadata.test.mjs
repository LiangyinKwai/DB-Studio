import assert from 'node:assert/strict';
import test from 'node:test';
import { relatedColumns, repairSchema } from '../src/ai/repair-metadata.js';

const input = { task:'repair', dialect:'postgres', sql:'SELECT naem FROM products WHERE id = :kb_1',
  diagnostic:'no such column: naem', tables:[] };
const products = { name:'products', kind:'table', comment:'PRIVATE TABLE', columns:[
  { name:'id', dataType:'integer', comment:'never include comments' },
  { name:'private_value', dataType:'text', defaultValue:'secret' },
  { name:'name', dataType:'text', expression:'secret expression' },
] };

test('per-table field selection keeps stable IDs, coarse types and only the reviewed spelling', () => {
  const filters = new Map([[products,new Set([2,0])]]);
  const metadata = repairSchema(input, [products], filters);
  assert.deepEqual(metadata, { tables:[{ name:'products', columns:[
    { id:0, name:'id', kind:'integer' }, { id:2, name:'name', kind:'text' },
  ] }], spelling:{ before:'naem', after:'name' } });
  assert.doesNotMatch(JSON.stringify(metadata), /private|comment|secret|expression/i);
  filters.set(products,new Set([0]));
  assert.deepEqual(repairSchema(input,[products],filters), {
    tables:[{ name:'products',columns:[{id:0,name:'id',kind:'integer'}] }],
  });
  filters.set(products,new Set());
  assert.deepEqual(repairSchema(input,[products],filters), {tables:[]});
  assert.deepEqual(repairSchema(input,[],filters), {tables:[]});
  assert.equal(products.columns.length, 3);
  assert.deepEqual(input.tables, []);
});

test('restricting fields cannot create a new spelling candidate by hiding competing spellings', () => {
  const ambiguous = { ...products, columns:[...products.columns,{name:'naed',dataType:'text'}] };
  const restricted = new Map([[ambiguous,new Set([0,2])]]);
  assert.equal(repairSchema(input, [ambiguous], restricted).spelling, undefined);
  assert.equal(repairSchema(input, [ambiguous], new Map()).spelling, undefined);
});

test('related columns use only visible words and the local suggestion, never literals, quoted names or comments', () => {
  assert.deepEqual([...relatedColumns(input,products,{after:'name'})],[0,2]);
  const more = { ...products, columns:[...products.columns,{name:'ID'},{name:'kb_1'}] };
  const sql = `SELECT ID, "name" FROM products WHERE ID=:kb_1 /* private_value */ AND ID='name'`;
  assert.deepEqual([...relatedColumns({...input,sql},more)],[0]);
  for (const dialect of ['mysql','mariadb','sqlite']) {
    assert.deepEqual([...relatedColumns({...input,dialect,sql},more)],[0,3]);
  }
  assert.deepEqual([...relatedColumns({...input,sql:"SELECT id, '"},more)],[]);
});
