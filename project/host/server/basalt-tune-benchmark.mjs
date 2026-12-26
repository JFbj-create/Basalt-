import { randomUUID } from 'node:crypto';
import { medianMeasurement } from './basalt-autotune.mjs';

// Distinct prefixes prevent prefix-cache hits from masquerading as prefill throughput.
export function benchmarkPrompt(profile, context, nonce = randomUUID()) {
  const rows = profile === 0 ? 16 : 96;
  const text = Array.from({ length: rows }, (_, i) => `记录${i + 1}：任务需要${11 + i * 3}项材料，已完成${i % 11}项，耗时${23 + i * 7}分钟。请比较数量、时长与限制，给出可执行建议。`).join('\n');
  // UTF-8 bytes are a conservative upper bound for byte-tokenizer prompt tokens.
  const limit = Math.max(32, Math.floor((context - 192) * .7));
  let prompt = profile === 2
    ? `测试编号 ${nonce}。日常对话验证：下面是我最近的生活记录。请像朋友一样帮我拟一个可执行的改进计划，解释如何平衡休息、学习和运动。\n${Array.from({ length: 28 }, (_, i) => `第${i + 1}天：工作${6 + i % 3}小时，阅读${10 + i % 4 * 5}分钟，散步${15 + i % 5 * 5}分钟，晚睡后白天精神不足。`).join('\n')}`
    : profile === 3
      ? `测试编号 ${nonce}。日常对话验证：我周末想整理房间、备三天的饭、散步并读书。请像朋友一样帮我做一个轻松、具体的两天计划，解释每一步安排的原因，别只给标题。`
      : `测试编号 ${nonce}。分析以下记录，输出详细比较和建议。\n${text}`;
  while (Buffer.byteLength(prompt) > limit && prompt.length > 1) prompt = prompt.slice(0, Math.floor(prompt.length * .8));
  return prompt;
}

