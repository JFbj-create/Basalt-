import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../lib/client';
import { useBasaltData } from '../lib/basalt';
import { Screen } from '../components/layout';
import { Btn, Dialog, ErrorNotice, Icon, Select } from '../components/ui';
import { sizeGb } from '../lib/format';
import { postWithFolderFallback } from '../lib/folder-pick';
interface Item { id: string; name: string; description?: string; downloads?: number; likes?: number; task?: string; tags: string[]; gated?: boolean; url: string }
interface Result { items: Item[]; hasMore: boolean; page: number; source: string; syncedAt: string }
interface RemoteFile { path: string; bytes: number; sha256?: string; role: string }
interface Listing { repo: string; provider: string; revision: string; files: RemoteFile[]; gated?: boolean; url: string }
export function ModelMarket() {
  const contentRef = useRef<HTMLDivElement>(null);
  const [provider, setProvider] = useState('huggingface'), [query, setQuery] = useState(''), [category, setCategory] = useState(''), [sort, setSort] = useState('downloads'), [format, setFormat] = useState('gguf'), [page, setPage] = useState(1), [result, setResult] = useState<Result | null>(null), [listing, setListing] = useState<Listing | null>(null), [selected, setSelected] = useState<string[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [directory, setDirectory] = useState('');
  const { data: client } = useBasaltData<{modelDirectory: string}>('/api/basalt/client');
  const { data: categories, error: categoryError } = useBasaltData<{ items: { id: string; label: string; group: string }[]; at: number }>(`/api/basalt/market/categories?provider=${provider}`);
  async function search(nextPage = 1, taskCategory = category) {
    setBusy(true); setError('');
    try { const p = new URLSearchParams({ provider, query, category: taskCategory, sort, format, page: String(nextPage) }); const data = await api.get<Result>('/api/basalt/market/search?' + p); setResult(data); setPage(nextPage); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  useLayoutEffect(() => {
    if (!result) return;
    // The desktop layout scrolls .main; compact layouts can scroll .main__body.
    // Reset this screen only, after React has committed the new results.
    const body = contentRef.current?.closest<HTMLElement>('.main__body');
    body?.scrollTo({ top: 0, behavior: 'instant' });
    body?.closest<HTMLElement>('.main')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [result]);
  useEffect(() => { setCategory(''); setResult(null); void search(1, ''); }, [provider]);
  async function show(item: Item) { setBusy(true); setError(''); try { const files = await api.get<Listing>('/api/basalt/market/files?' + new URLSearchParams({ provider, repo: item.id })); setListing(files); setSelected([]); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } }
  return <Screen plainHeader title="模型市场" actions={<Btn icon="models" onClick={() => { window.location.hash = '#/models'; }}>本地模型</Btn>}>
    <div className="stack stack--lg" ref={contentRef}>
      <section className="st-card native-choice"><div className="basalt-market-heading"><span className="basalt-model-hero-icon"><Icon name="search" size={27}/></span><div><h2 className="h3">寻找下一个模型</h2><p className="small muted">Hugging Face 国内镜像与 ModelScope 实时搜索，分类从对应站点获取。下载前请确认模型许可证、格式和设备要求。</p></div></div>
        <form className="basalt-market-search" onSubmit={e => { e.preventDefault(); void search(); }}><Select ariaLabel="模型市场来源" value={provider} options={[{ value: 'huggingface', label: 'Hugging Face · hf-mirror.com' }, { value: 'modelscope', label: 'ModelScope · 国内站点' }]} onChange={p => { setProvider(p); setSort(p === 'modelscope' ? 'trendingScore' : 'downloads'); setFormat(''); }}/><input className="st-input" type="search" aria-label="搜索在线模型" placeholder="搜索模型名称、作者或仓库…" value={query} onChange={e => setQuery(e.target.value)}/><Btn variant="primary" icon="search" disabled={busy} type="submit">{busy ? '正在搜索…' : '搜索模型'}</Btn></form>
        <div className="basalt-market-filters"><Select ariaLabel="模型任务分类" value={category} options={[{ value: '', label: '全部任务分类' }, ...(categories?.items ?? []).map(t => ({ value: t.id, label: `${t.group} · ${t.label}` }))]} onChange={setCategory}/><Select ariaLabel="市场模型格式" value={format} options={[{ value: '', label: '全部格式' }, { value: 'gguf', label: 'GGUF' }, { value: 'basalt', label: 'Basalt（标签筛选）' }]} onChange={setFormat}/><Select ariaLabel="模型市场排序" value={sort} options={provider === 'modelscope' ? [{ value: 'trendingScore', label: '站点综合排序' }] : [{ value: 'downloads', label: '下载最多' }, { value: 'likes', label: '收藏最多' }, { value: 'lastModified', label: '最近更新' }, { value: 'trendingScore', label: '站点推荐' }]} onChange={setSort}/><Btn disabled={busy} onClick={() => void search()}>应用筛选</Btn></div>
        <p className="xs muted">{result ? `数据来源 ${result.source} · ${new Date(result.syncedAt).toLocaleString()} 同步` : '正在连接模型站点…'} · 部分模型需要在原站点申请权限，当前支持公开文件下载。</p>
      </section>
      {error ? <ErrorNotice message={error} onRetry={() => void search(page)}/> : null}{categoryError ? <p className="small inline-error">分类同步失败 · {categoryError}</p> : null}{notice ? <p className="small" role="status">{notice}</p> : null}
      <div className="basalt-market-grid">{result?.items.map(item => <article key={item.id} className="st-card basalt-market-card"><div className="row"><Icon name="model-file" size={24}/><span className="version-tag">{provider === 'huggingface' ? 'Hugging Face' : 'ModelScope'}</span></div><h3 className="h4">{item.name}</h3>{item.description ? <p className="small muted">{item.description.slice(0, 160)}</p> : null}<div className="basalt-market-tags">{[item.task, ...item.tags].filter(Boolean).slice(0, 5).map((tag, index) => <span className="xs muted" key={`${tag}-${index}`}>{tag}</span>)}</div><div className="row small muted"><span>↓ {(item.downloads ?? 0).toLocaleString()}</span><span>♡ {(item.likes ?? 0).toLocaleString()}</span></div><div className="basalt-market-card-actions"><Btn size="sm" icon="download" disabled={busy} onClick={() => void show(item)}>查看文件</Btn><a className="st-btn st-btn--ghost st-btn--sm" href={item.url} target="_blank" rel="noreferrer">站点详情</a></div></article>)}</div>
      {result && !result.items.length ? <div className="basalt-empty"><Icon name="search" size={28}/><p>没有找到匹配模型，试试其他关键词或清除分类。</p></div> : null}
      {result ? <div className="row"><Btn disabled={busy || page <= 1} onClick={() => void search(page - 1)}>上一页</Btn><span className="small muted">第 {page} 页</span><Btn disabled={busy || !result.hasMore} onClick={() => void search(page + 1)}>下一页</Btn></div> : null}
    </div>
    <Dialog open={!!listing} title="选择模型文件" className="basalt-import-dialog" onClose={() => setListing(null)} actions={<><Btn onClick={() => setListing(null)}>关闭</Btn><Btn variant="primary" disabled={busy || !selected.length} onClick={async () => { if (!listing) return; setBusy(true); setError(''); try { await api.post('/api/basalt/market/downloads', { provider: listing.provider, repo: listing.repo, files: selected, directory: directory.trim() || client?.modelDirectory }); setNotice('下载已加入队列，可在左侧“下载”查看进度；将校验 SHA-256。分片 GGUF 会自动下载同组所有分片。'); setListing(null); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } }}>下载所选文件</Btn></>}>
      {listing ? <div className="stack"><strong>{listing.repo}</strong><p className="small muted">选择一个主模型及需要的视觉投影器。多分片 GGUF 会自动补全同组分片。PLE、MTP 按所选引擎的要求选择。不会覆盖本地已有文件。</p>{listing.gated ? <p className="small inline-error">该仓库需要原站点授权，下载可能被拒绝。</p> : null}<label className="input-field"><span>下载保存位置</span><div className="row"><input className="st-input" aria-label="下载保存位置" placeholder={client?.modelDirectory || '填写完整文件夹路径'} value={directory} onChange={e => setDirectory(e.target.value)}/><Btn onClick={async () => { try { const picked = await postWithFolderFallback<{path?:string}>('/api/workspaces/pick'); if ('path' in picked && picked.path) setDirectory(picked.path); } catch(e) { setError(e instanceof Error ? e.message : String(e)); } }}>选择文件夹</Btn></div><small className="muted">将在所选文件夹内按主模型文件名建立子文件夹，模型分片和附件保存在一起。</small></label><div className="basalt-remote-files">{listing.files.map(file => <label className="basalt-file-check" key={file.path}><input type="checkbox" checked={selected.includes(file.path)} disabled={!file.sha256} onChange={e => setSelected(e.target.checked ? [...selected, file.path] : selected.filter(p => p !== file.path))}/><span><strong>{file.path}</strong><small>{file.role.toUpperCase()} · {file.bytes ? sizeGb(file.bytes / 1024 ** 3) : '大小未知'} · {file.sha256 ? '提供校验值' : '无校验值，暂不可下载'}</small></span></label>)}</div>{!listing.files.length ? <p className="small muted">该仓库没有 GGUF、Basalt 或 Strata 模型包，可能是原始 Safetensors，需要专门转换后才能使用。</p> : null}</div> : null}{error ? <ErrorNotice message={error}/> : null}
    </Dialog>
  </Screen>;
}
