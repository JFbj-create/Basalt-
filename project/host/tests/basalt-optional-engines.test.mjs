import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { prepareOptionalEngine, optionalEngineLauncher, installSourceEngine } from '../server/basalt-optional-engines.mjs';

const python = fileURLToPath(new URL('../../engines/strata/control/python/python.exe', import.meta.url));
const commit = '0123456789abcdef0123456789abcdef01234567';
const poly = { id: 'polystrata', repo: 'simplexai-labs/PolyStrata' };
const amperite = { id: 'amperite', repo: 'Artiik373/amperite' };
const release = { tag_name: 'v0.2.20-poly.18' };
const flags = '--model --host --port --metrics-port --served-name --max-ctx --vision --engine --config --parallel --offline --no-api-key --serve --max-context --kv';
function put(file, value = '') { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value); return file; }
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'basalt-optional-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function polySource(root) {
  for (const name of ['serve/server.py', 'tools/strata_tokenizer.py', 'requirements.txt']) put(join(root, 'terminal', name));
}
function recorder({ fail, populate = polySource, head = commit } = {}) {
  const calls = [];
  const run = async (exe, args, opts = {}) => {
    calls.push({ exe, args, opts });
    const error = fail?.(exe, args, opts); if (error) throw error;
    if (/(^|[\\/])git\.exe$/i.test(exe) && args[0] === 'checkout') populate(opts.cwd);
    if (/(^|[\\/])git\.exe$/i.test(exe) && args[0] === 'rev-parse') return { stdout: head };
    if (exe === 'powershell.exe') {
      const root = args[args.indexOf('-SourceDirectory') + 1];
      put(join(root, 'bin', 'basalt.exe'), 'mock built executable');
      put(join(root, 'bin', 'cublas64_13.dll'), 'built runtime');
    }
    return { stdout: args.includes('--help') ? flags : 'mock version', stderr: '' };
  };
  return { calls, run };
}
function qpack(t) {
  const root = temporary(t), program = put(join(root, 'python', 'python.exe'));
  put(join(root, 'server', 'app.py')); mkdirSync(join(root, 'build'));
  return { root, program };
}
function polypack(t) {
  const root = temporary(t), program = put(join(root, 'native pack', 'strata-poly.exe'));
  polySource(join(dirname(program), 'support'));
  const model = { path: put(join(root, 'model folder', 'weights.gguf')), alias: 'model with spaces', max_context: 4096 };
  return { root, program, model, directory: join(root, 'runs') };
}
function configOf(launch) { return JSON.parse(readFileSync(launch.args[3], 'utf8')); }
function runPython(launch, extraEnv = {}) {
  const result = spawnSync(python, launch.args, { cwd: launch.cwd, env: { ...process.env, ...launch.env, ...extraEnv, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

test('QEngine verifies its official server entry and text dependencies without requiring vision packages', async t => {
  const { root, program } = qpack(t), mock = recorder();
  await prepareOptionalEngine({ id: 'qengine' }, null, program, { verifyOnly: true, runExecutable: mock.run });
  assert.equal(mock.calls.length, 2);
  assert.match(mock.calls[0].args[1], /import app/);
  for (const name of ['tokenizers', 'jinja2', 'llguidance', 'httpx']) assert.ok(mock.calls[0].args[1].includes(name));
  assert.doesNotMatch(mock.calls[0].args[1], /safetensors|torch/);
  assert.ok(mock.calls[0].args[1].includes(JSON.stringify(join(root, 'server'))));
  assert.ok(mock.calls[1].args.includes('--help'));
  assert.ok(mock.calls.every(call => call.opts.timeout <= 30000 && call.opts.env.PYTHONNOUSERSITE === '1'));
});

test('QEngine propagates missing official core imports and rejects a CLI missing required options', async t => {
  const { program } = qpack(t);
  await assert.rejects(prepareOptionalEngine({ id: 'qengine' }, null, program, { runExecutable: async () => { throw new Error('No module named core.app'); } }), /core.app/);
  await assert.rejects(prepareOptionalEngine({ id: 'qengine' }, null, program, { runExecutable: async () => ({ stdout: '--model --port' }) }), /--served-name/);
});

test('PolyStrata source/dependencies are paired with the release tag in a private, bounded installation', async t => {
  const root = temporary(t), program = put(join(root, 'nested native', 'strata-poly.exe')), mock = recorder();
  const signal = new AbortController().signal;
  await prepareOptionalEngine(poly, root, program, { release, signal, runExecutable: mock.run });
  const support = join(dirname(program), 'support');
  const receipt = JSON.parse(readFileSync(join(support, 'basalt-source-receipt.json')));
  assert.deepEqual(receipt, { repo: poly.repo, ref: `refs/tags/${release.tag_name}`, commit });
  const fetch = mock.calls.find(call => call.args.includes('fetch'));
  assert.equal(fetch.args.at(-1), `refs/tags/${release.tag_name}`);
  assert.ok(fetch.opts.cwd.includes('.staging-'));
  assert.equal(fetch.opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(fetch.opts.env.GIT_HTTP_LOW_SPEED_TIME, '20');
  assert.ok(!fetch.args.includes('--filter=blob:none'), 'Checkout must not issue unbounded lazy blob fetches');
  const pip = mock.calls.find(call => call.args[0] === 'pip');
  assert.deepEqual(pip.args.slice(pip.args.indexOf('--target'), pip.args.indexOf('--target') + 2), ['--target', join(support, 'python-deps')]);
  assert.equal(pip.args.at(-1), join(support, 'terminal', 'requirements.txt'));
  assert.equal(pip.opts.env.UV_PYTHON_DOWNLOADS, 'never');
  assert.equal(pip.opts.env.UV_HTTP_RETRIES, '3');
  assert.equal(pip.opts.env.UV_CACHE_DIR, join(support, '.uv-cache'));
  assert.ok(mock.calls.every(call => call.opts.timeout <= 310000));
  assert.ok(!readdirSync(dirname(program)).some(name => name.includes('.staging-')));
  assert.ok(!mock.calls.some(call => call.args.includes('venv')));
});

test('interrupted source fetch leaves no partial support and a clean retry succeeds', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  const failed = recorder({ fail: (_exe, args) => args.includes('fetch') && new Error('network timeout') });
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release, runExecutable: failed.run }), /network timeout/);
  assert.deepEqual(readdirSync(root), ['strata-poly.exe']);
  const retry = recorder();
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: retry.run });
  assert.ok(existsSync(join(root, 'support', 'terminal', 'serve', 'server.py')));
});

