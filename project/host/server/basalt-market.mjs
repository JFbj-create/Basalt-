import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import { mkdir, open, rm, rename, statfs, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { modelFileRole } from './basalt-model-files.mjs';
import { getDownloadEngine } from './basalt-transfer.mjs';
const PROVIDERS = new Set(['huggingface', 'modelscope']);
const repository = value => { const s = String(value || ''); if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) || s.split('/').some(p => p === '..' || p === '.')) throw new Error('模型仓库名称无效。'); return s; };
const safeFile = value => { const s = String(value || '').replaceAll('\\', '/'); if (!s || s.length > 500 || s.startsWith('/') || s.split('/').some(p => !p || p === '.' || p === '..' || /[<>:"|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) || /^(CON|NUL|PRN|AUX|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(p))) throw new Error('模型文件路径无效。'); return s; };
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
export function createModelMarket({ directory, modelDirectory, fetcher = fetch, changed = () => {}, onComplete = async () => [], beforeRemove = async () => {}, transfer = null }) {
  mkdirSync(directory, { recursive: true });
  const tasks = new Map(), aborts = new Map(), categories = new Map(), hfPages = new Map(), runners = new Map(), running = new Map(), owned = new Map();
  const need = provider => { if (!PROVIDERS.has(provider)) throw new Error('请选择 Hugging Face 或 ModelScope。'); };
  async function json(url, options = {}, withHeaders = false) {
    const response = await fetcher(url, { ...options, headers: { 'user-agent': 'BasaltLauncher-model-market', accept: 'application/json', ...options.headers }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`模型站点暂时不可用（HTTP ${response.status}），请重试或切换来源。`);
    const data = await response.json();
    return withHeaders ? { data, link: response.headers.get('link') || '' } : data;
  }
  async function hf(path, withHeaders = false) { const errors = []; for (const host of ['https://hf-mirror.com', 'https://huggingface.co']) { try { const result = await json(host + path, {}, withHeaders); return withHeaders ? { ...result, host } : { data: result, host }; } catch (e) { errors.push(e.message); } } throw new Error(errors.join(' ')); }
  async function listCategories(provider) {
    need(provider); const cached = categories.get(provider); if (cached && Date.now() - cached.at < 3600000) return cached;
    let items, source;
    if (provider === 'modelscope') {
      const result = await json('https://modelscope.cn/api/v1/tasks?PageNumber=1'); items = [];
      const walk = (list, group) => { for (const task of list ?? []) { if (task.Name && task.IsRetrieval !== false) items.push({ id: task.Name, label: task.ChineseName || task.Name, group }); walk(task.Tasks, group); } };
      for (const domain of result.Data?.Domains ?? []) walk(domain.Tasks, domain.ChineseName || domain.DomainName);
      source = 'https://modelscope.cn/api/v1/tasks';
    } else {
      const result = await hf('/api/tasks'); source = result.host + '/api/tasks';
      items = Object.entries(result.data).filter(([, t]) => t && typeof t === 'object').map(([id, task]) => ({ id, label: task.label || task.name || id, group: task.type || 'Hugging Face' }));
    }
    if (!items.length) throw new Error('站点分类没有返回有效数据，请稍后刷新。');
    const value = { at: Date.now(), source, items: [...new Map(items.map(i => [i.id, i])).values()] }; categories.set(provider, value); return value;
  }
  async function search({ provider = 'huggingface', query = '', category = '', sort = 'downloads', page = 1, format = '' }) {
    need(provider); query = String(query).slice(0, 160); category = String(category).slice(0, 100); const n = Math.max(1, Math.min(500, Number(page) || 1));
    if (provider === 'huggingface') {
      const p = new URLSearchParams({ search: query, limit: '24', sort: ['downloads', 'likes', 'lastModified', 'trendingScore'].includes(sort) ? sort : 'downloads', direction: '-1', full: 'true' });
      if (category) p.set('pipeline_tag', category); if (format) p.set('filter', format);
      const key = p.toString();
      let pages = hfPages.get(key);
      if (!pages || Date.now() - pages.at > 30 * 60000 || n === 1) {
        pages = { at: Date.now(), paths: new Map([[1, '/api/models?' + p]]) };
        if (hfPages.size >= 32) hfPages.delete(hfPages.keys().next().value);
        hfPages.set(key, pages);
      }
      const path = pages.paths.get(n);
      if (!path) throw new Error('搜索分页已过期，请重新搜索后再翻页。');
      const result = await hf(path, true), list = Array.isArray(result.data) ? result.data : [];
      const nextLink = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(result.link)?.[1];
      let nextPath;
      if (nextLink) {
        const url = new URL(nextLink, result.host);
        if (['hf-mirror.com', 'huggingface.co'].includes(url.hostname) && url.protocol === 'https:' && url.pathname === '/api/models' && !url.username && !url.password) nextPath = url.pathname + url.search;
      }
      if (nextPath) pages.paths.set(n + 1, nextPath);
      return { provider, page: n, hasMore: !!nextPath, source: result.host, syncedAt: new Date().toISOString(), items: list.map(m => ({ id: m.id || m.modelId, name: m.id || m.modelId, downloads: m.downloads, likes: m.likes, task: m.pipeline_tag, tags: (m.tags ?? []).slice(0, 8), gated: !!m.gated, private: m.private === true, url: `https://hf-mirror.com/${m.id || m.modelId}` })) };
    }
    const body = { PageSize: 24, PageNumber: n, SortBy: 'Default', Target: '', Name: query, Criterion: category ? [{ category: 'tasks', predicate: 'contains', values: [category], sub_values: [] }] : [], SingleCriterion: [] };
    if (format === 'gguf') body.Criterion.push({ category: 'libraries', predicate: 'contains', values: ['gguf'], sub_values: [] });
    const data = await json('https://modelscope.cn/api/v1/dolphin/models', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (data.Code !== 200) throw new Error(data.Message || 'ModelScope 查询失败。');
    const list = data.Data?.Model?.Models ?? [], total = data.Data?.Model?.TotalCount;
    return { provider, page: n, hasMore: list.length === 24, total, source: 'https://modelscope.cn', syncedAt: new Date().toISOString(), items: list.map(m => ({ id: `${m.Path}/${m.Name}`, name: `${m.Path}/${m.Name}`, description: m.Description || '', downloads: m.Downloads, likes: m.Stars, task: m.Tasks?.[0]?.Name || m.Task, tags: [...(m.Tags ?? []), ...(m.Libraries ?? [])].map(t => typeof t === 'string' ? t : t.Name).filter(Boolean).slice(0, 8), url: `https://modelscope.cn/models/${m.Path}/${m.Name}` })) };
  }
  async function files(provider, repo) {
    need(provider); repo = repository(repo);
    if (provider === 'huggingface') {
      // The detailed model response supplies LFS SHA-256 and the pinned commit for reproducible downloads.
      const result = await hf(`/api/models/${repo}?blobs=true`), data = result.data;
      if (!/^[a-f0-9]{40,64}$/i.test(data.sha || '')) throw new Error('仓库没有返回固定版本号。');
      return { provider, repo, revision: data.sha, gated: !!data.gated, url: `https://hf-mirror.com/${repo}`, files: (data.siblings ?? []).filter(f => /\.(gguf|basalt|strata)$/i.test(f.rfilename || '')).map(f => ({ path: f.rfilename, bytes: f.lfs?.size || f.size, sha256: f.lfs?.sha256 || f.lfs?.oid, role: modelFileRole(basename(f.rfilename)) })) };
    }
    const data = await json(`https://modelscope.cn/api/v1/models/${repo}/repo/files?Revision=master&Recursive=true`);
    if (data.Code !== 200) throw new Error(data.Message || '无法读取 ModelScope 文件列表。');
    return { provider, repo, revision: 'master', url: `https://modelscope.cn/models/${repo}`, files: (data.Data?.Files ?? []).filter(f => /\.(gguf|basalt|strata)$/i.test(f.Path || '')).map(f => ({ path: f.Path, bytes: f.Size, sha256: f.Sha256, revision: f.Revision, role: modelFileRole(f.Name) })) };
  }
  async function download(input) {
    const provider = input.provider, repo = repository(input.repo), requested = new Set((Array.isArray(input.files) ? input.files : [input.file]).map(safeFile));
    if (!requested.size || requested.size > 128) throw new Error('请选择要下载的模型文件。');
    const listing = await files(provider, repo), selected = listing.files.filter(f => requested.has(f.path));
    if (selected.length !== requested.size) throw new Error('部分文件不属于该仓库或格式不受支持。');
    for (const item of selected.slice()) {
      const split = /^(.*)-\d{5}-of-(\d{5})\.gguf$/i.exec(item.path);
      if (split) for (const f of listing.files) if (f.path.startsWith(split[1] + '-') && f.path.endsWith(`-of-${split[2]}.gguf`) && !selected.some(x => x.path === f.path)) selected.push(f);
    }
    if (selected.some(f => !/^[a-f0-9]{64}$/i.test(f.sha256 || '') || !Number.isSafeInteger(f.bytes) || f.bytes < 1)) throw new Error('所选文件缺少官方 SHA-256 或大小信息，下载已停止。');
    const maxFiles = fetcher === fetch ? getDownloadEngine().state().settings.maxFiles : 2;
    if ([...tasks.values()].filter(t => t.state === 'running').length >= maxFiles) throw new Error(`已有 ${maxFiles} 个下载任务，请等待或取消。`);
    const requestedDirectory = String(input.directory || modelDirectory()).trim();
    if (!isAbsolute(requestedDirectory) || /[\x00-\x1f]/.test(requestedDirectory)) throw new Error('请填写下载文件夹的完整路径。');
    const main = selected.find(f => modelFileRole(basename(f.path)) === 'model') || selected[0];
    const folder = basename(main.path).replace(/\.(gguf|basalt|strata)$/i,'').replace(/-\d{5}-of-\d{5}$/i,'');
    if (new Set(selected.map(f=>basename(f.path).toLowerCase())).size !== selected.length) throw new Error('所选文件存在同名文件，请分开下载。');
    const root = resolve(requestedDirectory); await mkdir(root, { recursive: true }); const realRoot = realpathSync(root), dest = join(realRoot, folder);
    await mkdir(dest, { recursive: true });
    if (!realpathSync(dest).startsWith(realRoot + sep)) throw new Error('下载目录超出模型文件夹。');
    if ([...tasks.values()].some(t=>t.path.toLowerCase()===dest.toLowerCase()&&t.state!=='done')) throw new Error('此模型文件夹已有任务，请继续或移除原任务。');
    const total = selected.reduce((n, f) => n + f.bytes, 0), disk = await statfs(dest);
    if (disk.bavail * disk.bsize < total + 128 * 1024 ** 2) throw new Error('模型下载目录剩余空间不足。');
    const task = { id: randomUUID(), provider, repo, title: folder, speed: 0, state: 'running', total, downloaded: 0, percent: 0, path: dest, files: selected.map(f => ({ path: f.path, bytes: f.bytes })), message: '准备通过国内来源下载…' }; tasks.set(task.id, task); owned.set(task.id,new Set());
    const completed = new Set();
    const run = () => { const abort = new AbortController(); aborts.set(task.id,abort);task.state='running';task.message='正在连接下载来源…';
    const work = (async () => {
      let done = 0;
      for (const item of selected) {
        abort.signal.throwIfAborted();
        const name = safeFile(item.path), target = join(dest, basename(name)), part = target + '.part-' + task.id;
        if (completed.has(target)) { done += item.bytes; continue; }
        await mkdir(dirname(target), { recursive: true });
        if (!realpathSync(dirname(target)).startsWith(realRoot + sep)) throw new Error('下载路径超出模型文件夹。');
        if (existsSync(target)) throw new Error(`${name} 已存在，为保护原文件未覆盖。`);
        for (const path of [part,part+'.swiftfetch-part',part+'.swiftfetch-part.swiftfetch-resume']) owned.get(task.id).add(path);
        const rev = provider === 'huggingface' ? listing.revision : item.revision || 'master';
        const urls = provider === 'huggingface' ? [`https://hf-mirror.com/${repo}/resolve/${rev}/${encodePath(name)}?download=true`, `https://huggingface.co/${repo}/resolve/${rev}/${encodePath(name)}?download=true`] : [`https://modelscope.cn/models/${repo}/resolve/${rev}/${encodePath(name)}`];
        let succeeded = false, last; const failures = [];
        for (const url of (fetcher === fetch || transfer ? urls.slice(0, 1) : urls)) {
          let fd;
          try {
            if (fetcher === fetch || transfer) {
              await (transfer || getDownloadEngine()).download({ urls, target: part, resume:true, size: item.bytes, sha256: item.sha256, signal: abort.signal, onProgress: p => {
                task.engine = 'SwiftFetch'; task.phase = p.phase; task.speed = p.speed || 0;
                task.verifyPercent = p.verifyPercent;
                task.connections = p.activeConnections ?? p.connections;
                if (p.total > 0) task.downloaded = done + p.downloaded;
                task.percent = Math.min(100, Math.round(task.downloaded / total * 100));
                const stage = { queued: '等待下载空位', connecting: '正在连接并探测文件', retrying: '正在重试连接', waiting: '来源限流，等待恢复', verifying: '正在校验文件', done: '文件校验完成' }[p.phase];
                task.message = `${p.source ? p.source + ' · ' : ''}${stage || `SwiftFetch · ${task.connections ?? 0} 个活动连接 · 正在下载`} · ${name}`;
              } });
              await rename(part, target); completed.add(target);owned.get(task.id).add(target); succeeded = true; break;
            }
            const response = await fetcher(url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6 * 3600000)]), headers: { 'user-agent': 'BasaltLauncher-model-market' } });
            if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}，受限模型可能需要在站点申请授权。`);
            const hash = createHash('sha256'); let received = 0; fd = await open(part, 'wx'); task.message = `正在下载 ${name}`;
            for await (const chunk of response.body) { abort.signal.throwIfAborted(); received += chunk.length; if (received > item.bytes) throw new Error('下载大小超过站点记录。'); hash.update(chunk); await fd.writeFile(chunk); task.downloaded = done + received; task.percent = Math.round(task.downloaded / total * 100); }
            await fd.close(); fd = null;
            if (received !== item.bytes || hash.digest('hex') !== item.sha256.toLowerCase()) throw new Error('SHA-256 或文件大小校验失败。');
            await rename(part, target); completed.add(target);owned.get(task.id).add(target); succeeded = true; break;
          } catch (error) { last = error; failures.push(`${new URL(url).hostname}：${error.message}`); await fd?.close().catch(() => {}); await rm(part, { force: true }).catch(() => {}); if (abort.signal.aborted) throw error; }
        }
        if (!succeeded) throw new Error(failures.join('；') || last?.message || '下载失败'); done += item.bytes;
      }
      try { task.models = await onComplete(selected.filter(f => modelFileRole(basename(f.path)) === 'model').map(f => join(dest, basename(f.path)))); }
      catch (error) { task.registrationError = error.message; }
      abort.signal.throwIfAborted(); task.state = 'done'; task.speed=0; task.percent = 100; task.message = task.models?.length ? '下载和校验完成，请配置模型加载选项。' : '下载和校验完成，可在模型页面添加。';
    })().catch(error => { if (task.state !== 'paused') { task.state = abort.signal.aborted ? 'cancelled' : 'error'; task.message = error.message; } task.speed=0; }).finally(() => { aborts.delete(task.id); running.delete(task.id); changed(); });
    running.set(task.id,work); return work; };
    runners.set(task.id,run);void run();return {...task};
  }
  async function action(id, action, deleteFiles=false) {
    const task=tasks.get(id);if(!task)throw new Error('下载任务不存在。');
    if(action==='pause') {
      if(task.state==='running'){task.state='paused';task.message='下载已暂停，继续时保留已下载分段。';aborts.get(id)?.abort();await running.get(id);}
    } else if(action==='resume') {
      if(['paused','error','cancelled'].includes(task.state)){await running.get(id);void runners.get(id)();}
    } else if(action==='cancel'||action==='remove') {
      if(action==='remove'&&deleteFiles)await beforeRemove(task);
      task.state='cancelled';aborts.get(id)?.abort();await running.get(id);
      if(action==='remove') {
        if(deleteFiles) {
          const root=realpathSync(task.path)+sep;
          for(const path of owned.get(id)||[]) {
            // Only individual files this task created, inside the resolved model folder.
            if(!resolve(path).startsWith(root)||realpathSync(dirname(path))+sep!==root)throw new Error('下载文件路径发生变化，未删除文件。');
          }
          for(const path of owned.get(id)||[])await rm(path,{force:true});
          await rmdir(task.path).catch(()=>{});
        }
        tasks.delete(id);runners.delete(id);owned.delete(id);
      }
    } else throw new Error('不支持的下载操作。');
    changed();return {ok:true};
  }
  return { search, files, categories: listCategories, download, action, list: () => [...tasks.values()], cancel:id=>action(id,'cancel'), close() { for (const a of aborts.values()) a.abort(); } };
}
