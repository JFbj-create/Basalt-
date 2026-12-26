import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkBasaltUpdates, compareVersions, latestRelease, engineAsset, downloadVerified, installEngine, CLIENT_REPO, ENGINE_REPO } from '../server/basalt-updates.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { createEngineManager } from '../server/basalt-engines.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const bytes = Buffer.from('test release asset');
const digest = createHash('sha256').update(bytes).digest('hex');
const release = (tag = 'v0.10.0') => ({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: `basalt-${tag}-windows-x64.zip`, browser_download_url: `https://github.com/${ENGINE_REPO}/releases/download/${tag}/basalt-${tag}-windows-x64.zip`, digest: `sha256:${digest}`, size: bytes.length }] });
const response = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
async function temporary(t) { const root = await mkdtemp(join(tmpdir(), 'basalt-update-test-')); t.after(() => rm(root, { recursive: true, force: true })); return root; }
const waitJob = async control => { for (let n = 0; n < 100 && control.state().jobs.at(-1).state === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10)); return control.state().jobs.at(-1); };

test('release comparison handles numeric version segments and ignores prereleases', async () => {
  assert.equal(compareVersions('v0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.2.35', 'v0.2.35'), 0);
  assert.equal(compareVersions('bad', '0.2.35'), null);
  const result = await latestRelease(ENGINE_REPO, { fetcher: async () => response([{ ...release('v99.0.0'), prerelease: true }, release('v0.9.0'), release('v0.10.0'), { ...release('v55.0.0'), draft: true }]) });
  assert.equal(result.tag_name, 'v0.10.0');
});
test('client and engine checks use independent repositories and client bridge readiness', async () => {
  const seen = [];
  const report = await checkBasaltUpdates({ appVersion: '0.2.35', engineVersion: '0.9.0', appUpdater: { check: async () => ({ available: true, version: '0.2.36' }) }, fetcher: async url => { seen.push(url); return response(url.includes(CLIENT_REPO) ? [release('v0.2.36')] : [release()]); } });
  assert.equal(report.strata.status, 'available'); assert.equal(report.strata.canInstall, true);
  assert.equal(report.engine.status, 'available'); assert.equal(report.engine.latestVersion, 'v0.10.0');
  assert.ok(seen.every(url => url.startsWith('https://api.github.com/repos/')));
  assert.ok(seen.some(url => url.includes(CLIENT_REPO))); assert.ok(seen.some(url => url.includes(ENGINE_REPO)));
});
test('an empty client repository still permits independent engine checking', async () => {
  const report = await checkBasaltUpdates({ appVersion: '0.2.35', engineVersion: '0.9.0', fetcher: async url => response(url.includes(CLIENT_REPO) ? [] : [release('v0.9.0')]) });
  assert.equal(report.strata.status, 'no-releases'); assert.equal(report.engine.status, 'current');
});
test('failure of one release feed does not hide the other feed result', async () => {
  const report = await checkBasaltUpdates({ appVersion: '0.2.35', engineVersion: '0.9.0', fetcher: async url => url.includes(CLIENT_REPO) ? new Response('', { status: 429 }) : response([release()]) });
  assert.equal(report.strata.status, 'error'); assert.equal(report.engine.status, 'available');
});
test('client release with an unavailable update manifest cannot be installed', async () => {
  const report = await checkBasaltUpdates({ appVersion: '0.2.35', engineVersion: '0.9.0', appUpdater: { check: async () => ({ available: false }) }, fetcher: async url => response(url.includes(CLIENT_REPO) ? [release('v0.2.36')] : [release('v0.9.0')]) });
  assert.equal(report.strata.status, 'error'); assert.equal(report.strata.canInstall, false);
});
test('engine download selection rejects missing hashes and foreign repositories', () => {
  const missing = release(); delete missing.assets[0].digest;
  assert.throws(() => engineAsset(missing, 'x64'), /SHA-256/);
  const foreign = release(); foreign.assets[0].browser_download_url = 'https://example.org/engine.zip';
  assert.throws(() => engineAsset(foreign, 'x64'), /仓库/);
  assert.throws(() => engineAsset(release(), 'ia32'), /架构/);
});

