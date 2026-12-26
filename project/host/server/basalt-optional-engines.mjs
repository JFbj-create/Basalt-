import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { preparePython, latestRelease, downloadVerified, extract, DOWNLOAD_MIRRORS } from './basalt-updates.mjs';
import { releaseList } from './basalt-release-check.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const controlRoot = join(appRoot, 'engines', 'strata', 'control');
const python = join(controlRoot, 'python', 'python.exe');
const networkTimeout = 60000;
const sourceCommandTimeout = 300000;
const dependencyTimeout = 300000;
const polyFiles = ['terminal/serve/server.py', 'terminal/tools/strata_tokenizer.py', 'terminal/requirements.txt'];

function packageRoot(program, marker) {
  let root = dirname(resolve(program));
  for (let n = 0; n < 5; n++) {
    if (existsSync(join(root, marker))) return root;
    const parent = dirname(root); if (parent === root) break; root = parent;
  }
  return null;
}

function pythonEnv(terminal) {
  return { ...process.env, PYTHONPATH: [join(dirname(terminal), 'python-deps'), terminal, join(terminal, 'tools')].join(delimiter), PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

function polyRuntimeEnv(program, terminal) {
  const env = terminal ? pythonEnv(terminal) : { ...process.env };
  const components = join(appRoot, 'engines', 'strata', 'components', 'engine');
  let shared = [];
  try {
    shared = readdirSync(components, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => join(components, entry.name)).filter(root => ['cublas64_13.dll', 'cublasLt64_13.dll'].every(file => existsSync(join(root, file))));
  } catch { /* Runtime probing below still reports a missing library. */ }
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = [...new Set([dirname(resolve(program)), ...shared, ...(env[pathKey] || '').split(delimiter)].filter(Boolean))].join(delimiter);
  return env;
}

// Embedded CPython's ._pth mode ignores PYTHONPATH, so set sys.path explicitly too.
function pythonPath(...paths) { return `import sys; sys.path[:0] = ${JSON.stringify(paths)}; `; }
function requireFiles(root, files) {
  for (const file of files) if (!existsSync(join(root, file)) || !statSync(join(root, file)).isFile()) throw new Error(`配套源码缺少 ${file}，请重新安装完整引擎。`);
}
function checkFlags(result, flags) {
  const help = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  const missing = flags.filter(flag => !help.includes(flag));
  if (missing.length) throw new Error(`引擎缺少当前启动参数 ${missing.join('、')}。`);
}

async function preparePolyDependencies(support, { runExecutable, signal, fetcher = fetch, extractArchive = extract, progress = () => {} }) {
  // Most core installations already have these exact pins. Check them without
  // changing shared Python; otherwise install only into this engine's overlay.
  const probe = fileURLToPath(new URL('./basalt-dependency-probe.py', import.meta.url));
  try {
    const checked = await runExecutable(python, [probe, join(support, 'terminal', 'requirements.txt')], {
      windowsHide: true, signal, timeout: 30000, env: { ...process.env, PYTHONPATH: '', PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (JSON.parse(checked.stdout).satisfied === true) { progress({ summary: '已验证现有 Python 依赖与上游版本完全匹配，正在验证服务端…' }); return; }
  } catch { signal?.throwIfAborted(); }
  // The bundled interpreter has neither pip nor ensurepip. uv can install wheels
  // into a private overlay without bootstrapping pip or modifying shared Python.
  let uv;
  for (const candidate of [join(support, 'uv', 'uv.exe'), process.env.BASALT_UV_PATH, 'uv.exe'].filter(Boolean)) {
    try { await runExecutable(candidate, ['--version'], { windowsHide: true, signal, timeout: 10000 }); uv = candidate; break; }
    catch { signal?.throwIfAborted(); }
  }
  if (!uv) {
    if (!['x64', 'arm64'].includes(process.arch)) throw new Error('PolyStrata Python 依赖尚不支持此平台。');
    const release = await latestRelease('astral-sh/uv', { fetcher, signal });
    const name = `uv-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc.zip`;
    const asset = release?.assets?.find(item => item.name === name);
    const digest = /^sha256:([a-f\d]{64})$/i.exec(asset?.digest || '')?.[1].toLowerCase();
    if (!digest || !asset.browser_download_url?.startsWith(`https://github.com/astral-sh/uv/releases/download/${release.tag_name}/`)) throw new Error('无法获取 Python 环境工具的官方 SHA-256，已停止安装。');
    const archive = join(support, `.uv-${randomUUID()}.zip`), stage = join(support, `.uv-${randomUUID()}`);
    try {
      await downloadVerified({ ...asset, sha256: digest }, archive, { fetcher, signal, resume: true,
        onProgress: value => progress({ ...value, summary: '正在下载并校验 Python 环境工具…' }) });
      progress({ summary: '正在解压 Python 环境工具…' });
      await extractArchive(archive, stage, signal);
      requireFiles(stage, ['uv.exe']);
      await rename(stage, join(support, 'uv'));
      uv = join(support, 'uv', 'uv.exe');
    } finally { await rm(archive, { force: true }); await rm(stage, { recursive: true, force: true }); }
  }
  progress({ summary: '正在安装并验证 PolyStrata 的 Python 依赖…' });
  const installSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(dependencyTimeout)]);
  await runExecutable(uv, ['pip', 'install', '--python', python, '--target', join(support, 'python-deps'), '--only-binary', ':all:', '-r', join(support, 'terminal', 'requirements.txt')], {
    cwd: support, windowsHide: true, signal: installSignal, timeout: dependencyTimeout, maxBuffer: 4 * 1024 ** 2,
    env: { ...process.env, UV_HTTP_TIMEOUT: '30', UV_HTTP_RETRIES: '3', UV_CACHE_DIR: join(support, '.uv-cache'), UV_LINK_MODE: 'copy', UV_PYTHON_DOWNLOADS: 'never', UV_NO_PROGRESS: '1' },
  });
}

async function prepareSourceGit(target, { runExecutable, signal, fetcher = fetch, extractArchive = extract, progress = () => {} }) {
  // Downloads already have connection/stall deadlines and source retries. A
  // whole-stage timer used to abort healthy transfers after a mirror retry.
  // Metadata, extraction and executable probes keep their own bounded limits.
  signal?.throwIfAborted();
  const privateRoot = join(dirname(target), '.basalt-git');
  const gitCandidates = [process.env.BASALT_GIT_PATH, join(privateRoot, 'cmd', 'git.exe'), ...[appRoot, dirname(appRoot)].flatMap(root => ['cmd', 'bin', 'mingw64/bin'].map(bin => join(root, 'tools', 'Git', bin, 'git.exe')))].filter(candidate => candidate && existsSync(candidate));
  for (const candidate of [...new Set([...gitCandidates, 'git.exe'])]) {
    try { await runExecutable(candidate, ['--version'], { windowsHide: true, signal, timeout: 10000 }); return candidate; }
    catch { signal?.throwIfAborted(); }
  }
  if (!['x64', 'arm64'].includes(process.arch)) throw new Error('此平台暂不支持自动准备 Git 组件。');
  progress({ summary: '未检测到 Git，正在下载并校验引擎专用 Git 组件…' });
  // Git for Windows uses vX.Y.Z.windows.N, not the client's semver release filter.
  const releases = await releaseList('git-for-windows/git', { fetcher, signal });
  const release = releases.find(item => !item.draft && !item.prerelease && /^v\d+\.\d+\.\d+\.windows\.\d+$/.test(item.tag_name || ''));
  const architecture = process.arch === 'arm64' ? 'arm64' : '64-bit';
  const asset = release?.assets?.find(item => new RegExp(`^MinGit-[\\d.]+-${architecture}\\.zip$`).test(item.name || ''));
  const digest = /^sha256:([a-f\d]{64})$/i.exec(asset?.digest || '')?.[1].toLowerCase();
  const expectedUrl = `https://github.com/git-for-windows/git/releases/download/${release?.tag_name}/${asset?.name}`;
  if (!digest || asset.browser_download_url !== expectedUrl || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 256 * 1024 ** 2) throw new Error('无法获取 Git 组件的官方安装包或 SHA-256，已停止安装。');
  const archive = `${privateRoot}-${randomUUID()}.zip`, stage = `${privateRoot}.staging-${randomUUID()}`;
  let phase = '下载引擎专用 Git 组件';
  try {
    await downloadVerified({ ...asset, sha256: digest }, archive, { fetcher, signal, resume: true, onProgress: value => progress({ ...value, summary: '正在下载引擎专用 Git 组件…' }) });
    phase = '解压并验证引擎专用 Git 组件';
    progress({ summary: '正在解压并验证引擎专用 Git 组件…' });
    await extractArchive(archive, stage, signal);
    requireFiles(stage, ['cmd/git.exe']);
    await runExecutable(join(stage, 'cmd', 'git.exe'), ['--version'], { windowsHide: true, signal, timeout: 10000 });
    await writeFile(join(stage, 'basalt-component-receipt.json'), JSON.stringify({ repo: 'git-for-windows/git', version: release.tag_name, sha256: digest }, null, 2));
    signal?.throwIfAborted();
    // Never replace a pre-existing private installation which failed its probe.
    await rename(stage, privateRoot);
    return join(privateRoot, 'cmd', 'git.exe');
  } catch (error) {
    signal?.throwIfAborted();
    const detail = /timeout|timed out|aborted/i.test(`${error.name} ${error.message}`)
      ? '连接或操作超时，请检查网络后重试。' : error.message;
    throw new Error(`${phase}失败：${detail}`, { cause: error });
  } finally { await rm(archive, { force: true }); await rm(stage, { recursive: true, force: true }); }
}

async function checkoutSource(repo, target, ref, options) {
  const { runExecutable, sparse, required = [] } = options;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('上游源码仓库无效。');
  const gitProgram = await prepareSourceGit(target, options);
  options.progress?.({ summary: '正在拉取配套源码并校验版本…' });
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(sourceCommandTimeout * (DOWNLOAD_MIRRORS.length + 1))]);
  signal.throwIfAborted();
  const run = async (cwd, args) => {
    const abort = new AbortController();
    const task = runExecutable(gitProgram, args, {
      cwd, windowsHide: true, signal: abort.signal, timeout: sourceCommandTimeout + 10000, maxBuffer: 8 * 1024 ** 2,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '20' },
    });
    let stopping, timedOut = false;
    const stop = () => stopping ??= (async () => {
      // execFile's Windows timeout kills only git.exe, leaving its HTTPS child
      // holding the repository locks. Stop our own complete tree first.
      if (process.platform === 'win32' && Number.isSafeInteger(task.child?.pid)) await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(task.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve()));
      abort.abort(signal.aborted ? signal.reason : new Error('配套源码下载超时。'));
    })();
    const onAbort = () => { void stop(); };
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; void stop(); }, sourceCommandTimeout); timer.unref?.();
    if (signal.aborted) void stop();
    try { return await task; }
    catch (error) { signal.throwIfAborted(); if (timedOut) throw new Error('配套源码下载超时，请重试。', { cause: error }); throw error; }
    finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); if (stopping) await stopping; }
  };
  // Retry dependencies against a completed checkout without resetting existing files.
  if (existsSync(target)) {
    const receipt = JSON.parse(readFileSync(join(target, 'basalt-source-receipt.json'), 'utf8'));
    if (receipt.repo !== repo || receipt.ref !== ref || !/^[a-f0-9]{40}$/.test(receipt.commit || '')) throw new Error('已有配套源码的版本记录不匹配，请安装到新目录。');
    const head = String((await run(target, ['rev-parse', 'HEAD'])).stdout).trim();
    if (head !== receipt.commit) throw new Error('已有配套源码提交与安装记录不匹配。');
    requireFiles(target, required);
    return head;
  }
  const origin = `https://github.com/${repo}.git`;
  const sources = [...DOWNLOAD_MIRRORS.map(mirror => mirror + origin), origin];
  let sourceError;
  for (const [index, source] of sources.entries()) {
    signal.throwIfAborted();
    if (index) options.progress?.({ summary: `源码连接中断，正在通过已有备用线路重试（${index}/${sources.length - 1}）…` });
    const stage = `${target}.staging-${randomUUID()}`;
    await mkdir(stage, { recursive: true });
    try {
      const git = args => run(stage, args);
      await git(['init']);
      await git(['remote', 'add', 'origin', source]);
      if (sparse) { await git(['sparse-checkout', 'init', '--cone']); await git(['sparse-checkout', 'set', sparse]); }
      // Fetch this one revision in full: blob:none defers hundreds of network
      // requests to checkout, where progress and retry deadlines are lost.
      await git(['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=20', 'fetch', '--depth', '1', '--no-tags', 'origin', ref]);
      await git(['checkout', '--detach', 'FETCH_HEAD']);
      const commit = String((await git(['rev-parse', 'HEAD'])).stdout).trim();
      if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('无法校验上游源码提交。');
      requireFiles(stage, required);
      await writeFile(join(stage, 'basalt-source-receipt.json'), JSON.stringify({ repo, ref, commit }, null, 2));
      signal.throwIfAborted();
      await rename(stage, target);
      return commit;
    } catch (error) { signal.throwIfAborted(); sourceError = error; }
    finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(error => {
        options.progress?.({ summary: `源码暂存目录暂未清理：${error.message}` });
      });
    }
  }
  throw sourceError;
}

