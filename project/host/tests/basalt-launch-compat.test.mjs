import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBasaltLaunchAdapter } from '../server/basalt-launch-compat.mjs';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { buildBasaltArgs, basaltStartupFailure, createNativeControl } from '../server/basalt-control.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';

const model = { path: 'D:/models/Muse Glimmer.basalt', alias: 'muse-test', architecture: 'museglimmer', max_context: 262144 };
const native = '--model --help --gpu-plan --serve --gpu --kv --kv-pool --max-context --max-running --prefill --spec --drafter --ple-row-cache --ram-reserve-mib --resident-budget-gib --checkpoint-pool-mib --vram-reserve-mib --conversation-cache-mib --conversation-cache-slots --conversation-cache-min-free-mib --conversation-cache-disk-mib --conversation-cache-disk-min-tokens --conversation-cache-dir --vision --vision-external --api-key';
const server = '--model --host --port --alias --vision --fit-max-tokens --reasoning-effort --answer-room --gpu --max-running --kv-pool --help';
const failure = message => Object.assign(new Error(message), { code: 2, stdout: '', stderr: `basalt: error: ${message}\nusage ...` });
const input = (overrides = {}) => ({ executable: 'basalt.exe', model, generatedArgs: buildBasaltArgs(model, { vision: 'no' }, 18521), ...overrides });
function rig({ reject = ['--prefill', '--ple-row-cache'], nativeFlags = native, serverFlags = server } = {}) {
  const calls = [];
  const run = async (_exe, args, options) => {
    calls.push({ args, options });
    if (args[0] === '--list-flags') return { stdout: nativeFlags };
    if (args[0] === 'serve') return { stdout: serverFlags };
    assert.equal(args[0], '--model');
    assert.equal(args[2], '--gpu-plan');
    assert.equal(args.at(-1), '--help');
    assert.ok(!args.includes('--host'));
    assert.ok(!args.includes('--alias'));
    assert.ok(!args.includes('--reasoning-effort'));
    const flag = reject.find(flag => args.includes(flag));
    if (flag) throw failure(`unknown argument: ${flag}`);
    return { stdout: '', stderr: 'native help' };
  };
  return { calls, run, adapt: createBasaltLaunchAdapter(run) };
}

test('Muse Glimmer removes architecture-specific defaults, retaining context, nvfp4, spec and cache budgets', async () => {
  const { adapt, calls } = rig();
  const result = await adapt(input());
  assert.equal(result.verified, true);
  assert.deepEqual(result.omittedFlags, ['--prefill', '--ple-row-cache']);
  const value = flag => result.args[result.args.indexOf(flag) + 1];
  assert.equal(value('--max-context'), '262144');
  assert.equal(value('--kv'), 'nvfp4');
  assert.equal(value('--spec'), '8');
  assert.equal(value('--conversation-cache-mib'), '2048');
  assert.equal(value('--conversation-cache-slots'), '6');
  assert.equal(result.args[1], model.path);
  assert.ok(calls.every(call => call.options.windowsHide && call.options.timeout === 20000));
  assert.ok(result.notes[0].includes('museglimmer'));
});

test('Qwen keeps its required prefill, PLE, draft and context options', async () => {
  const { adapt } = rig({ reject: [] });
  const qwen = { ...model, architecture: 'qwen4exp', draftModes: ['mtp'] };
  const source = input({ model: qwen, generatedArgs: buildBasaltArgs(qwen, { vision: 'yes', values: { drafting: 'mtp', prefill: 8192 } }, 18500) });
  const result = await adapt(source);
  assert.deepEqual(result.args, source.generatedArgs);
  assert.deepEqual(result.omittedFlags, []);
});

test('old binary defaults are removed by the actual build list without consuming following options', async () => {
  const { adapt } = rig({ nativeFlags: native.replaceAll('--conversation-cache-disk-mib', '--unused'), reject: [] });
  const result = await adapt(input());
  assert.deepEqual(result.omittedFlags, ['--conversation-cache-disk-mib']);
  assert.equal(result.args[result.args.indexOf('--conversation-cache-disk-min-tokens') + 1], '8192');
});

test('manual flags, context, concurrency and precision are never silently removed', async () => {
  for (const flag of ['--max-context', '--max-running', '--kv']) {
    const { adapt } = rig({ reject: [flag] });
    await assert.rejects(adapt(input()), error => error.code === 'BASALT_LAUNCH_INCOMPATIBLE' && error.message.includes(flag));
  }
  const { adapt } = rig();
  await assert.rejects(adapt(input({ extraArgs: ['--prefill', '8192'] })), /--prefill/);
  await assert.rejects(adapt(input({ extraArgs: ['--typo', '123'] })), /--typo/);
});

test('unsupported tuning variables fail instead of measuring a substituted candidate', async () => {
  const { adapt } = rig();
  await assert.rejects(adapt(input({ strictFlags: ['--prefill'] })), /--prefill/);
  assert.equal((await adapt(input())).verified, true);
});

test('invalid values are reported without silently reducing precision or context', async () => {
  const { adapt: real } = rig();
  assert.equal((await real(input())).verified, true);
  const adapt = createBasaltLaunchAdapter(async (_exe, args) => {
    if (args[0] === '--list-flags') return { stdout: native };
    if (args[0] === 'serve') return { stdout: server };
    throw failure('--kv: this model accepts fp8 or fp16');
  });
  await assert.rejects(adapt(input()), /--kv: this model accepts fp8 or fp16/);
});

