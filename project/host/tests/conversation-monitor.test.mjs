import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
const bundle = await build({ entryPoints: [new URL('../src/lib/conversation-monitor.ts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')], bundle: true, write: false, platform: 'node', format: 'esm' });
const { conversationReadings: readings, conversationProgress: progress } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const chat = (id, streaming = false) => ({ id, title: id, messages: [{ streaming }] });
const a = chat('a'), b = chat('b'), c = chat('c');

test('cache capacity, warmups and several slots of one conversation count once', () => {
  const rows = readings([a], a, [{ id: 0, session_id: 'a', ctx_used: 300 }, { id: 1, session_id: 'a', ctx_used: 200 }, { id: 2, ctx_used: 500 }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 1);
  assert.equal(readings([a], a, [{ id: 0, ctx_used: 800 }, { id: 1, ctx_used: 800 }]).length, 1);
});
test('each distinct conversation adds one, selection and slot order keep rows stable', () => {
  const slots = [{ id: 2, session_id: 'b' }, { id: 1, session_id: 'a' }];
  assert.deepEqual(readings([a,b,c], a, slots).map(r=>r.key), ['a','b']);
  assert.deepEqual(readings([a,b,c], b, slots.toReversed()).map(r=>r.key), ['a','b']);
  assert.deepEqual(readings([a,b,c], c, [...slots, { id: 0, session_id: 'c' }]).map(r=>r.key), ['a','b','c']);
});
test('active zero slot takes precedence over idle replicas; deleted and archived chats are absent', () => {
  const rows = readings([a, { ...b, archived: true }], a, [
    { id: 0, session_id: 'a', is_processing: true, state: 'prefill', prefill_done: 25, prompt_tokens: 100 },
    { id: 1, session_id: 'a', is_processing: false }, { id: 2, session_id: 'b' }, { id: 3, session_id: 'deleted' },
  ]);
  assert.equal(rows.length, 1); assert.equal(rows[0].id, 0); assert.equal(progress(rows[0]), 25);
});
test('unidentified progress attaches only to one unambiguous running chat', () => {
  const x=chat('a',true), y=chat('b',true), slot={id:0,is_processing:true,state:'prefill',prefill_done:10,prompt_tokens:20};
  assert.equal(progress(readings([x],x,[slot])[0]),50);
  assert.ok(readings([x,y],x,[slot]).every(r=>progress(r)===null));
  assert.equal(progress({ ...slot, prefill_done: undefined }),null);
  assert.equal(progress({ ...slot, prompt_tokens: Infinity }),null);
  assert.equal(progress({ ...slot, is_processing:false }),null);
});