test('source checkout retries reset connections through the existing fallback transports with the same ref', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  let attempts = 0;
  const mock = recorder({ fail: (_exe, args) => args.includes('fetch') && ++attempts === 1 && new Error('Connection was reset') });
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: mock.run });
  assert.equal(attempts, 2);
  const fetches = mock.calls.filter(call => call.args.includes('fetch'));
  assert.ok(fetches.every(call => call.args.at(-1) === `refs/tags/${release.tag_name}`));
  assert.ok(mock.calls.some(call => call.args[0] === 'remote' && call.args[1] === 'add' && call.args.at(-1) === `https://gh-proxy.com/https://github.com/${poly.repo}.git`));
  assert.notEqual(fetches[0].opts.cwd, fetches[1].opts.cwd, 'Retries must not reuse repository locks from a failed child');
  assert.equal(JSON.parse(readFileSync(join(root, 'support', 'basalt-source-receipt.json'))).commit, commit);
});

test('cancelling an active source command reaches its child and removes only the new staging checkout', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe')), mock = recorder();
  const controller = new AbortController();
  let childCancelled = false;
  const runExecutable = (exe, args, options) => {
    if (!args.includes('fetch')) return mock.run(exe, args, options);
    const pending = new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => { childCancelled = true; reject(options.signal.reason); }, { once: true }));
    queueMicrotask(() => controller.abort());
    return pending;
  };
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release, runExecutable, signal: controller.signal }), { name: 'AbortError' });
  assert.ok(childCancelled);
  assert.deepEqual(readdirSync(root), ['strata-poly.exe']);
});

test('dependency retry reuses only a matching committed checkout without resetting it', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  const failed = recorder({ fail: (_exe, args) => args[0] === 'pip' && new Error('wheel download timeout') });
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release, runExecutable: failed.run }),
    error => /Python 依赖准备超时/.test(error.message) && error.cause?.message === 'wheel download timeout');
  const marker = put(join(root, 'support', 'keep-local.txt'), 'leave untouched');
  const retry = recorder();
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: retry.run });
  assert.equal(readFileSync(marker, 'utf8'), 'leave untouched');
  assert.deepEqual(retry.calls.filter(call => call.exe === 'git.exe' && call.args[0] !== '--version').map(call => call.args), [['rev-parse', 'HEAD']]);
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release: { tag_name: 'v9.0.0' }, runExecutable: retry.run }), /版本记录不匹配/);
});

