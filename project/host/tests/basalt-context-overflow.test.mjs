import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { contextAwareStream, isContextOverflow } from '../server/agent/context-budget.mjs';
import { countTokens } from '../server/agent/context-fit.mjs';
import { apply } from '../server/agent/plugins/strata-context.mjs';
import { friendlyFailure, isContextFailure } from '../server/agent/events.mjs';
import { nativeGateway } from '../server/native-gateway.mjs';
import { proxyCompletion } from '../server/inference.mjs';

const message = 'request (141248 tokens) exceeds the available context size (131072 tokens), try increasing it';
const raw = JSON.stringify({ message, type: 'invalid_request_error', param: null, code: null });
const collect = async stream => { const out = []; for await (const x of stream) out.push(x); return out; };

test('the reported 141248/131072 error is normalized before Harness recovery and UI projection', async () => {
  assert.ok(isContextOverflow(new Error('400: ' + raw)));
  assert.ok(isContextFailure({ message: raw }));
  assert.doesNotMatch(friendlyFailure({ message: raw }), /141248|invalid_request/);
  const llm = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { message: raw, code: '400', retryable: false } } }; } };
  apply({ llm, inject() {} });
  const [finish] = await collect(llm.stream({}));
  assert.equal(finish.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(finish.reason.failure.message, raw);
  assert.equal(finish.reason.failure.retryable, false);
  const thrown = await collect(contextAwareStream((async function*() { throw new Error(raw); })()));
  assert.equal(thrown[0].reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  await assert.rejects(() => collect(contextAwareStream((async function*() { throw new Error('CUDA out of memory'); })())), /CUDA/);
});

test('llama tokenizer fallback counts Chinese with the engine and retains authentication and timeout', async () => {
  const calls = [];
  const n = await countTokens({ baseUrl: 'http://127.0.0.1:8888/v1', key: 'fixture', text: '测试上下文',
    fetchImpl: async (url, init) => { calls.push({ url, ...init }); return url.endsWith('/tokenize') ?
      { ok: true, json: async () => ({ tokens: [1, 2, 3, 4, 5, 6] }) } : { ok: false, status: 404 }; } });
  assert.equal(n, 22);
  assert.equal(calls[1].url, 'http://127.0.0.1:8888/tokenize');
  assert.deepEqual(JSON.parse(calls[1].body), { content: '测试上下文', add_special: true });
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(calls[1].headers.authorization, 'Bearer fixture');
});

test('native API retains the request and diagnostic details while exposing the recoverable context code', async () => {
  let sent, status, response, finished;
  const res = new EventEmitter();
  res.writeHead = s => { status = s; }; res.end = s => { response = JSON.parse(s); };
  const body = { model: 'm', messages: [{ role: 'user', content: '不能丢失当前输入' }], tools: [{ type: 'function', function: { name: 'fixture' } }] };
  await nativeGateway({ req: { headers: {} }, res, path: '/v1/chat/completions', body,
    control: { resolveInstance: () => ({ id: 'i', apiModelId: 'm', port: 1, key: '', gpus: [] }) },
    serving: { open: () => ({ id: 'r' }), mark() {}, finish: (_, state) => { finished = state; } },
    fetcher: async (_, init) => { sent = JSON.parse(init.body); return new Response(raw, { status: 400 }); } });
  assert.equal(status, 400);
  assert.equal(response.error.code, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(response.error.message, message);
  assert.equal(finished.error, 'CONTEXT_WINDOW_EXCEEDED');
  assert.deepEqual(sent.messages, body.messages); assert.deepEqual(sent.tools, body.tools);
});

test('plain chat gives a context recovery error instead of a generic model load failure', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(raw, { status: 400 });
  await assert.rejects(() => proxyCompletion({ baseUrl: 'http://fixture/v1', message: 'hello', onFrame() {} }),
    e => e.code === 'CONTEXT_WINDOW_EXCEEDED' && e.details === raw && e.message.includes('压缩历史'));
});
