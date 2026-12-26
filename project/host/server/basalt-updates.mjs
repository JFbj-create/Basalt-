/** Independent release channels for the Basalt client and inference engine. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm, rename, readdir, copyFile, cp, access, writeFile } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { releaseList, updateCheckError } from './basalt-release-check.mjs';

export const CLIENT_REPO = 'JFbj-create/Basalt-';
export const ENGINE_REPO = 'jesdga95/basalt';
// Public transport only. Release metadata, hashes and signatures come from the upstream repositories.
export const DOWNLOAD_MIRRORS = ['https://gh-proxy.org/', 'https://gh-proxy.com/'];
const execute = promisify(execFile);
const exists = async path => { try { await access(path); return true; } catch { return false; } };
const version = value => /^v?(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(value ?? '')?.slice(1).map(Number);
export function compareVersions(left, right) {
  const a = version(left), b = version(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return Math.sign(a[index] - b[index]);
  return 0;
}
export async function latestRelease(repo, { fetcher = fetch, signal } = {}) {
  const releases = await releaseList(repo, { fetcher, signal });
  return releases.filter(release => !release.draft && !release.prerelease && version(release.tag_name))
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0] ?? null;
}
export function engineAsset(release, arch = process.arch, repo = ENGINE_REPO) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error('当前架构暂不支持 Basalt 自动更新。');
  const asset = release?.assets?.find(asset => asset.name === `basalt-${release.tag_name}-windows-${arch}.zip`);
  if (!asset) throw new Error('此版本没有对应的 Windows 引擎安装包。');
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest ?? '')?.[1].toLowerCase();
  if (!digest) throw new Error('GitHub 未提供此引擎包的 SHA-256，已停止自动更新。');
  const prefix = `https://github.com/${repo}/releases/download/${release.tag_name}/`;
  if (typeof asset.browser_download_url !== 'string' || !asset.browser_download_url.startsWith(prefix) || new URL(asset.browser_download_url).pathname.split('/').pop() !== asset.name) throw new Error('引擎下载地址不属于预期仓库。');
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 * 1024 ** 3) throw new Error('引擎包大小无效。');
  return { ...asset, sha256: digest };
}
export async function checkBasaltUpdates({ appVersion, engineVersion, appUpdater = null, fetcher = fetch }) {
  async function row(repo, installedVersion, engine) {
    const base = { installedVersion, canInstall: false };
    try {
      const release = await latestRelease(repo, { fetcher });
      if (!release) return { ...base, status: 'no-releases', message: `${repo} 尚未发布正式版本。` };
      const releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(release.tag_name)}`;
      const newer = installedVersion ? compareVersions(release.tag_name, installedVersion) : 1;
      if (newer === null) return { ...base, status: 'unavailable', latestVersion: release.tag_name, releaseUrl, message: '当前版本号无法比较。' };
      if (newer <= 0) return { ...base, status: 'current', latestVersion: release.tag_name, releaseUrl, message: `${engine ? 'Basalt 引擎' : 'Basalt 客户端'}已是最新版本。` };
      if (engine) engineAsset(release);
      else {
        if (!appUpdater || appUpdater.unavailable) return { ...base, status: 'available', latestVersion: release.tag_name, releaseUrl, message: '新版本已发布，请从桌面客户端执行更新。' };
        const checked = await appUpdater.check();
        if (!checked.available || compareVersions(checked.version, release.tag_name) !== 0) throw new Error('此版本的客户端更新清单尚未就绪，请稍后重试。');
      }
      return { ...base, canInstall: true, status: 'available', latestVersion: release.tag_name, releaseUrl,
        message: `${engine ? 'Basalt 引擎' : 'Basalt 客户端'} ${release.tag_name} 可用。点击更新后在后台下载。` };
    } catch (error) { return { ...base, status: 'error', message: updateCheckError(error) }; }
  }
  const [strata, engine] = await Promise.all([row(CLIENT_REPO, appVersion, false), row(ENGINE_REPO, engineVersion, true)]);
  return { checkedAt: new Date().toISOString(), strata, engine };
}

/** A failed or corrupted mirror download is discarded before trying the next source. */
export async function downloadVerified(asset, target, { fetcher = fetch, mirrors = DOWNLOAD_MIRRORS, signal, onProgress = () => {}, resume = false, downloadEngine = null } = {}) {
  const urls = [...new Set([...mirrors.map(mirror => mirror + asset.browser_download_url), asset.browser_download_url])];
  if (downloadEngine || fetcher === fetch || fetcher === globalThis.fetch) {
    const engine = downloadEngine || getDownloadEngine();
    return engine.download({ urls, target, size: asset.size, sha256: asset.sha256, signal, resume, onProgress });
  }
  await mkdir(dirname(target), { recursive: true });
  const failures = [];
  for (const url of urls) {
    signal?.throwIfAborted();
    const temporary = `${target}.${randomUUID()}.part`;
    const stalled = new AbortController();
    let watchdog, file;
    const pulse = () => { clearTimeout(watchdog); watchdog = setTimeout(() => stalled.abort(new Error('下载连接长时间没有响应。')), 45000); watchdog.unref?.(); };
    try {
      pulse();
      const response = await fetcher(url, { signal: AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])]), headers: { 'user-agent': 'BasaltLauncher/0.2.38' } });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      file = await open(temporary, 'wx');
      const hash = createHash('sha256');
      let downloaded = 0, lastReport = 0;
      for await (const chunk of response.body) {
        signal?.throwIfAborted(); pulse(); downloaded += chunk.length;
        if (downloaded > asset.size) throw new Error('下载大小超出官方发布信息。');
        hash.update(chunk); await file.writeFile(chunk);
        if (Date.now() - lastReport > 200) { onProgress({ downloaded, total: asset.size, source: new URL(url).host }); lastReport = Date.now(); }
      }
      await file.close(); file = null;
      if (downloaded !== asset.size || hash.digest('hex') !== asset.sha256) throw new Error('SHA-256 或文件大小校验失败。');
      await rename(temporary, target);
      onProgress({ downloaded, total: asset.size, source: new URL(url).host });
      return { path: target, source: new URL(url).host };
    } catch (error) {
      if (file) await file.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
      signal?.throwIfAborted(); failures.push(`${new URL(url).host} ${error.message}`);
    } finally { clearTimeout(watchdog); }
  }
  throw new Error(`更新下载失败。${failures.join('；')}`);
}

