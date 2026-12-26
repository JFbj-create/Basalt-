import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBasaltArgs, createNativeControl } from '../server/basalt-control.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { basaltFixture } from './helpers/local-basalt.mjs';
import { nativeMemoryPlan, needsHostKv, hostExpertBudget, planBasaltKvPlacement } from '../server/basalt-kv-placement.mjs';

const GiB = 1024 ** 3;
const model = { architecture: 'qwen4exp', path: 'D:/模型/模型.basalt', alias: 'test', kv: 'int8', max_context: 1048576, max_running: 6 };
const memory = (changes = {}) => ({ kv: 'int8', context: 1048576, verdict: 'ram',
  cards: [{ role: 'main', free: 8 * GiB, reserve: GiB / 2, weights: 2 * GiB, workspace: GiB / 2, runtime: GiB / 2, vision: 0, kv: { full: 9 * GiB } }],
  host: { available: 24 * GiB, pinned: 8 * GiB, ple: 0, pageable: 0 }, ...changes });
const value = (args, flag) => args[args.indexOf(flag) + 1];

test('native plan validation rejects incomplete, stale and malformed allocator readings', () => {
  const options = { context: model.max_context, kv: 'int8' };
  assert.equal(nativeMemoryPlan('oops', options), null);
  assert.equal(nativeMemoryPlan(JSON.stringify({ memory: memory({ context: 32768 }) }), options), null);
  assert.equal(nativeMemoryPlan(JSON.stringify({ memory: memory({ cards: [{}] }) }), options), null);
  assert.equal(nativeMemoryPlan(JSON.stringify({ memory: memory({ kv: 'nvfp4' }) }), options), null);
  assert.equal(nativeMemoryPlan(JSON.stringify({ memory: memory() }), options).context, 1048576);
});

test('RAM budgets reserve pinned KV and headroom and never use zero as an automatic unlimited expert budget', () => {
  assert.equal(hostExpertBudget(memory()), 14);
  assert.equal(hostExpertBudget(memory({ host: { available: 10 * GiB, pinned: 8 * GiB, ple: 0 } })), 1.5);
  assert.equal(hostExpertBudget(memory({ host: { available: 8 * GiB, pinned: 8 * GiB, ple: 0 } })), null);
  assert.equal(hostExpertBudget(memory({ host: {} })), null);
  assert.equal(needsHostKv(memory()), true);
  const fits = memory(); fits.cards[0].kv.full = GiB;
  assert.equal(needsHostKv(fits), false);
});

test('automatic streaming uses native plans, retains context and precision, and queues extra requests instead of oversizing RAM', async () => {
  const calls = [];
  const placement = await planBasaltKvPlacement({ model, options: { context: 1048576, parallel: 6, kvPlacementMode: 'streaming' }, executable: 'engine.exe', port: 18000, buildArgs: buildBasaltArgs,
    runCommand: async (_, args) => {
      calls.push(args);
      const streamed = args.includes('--kv-resident'), slots = Number(value(args, '--max-running'));
      return { stdout: JSON.stringify({ memory: memory({ host: { available: 24 * GiB, pinned: (streamed ? slots * 8 : 1) * GiB, ple: 0 } }) }) };
    } });
  assert.equal(placement.mode, 'streaming');
  assert.equal(placement.activeSlots, 2);
  assert.equal(placement.requestedSlots, 6);
  assert.equal(placement.residentBudgetGiB, 7.5);
  const args = buildBasaltArgs(model, { context: 1048576, parallel: 6, kvPlacement: placement }, 18000);
  assert.equal(value(args, '--kv'), 'int8');
  assert.equal(value(args, '--max-context'), '1048576');
  assert.equal(value(args, '--max-running'), '2');
  assert.equal(value(args, '--kv-resident'), '65536');
  assert.ok(args.includes('--mmap-experts'));
  assert.ok(args.includes('--resident-cpu-experts'));
  assert.ok(!args.includes('--kv-pool'));
  assert.equal(calls[0].at(-1), '--gpu-plan');
});

