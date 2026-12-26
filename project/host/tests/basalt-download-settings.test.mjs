import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createDownloadEngine, DOWNLOAD_DEFAULTS, transferProfile } from '../server/basalt-transfer.mjs';

const MB = 1024 ** 2;
function fixture(t, spawnProcess) {
  const directory = mkdtempSync(join(tmpdir(), 'basalt-transfer-settings-'));
  const executable = join(directory, 'swiftfetch.exe');
  writeFileSync(executable, 'test fixture');
  const engine = createDownloadEngine({ directory, executable, spawnProcess });
  t.after(() => { engine.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, executable, engine };
}
function fakeProcess(run) {
  return (executable, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 1); return true; };
    queueMicrotask(() => run({ executable, args, options, child }));
    return child;
  };
}

test('new download preferences persist, reject invalid input atomically and upgrade legacy settings', t => {
  const { directory, executable, engine } = fixture(t);
  const custom = { connectionMode: 'fixed', chunkMiB: 16, memoryPercent: 12, workerThreads: 6, retryDelayMs: 200, resume: false };
  engine.save(custom);
  assert.deepEqual(engine.state().settings, { ...DOWNLOAD_DEFAULTS, ...custom });
  for (const input of [{ chunkMiB: 2 }, { connectionMode: 'unknown' }, { memoryPercent: 26 }, { workerThreads: 0 }, { retryDelayMs: -1 }, { resume: 'false' }]) {
    assert.throws(() => engine.save({ ...input, connections: 32 }));
    assert.equal(engine.state().settings.connections, 128);
  }
  const reopened = createDownloadEngine({ directory, executable }); t.after(() => reopened.close());
  assert.deepEqual(reopened.state().settings, engine.state().settings);
  writeFileSync(join(directory, 'download-engine.json'), JSON.stringify({ connections: 64, maxFiles: 3 }));
  const legacy = createDownloadEngine({ directory, executable }); t.after(() => legacy.close());
  assert.deepEqual(legacy.state().settings, { ...DOWNLOAD_DEFAULTS, connections: 64, maxFiles: 3 });
  legacy.save(DOWNLOAD_DEFAULTS); assert.deepEqual(legacy.state().settings, DOWNLOAD_DEFAULTS);
});

test('manual connections, chunk size and memory budget affect the effective transfer profile', () => {
  const options = { ...DOWNLOAD_DEFAULTS, connectionMode: 'fixed', chunkMiB: 8, memoryPercent: 10 };
  assert.deepEqual(transferProfile(32 * MB, 256, 32 * 1024 ** 3, options), { connections: 256, maxConnections: 256, baseChunk: 8 * MB });
  assert.equal(transferProfile(32 * MB, 256, 1024 ** 3, options).connections, 17);
  assert.equal(transferProfile(32 * MB, 256, 1024 ** 3, { ...options, memoryPercent: 20 }).connections, 34);
  assert.equal(transferProfile(8 * 1024 ** 3, 128, 4 * 1024 ** 3, { ...DOWNLOAD_DEFAULTS, chunkMiB: 16 }).connections, 54,
    'the user\'s 16 MiB ranges no longer reduce concurrency to 20 buffered ranges');
});

test('unknown-size transfers can discover bandwidth up to the saved ceiling without bypassing memory limits', () => {
  const profile = transferProfile(undefined, 128, 16 * 1024 ** 3);
  assert.equal(profile.connections, 128);
  assert.ok(profile.maxConnections <= 128);
  const constrained = transferProfile(undefined, 128, 256 * MB);
  assert.ok(constrained.connections < profile.connections);
});

