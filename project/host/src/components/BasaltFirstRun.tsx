import { useState } from 'react';
import { useNative } from '../lib/native';
import { api } from '../lib/client';
import { useBasaltData, engineLabel, type ClientSettings, type EngineState } from '../lib/basalt';
import { Btn, Dialog, ErrorNotice, Icon, Select } from './ui';
import { Brand } from './Brand';
export function BasaltFirstRun() {
  const native = useNative();
  if (native?.backend !== 'basalt') return null;
  return <FirstRun/>;
}
function FirstRun() {
  const { data, refresh } = useBasaltData<ClientSettings>('/api/basalt/client');
  const { data: engines, error: engineError } = useBasaltData<EngineState>('/api/basalt/engines',2500);
  const [step, setStep] = useState(0), [path, setPath] = useState(''), [selected, setSelected] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const available = (engines?.engines ?? []).filter(e => e.installed && e.id !== 'comfyui');
  const engine = [selected, data?.defaultEngine].find(id => available.some(e => e.id === id)) || available[0]?.id || '';
  async function next() {
    setBusy(true); setError('');
    try {
      if (step === 0) await api.post('/api/basalt/client', { modelDirectory: path || data?.modelDirectory });
      if (step === 1 && engine) await api.post('/api/basalt/client', { defaultEngine: engine });
      if (step === 2) { await api.post('/api/basalt/client', { setupComplete: true }); await refresh(); window.location.hash = '#/models'; }
      else setStep(step + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  return <Dialog open={!!data && !data.setupComplete} title="欢迎使用 Basalt" className="basalt-first-run" onClose={() => {}} actions={<>{step > 0 ? <Btn disabled={busy} onClick={() => setStep(step - 1)}>上一步</Btn> : null}<Btn variant="primary" disabled={busy} onClick={() => void next()}>{busy ? '正在保存…' : step === 2 ? '完成并打开模型库' : '下一步'}</Btn></>}>
    <div className="basalt-wizard-brand"><Brand variant="lockup" height={40}/><span className="small muted">首次使用设置 · {step + 1} / 3</span></div>
    <ol className="basalt-wizard-steps">{['模型位置', '默认引擎', '完成'].map((name, i) => <li key={name} data-active={i === step} data-done={i < step}><span>{i < step ? <Icon name="check" size={14}/> : i + 1}</span>{name}</li>)}</ol>
    {step === 0 ? <div className="stack"><h2 className="h3">模型保存在哪里？</h2><p className="small muted">选择现有模型所在文件夹或新的下载目录。原文件不会移动，稍后可以在设置中修改。</p><label className="input-field"><span>模型文件夹</span><input className="st-input" aria-label="模型文件夹" value={path || data?.modelDirectory || ''} onChange={e => setPath(e.target.value)}/></label><Btn icon="folder" onClick={async () => { try { const result = await api.post<{ path?: string; cancelled?: boolean }>('/api/basalt/choose-model-directory', {}); if (result.path) setPath(result.path); } catch (e) { setError(String(e)); } }}>选择文件夹</Btn><p className="xs muted">支持 .gguf、.basalt 和 .strata，辅助文件会单独识别。</p></div> : step === 1 ? <div className="stack"><h2 className="h3">选择默认推理引擎</h2><p className="small muted">每个模型也可以单独选择。格式不匹配时会推荐合适的引擎，设置 → 关于中可下载和修改引擎。</p><Select ariaLabel="默认推理引擎" value={engine} disabled={!available.length} options={available.length?available.map(e => ({ value: e.id, label: engineLabel(e), title: e.description })):[{value:'',label:engines?'暂无已安装引擎，可稍后安装':'正在读取引擎…',disabled:true}]} onChange={setSelected}/><p className="small muted">GGUF 推荐 llama.cpp，.strata 推荐 Strata，.basalt 使用 Basalt。Ollama 与 KoboldCpp 可按需安装。</p></div> : <div className="stack basalt-wizard-finish"><Icon name="check" size={40}/><h2 className="h3">设置完成，开始使用</h2><p className="small muted">接下来添加模型，检查引擎和图片识别选项，再加载模型。不会自动加载已删除的模型。</p></div>}
    {error || engineError ? <ErrorNotice message={error || engineError}/> : null}
  </Dialog>;
}