test('invalid source tag, invalid commit, incomplete checkout and cancellation cannot promote support', async t => {
  for (const tag_name of ['--upload-pack=bad', '../bad', 'v1..2', 'v1.lock', 'v1\\bad']) {
    const root = temporary(t), program = put(join(root, 'strata-poly.exe')), mock = recorder();
    await assert.rejects(prepareOptionalEngine(poly, root, program, { release: { tag_name }, runExecutable: mock.run }), /源码版本无效/);
    assert.equal(mock.calls.length, 0);
  }
  for (const opts of [{ head: 'invalid' }, { populate: () => {} }]) {
    const root = temporary(t), program = put(join(root, 'strata-poly.exe')), mock = recorder(opts);
    await assert.rejects(prepareOptionalEngine(poly, root, program, { release, runExecutable: mock.run }), /提交|配套源码缺少/);
    assert.deepEqual(readdirSync(root), ['strata-poly.exe']);
  }
  const root = temporary(t), program = put(join(root, 'strata-poly.exe')), abort = new AbortController(); abort.abort();
  const mock = recorder();
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release, signal: abort.signal, runExecutable: mock.run }), { name: 'AbortError' });
  assert.equal(mock.calls.length, 0);
});

test('PolyStrata verify-only imports actual server/tokenizer with private deps and performs no installs', async t => {
  const { program } = polypack(t), mock = recorder();
  await prepareOptionalEngine(poly, null, program, { verifyOnly: true, runExecutable: mock.run });
  assert.equal(mock.calls.length, 3);
  assert.match(mock.calls[0].args[1], /python-deps/);
  assert.match(mock.calls[0].args[1], /import serve.server; import strata_tokenizer/);
  assert.ok(mock.calls.every(call => call.exe !== 'git.exe' && !call.args.includes('install')));
  assert.deepEqual(mock.calls.at(-1).args, ['--help']);
});

test('PolyStrata validates upstream usage exit 2 and passes a private CUDA runtime path to native probes', async t => {
  const { program } = polypack(t), mock = recorder();
  await prepareOptionalEngine(poly, null, program, { verifyOnly: true, runExecutable: async (exe, args, options) => {
    if (exe !== program) return mock.run(exe, args, options);
    const key = Object.keys(options.env).find(key => key.toLowerCase() === 'path');
    assert.ok(options.env[key].split(';').includes(dirname(program)));
    throw Object.assign(new Error('usage'), { code: 2, stderr: flags, stdout: '' });
  } });
});

test('PolyStrata never accepts DLL failures, unexpected help exits or incomplete usage', async t => {
  const { program } = polypack(t), mock = recorder();
  for (const [code, stderr] of [[3221225781, flags], [1, flags], [2, 'usage: incomplete']]) {
    await assert.rejects(prepareOptionalEngine(poly, null, program, { verifyOnly: true, runExecutable: (exe, args, options) => exe === program ? Promise.reject(Object.assign(new Error('native probe failed'), { code, stderr })) : mock.run(exe, args, options) }));
  }
});

test('matching exact Python pins reuse the read-only core environment without installing or downloading dependencies', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe')), mock = recorder();
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: (exe, args, options) => args[0]?.endsWith('basalt-dependency-probe.py') ? Promise.resolve({ stdout: '{"satisfied":true,"packages":{"fixture":"1.0"}}' }) : mock.run(exe, args, options), fetcher: async () => { throw new Error('unexpected dependency download'); } });
  assert.ok(!mock.calls.some(call => call.args[0] === 'pip' || call.exe.endsWith('uv.exe')));
  assert.ok(mock.calls.some(call => call.args[1]?.includes('import serve.server')));
});

