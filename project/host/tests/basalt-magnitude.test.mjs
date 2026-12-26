import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createMagnitudeManager, magnitudeEndpoint, magnitudeModels, magnitudeOwnsListener,
  parseMagnitudeJson, selectMagnitudeModel, MAGNITUDE_ENDPOINT,
} from '../server/basalt-magnitude.mjs';

const ID = 'local:qwen-q4_k_m:012345abcdef', OTHER = 'hf:owner/repo/model-Q8_0.gguf';
const row = (id = ID, state = 'Unloaded', context = 4096) => ({
  modelId: id, origin: { _tag: 'Found', source: { _tag: 'Folder', path: 'D:/models' } },
  presentation: { displayName: 'Same display name' }, contextChoice: { _tag: 'Auto' },
  acquisitionState: { _tag: 'External', installation: { installedBytes: 1024 }, residencyState: {
    _tag: state, ...(state === 'Ready' ? { allocation: { contextWindowTokens: context } } : {}),
    ...(state === 'Failed' ? { failure: { message: 'not enough memory' } } : {}),
    ...(state === 'Stopped' ? { reason: 'replacement' } : {}),
  } },
});
const catalog = (models = [row()], extra = {}) => ({
  initializing: false, preparation: { discovery: { complete: true } },
  models, unsupported: [], hidden: [], warnings: [], ...extra,
});

function fixture(t, options = {}) {
  const child = new EventEmitter();
  Object.assign(child, { pid: 4242, exitCode: null, signalCode: null, killed: false });
  const started = new Date().toISOString(), processes = [{ pid: child.pid, parentPid: 123, started }];
  const calls = [], spawns = [], fetches = [], envs = [];
  let spawned = false, stopped = false, loading = false, polls = 0, snapshots = 0, kills = 0;
  child.kill = () => { kills++; child.killed = true; child.exitCode = 0; child.emit('exit', 0); return true; };
  const hooks = { document: null, duringCommand: null, snapshot: null, apiIds: [ID], readyAfter: 1, state: 'Ready' };
  const manager = createMagnitudeManager({
    platform: 'win32', executable: 'C:\\Magnitude\\magnitude.exe', pollMs: 1,
    env: { PATH: 'test-path', MAGNITUDE_DEV_DATA_DIR: 'external-profile', magnitude_port: '9999' },
    resolveCli: async () => 'C:\\Magnitude\\magnitude.exe',
    spawnProcess: (exe, args, opts) => { spawned = true; spawns.push({ exe, args, opts }); return child; },
    inspectProcesses: async ({ signal }) => {
      signal.throwIfAborted(); snapshots++;
      return hooks.snapshot ? hooks.snapshot({ spawned, snapshots, processes }) : { listeners: spawned ? [child.pid] : [], processes };
    },
    runCommand: async (exe, args, opts) => {
      opts.signal.throwIfAborted(); calls.push(args); envs.push(opts.env);
      if (hooks.duringCommand) { const override = await hooks.duringCommand(args, opts); if (override !== undefined) return override; }
      let value;
      if (args[1] === 'list') {
        const state = stopped ? 'Stopped' : loading ? (++polls >= hooks.readyAfter ? hooks.state : 'Loading') : 'Unloaded';
        value = hooks.document ? hooks.document({ loading, stopped, polls, state }) : catalog([row(ID, state)]);
      } else if (args[1] === 'folders') value = { path: args[3] };
      else if (args[1] === 'context') value = { modelId: args[2], context: args[3] === 'auto' ? { _tag: 'Auto' } : { _tag: 'Fixed', tokens: Number(args[3]) } };
      else if (args[1] === 'load') { loading = true; stopped = false; value = { modelId: args[2] }; }
      else if (args[1] === 'stop') { stopped = true; loading = false; value = { modelId: args[2], stopped: true }; }
      else throw new Error(`Unexpected command: ${args}`);
      return { stdout: JSON.stringify(value), stderr: '' };
    },
    fetcher: async (url, opts) => { fetches.push({ url, opts }); return new Response(JSON.stringify({ data: hooks.apiIds.map(id => ({ id })) })); },
    ...options,
  });
  t.after(() => manager.close());
  return { manager, child, hooks, calls, spawns, fetches, envs, get kills() { return kills; } };
}

