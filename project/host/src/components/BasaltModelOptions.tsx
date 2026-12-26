import { useBasaltData } from '../lib/basalt';
import { Select } from './ui';
export const CONTEXT_CHOICES = [{value:'8192',label:'8K'}, {value:'32768',label:'32K'}, {value:'65536',label:'64K'}, {value:'131072',label:'128K'}, {value:'196608',label:'192K'}, {value:'262144',label:'256K'}, {value:'393216',label:'384K'}, {value:'524288',label:'512K'}, {value:'1048576',label:'1M'}];
export function ContextChoice({value, onChange}: {value:number;onChange:(value:number)=>void}) {
  if (!Number.isInteger(value) || value < 128 || value > 1048576) value = 32768;
  const options = CONTEXT_CHOICES.some(c => Number(c.value) === value) ? CONTEXT_CHOICES : [...CONTEXT_CHOICES, {value:String(value),label:`${value.toLocaleString()} 词元（已有设置）`}];
  return <Select ariaLabel="模型上下文长度" value={String(value)} options={options} onChange={next => onChange(Number(next))}/>;
}
export type ModelOptions = Record<string, string | number | boolean>;
interface Option {id:string;label:string;hint:string;type:string;min?:number;max?:number;choices?:(string | {value:string;label:string})[]}
export function BasaltModelOptions({engine,values,onChange}: {engine:string;values:ModelOptions;onChange:(values:ModelOptions)=>void}) {
  const {data,error} = useBasaltData<{fields:Option[]}>('/api/basalt/model-options?engine='+encodeURIComponent(engine));
  const set = (id:string,value:string|number|boolean|null) => {const next={...values};if(value===null)delete next[id];else next[id]=value;onChange(next);};
  return <div className="stack"><h3 className="h4">逐模型引擎参数</h3><p className="small muted">留空或选择引擎默认时，保留引擎及已有模型配置的默认值。参数只在重新加载后生效。</p>{data?.fields.map(field=><label className="input-field" key={field.id}><span>{field.label}</span>{field.type==='enum' || field.type==='boolean' ? <Select ariaLabel={field.label} value={values[field.id]===undefined?'':String(values[field.id])} options={[{value:'',label:'使用引擎默认'},...(field.type==='boolean'?[{value:'true',label:'开启'},{value:'false',label:'关闭'}]:(field.choices||[]).map(c=>typeof c==='string'?{value:c,label:({f16:'半精度浮点',fp16:'半精度浮点',fp8:'八位浮点',int8:'八位整数',q8_0:'八位量化',q4_0:'四位量化',k8v4:'键八位／值四位'} as Record<string,string>)[c]||c}:c))]} onChange={v=>set(field.id,v===''?null:field.type==='boolean'?v==='true':v)}/> : <input className="st-input" type="number" aria-label={field.label} min={field.min} max={field.max} value={values[field.id]===undefined?'':String(values[field.id])} placeholder="使用引擎默认" onChange={e=>set(field.id,e.target.value===''?null:Number(e.target.value))}/>}<small className="muted">{field.hint}</small></label>)}{error?<p className="inline-error small">{error}</p>:null}</div>;
}
