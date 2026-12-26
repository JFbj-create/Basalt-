import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { createNativeControl, buildBasaltArgs } from '../server/basalt-control.mjs';
import { buildProfile } from '../server/agent/profile.mjs';
import { createAgentBridge } from '../server/agent/agent-bridge.mjs';
import { resolveHarness } from '../server/agent/harness-runtime.mjs';
import { startScriptedWorker } from './helpers/scripted-worker.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';

const response = data => new Response(JSON.stringify(data));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
async function fixture(t, context = 65536, deferCleanup = false) {
  const root = mkdtempSync(join(tmpdir(), 'basalt-context-state-'));
  if (!deferCleanup) t.after(() => rmSync(root, { recursive: true, force: true }));
  const pack = join(root, 'fixture.basalt'), exe = join(root, 'basalt.exe'), directory = join(root, 'profile');
  basaltFixture(pack, { context, vision: true }); writeFileSync(exe, 'fixture'); mkdirSync(directory);
  const portServer = createServer(); await new Promise(r => portServer.listen(0, '127.0.0.1', r));
  const port = portServer.address().port; await new Promise(r => portServer.close(r));
  const file = join(directory, 'basalt-models.json');
  const model = { id: 'basalt-fixture', alias: 'basalt-fixture-api', name: 'Qwen4 Basalt fixture', path: pack, engine: 'basalt', format: 'basalt', metadataVersion: 2, max_context: context, port };
  writeFileSync(file, JSON.stringify({ models: [model], engine: exe, preferences: { modelPort: port } }));
  return { root, directory, file, model };
}