test('engine inventory recovers versions from the installed directory and checks every visible engine', async t => {
  const root = await temporary(t), bundled = join(root, 'bundled'), llama = join(bundled, 'llama.cpp', 'vulkan');
  await mkdir(llama, { recursive: true }); await writeFile(join(llama, 'llama-server.exe'), 'fixture');
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({ engines: { 'llama.cpp': { version: 'b13504' } } }));
  const manager = createEngineManager({ directory: join(root, 'data'), bundledRoot: bundled, fetcher: async () => response([]) });
  const row = manager.state().engines.find(engine => engine.id === 'llama.cpp');
  assert.equal(row?.installed, true); assert.equal(row?.version, 'b13504');
  const checked = await manager.checkAll();
  assert.deepEqual(checked.engines.map(engine => engine.id), manager.state().engines.map(engine => engine.id));
  manager.close();
});
test('a corrupted mirror is discarded and the original download is SHA-256 verified', async t => {
  const root = await temporary(t), target = join(root, 'engine.zip'), seen = [];
  const asset = engineAsset(release(), 'x64');
  const result = await downloadVerified(asset, target, { mirrors: ['https://mirror.example/'], fetcher: async url => { seen.push(url); return new Response(url.startsWith('https://mirror.example/') ? Buffer.alloc(bytes.length) : bytes); } });
  assert.deepEqual(await readFile(target), bytes); assert.equal(seen.length, 2); assert.equal(result.source, 'github.com');
  assert.equal((await readdir(root)).some(name => name.endsWith('.part')), false);
});
test('failed validation leaves an existing downloaded file untouched', async t => {
  const root = await temporary(t), target = join(root, 'engine.zip'); await writeFile(target, 'original');
  await assert.rejects(downloadVerified(engineAsset(release(), 'x64'), target, { mirrors: [], fetcher: async () => new Response(Buffer.alloc(bytes.length)) }), /校验/);
  assert.equal(await readFile(target, 'utf8'), 'original');
});
test('cancellation before download does not touch disk or call a mirror', async t => {
  const root = await temporary(t), signal = AbortSignal.abort(); let called = false;
  await assert.rejects(downloadVerified(engineAsset(release(), 'x64'), join(root, 'engine.zip'), { signal, fetcher: async () => { called = true; } }));
  assert.equal(called, false); assert.deepEqual(await readdir(root), []);
});
test('a new engine is staged and validated before being selected, and a wrong version is discarded', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t), enginesDirectory = join(root, 'engines');
  const options = { enginesDirectory, installedVersion: '0.9.0', fetcher: async url => url.startsWith('https://api.github.com/') ? response([release()]) : new Response(bytes), extractArchive: async (_zip, stage) => { await mkdir(join(stage, 'bin'), { recursive: true }); await writeFile(join(stage, 'bin', 'basalt.exe'), 'fixture executable'); } };
  await assert.rejects(installEngine({ ...options, runExecutable: async () => ({ stdout: 'Basalt 0.9.0', stderr: '' }) }), /版本号/);
  assert.deepEqual(await readdir(enginesDirectory), []);
  const installed = await installEngine({ ...options, runExecutable: async () => ({ stdout: 'basalt 0.10.0', stderr: '' }) });
  assert.equal(installed.version, '0.10.0'); assert.equal(installed.restartRequired, true);
  assert.equal(await readFile(installed.executable, 'utf8'), 'fixture executable');
  assert.equal((await readdir(enginesDirectory)).length, 1);
});
test('engine update does not unload an adopted active model and selects new version for the next load', async t => {
  const root = await temporary(t), config = join(root, 'config.json'), pack = join(root, 'm.basalt'); await writeFile(pack, 'model');
  await writeFile(config, JSON.stringify({ models: [{ id: 'm', alias: 'm', name: 'Model', path: pack, port: 18509 }], engine_path: pack }));
  const oldConfig = process.env.BASALT_CONFIG, oldPort = process.env.BASALT_ATTACH_PORT;
  process.env.BASALT_CONFIG = config; process.env.BASALT_ATTACH_PORT = '18509';
  const requests = [];
  const control = createNativeControl({ directory: join(root, 'data'), fetcher: async url => { requests.push(url); return response({ engine: { model: 'm', version: '0.9.0', max_context: 8192 }, live: { state: 'generating', running: 1 }, requests: [] }); }, engineInstaller: async () => ({ executable: pack, version: '0.10.0', restartRequired: true }) });
  t.after(async () => { await control.close(); if (oldConfig === undefined) delete process.env.BASALT_CONFIG; else process.env.BASALT_CONFIG = oldConfig; if (oldPort === undefined) delete process.env.BASALT_ATTACH_PORT; else process.env.BASALT_ATTACH_PORT = oldPort; });
  await control.refresh(); const id = control.state().instances[0].id;
  control.operation('update-engine'); const job = await waitJob(control);
  assert.equal(job.state, 'done', job.error); assert.equal(control.state().instances[0].id, id);
  assert.equal(control.state().installed.engine.version, '0.10.0'); assert.equal(control.state().instances[0].metrics.engine.version, '0.9.0');
  assert.equal(requests.some(url => url.endsWith('/unload')), false);
});
test('client install is never applied after a failed signed download', async t => {
  const root = await temporary(t); let applied = false;
  const control = createNativeControl({ directory: root, appUpdater: { check: async () => ({ available: true, version: '0.2.36' }), download: async () => { throw new Error('invalid signature'); }, apply: async () => { applied = true; } } });
  t.after(() => control.close()); await control.refresh(); control.operation('update-strata'); const job = await waitJob(control);
  assert.equal(job.state, 'error'); assert.equal(applied, false); assert.match(job.error, /signature/);
  assert.equal((await readdir(root)).includes('basalt-update-resume.json'), false);
});
test('agent work is resumed if installation fails after the update pause', async t => {
  const root = await temporary(t), calls = [];
  const control = createNativeControl({ directory: root, beforeUpdate: async () => { calls.push('pause'); }, afterUpdate: async () => { calls.push('resume'); }, appUpdater: { check: async () => ({ available: true, version: '0.2.36' }), download: async () => { calls.push('download'); }, apply: async () => { calls.push('apply'); throw new Error('installer could not start'); } } });
  t.after(() => control.close()); await control.refresh(); control.operation('update-strata'); const job = await waitJob(control);
  assert.equal(job.state, 'error'); assert.deepEqual(calls, ['download', 'pause', 'apply', 'resume']);
  assert.equal((await readdir(root)).includes('basalt-update-resume.json'), false);
});
test('unsafe archive paths are rejected before any entry is extracted', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t), archive = join(root, 'unsafe.zip');
  const script = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Add-Type -AssemblyName System.IO.Compression; Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::Open($env:BASALT_TEST_ZIP,[IO.Compression.ZipArchiveMode]::Create); try { $entry=$zip.CreateEntry('../escaped.txt'); $writer=[IO.StreamWriter]::new($entry.Open()); $writer.Write('unsafe'); $writer.Dispose() } finally { $zip.Dispose() }";
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, env: { ...process.env, BASALT_TEST_ZIP: archive } });
  const zip = await readFile(archive), candidate = release(); candidate.assets[0].size = zip.length; candidate.assets[0].digest = 'sha256:' + createHash('sha256').update(zip).digest('hex');
  await assert.rejects(installEngine({ enginesDirectory: join(root, 'engines'), installedVersion: '0.9.0', fetcher: async url => url.startsWith('https://api.github.com/') ? response([candidate]) : new Response(zip), runExecutable: async () => { throw new Error('must never run an unsafe archive'); } }), /Unsafe ZIP path/);
  assert.equal((await readdir(root)).includes('escaped.txt'), false);
  assert.deepEqual(await readdir(join(root, 'engines')), []);
});
test('a failed Python dependency preparation never replaces the installed engine', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t), enginesDirectory = join(root, 'engines');
  await assert.rejects(installEngine({ enginesDirectory, installedVersion: '0.9.0', fetcher: async url => url.startsWith('https://api.github.com/') ? response([release()]) : new Response(bytes), extractArchive: async (_zip, stage) => { await mkdir(join(stage, 'bin'), { recursive: true }); await writeFile(join(stage, 'bin', 'basalt.exe'), 'fixture'); await writeFile(join(stage, 'pyproject.toml'), '[project]'); }, runExecutable: async (_file, args) => { if (args[0] === 'sync') throw new Error('offline dependency server'); return { stdout: 'tool version', stderr: '' }; } }), /Python 环境准备失败/);
  assert.deepEqual(await readdir(enginesDirectory), []);
});

