import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';

delete process.env.BASALT_CONFIG;
delete process.env.BASALT_ATTACH_PORT;
const ID = 'local:fixture:123456789abc';
const OTHER = 'local:other:abcdef123456';
const items = [{ modelId: ID, presentation: { displayName: 'Official model' }, acquisitionState: { _tag: 'Available' } }];
const json = body => new Response(JSON.stringify(body));
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < end, 'timed out waiting for control'); await tick(); }
}
async function job(control, args) {
  const created = control.operation('load', args);
  await until(() => control.state().jobs.find(j => j.id === created.id)?.state !== 'running');
  return control.state().jobs.find(j => j.id === created.id);
}
async function fixture(t, hooks = {}) {
  const root = mkdtempSync(join(tmpdir(), 'basalt-magnitude-integration-'));
  const calls = [], factoryOptions = [], prepared = [], http = [];
  const linked = p => ({ baseUrl: 'http://127.0.0.1:4141', port: 4141, apiModelId: p.modelId, key: '',
    serviceConnection: true, external: false, magnitudeManaged: true, context: 8192, contextVerified: true,
    config: { ...p.config, serviceModel: p.modelId, apiKey: 'must-not-leak' } });
  const manager = {
    async prepare(options) {
      calls.push(['prepare', options]);
      hooks.beforePrepare?.(options);
      if (hooks.prepare) return hooks.prepare(options);
      const id = options.modelId ?? options.model.magnitudeModelId ?? '';
      if (id && !items.some(item => item.modelId === id)) throw Object.assign(new Error(`Magnitude 未列出精确模型 ID：${id}`), { code: 'MAGNITUDE_MODEL_NOT_FOUND', models: items });
      const value = { config: { ...options.config, serviceModel: id }, modelId: id || null, models: items,
        requiresModelSelection: !id, limitation: '官方 JSON 缺少文件路径，请明确选择完整 ID。', warnings: ['fixture warning'] };
      prepared.push(value); return value;
    },
    async load(value, options) {
      calls.push(['load', value, options]);
      assert.ok(prepared.includes(value), 'load must receive the original prepare object');
      return hooks.load ? hooks.load(value, options, linked(value)) : linked(value);
    },
    async unload(id) { calls.push(['unload', id]); if (hooks.unload) return hooks.unload(id); return { owned: true, stopped: true }; },
    async close() { calls.push(['close']); return hooks.close ? hooks.close() : { errors: [] }; },
  };
  const directory = join(root, 'profile');
  const fetcher = async (url, options) => {
    http.push({ url, options });
    if (hooks.fetcher) return hooks.fetcher(url, options);
    return json({ data: [{ id: ID }, { id: 'external-model', max_model_len: 16384 }] });
  };
  const control = createNativeControl({ directory, fetcher,
    spawnProcess() { assert.fail('control must never spawn/kill Magnitude or external services'); },
    runCommand() { assert.fail('control must never invoke CLI outside the manager'); },
    magnitudeManagerFactory(options) { factoryOptions.push(options); return manager; },
  });
  t.after(async () => { await control.close(); rmSync(root, { recursive: true, force: true }); });
  await control.refresh();
  const path = join(root, 'model.gguf'); ggufFixture(path, { arch: 'llama' });
  const model = control.importModel(path);
  const args = { model: model.id, engine: 'magnitude', vision: 'no', context: 32768 };
  return { root, directory, control, model, args, calls, factoryOptions, prepared, http, fetcher };
}

test('Magnitude manager is lazy and closing an unused control starts nothing', async t => {
  const f = await fixture(t);
  assert.equal(f.factoryOptions.length, 0);
  await f.control.close();
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.control.magnitudeModels(f.model.id), /已关闭/);
  assert.equal(f.factoryOptions.length, 0);
});