function probeDependencies(t, requirements) {
  const root = temporary(t), folder = join(root, 'metadata');
  put(join(folder, 'basalt_probe_fixture-1.2.3.dist-info', 'METADATA'), 'Metadata-Version: 2.1\nName: basalt-probe-fixture\nVersion: 1.2.3\n');
  const file = put(join(root, 'support', 'terminal', 'requirements.txt'), requirements);
  const script = fileURLToPath(new URL('../server/basalt-dependency-probe.py', import.meta.url));
  const code = `import sys, runpy; sys.path.insert(0, ${JSON.stringify(folder)}); sys.argv = [${JSON.stringify(script)}, ${JSON.stringify(file)}]; runpy.run_path(${JSON.stringify(script)}, run_name='__main__')`;
  const result = spawnSync(python, ['-c', code], { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('real Python dependency probe checks exact pins and evaluates supported version/platform markers', { skip: !existsSync(python) }, t => {
  const result = probeDependencies(t, 'basalt-probe-fixture==1.2.3; python_version >= "3.10" and sys_platform == "win32"\nmissing-fixture==9.0; python_version < "3.10"\n');
  assert.equal(result.satisfied, true);
  assert.equal(result.packages['basalt-probe-fixture'], '1.2.3');
});

test('real Python dependency probe falls back on missing/mismatched packages and unsupported markers', { skip: !existsSync(python) }, t => {
  for (const requirement of ['basalt-probe-fixture==9.0', 'missing-fixture==1.0', 'basalt-probe-fixture>=1.0', 'basalt-probe-fixture==1.2.3; __import__("os").getcwd()', '# empty']) assert.equal(probeDependencies(t, requirement).satisfied, false, requirement);
});

test('source preparation reuses a supplied portable Git without downloading another copy', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  const previous = process.env.BASALT_GIT_PATH;
  t.after(() => { if (previous === undefined) delete process.env.BASALT_GIT_PATH; else process.env.BASALT_GIT_PATH = previous; });
  const portable = put(join(root, 'tools', 'Git', 'cmd', 'git.exe'));
  process.env.BASALT_GIT_PATH = portable;
  const mock = recorder();
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: mock.run, fetcher: async () => { throw new Error('unexpected download'); } });
  assert.ok(mock.calls.some(call => call.exe === portable && call.args.includes('fetch')));
});

function missingGitFixture(t, { digest, corrupt = false } = {}) {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  const bytes = Buffer.from('verified mock MinGit archive');
  const asset = { name: `MinGit-2.56.1.2-${process.arch === 'arm64' ? 'arm64' : '64-bit'}.zip`, size: bytes.length, digest: digest ?? 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  asset.browser_download_url = `https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/${asset.name}`;
  const requests = [], progress = [];
  const mock = recorder({ fail: (exe, args) => /git\.exe$/i.test(exe) && args[0] === '--version' && !exe.startsWith(root) && new Error('ENOENT') });
  const options = { release, runExecutable: mock.run, progress: value => progress.push(value), fetcher: async url => {
    requests.push(url);
    return url.includes('/releases?') ? new Response(JSON.stringify([{ tag_name: 'v2.56.1.windows.2', assets: [asset] }])) : new Response(corrupt ? Buffer.alloc(bytes.length) : bytes);
  }, extractArchive: async (archive, stage) => { assert.deepEqual(readFileSync(archive), bytes); put(join(stage, 'cmd', 'git.exe')); } };
  return { root, program, options, mock, requests, progress };
}

test('clean machine automatically provisions verified private MinGit and retries reuse it', async t => {
  const { root, program, options, mock, requests, progress } = missingGitFixture(t);
  await prepareOptionalEngine(poly, root, program, options);
  const git = join(root, '.basalt-git', 'cmd', 'git.exe');
  assert.ok(existsSync(git));
  assert.ok(mock.calls.some(call => call.exe === git && call.args.includes('fetch')));
  assert.ok(progress.some(value => /未检测到 Git/.test(value.summary)));
  assert.equal(JSON.parse(readFileSync(join(root, '.basalt-git', 'basalt-component-receipt.json'))).version, 'v2.56.1.windows.2');
  assert.ok(!readdirSync(root).some(name => name.includes('.staging-') || name.endsWith('.zip')));
  const downloads = requests.length;
  await prepareOptionalEngine(poly, root, program, options);
  assert.equal(requests.length, downloads);
});

function accelerateFormerStageDeadline(t) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', milliseconds => timeout(milliseconds === 300000 ? 100 : milliseconds));
}