test('Python dependencies are prepared and verified at the permanent engine path', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t), enginesDirectory = join(root, 'engines'), calls = [];
  const installed = await installEngine({ enginesDirectory, installedVersion: '0.9.0',
    fetcher: async url => url.startsWith('https://api.github.com/') ? response([release()]) : new Response(bytes),
    extractArchive: async (_zip, stage) => { await mkdir(join(stage, 'bin'), { recursive: true }); await writeFile(join(stage, 'bin', 'basalt.exe'), 'fixture'); await writeFile(join(stage, 'pyproject.toml'), '[project]'); },
    runExecutable: async (file, args, options) => { calls.push({ file, args, cwd: options.cwd }); return { stdout: 'basalt 0.10.0', stderr: '' }; },
  });
  const sync = calls.find(call => call.args[0] === 'sync');
  assert.ok(sync);
  assert.equal(sync.cwd.includes('.staging-'), false);
  assert.equal(installed.executable, join(sync.cwd, 'bin', 'basalt.exe'));
  assert.ok(calls.some(call => call.args[0] === 'doctor' && call.cwd === sync.cwd));
});

const adaRepo = 'KurrynDev13/Basalt-Ada', adaTag = 'v0.11.0-ada.3';
function adaRelease(repo = adaRepo) {
  const candidate = release(adaTag);
  candidate.assets[0].browser_download_url = candidate.assets[0].browser_download_url.replace(ENGINE_REPO, repo);
  return candidate;
}
async function adaOptions(t, options = {}) {
  const root = await temporary(t), enginesDirectory = join(root, 'engines'), old = join(root, 'previous', 'basalt.exe');
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, 'previous working engine');
  return {
    enginesDirectory, previousExecutable: old, installedVersion: 'v0.11.0-ada.2', repo: adaRepo, selectedRelease: adaRelease(),
    fetcher: async () => new Response(bytes),
    extractArchive: async (archive, target) => {
      assert.deepEqual(await readFile(archive), bytes);
      await mkdir(join(target, 'bin'), { recursive: true });
      await writeFile(join(target, 'bin', 'basalt.exe'), 'verified Ada executable');
    },
    runExecutable: async () => ({ stdout: 'v0.11.0 (abc1234)\n', stderr: '' }),
    ...options,
  };
}

