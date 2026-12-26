import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/client';
import { nativeAction, useNative, refreshNative, type NativeJob } from '../lib/native';
import { useBasaltData, engineLabel, isBasaltFamily, modelEngine, supportsModel, supportsAutoTune, type ClientSettings, type EngineState, type LocalPack } from '../lib/basalt';
import { Screen } from '../components/layout';
import { Btn, Dialog, ErrorNotice, Icon, Select } from '../components/ui';
import { NativeSettings } from '../components/NativeSettings';
import { BasaltModelOptions, ContextChoice, type ModelOptions } from '../components/BasaltModelOptions';
import { NativeProgress } from '../components/NativeModels';
import { sizeGb } from '../lib/format';
import { ComfyModelPanel, ComfyPackForm } from '../components/ComfyModels';
import type { ComfyPack } from '../lib/comfyui';
import { GpuLayersChoice } from '../components/GpuLayersChoice';
import { BasaltTune } from '../components/BasaltTune';
import { ModelConversion } from '../components/ModelConversion';
import { MagnitudeModelChoice } from '../components/MagnitudeModelChoice';
import { useMagnitudeSelection } from '../lib/magnitude';

interface Candidate { id?: string; name: string; path: string; format?: string; architecture?: string; bytes?: number; status: string; error?: string; companions?: Record<string, string> }
interface Scan { models: Candidate[]; auxiliary: { name: string; path: string; role: string; bytes: number }[]; limited?: boolean }
export function BasaltModels() {
  const native = useNative();
  const [comfyImport,setComfyImport]=useState(false);
  const [conversionOpen, setConversionOpen] = useState(false);
  const { data, error: requestError, refresh } = useBasaltData<{ models: LocalPack[]; engines: EngineState }>('/api/basalt/models', 2000);
  const { data: client, refresh: refreshClient } = useBasaltData<ClientSettings>('/api/basalt/client', 2500);
  const [selected, setSelected] = useState(() => sessionStorage.getItem('basalt-selected-model') || ''), [search, setSearch] = useState(''), [importOpen, setImportOpen] = useState(false), [path, setPath] = useState(''), [scan, setScan] = useState<Scan | null>(null), [pending, setPending] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [settingsOpen, setSettingsOpen] = useState(false);
  const [enginePick, setEnginePick] = useState(''), [vision, setVision] = useState<boolean | null>(null), [layers, setLayers] = useState<number | 'auto' | null>(null), [context, setContext] = useState<number | null>(null);
  const [companions, setCompanions] = useState<Record<string, string> | null>(null), [removing, setRemoving] = useState(false), [tuneOpen, setTuneOpen] = useState(false);
  const models = data?.models ?? [], model = models.find(m => m.id === selected) ?? models[0];
  const engines = (data?.engines.engines ?? []).filter(e => e.installed), format = model?.format || model?.path.split('.').pop()?.toLowerCase(), allowed = engines;
  const engine = modelEngine(allowed, model, enginePick), engineRow = engines.find(e => e.id === engine), imageOn = vision ?? model?.vision_default ?? false;
  const magnitude = useMagnitudeSelection(model);
  const magnitudeBlocked = engine === 'magnitude' && !magnitude.ready;
  const compatibility = model?.engineCompatibility?.[engine];
  const instance = native?.instances.find(i => i.model === model?.id), job = native?.jobs.find(j => j.state === 'running');
  const [optionDraft, setOptionDraft] = useState<ModelOptions | null>(null);
  const optionValues = optionDraft ?? model?.engineOptions?.[engine] ?? {};
  const completedTune = native?.jobs.filter(item => item.kind === 'autotune' && item.model === model?.id && item.state === 'done').at(-1);
  const appliedTune = useRef('');
  useEffect(() => {
    if (!completedTune || appliedTune.current === completedTune.id) return;
    appliedTune.current = completedTune.id;
    // A successful tune replaces the starting draft. Leaving that draft in place
    // would silently overwrite the measured winner on the next normal load.
    setOptionDraft(null); setLayers(null); setContext(null); setVision(null);
    void refresh();
  }, [completedTune?.id, refresh]);
  useEffect(() => { setOptionDraft(null); }, [model?.id, engine]);
  const currentCompanions = companions ?? model?.companions ?? {};
  function select(id: string) { sessionStorage.setItem('basalt-selected-model',id); setSelected(id); setOptionDraft(null); setEnginePick(''); setVision(null); setLayers(null); setContext(null); setCompanions(null); setError(''); setNotice(''); }
  async function work(fn: () => Promise<unknown>) { setPending(true); setError(''); try { await fn(); await refresh(); await refreshNative(true); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setPending(false); } }
  async function check() { await work(async () => { setScan(await api.post<Scan>('/api/basalt/scan', { path: path || client?.modelDirectory })); }); }
  async function saveOptions() {
    if (!model || !engineRow || !supportsModel(engineRow, model)) throw new Error('请先安装并选择兼容的引擎。');
    if (magnitudeBlocked) throw new Error('请扫描并明确选择可用的 Magnitude 官方完整模型 ID。');
    await api.post(`/api/basalt/models/${model.id}/engine`, { engine, ...(engine === 'magnitude' ? {magnitudeModelId:magnitude.value} : {}), vision: imageOn, gpuLayers: layers ?? model.gpuLayers ?? engineRow?.config.gpuLayers ?? 'auto', companions: currentCompanions, context: context ?? model.max_context, ...(!isBasaltFamily(engine) ? {options:optionValues} : {}) });
  }
  return <Screen plainHeader title="模型" actions={<><Btn icon="settings" onClick={() => { window.location.hash = '#/settings'; }}>引擎设置</Btn><Btn icon="image" onClick={()=>setComfyImport(true)}>添加画图 / 视频模型</Btn><Btn variant="primary" icon="folder" onClick={() => { setImportOpen(true); setPath(client?.modelDirectory || ''); setScan(null); }}>添加本地模型</Btn></>}>
    <div className="basalt-model-workspace">
      <section className="st-card basalt-library"><div className="row basalt-section-head"><h2 className="h4">模型库 <span className="muted">{models.length}</span></h2><Icon name="models" size={18}/></div><input className="st-input" type="search" aria-label="搜索本地模型" placeholder="搜索名称、架构或格式…" value={search} onChange={e => setSearch(e.target.value)}/>
        <div className="basalt-library-list">{models.filter(m => `${m.name} ${m.path} ${m.architecture}`.toLowerCase().includes(search.toLowerCase())).map(m => <button className="basalt-model-item" data-active={m.id === model?.id} key={m.id} onClick={() => select(m.id)}><span className="basalt-model-icon"><Icon name="model-file" size={22}/></span><span><strong>{m.name}</strong><small>{(m.format || m.path.split('.').pop())?.toUpperCase()} · {m.file_bytes ? sizeGb(m.file_bytes / 1024 ** 3) : m.architecture || '本地模型'}</small><small data-missing={!m.ready}>{!m.ready ? '文件已移动、删除或不完整' : native?.instances.some(i => i.model === m.id && i.status === 'ready' && i.phase !== 'unavailable') ? '已加载' : native?.instances.some(i => i.model === m.id && i.status === 'loading') ? '正在加载…' : '已卸载'}</small></span></button>)}</div>
        {!models.length ? <div className="basalt-empty"><Icon name="folder" size={32}/><h3 className="h4">添加你的第一个模型</h3><p className="small muted">选择 GGUF、Basalt、Strata 或 Radiance 模型。扫描会区分主模型与辅助文件。</p><Btn onClick={() => { setImportOpen(true); setPath(client?.modelDirectory || ''); }}>选择模型位置</Btn></div> : null}
        <p className="xs muted local-model-path">模型目录 · {client?.modelDirectory}</p>
      </section>
      <div className="stack stack--lg">{model?.diffusion ? <ComfyModelPanel pack={model as unknown as ComfyPack} onChanged={()=>void refresh()}/> : model ? <>
        <section className="st-card native-choice"><div className="basalt-model-title"><span className="basalt-model-hero-icon"><Icon name="models" size={28}/></span><div><h2 className="h3">{model.name}</h2><div className="local-model-format"><span>{format?.toUpperCase()}</span><span>{model.architecture || '加载时识别架构'}</span><span>{model.ready ? instance?.status === 'ready' ? '正在运行' : instance ? '正在加载…' : '已卸载' : '文件缺失'}</span></div></div></div><p className="small muted local-model-path">{model.path}</p>
          {!model.ready ? <ErrorNotice message="此模型文件已移动、删除或分片不完整。" next={instance ? '已加载的权重可能仍在内存中。卸载后需要重新选择完整文件才能加载。' : '请重新添加有效模型，或移除这个失效记录。'}/> : null}
          <label className="input-field"><span>模型加载引擎</span><Select ariaLabel="模型加载引擎" value={engine} disabled={!engine && !allowed.length} options={[...(!engine ? [{value:'',label:data?'暂无兼容的已安装引擎':'正在读取引擎…',disabled:true}] : []), ...allowed.map(e => ({ value: e.id, label: engineLabel(e) + (model.engineCompatibility?.[e.id]?.supported === false ? ' · 不支持此模型' : e.service ? ' · 需独立服务' : ''), disabled: !supportsModel(e, model), title: model.engineCompatibility?.[e.id]?.reason || e.description }))]} onChange={setEnginePick}/><small className="muted">按格式、架构和量化筛选；不兼容项目会禁用。可在“设置 → 关于 → 推理引擎”修改启动程序、本机服务与默认参数。</small></label>
          {engine === 'magnitude' ? <MagnitudeModelChoice selection={magnitude} disabled={pending || !!job || !!instance}/> : null}
          {!engine ? <p className="small muted" role="status">没有兼容的已安装引擎，请前往引擎设置安装或连接服务。</p> : null}
          {compatibility?.supported === false ? <div className="stack"><ErrorNotice message={compatibility.reason || '此引擎不支持当前模型。'}/>{compatibility.recommendedEngine ? <Btn onClick={() => setEnginePick(compatibility.recommendedEngine!)}>改用 {engines.find(e => e.id === compatibility.recommendedEngine)?.name || compatibility.recommendedEngine}</Btn> : null}</div> : null}
          <label className="native-toggle"><span><strong>开启图片识别</strong><small>{format === 'basalt' ? '使用模型包中的视觉组件。' : engineRow?.service ? '图像支持由服务加载的模型决定。' : '需要与主模型匹配的 mmproj 视觉投影器。'}</small></span><button className="st-toggle" role="switch" aria-label="开启图片识别" aria-checked={imageOn} onClick={() => setVision(!imageOn)}/></label>
          {imageOn && ['gguf','strata'].includes(format || '') ? <label className="input-field"><span>视觉投影器 mmproj</span><CompanionChoice role="mmproj" model={model} value={currentCompanions.mmproj || ''} onChange={value => setCompanions({...currentCompanions,mmproj:value})}/></label> : null}
          <div className="native-field-grid"><label className="input-field"><span>上下文长度</span><ContextChoice value={context ?? model.max_context} onChange={setContext}/></label>{format === 'gguf' ? <div className="input-field"><span>模型格式</span><Btn disabled={pending || !!job || !!instance || !model.ready} onClick={() => setConversionOpen(true)}>格式转换</Btn></div> : null}{['llama.cpp', 'ollama', 'koboldcpp'].includes(engine) ? <label className="input-field"><span>GPU 层数</span><GpuLayersChoice value={layers ?? model.gpuLayers ?? engineRow?.config.gpuLayers ?? 'auto'} onChange={setLayers}/></label> : null}</div>
          {instance?.gpuAllocation ? <p className="small muted" role="status">{instance.gpuAllocation.message}{instance.gpuMemoryBytes !== undefined ? ` 当前显存占用 ${(instance.gpuMemoryBytes / 1024 ** 3).toFixed(2)} GiB。` : ''}</p> : null}
          {engineRow?.service && engine !== 'magnitude' ? <p className="small muted">连接时根据当前模型自动匹配本机服务中的模型，无需手填 ID。服务须先部署并启动，上下文和硬件参数使用服务自身配置；断开连接会保留服务运行。</p> : null}
          {engine === 'ollama' ? <p className="small muted">Ollama 首次导入会复制 GGUF 权重，需要额外磁盘空间。独立 mmproj 尚不能随 GGUF 导入，请关闭图片识别或选择其他引擎。</p> : null}
          <div className="native-model-actions">{instance?.status==='ready' ? <span className="model-ready-badge" role="status" title="已就绪" aria-label="已就绪"><Icon name="check" size={12}/><span>已就绪</span></span> : null}{instance ? <Btn disabled={pending || !!job || instance.status === 'unloading'} onClick={() => void work(async () => { await nativeAction(`instances/${instance.id}/unload`, {}); })}>{instance.status === 'loading' ? '正在加载…' : instance.status === 'unloading' ? '正在卸载…' : engineRow?.service ? '断开连接' : '卸载模型'}</Btn> : <Btn variant="primary" icon="engine" disabled={pending || !!job || !model.ready || !engine || magnitudeBlocked} onClick={() => void work(async () => { await saveOptions(); await nativeAction<NativeJob>('operations', { kind: 'load', args: { model: model.id, engine, context: context ?? model.max_context, gpuLayers: layers ?? model.gpuLayers ?? engineRow?.config.gpuLayers ?? 'auto', vision: imageOn ? 'yes' : 'no' } }); })}>{engineRow?.service ? '检查并连接服务模型' : '加载模型'}</Btn>}<Btn icon="refresh" disabled={pending || !!instance} onClick={() => void work(async () => { await api.post(`/api/basalt/models/${model.id}/rescan`,{}); setCompanions(null); setNotice('已重新识别同目录辅助文件与模型配置。'); })}>重新识别附件</Btn><Btn icon="settings" onClick={() => setSettingsOpen(true)}>模型与引擎参数</Btn>{supportsAutoTune(engine) ? <Btn icon="gauge" disabled={pending || !!job || !model.ready || !engine} onClick={() => setTuneOpen(true)}>模型调优</Btn> : null}<Btn disabled={pending || !!instance} variant="ghost" icon="trash" onClick={() => setRemoving(true)}>移除记录</Btn></div>
        </section>
        {job ? <NativeProgress job={job}/> : null}
        {native?.jobs.at(-1)?.state === 'error' ? <ErrorNotice message={native.jobs.at(-1)?.error || '模型加载失败，请查看引擎日志。'}/> : null}
        <details className="st-card native-choice"><summary className="h4">引擎日志</summary><EngineLogs/></details>
      </> : <section className="st-card native-choice"><h2 className="h3">按模型格式选择引擎</h2><p className="small muted">GGUF 推荐 llama.cpp，也可选择 Strata、Ollama 或 KoboldCpp。.basalt 交给 Basalt，.strata 交给 Strata。</p></section>}
      {error || requestError ? <ErrorNotice message={error || requestError}/> : null}{notice ? <p className="small" role="status">{notice}</p> : null}</div>
    </div>
    {model?.format === 'gguf' ? <ModelConversion open={conversionOpen} onClose={() => setConversionOpen(false)} model={model} models={models} onChanged={() => { void refresh(); void refreshNative(true); }}/>: null}
    <Dialog open={comfyImport} title="添加画图 / 视频模型" onClose={()=>setComfyImport(false)}><ComfyPackForm onDone={pack=>{setComfyImport(false);select(pack.id);void refresh();}} onCancel={()=>setComfyImport(false)}/></Dialog>
    <Dialog open={importOpen} title="添加本地模型" className="basalt-import-dialog" onClose={() => setImportOpen(false)} actions={<Btn onClick={() => setImportOpen(false)}>完成</Btn>}><div className="stack"><p className="small muted">填写文件夹或主模型路径。GGUF、.basalt、.strata、.rad 和 Safetensors / WARP 模型目录可分别添加，PLE、MTP、投影器和分片会单独识别。</p><div className="row"><input className="st-input" aria-label="模型文件或文件夹" value={path} onChange={e => setPath(e.target.value)} placeholder="D:\Models 或模型文件完整路径"/><Btn icon="folder" onClick={() => void work(async () => { const result = await api.post<{ path?: string }>('/api/basalt/choose-model-directory', {}); if (result.path) setPath(result.path); })}>选择文件夹</Btn><Btn variant="primary" disabled={pending} onClick={() => void check()}>扫描</Btn></div>
      {scan ? <><h3 className="h4">找到 {scan.models.length} 个主模型</h3>{scan.models.map(candidate => <div className="basalt-scan-row" key={candidate.path}><Icon name="model-file" size={20}/><div><strong>{candidate.name}</strong><p className="xs muted local-model-path">{candidate.path}</p><p className="small muted">{candidate.format?.toUpperCase()} · {candidate.architecture}</p>{candidate.error ? <p className="small inline-error">{candidate.error}</p> : null}</div><Btn size="sm" disabled={pending || candidate.status !== 'valid'} onClick={() => void work(async () => { const added = await api.post<LocalPack>('/api/basalt/import', { path: candidate.path }); select(added.id); setNotice(`已添加 ${added.name}，原文件保持不变。`); setImportOpen(false); })}>添加</Btn></div>)}
      {scan.auxiliary.length ? <details><summary className="small muted">{scan.auxiliary.length} 个辅助文件或后续分片</summary>{scan.auxiliary.map(f => <p className="xs muted" key={f.path}>{f.role.toUpperCase()} · {f.name}</p>)}</details> : null}</> : null}{error ? <ErrorNotice message={error}/> : null}
      <details><summary className="small">默认模型目录</summary><div className="row"><input className="st-input" aria-label="新的默认模型目录" value={path} onChange={e => setPath(e.target.value)}/><Btn onClick={() => void work(async () => { await api.post('/api/basalt/client', { modelDirectory: path }); await refreshClient(); setNotice('模型目录已更新，原文件未移动。'); })}>设为默认目录</Btn></div></details>
    </div></Dialog>
    <Dialog open={settingsOpen && !!model} title="模型与引擎参数" onClose={() => setSettingsOpen(false)} actions={<><Btn onClick={() => setSettingsOpen(false)}>关闭</Btn><Btn variant="primary" disabled={pending || !engine || magnitudeBlocked} onClick={() => void work(async () => { await saveOptions(); setNotice('模型引擎选项已保存，下次加载生效。'); setSettingsOpen(false); })}>保存引擎选项</Btn></>}>
      {model ? <div className="stack"><p className="small muted">当前引擎 · {engineRow?.name}。先卸载再加载，参数变更才会应用到运行中的模型。</p>{(['ple', 'mtp'] as const).map(role => <label className="input-field" key={role}><span>{role === 'ple' ? '词嵌入表（PLE）' : '多词元预测草稿（MTP）'}</span><CompanionChoice role={role} model={model} value={currentCompanions[role] || ''} onChange={value => setCompanions({...currentCompanions,[role]:value})}/></label>)}<p className="xs muted">Strata 使用自己的准备流程处理 PLE 与 MTP。llama.cpp 不会把它们当作主模型。首次准备可能生成缓存。</p>{isBasaltFamily(engine) ? <NativeSettings key={`${model.id}:${engine}`} model={model.id} engine={engine}/> : <BasaltModelOptions engine={engine} values={optionValues} onChange={setOptionDraft}/>} </div> : null}{error ? <ErrorNotice message={error}/> : null}
    </Dialog>
    <Dialog open={removing} title="移除模型记录？" onClose={() => setRemoving(false)} actions={<><Btn onClick={() => setRemoving(false)}>取消</Btn><Btn variant="danger" onClick={() => void work(async () => { if (model) await nativeAction('operations', { kind: 'remove', args: { model: model.id } }); setRemoving(false); select(''); })}>仅移除记录</Btn></>}><p>只删除模型库中的记录，原模型、分片和辅助文件都保留。</p></Dialog>
    {model && supportsAutoTune(engine) ? <BasaltTune options={optionValues} vision={imageOn} modelName={model.name} engineName={engineRow?.name || engine} open={tuneOpen} onClose={() => setTuneOpen(false)} model={model.id} engine={engine} context={context ?? model.max_context} gpuLayers={layers ?? model.gpuLayers ?? engineRow?.config.gpuLayers ?? 'auto'} /> : null}
  </Screen>;
}
function EngineLogs() { const { data } = useBasaltData<{ lines?: { line: string }[] } | { line: string }[]>('/api/native/logs', 3000); const lines = Array.isArray(data) ? data : data?.lines ?? []; return <pre className="basalt-engine-log">{lines.slice(-60).map(l => typeof l === 'string' ? l : l.line).join('\n') || '尚无引擎日志。'}</pre>; }

function CompanionChoice({role,model,value,onChange}:{role:string;model:LocalPack;value:string;onChange:(path:string)=>void}) {
 const files=(model.companionCandidates||[]).filter(f=>f.role===role);const options=[{value:'',label:files.length?'自动选择同目录匹配文件':'未找到同目录匹配文件'},...files.map(f=>({value:f.path,label:f.name}))];if(value&&!options.some(o=>o.value===value))options.push({value,label:value.split(/[\\/]/).pop()||value});
 return <Select ariaLabel={role==='mmproj'?'视觉投影器文件':role==='ple'?'词嵌入表文件':'多词元预测文件'} value={value} options={options} onChange={onChange}/>;
}
