import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync, readFileSync, rmSync, openSync, readSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createDownloadEngine } from '../server/basalt-transfer.mjs';

const binary = process.env.BASALT_TEST_SWIFTFETCH || fileURLToPath(new URL('../../engines/swiftfetch/swiftfetch.exe', import.meta.url));
const MB = 1024 ** 2;
test('file probes negotiate binary identity bytes through redirects instead of requesting HTML', { skip: !existsSync(binary), timeout: 15000 }, async t => {
  const data = Buffer.alloc(MB, 0x71), requests = [];
  const server = createServer((req, res) => {
    requests.push(req.headers);
    if (req.headers.accept !== '*/*' || req.headers['accept-encoding'] !== 'identity' || req.headers['x-swiftfetch-proxy']) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>document response</html>'); }
    if (req.url === '/resolve/model') { res.writeHead(302, { location: '/cdn/model' }); return res.end(); }
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) { res.writeHead(400); return res.end(); }
    const start = Number(match[1]), end = Math.min(Number(match[2]), data.length - 1);
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 }); res.end(data.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const directory = mkdtempSync(join(tmpdir(), 'basalt-binary-headers-')), target = join(directory, 'model');
  const engine = createDownloadEngine({ directory, executable: binary }); engine.save({ retries: 0 });
  t.after(() => { engine.close(); server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  await engine.download({ urls: [`http://127.0.0.1:${server.address().port}/resolve/model`], target, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  assert.deepEqual(readFileSync(target), data); assert.ok(requests.length >= 3);
});
async function fixture(t, mode) {
  const data = Buffer.alloc((mode === 'ramp' ? 256 : mode === 'resume' ? 48 : 24) * MB); for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const ranges = [], broken = new Set(); let sent = 0, throttled = 0, active = 0, completedRanges = 0, firstWavePeak = 0;
  const server = createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) { res.writeHead(400); return res.end(); }
    const start = Number(match[1]), end = Math.min(Number(match[2]), data.length - 1);
    ranges.push([start, end]);
    if (end > start && mode === 'throttle' && active >= 2) {
      throttled++; res.writeHead(429, { 'retry-after': '1' }); return res.end();
    }
    res.writeHead(206, { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
    if (start === end) return res.end(data.subarray(start, end + 1));
    active++;
    if (!completedRanges) firstWavePeak = Math.max(firstWavePeak, active);
    let cursor = start;
    const interrupt = mode === 'interrupt' && start % (4 * MB) === 0 && !broken.has(start);
    if (interrupt) broken.add(start);
    const delay = mode === 'resume' ? 65 : mode === 'ramp' ? 65 : mode === 'progress' ? 20 : 2;
    let timer = setTimeout(pump, delay);
    function pump() {
      if (res.destroyed || res.writableEnded) return;
      if (interrupt && cursor - start >= MB) { res.destroy(); return; }
      const next = Math.min(cursor + 128 * 1024, end + 1);
      sent += next - cursor; const writable = res.write(data.subarray(cursor, next)); cursor = next;
      if (cursor > end) { completedRanges++; res.end(); }
      else if (writable) timer = setTimeout(pump, delay);
      else res.once('drain', () => { timer = setTimeout(pump, delay); });
    }
    res.once('close', () => { clearTimeout(timer); active--; });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const directory = mkdtempSync(join(tmpdir(), 'basalt-network-'));
  const engine = createDownloadEngine({ directory, executable: binary });
  engine.save({ connections: 16, retries: 0, retryDelayMs: 0, chunkMiB: 4, maxFiles: 1, resume: true });
  t.after(() => { engine.close(); server.closeAllConnections(); server.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = join(directory, 'model.bin'), progress = []; let earlyDiskWrite = false;
  return { engine, ranges, data, target, progress, stats: () => ({ sent, throttled, firstWavePeak, earlyDiskWrite }),
    download: (options = {}) => engine.download({ urls: [`http://127.0.0.1:${server.address().port}/model`], target, size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'), onProgress: p => {
        progress.push({ ...p, completedRanges });
        if (!completedRanges && p.downloaded > MB && existsSync(target + '.swiftfetch-part')) {
          const fd = openSync(target + '.swiftfetch-part', 'r'), prefix = Buffer.alloc(32);
          try { readSync(fd, prefix, 0, prefix.length, 0); earlyDiskWrite ||= prefix.equals(data.subarray(0, prefix.length)); }
          finally { closeSync(fd); }
        }
      }, ...options }) };
}
test('interrupted ranges resume from received offsets without retransmitting complete buffers', { skip: !existsSync(binary), timeout: 30000 }, async t => {
  const f = await fixture(t, 'interrupt');
  await f.download();
  assert.deepEqual(readFileSync(f.target), f.data);
  assert.ok(f.ranges.some(([start]) => start === MB), 'interrupted block resumes at 1 MiB');
  assert.ok(!f.ranges.some(([start, end]) => start === 0 && end === 8191), 'unused serial throughput probe removed');
  assert.equal(f.stats().sent, f.data.length, 'partial network bytes retained in each range');
});

test('adaptive bandwidth discovery grows while initial slow ranges are still streaming', { skip: !existsSync(binary), timeout: 30000 }, async t => {
  const f = await fixture(t, 'ramp');
  f.engine.save({ connections: 128 });
  await f.download();
  assert.ok(f.stats().firstWavePeak > 16, 'new requests start before any first-wave range completes');
  assert.ok(f.stats().firstWavePeak <= 48, 'the file and memory concurrency ceiling is respected');
  assert.deepEqual(readFileSync(f.target), f.data);
});
test('HTTP 429 honors cooldown and adapts concurrency until the file is verified', { skip: !existsSync(binary), timeout: 30000 }, async t => {
  const f = await fixture(t, 'throttle'); await f.download();
  assert.ok(f.stats().throttled > 0);
  assert.deepEqual(readFileSync(f.target), f.data);
});
test('network progress advances before a complete range is buffered and written', { skip: !existsSync(binary), timeout: 30000 }, async t => {
  const f = await fixture(t, 'progress'); f.engine.save({ chunkMiB: 8 }); await f.download();
  assert.ok(f.progress.some(p => p.downloaded > 0 && p.completedRanges === 0), 'progress before any full range completes');
  assert.ok(f.stats().earlyDiskWrite, 'data reaches disk before a complete HTTP range has been buffered');
  assert.ok(f.progress.every((p, i, a) => !i || p.downloaded >= a[i - 1].downloaded));
  assert.deepEqual(readFileSync(f.target), f.data);
});
test('pause/resume reuses only synced ranges and resumed bytes are not displayed as new speed', { skip: !existsSync(binary), timeout: 30000 }, async t => {
  const f = await fixture(t, 'resume');
  f.engine.save({ connections: 4, connectionMode: 'fixed' });
  const abort = new AbortController();
  const first = f.download({ signal: abort.signal });
  const checkpoint = f.target + '.swiftfetch-part.swiftfetch-resume';
  let saved;
  const deadline = Date.now() + 15000;
  while (!saved?.completed?.length && Date.now() < deadline) {
    if (existsSync(checkpoint)) saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    if (!saved?.completed?.length) await new Promise(resolve => setTimeout(resolve, 25));
  }
  abort.abort(new Error('test pause'));
  await assert.rejects(first, /test pause/);
  assert.ok(saved?.completed?.length, 'checkpoint contains synced completed ranges');
  const rangeCount = f.ranges.length, progressCount = f.progress.length;
  await f.download();
  for (const id of saved.completed) {
    assert.ok(!f.ranges.slice(rangeCount).some(([start, end]) => start === id * 4 * MB && end > start), 'completed range is not fetched twice');
  }
  assert.equal(f.progress[progressCount].speed, 0, 'resume checkpoint is excluded from the bandwidth estimate');
  assert.deepEqual(readFileSync(f.target), f.data);
});