export async function prepareOptionalEngine(definition, target, program, options) {
  const { verifyOnly, runExecutable, signal, progress = () => {}, release } = options;
  if (definition.id === 'qengine') {
    const root = packageRoot(program, 'server/app.py');
    if (!root || !existsSync(join(root, 'build'))) throw new Error('QEngine 便携包缺少 server/app.py 或原生引擎目录。');
    const env = { ...process.env, PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
    // Official Windows text packages exclude torch/torchvision/safetensors.
    // Import the real entry, including its split core/formats/features modules.
    const prefix = pythonPath(join(root, 'server'));
    await runExecutable(program, ['-c', prefix + 'import app; import tokenizers, jinja2, llguidance, httpx'], { cwd: root, windowsHide: true, env, signal, timeout: 30000 });
    const help = await runExecutable(program, ['-c', prefix + 'import runpy; runpy.run_module("app", run_name="__main__")', '--help'], { cwd: root, windowsHide: true, env, signal, timeout: 30000 });
    checkFlags(help, ['--model', '--host', '--port', '--metrics-port', '--served-name', '--max-ctx', '--vision']);
  }
  if (definition.id !== 'polystrata') return;
  const root = verifyOnly ? packageRoot(program, 'support/terminal/serve/server.py') : dirname(resolve(program));
  if (!root) throw new Error('PolyStrata 配套 HTTP 服务端缺失，请重新安装完整引擎。');
  const support = join(root, 'support'), terminal = join(support, 'terminal');
  if (!verifyOnly) {
    const tag = release?.tag_name || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*$/.test(tag) || tag.includes('..') || tag.split('/').some(part => part.endsWith('.lock') || part.endsWith('.'))) throw new Error('PolyStrata 源码版本无效。');
    progress({ summary: '正在准备与原生引擎同版本的 PolyStrata 服务端…' });
    await checkoutSource(definition.repo, support, `refs/tags/${tag}`, { ...options, sparse: 'terminal', required: polyFiles });
    if (!existsSync(python)) throw new Error('客户端内置 Python 运行组件缺失。');
    progress({ summary: '正在安装此版本 PolyStrata 服务端的官方 Python 依赖…' });
    try { await preparePolyDependencies(support, options); }
    catch (error) {
      if (/timeout|timed out|AbortError/i.test(`${error.name} ${error.message}`) && !signal?.aborted) throw new Error('PolyStrata 的 Python 依赖准备超时，请检查网络后重试。', { cause: error });
      throw error;
    }
  }
  requireFiles(support, polyFiles);
  const runtime = python;
  if (!existsSync(runtime)) throw new Error('PolyStrata Python 运行组件缺失。');
  const prefix = pythonPath(join(support, 'python-deps'), terminal, join(terminal, 'tools'));
  const opts = { cwd: terminal, windowsHide: true, env: polyRuntimeEnv(program, terminal), signal, timeout: 30000 };
  await runExecutable(runtime, ['-c', prefix + 'import serve.server; import strata_tokenizer'], opts);
  const help = await runExecutable(runtime, ['-c', prefix + 'import runpy; runpy.run_module("serve.server", run_name="__main__")', '--help'], opts);
  checkFlags(help, ['--engine', '--config', '--host', '--port', '--parallel', '--offline', '--no-api-key']);
  let nativeHelp;
  try { nativeHelp = await runExecutable(program, ['--help'], { cwd: dirname(program), windowsHide: true, env: polyRuntimeEnv(program), signal, timeout: 30000 }); }
  catch (error) {
    // The official PolyStrata executable prints its complete usage and exits 2
    // for --help. DLL failures and other exit codes must still fail validation.
    if (error.code !== 2) throw error;
    nativeHelp = error;
  }
  checkFlags(nativeHelp, ['--model', '--serve', '--max-context', '--kv']);
}