export async function benchmarkRequest(instance, prompt, { fetcher = fetch, signal, now = () => performance.now(), timeoutMs = 10 * 60 * 1000 } = {}) {
  signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
  const base = (instance.baseUrl || `http://127.0.0.1:${instance.port}`).replace(/\/v1\/?$/, '');
  const ollama = instance.engine === 'ollama';
  const outputLimit = Math.min(128, Math.floor(instance.context / 4));
  const payload = ollama ? { model: instance.apiModelId, messages: [{ role: 'user', content: prompt }], stream: true, keep_alive: -1,
    options: { temperature: 0, num_predict: outputLimit, num_ctx: instance.context } }
    : { model: instance.apiModelId, messages: [{ role: 'user', content: prompt }], max_tokens: outputLimit, temperature: 0, stream: true,
      stream_options: { include_usage: true }, cache_prompt: false };
  const started = now();
  const response = await fetcher(base + (ollama ? '/api/chat' : '/v1/chat/completions'), {
    method: 'POST', headers: { 'content-type': 'application/json', ...(instance.key ? { authorization: `Bearer ${instance.key}` } : {}) },
    body: JSON.stringify(payload), signal,
  });
  if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error?.message || body.error || `测速请求失败 (${response.status})`); }
  let body = {}, firstToken = null, lastToken = null, finished = false;
  const consume = chunk => {
    if (chunk.error) throw new Error(chunk.error.message || String(chunk.error));
    body = { ...body, ...chunk, usage: chunk.usage || body.usage, timings: chunk.timings || body.timings };
    const delta = chunk.choices?.[0]?.delta;
    if (chunk.message?.content || chunk.message?.thinking || delta?.content || delta?.reasoning_content || delta?.reasoning) {
      lastToken = now(); firstToken ??= lastToken;
    }
    if (chunk.done || chunk.choices?.[0]?.finish_reason) finished = true;
  };
  if (/event-stream|ndjson/i.test(response.headers?.get('content-type') || '')) {
    let buffer = '';
    const decoder = new TextDecoder();
    const line = value => {
      const trimmed = value.trim();
      const data = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
      if (data === '[DONE]') { finished = true; return; }
      if (!data || (!ollama && !trimmed.startsWith('data:'))) return;
      consume(JSON.parse(data));
    };
    for await (const chunk of response.body) {
      signal?.throwIfAborted(); buffer += decoder.decode(chunk, { stream: true });
      let at; while ((at = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
    }
    buffer += decoder.decode(); if (buffer.trim()) line(buffer);
    if (!finished) throw new Error('测速响应意外中断，已淘汰该组参数。');
  } else { body = await response.json(); if (body.error) throw new Error(body.error.message || String(body.error)); }
  const elapsed = Math.max(1, now() - started), timings = body.timings ?? {};
  const promptTokens = Number(ollama ? body.prompt_eval_count : body.usage?.prompt_tokens ?? timings.prompt_n);
  const outputTokens = Number(ollama ? body.eval_count : body.usage?.completion_tokens ?? timings.predicted_n);
  if (!(promptTokens > 0 && outputTokens >= 8)) throw new Error('引擎未报告有效词元计数或输出不足 8 词元，无法可靠比较速度。');
  const reportedPromptMs = ollama ? Number(body.prompt_eval_duration) / 1e6 : Number(timings.prompt_ms);
  const reportedDecodeMs = ollama ? Number(body.eval_duration) / 1e6 : Number(timings.predicted_ms);
  if (!(reportedDecodeMs > 0) && !(firstToken !== null && lastToken > firstToken)) throw new Error('引擎没有报告解码计时，流式样本不足以可靠测速。');
  if (!(reportedPromptMs > 0) && firstToken === null) throw new Error('引擎没有报告预填充计时，无法可靠测速。');
  const ttft = firstToken === null ? elapsed : Math.max(1, firstToken - started);
  const prefillMs = reportedPromptMs > 0 ? reportedPromptMs : ttft;
  const decodeMs = reportedDecodeMs > 0 ? reportedDecodeMs : lastToken > firstToken && firstToken !== null ? lastToken - firstToken : elapsed;
  // Use actual uncached prompt work, never total prompt tokens over a cache-hit duration.
  const promptWork = ollama ? promptTokens : timings.prompt_n != null ? Number(timings.prompt_n) : promptTokens - Number(body.usage?.prompt_tokens_details?.cached_tokens || 0);
  if (!(promptWork > 0)) throw new Error('测速提示词全部命中缓存，无法比较预填充速度。');
  return { promptTokens, outputTokens, prefillMs, generationMs: decodeMs, ttftMs: ttft,
    prefillTps: promptWork / (prefillMs / 1000), outputTps: (reportedDecodeMs > 0 ? outputTokens : Math.max(1, outputTokens - 1)) / (decodeMs / 1000),
    timingSource: reportedPromptMs > 0 && reportedDecodeMs > 0 ? 'engine' : 'stream-wall-clock' };
}

export async function measureEngine(instance, { fetcher, signal, rounds = 2, profiles = [0, 1], onProgress = () => {} }) {
  const samples = [];
  // Warmup is excluded from scoring. Each measured workload gets its own early nonce.
  onProgress('正在预热引擎，预热结果不参与排名…');
  await benchmarkRequest(instance, benchmarkPrompt(profiles[0], instance.context), { fetcher, signal });
  for (let round = 0; round < rounds; round++) for (const profile of profiles) {
    signal.throwIfAborted();
    onProgress(`正在测试第 ${round + 1}/${rounds} 轮 · ${profile === 3 ? '日常短对话' : profile === 2 ? '日常长对话' : profile === 0 ? '短提示词' : '长提示词'}，实测预填充和生成速度…`);
    samples.push({ ...await benchmarkRequest(instance, benchmarkPrompt(profile, instance.context), { fetcher, signal }), profile });
  }
  return { ...medianMeasurement(samples), engine: instance.engine, model: instance.label, context: instance.context, testedAt: new Date().toISOString() };
}