test('magnitudeModels returns the discovery object without using a stale mapping', async t => {
  const f = await fixture(t);
  const exe = join(f.root, 'magnitude.exe'); writeFileSync(exe, 'fixture, never executed');
  f.control.engineManager.save('magnitude', { executable: exe, serviceModel: OTHER });
  f.control.saveModelEngine(f.model.id, { magnitudeModelId: OTHER });
  const signal = new AbortController().signal;
  const discovery = await f.control.magnitudeModels(f.model.id, { signal });
  assert.equal(discovery.models, items);
  assert.equal(discovery.requiresModelSelection, true);
  assert.equal(discovery.limitation, f.prepared[0].limitation);
  assert.equal(discovery.warnings, f.prepared[0].warnings);
  assert.deepEqual(Object.keys(discovery).sort(), ['limitation', 'models', 'requiresModelSelection', 'warnings']);
  const options = f.calls[0][1];
  assert.equal(options.model.path, f.model.path);
  assert.equal(options.model.id, f.model.id);
  assert.equal(options.signal, signal);
  assert.equal(options.modelId, '');
  assert.equal(f.factoryOptions[0].executable, exe);
  assert.equal(f.factoryOptions[0].fetcher, f.fetcher);
  assert.equal(f.control.models()[0].magnitudeModelId, OTHER);
  assert.equal(f.control.state().instances.length, 0);
  assert.equal(f.calls.filter(([name]) => name === 'load').length, 0);
  await f.control.close();
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
});

test('model-specific full IDs persist, clear, and reject names or partial IDs', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'second.gguf'); ggufFixture(path, { arch: 'llama', name: 'second' });
  const second = f.control.importModel(path);
  f.control.saveModelEngine(f.model.id, { magnitudeModelId: ID });
  assert.equal(f.control.models().find(m => m.id === second.id).magnitudeModelId, undefined);
  const disk = JSON.parse(readFileSync(join(f.directory, 'basalt-models.json'), 'utf8'));
  assert.equal(disk.models.find(m => m.id === f.model.id).magnitudeModelId, ID);
  for (const value of ['Official model', 'local:fixture', 'local:fixture:bad', 'hf:a/b', 'hf:a/b/c\n', 3, {}, '-all']) {
    assert.throws(() => f.control.saveModelEngine(f.model.id, { magnitudeModelId: value }), /canonical modelId/);
  }
  assert.equal(f.control.saveModelEngine(f.model.id, { magnitudeModelId: null }).magnitudeModelId, '');
  assert.equal(f.control.saveModelEngine(f.model.id, { magnitudeModelId: 'hf:owner/repo/model.gguf' }).magnitudeModelId, 'hf:owner/repo/model.gguf');
  assert.equal(f.control.saveModelEngine(f.model.id, { magnitudeModelId: '' }).magnitudeModelId, '');
});

test('a sole candidate still requires explicit model-bound selection and leaves the active service intact', async t => {
  const f = await fixture(t);
  f.control.engineManager.save('sglang', { endpoint: 'http://127.0.0.1:30000', serviceModel: 'external-model' });
  const directory = join(f.root, 'hf'); mkdirSync(directory);
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ model_type: 'llama' }));
  writeFileSync(join(directory, 'model.safetensors'), 'fixture weights');
  const external = f.control.importModel(directory);
  const connected = await job(f.control, { ...f.args, model: external.id, engine: 'sglang' });
  assert.equal(connected.state, 'done', connected.error);
  const active = f.control.state().instances[0];
  f.control.engineManager.save('magnitude', { serviceModel: ID });
  const failed = await job(f.control, f.args);
  assert.equal(failed.state, 'error');
  assert.match(failed.error, /明确选择/);
  assert.equal(failed.result.magnitudeSelection.model, f.model.id);
  assert.deepEqual(failed.result.magnitudeSelection.items, [{ id: ID, label: `Official model · ${ID}` }]);
  assert.equal(f.control.state().instances[0].id, active.id);
  assert.equal(f.calls.filter(([name]) => name === 'load' || name === 'unload').length, 0);
  assert.ok(f.http.every(call => !call.options?.method || call.options.method === 'GET'));
});