test('only local default endpoint without auth, URL suffixes or redirects is eligible', () => {
  for (const endpoint of ['http://127.0.0.1:4141', 'http://localhost:4141/', 'http://[::1]:4141']) assert.equal(magnitudeEndpoint({ endpoint }), MAGNITUDE_ENDPOINT);
  for (const endpoint of ['http://127.0.0.1:4142', 'https://localhost:4141', 'http://example.com:4141', 'http://127.0.0.2:4141', 'http://user@localhost:4141', 'http://localhost:4141/v1', 'http://localhost:4141/?x=1', 'http://localhost:4141/#x']) {
    assert.throws(() => magnitudeEndpoint({ endpoint }), { code: 'MAGNITUDE_ENDPOINT' });
  }
  assert.throws(() => magnitudeEndpoint({ apiKey: 'secret' }), { code: 'MAGNITUDE_ENDPOINT' });
});

test('actual CLI JSON documents have no envelope, Option wrappers, or text prefixes', () => {
  assert.equal(parseMagnitudeJson('\ufeff{ "modelId": "test" }\n').modelId, 'test');
  for (const value of ['[]', 'null', 'hello\n{}', '{}\n{}']) assert.throws(() => parseMagnitudeJson(value), { code: 'MAGNITUDE_SCHEMA' });
  assert.throws(() => parseMagnitudeJson('{"error":{"message":"No service","code":"NoServiceRunning"}}'), { code: 'MAGNITUDE_CLI', cliCode: 'NoServiceRunning' });
  assert.throws(() => magnitudeModels({ data: [{ id: ID }] }), { code: 'MAGNITUDE_SCHEMA' });
  assert.throws(() => magnitudeModels(catalog([row(), row()])), { code: 'MAGNITUDE_SCHEMA' });
});

test('selection uses the full canonical ID, never sole result, labels, aliases, or folder paths', () => {
  const doc = catalog([row(), row(OTHER)]);
  assert.equal(selectMagnitudeModel(doc, OTHER).modelId, OTHER);
  for (const value of [undefined, 'Same display name', 'qwen-q4_k_m', 'D:/models', 'local:qwen-q4_k_m:012345abcdee']) {
    assert.throws(() => selectMagnitudeModel(catalog(), value));
  }
  assert.throws(() => selectMagnitudeModel(catalog([], { hidden: [row()] }), ID), { code: 'MAGNITUDE_HIDDEN_MODEL' });
  assert.throws(() => selectMagnitudeModel(catalog([], { unsupported: [{ modelId: ID, detail: 'unsupported architecture' }] }), ID), { code: 'MAGNITUDE_UNSUPPORTED_MODEL' });
});

test('ownership requires every listener to descend from live root with matching creation time', () => {
  const root = { pid: 10, parentPid: 1, started: '2026-01-01T00:00:00Z' };
  const leaf = { pid: 11, parentPid: 10, started: '2026-01-01T00:00:01Z' };
  const snapshot = { listeners: [11], processes: [root, leaf] };
  assert.equal(magnitudeOwnsListener(snapshot, 10, root.started), true);
  assert.equal(magnitudeOwnsListener(snapshot, 10, leaf.started), false);
  assert.equal(magnitudeOwnsListener({ ...snapshot, listeners: [11, 99] }, 10), false);
  assert.equal(magnitudeOwnsListener({ ...snapshot, listeners: [] }, 10), false);
  assert.equal(magnitudeOwnsListener({ ...snapshot, processes: [{ ...root, started: '2026-01-02T00:00:00Z' }, leaf] }, 10), false);
  assert.equal(magnitudeOwnsListener({ listeners: [11], processes: [{ ...leaf, parentPid: 11 }] }, 10), false);
});

