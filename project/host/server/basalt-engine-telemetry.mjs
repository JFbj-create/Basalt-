import { openSync, fstatSync, readSync, closeSync } from 'node:fs';

const count = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
const positive = n => count(n) > 0 ? n : null;
const rate = (n, ms) => count(n) !== null && positive(ms) ? n * 1000 / ms : null;

/** Normalize engine facts only. A stream chunk is not a token and TTFT is not prefill time. */
export function completionTelemetry(packet = {}) {
  const timing = packet.timings ?? {}, usage = packet.usage ?? {};
  const tokensIn = count(usage.prompt_tokens ?? packet.prompt_eval_count ?? timing.prompt_n);
  const tokensOut = count(usage.completion_tokens ?? packet.eval_count ?? timing.predicted_n);
  const cachedTokens = count(usage.prompt_tokens_details?.cached_tokens ?? timing.cache_n);
  const promptRead = count(timing.prompt_n ?? packet.prompt_eval_count) ?? (tokensIn !== null && cachedTokens !== null ? Math.max(0, tokensIn - cachedTokens) : null);
  const promptMs = count(timing.prompt_ms) ?? (count(packet.prompt_eval_duration) !== null ? packet.prompt_eval_duration / 1e6 : null);
  const decodeMs = count(timing.predicted_ms) ?? (count(packet.eval_duration) !== null ? packet.eval_duration / 1e6 : null);
  return Object.fromEntries(Object.entries({ tokensIn, tokensOut, cachedTokens, promptRead, promptMs, decodeMs,
    promptTps: positive(timing.prompt_per_second) ?? rate(promptRead, promptMs),
    tps: positive(timing.predicted_per_second) ?? rate(tokensOut, decodeMs),
  }).filter(([, value]) => value !== null));
}

export function readLogTail(file, limit = 65536) {
  if (!file) return '';
  let fd;
  try { fd = openSync(file, 'r'); const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, limit));
    const bytes = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length)); return buffer.subarray(0, bytes).toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) closeSync(fd); }
}

/** Qualitative cold-start stages where engines don't publish numeric progress. */
export function engineLoadProgress(log = '') {
  for (const line of String(log).split(/[\r\n]/).reverse()) {
    if (/warm.?up|warming|compute buffer|initializ.*context/i.test(line)) return { stage: 'warming', percent: null, text: '正在初始化上下文并预热模型…' };
    if (/load.*(?:tensor|weight|model)|reading.*weight|starting the engine/i.test(line)) {
      const percent = /(?:progress\s*[=:]\s*|\b)(\d+(?:\.\d+)?)\s*%/.exec(line);
      return { stage: 'weights', percent: percent && Number(percent[1]) <= 100 ? Number(percent[1]) : null, text: '正在读取模型权重，首次启动需要更长时间…' };
    }
  }
  return null;
}

/** llama.cpp's optional Prometheus endpoint reports rates even before SSE usage arrives. */
export function prometheusTelemetry(text = '') {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^llamacpp:([\w]+)(?:\{[^}]*\})?\s+([\d.eE+-]+)(?:\s|$)/.exec(line);
    if (m && count(Number(m[2])) !== null) values.set(m[1], Number(m[2]));
  }
  return Object.fromEntries(Object.entries({ tok_s: values.get('predicted_tokens_seconds'), prefill_tok_s_mean: values.get('prompt_tokens_seconds'),
    running: values.get('requests_processing'), queued: values.get('requests_deferred') }).filter(([, v]) => count(v) !== null));
}
