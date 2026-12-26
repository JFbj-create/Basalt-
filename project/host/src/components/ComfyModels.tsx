import { useEffect, useState } from 'react';
import { api } from '../lib/client';
import { useBasaltData } from '../lib/basalt';
import { type ComfyDetection, type ComfyPack, type ComfyState, comfyMessage } from '../lib/comfyui';
import { Btn, Dialog, ErrorNotice, Icon, Select } from './ui';
import { navigate } from '../lib/router';
import '../styles/comfyui.css';

export function ComfyPackForm({pack,onDone,onCancel}:{pack?:ComfyPack;onDone:(pack:ComfyPack)=>void;onCancel:()=>void}) {
  const [name,setName]=useState(pack?.name||''),[path,setPath]=useState(pack?.path||''),[vae,setVae]=useState(pack?.vae||''),[encoders,setEncoders]=useState(pack?.textEncoders.join('\n')||''),[kind,setKind]=useState(pack?.modelKind||'checkpoint');
  const [busy,setBusy]=useState(false),[scanning,setScanning]=useState(false),[error,setError]=useState(''),[detection,setDetection]=useState<ComfyDetection|null>(null);
  async function detect(input=path) {
    if (!input.trim()) return;
    setScanning(true);setError('');
    try { const result=await api.post<ComfyDetection>('/api/basalt/comfy/models/detect',{path:input.trim()}); setPath(result.model);setDetection(result);if(result.vae)setVae(result.vae);if(result.textEncoders.length)setEncoders(result.textEncoders.join('\n')); }
    catch(e){setDetection(null);setError(comfyMessage(e));} finally {setScanning(false);}
  }
  useEffect(()=>{if(!path.trim()||path===pack?.path)return;const timer=window.setTimeout(()=>void detect(path),650);return()=>window.clearTimeout(timer);},[path,pack?.path]);
  const encoderList=encoders.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  return <form className="stack" onSubmit={e=>{e.preventDefault();setBusy(true);setError('');void (pack?api.put<ComfyPack>(`/api/basalt/comfy/models/${pack.id}`,{name,path,vae,textEncoders:encoderList,modelKind:kind}):api.post<ComfyPack>('/api/basalt/comfy/models',{name,path,vae,textEncoders:encoderList,modelKind:kind})).then(onDone).catch(e=>setError(comfyMessage(e))).finally(()=>setBusy(false));}}>
    <p className="small muted">只需填写模型本体地址。Basalt 会自动扫描同目录及常见子目录，识别 VAE 和文本编码器；模型文件始终留在原位置。</p>
    <label className="input-field"><span>模型名称（可选）</span><input className="st-input" value={name} onChange={e=>setName(e.target.value)} placeholder="例如：我的 FLUX.1"/></label>
    <label className="input-field"><span>模型加载方式</span><Select ariaLabel="图像模型加载方式" value={kind} onChange={v=>setKind(v as typeof kind)} options={[{value:'checkpoint',label:'完整 Checkpoint · SD / SDXL 等'},{value:'diffusion',label:'独立扩散模型 · FLUX / WAN 等'}]}/></label>
    <label className="input-field"><span>模型本体地址</span><input className="st-input" required value={path} onChange={e=>{setPath(e.target.value);setDetection(null);}} onBlur={()=>void detect()} placeholder="D:\Models\diffusion_models\模型.safetensors"/><small className="muted">支持 Safetensors、CKPT、GGUF。输入完整路径后会自动识别其余组件。</small></label>
    <div className="row"><Btn type="button" icon="refresh" disabled={scanning||!path.trim()} onClick={()=>void detect()}>{scanning?'正在扫描…':'重新扫描附件'}</Btn></div>
    {detection?<div className="comfy-detection" role="status"><strong>{detection.missing.length?'已扫描，但仍缺少：'+detection.missing.join('、'):'已自动找到模型所需组件'}</strong><span className="small muted">{detection.confidence==='high'?'匹配度高':detection.confidence==='medium'?'找到多个候选，已先填入最匹配项':'未找到完整匹配，请在高级设置中补充'}</span><div className="comfy-checklist"><div><Icon name={vae?'check':'error'}/><span>VAE：{vae?vae.split(/[\\/]/).pop():'未找到'}</span></div><div><Icon name={encoderList.length?'check':'error'}/><span>文本编码器：{encoderList.length?encoderList.map(item=>item.split(/[\\/]/).pop()).join('、'):'未找到'}</span></div></div></div>:null}
    <details><summary>高级设置：手动修正 VAE 和文本编码器</summary><div className="stack"><label className="input-field"><span>VAE</span><input className="st-input" value={vae} onChange={e=>setVae(e.target.value)} placeholder="自动检测或填写完整路径"/></label><label className="input-field"><span>文本编码器（每行一个）</span><textarea className="st-input" rows={3} value={encoders} onChange={e=>setEncoders(e.target.value)} placeholder={'D:\\Models\\text_encoders\\clip_l.safetensors\nD:\\Models\\text_encoders\\t5xxl.safetensors'}/></label></div></details>
    {error?<ErrorNotice message={error}/>:null}<div className="row"><Btn onClick={onCancel}>取消</Btn><Btn type="submit" variant="primary" disabled={busy||!path.trim()}>{busy?'正在检查并保存…':'检查文件并保存'}</Btn></div>
  </form>;
}

