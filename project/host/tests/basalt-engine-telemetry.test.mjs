import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { completionTelemetry, prometheusTelemetry, engineLoadProgress, readLogTail } from '../server/basalt-engine-telemetry.mjs';
import { requestMetrics } from '../server/basalt-request-metrics.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { EventEmitter } from 'node:events';

test('llama timings use uncached prompt work and engine durations rather than first-token latency', () => {
  const result = completionTelemetry({ usage: { prompt_tokens: 1000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 800 } }, timings: { prompt_n: 200, prompt_ms: 100, predicted_n: 30, predicted_ms: 500 } });
  assert.equal(result.promptTps, 2000); assert.equal(result.tps, 60); assert.equal(result.tokensIn, 1000);
  assert.equal(result.promptRead, 200); assert.equal(result.cachedTokens, 800);
});
test('Ollama nanoseconds become milliseconds and unsupported or nonfinite measurements stay absent', () => {
  const result = completionTelemetry({ prompt_eval_count: 600, prompt_eval_duration: 200000000, eval_count: 80, eval_duration: 2000000000 });
  assert.equal(result.promptMs, 200); assert.equal(result.decodeMs, 2000); assert.equal(result.promptTps, 3000); assert.equal(result.tps, 40);
  assert.deepEqual(completionTelemetry({ usage: { completion_tokens: '40' }, timings: { prompt_ms: 0, predicted_per_second: NaN } }), { promptMs: 0 });
  assert.deepEqual(completionTelemetry({ choices: [{ delta: { content: '不是词元计数' } }] }), {});
});
test('request fallback counts simultaneous conversations and keeps timing records for completed turns', () => {
  const rows = [{ instanceId: 'a', state: 'generating', phase: 'reading', promptTps: 3000 }, { instanceId: 'a', state: 'generating', phase: 'thinking', tps: 60 }, { instanceId: 'a', state: 'queued' }, { instanceId: 'other', state: 'generating', tps: 999 }];
  const result = requestMetrics({ id: 'a' }, rows);
  assert.equal(result.live.running, 2); assert.equal(result.live.queued, 1); assert.equal(result.live.tok_s, 60);
  assert.equal(result.live.prefill_tok_s_mean, 3000); assert.equal(result.live.prompt_read, undefined);
  const done = requestMetrics({ id: 'a' }, [{ instanceId: 'a', state: 'done', promptMs: 100, decodeMs: 200, durationMs: 350 }]);
  assert.equal(done.requests[0].prompt_ms, 100); assert.equal(done.requests[0].decode_ms, 200);
});
test('Prometheus rates and cold-start stages are facts, without fabricated percentages', () => {
  assert.deepEqual(prometheusTelemetry('# HELP ignore\nllamacpp:prompt_tokens_seconds 3000\nllamacpp:predicted_tokens_seconds 5.2e1\nllamacpp:requests_processing 2'), { tok_s: 52, prefill_tok_s_mean: 3000, running: 2 });
  assert.equal(engineLoadProgress('[strata] starting the engine: reading the model\'s weights ...').stage, 'weights');
  assert.equal(engineLoadProgress('loading weights progress=32%').percent, 32);
  assert.equal(engineLoadProgress('warming up model').percent, null);
  assert.equal(engineLoadProgress('unrelated log'), null); assert.equal(readLogTail('missing-file'), '');
});

test('PolyStrata dashboard without engine/version fields retains cold prefill counters and measured rates', async t => {
  const root = mkdtempSync(join(tmpdir(), 'poly-dashboard-')), program = join(root, 'strata-poly.exe'), file = join(root, 'model.gguf');
  const server = join(root, 'support/terminal/serve/server.py'); mkdirSync(dirname(server), { recursive: true }); writeFileSync(server, 'fixture'); writeFileSync(program, 'fixture'); ggufFixture(file);
  const children = []; let current, state = 'reading';
  const control = createNativeControl({ directory: join(root, 'profile'), hardwareProbe: () => [],
    spawnProcess: () => { const child = new EventEmitter(); child.exitCode = null; children.push(child); return child; },
    fetcher: async url => new Response(JSON.stringify(url.endsWith('/v1/models') ? { data: [{ id: current?.alias || 'fixture' }] } : {
      engine: { model: current?.alias || 'fixture', max_context: 32768 }, live: { state, prompt_read: 256, prompt_total: 1024, prefill_tok_s_mean: 3000, tok_s: state === 'generating' ? 60 : null }, history: {}, requests: [],
    })),
  });
  t.after(async () => { for (const child of children) child.exitCode = 0; await control.close(); rmSync(root, { recursive: true, force: true }); });
  await control.refresh(); current = control.importModel(file); control.engineManager.save('polystrata', { executable: program });
  const job = control.operation('load', { model: current.id, engine: 'polystrata', context: 32768, vision: 'no', gpuLayers: 0 });
  for (let n = 0; n < 300 && control.state().jobs.find(j => j.id === job.id)?.state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const completed = control.state().jobs.find(j => j.id === job.id); assert.equal(completed.state, 'done', completed.error);
  let live = control.state().instances[0].metrics.live; assert.equal(live.prompt_read, 256); assert.equal(live.prompt_total, 1024); assert.equal(live.prefill_tok_s_mean, 3000);
  state = 'generating'; await control.poll(); live = control.state().instances[0].metrics.live; assert.equal(live.tok_s, 60); assert.equal(live.running, 1);
});