async function slowArchiveResponse(response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return new Response(new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 3; i++) {
        await new Promise(resolve => setTimeout(resolve, 60));
        controller.enqueue(bytes.slice(Math.floor(bytes.length * i / 3), Math.floor(bytes.length * (i + 1) / 3)));
      }
      controller.close();
    },
  }));
}

test('healthy private Git download survives the former whole-stage deadline', async t => {
  accelerateFormerStageDeadline(t);
  const fixture = missingGitFixture(t), fetcher = fixture.options.fetcher;
  fixture.options.fetcher = async (...args) => {
    const response = await fetcher(...args);
    return args[0].endsWith('.zip') ? slowArchiveResponse(response) : response;
  };
  await prepareOptionalEngine(poly, fixture.root, fixture.program, fixture.options);
  assert.ok(existsSync(join(fixture.root, 'support', 'terminal', 'serve', 'server.py')));
  assert.ok(fixture.mock.calls.some(call => call.args[0] === 'pip' && !call.opts.signal.aborted));
});

test('cancelling private Git download stops preparation and never runs downloaded code', async t => {
  const fixture = missingGitFixture(t), abort = new AbortController(), reason = new Error('用户取消安装');
  const fetcher = fixture.options.fetcher;
  fixture.options.signal = abort.signal;
  fixture.options.fetcher = async (...args) => {
    const response = await fetcher(...args);
    if (args[0].endsWith('.zip')) abort.abort(reason);
    return response;
  };
  await assert.rejects(prepareOptionalEngine(poly, fixture.root, fixture.program, fixture.options), error => error === reason);
  assert.deepEqual(readdirSync(fixture.root), ['strata-poly.exe']);
  assert.ok(!fixture.mock.calls.some(call => call.exe.includes('.basalt-git') || call.args.includes('fetch')));
});

test('private Git extraction timeout identifies the failing stage in Chinese', async t => {
  const fixture = missingGitFixture(t);
  fixture.options.extractArchive = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  await assert.rejects(prepareOptionalEngine(poly, fixture.root, fixture.program, fixture.options), /解压并验证引擎专用 Git 组件失败：.*超时/);
  assert.deepEqual(readdirSync(fixture.root), ['strata-poly.exe']);
});

test('missing Git refuses absent official checksums without downloading or executing code', async t => {
  const { root, program, options, mock, requests } = missingGitFixture(t, { digest: 'bad' });
  await assert.rejects(prepareOptionalEngine(poly, root, program, options), /Git.*SHA-256/);
  assert.ok(requests.every(url => url.includes('/releases?')));
  assert.ok(!mock.calls.some(call => call.args.includes('fetch') || call.args.includes('pip')));
  assert.deepEqual(readdirSync(root), ['strata-poly.exe']);
});

test('missing Git rejects corrupted downloads without executing them and cleans temporary files', async t => {
  const fixture = missingGitFixture(t, { corrupt: true });
  await assert.rejects(prepareOptionalEngine(poly, fixture.root, fixture.program, fixture.options), /SHA-256/);
  assert.deepEqual(readdirSync(fixture.root), ['strata-poly.exe']);
  assert.ok(!fixture.mock.calls.some(call => call.exe.includes('.basalt-git') || call.args.includes('fetch')));
});

test('PolyStrata refuses unverifiable uv downloads before executing any downloaded code', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe'));
  const mock = recorder({ fail: (exe, args) => exe.endsWith('uv.exe') && args[0] === '--version' && new Error('not installed') });
  const fetcher = async () => new Response(JSON.stringify([{ tag_name: 'v0.9.0', assets: [{ name: 'uv-x86_64-pc-windows-msvc.zip', digest: 'bad', browser_download_url: 'https://evil.invalid/uv.zip' }] }]));
  await assert.rejects(prepareOptionalEngine(poly, root, program, { release, fetcher, runExecutable: mock.run }), /官方 SHA-256/);
  assert.ok(!mock.calls.some(call => call.args[0] === 'pip'));
});

