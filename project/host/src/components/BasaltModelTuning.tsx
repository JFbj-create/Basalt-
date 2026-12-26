import { useState } from 'react';
import { useNative } from '../lib/native';
import { Btn, Icon, Select } from './ui';
import { NativeSettings } from './NativeSettings';

/** Local model settings are independent of external API provider connections. */
export function BasaltModelTuning() {
  const native = useNative();
  const [selected, setSelected] = useState('');
  if (native?.backend !== 'basalt') return null;
  const models = native.installed?.models ?? [], current = models.find(m => m.model === selected) ?? models[0];
  const formatOf = (id: string) => native.catalog?.families.flatMap(f => f.sizes).find(s => s.id === id)?.format?.toUpperCase() ?? 'BASALT';
  return <section className="st-card native-choice basalt-tuning-card">
    <div className="row" style={{ justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}><div><h2 className="h3"><Icon name="model-file" size={19}/> 本地模型与调优</h2><p className="small muted">识别 .basalt 和 .gguf，分别保存每个模型的加载参数。</p></div><Btn icon="folder" onClick={() => { window.location.hash = '#/models/local-import'; }}>添加本地模型</Btn></div>
    {current ? <><label className="input-field"><span>选择本地模型</span><Select ariaLabel="选择本地模型" value={current.model} options={models.map(m => ({ value: m.model, label: `${m.display_name ?? m.model_name} · ${formatOf(m.model)}` }))} onChange={setSelected}/></label><NativeSettings key={current.model} model={current.model}/></> : <p className="small muted">模型库为空。添加模型后，可在这里调整上下文、内存预留、并行请求和推测解码参数。</p>}
  </section>;
}
