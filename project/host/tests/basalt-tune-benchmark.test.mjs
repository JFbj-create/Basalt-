import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkRequest, benchmarkPrompt, measureEngine } from '../server/basalt-tune-benchmark.mjs';

const instance = { engine: 'llama.cpp', baseUrl: 'http://127.0.0.1:18500/v1', apiModelId: 'model', context: 1048576 };
function streamed(chunks, type = 'text/event-stream') {
  const bytes = new TextEncoder().encode(chunks.join(''));
  return new Response(new ReadableStream({ start(controller) {
    // Deliberately split UTF-8 and JSON across arbitrary network chunk boundaries.
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } }), { headers: { 'content-type': type } });
}
const event = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
const usage = { usage: { prompt_tokens: 1000, completion_tokens: 100 }, timings: { prompt_n: 800, prompt_ms: 200, predicted_ms: 1000 } };

test('SSE arbitrary chunks use actual uncached prompt work and engine decode timings', async () => {
  let request;
  const m = await benchmarkRequest(instance, 'prompt', { fetcher: async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return streamed([event({ choices: [{ delta: { reasoning_content: '分析中文' } }] }), event(usage), 'data: [DONE]']);
  } });
  assert.equal(request.url, 'http://127.0.0.1:18500/v1/chat/completions');
  assert.equal(request.body.cache_prompt, false);
  assert.equal(m.prefillTps, 4000);
  assert.equal(m.outputTps, 100);
  assert.equal(m.timingSource, 'engine');
});

test('Ollama uses nanosecond durations and preserves the configured context', async () => {
  let body;
  const m = await benchmarkRequest({ ...instance, engine: 'ollama' }, 'prompt', { fetcher: async (url, options) => {
    body = JSON.parse(options.body); assert.ok(url.endsWith('/api/chat'));
    return streamed([JSON.stringify({ message: { content: '答案' } }) + '\n', JSON.stringify({ done: true, prompt_eval_count: 600, prompt_eval_duration: 300000000, eval_count: 100, eval_duration: 2000000000 })], 'application/x-ndjson');
  } });
  assert.equal(m.prefillTps, 2000); assert.equal(m.outputTps, 50);
  assert.equal(body.options.num_ctx, 1048576);
});

test('stream wall clock fallback separates first-token latency from decode duration', async () => {
  const times = [0, 200, 1200, 1250];
  const m = await benchmarkRequest(instance, 'prompt', { now: () => times.shift(), fetcher: async () => streamed([
    event({ choices: [{ delta: { content: 'A' } }] }), event({ choices: [{ delta: { content: 'B' } }] }),
    event({ usage: { prompt_tokens: 1000, completion_tokens: 101, prompt_tokens_details: { cached_tokens: 200 } } }), 'data: [DONE]',
  ]) });
  assert.equal(m.prefillTps, 4000); assert.equal(m.outputTps, 100); assert.equal(m.ttftMs, 200);
});

test('truncated streams, absent counters, cache-only prompts and insufficient timings never produce a score', async () => {
  const cases = [
    [event(usage), /中断/],
    [event({}) + 'data: [DONE]', /词元计数/],
    [event({ ...usage, timings: { ...usage.timings, prompt_n: 0 } }) + 'data: [DONE]', /缓存/],
    [event({ usage: usage.usage }) + 'data: [DONE]', /计时/],
    [event({ ...usage, usage: { prompt_tokens: 100, completion_tokens: 1 } }) + 'data: [DONE]', /输出不足/],
  ];
  for (const [text, expected] of cases) await assert.rejects(benchmarkRequest(instance, 'prompt', { fetcher: async () => streamed([text]) }), expected);
});

test('HTTP errors preserve engine diagnostics and cancellation stops a stream', async () => {
  await assert.rejects(benchmarkRequest(instance, 'prompt', { fetcher: async () => Response.json({ error: { message: 'out of memory' } }, { status: 400 }) }), /out of memory/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(benchmarkRequest(instance, 'prompt', { signal: abort.signal, fetcher: async () => streamed([event(usage), 'data: [DONE]']) }), { name: 'AbortError' });
});

test('each benchmark request has its own timeout rather than sharing one short multi-round deadline', async () => {
  await assert.rejects(benchmarkRequest(instance, 'prompt', { timeoutMs: 10, fetcher: (_url, { signal }) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(resolve, 1000);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
  }) }), { name: 'TimeoutError' });
});

test('prewarm is excluded, all measured prompts are distinct, and short contexts stay within the output budget', async () => {
  const prompts = [], updates = [];
  const m = await measureEngine(instance, { signal: new AbortController().signal, fetcher: async (_url, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content);
    return streamed([event(usage), 'data: [DONE]']);
  }, onProgress: text => updates.push(text) });
  assert.equal(prompts.length, 5); assert.equal(new Set(prompts).size, 5);
  assert.equal(m.samples.length, 4); assert.equal(m.runs, 4);
  assert.equal(m.profileStats.length, 2); assert.ok(updates[0].includes('预热'));
  for (const context of [128, 8192, 1048576]) for (const profile of [0, 1]) assert.ok(Buffer.byteLength(benchmarkPrompt(profile, context)) <= Math.max(32, Math.floor((context - 192) * .7)));
  await benchmarkRequest({ ...instance, context: 128 }, 'short', { fetcher: async (_url, options) => {
    assert.equal(JSON.parse(options.body).max_tokens, 32); return streamed([event(usage), 'data: [DONE]']);
  } });
});

test('daily conversation is independently warmed and repeated with a distinct profile', async () => {
  const prompts = [];
  const result = await measureEngine(instance, { signal: new AbortController().signal, profiles: [2], rounds: 3, fetcher: async (_url, options) => {
    const prompt = JSON.parse(options.body).messages[0].content; prompts.push(prompt);
    assert.match(prompt, /日常对话验证/);
    return streamed([event(usage), 'data: [DONE]']);
  } });
  assert.equal(prompts.length, 4); assert.equal(new Set(prompts).size, 4);
  assert.equal(result.samples.length, 3); assert.ok(result.samples.every(sample => sample.profile === 2));
});