export function ComfyModelPanel({pack,onChanged}:{pack:ComfyPack;onChanged:()=>void}) {
  const {data,refresh}=useBasaltData<ComfyState>('/api/basalt/comfy',1500);
  const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[remove,setRemove]=useState(false);
  const current=data?.running&&data.selectedPack===pack.id;
  async function action(path:string,body:unknown){setBusy(true);setError('');try{await api.post('/api/basalt/comfy/'+path,body);await refresh();if(path==='start')navigate('creation');}catch(e){setError(comfyMessage(e));}finally{setBusy(false);}}
  return <section className="st-card native-choice stack"><div className="basalt-model-title"><span className="basalt-model-hero-icon"><Icon name="image" size={28}/></span><div><h2 className="h3">{pack.name}</h2><p className="small muted">ComfyUI · {current?'已启动，可进入画图视频':'画图 / 视频模型'}</p></div></div>
    <label className="input-field"><span>模型加载引擎</span><Select ariaLabel="模型加载引擎" value={data?.installed?'comfyui':''} disabled={!data?.installed} options={data?.installed?[{value:'comfyui',label:'ComfyUI · 画图与视频工作流'}]:[{value:'',label:data?'请先安装 ComfyUI':'正在读取引擎…',disabled:true}]} onChange={()=>{}}/></label>
    <div className="comfy-checklist">{[{label:'模型本体',paths:[pack.path]},{label:'VAE',paths:[pack.vae]},{label:'文本编码器',paths:pack.textEncoders}].map(item=><div key={item.label}><Icon name={item.paths.length&&item.paths.every(p=>p&&!pack.missing.includes(p))?'check':'error'}/><div><strong>{item.label}</strong>{item.paths.map(p=><p key={p} className="xs muted local-model-path">{p}</p>)}</div></div>)}</div>
    {!pack.ready?<ErrorNotice message="文件不齐，无法启动。请补齐模型本体、VAE 和文本编码器。"/>:<p className="small muted">三个部分已齐全。启动后会检查所选工作流的节点和模型文件选项；架构、量化格式与自定义节点仍需匹配。</p>}
    {!data?.installed?<div className="row"><Btn variant="primary" disabled={busy||data?.installation?.state==='running'} onClick={()=>void action('install',{})}>联网安装 ComfyUI</Btn><Btn onClick={()=>navigate('creation')}>查看安装进度与设置</Btn></div>:null}
    {data?.installation?<div className="comfy-progress"><p className="small">{data.installation.message}</p><progress max={100} value={data.installation.percent}/><p className="xs muted local-model-path">{data.installation.path}</p></div>:null}
    <div className="row comfy-actions">{current?<><Btn onClick={()=>navigate('creation')} variant="primary" icon="image">打开画图视频</Btn><Btn disabled={busy} onClick={()=>void action('stop',{})}>停止模型</Btn></>:<Btn variant="primary" icon="play" disabled={busy||!pack.ready||!data?.installed||data?.installation?.state==='running'} onClick={()=>void action('start',{packId:pack.id})}>{busy?'正在启动，请稍候…':'用 ComfyUI 启动并打开'}</Btn>}<Btn disabled={busy||current} onClick={()=>setEditing(true)}>修改模型附件</Btn><Btn disabled={busy||current} variant="ghost" onClick={()=>setRemove(true)}>移除记录</Btn></div>
    {error?<ErrorNotice message={error}/>:null}<Dialog open={editing} title="修改图像 / 视频模型" onClose={()=>setEditing(false)}><ComfyPackForm pack={pack} onDone={()=>{setEditing(false);onChanged();void refresh();}} onCancel={()=>setEditing(false)}/></Dialog>
    <Dialog open={remove} title="移除此模型记录？" onClose={()=>setRemove(false)} actions={<><Btn onClick={()=>setRemove(false)}>取消</Btn><Btn variant="danger" onClick={()=>{setBusy(true);void api.del(`/api/basalt/comfy/models/${pack.id}`).then(()=>{setRemove(false);onChanged();}).catch(e=>setError(comfyMessage(e))).finally(()=>setBusy(false));}}>仅移除记录</Btn></>}><p>保留模型本体、VAE、文本编码器和工作流文件。</p></Dialog>
  </section>;
}
