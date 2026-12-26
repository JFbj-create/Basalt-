import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBasaltArgs, createNativeControl } from '../server/basalt-control.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { basaltFixture } from './helpers/local-basalt.mjs';
import { nativeMemoryPlan, nativeMemoryFailure, needsHostKv, hostExpertBudget, planBasaltKvPlacement } from '../server/basalt-kv-placement.mjs';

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

test('explicit planner rejection survives both a nonzero exit and a top-level error field', async () => {
  const m = { ...model, architecture: 'museglimmer', max_context: 262144, kv: 'nvfp4' };
  let calls = 0;
  await assert.rejects(planBasaltKvPlacement({ model: m, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => { calls++; throw Object.assign(Error('exit 2'), { code: 2,
      stdout: JSON.stringify({ error: 'not enough device memory', memory: museMemory() }) }); } }),
    error => error.code === 'BASALT_MEMORY_INSUFFICIENT' && error.weightsExceedTotal);
  assert.equal(calls, 1);
});

test('a structured model check error stops loading instead of being treated as an unavailable planner', async () => {
  await assert.rejects(planBasaltKvPlacement({ model, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => ({ stdout: JSON.stringify({ error: 'missing required draft tensor', memory: null }) }) }),
    error => error.code === 'BASALT_PREFLIGHT_FAILED' && /draft tensor/.test(error.message));
});

test('a just-unloaded GPU can settle before model startup without reducing any requested settings', async () => {
  const m = { ...model, architecture: 'museglimmer', max_context: 262144, kv: 'nvfp4' };
  const base = { model: m, options: { gpuReleasePending: true }, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs };
  let calls = 0;
  const plan = await planBasaltKvPlacement({ ...base, runCommand: async () => {
    calls++;
    const reading = museMemory(); reading.cards[0].weights = 3 * GiB;
    if (calls > 1) { reading.cards[0].free = 7 * GiB; reading.verdict = 'fits'; }
    return { stdout: JSON.stringify({ memory: reading }) };
  } });
  assert.equal(calls, 2); assert.equal(plan.mode, 'native');
  assert.match(plan.notes[0], /上一模型释放显存/);
  assert.equal(plan.launchValues, undefined);
  assert.equal(m.max_context, 262144); assert.equal(m.kv, 'nvfp4');
  calls = 0;
  await assert.rejects(planBasaltKvPlacement({ ...base, runCommand: async () => { calls++; return { stdout: JSON.stringify({ memory: museMemory() }) }; } }),
    { code: 'BASALT_MEMORY_INSUFFICIENT' });
  assert.equal(calls, 1, 'physical capacity failures are never retried');
});

test('GPU-release waiting is cancellable and never waits for unrelated applications', async () => {
  const reading = museMemory(); reading.cards[0].weights = 3 * GiB;
  const m = { ...model, architecture: 'museglimmer', max_context: 262144, kv: 'nvfp4' };
  const abort = new AbortController(); let calls = 0;
  const base = { model: m, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => { calls++; return { stdout: JSON.stringify({ memory: reading }) }; } };
  const pending = planBasaltKvPlacement({ ...base, options: { gpuReleasePending: true }, signal: abort.signal });
  setTimeout(() => abort.abort(), 25);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(planBasaltKvPlacement({ ...base, options: {} }), { code: 'BASALT_MEMORY_INSUFFICIENT' });
  assert.equal(calls, 1);
});

test('automatic KV-floor repair is rechecked once, retained for launch only, and never guessed from a generic OOM', async () => {
  const calls = [];
  const base = { model, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs };
  const plan = await planBasaltKvPlacement({ ...base, runCommand: async (_exe, args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ memory: memory(calls.length === 1
      ? { verdict: 'no', why: 'limit is --kv-pool 8191' } : { verdict: 'fits' }) }) };
  } });
  assert.deepEqual(plan.launchValues, { kv_pool: 8064 });
  assert.equal(value(calls[1], '--kv-pool'), '8064');
  for (const flag of ['--max-context', '--kv', '--max-running', '--prefill', '--spec']) assert.equal(value(calls[0], flag), value(calls[1], flag));
  let failedCalls = 0;
  await assert.rejects(planBasaltKvPlacement({ ...base, runCommand: async () => {
    failedCalls++; return { stdout: JSON.stringify({ memory: memory({ verdict: 'no', why: 'limit is --kv-pool 8191' }) }) };
  } }), error => error.kvFloorRetried === true);
  assert.equal(failedCalls, 2);
  assert.equal(model.kv_pool, undefined);
});

