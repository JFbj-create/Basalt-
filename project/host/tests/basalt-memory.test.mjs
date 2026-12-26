import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBasaltArgs } from '../server/basalt-control.mjs';
import { basaltKvFloor, isKvMemoryFailure, recoveryCandidates, smallerKvFloor } from '../server/basalt-memory.mjs';
import { contextAwareStream, isContextOverflow } from '../server/agent/context-budget.mjs';
import { isContextFailure } from '../server/agent/events.mjs';

const failure = 'request exceeds the context window: prompt (11291 tokens) exceeds the context the KV pool has room for (elastic KV: 11427 cells of KV (+216 MiB) would take the expert cache below the 360 slots the next prompt chunk needs); requests are never truncated';
test('small-card fallback uses only a smaller explicit engine capacity and never guesses from generic OOM', () => {
  assert.equal(smallerKvFloor(new Error('--kv-pool 16384 needs 164 MiB of KV, 44 MiB available; limit is --kv-pool 3816'), 65536), 3712);
  assert.equal(smallerKvFloor('limit is --kv-pool 512', 65536), null);
  assert.equal(smallerKvFloor('limit is --kv-pool 32768', 65536), null);
  assert.equal(smallerKvFloor('CUDA out of memory', 65536), null);
});
test('elastic KV exhaustion does not trigger token-window compaction even when wrapped in a context error code', async () => {
  assert.equal(isKvMemoryFailure(new Error(failure)), true);
  assert.equal(isContextOverflow({ message: failure, code: 'context_length_exceeded' }), false);
  assert.equal(isContextFailure({ message: failure }), false);
  assert.equal(isContextOverflow(new Error('prompt (200000 tokens) exceeds the context window (131072)')), true);
  async function* stream() { throw new Error(failure); }
  const chunks = []; for await (const c of contextAwareStream(stream())) chunks.push(c);
  assert.equal(chunks[0].reason.failure.code, 'KV_MEMORY_EXHAUSTED');
  assert.equal(chunks[0].reason.failure.detail, failure);
  assert.equal(isContextFailure(chunks[0].reason.failure), false);
});
test('Basalt vision keeps scratch reserve and a bounded aggregate KV floor without lowering the selected context', () => {
  const model = { path: 'model.basalt', alias: 'model', max_context: 1048576, vision_default: true, vram_reserve_mib: 0 };
  const args = buildBasaltArgs(model, { context: 1048576, vision: 'yes' }, 18000);
  assert.ok(Number(args[args.indexOf('--vram-reserve-mib') + 1]) >= 256);
  assert.equal(args[args.indexOf('--kv-pool') + 1], '16384');
  assert.equal(args[args.indexOf('--max-context') + 1], '1048576');
  assert.equal(basaltKvFloor(8192), 8192);
  assert.ok(!buildBasaltArgs({ ...model, kv_resident: 24576 }, {}, 18000).includes('--kv-pool'));
});
test('recovery keeps eight-bit KV, context, vision and parallelism while bounding prompt scratch space', () => {
  const base = { engine: 'basalt', context: 262144, vision: 'yes', parallel: 6, values: { kv: 'int8', prefill: 'auto', vram_reserve_mib: 0, checkpoint_pool_mib: 128 } };
  const choices = recoveryCandidates(base);
  assert.equal(choices.length, 2);
  for (const c of choices) { assert.equal(c.context, base.context); assert.equal(c.vision, base.vision); assert.equal(c.parallel, 6); assert.equal(c.values.kv, 'int8'); assert.ok(c.values.vram_reserve_mib >= 512); assert.ok(c.values.checkpoint_pool_mib >= 256); }
  assert.deepEqual(recoveryCandidates({ engine: 'ollama' }), []);
});
