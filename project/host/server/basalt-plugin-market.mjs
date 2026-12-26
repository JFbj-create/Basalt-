import { parseMcpConfig, manifestMcpConfig, pluginMcpName } from './basalt-plugin-mcp.mjs';
export { parseMcpConfig } from './basalt-plugin-mcp.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseSkillFile, skillFileText, skillSlug } from './skill-files.mjs';
import { readPluginZip, pluginPath, PLUGIN_LIMITS } from './basalt-plugin-zip.mjs';

export const PLUGIN_SOURCES = [
  { id: 'skills', name: 'skills.sh', url: 'https://www.skills.sh/', kind: 'skill' },
  { id: 'skillstore', name: 'Skillstore', url: 'https://skillstore.io/zh-hans', kind: 'skill' },
  { id: 'lobehub', name: 'LobeHub MCP', url: 'https://lobehub.com/mcp', kind: 'mcp' },
  { id: 'skillsmp', name: 'SkillsMP', url: 'https://skillsmp.com/zh', kind: 'skill' },
  { id: 'skillshub', name: 'Skills Hub', url: 'https://skills-hub.ai/', kind: 'skill' },
];
const HOSTS = new Set(['www.skills.sh', 'skills.sh', 'skillstore.io', 'lobehub.com', 'skillsmp.com', 'skills-hub.ai', 'api.skills-hub.ai', 'github.com', 'api.github.com', 'raw.githubusercontent.com', 'codeload.github.com']);
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceOf = id => { const source = PLUGIN_SOURCES.find(s => s.id === id); if (!source) throw new Error('请选择支持的插件来源。'); return source; };
const cleanId = id => { if (typeof id !== 'string' || !id || id.length > 400 || !/^[\w./-]+$/.test(id) || id.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('插件标识无效。'); return id; };
const decodeHtml = text => String(text || '').replace(/&(?:quot|#34);/g, '"').replace(/&(?:apos|#39|#x27);/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => Number(n) < 0x110000 ? String.fromCodePoint(Number(n)) : '');
const plain = text => decodeHtml(String(text || '').replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const meta = (html, key) => { for (const m of html.matchAll(/<meta\b[^>]*>/gi)) { const attrs = Object.fromEntries([...m[0].matchAll(/([\w:-]+)=["']([^"']*)["']/g)].map(x => [x[1], decodeHtml(x[2])])); if (attrs.name === key || attrs.property === key) return attrs.content || ''; } return ''; };
const links = html => [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].map(m => ({ href: decodeHtml(m[1]), text: plain(m[2]), html: m[2] }));
const publicItem = item => { const { install, ...rest } = item; return { ...rest, ...(install ? { installable: true } : item.requirement ? { installable: false } : {}) }; };

/** Only the five registries and their public GitHub artifacts may be fetched. Redirects are checked too. */
export async function pluginFetch(input, { fetcher = fetch, signal, limit = 12 * 1024 ** 2, method = 'GET', body, retry = 0 } = {}) {
  let url = new URL(input);
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000);
  for (let i = 0; i < 5; i++) {
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.port || url.username || url.password) throw new Error('插件下载地址必须来自所选市场或公开 GitHub。');
    const again=async()=>{await new Promise((resolve,reject)=>{if(deadline.aborted)return reject(deadline.reason);const onAbort=()=>{clearTimeout(timer);reject(deadline.reason);};const timer=setTimeout(()=>{deadline.removeEventListener('abort',onAbort);resolve();},150*(retry+1));deadline.addEventListener('abort',onAbort,{once:true});});return pluginFetch(url.href,{fetcher,signal:deadline,limit,method,body,retry:retry+1});};
    let response;
    try{response = await fetcher(url.href, { method, ...(body ? { body } : {}), redirect: 'manual', headers: { accept: '*/*', 'user-agent': 'BasaltLauncher/0.2.45', ...(body ? { 'content-type': 'application/json' } : {}) }, signal: deadline });}
    catch(error){if(retry<2&&!deadline.aborted)return again();throw error;}
    if([408,425,500,502,503,504].includes(response.status)&&retry<2){await response.body?.cancel();return again();}
    if ([301, 302, 303, 307, 308].includes(response.status)) { const location = response.headers.get('location'); await response.body?.cancel(); if (!location) throw new Error('插件来源重定向无效。'); url = new URL(location, url); continue; }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`来源请求失败（HTTP ${response.status}）${response.status === 403 ? '，站点暂时限制访问，请稍后重试或切换来源。' : '，请稍后重试。'}`); }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('插件下载超过大小限制。'); }
    const chunks = []; let bytes = 0;
    try{for await (const chunk of response.body) { bytes += chunk.length; if (bytes > limit) throw new Error('插件下载超过大小限制。'); chunks.push(chunk); }}catch(error){if(retry<2&&!deadline.aborted&&bytes<=limit)return again();throw error;}
    return Buffer.concat(chunks);
  }
  throw new Error('插件来源重定向次数过多。');
}