test('zero runtime capacity never overwrites the selected context; polling, smaller real capacity and restart remain valid', async t => {
  const { directory, file, model } = await fixture(t);
  let spawned = false, rawContext = 0, actualArgs, child;
  const fetcher = async () => {
    if (!spawned) throw new Error('not started');
    return response({ engine: { model: model.alias, max_context: rawContext, version: '0.9.0' }, live: { state: 'idle' }, requests: [] });
  };
  const control = createNativeControl({ directory, fetcher, spawnProcess: (_, args) => {
    actualArgs = args; spawned = true; child = new EventEmitter(); child.exitCode = null; return child;
  } });
  t.after(async () => { if (child) child.exitCode = 0; await control.close(); });
  await control.refresh(); control.operation('load', { model: model.id, context: 131072, vision: 'no' });
  for (let n = 0; n < 300 && control.state().jobs.at(-1)?.state === 'running'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(control.state().jobs.at(-1).state, 'done', control.state().jobs.at(-1).error);
  assert.equal(actualArgs[actualArgs.indexOf('--max-context') + 1], '131072');
  assert.equal(control.readyInstances()[0].context, 131072);
  assert.equal(control.models()[0].max_context, 131072);
  assert.equal(read(file).models[0].max_context, 131072);
  assert.equal(control.state().engineState.engines.find(e => e.id === 'basalt').version, '0.9.0');
  await control.poll(); assert.equal(control.readyInstances()[0].metrics.engine.max_context, 131072);
  rawContext = 65536; await control.poll(); assert.equal(control.readyInstances()[0].context, 65536);
  rawContext = 0; await control.poll(); assert.equal(control.readyInstances()[0].context, 65536);
  assert.equal(read(file).models[0].max_context, 131072, 'real running capacity does not replace the saved user choice');
  child.exitCode = 0; await control.close();
  const restarted = createNativeControl({ directory, fetcher });
  t.after(() => restarted.close());
  await restarted.refresh();
  assert.equal(restarted.models()[0].max_context, 131072);
  assert.equal(restarted.readyInstances()[0].context, 131072, 'attaching to a zero-reporting dynamic engine retains the configured limit');
});

test('an already saved zero is repaired on startup and persists across a second restart', async t => {
  const { directory, file } = await fixture(t, 0);
  for (let n = 0; n < 2; n++) {
    const control = createNativeControl({ directory, fetcher: async () => { throw new Error('offline'); } });
    await control.refresh();
    assert.equal(control.models()[0].max_context, 131072);
    assert.equal(control.state().installed.models[0].context, 131072);
    assert.equal(read(file).models[0].max_context, 131072);
    await control.close();
  }
});

test('a normal load retries an engine-reported smaller KV floor once without changing selected context or precision', async t => {
  const { directory, file, model } = await fixture(t, 131072);
  const launches = []; let child;
  const control = createNativeControl({ directory, spawnProcess: (_exe, args, options) => {
    launches.push(args); child = new EventEmitter(); child.exitCode = launches.length === 1 ? 1 : null;
    if (launches.length === 1) appendFileSync(options.stdio[1], '--kv-pool 16384 needs 164 MiB of KV; limit is --kv-pool 3816');
    return child;
  }, fetcher: async () => {
    if (launches.length < 2) throw new Error('not started');
    return response({ engine: { model: model.alias, max_context: 131072, version: '0.11.0' }, live: { state: 'idle' }, requests: [] });
  } });
  t.after(async () => { if (child) child.exitCode = 0; await control.close(); });
  await control.refresh(); control.operation('load', { model: model.id, context: 131072, vision: 'no', values: { kv: 'int8' } });
  for (let n = 0; n < 300 && control.state().jobs.at(-1)?.state === 'running'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(control.state().jobs.at(-1).state, 'done', control.state().jobs.at(-1).error);
  assert.equal(launches.length, 2);
  assert.equal(launches[1][launches[1].indexOf('--kv-pool') + 1], '3712');
  assert.equal(launches[1][launches[1].indexOf('--max-context') + 1], '131072');
  assert.equal(launches[1][launches[1].indexOf('--kv') + 1], 'int8');
  assert.equal(read(file).models[0].kv_pool, 3712);
});

test('HTTP 200 during weight loading never means ready and a logged floor refusal triggers recovery before wrapper exit', async t => {
  const { directory, file, model } = await fixture(t, 65536);
  let child, logFile, healthCalls = 0; const launches = [];
  const control = createNativeControl({ directory, spawnProcess: (_exe, args) => {
    launches.push(args);
    // The controller owns its log descriptor; keep the actual path for writes
    // after the spawn callback returns and that descriptor is closed.
    const logName = readdirSync(directory).find(name => name.startsWith('basalt-') && name.endsWith('.log') && statSync(join(directory, name)).size === 0);
    logFile = join(directory, logName);
    child = new EventEmitter(); child.exitCode = null; return child;
  }, fetcher: async url => {
    if (!launches.length) throw new Error('not started');
    if (url.endsWith('/health')) {
      if (launches.length === 1) {
        healthCalls++;
        if (healthCalls === 2) { appendFileSync(logFile, '[server] error: fixture did not load: --kv-pool 16384 needs 164 MiB of KV; limit is --kv-pool 3816\n'); child.exitCode = 0; }
        return response({ status: 'ok', loaded: false, loading: true });
      }
      return response({ status: 'ok', loaded: true, loading: false });
    }
    return response({ engine: { model: model.alias, max_context: 65536, version: '0.11.0' }, live: { state: launches.length === 1 ? 'loading' : 'idle' }, requests: [] });
  } });
  t.after(async () => { if (child) child.exitCode = 0; await control.close(); });
  await control.refresh(); control.operation('load', { model: model.id, context: 65536, vision: 'yes' });
  for (let n = 0; n < 600 && control.state().jobs.at(-1)?.state === 'running'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(control.state().jobs.at(-1).state, 'done', control.state().jobs.at(-1).error);
  assert.equal(launches.length, 2, 'the first HTTP 200 cannot prematurely complete the load');
  assert.equal(launches[1][launches[1].indexOf('--kv-pool') + 1], '3712');
  assert.equal(launches[1][launches[1].indexOf('--prefill') + 1], launches[0][launches[0].indexOf('--prefill') + 1], 'capacity recovery must retain the original prefill batch');
  assert.equal(read(file).models[0].max_context, 65536);
});

test('an old 32K tuning cannot override the saved 1M context when loading without explicit arguments', async t => {
  const { directory, file, model } = await fixture(t, 1048576);
  const saved = read(file);
  saved.models[0].contextExplicit = true;
  saved.models[0].autotune = { basalt: { context: 32768, values: { prefill: 1024 } } };
  writeFileSync(file, JSON.stringify(saved));
  let spawned = false, child, actualArgs;
  const control = createNativeControl({ directory, fetcher: async () => {
    if (!spawned) throw new Error('not started');
    return response({ engine: { model: model.alias, max_context: 1048576, version: '0.9.0' }, live: { state: 'idle' }, requests: [] });
  }, spawnProcess: (_exe, args) => {
    spawned = true; actualArgs = args; child = new EventEmitter(); child.exitCode = null; return child;
  } });
  t.after(async () => { if (child) child.exitCode = 0; await control.close(); });
  await control.refresh(); control.operation('load', { model: model.id, vision: 'no' });
  for (let n = 0; n < 300 && control.state().jobs.at(-1).state === 'running'; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(control.state().jobs.at(-1).state, 'done', control.state().jobs.at(-1).error);
  assert.equal(actualArgs[actualArgs.indexOf('--max-context') + 1], '1048576');
  assert.equal(actualArgs[actualArgs.indexOf('--prefill') + 1], '1024', 'other tuned options still apply');
  assert.equal(control.readyInstances()[0].requestedContext, 1048576);
  assert.equal(read(file).models[0].max_context, 1048576);
});

test('a stale local zero cannot generate an unavailable Harness model route', () => {
  const profile = buildProfile({ local: [{ id: 'i', label: 'Basalt', modelId: 'basalt-fixture', baseUrl: 'http://127.0.0.1:1/v1', context: 0 }], connections: [] });
  assert.equal(profile.routes[0].contextWindow, 32768);
  assert.match(profile.patch, /"contextWindow": 32768/);
  assert.doesNotMatch(profile.patch, /"contextWindow": 0/);
});

test('legacy Basalt tuning is visible, keeps the selected context, and manual edits preserve other effective values', async t => {
  const { directory, file, model } = await fixture(t, 1048576);
  const profile = read(file);
  profile.models[0].autotune = { basalt: { context: 32768, values: { max_context: 32768, prefill: 1024, spec: 16, resident_budget_gib: 20 } } };
  writeFileSync(file, JSON.stringify(profile));
  const control = createNativeControl({ directory, fetcher: async () => { throw new Error('offline'); } });
  t.after(() => control.close()); await control.refresh();
  const base = control.settings(model.id).values;
  assert.equal(base.max_context, 1048576);
  assert.equal(base.prefill, 1024); assert.equal(base.spec, 16);
  control.save(model.id, { values: { ...base, spec: 4 }, base });
  assert.equal(control.models()[0].autotune?.basalt, undefined);
  const after = control.settings(model.id).values;
  assert.equal(after.max_context, 1048576); assert.equal(after.spec, 4);
  assert.equal(after.prefill, 1024); assert.equal(after.resident_budget_gib, 20);
  const args = buildBasaltArgs(control.models()[0], { context: 1048576 }, 18500);
  assert.equal(args[args.indexOf('--spec') + 1], '4');
  assert.equal(args[args.indexOf('--prefill') + 1], '1024');
  control.save(model.id, { values: { prefill: 'auto' } });
  assert.equal(control.settings(model.id).values.prefill, 'auto');
  control.save(model.id, { values: { prefill: '2048' } });
  assert.equal(control.settings(model.id).values.prefill, 2048);
  for (const prefill of ['garbage', -1, 12.5, 1048577]) assert.throws(() => control.save(model.id, { values: { prefill } }), /预填充批量/);
});

test('a repaired Basalt model chats, switches away and back, and chats again in the real Harness', {
  timeout: 60000,
  skip: !process.env.STRATA_HARNESS_DIR || !resolveHarness().ok ? 'Set STRATA_HARNESS_DIR to the packaged Harness' : false,
}, async t => {
  const { root, directory, model } = await fixture(t, 0, true);
  let worker, bridge;
  const control = createNativeControl({ directory, fetcher: async () => response({
    engine: { model: model.alias, max_context: 0, version: '0.9.0' }, live: { state: 'idle' }, requests: [],
  }) });
  t.after(async () => {
    await bridge?.close(); await worker?.close(); await control.close();
    rmSync(root, { recursive: true, force: true });
  });
  await control.refresh();
  worker = await startScriptedWorker({ model: model.alias, chunkDelayMs: 1 });
  const instanceId = control.readyInstances()[0].id;
  bridge = createAgentBridge({ dataDir: join(root, 'agent-test'), env: process.env,
    localInstances: () => [
      ...control.readyInstances().map(i => ({ id: i.id, label: i.label, modelId: i.apiModelId, arch: i.arch,
        baseUrl: worker.url, context: i.metrics.engine.max_context, slots: 1 })),
      { id: 'other', label: 'Other model', modelId: 'other-model', baseUrl: worker.url, context: 65536 },
    ], connections: () => [], startTimeoutMs: 90000 });
  for (const [id, word] of [[instanceId, 'first'], ['other', 'switched'], [instanceId, 'returned']]) {
    const frames = [];
    await bridge.runTurn({ chatId: 'basalt-switch', choice: { instanceId: id }, message: `SCRIPT:echo ${word}`,
      workspacePath: root, mode: 'plan', onFrame: frame => frames.push(frame) });
    assert.equal(frames.at(-1)?.type, 'done', JSON.stringify(frames.at(-1)));
    assert.ok(frames.some(f => f.type === 'delta' && f.text?.includes(word)));
    assert.ok(!frames.some(f => f.type === 'error'));
  }
  assert.ok(worker.requests.some(r => r.model === model.alias));
  assert.ok(worker.requests.some(r => r.model === 'other-model'));
});