test('PolyStrata downloads a SHA-256 verified official uv and uses it only for private dependencies', async t => {
  const root = temporary(t), program = put(join(root, 'strata-poly.exe')), bytes = Buffer.from('verified mock uv archive');
  const mock = recorder({ fail: (exe, args) => exe.endsWith('uv.exe') && args[0] === '--version' && new Error('not installed') });
  const asset = { name: `uv-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc.zip`, size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), browser_download_url: 'https://github.com/astral-sh/uv/releases/download/v0.9.0/uv.zip' };
  const fetcher = async url => url.includes('/releases?') ? new Response(JSON.stringify([{ tag_name: 'v0.9.0', assets: [asset] }])) : new Response(bytes);
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: mock.run, fetcher, extractArchive: async (archive, stage) => {
    assert.deepEqual(readFileSync(archive), bytes); put(join(stage, 'uv.exe'));
  } });
  const pip = mock.calls.find(call => call.args[0] === 'pip');
  assert.equal(pip.exe, join(root, 'support', 'uv', 'uv.exe'));
  assert.equal(pip.args[pip.args.indexOf('--target') + 1], join(root, 'support', 'python-deps'));
  assert.ok(!readdirSync(join(root, 'support')).some(name => name.startsWith('.uv-')));
});

test('Python dependency install receives its own deadline after a slow verified uv download', async t => {
  accelerateFormerStageDeadline(t);
  const root = temporary(t), program = put(join(root, 'strata-poly.exe')), bytes = Buffer.from('verified slowly downloaded uv archive');
  const mock = recorder({ fail: (exe, args) => exe.endsWith('uv.exe') && args[0] === '--version' && new Error('not installed') });
  const asset = { name: `uv-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc.zip`, size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), browser_download_url: 'https://github.com/astral-sh/uv/releases/download/v0.9.0/uv.zip' };
  await prepareOptionalEngine(poly, root, program, { release, runExecutable: async (...args) => {
    args[2]?.signal?.throwIfAborted();
    return mock.run(...args);
  }, fetcher: async url => url.includes('/releases?') ? new Response(JSON.stringify([{ tag_name: 'v0.9.0', assets: [asset] }])) : slowArchiveResponse(new Response(bytes)),
  extractArchive: async (archive, stage, signal) => {
    signal?.throwIfAborted();
    assert.deepEqual(readFileSync(archive), bytes); put(join(stage, 'uv.exe'));
  } });
  const pip = mock.calls.find(call => call.args[0] === 'pip');
  assert.ok(pip && !pip.opts.signal.aborted);
  assert.equal(pip.opts.timeout, 300000);
});

test('PolyStrata launch preserves BOM config cwd/tokenizer/vision paths and isolates concurrent configurations', t => {
  const { root, program, model, directory } = polypack(t);
  const configFile = join(root, 'original config', 'run.json'), cwd = join(root, 'original config', 'assets');
  put(join(cwd, 'tok', 'vocab.json'), '{}'); put(join(cwd, 'tok', 'merges.txt'));
  put(configFile, '\uFEFF' + JSON.stringify({ cwd: 'assets', tokenizer: 'tok', arch: 'qwen4exp', vision: { exe: 'vision.exe', mmproj: 'proj.gguf' } }));
  model.strataConfig = { path: configFile };
  const before = readFileSync(configFile, 'utf8');
  const first = optionalEngineLauncher('polystrata', model, { port: 18001, context: 8192, parallel: 3, vision: 'yes' }, directory, program);
  const cfg = configOf(first);
  assert.equal(cfg.cwd, cwd); assert.equal(cfg.tokenizer, join(cwd, 'tok')); assert.equal(cfg.arch, 'qwen4exp');
  assert.equal(cfg.vision.mmproj, 'proj.gguf'); assert.equal(cfg.exe, program);
  assert.equal(cfg.args[cfg.args.indexOf('--max-context') + 1], '8192');
  assert.equal(cfg.parallel, 3); assert.equal(first.mode, 'direct');
  assert.ok(first.args.includes('--offline')); assert.ok(first.args.includes('--no-api-key'));
  assert.ok(!cfg.args.includes('--kv-resident')); assert.ok(!cfg.args.includes('--kv-stream'));
  const second = optionalEngineLauncher('polystrata', model, { port: 18002, vision: 'no' }, directory, program);
  assert.notEqual(second.args[3], first.args[3]); assert.equal(configOf(second).vision, undefined);
  assert.deepEqual(configOf(first), cfg); assert.equal(readFileSync(configFile, 'utf8'), before);
});

test('PolyStrata refuses unprepared vision before creating a launch directory', t => {
  const { program, model, directory } = polypack(t);
  assert.throws(() => optionalEngineLauncher('polystrata', model, { port: 18001, vision: 'yes' }, directory, program), /原生视觉配置/);
  assert.equal(existsSync(directory), false);
});