test('occupied 4141 never starts CLI, sends commands, attaches or kills anything', async t => {
  const f = fixture(t, { inspectProcesses: async () => ({ listeners: [999], processes: [] }) });
  await assert.rejects(f.manager.prepare({ modelId: ID }), { code: 'MAGNITUDE_PORT_IN_USE' });
  await f.manager.close();
  assert.equal(f.spawns.length, 0); assert.equal(f.calls.length, 0); assert.equal(f.kills, 0);
});

test('missing CLI and unsupported platform never spawn', async t => {
  const f = fixture(t, { resolveCli: async () => { throw Object.assign(new Error('missing'), { code: 'MAGNITUDE_CLI_MISSING' }); } });
  await assert.rejects(f.manager.prepare(), { code: 'MAGNITUDE_CLI_MISSING' });
  assert.equal(f.spawns.length, 0);
  const linux = fixture(t, { platform: 'linux' });
  await assert.rejects(linux.manager.prepare(), { code: 'MAGNITUDE_PLATFORM' });
  assert.equal(linux.spawns.length, 0);
});

test('prepare scans chosen GGUF parent but requires official ID even for a sole model', async t => {
  const f = fixture(t), folder = await mkdtemp(join(tmpdir(), 'basalt-magnitude-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'model with spaces & punctuation.gguf');
  await writeFile(path, 'fixture, GGUF content is parsed only by official CLI');
  const prepared = await f.manager.prepare({ model: { path }, config: { serviceModel: OTHER } });
  assert.equal(prepared.requiresModelSelection, true); assert.equal(prepared.config.serviceModel, '');
  assert.equal(prepared.models[0].modelId, ID);
  assert.match(prepared.limitation, /无法.*精确/);
  assert.deepEqual(f.calls.find(args => args[1] === 'folders'), ['models', 'folders', 'add', folder, '--json']);
  await assert.rejects(f.manager.load(prepared), { code: 'MAGNITUDE_MODEL_SELECTION_REQUIRED' });
  assert.ok(!f.calls.some(args => args[1] === 'load'));
});

test('prepare waits for completed discovery, validates exact ID and returns config.serviceModel', async t => {
  const f = fixture(t);
  let lists = 0;
  f.hooks.document = () => ++lists < 3 ? catalog([], { initializing: lists === 1, preparation: { discovery: { complete: false } } }) : catalog();
  const p = await f.manager.prepare({ modelId: ID });
  assert.equal(p.requiresModelSelection, false); assert.equal(p.config.serviceModel, ID); assert.ok(lists >= 3);
  assert.deepEqual(f.spawns[0].args, ['serve']); assert.equal(f.spawns.length, 1);
  const spawnEnv = f.spawns[0].opts.env;
  assert.ok(spawnEnv.MAGNITUDE_DESKTOP_STATE_DIR.includes('basalt-magnitude-'));
  assert.equal(spawnEnv.MAGNITUDE_DEV_DATA_DIR, undefined); assert.equal(spawnEnv.magnitude_port, undefined);
  assert.ok(f.envs.every(env => env === spawnEnv)); assert.equal(f.spawns[0].opts.shell, false);
});

test('load waits beyond ACK, checks Ready and API exact ID, unload names only the owned model', async t => {
  const f = fixture(t); f.hooks.readyAfter = 4;
  const p = await f.manager.prepare({ config: { serviceModel: ID, endpoint: 'http://localhost:4141' } });
  const linked = await f.manager.load(p, { context: 4096 });
  assert.equal(linked.apiModelId, ID); assert.equal(linked.config.serviceModel, ID);
  assert.equal(linked.context, 4096); assert.equal(linked.contextVerified, true);
  assert.equal(linked.magnitudeManaged, true); assert.equal(linked.external, false);
  assert.equal(f.fetches[0].url, MAGNITUDE_ENDPOINT + '/v1/models'); assert.equal(f.fetches[0].opts.redirect, 'error');
  assert.deepEqual(f.calls.find(args => args[1] === 'context'), ['models', 'context', ID, '4096', '--json']);
  assert.ok(f.calls.filter(args => args[1] === 'list').length >= 5);
  assert.equal((await f.manager.unload(ID)).owned, true);
  assert.deepEqual(f.calls.find(args => args[1] === 'stop'), ['models', 'stop', ID, '--json']);
  const before = f.calls.length;
  assert.equal((await f.manager.unload(OTHER)).owned, false); assert.equal(f.calls.length, before);
  await f.manager.close(); assert.equal(f.kills, 1);
});

test('mutable prepared/config fields cannot redirect load to another identity', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  p.modelId = OTHER; p.config.serviceModel = OTHER; p.config.endpoint = 'http://example.com';
  const linked = await f.manager.load(p);
  assert.equal(linked.apiModelId, ID); assert.equal(linked.config.serviceModel, ID);
  await assert.rejects(f.manager.load({ modelId: ID }), { code: 'MAGNITUDE_MODEL_SELECTION_REQUIRED' });
});

test('resumed or externally requested models are never claimed or replaced', async t => {
  const f = fixture(t);
  f.hooks.document = () => catalog([row(ID, 'Ready')]);
  const p = await f.manager.prepare({ modelId: ID });
  await assert.rejects(f.manager.load(p), { code: 'MAGNITUDE_MODEL_IN_USE' });
  await f.manager.close();
  assert.ok(f.calls.every(args => args[1] === 'list'));
});

test('load failure, context mismatch and API mismatch roll back only explicitly requested ID', async t => {
  for (const scenario of ['failed', 'context', 'api', 'ack']) {
    const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
    let code;
    if (scenario === 'failed') { f.hooks.state = 'Failed'; code = 'MAGNITUDE_LOAD_FAILED'; }
    if (scenario === 'context') code = 'MAGNITUDE_CONTEXT_MISMATCH';
    if (scenario === 'api') { f.hooks.apiIds = [OTHER]; code = 'MAGNITUDE_API_MODEL_MISMATCH'; }
    if (scenario === 'ack') { f.hooks.duringCommand = args => args[1] === 'load' ? { stdout: JSON.stringify({ modelId: OTHER }) } : undefined; code = 'MAGNITUDE_SCHEMA'; }
    await assert.rejects(f.manager.load(p, { context: scenario === 'context' ? 8192 : 4096 }), { code });
    assert.ok(f.calls.some(args => args[1] === 'stop' && args[2] === ID));
    assert.ok(!f.calls.some(args => args[1] === 'stop' && args[2] === OTHER));
  }
});

test('ownership loss suppresses every subsequent CLI mutation including rollback/close', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  await f.manager.load(p);
  const before = f.calls.length;
  f.hooks.snapshot = ({ processes }) => ({ listeners: [999], processes });
  await assert.rejects(f.manager.unload(ID), { code: 'MAGNITUDE_OWNERSHIP' });
  const result = await f.manager.close();
  assert.equal(f.calls.length, before); assert.ok(result.errors.length); assert.equal(f.kills, 1);
});