for (const stdout of ['v0.11.0\n', 'v0.11.0 (abc1234)\r\n', 'v0.11.0 (abc1234-dirty)\n', 'v0.11.0-ada.3\n']) {
  test(`verified official Ada accepts its runtime version and records the release tag: ${stdout.trim()}`, { skip: process.platform !== 'win32' }, async t => {
    const options = await adaOptions(t, { runExecutable: async () => ({ stdout, stderr: '' }) });
    const installed = await installEngine(options);
    assert.equal(installed.version, adaTag);
    const receipt = JSON.parse(await readFile(join(dirname(installed.executable), 'engine-component.json'), 'utf8'));
    assert.equal(receipt.id, 'basalt-ada');
    assert.equal(receipt.repo, adaRepo);
    assert.equal(receipt.version, adaTag);
    assert.equal(receipt.tag, adaTag);
    assert.equal(receipt.runtimeVersion, stdout.match(/v([^\s]+)/)[1]);
    assert.equal(receipt.sha256, digest);
    assert.equal(await readFile(options.previousExecutable, 'utf8'), 'previous working engine');
    const manager = createEngineManager({ directory: join(dirname(options.enginesDirectory), 'profile'), bundledRoot: options.enginesDirectory });
    t.after(() => manager.close());
    manager.save('basalt-ada', { executable: installed.executable });
    assert.equal(manager.state().engines.find(row => row.id === 'basalt-ada').version, adaTag);
  });
}