export async function installSourceEngine(definition, { directory, signal, progress = () => {}, runExecutable, baseExecutable, fetcher }) {
  if (definition.id !== 'amperite') throw new Error('此引擎尚无受支持的源码构建流程。');
  const builder = fileURLToPath(new URL('../../scripts/Build-OptionalEngine.ps1', import.meta.url));
  const packagedBuilder = fileURLToPath(new URL('./build-optional-engine.ps1', import.meta.url));
  const buildScript = existsSync(packagedBuilder) ? packagedBuilder : builder;
  if (!existsSync(buildScript)) throw new Error('客户端缺少 Amperite 源码构建脚本。');
  const root = join(directory, 'packages', definition.id, `source-${randomUUID()}`);
  try {
    progress({ summary: 'Amperite 正在获取源码；需要 MSVC、CUDA 13、CMake 与 Ninja，Windows 构建仍需本机验证。' });
    const commit = await checkoutSource(definition.repo, root, 'HEAD', { runExecutable, signal, fetcher, progress });
    // A copied .venv may retain absolute paths and another engine's packages.
    requireFiles(root, ['pyproject.toml', 'uv.lock']);
    await runExecutable('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', buildScript, '-SourceDirectory', root, '-InstallRoot', appRoot], { windowsHide: true, signal, timeout: 4 * 3600000, maxBuffer: 16 * 1024 ** 2 });
    const executable = join(root, 'bin', 'basalt.exe');
    if (!existsSync(executable)) throw new Error('Amperite 编译未生成 basalt.exe，请查看构建日志。');
    if (baseExecutable) for (const name of ['cublas64_13.dll', 'cublasLt64_13.dll']) {
      const from = join(dirname(baseExecutable), name), to = join(root, 'bin', name);
      if (!existsSync(to) && existsSync(from)) await cp(from, to);
    }
    const setupSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(networkTimeout)]);
    await preparePython(root, { enginesDirectory: join(directory, 'packages', definition.id), fetcher, signal: setupSignal, onProgress: progress, runExecutable });
    await runExecutable(executable, ['--version'], { cwd: root, windowsHide: true, signal, timeout: 30000 });
    const help = await runExecutable(executable, ['--help'], { cwd: root, windowsHide: true, signal, timeout: 30000 });
    checkFlags(help, ['--model', '--serve', '--max-context']);
    signal?.throwIfAborted();
    const sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
    await writeFile(join(root, 'engine-component.json'), JSON.stringify({ id: definition.id, version: `source-${commit.slice(0, 12)}`, commit, sha256 }, null, 2));
    return { executable, version: `source-${commit.slice(0, 12)}` };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

