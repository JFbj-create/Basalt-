import { useEffect, useRef, useState } from 'react';
import { Btn, ErrorNotice, Icon, Select } from '../components/ui';
import { Screen } from '../components/layout';
import { PluginChinese, PluginChineseMarkdown, PluginChineseContext, PluginTranslationModeContext } from '../components/PluginChinese';
import { api } from '../lib/client';
import { useBasaltData } from '../lib/basalt';
import { useLocation } from '../lib/router';
import { deleteSkill, loadSkills, toggleSkill, useStore } from '../lib/store';
import '../styles/plugin-market.css';

interface Source { id: string; name: string; url: string; kind: string }
interface Plugin { provider: string; id: string; name: string; description: string; author?: string; installs?: number; kind: string; url: string; version?: string; body?: string; githubUrl?: string; requirement?: string; installed?: boolean; installable?: boolean; skillId?: string; enabled?: boolean; installedAt?: string; onlyIn?: string | null }
interface Results { items: Plugin[]; page: number; total?: number; hasMore: boolean; notice?: string; warnings?: {provider:string;name:string;message:string}[]; sources?: {provider:string;count:number}[] }
interface Job { id: string; provider: string; pluginId: string; name: string; state: string; percent: number; message: string; installed?: boolean }
const sources: Source[] = [
  { id: 'skills', name: 'skills.sh', url: 'https://www.skills.sh/', kind: 'skill' },
  { id: 'skillstore', name: 'Skillstore', url: 'https://skillstore.io/zh-hans', kind: 'skill' },
  { id: 'lobehub', name: 'LobeHub MCP', url: 'https://lobehub.com/mcp', kind: 'mcp' },
  { id: 'skillsmp', name: 'SkillsMP', url: 'https://skillsmp.com/zh', kind: 'skill' },
  { id: 'skillshub', name: 'Skills Hub', url: 'https://skills-hub.ai/', kind: 'skill' },
];
const sourceName = (id: string) => id === 'all' ? '全部来源' : id === 'local' ? '本地 ZIP' : sources.find(s => s.id === id)?.name || id;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
export function PluginMarket() {
  const location = useLocation(), params = location.query;
  const libraryView = params.get('view') === 'library';
  const provider = sources.some(s => s.id === params.get('source')) || ['all',...(libraryView?['local']:[])].includes(params.get('source') || '') ? params.get('source')! : 'all';
  const detailId = params.get('id'), submitted = params.get('q') || '', page = Math.max(1, Number(params.get('page')) || 1);
  const detailSource = params.get('pluginSource') || (detailId && provider !== 'all' ? provider : null);
  const kind = params.get('type') || 'all', installStatus = params.get('status') || 'all';
  const [query, setQuery] = useState(submitted), [result, setResult] = useState<Results | null>(null), [remoteDetail, setRemoteDetail] = useState<Plugin | null>(null);
  const [busy, setBusy] = useState(false), [pending, setPending] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState(''), [removing, setRemoving] = useState('');
  const [chinese,setChinese]=useState(()=>localStorage.getItem('basalt-plugin-chinese')!=='off');
  const [translationMode,setTranslationMode]=useState<'fast'|'local'>(()=>localStorage.getItem('basalt-plugin-translation-mode')==='local'?'local':'fast');
  const completed = useRef(new Set<string>()), upload = useRef<HTMLInputElement>(null);
  const skills = useStore(s => s.skills);
  const { data: tasks, refresh } = useBasaltData<{ items: Job[] }>('/api/plugins/installs', 1500);
  const { data: library, refresh: refreshLibrary, error: libraryError } = useBasaltData<{ items: Plugin[] }>('/api/plugins/library', 3000);
  const installed = (library?.items || []).map(item => { const skill = skills.find(s => s.id === item.skillId); return skill ? { ...item, name:skill.name, description:skill.description, enabled:skill.enabled, onlyIn:skill.onlyIn } : item; });
  const installedFor = (item: Plugin) => installed.find(x => x.provider === item.provider && x.id === item.id);
  const detail = libraryView ? installed.find(x => x.provider === detailSource && x.id === detailId) : remoteDetail;
  const source = sources.find(s => s.id === provider);
  function href(change: Record<string, string | null> = {}) {
    const next = new URLSearchParams(params);
    for (const [key,value] of Object.entries(change)) { if (value === null || value === '') next.delete(key); else next.set(key,value); }
    return '#/plugins' + (next.size ? '?' + next.toString() : '');
  }
  function navigate(change: Record<string, string | null>) { window.location.hash = href(change); }
  function openItem(item: Plugin) { navigate({ pluginSource:item.provider,id:item.id }); }
  function back() { navigate({id:null,pluginSource:null}); }
  useEffect(() => { setQuery(submitted); }, [submitted,provider,libraryView]);
  useEffect(() => { void loadSkills().catch(() => undefined); }, []);
  useEffect(() => {
    const abort = new AbortController(); setError(''); setNotice(''); setRemoteDetail(null); setRemoving('');
    if (libraryView) { setBusy(false); return; }
    setBusy(true); if (!detailId) setResult(null);
    const endpoint = detailId ? '/api/plugins/detail?' + new URLSearchParams({provider:detailSource || provider,id:detailId}) : '/api/plugins/search?' + new URLSearchParams({provider,q:submitted,page:String(page)});
    void api.get<Plugin | Results>(endpoint,abort.signal).then(data => {
      if (abort.signal.aborted) return;
      if (detailId) setRemoteDetail(data as Plugin); else setResult(data as Results);
      document.querySelector('.main__body')?.scrollTo({top:0,behavior:'auto'});
    }).catch(e => { if (!abort.signal.aborted) setError(message(e)); }).finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => abort.abort();
  }, [provider,detailSource,detailId,libraryView,submitted,page]);
  useEffect(() => {
    const done = tasks?.items.filter(j => j.state === 'done' && !completed.current.has(j.id)) ?? [];
    if (done.length) { done.forEach(j => completed.current.add(j.id)); void loadSkills().catch(() => undefined); void refreshLibrary(); }
  }, [tasks,refreshLibrary]);
  const jobFor = (item: Plugin) => tasks?.items.filter(j => j.provider === item.provider && j.pluginId === item.id).at(-1);
  const isInstalled = (item: Plugin) => library ? !!installedFor(item) : jobFor(item)?.installed ?? item.installed;
  // Installed filtering uses the complete local library instead of the current remote page.
  const libraryListing = libraryView || installStatus === 'installed';
  const candidates = libraryListing ? installed.filter(item => (provider === 'all' || item.provider === provider) && `${item.name} ${item.description} ${item.author || ''}`.toLowerCase().includes(submitted.toLowerCase())) : result?.items || [];
  const visible = candidates.filter(item => (kind === 'all' || item.kind === kind) && (installStatus !== 'available' || !isInstalled(item)));
  async function action(key: string, fn: () => Promise<unknown>) { setPending(key); setError(''); try { await fn(); } catch(e) { setError(message(e)); } finally { setPending(''); } }
  async function install(item: Plugin) { await action(item.id, async () => { const job = await api.post<Job>('/api/plugins/installs',{provider:item.provider,id:item.id}); setNotice(`${job.message} · 可在左侧“下载”查看进度。`); await refresh(); }); }
  function installButton(item: Plugin) {
    const running = jobFor(item)?.state === 'running', done = isInstalled(item);
    return <Btn size="sm" variant={done ? 'secondary' : 'primary'} icon={done ? 'check' : 'download'} disabled={done || running || pending === item.id || item.installable === false} onClick={() => void install(item)}>{done ? '已在技能库' : running ? '正在安装…' : jobFor(item)?.state === 'error' ? '重试安装' : '下载安装'}</Btn>;
  }
  function manage(item: Plugin) {
    if (!item.skillId) return null;
    return <div className="plugin-manage"><button className="st-toggle" role="switch" aria-label={`启用 ${item.name}`} aria-checked={item.enabled !== false} disabled={!!pending} onClick={() => void action(item.skillId!,async () => { await toggleSkill(item.skillId!,item.enabled === false); await refreshLibrary(); })}/><span className="xs muted">{item.enabled === false ? '已停用' : '已启用'}</span><Btn size="sm" variant="ghost" icon="trash" disabled={!!pending} onClick={() => setRemoving(item.skillId!)}>移除</Btn>{removing === item.skillId ? <div className="plugin-remove-confirm"><span className="small">从技能库移除？会保留备份。</span><Btn size="sm" onClick={() => setRemoving('')}>取消</Btn><Btn size="sm" variant="danger" disabled={!!pending} onClick={() => void action(item.skillId!,async () => { await deleteSkill(item.skillId!); await refreshLibrary(); await refresh(); setRemoving(''); setNotice('已移除插件，备份保存在 skills-removed。'); if(detailId)navigate({id:null,pluginSource:null}); })}>确认移除</Btn></div> : null}</div>;
  }
  function rememberList() { window.history.replaceState({...window.history.state,pluginList:window.location.hash},''); }
  return <PluginChineseContext.Provider value={chinese}><PluginTranslationModeContext.Provider value={translationMode}><Screen plainHeader title="插件市场" actions={<><Btn icon="folder" onClick={() => { window.location.hash = '#/skills'; }}>技能库</Btn><Btn icon="plus" disabled={pending === 'upload'} onClick={() => upload.current?.click()}>导入 ZIP</Btn></>}>
    <input ref={upload} type="file" accept=".zip,application/zip" hidden aria-label="导入技能 ZIP" onChange={async e => {
      const file=e.target.files?.[0];e.target.value='';if(!file)return;
      await action('upload',async()=>{if(file.size>64*1024**2)throw new Error('插件 ZIP 不能超过 64 MB。');setNotice('正在安装本地技能包…');const response=await fetch('/api/plugins/upload',{method:'POST',headers:{'content-type':'application/zip'},body:file});const data=await response.json();if(!response.ok)throw new Error(data.error||'安装失败');await loadSkills();await refreshLibrary();setNotice('已安装到技能库，下次对话即可使用。');});
    }}/>
    <div className="wrap stack stack--lg plugin-market">
      {detailId ? <>
      <div className="plugin-translation-controls"><span className="xs muted">内置中文翻译 · 缓存即时显示，译文逐条加载</span><Select ariaLabel="插件翻译模式" value={translationMode} options={[{value:'fast',label:'自动快速翻译'},{value:'local',label:'本地批量翻译'}]} onChange={value=>{setTranslationMode(value as 'fast'|'local');localStorage.setItem('basalt-plugin-translation-mode',value);}}/><label className="row small"><input type="checkbox" aria-label="自动中文翻译" checked={chinese} onChange={e=>{setChinese(e.target.checked);localStorage.setItem('basalt-plugin-chinese',e.target.checked?'on':'off');}}/>自动中文</label><Btn size="sm" variant="ghost" onClick={()=>{setChinese(!chinese);localStorage.setItem('basalt-plugin-chinese',!chinese?'on':'off');}}>{chinese?'查看原文':'显示中文'}</Btn></div>
      <nav className="plugin-views" aria-label="插件视图"><Btn variant={!libraryView?'primary':'ghost'} onClick={() => navigate({view:null,source:source?.id||'all',id:null,pluginSource:null,page:null,status:null})}>发现插件</Btn><Btn variant={libraryView?'primary':'ghost'} onClick={() => navigate({view:'library',source:'all',id:null,pluginSource:null,page:null,status:null})}>已安装插件{library ? `（${library.items.length}）` : ''}</Btn></nav>
        <div className="row"><Btn icon="chevron" onClick={back}>返回插件列表</Btn><span className="small muted">{sourceName(detailSource || provider)}</span></div>
        {detail ? <article className="st-card native-choice plugin-detail">
          <header className="plugin-detail-heading"><div className="plugin-emblem"><Icon name={detail.kind==='mcp'?'tool':'skills'} size={28}/></div><div><div className="row"><span className="version-tag">{detail.kind==='mcp'?'MCP 工具':'技能'}</span>{detail.version?<span className="small muted">v{detail.version}</span>:null}</div><h2 className="h2"><PluginChinese text={detail.name} showOriginal/></h2><p className="small muted">{detail.author||sourceName(detailSource || provider)}</p></div><div className="plugin-detail-install">{libraryView?manage(detail):installButton(detail)}</div></header>
          <p className="plugin-description"><PluginChinese text={detail.description}/></p>{detail.requirement?<p className="small muted" role="status">{detail.requirement}</p>:null}
          <p className="small muted">{detail.kind==='mcp'?'安装后加入技能库，并连接智能体的 MCP 工具。可在已安装插件中停用或移除。':'下载并安装到软件技能库，保留技能附带的脚本与参考文件。'}</p>
          <div className="plugin-detail-links">{detail.url?<a href={detail.url} target="_blank" rel="noreferrer">来源页面</a>:null}{detail.githubUrl?<a href={detail.githubUrl} target="_blank" rel="noreferrer">源代码</a>:null}</div>
          <div className="plugin-readme"><h3 className="h4">插件介绍</h3><PluginChineseMarkdown text={detail.body||detail.description}/></div>
        </article> : libraryView && library ? <p className="small muted">该插件已移除，请返回列表。</p> : null}
      </> : <>
        <section className="st-card native-choice plugin-search-panel">
          <form className="plugin-search" onSubmit={e=>{e.preventDefault();navigate({q:query,page:null});}}><input className="st-input" type="search" aria-label="搜索插件" placeholder={libraryView?'搜索已安装插件…':'搜索插件名称、作者或技能…'} value={query} onChange={e=>setQuery(e.target.value)}/><Btn type="submit" variant="primary" icon="search" disabled={busy}>搜索插件</Btn></form>
          <div className="plugin-filters">
            <Select ariaLabel="插件市场来源" value={provider} options={[{value:'all',label:'全部来源'},...(libraryView?[{value:'local',label:'本地 ZIP'}]:[]),...sources.map(s=>({value:s.id,label:s.name}))]} onChange={value=>navigate({source:value,page:null,type:null})}/>
            <Select ariaLabel="插件类型" value={kind} options={[{value:'all',label:'全部插件类型'},{value:'skill',label:'智能体技能'},{value:'mcp',label:'MCP 工具'}]} onChange={value=>navigate({type:value})}/>
            {libraryView?<Btn icon="refresh" disabled={!!pending} onClick={()=>void action('refresh',async()=>{await loadSkills();await refreshLibrary();})}>刷新插件库</Btn>:<Select ariaLabel="插件安装状态" value={installStatus} options={[{value:'all',label:'全部安装状态'},{value:'available',label:'未安装'},{value:'installed',label:'已安装'}]} onChange={value=>navigate({status:value,page:null})}/>}
          </div>
          <div className="plugin-list-meta"><span className="xs muted">{libraryListing?`${visible.length} 个已安装插件`:sourceName(provider)+(result?.total?` · ${result.total.toLocaleString()} 个插件`:'')}</span>{source?<a className="xs" href={source.url} target="_blank" rel="noreferrer">访问来源</a>:null}</div>
          <p className="xs muted plugin-search-hint">{libraryView?'与软件技能库同步，启用或停用后对下次对话生效。':'点击标题查看介绍，下载安装后自动加入软件技能库。'}</p>
        </section>
      <div className="plugin-translation-controls"><span className="xs muted">内置中文翻译 · 缓存即时显示，译文逐条加载</span><Select ariaLabel="插件翻译模式" value={translationMode} options={[{value:'fast',label:'自动快速翻译'},{value:'local',label:'本地批量翻译'}]} onChange={value=>{setTranslationMode(value as 'fast'|'local');localStorage.setItem('basalt-plugin-translation-mode',value);}}/><label className="row small"><input type="checkbox" aria-label="自动中文翻译" checked={chinese} onChange={e=>{setChinese(e.target.checked);localStorage.setItem('basalt-plugin-chinese',e.target.checked?'on':'off');}}/>自动中文</label><Btn size="sm" variant="ghost" onClick={()=>{setChinese(!chinese);localStorage.setItem('basalt-plugin-chinese',!chinese?'on':'off');}}>{chinese?'查看原文':'显示中文'}</Btn></div>
      <nav className="plugin-views" aria-label="插件视图"><Btn variant={!libraryView?'primary':'ghost'} onClick={() => navigate({view:null,source:source?.id||'all',id:null,pluginSource:null,page:null,status:null})}>发现插件</Btn><Btn variant={libraryView?'primary':'ghost'} onClick={() => navigate({view:'library',source:'all',id:null,pluginSource:null,page:null,status:null})}>已安装插件{library ? `（${library.items.length}）` : ''}</Btn></nav>
        {!libraryListing&&result?.notice?<p className="small muted">{result.notice}</p>:null}
        {result?.warnings?.map(warning=><p className="xs muted" key={warning.provider}>{warning.name}：{warning.message}</p>)}
        <div className="basalt-market-grid" aria-busy={busy}>{visible.map(item=><article className="st-card basalt-market-card plugin-card" key={`${item.provider}:${item.id}`}>
          <div className="row"><Icon name={item.kind==='mcp'?'tool':'skills'} size={20}/><span className="version-tag">{item.kind==='mcp'?'MCP 工具':'技能'}</span>{isInstalled(item)?<span className="xs muted">{installedFor(item)?.enabled===false?'已停用':'已安装'}</span>:null}</div>
          <h3 className="h4"><a className="plugin-title" href={href({pluginSource:item.provider,id:item.id})} onClick={rememberList}><PluginChinese text={item.name} showOriginal/></a></h3>
          <p className="small muted plugin-card-description"><PluginChinese text={item.description||'点击标题查看插件介绍与使用方法。'}/></p>
          <p className="xs muted">{item.author||sourceName(item.provider)}{item.installs?` · ${item.installs.toLocaleString()} 次安装 / 收藏`:''}</p>
          {item.onlyIn?<p className="xs muted">仅在指定工作区启用</p>:null}
          <div className="basalt-market-card-actions">{libraryView?manage(item):installButton(item)}<Btn size="sm" variant="ghost" onClick={()=>{rememberList();openItem(item);}}>查看介绍</Btn></div>
        </article>)}</div>
        {!busy&&!visible.length?<p className="small muted">{libraryView&&!submitted?'还没有安装插件，可以前往发现插件，或导入技能 ZIP。':'没有找到匹配插件，试试其他关键词、来源或筛选条件。'}</p>:null}
        {!libraryListing&&result?<div className="row"><Btn disabled={busy||result.page<=1} onClick={()=>navigate({page:String(result.page-1)})}>上一页</Btn><span className="small muted">第 {result.page} 页</span><Btn disabled={busy||!result.hasMore} onClick={()=>navigate({page:String(result.page+1)})}>下一页</Btn></div>:null}
      </>}
      {busy?<p className="small muted" role="status">正在获取{detailId?'插件介绍':'插件列表'}…</p>:null}
      {error||libraryError?<ErrorNotice message={error||libraryError}/>:null}{notice?<p className="small" role="status">{notice}</p>:null}
    </div>
  </Screen></PluginTranslationModeContext.Provider></PluginChineseContext.Provider>;
}