function installPythonMocks(pack, { badTokenizer = false, failExtract = false } = {}) {
  const terminal = join(dirname(pack.program), 'support', 'terminal');
  put(join(terminal, 'tools', 'strata_tokenizer.py'), `
import json
import subprocess
from pathlib import Path
# Only the synthetic empty executable needs a help fixture. Real CLI probing is
# exercised separately against the installed engine without loading weights.
subprocess.run = lambda *args, **kwargs: subprocess.CompletedProcess(args, 2, stdout='--model --serve --kv --expert-profile', stderr='')
def extract(model, out):
    ${failExtract ? "raise ValueError('GGUF has no supported BPE tokenizer')" : "assert Path(model).is_file()"}
    path = Path(out) / 'tokenizer'
    path.mkdir(parents=True, exist_ok=True)
    (path / 'vocab.json').write_text('{}')
    (path / 'merges.json').write_text('[]')
class Tokenizer:
    @classmethod
    def from_dir(cls, path):
        ${badTokenizer ? "raise ValueError('invalid tokenizer merge ranks')" : "assert (Path(path) / 'merges.json').exists() or (Path(path) / 'merges.txt').exists()"}
`);
  put(join(terminal, 'serve', '__init__.py'));
  put(join(terminal, 'serve', 'server.py'), `
import json, sys
from pathlib import Path
config = Path(sys.argv[sys.argv.index('--config') + 1])
(config.parent / 'started.json').write_text(json.dumps({'argv':sys.argv, 'config':json.loads(config.read_text(encoding='utf-8'))}), encoding='utf-8')
`);
}

test('PolyStrata foreground bootstrap extracts a missing tokenizer using the official API before serving', { skip: !existsSync(python) }, t => {
  const pack = polypack(t); installPythonMocks(pack);
  const launch = optionalEngineLauncher('polystrata', pack.model, { port: 18001 }, pack.directory, pack.program);
  const result = runPython(launch);
  assert.equal(result.status, 0, result.stderr);
  const configFile = launch.args[3], started = JSON.parse(readFileSync(join(dirname(configFile), 'started.json')));
  assert.equal(started.config.tokenizer, join(dirname(configFile), 'tokenizer'));
  assert.ok(started.argv.includes('--offline')); assert.ok(started.argv.includes('--no-api-key'));
  assert.equal(existsSync(join(dirname(pack.model.path), 'tokenizer')), false);
});

test('PolyStrata extraction or tokenizer validation failures never enter the server', { skip: !existsSync(python) }, t => {
  for (const opts of [{ badTokenizer: true }, { failExtract: true }]) {
    const pack = polypack(t); installPythonMocks(pack, opts);
    const launch = optionalEngineLauncher('polystrata', pack.model, { port: 18001 }, pack.directory, pack.program);
    const result = runPython(launch);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid tokenizer|no supported BPE/);
    assert.equal(existsSync(join(dirname(launch.args[3]), 'started.json')), false);
  }
});

test('QEngine bootstrap selects the installed official model profile DLL and keeps paths/options intact', { skip: !existsSync(python) }, t => {
  const { root, program } = qpack(t), modelDir = join(root, 'model with spaces'); mkdirSync(modelDir);
  put(join(root, 'server', 'model_profile.py'), "class Profile:\n    def __init__(self, model):\n        self.defaults = {'lib': 'build/libqflash_q35.so'}\n");
  put(join(root, 'build', 'qflash_q35.dll'));
  put(join(root, 'server', 'app.py'), "import json, os, sys\nfrom pathlib import Path\nPath(sys.argv[sys.argv.index('--model')+1], 'started.json').write_text(json.dumps({'argv':sys.argv,'lib':os.environ['QE_LIB'],'devices':os.environ['QE_DEVICES']}))\n");
  const launch = optionalEngineLauncher('qengine', { path: modelDir, alias: 'alias with spaces' }, { port: 18001, parallel: 3 }, root, program);
  assert.equal(launch.mode, 'direct'); assert.equal(launch.env.QE_KV_BITS, undefined);
  assert.equal(launch.env.FLASH_MAX_SEQS, '3');
  const result = runPython(launch, { QE_DEVICES: '0' });
  assert.equal(result.status, 0, result.stderr);
  const started = JSON.parse(readFileSync(join(modelDir, 'started.json')));
  assert.equal(started.lib, join(root, 'build', 'qflash_q35.dll'));
  assert.equal(started.argv[started.argv.indexOf('--served-name') + 1], 'alias with spaces');
  assert.equal(started.argv[started.argv.indexOf('--max-ctx') + 1], '8192');
});