// Validate paths and total expanded size before allowing System.IO.Compression to write anything.
const EXTRACT = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($env:BASALT_UPDATE_ZIP)
try {
  $root=[IO.Path]::GetFullPath($env:BASALT_UPDATE_STAGE)+[IO.Path]::DirectorySeparatorChar
  $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $sum=0L
  if ($zip.Entries.Count -gt 30000) { throw 'Too many ZIP entries' }
  foreach ($entry in $zip.Entries) {
    $name=$entry.FullName.Replace('\','/')
    if ($name -match '(^/|^[A-Za-z]:|(^|/)\.\.(/|$)|[<>:"|?*])') { throw 'Unsafe ZIP path' }
    $parts=$name.TrimEnd('/').Split('/')
    foreach ($part in $parts) { if ($part -match '[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') { throw 'Unsafe Windows path' } }
    $dest=[IO.Path]::GetFullPath([IO.Path]::Combine($root,$name))
    if (!$dest.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)) { throw 'ZIP path escapes installation' }
    if (!$seen.Add($dest)) { throw 'Duplicate ZIP path' }
    if ((($entry.ExternalAttributes -shr 16) -band 61440) -eq 40960) { throw 'ZIP symbolic links are not supported' }
    $sum+=$entry.Length
    if ($sum -gt 6442450944) { throw 'ZIP expanded size limit exceeded' }
  }
} finally { $zip.Dispose() }
[IO.Compression.ZipFile]::ExtractToDirectory($env:BASALT_UPDATE_ZIP,$env:BASALT_UPDATE_STAGE)
`;
export async function extract(archive, stage, signal) {
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(EXTRACT, 'utf16le').toString('base64')], {
    env: { ...process.env, BASALT_UPDATE_ZIP: archive, BASALT_UPDATE_STAGE: stage }, windowsHide: true, timeout: 300000, signal,
  });
}
async function findExecutable(root, depth = 0) {
  if (await exists(join(root, 'bin', 'basalt.exe'))) return join(root, 'bin', 'basalt.exe');
  if (await exists(join(root, 'basalt.exe'))) return join(root, 'basalt.exe');
  if (depth > 2) return null;
  for (const entry of await readdir(root, { withFileTypes: true })) if (entry.isDirectory()) { const found = await findExecutable(join(root, entry.name), depth + 1); if (found) return found; }
  return null;
}
export async function preparePython(root, { enginesDirectory, fetcher, signal, onProgress, runExecutable }) {
  if (!(await exists(join(root, 'pyproject.toml')))) return;
  onProgress({ step: 'prepare', summary: '正在检查引擎的 Python 运行环境…' });
  let uv = null;
  for (const candidate of [process.env.BASALT_UV_PATH, 'uv.exe', process.env.USERPROFILE && join(process.env.USERPROFILE, '.local', 'bin', 'uv.exe')].filter(Boolean)) {
    try { await runExecutable(candidate, ['--version'], { windowsHide: true, timeout: 10000, signal }); uv = candidate; break; } catch (error) { signal?.throwIfAborted(); }
  }
  if (!uv) {
    const release = await latestRelease('astral-sh/uv', { fetcher, signal });
    const name = `uv-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc.zip`;
    const asset = release?.assets?.find(item => item.name === name);
    if (!asset || !/^sha256:[a-f\d]{64}$/i.test(asset.digest ?? '') || !asset.browser_download_url?.startsWith(`https://github.com/astral-sh/uv/releases/download/${release.tag_name}/`)) throw new Error('无法获取 Python 环境工具的官方校验信息。');
    const toolRoot = join(dirname(enginesDirectory), 'tools', `uv-${release.tag_name}`);
    uv = join(toolRoot, 'uv.exe');
    if (!(await exists(uv))) {
      const archive = join(dirname(enginesDirectory), 'tools', `uv-${randomUUID()}.zip`);
      const stage = `${toolRoot}-${randomUUID()}`;
      try {
        await downloadVerified({ ...asset, sha256: asset.digest.slice(7).toLowerCase() }, archive, { fetcher, signal, resume: true, onProgress: p => onProgress({ ...p, step: 'prepare', summary: '正在下载 Python 环境工具…' }) });
        await extract(archive, stage, signal);
        if (!(await exists(join(stage, 'uv.exe')))) throw new Error('Python 环境工具安装包不完整。');
        await rename(stage, toolRoot);
      } finally { await rm(archive, { force: true }).catch(() => {}); await rm(stage, { recursive: true, force: true }).catch(() => {}); }
    }
  }
  onProgress({ step: 'prepare', summary: '正在按引擎锁定版本安装 Python 依赖…' });
  try {
    await runExecutable(uv, ['sync', '--frozen', '--no-dev', '--project', root], { cwd: root, env: { ...process.env, UV_LINK_MODE: 'copy' }, windowsHide: true, timeout: 900000, signal, maxBuffer: 4 * 1024 ** 2 });
  } catch (error) { throw new Error(`引擎 Python 环境准备失败，已保留原版本。${String(error.stderr || error.message).slice(-1500)}`); }
}
export async function installEngine({ enginesDirectory, previousExecutable, installedVersion, fetcher = fetch, signal, onProgress = () => {}, extractArchive = extract, runExecutable = execute, repo = ENGINE_REPO, selectedRelease = null }) {
  if (process.platform !== 'win32') throw new Error('当前自动安装包仅适用于 Windows。');
  const release = selectedRelease ?? await latestRelease(repo, { fetcher, signal });
  if (!release) throw new Error('Basalt 引擎尚未发布正式版本。');
  const comparison = compareVersions(release.tag_name, installedVersion);
  if (installedVersion && comparison !== null && comparison <= 0) return { current: true, version: installedVersion, executable: previousExecutable };
  const asset = engineAsset(release, process.arch, repo);
  await mkdir(enginesDirectory, { recursive: true });
  const nonce = randomUUID(), stage = join(enginesDirectory, `.staging-${nonce}`), archive = join(enginesDirectory, `.download-${nonce}.zip`);
  const target = join(enginesDirectory, `${release.tag_name}-${nonce.slice(0,8)}`);
  let promoted = false, completed = false;
  try {
    onProgress({ step: 'download', summary: '正在后台下载 Basalt 引擎…' });
    const downloaded = await downloadVerified(asset, archive, { fetcher, signal, resume: true, onProgress: p => onProgress({ ...p, step: 'download', summary: `正在下载 Basalt 引擎 · ${p.source}` }) });
    onProgress({ step: 'extract', summary: '文件校验通过，正在准备引擎…' });
    await extractArchive(archive, stage, signal);
    let candidate = await findExecutable(stage);
    if (!candidate) throw new Error('安装包内没有 basalt.exe。');
    // Python environments can contain absolute paths. Prepare them at their permanent location.
    const relativeExecutable = candidate.slice(stage.length + 1);
    await rename(stage, target);
    promoted = true;
    candidate = join(target, relativeExecutable);
    const root = basename(dirname(candidate)).toLowerCase() === 'bin' ? dirname(dirname(candidate)) : dirname(candidate);
    if (previousExecutable) {
      const oldRoot = basename(dirname(previousExecutable)).toLowerCase() === 'bin' ? dirname(dirname(previousExecutable)) : dirname(previousExecutable);
      for (const dll of ['cublas64_13.dll', 'cublasLt64_13.dll']) {
        const from = join(dirname(previousExecutable), dll), to = join(dirname(candidate), dll);
        if (!(await exists(to)) && await exists(from)) await copyFile(from, to);
      }
      if (!(await exists(join(root, '.venv'))) && await exists(join(oldRoot, '.venv'))) {
        onProgress({ step: 'prepare', summary: '正在复制引擎所需的 Python 环境…' });
        await cp(join(oldRoot, '.venv'), join(root, '.venv'), { recursive: true, dereference: true });
      }
    }
    signal?.throwIfAborted();
    await preparePython(root, { enginesDirectory, fetcher, signal, onProgress, runExecutable });
    onProgress({ step: 'verify', summary: '正在验证新引擎能否启动…' });
    const result = await runExecutable(candidate, ['--version'], { cwd: root, windowsHide: true, timeout: 30000, signal, maxBuffer: 1024 * 1024 });
    const output = `${result.stdout}\n${result.stderr}`;
    // Ada's official CMake PROJECT_VERSION omits -ada.N; its --version adds
    // only an optional commit. The verified asset above identifies the fork.
    const ada = repo === 'KurrynDev13/Basalt-Ada' && /^v?(\d+\.\d+\.\d+)-ada\.\d+$/.exec(release.tag_name);
    const reportedVersion = ada ? /^(?:basalt\s+)?v?(\d+\.\d+\.\d+(?:-ada\.\d+)?)(?:\s+\([a-f0-9]+(?:-dirty)?\))?\s*$/im.exec(output)?.[1] : null;
    const matchesVersion = ada ? reportedVersion === ada[1] || reportedVersion === release.tag_name.replace(/^v/, '') : output.includes(release.tag_name.replace(/^v/, ''));
    if (!matchesVersion) throw new Error('新引擎未返回预期版本号，已保留原版本。');
    if (await exists(join(root, 'pyproject.toml'))) {
      try { await runExecutable(candidate, ['doctor'], { cwd: root, windowsHide: true, timeout: 60000, signal, maxBuffer: 1024 ** 2 }); }
      catch (error) { throw new Error(`新引擎环境检查未通过，已保留原版本。${String(error.stdout || error.stderr || error.message).slice(-2000)}`); }
    }
    if (ada) await writeFile(join(dirname(candidate), 'engine-component.json'), JSON.stringify({ id: 'basalt-ada', repo, version: release.tag_name, tag: release.tag_name, runtimeVersion: reportedVersion, sha256: asset.sha256 }, null, 2));
    completed = true;
    return { executable: candidate, version: ada ? release.tag_name : release.tag_name.replace(/^v/, ''), source: downloaded.source, restartRequired: true };
  } finally {
    await rm(archive, { force: true }).catch(() => {});
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    if (promoted && !completed) await rm(target, { recursive: true, force: true }).catch(() => {});
  }
}
import { getDownloadEngine } from './basalt-transfer.mjs';