test('successful checks are cached per executable, model file and options, and returned by value', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-launch-cap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'basalt.exe'), pack = join(root, 'model.basalt');
  writeFileSync(executable, 'version1'); writeFileSync(pack, 'model1');
  const args = input({ executable, model: { ...model, path: pack } });
  const { adapt, calls } = rig();
  const first = await adapt(args), count = calls.length;
  first.args.length = 0;
  assert.ok((await adapt(args)).args.length > 0);
  assert.equal(calls.length, count);
  writeFileSync(pack, 'changed model');
  await adapt(args); assert.ok(calls.length > count);
  const checks = calls.filter(call => call.args[0] === '--list-flags').length;
  writeFileSync(executable, 'new engine version');
  await adapt(args);
  assert.equal(calls.filter(call => call.args[0] === '--list-flags').length, checks + 1);
});

test('cancellation ends probing immediately and is never cached as compatibility', async () => {
  const abort = new AbortController(); let calls = 0;
  const adapt = createBasaltLaunchAdapter(async () => { calls++; abort.abort(); throw abort.signal.reason; });
  await assert.rejects(adapt(input({ signal: abort.signal })), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('server vision values become a native switch only during validation', async () => {
  for (const [mode, flag] of [['dynamic', '--vision'], ['cpu', '--vision-external']]) {
    const { adapt, calls } = rig({ reject: [] });
    const args = buildBasaltArgs({ ...model, vision_mode: mode }, { vision: 'yes' }, 18500);
    const result = await adapt(input({ generatedArgs: args }));
    assert.deepEqual(result.args, args);
    const probe = calls.at(-1).args;
    assert.ok(probe.includes(flag));
    assert.ok(!probe.includes(mode));
  }
});

test('unavailable capability queries keep legacy arguments with a visible unverified diagnostic', async () => {
  const adapt = createBasaltLaunchAdapter(async () => { throw Object.assign(Error('DLL missing'), { code: 'ENOENT' }); });
  const args = input();
  const result = await adapt(args);
  assert.equal(result.verified, false);
  assert.deepEqual(result.args, args.generatedArgs);
  assert.match(result.notes[0], /DLL missing/);
});

test('startup failures are noticed before the process exits even after the ready banner', () => {
  const log = "[server] ready http://127.0.0.1:8080\n[server] error: model 'muse': pack: unknown argument: --prefill (requested --kv nvfp4)\n[server] error: no model passed its checks: pack: unknown argument: --prefill";
  assert.match(basaltStartupFailure(log), /unknown argument: --prefill/);
  assert.equal(basaltStartupFailure('[server] error: model did not load: needs --spec T'), 'needs --spec T');
  assert.equal(basaltStartupFailure('[server] ready'), null);
});

test('the controller launches adapted arguments, keeps saved defaults and leaves a healthy model running on invalid options', async t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-compat-load-')), pack = join(root, 'muse.basalt');
  basaltFixture(pack, { architecture: 'museglimmer', context: 262144 });
  const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  writeFileSync(join(root, 'basalt-models.json'), JSON.stringify({ models: [{ ...model, id: 'muse', name: 'Muse', path: pack,
    prefill: 8192, ple_row_cache: 65536, vision_default: false, extra_args: '--api-key "test secret"' }], engine: pack,
    preferences: { modelPort: port } }));
  const { run } = rig(); let launched, child, rejectKv = false, launches = 0;
  const controller = createNativeControl({ directory: root,
    runCommand: (exe, args, options) => {
      if (rejectKv && args.includes('--model')) throw failure('unknown argument: --kv');
      return run(exe, args, options);
    },
    spawnProcess: (_exe, args) => { launches++; launched = args; child = new EventEmitter(); child.exitCode = null; return child; },
    fetcher: async () => {
      if (!launched) throw Error('not started');
      return Response.json({ engine: { model: model.alias, max_context: 262144, version: '0.11.0' }, live: { state: 'idle' }, requests: [] });
    },
  });
  t.after(async () => { if (child) child.exitCode = 0; await controller.close(); rmSync(root, { recursive: true, force: true }); });
  await controller.refresh();
  async function finish(job) {
    for (let n = 0; n < 200 && controller.state().jobs.find(j => j.id === job.id).state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
    return controller.state().jobs.find(j => j.id === job.id);
  }
  const first = await finish(controller.operation('load', { model: 'muse', context: 262144, vision: 'no' }));
  assert.equal(first.state, 'done', first.error);
  assert.ok(!launched.includes('--prefill')); assert.ok(!launched.includes('--ple-row-cache'));
  assert.equal(controller.models()[0].prefill, 8192);
  assert.equal(controller.models()[0].ple_row_cache, 65536);
  assert.equal(controller.state().instances[0].launchCompatibility.verified, true);
  assert.ok(!JSON.stringify(controller.state().instances).includes('test secret'));
  const before = controller.state().instances[0].id;
  rejectKv = true;
  const second = await finish(controller.operation('load', { model: 'muse', context: 262144, values: { kv: 'fp16' }, vision: 'no' }));
  assert.equal(second.state, 'error'); assert.match(second.error, /--kv/);
  assert.equal(controller.state().instances[0].id, before);
  assert.equal(child.exitCode, null); assert.equal(launches, 1);
});