test('startup port race kills only our waiting child, never the foreign listener', async t => {
  const f = fixture(t);
  f.hooks.snapshot = ({ spawned, processes }) => ({ listeners: spawned ? [999] : [], processes });
  await assert.rejects(f.manager.prepare({ modelId: ID }), { code: 'MAGNITUDE_OWNERSHIP' });
  assert.equal(f.calls.length, 0); assert.equal(f.kills, 1);
});

test('load cancellation after ACK issues named stop with fresh cleanup signal', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID }), cancel = new AbortController();
  f.hooks.readyAfter = Infinity;
  f.hooks.duringCommand = args => { if (args[1] === 'load') queueMicrotask(() => cancel.abort(new Error('user cancelled'))); };
  await assert.rejects(f.manager.load(p, { signal: cancel.signal }), /user cancelled/);
  // The public cancellation is immediate; the serialized tail includes rollback.
  await f.manager.unload(ID);
  assert.ok(f.calls.some(args => args[1] === 'stop' && args[2] === ID));
});

test('timeout cancels pending load and queue deadline never dispatches a stale prepare', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  f.hooks.readyAfter = Infinity;
  const loading = assert.rejects(f.manager.load(p, { timeoutMs: 50 }), { code: 'MAGNITUDE_TIMEOUT' });
  const queued = assert.rejects(f.manager.prepare({ modelId: OTHER, timeoutMs: 5 }), { code: 'MAGNITUDE_TIMEOUT' });
  await Promise.all([loading, queued]);
  await f.manager.unload(ID);
  assert.ok(!f.calls.some(args => args.includes(OTHER)));
});

