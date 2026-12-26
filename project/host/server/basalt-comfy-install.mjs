import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { mkdir, rm, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { getDownloadEngine, sha256File } from './basalt-transfer.mjs';
import { latestRelease, compareVersions } from './basalt-updates.mjs';

const execute = promisify(execFile);
export const COMFY_MANIFEST = JSON.parse(readFileSync(new URL('./comfyui-manifest.json', import.meta.url), 'utf8'));
export const COMFY_MIRRORS = ['https://gh-proxy.org/', 'https://gh-proxy.com/'];
export const comfyInstalledRoot = base => {
  try { const p = JSON.parse(readFileSync(join(base, 'current.json'), 'utf8')).root; if (typeof p === 'string' && resolve(p).startsWith(resolve(base) + '\\') && existsSync(join(p, 'ComfyUI', 'main.py')) && existsSync(join(p, 'python_embeded', 'python.exe'))) return p; } catch {}
  const p = join(base, 'ComfyUI_windows_portable');
  return existsSync(join(p, 'ComfyUI', 'main.py')) && existsSync(join(p, 'python_embeded', 'python.exe')) ? p : null;
};

export async function rankComfyMirrors(url, { fetcher = fetch, signal, timeoutMs = 6500 } = {}) {
  const urls = [...COMFY_MIRRORS.map(m => m + url), url];
  const results = await Promise.all(urls.map(async source => {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeoutMs), started = Date.now();
    let response;
    try {
      response = await fetcher(source, { headers: { range: 'bytes=0-262143' }, signal: AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]) });
      if (response.status !== 206 || !/^bytes 0-/i.test(response.headers.get('content-range') || '') || /text\/html/i.test(response.headers.get('content-type') || '')) throw new Error('不支持分段');
      let bytes = 0;
      for await (const chunk of response.body) { bytes += chunk.length; if (bytes >= 262144) break; }
      if (!bytes) throw new Error('空响应');
      return { url: source, source: new URL(source).hostname, bytes, speed: Math.round(bytes / Math.max(.001, (Date.now() - started) / 1000)), available: true };
    } catch { return { url: source, source: new URL(source).hostname, speed: 0, available: false }; }
    finally { clearTimeout(timer); await response?.body?.cancel().catch(() => {}); }
  }));
  signal?.throwIfAborted();
  return results.sort((a,b) => Number(b.available) - Number(a.available) || b.speed - a.speed);
}

export function comfyReleaseAsset(release, variant) {
  const name = COMFY_MANIFEST.assets[variant]?.name;
  const asset = release?.assets?.find(a => a.name === name), prefix = `https://github.com/Comfy-Org/ComfyUI/releases/download/${release?.tag_name}/`;
  if (!asset || !/^sha256:[a-f\d]{64}$/i.test(asset.digest || '') || asset.browser_download_url !== prefix + name || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > 8 * 1024 ** 3) throw new Error('ComfyUI 官方发行包缺少有效摘要，已保留当前版本。');
  return { name, url: asset.browser_download_url, size: asset.size, sha256: asset.digest.slice(7).toLowerCase() };
}