test('prepare failure on an occupied port preserves the existing managed model', async t => {
  let reject = false;
  const f = await fixture(t, { beforePrepare() { if (reject) throw new Error('4141 已被外部服务占用，拒绝接管。'); } });
  assert.equal((await job(f.control, { ...f.args, magnitudeModelId: ID })).state, 'done');
  const active = f.control.state().instances[0];
  reject = true;
  const failed = await job(f.control, { ...f.args, magnitudeModelId: ID });
  assert.equal(failed.state, 'error'); assert.match(failed.error, /4141.*外部/);
  assert.equal(f.control.state().instances[0].id, active.id);
  assert.equal(f.calls.filter(([name]) => name === 'unload').length, 0);
});

test('explicit load uses the original prepare object, exact ID, actual context, and manager ownership', async t => {
  const f = await fixture(t);
  const result = await job(f.control, { ...f.args, magnitudeModelId: ID });
  assert.equal(result.state, 'done', result.error);
  const load = f.calls.find(([name]) => name === 'load');
  assert.equal(load[1], f.prepared[0]);
  assert.equal(load[2].context, 32768);
  assert.equal(load[2].signal, f.calls[0][1].signal);
  assert.equal(load[1].config.serviceModel, ID);
  const instance = f.control.state().instances[0];
  assert.equal(instance.id, result.result.instanceId);
  assert.equal(instance.apiModelId, ID);
  assert.equal(instance.context, 8192);
  assert.equal(instance.requestedContext, 32768);
  assert.equal(instance.contextVerified, true);
  assert.equal(instance.baseUrl, 'http://127.0.0.1:4141');
  assert.equal(instance.serviceConnection, true);
  assert.equal(instance.magnitudeManaged, true);
  assert.equal(instance.external, false);
  assert.equal(instance.config, undefined);
  assert.equal(JSON.stringify(instance).includes('must-not-leak'), false);
  assert.equal(f.control.resolveInstance(instance.id).key, '');
  assert.equal(f.control.models()[0].magnitudeModelId, ID);
  assert.equal(f.control.models()[0].max_context, 32768, 'temporary actual allocation must not reduce model capacity');
  await f.control.unload(instance.id);
  assert.deepEqual(f.calls.filter(([name]) => name === 'unload'), [['unload', ID]]);
  assert.equal(f.control.state().instances.length, 0);
  await f.control.close(); await f.control.close();
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
});

test('saved model mapping is reused and an explicit retry can clear or override it', async t => {
  const f = await fixture(t);
  f.control.saveModelEngine(f.model.id, { magnitudeModelId: OTHER });
  const stale = await job(f.control, f.args);
  assert.equal(stale.state, 'error'); assert.match(stale.error, /精确模型 ID/);
  assert.equal(stale.result.magnitudeSelection.items[0].id, ID);
  const cleared = await job(f.control, { ...f.args, magnitudeModelId: '' });
  assert.equal(cleared.state, 'error'); assert.ok(cleared.result.magnitudeSelection);
  assert.equal((await job(f.control, { ...f.args, magnitudeModelId: ID })).state, 'done');
  assert.equal((await job(f.control, f.args)).state, 'done');
  assert.equal(f.control.state().instances[0].apiModelId, ID);
  assert.equal(f.factoryOptions.length, 1);
});

test('persist:false does not save a trial selection', async t => {
  const f = await fixture(t);
  assert.equal((await job(f.control, { ...f.args, magnitudeModelId: ID, persist: false })).state, 'done');
  assert.equal(f.control.models()[0].magnitudeModelId, undefined);
  assert.equal(f.control.autoLoad().lastLoaded, null);
});

test('failed owned unload keeps the instance for a safe retry', async t => {
  let fail = true;
  const f = await fixture(t, { unload() { if (fail) throw new Error('ownership check failed'); } });
  assert.equal((await job(f.control, { ...f.args, magnitudeModelId: ID })).state, 'done');
  const instance = f.control.state().instances[0];
  await assert.rejects(f.control.unload(instance.id), /ownership/);
  assert.equal(f.control.state().instances[0].status, 'ready');
  fail = false; await f.control.unload(instance.id);
  assert.equal(f.control.state().instances.length, 0);
});