// Official Windows packages contain <target>.dll; Linux profiles name lib<target>.so.
// Use the installed upstream Profile and refuse missing model-specific libraries.
const qengineStart = `
import os, sys, runpy
from pathlib import Path
root, model = Path(sys.argv[1]), sys.argv[2]
sys.path.insert(0, str(root / 'server'))
from model_profile import Profile
profile = Profile(model)
defaults = profile.defaults
devices = os.environ.get('QE_DEVICES') or '0'
os.environ['QE_DEVICES'] = devices
cards = len([d for d in devices.split(',') if d.strip()])
libs = defaults.get('libs', {})
if libs and (cards not in libs and cards != 3 or cards == 1):
    raise SystemExit('QEngine: this Windows model profile needs a supported multi-GPU configuration')
name = Path(libs.get(cards) or defaults['lib']).name
if name.startswith('lib') and name.endswith('.so'):
    name = name[3:-3] + '.dll'
native = root / 'build' / name
if native.suffix != '.dll' or not native.is_file():
    raise SystemExit('QEngine: official Windows engine library is missing: ' + str(native))
os.environ['QE_LIB'] = str(native)
script = root / 'server' / 'app.py'
sys.argv = [str(script), '--model', model, *sys.argv[3:]]
runpy.run_path(str(script), run_name='__main__')
`;

