import { useEffect, useState } from 'react';
import { api } from '../lib/client';
import { useNative, refreshNative } from '../lib/native';
import { useBasaltData, engineLabel, isBasaltFamily, modelEngine, supportsModel, type LocalPack, type EngineState } from '../lib/basalt';
import { BasaltModelOptions, ContextChoice, type ModelOptions } from './BasaltModelOptions';
import { Btn, Dialog, ErrorNotice, Select } from './ui';
import { GpuLayersChoice } from './GpuLayersChoice';
import { NativeSettings } from './NativeSettings';
import { MagnitudeModelChoice } from './MagnitudeModelChoice';
import { useMagnitudeSelection } from '../lib/magnitude';
interface Task {id:string;state:string;repo:string;models?:LocalPack[]}
export function DownloadedModelSetup() {
  const basalt = useNative(s=>s?.backend==='basalt');
  const {data:downloads} = useBasaltData<{items:Task[]}>(basalt?'/api/basalt/market/downloads':null,1500);
  const [seen,setSeen] = useState<string[]>([]);
  const tasks = (downloads?.items||[]).flatMap(task=>task.state==='done'?(task.models||[]).map(model=>({task,model,key:task.id+':'+model.id})):[]);
  const next = tasks.find(item=>!seen.includes(item.key));
  return next?<ConfigureDownloaded key={next.key} model={next.model} repo={next.task.repo} finish={()=>setSeen(items=>[...items,next.key])}/>:null;
}
function ConfigureDownloaded({model,repo,finish}:{model:LocalPack;repo:string;finish:()=>void}) {
  const {data:engines,error:engineError} = useBasaltData<EngineState>('/api/basalt/engines',2500);
  const [enginePick,setEngine] = useState(''),[context,setContext] = useState(model.max_context),[vision,setVision] = useState(false),[gpu,setGpu] = useState<number|'auto'>(model.gpuLayers??'auto'),[options,setOptions] = useState<ModelOptions>({}),[busy,setBusy] = useState(false),[error,setError] = useState('');
  const available = (engines?.engines||[]).filter(e=>supportsModel(e,model));
  const engine = modelEngine(available,model,enginePick);
  const magnitude = useMagnitudeSelection(model);
  const magnitudeBlocked = engine === 'magnitude' && !magnitude.ready;
  useEffect(()=>{setOptions({});if(engine==='ollama')setVision(false);},[engine]);
  async function save() {
    if (!engine || magnitudeBlocked) return;
    setBusy(true);setError('');
    try {await api.post(`/api/basalt/models/${model.id}/engine`,{engine,...(engine==='magnitude'?{magnitudeModelId:magnitude.value}:{}),context,vision,gpuLayers:gpu,companions:model.companions,...(!isBasaltFamily(engine)?{options}:{})});sessionStorage.setItem('basalt-selected-model',model.id);await refreshNative(true);window.location.hash='#/models';finish();}
    catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
  }
  return <Dialog open title="模型下载完成 · 配置加载选项" className="basalt-import-dialog" onClose={finish} actions={<><Btn disabled={busy} onClick={finish}>稍后配置</Btn><Btn variant="primary" disabled={busy||!engine||magnitudeBlocked} onClick={()=>void save()}>{busy?'正在保存…':'保存并打开模型'}</Btn></>}><div className="stack"><h2 className="h4">{model.name}</h2><p className="small muted">{repo} · 文件已通过校验并添加到模型库。选择加载方式后再加载，当前不会自动占用模型内存。</p>
    <label className="input-field"><span>模型加载引擎</span><Select ariaLabel="下载模型加载引擎" value={engine} disabled={!available.length||busy} options={available.length?available.map(e=>({value:e.id,label:engineLabel(e),title:e.description})):[{value:'',label:engines?'暂无兼容的已安装引擎':'正在读取引擎…',disabled:true}]} onChange={setEngine}/>{!engine&&engines?<small className="muted">请先在设置中安装兼容引擎，也可稍后配置。</small>:null}</label>
    {engine==='magnitude'?<MagnitudeModelChoice selection={magnitude} disabled={busy}/>:null}
    <label className="input-field"><span>上下文长度</span><ContextChoice value={context} onChange={setContext}/></label>
    {['llama.cpp','ollama','koboldcpp'].includes(engine)?<label className="input-field"><span>显卡加载层数</span><GpuLayersChoice value={gpu} onChange={setGpu}/></label>:null}
    <label className="native-toggle"><span><strong>开启图片识别</strong><small>{model.companions?.mmproj?'已自动识别同目录视觉文件。':'未发现视觉文件，可在模型页面重新识别。'}</small></span><button className="st-toggle" role="switch" aria-label="下载模型开启图片识别" aria-checked={vision} disabled={!model.companions?.mmproj||engine==='ollama'} onClick={()=>setVision(!vision)}/></label>
    <details><summary className="small">更多模型和引擎参数</summary><>{isBasaltFamily(engine)?<NativeSettings key={`${model.id}:${engine}`} model={model.id} engine={engine}/>:<BasaltModelOptions engine={engine} values={options} onChange={setOptions}/>}</></details>
    {error||engineError?<ErrorNotice message={error||engineError}/>:null}</div></Dialog>;
}