test('QEngine does not fall back to a wrong DLL or start a Windows model requiring more cards', { skip: !existsSync(python) }, t => {
  for (const defaults of [{ lib: 'build/libunsupported.so' }, { lib: 'build_mistral5/libqmistral5.so', libs: { 1: 'build_mistral5_1/libqmistral5.so', 2: 'build_mistral5_2/libqmistral5.so' } }]) {
    const { root, program } = qpack(t), modelDir = join(root, 'model'); mkdirSync(modelDir);
    put(join(root, 'build', 'qengine.dll'));
    put(join(root, 'server', 'model_profile.py'), `class Profile:\n    def __init__(self, model):\n        import json\n        self.defaults = json.loads(${JSON.stringify(JSON.stringify(defaults))})\n`);
    // json numeric keys are strings; this still exercises rejecting the unsupported card count.
    const launch = optionalEngineLauncher('qengine', { path: modelDir, alias: 'test' }, { port: 18001 }, root, program);
    const result = runPython(launch, { QE_DEVICES: '0' });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /library is missing|multi-GPU/);
  }
});

test('source builds preserve built DLLs, never copy another .venv, and publish measured executable hashes', async t => {
  const directory = temporary(t), base = put(join(directory, 'base', 'bin', 'basalt.exe'));
  put(join(dirname(base), 'cublas64_13.dll'), 'old runtime'); put(join(dirname(base), 'cublasLt64_13.dll'), 'fallback runtime');
  put(join(dirname(dirname(base)), '.venv', 'do-not-copy'), 'foreign environment');
  const mock = recorder({ populate: root => { put(join(root, 'pyproject.toml'), '[project]\nname="mock"\nversion="0.0.0"'); put(join(root, 'uv.lock')); } });
  const result = await installSourceEngine(amperite, { directory, baseExecutable: base, runExecutable: mock.run });
  const root = dirname(dirname(result.executable));
  assert.equal(existsSync(join(root, '.venv', 'do-not-copy')), false);
  assert.equal(readFileSync(join(root, 'bin', 'cublas64_13.dll'), 'utf8'), 'built runtime');
  assert.equal(readFileSync(join(root, 'bin', 'cublasLt64_13.dll'), 'utf8'), 'fallback runtime');
  const component = JSON.parse(readFileSync(join(root, 'engine-component.json')));
  assert.equal(component.commit, commit); assert.equal(component.sha256, createHash('sha256').update(readFileSync(result.executable)).digest('hex'));
  assert.ok(mock.calls.some(call => call.args[0] === 'sync' && call.args.includes('--frozen')));
  assert.ok(mock.calls.some(call => call.exe === result.executable && call.args[0] === '--help'));
});

test('failed source build cleans only its new package and leaves prior installs/profile unchanged', async t => {
  const directory = temporary(t), previous = put(join(directory, 'packages', 'amperite', 'previous', 'keep'), 'active');
  const mock = recorder({ populate: root => { put(join(root, 'pyproject.toml')); put(join(root, 'uv.lock')); }, fail: exe => exe === 'powershell.exe' && new Error('MSVC unavailable') });
  await assert.rejects(installSourceEngine(amperite, { directory, runExecutable: mock.run }), /MSVC unavailable/);
  assert.equal(readFileSync(previous, 'utf8'), 'active');
  assert.deepEqual(readdirSync(join(directory, 'packages', 'amperite')), ['previous']);
});

test('unsupported source engines and incomplete dependency manifests fail explicitly', async t => {
  const directory = temporary(t), mock = recorder({ populate: () => {} });
  await assert.rejects(installSourceEngine({ id: 'other' }, { directory, runExecutable: mock.run }), /尚无受支持/);
  assert.equal(mock.calls.length, 0);
  await assert.rejects(installSourceEngine(amperite, { directory, runExecutable: mock.run }), /pyproject.toml/);
  assert.deepEqual(readdirSync(join(directory, 'packages', 'amperite')), []);
});