// Foreground only: the official server owns its native --serve child and shutdown.
// Tokenizer extraction is local-only and confined to this launch's directory.
const polyStart = `
import json, sys, runpy
from pathlib import Path
terminal, config_file, model = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
sys.path[:0] = [str(terminal.parent / 'python-deps'), str(terminal), str(terminal / 'tools')]
import strata_tokenizer as ST
cfg = json.loads(config_file.read_text(encoding='utf-8'))
compat = runpy.run_path(${JSON.stringify(fileURLToPath(new URL('./basalt_poly_compat.py', import.meta.url)))})
cfg = compat['adapt_config'](cfg, compat['native_flags'](cfg['exe']))
config_file.write_text(json.dumps(cfg, ensure_ascii=False), encoding='utf-8')
tpath = Path(cfg['tokenizer'])
if not (tpath / 'vocab.json').is_file() or not any((tpath / n).is_file() for n in ('merges.json', 'merges.txt')):
    ST.extract(model, config_file.parent)
    tpath = config_file.parent / 'tokenizer'
    cfg['tokenizer'] = str(tpath)
    config_file.write_text(json.dumps(cfg, ensure_ascii=False), encoding='utf-8')
ST.Tokenizer.from_dir(tpath)
sys.argv = ['serve.server', '--engine', 'strata', '--config', str(config_file), *sys.argv[4:]]
runpy.run_module('serve.server', run_name='__main__')
`;