test('close aborts an active load, stops only its model and terminates only direct child once', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  f.hooks.readyAfter = Infinity;
  const loading = assert.rejects(f.manager.load(p), { code: 'MAGNITUDE_CLOSED' });
  while (!f.calls.some(args => args[1] === 'load')) await delay(1);
  const closing = f.manager.close(); assert.equal(f.manager.close(), closing);
  await loading; await closing;
  assert.equal(f.kills, 1);
  assert.ok(f.calls.filter(args => args[1] === 'stop').every(args => args[2] === ID));
  await assert.rejects(f.manager.prepare({ modelId: ID }), { code: 'MAGNITUDE_CLOSED' });
});

test('CLI stderr JSON is surfaced with its real error code', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  f.hooks.duringCommand = args => { if (args[1] === 'context') throw Object.assign(new Error('exit 1'), { stderr: JSON.stringify({ error: { message: 'context does not fit', code: 'ModelCommandError' } }) }); };
  await assert.rejects(f.manager.load(p), { code: 'MAGNITUDE_CLI', cliCode: 'ModelCommandError', message: 'context does not fit' });
});

test('startup cancellation kills only our child and a dead serve is never adopted', async t => {
  const f = fixture(t), cancel = new AbortController();
  f.hooks.snapshot = ({ spawned, processes }) => {
    if (spawned) cancel.abort(new Error('cancel startup'));
    return { listeners: [], processes };
  };
  await assert.rejects(f.manager.prepare({ modelId: ID, signal: cancel.signal }), /cancel startup/);
  await f.manager.close();
  assert.equal(f.kills, 1); assert.equal(f.calls.length, 0);
  const exited = fixture(t);
  const p = await exited.manager.prepare({ modelId: ID });
  exited.child.exitCode = 75;
  await assert.rejects(exited.manager.load(p), { code: 'MAGNITUDE_SERVE_EXIT' });
  await exited.manager.close(); assert.equal(exited.kills, 0);
});

test('adapter sends only official lifecycle/context commands, with no KV or streaming override', async t => {
  const f = fixture(t), p = await f.manager.prepare({ modelId: ID });
  await f.manager.load(p);
  await f.manager.unload(ID);
  assert.ok(f.calls.every(args => args[0] === 'models' && ['list', 'context', 'load', 'stop'].includes(args[1]) && args.at(-1) === '--json'));
  assert.ok(f.calls.every(args => args.every(arg => !/kv|streaming|elastic|gpu|memory|download|pull/i.test(arg))));
  assert.deepEqual(f.spawns[0].args, ['serve']);
});

test('production Windows inspector can read port/process ownership without starting any service', { skip: process.platform !== 'win32' }, async t => {
  let spawned = false;
  const manager = createMagnitudeManager({
    resolveCli: async () => { throw Object.assign(new Error('read-only inspection finished'), { code: 'INSPECTION_FINISHED' }); },
    spawnProcess: () => { spawned = true; throw new Error('must never start a service'); },
  });
  t.after(() => manager.close());
  await assert.rejects(manager.prepare({ timeoutMs: 60000 }), error => ['INSPECTION_FINISHED', 'MAGNITUDE_PORT_IN_USE'].includes(error.code));
  assert.equal(spawned, false);
});