test('Ada base-version acceptance rejects different versions, different Ada tags and incidental version text', { skip: process.platform !== 'win32' }, async t => {
  for (const stdout of ['v0.10.0 (abc1234)', 'v10.11.0', 'v0.11.00', 'v0.11.0-ada.99', 'CUDA runtime 0.11.0', 'unknown']) {
    const options = await adaOptions(t, { runExecutable: async () => ({ stdout, stderr: '' }) });
    await assert.rejects(installEngine(options), /版本号/, stdout);
    assert.deepEqual(await readdir(options.enginesDirectory), []);
    assert.equal(await readFile(options.previousExecutable, 'utf8'), 'previous working engine');
  }
});

test('Ada runtime-version compatibility is unavailable to other repositories', { skip: process.platform !== 'win32' }, async t => {
  const options = await adaOptions(t, { repo: ENGINE_REPO, selectedRelease: adaRelease(ENGINE_REPO) });
  await assert.rejects(installEngine(options), /版本号/);
  assert.deepEqual(await readdir(options.enginesDirectory), []);
});

test('Ada base-version compatibility never bypasses official hash or repository verification', { skip: process.platform !== 'win32' }, async t => {
  for (const scenario of ['corrupt download', 'missing digest', 'foreign repository']) {
    let extracted = false, ran = false;
    const candidate = adaRelease();
    if (scenario === 'missing digest') delete candidate.assets[0].digest;
    if (scenario === 'foreign repository') candidate.assets[0].browser_download_url = candidate.assets[0].browser_download_url.replace(adaRepo, 'foreign/engine');
    const options = await adaOptions(t, {
      selectedRelease: candidate,
      fetcher: async () => new Response(Buffer.alloc(bytes.length)),
      extractArchive: async () => { extracted = true; },
      runExecutable: async () => { ran = true; return { stdout: 'v0.11.0', stderr: '' }; },
    });
    await assert.rejects(installEngine(options), /校验|SHA-256|仓库/, scenario);
    assert.equal(extracted, false);
    assert.equal(ran, false);
    assert.equal(await readFile(options.previousExecutable, 'utf8'), 'previous working engine');
  }
});

test('Ada still prepares locked Python dependencies and rolls back a failed doctor check', { skip: process.platform !== 'win32' }, async t => {
  const calls = [], options = await adaOptions(t);
  const extractArchive = options.extractArchive;
  options.extractArchive = async (archive, target) => {
    await extractArchive(archive, target);
    await writeFile(join(target, 'pyproject.toml'), '[project]');
  };
  options.runExecutable = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === 'doctor') throw Error('mock Ada doctor failure');
    return { stdout: 'v0.11.0 (abc1234)', stderr: '' };
  };
  await assert.rejects(installEngine(options), /环境检查.*mock Ada doctor failure/);
  assert.ok(calls.some(call => call.args[0] === 'sync' && call.args.includes('--frozen')));
  assert.ok(calls.some(call => call.args[0] === 'doctor'));
  assert.deepEqual(await readdir(options.enginesDirectory), []);
  assert.equal(await readFile(options.previousExecutable, 'utf8'), 'previous working engine');
});