test('post-load API mismatch rolls back through manager without publishing or saving', async t => {
  const f = await fixture(t, { fetcher: async () => json({ data: [{ id: 'wrong-model' }] }) });
  const failed = await job(f.control, { ...f.args, magnitudeModelId: ID });
  assert.equal(failed.state, 'error'); assert.match(failed.error, /已卸载|不可用/);
  assert.deepEqual(f.calls.filter(([name]) => name === 'unload'), [['unload', ID]]);
  assert.equal(f.control.state().instances.length, 0);
  assert.equal(f.control.models()[0].magnitudeModelId, undefined);
});

test('manager.load failure is rolled back by manager, not a second unload in control', async t => {
  const f = await fixture(t, { load() { throw new Error('load timeout'); } });
  const failed = await job(f.control, { ...f.args, magnitudeModelId: ID });
  assert.equal(failed.state, 'error'); assert.match(failed.error, /timeout/);
  assert.equal(f.calls.filter(([name]) => name === 'unload').length, 0);
});

test('a mismatched linked exact ID is rejected and cleaned up using the prepared ID', async t => {
  const f = await fixture(t, { load: (_p, _o, linked) => ({ ...linked, apiModelId: OTHER }) });
  const failed = await job(f.control, { ...f.args, magnitudeModelId: ID });
  assert.equal(failed.state, 'error'); assert.match(failed.error, /精确模型 ID.*不一致/);
  assert.deepEqual(f.calls.filter(([name]) => name === 'unload'), [['unload', ID]]);
  assert.equal(f.control.state().instances.length, 0);
});

test('closing a loaded Magnitude instance delegates all teardown to its manager once', async t => {
  const f = await fixture(t);
  assert.equal((await job(f.control, { ...f.args, magnitudeModelId: ID })).state, 'done');
  const first = f.control.close(), second = f.control.close();
  assert.equal(first, second);
  assert.deepEqual(await first, { errors: [] });
  assert.equal(f.calls.filter(([name]) => name === 'unload').length, 0);
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
  assert.equal(f.control.state().instances.length, 0);
});

test('cancel after load acknowledgement rolls back only the prepared exact model', async t => {
  let release, entered = false;
  const f = await fixture(t, { load: async (_p, _o, linked) => { entered = true; await new Promise(resolve => { release = resolve; }); return linked; } });
  const pending = f.control.operation('load', { ...f.args, magnitudeModelId: ID });
  await until(() => entered);
  await f.control.cancel(pending.id); release();
  await until(() => f.control.state().jobs.at(-1).state !== 'running');
  assert.equal(f.control.state().jobs.at(-1).state, 'cancelled');
  assert.deepEqual(f.calls.filter(([name]) => name === 'unload'), [['unload', ID]]);
  assert.equal(f.control.state().instances.length, 0);
});

test('close aborts pending load, delegates cleanup once and prevents late publication', async t => {
  let release, entered = false;
  const f = await fixture(t, {
    load: async (_p, _o, linked) => { entered = true; await new Promise(resolve => { release = resolve; }); return linked; },
    close() { release(); return { errors: [] }; },
  });
  f.control.operation('load', { ...f.args, magnitudeModelId: ID });
  await until(() => entered);
  assert.deepEqual(await f.control.close(), { errors: [] });
  await until(() => f.control.state().jobs.at(-1).state !== 'running');
  assert.equal(f.control.state().jobs.at(-1).state, 'cancelled');
  assert.equal(f.control.state().instances.length, 0);
  assert.equal(f.control.models()[0].magnitudeModelId, undefined);
  assert.equal(f.calls.filter(([name]) => name === 'unload').length, 0);
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
});

test('close reports manager cleanup errors and discovery propagates cancellation', async t => {
  const failure = new Error('owned model cleanup failed');
  const f = await fixture(t, { close: () => ({ errors: [failure] }) });
  const abort = new AbortController(); abort.abort(new Error('cancel discovery'));
  await assert.rejects(f.control.magnitudeModels(f.model.id, { signal: abort.signal }), /cancel discovery/);
  assert.equal(f.factoryOptions.length, 0);
  await f.control.magnitudeModels(f.model.id);
  assert.deepEqual((await f.control.close()).errors, [failure]);
  assert.match(f.control.logs().at(-1).line, /owned model cleanup failed/);
});