test('a refused native plan is not forgotten when an explicit streaming probe later times out', async () => {
  let calls = 0;
  await assert.rejects(planBasaltKvPlacement({ model, options: { kvPlacementMode: 'streaming' }, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => {
      if (++calls > 1) throw Error('streaming planner timed out');
      return { stdout: JSON.stringify({ memory: memory({ verdict: 'no', why: 'insufficient KV backing' }) }) };
    } }), { code: 'BASALT_MEMORY_INSUFFICIENT' });
  assert.equal(calls, 2);
});

const museMemory = (changes = {}) => ({ kv: 'nvfp4', context: 262144, verdict: 'no',
  why: 'museglimmer: out of device memory for 17003 MiB of weights, 72 MiB are free',
  cards: [{ device: 0, visible: 0, role: 'main', total: 8518369280, free: 76521472,
    weights: 17829414912, reserve: 618141440, workspace: 1173982208, runtime: 0, vision: 0,
    kv: { full: 1219286016 } }],
  host: { available: 8 * GiB, pinned: 0, ple: 0, pageable: 0 }, ...changes });

test('a successful planning command with verdict no is a real failure, distinguishing weights from context', async () => {
  const m = { ...model, architecture: 'museglimmer', max_context: 262144, kv: 'nvfp4' };
  let calls = 0;
  await assert.rejects(planBasaltKvPlacement({ model: m, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => { calls++; return { stdout: JSON.stringify({ memory: museMemory() }) }; } }), error => {
    assert.equal(error.code, 'BASALT_MEMORY_INSUFFICIENT');
    assert.equal(error.weightsExceedTotal, true);
    assert.match(error.message, /16\.60 GiB/);
    assert.match(error.message, /7\.93 GiB/);
    assert.match(error.message, /权重本身已超过.*仅降低上下文或把 KV 放入内存也无法解决/);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(m.max_context, 262144); assert.equal(m.kv, 'nvfp4');
});

test('other architectures receive native memory validation without Qwen streaming options', async () => {
  for (const architecture of ['museglimmer', 'gemma4', 'qwen35']) {
    const m = { ...model, architecture };
    const args = [];
    const result = await planBasaltKvPlacement({ model: m, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
      runCommand: async (_exe, words) => { args.push(words); return { stdout: JSON.stringify({ memory: memory({ verdict: 'fits' }) }) }; } });
    assert.equal(result.mode, 'native'); assert.equal(args.length, 1);
    assert.ok(!args[0].includes('--kv-resident')); assert.ok(!args[0].includes('--mmap-experts'));
  }
});

test('capacity diagnostics distinguish physical capacity, busy GPU and host RAM instead of calling all failures context errors', () => {
  const busy = museMemory(); busy.cards[0].weights = 4 * GiB;
  const error = nativeMemoryFailure(busy);
  assert.equal(error.weightsExceedTotal, false);
  assert.match(error.message, /释放其他 GPU 任务/);
  assert.doesNotMatch(error.message, /权重本身已超过/);
  const host = museMemory({ why: 'the experts need 20 GiB of RAM, 8 GiB available' });
  host.cards[0].weights = GiB; host.cards[0].free = 8 * GiB;
  const ram = nativeMemoryFailure(host);
  assert.match(ram.message, /内存或显存预算不足/); assert.match(ram.message, /20 GiB of RAM/);
  assert.doesNotMatch(ram.message, /模型显存预算不足/);
  assert.equal(nativeMemoryFailure(museMemory({ verdict: 'fits' })), null);
  assert.equal(nativeMemoryFailure(museMemory({ verdict: 'ram' })), null);
  assert.equal(nativeMemoryFailure(museMemory({ verdict: 'unknown' })), null);
});

test('refused Qwen plans are not swallowed by the planner fallback', async () => {
  await assert.rejects(planBasaltKvPlacement({ model, options: {}, executable: 'engine.exe', port: 18500, buildArgs: buildBasaltArgs,
    runCommand: async () => ({ stdout: JSON.stringify({ memory: memory({ verdict: 'no', why: 'not enough space' }) }) }) }), { code: 'BASALT_MEMORY_INSUFFICIENT' });
});

test('an infeasible Muse model stops before spawning, retaining context, precision, drafts and vision settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-muse-capacity-')), pack = join(root, 'muse.basalt');
  basaltFixture(pack, { architecture: 'museglimmer', context: 262144, vision: true });
  const selected = { id: 'muse', alias: 'muse-api', name: 'Muse', path: pack, engine: 'basalt', format: 'basalt',
    max_context: 262144, contextExplicit: true, kv: 'nvfp4', spec: 8, vision_default: true };
  const file = join(root, 'basalt-models.json');
  writeFileSync(file, JSON.stringify({ models: [selected], engine: pack, preferences: {} }));
  let spawned = false;
  const controller = createNativeControl({ directory: root,
    fetcher: async () => { throw Error('offline'); },
    runCommand: async (_exe, args) => args.includes('--help') || args.includes('--list-flags')
      ? { stdout: '' } : { stdout: JSON.stringify({ memory: museMemory() }) },
    spawnProcess: () => { spawned = true; throw Error('must not start an impossible load'); },
  });
  t.after(async () => { await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh();
  const job = controller.operation('load', { model: 'muse', context: 262144, vision: 'yes' });
  for (let n = 0; n < 100 && controller.state().jobs.find(item => item.id === job.id).state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const done = controller.state().jobs.find(item => item.id === job.id);
  assert.equal(done.state, 'error'); assert.match(done.error, /权重本身已超过/);
  assert.equal(spawned, false); assert.equal(controller.state().instances.length, 0);
  const persisted = JSON.parse(readFileSync(file)).models[0];
  for (const field of ['max_context', 'kv', 'spec', 'vision_default']) assert.equal(persisted[field], selected[field]);
});

test('preflight KV floor refusal is recovered once without a failed model process or changed context', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-kv-preflight-')), pack = join(root, 'qwen.basalt');
  basaltFixture(pack, { context: 1048576 });
  writeFileSync(join(root, 'basalt-models.json'), JSON.stringify({ models: [{ ...model, id: 'qwen', name: 'Qwen',
    path: pack, prefill: 8192, vision_default: false }], engine: pack, preferences: {} }));
  let child, launched, checks = 0, spawns = 0;
  const controller = createNativeControl({ directory: root,
    runCommand: async (_exe, args) => {
      if (args.includes('--help') || args.includes('--list-flags')) return { stdout: '' };
      checks++;
      return { stdout: JSON.stringify({ memory: memory(checks === 1
        ? { verdict: 'no', why: '--kv-pool 16384 is too large; limit is --kv-pool 3816' }
        : { verdict: 'fits' }) }) };
    },
    fetcher: async () => {
      if (!launched) throw Error('not started');
      return Response.json({ engine: { model: value(launched, '--alias'), max_context: 1048576, version: '0.11.0' }, live: { state: 'idle' }, requests: [] });
    },
    spawnProcess: (_exe, args) => { spawns++; launched = args; child = new EventEmitter(); child.exitCode = null; return child; },
  });
  t.after(async () => { if (child) child.exitCode = 0; await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh();
  const job = controller.operation('load', { model: 'qwen', context: 1048576, vision: 'no' });
  for (let n = 0; n < 200 && controller.state().jobs.find(item => item.id === job.id).state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const done = controller.state().jobs.find(item => item.id === job.id);
  assert.equal(done.state, 'done', done.error); assert.equal(checks, 2); assert.equal(spawns, 1);
  assert.equal(value(launched, '--kv-pool'), '3712'); assert.equal(value(launched, '--max-context'), '1048576');
  assert.equal(value(launched, '--prefill'), '8192'); assert.equal(value(launched, '--kv'), 'int8');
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

test('explicit placements and tuning comparisons retain their settings', async () => {
  let calls = 0;
  const base = { model, options: {}, executable: 'engine.exe', port: 18000, buildArgs: buildBasaltArgs, runCommand: async () => { calls++; throw Error('unexpected'); } };
  for (const next of [{ model: { ...model, kv_resident: 32768 } }, { options: { persist: false } }, { model: { ...model, gpu: '0,1' } }, { model: { ...model, extra_args: '--kv-resident 65536' } }]) {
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
    runCommand: async (_file, _args, { signal }) => {
      if (_args.includes('--help') || _args.includes('--list-flags')) return { stdout: '' };
      started(); return new Promise((_resolve, reject) => {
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