test('redirect resolution runs only in SwiftFetch so configured proxies and original source order apply from the first request', async t => {
  const calls = [], payload = Buffer.from('redirected model');
  const { directory, engine } = fixture(t, fakeProcess(call => {
    calls.push(call);
    writeFileSync(call.args[call.args.indexOf('--output') + 1], payload);
    call.child.emit('close', 0);
  }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw Error('host HTTP bypasses configured downloader proxy'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  engine.save({ proxy: 'http://127.0.0.1:3128', retries: 0 });
  await engine.download({ urls: ['https://hf-mirror.com/owner/model/resolve/main/weights.gguf'], target: join(directory, 'model'), size: payload.length });
  assert.equal(calls[0].args[calls[0].args.indexOf('--url') + 1], 'https://hf-mirror.com/owner/model/resolve/main/weights.gguf');
  assert.equal(calls[0].args[calls[0].args.indexOf('--proxy') + 1], 'http://127.0.0.1:3128');
});

test('saved settings reach SwiftFetch arguments and environment; resume can be disabled globally', async t => {
  const calls = [], payload = Buffer.from('verified download');
  const { directory, engine } = fixture(t, fakeProcess(call => {
    calls.push(call);
    writeFileSync(call.args[call.args.indexOf('--output') + 1], payload);
    call.child.emit('close', 0);
  }));
  engine.save({ connectionMode: 'fixed', connections: 4, chunkMiB: 8, memoryPercent: 12, workerThreads: 7, resume: false });
  const target = join(directory, 'model.bin');
  await engine.download({ urls: ['https://first.example/model'], target, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex'), resume: true });
  assert.equal(calls[0].args[calls[0].args.indexOf('--base-chunk') + 1], String(8 * MB));
  assert.equal(calls[0].args[calls[0].args.indexOf('--connections') + 1], '4');
  assert.equal(calls[0].options.env.SF_WORKER_THREADS, '7');
  assert.equal(calls[0].options.env.SF_SAFE_HTTP, '1');
  assert.equal(calls[0].options.env.SF_ADAPTIVE_HTTP, '0');
  assert.ok(calls[0].args.includes('--no-resume'));
  assert.deepEqual(readFileSync(target), payload);
  engine.save({ resume: true });
  await engine.download({ urls: ['https://first.example/model'], target: join(directory, 'resumed.bin'), size: payload.length });
  assert.ok(!calls[1].args.includes('--no-resume'));
  assert.equal(calls[1].args[calls[1].args.indexOf('--output') + 1], join(directory, 'resumed.bin.swiftfetch-part'));
  engine.save({ connectionMode: 'adaptive' });
  await engine.download({ urls: ['https://first.example/model'], target: join(directory, 'adaptive.bin'), size: payload.length });
  assert.equal(calls[2].options.env.SF_ADAPTIVE_HTTP, '1');
});

test('fallback preserves original URL order, retries are bounded and corrupt content never replaces a file', async t => {
  const urls = ['https://first.example/model', 'https://second.example/model'], calls = [];
  const { directory, engine } = fixture(t, fakeProcess(call => { calls.push(call.args[call.args.indexOf('--url') + 1]); writeFileSync(call.args[call.args.indexOf('--output') + 1], 'corrupt'); call.child.emit('close', 0); }));
  engine.save({ retries: 2, retryDelayMs: 0 });
  const target = join(directory, 'model'); writeFileSync(target, 'original');
  await assert.rejects(engine.download({ urls, target, sha256: '0'.repeat(64) }), /SHA-256/);
  assert.deepEqual(calls, [...urls, ...urls]);
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.equal(engine.state().active, 0);
});

test('server-directed cooldown extends the stall deadline instead of restarting a healthy rate-limited transfer', async t => {
  const deadlines = [], original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay >= 30000) deadlines.push(delay);
    return original(callback, delay, ...args);
  };
  t.after(() => { globalThis.setTimeout = original; });
  const payload = Buffer.from('cooldown verified');
  const { directory, engine } = fixture(t, fakeProcess(call => {
    call.child.stdout.write(JSON.stringify({ downloaded: 0, total: payload.length, state: 'waiting', eta_sec: 120 }) + '\n');
    writeFileSync(call.args[call.args.indexOf('--output') + 1], payload);
    call.child.emit('close', 0);
  }));
  engine.save({ stallSeconds: 30 });
  await engine.download({ urls: ['https://first.example/model'], target: join(directory, 'cooldown.bin'), size: payload.length });
  assert.ok(deadlines.includes(30000));
  assert.ok(deadlines.includes(150000), '120-second server cooldown plus 30-second inactivity budget');
});

const binary = fileURLToPath(new URL('../../engines/swiftfetch/swiftfetch.exe', import.meta.url));
test('HTML probe errors skip duplicate retries, proceed to the next original source and publish phases', async t => {
  const seen = [], progress = [], data = Buffer.from('verified model');
  const { directory, engine } = fixture(t, fakeProcess(({ args, child }) => {
    const url = args[args.indexOf('--url') + 1]; seen.push(url);
    if (url.includes('first.example')) { child.stderr.write(JSON.stringify({ error: '前置探测失败: 下载来源返回网页而非文件', state: 'failed' })); child.emit('close', 1); }
    else { writeFileSync(args[args.indexOf('--output') + 1], data); child.emit('close', 0); }
  }));
  engine.save({ retries: 4, retryDelayMs: 0 });
  await engine.download({ urls: ['https://first.example/model', 'https://second.example/model'], target: join(directory, 'model'), size: data.length, onProgress: p => progress.push(p.phase) });
  assert.deepEqual(seen, ['https://first.example/model', 'https://second.example/model']);
  assert.ok(progress.includes('connecting')); assert.ok(progress.includes('retrying')); assert.ok(progress.includes('verifying')); assert.equal(progress.at(-1), 'done');
});

test('deterministic HTML failures are summarized once per source rather than repeated five times', async t => {
  let attempts = 0;
  const { directory, engine } = fixture(t, fakeProcess(({ child }) => {
    attempts++; child.stderr.write(JSON.stringify({ error: '下载来源返回网页而非文件', state: 'failed' })); child.emit('close', 1);
  }));
  engine.save({ retries: 5, retryDelayMs: 0 });
  await assert.rejects(engine.download({ urls: ['https://first.example/model'], target: join(directory, 'model') }), error => !error.message.includes('"state"') && /返回网页/.test(error.message));
  assert.equal(attempts, 1);
});
test('bundled SwiftFetch completes a local multi-range download with configured segments and SHA-256', { skip: process.platform !== 'win32' || !existsSync(binary), timeout: 30000 }, async t => {
  const data = Buffer.alloc(12 * MB, 0x5a), ranges = [];
  const server = createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    res.setHeader('accept-ranges', 'bytes'); res.setHeader('content-type', 'application/octet-stream');
    if (req.method === 'HEAD') { res.setHeader('content-length', data.length); return res.end(); }
    if (!match) { res.setHeader('content-length', data.length); return res.end(data); }
    const start = Number(match[1]), end = Math.min(Number(match[2]), data.length - 1); ranges.push([start, end]);
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
    res.end(data.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const directory = mkdtempSync(join(tmpdir(), 'basalt-transfer-local-'));
  const engine = createDownloadEngine({ directory, executable: binary });
  t.after(() => { engine.close(); rmSync(directory, { recursive: true, force: true }); });
  engine.save({ connectionMode: 'fixed', connections: 4, chunkMiB: 4, workerThreads: 2, retries: 0, resume: false });
  const target = join(directory, 'download.bin');
  await engine.download({ urls: [`http://127.0.0.1:${server.address().port}/model`], target, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  assert.deepEqual(readFileSync(target), data);
  for (let start = 0; start < data.length; start += 4 * MB) assert.ok(ranges.some(r => r[0] === start && r[1] === start + 4 * MB - 1));
});