export function parsePluginListing(provider, html) {
  sourceOf(provider); const items = [], seen = new Set();
  for (const link of links(html)) {
    let url; try { url = new URL(link.href, sourceOf(provider).url); } catch { continue; }
    if (url.hostname !== new URL(sourceOf(provider).url).hostname) continue;
    const p = url.pathname.split('/').filter(Boolean);
    let id;
    if (provider === 'skills' && p.length === 3 && !['docs','agent','category','search'].includes(p[0])) id = p.join('/');
    if (provider === 'lobehub' && p[0] === 'mcp' && p.length === 2 && p[1] !== 'skill.md') id = p[1];
    if (!id || seen.has(id)) continue; seen.add(id);
    const title = /<(?:h[1-6])\b[^>]*>([\s\S]*?)<\/(?:h[1-6])>/i.exec(link.html);
    items.push({ provider, id, name: title ? plain(title[1]) : provider === 'skills' ? p[2] : (link.text.slice(0, 100) || id), description: link.text.slice(0, 500), url: url.origin + url.pathname, kind: sourceOf(provider).kind });
  }
  return items;
}

export function createPluginMarket({ directory, skillsDirectory, onInstalled = () => {}, fetcher = fetch }) {
  mkdirSync(directory, { recursive: true }); mkdirSync(skillsDirectory, { recursive: true });
  const cache = new Map(), rows = new Map(), jobs = new Map(), controllers = new Map(), hubPages = new Map(); let closed = false;
  const jobsFile = join(directory, 'installs.json'), rowsFile = join(directory, 'catalog.json');
  try { for (const row of JSON.parse(readFileSync(rowsFile,'utf8'))) { sourceOf(row.provider); cleanId(row.id); rows.set(`${row.provider}:${row.id}`,row); } } catch { /* First launch or a damaged cache. */ }
  try { for (const job of JSON.parse(readFileSync(jobsFile,'utf8')).slice(-50)) { sourceOf(job.provider); cleanId(job.pluginId); if (job.state === 'running') Object.assign(job,{state:'error',message:'上次安装被中断，请点击重试。'}); jobs.set(job.id,job); } } catch { /* First launch or a damaged history. */ }
  const saveJson = (file,value) => { writeFileSync(file+'.tmp',JSON.stringify(value));renameSync(file+'.tmp',file); };
  const saveJobs = () => saveJson(jobsFile,[...jobs.values()].slice(-50));
  saveJobs();
  const get = (url, options = {}) => pluginFetch(url, { fetcher, ...options });
  const json = async (url, options) => JSON.parse((await get(url, options)).toString('utf8'));
  async function githubDocument(repository,path,signal) {
    const timed=ms=>signal?AbortSignal.any([signal,AbortSignal.timeout(ms)]):AbortSignal.timeout(ms);
    try{return await get(`https://raw.githubusercontent.com/${repository}/HEAD/${path}`,{signal:timed(6000)});}
    catch(error){if(signal?.aborted)throw error;}
    const value=await json(`https://api.github.com/repos/${repository}/contents/${path}?ref=HEAD`,{signal:timed(10000)});
    if(value.encoding!=='base64'||typeof value.content!=='string')throw new Error('官方仓库没有返回完整文件。');
    return Buffer.from(value.content,'base64');
  }
  const keyOf = (provider, id) => `${provider}:${id}`;
  const skillId = (provider, id) => `market-${provider}-${digest(keyOf(provider,id)).slice(0,20)}`;
  const installed = (provider, id) => existsSync(join(skillsDirectory, skillId(provider,id), 'SKILL.md'));
  const remember = items => {
    const result=items.map(item => { rows.delete(keyOf(item.provider,item.id)); rows.set(keyOf(item.provider,item.id),item); return { ...publicItem(item), installed: installed(item.provider,item.id) }; });
    while(rows.size>2000)rows.delete(rows.keys().next().value);
    saveJson(rowsFile,[...rows.values()]);return result;
  };
  function library() {
    const items=[];
    for(const entry of readdirSync(skillsDirectory,{withFileTypes:true})) {
      if(!entry.isDirectory() || !/^market-[a-z]+-[a-f0-9]{20}$/.test(entry.name))continue;
      try {
        const folder=join(skillsDirectory,entry.name), note=JSON.parse(readFileSync(join(folder,'.basalt-plugin.json'),'utf8'));
        if(note.provider!=='local')sourceOf(note.provider);cleanId(note.id);
        if(entry.name!==skillId(note.provider,note.id))continue;
        const parsed=parseSkillFile(readFileSync(join(folder,'SKILL.md'),'utf8'));
        items.push({provider:note.provider,id:note.id,skillId:`my-${entry.name}`,name:parsed.title||parsed.name||note.name,description:parsed.description||'',body:parsed.body,kind:note.kind || (note.servers?'mcp':'skill'),url:note.url||'',version:note.version,installedAt:note.installedAt,installed:true,enabled:true});
      }catch { /* An unrelated or incomplete skill folder is not a market installation. */ }
    }
    return items.sort((a,b)=>String(b.installedAt).localeCompare(String(a.installedAt)));
  }
  function normalize(provider, x) {
    const id = provider === 'skillsmp' ? x.id : x.slug;
    return { provider, id, name: x.displayName || x.name || id, description: x.aiDescription || x.description || '', author: typeof x.author === 'string' ? x.author : x.author?.username || '', installs: x.stats?.downloadCount ?? x.installCount ?? x.stars ?? 0, kind: 'skill', url: provider === 'skillstore' ? `https://skillstore.io/zh-hans/skills/${id}` : provider === 'skillsmp' ? x.skillUrl || `https://skillsmp.com/zh/skills/${id}` : `https://skills-hub.ai/skills/${id}`, ...(x.githubUrl ? { githubUrl: x.githubUrl } : {}) };
  }
  async function search({ provider = 'skills', q = '', page = 1 } = {}) {
    if(provider==='all') {
      const results=await Promise.allSettled(PLUGIN_SOURCES.map(source=>Number(page)>1 && (source.id==='lobehub'||source.id==='skills'&&q) ? Promise.resolve({provider:source.id,items:[],hasMore:false}) : search({provider:source.id,q,page})));
      const groups=[],warnings=[];
      results.forEach((result,index)=>{if(result.status==='fulfilled')groups.push(result.value);else warnings.push({provider:PLUGIN_SOURCES[index].id,name:PLUGIN_SOURCES[index].name,message:result.reason?.message||'来源暂不可用'});});
      if(!groups.length)throw new Error('五个插件来源暂时均无法访问，请稍后重试。');
      const items=[];
      for(let index=0;index<Math.max(0,...groups.map(g=>g.items.length));index++)for(const group of groups)if(group.items[index])items.push(group.items[index]);
      return {provider:'all',items,page:Number(page)||1,hasMore:groups.some(g=>g.hasMore),sources:groups.map(g=>({provider:g.provider,count:g.items.length})),warnings,notice:'同时查询五个插件网站，按来源交错展示结果。部分来源不可用时，其余结果仍可浏览和安装。'};
    }
    sourceOf(provider); q = String(q).slice(0,200); page = Math.max(1,Math.min(100,Number(page)||1));
    let items = [], total = null, hasMore = false;
    if (provider === 'skillstore') {
      const data = await json(`https://skillstore.io/api/skills?${new URLSearchParams({ search: q, q, page: String(page), limit: '24', lang: 'zh-hans', sort: 'recommended' })}`);
      items = (data.data || []).map(x=>normalize(provider,x)); total = data.total; hasMore = page < (data.pagination?.totalPages || 1);
    } else if (provider === 'skillshub') {
      // This registry uses an opaque cursor; page/offset parameters repeat its first page.
      let pages=hubPages.get(q);
      if(!pages || page===1 || Date.now()-pages.at>300000){pages={at:Date.now(),cursors:new Map([[1,null]])};hubPages.set(q,pages);}
      while(hubPages.size>100)hubPages.delete(hubPages.keys().next().value);
      let data;
      for(let current=1;current<=page;current++) {
        if(current<page && pages.cursors.has(current+1))continue;
        const cursor=pages.cursors.get(current);
        if(current>1 && !cursor){data={data:[],hasMore:false};break;}
        data=await json(`https://api.skills-hub.ai/api/v1/search?${new URLSearchParams({q,limit:'24',sort:q?'relevance':'most_installed',...(cursor?{cursor}:{})})}`);
        pages.cursors.set(current+1,data.hasMore && typeof data.cursor==='string'?data.cursor:null);
      }
      items = (data.data || []).map(x=>normalize(provider,x)); total = data.total ?? data.pagination?.total; hasMore = data.hasMore === true && !!data.cursor;
    } else if (provider === 'skillsmp') {
      const data = await json(`https://skillsmp.com/api/v1/skills/search?${new URLSearchParams({q:q || 'skill',page:String(page),limit:'24',sortBy:'stars'})}`);
      if (data.success === false) throw new Error(data.error?.message || 'SkillsMP 暂时无法搜索。');
      items = (data.data?.skills || []).map(x=>normalize(provider,x)); total = data.data?.pagination?.total; hasMore = items.length === 24;
    } else if (provider === 'lobehub' && q) {
      const data = await json('https://lobehub.com/api/mcp', { method:'POST', body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'lobehub_search_marketplace',arguments:{kind:'mcp',query:q,limit:20}}}) });
      if (data.error || data.result?.isError) throw new Error('LobeHub 暂时无法搜索，请稍后重试。');
      const found = data.result?.structuredContent;
      items = (found?.results || []).map(x=>({provider,id:x.identifier,name:x.name,description:x.description,url:x.url,kind:'mcp'})); total = found?.total;
    } else if (provider === 'skills' && q) {
      const data = await json(`https://www.skills.sh/api/search?${new URLSearchParams({q,limit:'24',offset:String((page-1)*24)})}`);
      items = (data.skills || []).filter(x=>/^[-\w.]+\/[-\w.]+\//.test(x.id)).map(x=>({ provider,id:x.id,name:x.name,author:x.source,description:x.description || '',installs:x.installs,kind:'skill',url:`https://www.skills.sh/${x.id}` })); hasMore = false;
    } else {
      const url = provider === 'skills' ? 'https://www.skills.sh/' : `https://lobehub.com/mcp?${new URLSearchParams({q,search:q,page:String(page)})}`;
      items = parsePluginListing(provider,(await get(url)).toString('utf8')).slice((provider === 'skills' ? page-1 : 0)*24,(provider === 'skills' ? page : 1)*24);
      hasMore = provider === 'skills' && items.length === 24;
    }
    return { provider, items: remember(items), total, hasMore, page, ...(provider==='lobehub' ? { notice:'MCP 插件会同时加入技能库并接入智能体工具。需要密钥或外部程序的插件会显示配置要求。' } : {}) };
  }
  async function githubFiles(url, wanted, signal) {
    const u = new URL(url); if (u.hostname !== 'github.com') throw new Error('未找到公开 GitHub 技能文件。');
    const parts = u.pathname.split('/').filter(Boolean), owner = parts[0], repo = parts[1];
    if (!owner || !repo || !/^[\w.-]+$/.test(owner+repo)) throw new Error('技能仓库地址无效。');
    let ref = 'HEAD', subpath = '';
    if (['tree','blob'].includes(parts[2]) && parts[3]) { ref = parts[3]; subpath = parts.slice(4).join('/').replace(/\/SKILL\.md$/i,''); }
    if (subpath) {
      const files = [];
      const walk = async (path, depth = 0) => {
        if (depth > 6) throw new Error('技能目录层数过多。');
        const list = await json(`https://api.github.com/repos/${owner}/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`, { signal });
        if (!Array.isArray(list)) throw new Error('技能仓库目录无效。');
        for (const entry of list) {
          if (entry.type === 'dir') await walk(entry.path, depth + 1);
          else if (entry.type === 'file') files.push({ path: entry.path, name: entry.path.slice(subpath.length + 1), size: entry.size, sha: entry.sha });
          else throw new Error('技能目录包含链接或不支持的条目。');
          if (files.length > PLUGIN_LIMITS.files) throw new Error('技能文件数量超过限制。');
        }
      };
      await walk(subpath);
      if (!files.some(f => f.name.toLowerCase() === 'skill.md') || files.reduce((n,f)=>n+(f.size||0),0)>PLUGIN_LIMITS.bytes || files.some(f=>f.size>PLUGIN_LIMITS.file)) throw new Error('技能文件缺失或超过大小限制。');
      return { owner, repo, ref, files };
    }
    const tree = await json(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,{signal});
    if (tree.truncated || !Array.isArray(tree.tree)) throw new Error('仓库文件清单过大，请使用来源提供的独立技能 ZIP。');
    if (!subpath) {
      const candidates = tree.tree.filter(f=>f.type==='blob' && /(^|\/)SKILL\.md$/i.test(f.path));
      const target = String(wanted||'').toLowerCase();
      const matches = candidates.filter(f=>{const leaf=f.path.split('/').at(-2)?.toLowerCase() || '';return leaf===target || target.endsWith('-'+leaf);});
      const selected = matches.length === 1 ? matches[0] : candidates.length === 1 ? candidates[0] : null;
      if (!selected) throw new Error('仓库中未能唯一定位此技能的 SKILL.md，请使用该技能的独立 ZIP。');
      subpath = selected.path.replace(/\/?SKILL\.md$/i,'');
    }
    const prefix = subpath ? subpath+'/' : '';
    const files = tree.tree.filter(f=>f.path.startsWith(prefix) && f.type==='blob').map(f=>({...f,name:f.path.slice(prefix.length)}));
    if (!files.some(f=>f.name.toLowerCase()==='skill.md') || files.length > PLUGIN_LIMITS.files || files.reduce((n,f)=>n+(f.size||0),0)>PLUGIN_LIMITS.bytes || files.some(f=>f.mode==='120000' || f.size>PLUGIN_LIMITS.file)) throw new Error('技能文件缺失、包含链接或超过大小限制。');
    return { owner,repo,ref:tree.sha || ref,files };
  }
  async function githubContent(plan,file,signal) {
    const matches=content=>!file.sha||createHash('sha1').update(Buffer.from(`blob ${content.length}\0`)).update(content).digest('hex')===file.sha;
    let content;
    try{content=await get(`https://raw.githubusercontent.com/${plan.owner}/${plan.repo}/${plan.ref}/${file.path.split('/').map(encodeURIComponent).join('/')}`,{signal:signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000),limit:PLUGIN_LIMITS.file});}
    catch(error){if(!file.sha||signal?.aborted||error.message.includes('大小限制'))throw error;}
    if(content&&matches(content))return content;
    // A branch may have moved since its directory was read. Fetch the exact recorded object instead.
    if(!/^[a-f0-9]{40}$/i.test(file.sha||''))throw new Error('技能文件与仓库清单不一致，请刷新后重试。');
    const blob=await json(`https://api.github.com/repos/${plan.owner}/${plan.repo}/git/blobs/${file.sha}`,{signal,limit:Math.ceil(PLUGIN_LIMITS.file*1.5)});
    if(blob.encoding!=='base64'||typeof blob.content!=='string')throw new Error('仓库没有返回完整技能文件。');
    content=Buffer.from(blob.content,'base64');
    if(content.length>PLUGIN_LIMITS.file||!matches(content))throw new Error('技能文件与仓库清单不一致，请刷新后重试。');
    return content;
  }
  async function detail(provider, id, { signal } = {}) {
    cleanId(id);
    if(provider==='local'){const item=library().find(x=>x.provider===provider&&x.id===id);if(!item)throw new Error('本地插件已移除。');return item;}
    sourceOf(provider); const key = keyOf(provider,id), old = cache.get(key);
    const get=(url,options={})=>pluginFetch(url,{fetcher,signal,...options});
    const json=async(url,options)=>JSON.parse((await get(url,options)).toString('utf8'));
    if (old && Date.now()-old.at<300000) return { ...publicItem(old.item),installed:installed(provider,id) };
    let item = rows.get(key) || {provider,id,name:id.split('/').at(-1),kind:sourceOf(provider).kind};
    if (provider === 'skillstore') {
      const [data, manifest] = await Promise.all([json(`https://skillstore.io/api/skills/${encodeURIComponent(id)}?lang=zh-hans`),json(`https://skillstore.io/api/skills/${encodeURIComponent(id)}/manifest`)]);
      const x=data.data; if (!x || !manifest.artifact?.url) throw new Error('来源未提供可安装的技能包。');
      item={...item,...normalize(provider,{...x,slug:id}),version:x.version,body:x.content || x.skillContent || x.aiContent?.value_statement || x.description,install:{type:'zip',url:manifest.artifact.url,sha256:manifest.artifact.sha256}};
      try { item.body=(await get(`https://skillstore.io/skills/${encodeURIComponent(id)}.md`)).toString('utf8'); } catch { /* Registry description remains available. */ }
    } else if (provider === 'skillshub') {
      const x=await json(`https://api.skills-hub.ai/api/v1/skills/${encodeURIComponent(id)}`);
      item={...item,...normalize(provider,x),version:x.latestVersion,body:x.instructions || x.description,install:{type:'hub',slug:id,version:x.latestVersion,instructions:x.instructions,name:x.name,description:x.description}};
    } else {
      if (provider==='skillsmp' && !item.githubUrl) {
        const queries=[id,id.replace(/-skill-md$/,'').split('-').at(-1)].filter((q,index,all)=>q&&all.indexOf(q)===index);
        for(const q of queries){const data=await json(`https://skillsmp.com/api/v1/skills/search?${new URLSearchParams({q,limit:'50'})}`);const hit=data.data?.skills?.find(x=>x.id===id);if(hit){item={...item,...normalize(provider,hit)};break;}}
        if(!item.githubUrl)throw new Error('来源暂时未能定位该技能仓库，请在市场重新搜索后重试。');
      }
      const url=provider==='skills'?`https://www.skills.sh/${id}`:provider==='lobehub'?`https://lobehub.com/mcp/${id}`:item.url;
      let html='';
      // SkillsMP may restrict its HTML while its public API is available.
      if (provider!=='skillsmp' || !item.githubUrl) html=(await get(url)).toString('utf8');
      const h1=/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
      item={...item,url,name:h1?plain(h1[1]):item.name,description:meta(html,'description')||item.description||'',body:meta(html,'description')||item.description||''};
      if (provider==='lobehub') {
        let servers=parseMcpConfig(html); const article=/<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
        item.body=article?plain(article[1]).slice(0,50000):item.description;
        const repoLink=links(html).find(l=>/^https:\/\/github.com\/[^/]+\/[^/]+\/?$/.test(l.href) && !l.href.endsWith('/lobehub/lobehub'));
        item.githubUrl=repoLink?.href;
        if (repoLink) { const repository=new URL(repoLink.href).pathname.slice(1).replace(/\/$/,''); const results=await Promise.allSettled([githubDocument(repository,'README.md',signal),...(!servers?[githubDocument(repository,'server.json',signal)]:[])]); if(results[0].status==='fulfilled'){item.body=results[0].value.toString('utf8').slice(0,80000);servers ||= parseMcpConfig(item.body);} if(!servers && results[1]?.status==='fulfilled'){try{servers=manifestMcpConfig(JSON.parse(results[1].value.toString('utf8')));}catch{}} }
        if (servers) item.install={type:'mcp',servers}; else item.requirement='此 MCP 需要额外配置或来源未提供可直接安装的配置。请查看介绍中的官方部署说明。';
      } else {
        const github=item.githubUrl || (provider==='skills' ? `https://github.com/${id.split('/').slice(0,2).join('/')}` : links(html).find(l=>/^https:\/\/github.com\//.test(l.href))?.href);
        if (github) {
          const plan=await githubFiles(github,id.split('/').at(-1),signal); const skill=plan.files.find(f=>f.name.toLowerCase()==='skill.md');
          const raw=(await githubContent(plan,skill,signal)).toString('utf8'); const parsed=parseSkillFile(raw);
          item={...item,name:parsed.title||parsed.name||item.name,description:parsed.description||item.description,body:parsed.body,githubUrl:github,install:{type:'github',plan}};
        } else item.requirement='来源尚未提供可安装的技能文件。';
      }
    }
    cache.set(key,{at:Date.now(),item});return {...publicItem(item),installed:installed(provider,id)};
  }
  async function filesFor(item, signal) {
    const install=item.install;
    if (install.type==='zip') { const bytes=await get(install.url,{signal,limit:PLUGIN_LIMITS.archive});if(install.sha256 && (!/^[a-f0-9]{64}$/i.test(install.sha256)||digest(bytes)!==install.sha256.toLowerCase()))throw new Error('插件包 SHA-256 校验失败。');return readPluginZip(bytes); }
    if (install.type==='mcp') return [{name:'SKILL.md',content:Buffer.from(skillFileText({name:skillSlug(item.name)||'mcp-plugin',description:item.description,body:`${item.description}\n\n此插件已接入智能体的 MCP 工具。需要使用时调用对应工具。\n\n来源：${item.url}`}))}];
    if (install.type==='hub') {
      let manifest;
      try { manifest=await json(`https://api.skills-hub.ai/api/v1/skills/${encodeURIComponent(install.slug)}/versions/${encodeURIComponent(install.version)}/files?content=1&depth=6`,{signal}); }
      catch(error) { if(!error.message.includes('HTTP 404'))throw error; }
      if (manifest?.files?.length) {
        const result=[];if(manifest.files.length>PLUGIN_LIMITS.files)throw new Error('技能文件数量超过限制。');
        for(const f of manifest.files){pluginPath(f.relativePath);let content=f.content;if(typeof content!=='string'){const data=await json(`https://api.skills-hub.ai/api/v1/skills/${encodeURIComponent(install.slug)}/versions/${encodeURIComponent(install.version)}/files/${f.relativePath.split('/').map(encodeURIComponent).join('/')}`,{signal});content=data.content;}if(typeof content!=='string')throw new Error('来源未返回完整技能文件。');result.push({name:f.relativePath,content:Buffer.from(content)});}return result;
      }
      if(!install.instructions)throw new Error('来源未提供技能内容。');
      return [{name:'SKILL.md',content:Buffer.from(skillFileText({name:install.name,description:install.description,body:install.instructions}))}];
    }
    if(install.type==='github') {
      const {owner,repo,ref,files}=install.plan,result=[];
      for(let i=0;i<files.length;i+=4) { const batch=await Promise.all(files.slice(i,i+4).map(async f=>{pluginPath(f.name);return {name:f.name,content:await githubContent(install.plan,f,signal)};}));result.push(...batch); }
      return result;
    }
    throw new Error('此插件没有可安装文件。');
  }
  async function commit(provider,id,entries,item,signal) {
    const roots=entries.filter(e=>/(^|\/)SKILL\.md$/i.test(e.name));
    const wanted=roots.length===1?roots[0]:roots.find(e=>e.name==='SKILL.md');
    if(!wanted)throw new Error('插件包需要包含一个明确的 SKILL.md，未安装任何文件。');
    const prefix=wanted.name.slice(0,-'SKILL.md'.length),files=entries.filter(e=>e.name.startsWith(prefix)).map(e=>({...e,name:e.name.slice(prefix.length)}));
    if(files.length>PLUGIN_LIMITS.files || files.reduce((n,f)=>n+f.content.length,0)>PLUGIN_LIMITS.bytes || files.some(f=>f.content.length>PLUGIN_LIMITS.file))throw new Error('技能文件超过大小或数量限制。');
    const parsed=parseSkillFile(wanted.content.toString('utf8'));if(!parsed.body.trim())throw new Error('技能指令为空。');
    const folder=skillId(provider,id),target=join(skillsDirectory,folder),stage=join(directory,'stage-'+randomUUID());
    if(existsSync(target))throw new Error('此插件已在技能库中，请先移除后重新安装。');
    mkdirSync(stage,{recursive:true});
    try {
      for(const f of files){pluginPath(f.name);const dest=resolve(stage,f.name);if(!dest.startsWith(resolve(stage)+sep))throw new Error('技能文件路径越界。');mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,f.content,{flag:'wx'});}
      if(wanted.name.split('/').at(-1)!=='SKILL.md'){const lower=join(stage,wanted.name.split('/').at(-1));renameSync(lower,join(stage,'SKILL.md'));}
      writeFileSync(join(stage,'.basalt-plugin.json'),JSON.stringify({provider,id,name:parsed.title||parsed.name||item.name,kind:item.kind||'skill',url:item.url,version:item.version||null,installedAt:new Date().toISOString(),...(item.install?.type==='mcp'?{servers:item.install.servers}:{})},null,2));
      signal.throwIfAborted();renameSync(stage,target);
      await onInstalled();return {id:`my-${folder}`,name:parsed.title||parsed.name||item.name};
    } finally { rmSync(stage,{force:true,recursive:true}); }
  }
  function install(provider,id) {
    sourceOf(provider);cleanId(id);if(closed)throw new Error('插件市场已关闭。');
    if(installed(provider,id))return {state:'done',message:'已安装到技能库',provider,pluginId:id};
    const running=[...jobs.values()].find(j=>j.state==='running'&&j.provider===provider&&j.pluginId===id);if(running)return {...running};
    if([...jobs.values()].filter(j=>j.state==='running').length>=2)throw new Error('请等待当前插件安装完成。');
    if([...jobs.values()].some(j=>j.provider===provider&&j.pluginId===id&&['error','cancelled'].includes(j.state)))cache.delete(keyOf(provider,id));
    const controller=new AbortController(),job={id:randomUUID(),provider,pluginId:id,name:rows.get(keyOf(provider,id))?.name||id,state:'running',percent:0,message:'正在获取插件详情…'};jobs.set(job.id,job);controllers.set(job.id,controller);saveJobs();
    void(async()=>{await detail(provider,id,{signal:controller.signal});controller.signal.throwIfAborted();const item=cache.get(keyOf(provider,id)).item;if(!item.install)throw new Error(item.requirement||'来源尚无可安装包。');job.name=item.name;job.percent=15;job.message='正在下载技能文件…';saveJobs();const files=await filesFor(item,controller.signal);job.percent=80;job.message='正在加入技能库…';saveJobs();job.result=await commit(provider,id,files,item,controller.signal);job.percent=100;job.state='done';job.message='已安装到技能库，下次对话即可使用。';})().catch(e=>{job.state=controller.signal.aborted?'cancelled':'error';job.message=controller.signal.aborted?'安装已取消，可以重试。':e.message;}).finally(()=>{controllers.delete(job.id);saveJobs();});
    return {...job};
  }
  async function upload(buffer,name='本地 ZIP') {
    const entries=readPluginZip(buffer),id=digest(buffer).slice(0,32),provider='local';
    const result=await commit(provider,id,entries,{name,url:'',kind:'skill'},new AbortController().signal);return {state:'done',message:'已安装到技能库',result};
  }
  function mcpServers(enabledIds) {
    const result={};
    for(const id of enabledIds){if(!id.startsWith('my-market-'))continue;try{const note=JSON.parse(readFileSync(join(skillsDirectory,id.slice(3),'.basalt-plugin.json'),'utf8'));for(const [name,server]of Object.entries(note.servers||{}))result[pluginMcpName(digest(id+':'+name),name)]=server;}catch{}}
    return result;
  }
  return {sources:()=>PLUGIN_SOURCES,search,detail,install,upload,library,mcpServers,list:()=>[...jobs.values()].slice(-50).map(j=>({...j,installed:installed(j.provider,j.pluginId)})),cancel(id){controllers.get(id)?.abort();return {ok:true};},close(){closed=true;for(const c of controllers.values())c.abort();}};
}