export function validateSevenZipListing(text, stage) {
  const files = text.split(/\r?\n\r?\n/).filter(block => /^Path = /m.test(block) && !/^Type = /m.test(block));
  if (!files.length || files.length > 250000) throw new Error('ComfyUI 压缩包文件列表无效。');
  let expanded = 0;
  for (const block of files) {
    const name = /^Path = (.*)$/m.exec(block)?.[1];
    if (!name || /(^[/\\]|^[A-Za-z]:|(^|[/\\])\.\.([/\\]|$)|[<>:"|?*\x00-\x1f])/.test(name) || /(^|[/\\])(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|[/\\]|$)/i.test(name) || name.split(/[/\\]/).some(p => /[. ]$/.test(p))) throw new Error('压缩包含不安全路径。');
    if (/^(?:Symbolic Link|Hard Link) = /m.test(block) || /^Attributes = .*\bl/m.test(block)) throw new Error('压缩包含不支持的链接。');
    expanded += Number(/^Size = (\d+)$/m.exec(block)?.[1] || 0);
    if (expanded > 24 * 1024 ** 3) throw new Error('解压大小超出限制。');
  }
  return files.length;
}

export async function installComfy({ base, variant = 'nvidia-cu126', update = false, signal, onProgress = () => {}, download = value => getDownloadEngine().download(value), fetcher = fetch, runExecutable = execute }) {
  if (!COMFY_MANIFEST.assets[variant]) throw new Error('请选择 NVIDIA、AMD、Intel 或 CPU 安装规格。');
  let asset = COMFY_MANIFEST.assets[variant], version = COMFY_MANIFEST.version;
  if (update) {
    const release = await latestRelease(COMFY_MANIFEST.repository, { fetcher, signal });
    asset = comfyReleaseAsset(release, variant); version = release.tag_name;
  }
  const cache = join(base, 'downloads'), stage = join(base, `staging-${randomUUID()}`), destination = join(base, 'versions', `${version}-${variant}-${randomUUID().slice(0,8)}`);
  await mkdir(cache, { recursive: true });
  const extractor = join(cache, '7zr.exe'), archive = join(cache, `${version}-${asset.name}`);
  onProgress({ state: 'running', percent: 0, message: '正在测试国内下载源，选择本次连接最快的可用来源…', path: archive });
  const mirrors = await rankComfyMirrors(asset.url, { fetcher, signal });
  onProgress({ mirrors, source: mirrors[0].source });
  if (!existsSync(extractor) || await sha256File(extractor) !== COMFY_MANIFEST.extractor.sha256) await download({ urls: [COMFY_MANIFEST.extractor.url], target: extractor, size: COMFY_MANIFEST.extractor.size, sha256: COMFY_MANIFEST.extractor.sha256, signal });
  if (!existsSync(archive) || await sha256File(archive) !== asset.sha256) await download({ urls: mirrors.map(m => m.url), target: archive, size: asset.size, sha256: asset.sha256, signal, resume: true, onProgress: p => onProgress({ ...p, state: 'running', percent: Math.min(87, Math.floor(p.downloaded / asset.size * 87)), message: `正在下载 ComfyUI · ${p.source} · 校验官方 SHA-256`, path: archive }) });
  onProgress({ percent: 88, message: '正在检查压缩包并解压独立环境，首次解压可能需要几分钟…', path: destination });
  try {
    await mkdir(stage, { recursive: true });
    const listing = await runExecutable(extractor, ['l', '-slt', '-ba', archive], { windowsHide: true, signal, timeout: 120000, maxBuffer: 64 * 1024 ** 2, encoding: 'utf8' });
    validateSevenZipListing(listing.stdout, stage);
    await runExecutable(extractor, ['x', '-y', '-bsp0', '-bso0', `-o${stage}`, archive], { windowsHide: true, signal, timeout: 1800000, maxBuffer: 2 * 1024 ** 2 });
    const root = join(stage, 'ComfyUI_windows_portable');
    if (!existsSync(join(root, 'ComfyUI', 'main.py')) || !existsSync(join(root, 'python_embeded', 'python.exe'))) throw new Error('ComfyUI 发行包结构不完整，当前版本未被替换。');
    onProgress({ percent: 98, message: '正在验证 Python 与 PyTorch 环境…', path: destination });
    await runExecutable(join(root, 'python_embeded', 'python.exe'), ['-s', '-c', 'import torch; import sys; print(sys.version); print(torch.__version__)'], { cwd: root, windowsHide: true, signal, timeout: 120000 });
    await mkdir(dirname(destination), { recursive: true }); await rename(root, destination);
    writeFileSync(join(base, 'current.json.tmp'), JSON.stringify({ root: destination, version, variant, installedAt: new Date().toISOString(), sha256: asset.sha256 }, null, 2));
    renameSync(join(base, 'current.json.tmp'), join(base, 'current.json'));
    onProgress({ percent: 100, state: 'done', message: `ComfyUI ${version} 已安装，模型和工作流保存在独立目录。`, path: destination });
    return { root: destination, version, variant };
  } finally { await rm(stage, { recursive: true, force: true }).catch(() => {}); }
}

// The installation wizard invokes exactly the same downloader as the app.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , base, variant = 'nvidia-cu126'] = process.argv;
  let progress = {};
  try { if (!base) throw new Error('缺少安装目录'); await installComfy({ base: resolve(base), variant, onProgress: value => { progress = { ...progress, ...value }; process.stdout.write(JSON.stringify(progress) + '\n'); } }); }
  catch (e) { process.stderr.write(e.message + '\n'); process.exitCode = 1; }
}
