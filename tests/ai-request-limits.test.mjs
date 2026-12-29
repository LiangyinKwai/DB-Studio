import test from 'node:test';
import assert from 'node:assert/strict';
import { aliasProblem, requestBytes, requestIssue } from '../src/ai/request-limits.js';

const review = input => requestIssue(input, requestBytes(input))?.message ?? '';

test('model names count UTF-8 bytes and reject invalid code points before submission', () => {
  assert.equal(aliasProblem('名称'.repeat(84)+'🌏🌏'), '');
  assert.match(aliasProblem('列'.repeat(171)), /512 字节/);
  assert.match(aliasProblem('🌏'.repeat(129)), /512 字节/);
  for (const name of ['\ud800', '列\0名', '\udc00']) assert.match(aliasProblem(name), /无效字符/);
  assert.match(aliasProblem(' '), /不能为空/);
  assert.equal(requestBytes({name:'🌏',quoted:'"\n'}), Buffer.byteLength(JSON.stringify({name:'🌏',quoted:'"\n'})));
});

test('mapping review mirrors native field count, identifier, name and request budgets', () => {
  const fields = Array.from({length:512},(_,id)=>({id,name:'列'+id}));
  const input = {task:'mapping',sources:fields,targets:fields};
  assert.equal(review(input),'');
  const invalid = {...input,targets:[{id:0,name:' '}]};
  assert.deepEqual(requestIssue(invalid,requestBytes(invalid)),{
    side:'targets', id:0, message:'目标列第 1 列的发送名称不能为空',
  });
  assert.match(review({...input,targets:[]}), /至少/);
  assert.match(review({...input,targets:[...fields,{id:512,name:'more'}]}), /目标列.*513.*512/);
  assert.match(review({...input,sources:[{id:2048,name:'x'}]}), /第 2049 列/);
  assert.match(review({...input,targets:[{id:39,name:'字'.repeat(200)}]}), /第 40 列.*512 字节/);
  assert.match(review({...input,sources:fields.map(({id})=>({id,name:'A'.repeat(200)}))}), /96 KiB/);
});

test('repair review enforces the separate masked SQL byte limit and metadata labels', () => {
  const input = {task:'repair',sql:'🫖'.repeat(8192),tables:[]};
  assert.equal(review(input),'');
  assert.match(review({...input,sql:input.sql+'!'}), /32 KiB/);
  assert.match(review({...input,tables:[{name:'t'+' '.repeat(512),columns:[]}]}),/表名或列名/);
  assert.match(review({...input,sql:'select a\0'}), /无效字符/);
  assert.match(review({...input,tables:[{name:'products',columns:[{name:'x'.repeat(513)}]}]}),/表名或列名/);
});