export function optionalEngineLauncher(id, model, options, directory, program) {
  if (id === 'qengine') {
    const root = packageRoot(program, 'server/app.py');
    if (!root) throw new Error('QEngine 安装不完整。');
    const modelRoot = statSync(model.path).isDirectory() ? resolve(model.path) : dirname(resolve(model.path));
    const parallel = String(options.parallel || 1);
    return { mode: 'direct', executable: program, cwd: root, args: ['-c', qengineStart, root, modelRoot, '--host', '127.0.0.1', '--port', String(options.port), '--metrics-port', '0', '--served-name', model.alias, '--max-ctx', String(options.context ?? model.max_context ?? 8192), '--vision', options.vision === 'yes' ? '1' : '0'], env: { PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', QE_MAX_SEQS: parallel, FLASH_MAX_SEQS: parallel, M5_SLOTS: parallel, GLIMMER_SLOTS: parallel } };
  }
  if (id !== 'polystrata') return null;
  const root = packageRoot(program, 'support/terminal/serve/server.py');
  if (!root || !existsSync(python)) throw new Error('PolyStrata 配套服务端或 Python 缺失，请重新安装此引擎。');
  const originalFile = model.strataConfig?.path && resolve(model.strataConfig.path);
  const original = originalFile ? JSON.parse(readFileSync(originalFile, 'utf8').replace(/^\uFEFF/, '')) : {};
  const cwd = original.cwd ? resolve(dirname(originalFile), original.cwd) : originalFile ? dirname(originalFile) : dirname(resolve(program));
  const candidates = [original.tokenizer && resolve(cwd, original.tokenizer), join(dirname(resolve(model.path)), 'tokenizer'), dirname(resolve(model.path))].filter(Boolean);
  const tokenizer = candidates.find(path => existsSync(join(path, 'vocab.json')) && ['merges.json', 'merges.txt'].some(name => existsSync(join(path, name))));
  const terminal = join(root, 'support', 'terminal');
  const args = ['--model', resolve(model.path), '--max-context', String(options.context ?? model.max_context ?? 8192), '--kv', 'q8_0'];
  const config = { ...original, exe: resolve(program), cwd, args, args_written: args.slice(), user_args: args.slice(), model_name: model.alias, parallel: options.parallel || 1, open_browser: false, api_key: '' };
  if (options.vision !== 'yes') { delete config.vision; config.ui_vision_enabled = false; }
  else if (!original.vision) throw new Error('PolyStrata 图片识别需要其原生视觉配置，请先准备对应模型与投影器。');
  // A second load cannot rewrite an active server's config or tokenizer.
  const runDirectory = join(resolve(directory), `poly-${randomUUID()}`);
  config.tokenizer = tokenizer || join(runDirectory, 'tokenizer');
  config.log = join(runDirectory, 'engine.log');
  mkdirSync(runDirectory, { recursive: true });
  const file = join(runDirectory, 'poly-run.json'); writeFileSync(file, JSON.stringify(config, null, 2));
  return { mode: 'direct', executable: python, cwd: terminal, args: ['-c', polyStart, terminal, file, resolve(model.path), '--host', '127.0.0.1', '--port', String(options.port), '--parallel', String(options.parallel || 1), '--offline', '--no-api-key'], env: polyRuntimeEnv(program, terminal) };
}