test('explicit placements, other architectures and tuning comparisons retain their settings', async () => {
  let calls = 0;
  const base = { model, options: {}, executable: 'engine.exe', port: 18000, buildArgs: buildBasaltArgs, runCommand: async () => { calls++; throw Error('unexpected'); } };
  for (const next of [{ model: { ...model, kv_resident: 32768 } }, { options: { persist: false } }, { model: { ...model, architecture: 'gemma4' } }, { model: { ...model, gpu: '0,1' } }, { model: { ...model, extra_args: '--kv-resident 65536' } }]) {
    assert.equal(await planBasaltKvPlacement({ ...base, ...next }), null);
  }
  assert.equal(calls, 0);
});

test('unknown planners and unavailable RAM keep elastic KV and cancellation does not load the model', async () => {
  const base = { model, options: {}, executable: 'engine.exe', port: 18000, buildArgs: buildBasaltArgs };
  assert.equal((await planBasaltKvPlacement({ ...base, runCommand: async () => { throw Error('timeout'); } })).mode, 'elastic');
  assert.equal((await planBasaltKvPlacement({ ...base, runCommand: async () => ({ stdout: JSON.stringify({ memory: memory({ host: { available: GiB, pinned: 8 * GiB, ple: 0 } }) }) }) })).mode, 'elastic');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(planBasaltKvPlacement({ ...base, signal: controller.signal, runCommand: async () => ({}) }), { name: 'AbortError' });
});

