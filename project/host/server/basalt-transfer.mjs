import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, createReadStream } from 'node:fs';
import { stat, rm, rename, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { freemem } from 'node:os';
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The setting is a ceiling. The native transport measures live throughput and
// backs off on congestion rather than blindly opening every allowed socket.
export const DOWNLOAD_DEFAULTS = { connections: 128, maxFiles: 2, retries: 4, stallSeconds: 90, proxy: '', connectionMode: 'adaptive', chunkMiB: 0, memoryPercent: 8, workerThreads: 4, retryDelayMs: 600, resume: true };
export function validateDownloadSettings(input) {
  const next = {};
  for (const [key, min, max] of [['connections', 4, 256], ['maxFiles', 1, 4], ['retries', 0, 5], ['stallSeconds', 30, 600], ['memoryPercent', 1, 25], ['workerThreads', 1, 32], ['retryDelayMs', 0, 10000]]) {
    if (input[key] === undefined) continue;
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) throw new Error(`${{connections:'下载并发',maxFiles:'同时下载文件数',retries:'重试次数',stallSeconds:'超时时间',memoryPercent:'空闲内存预算',workerThreads:'下载工作线程数',retryDelayMs:'重试等待时间'}[key]} 必须是 ${min} 到 ${max} 之间的整数。`);
    next[key] = input[key];
  }
  if (input.connectionMode !== undefined) {
    if (!['adaptive', 'fixed'].includes(input.connectionMode)) throw new Error('请选择有效的连接分配方式。');
    next.connectionMode = input.connectionMode;
  }
  if (input.chunkMiB !== undefined) {
    if (![0, 4, 8, 16].includes(input.chunkMiB)) throw new Error('分段大小必须为自动、4、8 或 16 MiB。');
    next.chunkMiB = input.chunkMiB;
  }
  if (input.resume !== undefined) {
    if (typeof input.resume !== 'boolean') throw new Error('断点续传设置必须为开关值。');
    next.resume = input.resume;
  }
  if (input.proxy !== undefined) {
    next.proxy = String(input.proxy).trim();
    if (next.proxy) { const url = new URL(next.proxy); if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash || url.pathname && url.pathname !== '/') throw new Error('请输入有效的 HTTP / SOCKS5 代理地址，不要在地址内填写账号密码。'); }
  }
  return next;
}
export async function sha256File(path, { signal, onProgress } = {}) { const hash = createHash('sha256'); let done = 0; for await (const bytes of createReadStream(path, { signal })) { hash.update(bytes); done += bytes.length; onProgress?.(done); } return hash.digest('hex'); }
const GB = 1024 ** 3;
const MB = 1024 ** 2;
export function transferProfile(size, configured, freeMemoryBytes = freemem(), tuning = DOWNLOAD_DEFAULTS) {
  // An unknown size is resolved by the native probe. Do not permanently cap a
  // multi-GB transfer at the tiny-file profile merely because HEAD omitted it.
  const bytes = Number.isSafeInteger(size) && size > 0 ? size : 0;
  const ceiling = Math.max(4, Math.min(256, configured));
  const connections = tuning.connectionMode === 'fixed' || bytes === 0 ? ceiling : bytes >= 8 * GB ? Math.min(ceiling, 128)
    : bytes >= GB ? Math.min(ceiling, 96)
      : bytes >= 256 * MB ? Math.min(ceiling, 48)
        : Math.min(ceiling, 16);
  // Larger ranges reduce HTTP overhead. The streaming transport writes bounded
  // windows, so a 16 MiB range no longer reserves 16 MiB per connection.
  const baseChunk = tuning.chunkMiB ? tuning.chunkMiB * MB : connections >= 96 ? 4 * MB : bytes >= 8 * GB ? 16 * MB : bytes >= GB ? 8 * MB : 4 * MB;
  // Keep response buffers below roughly 8% of currently free RAM. The cap
  // adapts per download so a model already loaded in memory isn't displaced.
  // Budget 6 MiB per connection: a 4 MiB write window plus network/TLS slack.
  const memoryLimit = Math.max(4, Math.floor(Math.max(0, freeMemoryBytes) * ((tuning.memoryPercent ?? 8) / 100) / (6 * MB)));
  const activeConnections = Math.max(4, Math.min(connections, memoryLimit));
  return { connections: activeConnections, maxConnections: activeConnections, baseChunk };
}
export function createDownloadEngine({ directory, executable = join(APP_ROOT, 'engines', 'swiftfetch', 'swiftfetch.exe'), spawnProcess = spawn } = {}) {
  mkdirSync(directory, { recursive: true }); const file = join(directory, 'download-engine.json'); let settings = { ...DOWNLOAD_DEFAULTS };
  try { settings = { ...settings, ...validateDownloadSettings(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))) }; } catch {}
  let active = 0; const controllers = new Set();
  const state = () => ({ name: 'SwiftFetch', version: '3.0.0', transportRevision: 'binary-probe-streaming-window-3', repository: 'https://github.com/JFbj-create/SwiftFetch', executable, installed: existsSync(executable), active, strategy: '按原有来源顺序下载 · 实时吞吐调节并发 · 小缓冲边下边写 · 断点续传与 SHA-256 校验', settings: { ...settings }, defaults: { ...DOWNLOAD_DEFAULTS } });
  async function download({ urls, target, size, sha256, signal, resume: requestedResume, onProgress = () => {} }) {
    if (!existsSync(executable)) throw new Error('SwiftFetch 下载引擎缺失，请重新安装完整客户端。');
    if (!Array.isArray(urls) || !urls.length || urls.some(s => !['https:', 'http:'].includes(new URL(s).protocol))) throw new Error('下载来源无效。');
    if (size != null && (!Number.isSafeInteger(size) || size < 1)) throw new Error('下载大小信息无效。');
    if (sha256 != null && !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error('下载校验信息无效。');
    const abort = new AbortController(), combined = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]); controllers.add(abort);
    const sleep = ms => new Promise((done, reject) => { if (combined.aborted) return reject(combined.reason); const stop = () => { clearTimeout(timer); reject(combined.reason); }; const timer = setTimeout(() => { combined.removeEventListener('abort', stop); done(); }, ms); combined.addEventListener('abort', stop, { once: true }); });
    const options = { ...settings }, resume = options.resume && requestedResume !== false;
    let acquired = false; const temporary = resume ? `${target}.swiftfetch-part` : `${target}.${randomUUID()}.swiftfetch-part`;
    const clean = async () => { for (const p of [temporary,temporary+'.swiftfetch-resume']) await rm(p,{force:true}).catch(()=>{}); };
    try {
      onProgress({ downloaded: 0, total: size || 0, speed: 0, phase: active >= settings.maxFiles ? 'queued' : 'connecting', engine: 'SwiftFetch' });
      while (active >= settings.maxFiles) await sleep(100); combined.throwIfAborted(); active++; acquired = true;
      await mkdir(dirname(target), { recursive: true }); const failures = [];
      const sources = [...new Set(urls)];
      const blocked = new Set();
      const totalAttempts = sources.length + options.retries;
      for (let sourceAttempt = 0; sourceAttempt < totalAttempts; sourceAttempt++) {
        const sourceIndex = sourceAttempt < sources.length ? sourceAttempt : (sourceAttempt - sources.length) % sources.length;
        const url = sources[sourceIndex];
        if (blocked.has(url)) continue;
        combined.throwIfAborted();
        try {
          onProgress({ downloaded: 0, total: size || 0, speed: 0, source: new URL(url).hostname, phase: 'connecting', attempt: sourceAttempt + 1, engine: 'SwiftFetch' });
          // The native probe negotiates binary bytes, follows redirects through
          // the configured proxy and refuses HTML before creating a model file.
          const transferUrl = url;
          const profile = transferProfile(size, options.connections, freemem() / active, options);
          const args = ['--url', transferUrl, '--output', temporary, '--json', '--http-only', '--no-cross-protocol', '--connections', String(profile.connections), '--max-conns', String(profile.maxConnections), '--base-chunk', String(profile.baseChunk), ...(!resume?['--no-resume']:[])];
          if (options.proxy) args.push('--proxy', options.proxy);
          await new Promise((done, reject) => {
            const child = spawnProcess(executable, args, { cwd: dirname(executable), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SF_WORKER_THREADS: String(options.workerThreads), SF_SAFE_HTTP:'1', SF_ADAPTIVE_HTTP: options.connectionMode === 'fixed' ? '0' : '1' } });
            let stdout = '', stderr = '', received = 0, watchdog, finished = false, reason;
            let lastReported = 0, lastProgressAt = Date.now(), lastSpeedAt = Date.now(), lastSpeedBytes = 0, smoothedSpeed = 0, lastEmit = 0, firstProgress = true;
            const reset = (waitingSeconds = 0) => { clearTimeout(watchdog); watchdog = setTimeout(() => { reason = new Error('SwiftFetch 下载长时间没有进展。'); child.kill(); }, (options.stallSeconds + waitingSeconds) * 1000); watchdog.unref?.(); };
            const report = p => {
              const raw = Number(p?.downloaded);
              if (!Number.isFinite(raw) || raw < 0) return;
              const total = Number(size || p?.total || 0) || 0;
              const downloaded = total > 0 ? Math.min(total, Math.max(lastReported, raw)) : Math.max(lastReported, raw);
              const now = Date.now();
              const waitingSeconds = p.state === 'waiting' && Number.isInteger(p.eta_sec) && p.eta_sec > 0 && p.eta_sec <= 120 ? p.eta_sec : 0;
              if (waitingSeconds) reset(waitingSeconds);
              // A resumed checkpoint is already on disk; it is not bandwidth
              // transferred in the first millisecond of this process.
              if (firstProgress) { firstProgress = false; lastSpeedBytes = downloaded; lastSpeedAt = now; }
              const dt = Math.max(1, now - lastSpeedAt);
              const delta = Math.max(0, downloaded - lastSpeedBytes);
              const instant = delta > 0 ? delta * 1000 / dt : 0;
              if (instant > 0) smoothedSpeed = smoothedSpeed ? smoothedSpeed * 0.72 + instant * 0.28 : instant;
              if (downloaded > lastReported) { lastReported = downloaded; lastProgressAt = now; lastSpeedAt = now; lastSpeedBytes = downloaded; reset(); }
              if (now - lastEmit < 160 && downloaded < total) return;
              lastEmit = now;
              onProgress({ downloaded, total, source: new URL(url).hostname, phase: p.state === 'waiting' ? 'waiting' : 'downloading', retryAfter: waitingSeconds || undefined, connections: profile.connections, activeConnections: p.active_conns, speed: now - lastProgressAt > 3000 ? 0 : Math.round(p.speed_bps > 0 ? (smoothedSpeed ? smoothedSpeed * 0.5 + p.speed_bps * 0.5 : p.speed_bps) : smoothedSpeed), engine: 'SwiftFetch' });
            };
            const stop = () => { reason = combined.reason || new Error('下载已取消。'); child.kill(); };
            const finish = error => { if (finished) return; finished = true; clearTimeout(watchdog); combined.removeEventListener('abort', stop); error ? reject(error) : done(); };
            combined.addEventListener('abort', stop, { once: true }); reset(); if (combined.aborted) stop();
            child.stdout.on('data', bytes => { stdout += bytes; if (stdout.length > 1024 ** 2) { reason = new Error('SwiftFetch 进度输出异常。'); child.kill(); return; } let end; while ((end = stdout.indexOf('\n')) >= 0) { const line = stdout.slice(0, end); stdout = stdout.slice(end + 1); try { const p = JSON.parse(line); if (Number.isFinite(p.downloaded) && p.downloaded >= 0) { received = Math.max(received, p.downloaded); report(p); } } catch {} } });
            child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-4000); });
            child.once('error', finish); child.once('close', code => {
              let detail = stderr.trim();
              for (const line of detail.split(/\r?\n/).reverse()) { try { const p = JSON.parse(line); if (typeof p.error === 'string') { detail = p.error; break; } } catch {} }
              finish(reason || (code === 0 ? null : new Error(`SwiftFetch 下载失败 (${code}) ${detail.slice(-1000)}`)));
            });
          });
          const details = await stat(temporary);
          if (!details.isFile() || details.size < 1 || size != null && details.size !== size) { await clean(); throw new Error('下载文件大小校验失败。'); }
          onProgress({ downloaded: details.size, total: details.size, speed: 0, source: new URL(url).hostname, phase: 'verifying', engine: 'SwiftFetch' });
          let lastVerify = 0;
          if (sha256 && await sha256File(temporary, { signal: combined, onProgress: verified => {
            if (Date.now() - lastVerify < 200 && verified < details.size) return; lastVerify = Date.now();
            onProgress({ downloaded: details.size, total: details.size, speed: 0, source: new URL(url).hostname, phase: 'verifying', verifyPercent: Math.floor(verified / details.size * 100), engine: 'SwiftFetch' });
          } }) !== sha256.toLowerCase()) { await clean(); throw new Error('下载文件 SHA-256 校验失败。'); }
          combined.throwIfAborted(); await rename(temporary, target);
          const finalProfile = profile;
          onProgress({ downloaded: details.size, total: details.size, source: new URL(url).hostname, phase: 'done', connections: finalProfile.connections, engine: 'SwiftFetch' });
          return { path: target, source: new URL(url).hostname, engine: 'SwiftFetch', connections: finalProfile.connections, bytes: details.size };
        } catch (error) {
          if (!resume) await clean(); combined.throwIfAborted();
          const message = `${new URL(url).hostname}：${error.message}`;
          if (!failures.includes(message)) failures.push(message);
          // Repeating an identical HTML, permission or missing-file response
          // cannot recover a connection. Try the next existing source instead.
          if (/返回网页|(?:status|HTTP|error)\D{0,20}(?:401|403|404|410)\b/i.test(error.message)) blocked.add(url);
          if (blocked.size === sources.length) break;
          if (sourceAttempt + 1 < totalAttempts) {
            onProgress({ downloaded: 0, total: size || 0, speed: 0, phase: 'retrying', source: new URL(url).hostname, engine: 'SwiftFetch' });
            await sleep(Math.min(30000, options.retryDelayMs * 2 ** Math.min(Math.floor(sourceAttempt / sources.length), 3)));
          }
        }
      }
      throw new Error(failures.join('；').slice(-2500));
    } finally { if (acquired) active--; controllers.delete(abort); if (!resume) await clean(); }
  }
  return { state, download, save(input) { const next = validateDownloadSettings(input); settings = { ...settings, ...next }; writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2)); renameSync(file + '.tmp', file); return state(); }, close() { for (const c of controllers) c.abort(new Error('客户端下载服务已关闭。')); } };
}
let shared;
export function getDownloadEngine() {
  const home = process.env.BASALT_PROFILE || process.env.STRATA_HOME || join(process.env.APPDATA || process.cwd(), 'BasaltLauncher', 'strata');
  return shared ??= createDownloadEngine({ directory: join(home, 'data') });
}
