import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Markdown } from './Markdown';
export const PluginChineseContext = createContext(true);
export const PluginTranslationModeContext = createContext<'fast'|'local'>('fast');
type Translation = {text:string;translated:boolean;provider?:string;error?:string};
const translations=new Map<string,Promise<Translation>>(),cache=new Map<string,Translation>();
const CACHE_KEY='basalt-plugin-translations-zh';
try{for(const [text,result]of JSON.parse(localStorage.getItem(CACHE_KEY)||'[]'))if(result?.translated)cache.set(text,result);}catch{}
let saveTimer:ReturnType<typeof setTimeout>|undefined;
function saveCache(){if(saveTimer)return;saveTimer=setTimeout(()=>{saveTimer=undefined;try{localStorage.setItem(CACHE_KEY,JSON.stringify([...cache].slice(-600)));}catch{}},100);}
type Waiting={text:string;mode:'fast'|'local';resolve:(value:Translation)=>void};
let queue:Waiting[]=[],timer:ReturnType<typeof setTimeout>|undefined;
function translated(text:string,mode:'fast'|'local'){
  if(cache.has(text))return Promise.resolve(cache.get(text)!);
  const key=mode+':'+text,existing=translations.get(key);if(existing)return existing;
  const promise=new Promise<Translation>(resolve=>{queue.push({text,mode,resolve});if(!timer)timer=setTimeout(flush,20);});translations.set(key,promise);return promise;
}
async function flush(){
  timer=undefined;const mode=queue[0]?.mode;if(!mode)return;
  const batch:Waiting[]=[];queue=queue.filter(item=>{if(item.mode===mode&&batch.length<(mode==='local'?8:12)){batch.push(item);return false;}return true;});if(queue.length)timer=setTimeout(flush,40);
  const done=new Set<number>();
  const finish=(index:number,result:Translation)=>{if(!batch[index]||done.has(index))return;done.add(index);if(result.translated){cache.set(batch[index].text,result);saveCache();}else if(result.error)translations.delete(mode+':'+batch[index].text);batch[index].resolve(result);};
  try{
    const response=await fetch('/api/plugins/translate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({texts:batch.map(x=>x.text),mode,stream:true})});
    if(!response.ok||!response.body)throw Error('翻译服务暂不可用');
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
    const line=(text:string)=>{if(!text.trim())return;const value=JSON.parse(text);if(value.error)throw Error(value.error);if(Number.isInteger(value.index)&&value.result)finish(value.index,value.result);};
    for(;;){const chunk=await reader.read();if(chunk.done)break;buffer+=decoder.decode(chunk.value,{stream:true});let end;while((end=buffer.indexOf('\n'))>=0){line(buffer.slice(0,end));buffer=buffer.slice(end+1);}}buffer+=decoder.decode();if(buffer.trim())line(buffer);
    batch.forEach((item,index)=>finish(index,{text:item.text,translated:false,error:'翻译未返回完整内容，可重试'}));
  }catch(error){batch.forEach((item,index)=>finish(index,{text:item.text,translated:false,error:error instanceof Error?error.message:'暂时无法翻译'}));}
}
function needsTranslation(text:string){return /[A-Za-z]{3}/.test(text)&&(text.match(/[\u3400-\u9fff]/g)?.length||0)<Math.max(4,text.replace(/\s/g,'').length*.2);}
/** Translate visible text only, so long catalog pages do not consume a translation quota upfront. */
export function PluginChinese({text,markdown=false,showOriginal=false}:{text:string;markdown?:boolean;showOriginal?:boolean}) {
  const enabled=useContext(PluginChineseContext),mode=useContext(PluginTranslationModeContext),ref=useRef<HTMLSpanElement>(null),[value,setValue]=useState<Translation|null>(()=>cache.get(text)||null),[pending,setPending]=useState(false);
  useEffect(()=>{
    let active=true,requested=false;setValue(cache.get(text)||null);
    if(!enabled||!needsTranslation(text))return;
    const load=()=>{if(requested)return;requested=true;setPending(true);void translated(text,mode).then(result=>{if(active)setValue(result);}).finally(()=>{if(active)setPending(false);});};
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){load();observer.disconnect();}},{rootMargin:'0px'});
    if(ref.current)observer.observe(ref.current);
    return()=>{active=false;observer.disconnect();};
  },[text,enabled,mode]);
  const shown=enabled&&value?.translated?value.text:text;
  return <span ref={ref} className={markdown?'plugin-translated-markdown':'plugin-translated-text'} lang={enabled&&value?.translated?'zh-CN':undefined} title={enabled&&value?.error?value.error:undefined}>
    {markdown?<Markdown text={shown}/>:shown}
    {enabled&&value?.translated&&showOriginal?<small className="plugin-original-name">{text}</small>:null}
    {enabled&&needsTranslation(text)&&pending?<small className="plugin-translation-status">正在翻译…</small>:enabled&&value?.error?<small className="plugin-translation-status">中文翻译暂不可用，显示原文</small>:null}
  </span>;
}
export function PluginChineseMarkdown({text}:{text:string}) {
  const blocks=text.split(/(```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~)/g).filter(Boolean);
  const segments=blocks.flatMap(block=>{
    if(/^(?:```|~~~)/.test(block))return [{text:block,code:true}];
    const result:{text:string;code:boolean}[]=[];let current='';
    for(const paragraph of block.split(/\n\n/)){if(current.length+paragraph.length>2200&&current){result.push({text:current,code:false});current='';}if(paragraph.length>10000){for(let i=0;i<paragraph.length;i+=2200)result.push({text:paragraph.slice(i,i+2200),code:false});}else current+=(current?'\n\n':'')+paragraph;}
    if(current)result.push({text:current,code:false});return result;
  });
  return <>{segments.map((segment,index)=>segment.code?<Markdown text={segment.text} key={index}/>:<PluginChinese markdown text={segment.text} key={index}/>)}</>;
}