test('model load keeps the GPU fast path and preserves the saved context and expert preference', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-kv-load-')), pack = join(root, 'test.basalt'), directory = join(root, 'data');
  mkdirSync(directory);
  basaltFixture(pack, { context: 1048576 });
  writeFileSync(join(directory, 'basalt-models.json'), JSON.stringify({ models: [{ ...model, id: 'kv-test', name: 'KV test', path: pack, resident_budget_gib: 14, vision_default: false }], engine: pack, preferences: {} }));
  const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  let launched, child;
  const phases = [];
  const controller = createNativeControl({ directory,
    changed: state => phases.push(...state.instances.map(i => i.loadProgress?.stage)),
    fetcher: async () => {
      if (!launched) throw Error('not started');
      return new Response(JSON.stringify({ engine: { model: value(launched, '--alias'), max_context: 1048576, kv_resident: 65536, engine: '0.11.0' }, live: { state: 'idle' }, requests: [] }));
    },
    runCommand: async (_file, args) => ({ stdout: JSON.stringify({ memory: memory({ host: { available: 24 * GiB, pinned: args.includes('--kv-resident') ? Number(value(args, '--max-running')) * 8 * GiB : GiB, ple: 0 } }) }) }),
    spawnProcess: (_file, args) => { launched = args; child = new EventEmitter(); child.exitCode = null; return child; },
  });
  t.after(async () => { if (child) child.exitCode = 0; await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh(); controller.saveModelPort(port);
  const job = controller.operation('install', { customModelId: 'kv-test', context: 1048576, parallel: 6, vision: 'no' });
  for (let n = 0; n < 200 && controller.state().jobs.find(j => j.id === job.id)?.state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const state = controller.state(), result = state.jobs.find(j => j.id === job.id);
  assert.equal(result.state, 'done', JSON.stringify({ result, launched, phases }));
  assert.ok(!launched.includes('--kv-resident'));
  assert.ok(!launched.includes('--mmap-experts'));
  assert.ok(!launched.includes('--resident-cpu-experts'));
  assert.equal(value(launched, '--max-running'), '6');
  assert.equal(value(launched, '--max-context'), '1048576');
  assert.equal(state.instances[0].kvPlacement.mode, 'elastic');
  assert.ok(phases.includes('planning'));
  const stored = JSON.parse(readFileSync(join(directory, 'basalt-models.json'), 'utf8')).models[0];
  assert.equal(stored.max_context, 1048576);
  assert.equal(stored.resident_budget_gib, 14);
  assert.equal(stored.max_running, 6);
});

test('KV-floor recovery retains prefill throughput settings and does not persist a low batch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-kv-floor-'));
  const directory = join(root, 'data'), pack = join(root, 'test.basalt');
  mkdirSync(directory); basaltFixture(pack, { context: 1048576 });
  writeFileSync(join(directory, 'basalt-models.json'), JSON.stringify({ models: [{ ...model, id: 'floor-test', name: 'Floor test', path: pack, prefill: 4096, vision_default: false }], engine: pack, preferences: {} }));
  const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const launches = [], children = [];
  const controller = createNativeControl({ directory,
    runCommand: async () => ({ stdout: JSON.stringify({ memory: memory() }) }),
    spawnProcess: (_file, args, options) => {
      launches.push(args);
      const child = new EventEmitter(); child.exitCode = launches.length === 1 ? 1 : null; children.push(child);
      if (launches.length === 1) writeFileSync(options.stdio[1], '--kv-pool 16384 needs 164 MiB of KV; limit is --kv-pool 8192');
      return child;
    },
    fetcher: async () => {
      if (launches.length < 2) throw Error('not started');
      return new Response(JSON.stringify({ engine: { model: value(launches.at(-1), '--alias'), max_context: 1048576, vision: false, version: '0.11.0' }, live: { state: 'idle' }, requests: [] }));
    },
  });
  t.after(async () => { for (const child of children) child.exitCode = 0; await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh(); controller.saveModelPort(port);
  const job = controller.operation('install', { customModelId: 'floor-test', context: 1048576, vision: 'no', values: { prefill: 2048 } });
  for (let n = 0; n < 300 && controller.state().jobs.find(j => j.id === job.id)?.state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const outcome = controller.state().jobs.find(j => j.id === job.id);
  assert.equal(outcome.state, 'done', JSON.stringify({ outcome, launches, logs: controller.logs() }));
  assert.equal(launches.length, 2);
  assert.equal(value(launches[1], '--kv-pool'), '8192');
  assert.equal(value(launches[1], '--prefill'), '2048');
  assert.equal(value(launches[1], '--max-context'), '1048576');
  assert.equal(value(launches[1], '--kv'), 'int8');
  const stored = JSON.parse(readFileSync(join(directory, 'basalt-models.json'), 'utf8')).models[0];
  assert.equal(stored.prefill, 2048);
});

test('unloading during memory planning cancels the probe and never starts a model afterward', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-kv-cancel-')), pack = join(root, 'test.basalt'), directory = join(root, 'data');
  mkdirSync(directory); basaltFixture(pack, { context: 1048576 });
  writeFileSync(join(directory, 'basalt-models.json'), JSON.stringify({ models: [{ ...model, id: 'kv-cancel', name: 'KV cancel', path: pack }], engine: pack, preferences: {} }));
  const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  let started, aborted = false, spawned = false;
  const planning = new Promise(resolve => { started = resolve; });
  const controller = createNativeControl({ directory, fetcher: async () => { throw Error('not started'); },
    runCommand: async (_file, _args, { signal }) => { started(); return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    }); },
    spawnProcess: () => { spawned = true; throw Error('cancelled load spawned a process'); },
  });
  t.after(async () => { await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh(); controller.saveModelPort(port);
  const job = controller.operation('install', { customModelId: 'kv-cancel', context: 1048576 });
  await planning;
  await controller.unload(controller.state().instances[0].id);
  for (let n = 0; n < 100 && controller.state().jobs.find(j => j.id === job.id)?.state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(aborted, true); assert.equal(spawned, false);
  assert.equal(controller.state().instances.length, 0);
  assert.equal(controller.state().jobs.find(j => j.id === job.id).state, 'cancelled');
});
