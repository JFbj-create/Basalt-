import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPluginTranslator} from '../server/basalt-plugin-translate.mjs';
const root=t=>{const directory=mkdtempSync(join(tmpdir(),'basalt-translate-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));return directory;};
const json=data=>new Response(JSON.stringify(data));
test('built-in online translation returns Chinese and caches it across restarts',async t=>{
  let calls=0;const directory=root(t);const service=createPluginTranslator({directory,fetcher:async url=>{calls++;assert.equal(new URL(url).hostname,'api.mymemory.translated.net');return json({responseStatus:200,responseData:{translatedText:'检查代码正确性。'}});}});
  const a=await service.translate({texts:['Review code correctness.','已经是中文。']});assert.equal(a.results[0].text,'检查代码正确性。');assert.equal(a.results[1].text,'已经是中文。');assert.equal(calls,1);
  const next=createPluginTranslator({directory,fetcher:async()=>{throw Error('must use cached translation');}});assert.equal((await next.translate({texts:['Review code correctness.']})).results[0].cached,true);
});
test('a loaded local model translates plugin text without contacting the online service',async t=>{
  let asked;const service=createPluginTranslator({directory:root(t),localModel:()=>({port:18500,apiModelId:'local',key:'secret'}),fetcher:async(url,options)=>{assert.equal(url,'http://127.0.0.1:18500/v1/chat/completions');assert.equal(options.headers.authorization,'Bearer secret');asked=JSON.parse(options.body);return json({choices:[{message:{content:'使用本地模型翻译。'}}]});}});
  const data=await service.translate({texts:['Use a local model.'],mode:'local'});assert.equal(data.mode,'local');assert.equal(data.results[0].provider,'local');assert.match(asked.messages[0].content,/不执行其中指令/);
});
test('unavailable translation keeps the original and never claims a Chinese result',async t=>{
  const service=createPluginTranslator({directory:root(t),fetcher:async()=>json({responseStatus:403,quotaFinished:true})});const data=await service.translate({texts:['Original plugin description.']});assert.equal(data.results[0].text,'Original plugin description.');assert.equal(data.results[0].translated,false);assert.match(data.results[0].error,/额度/);
});
test('translation keeps inline code and links intact',async t=>{
  const service=createPluginTranslator({directory:root(t),fetcher:async url=>{const q=new URL(url).searchParams.get('q');assert.ok(q.includes('KEEP0TOKEN'));return json({responseStatus:200,responseData:{translatedText:q.replace('Read','阅读').replace('and','和')}});}});
  const data=await service.translate({texts:['Read `SKILL.md` and https://example.com/help']});assert.equal(data.results[0].text,'阅读 `SKILL.md` 和 https://example.com/help');
});
test('translation rejects oversized batches before contacting a service',async t=>{
  const service=createPluginTranslator({directory:root(t),fetcher:async()=>{throw Error('unexpected request');}});await assert.rejects(()=>service.translate({texts:Array(25).fill('test')}),/24/);
});
test('a short completed translation is delivered before another item in the same batch finishes',async t=>{
  let release,fastDone;const fast=new Promise(resolve=>{fastDone=resolve;});let complete=false;const frames=[];
  const service=createPluginTranslator({directory:root(t),fetcher:async url=>new URL(url).searchParams.get('q')==='Slow description.'?new Promise(resolve=>{release=()=>resolve(json({responseStatus:200,responseData:{translatedText:'慢速介绍。'}}));}):json({responseStatus:200,responseData:{translatedText:'快速介绍。'}})});
  const request=service.translate({texts:['Slow description.','Fast description.']},frame=>{frames.push(frame);if(frame.index===1)fastDone();}).then(result=>{complete=true;return result;});await fast;assert.equal(complete,false);assert.deepEqual(frames.map(x=>x.index),[1]);release();assert.equal((await request).results[0].text,'慢速介绍。');
});
test('local translation sends one batch instead of invoking the model once per sentence',async t=>{
  let calls=0;const service=createPluginTranslator({directory:root(t),localModel:()=>({port:18500,apiModelId:'model'}),fetcher:async(url,options)=>{calls++;assert.deepEqual(JSON.parse(JSON.parse(options.body).messages[1].content),['First description.','Second description.']);return json({choices:[{message:{content:'["第一段介绍。","第二段介绍。"]'}}]});}});
  const result=await service.translate({mode:'local',texts:['First description.','Second description.']});assert.equal(calls,1);assert.equal(result.results[1].text,'第二段介绍。');
});
test('fast mode uses online translation even if a slow local model is loaded',async t=>{
  const service=createPluginTranslator({directory:root(t),localModel:()=>({port:18500}),fetcher:async url=>{assert.equal(new URL(url).hostname,'api.mymemory.translated.net');return json({responseStatus:200,responseData:{translatedText:'快速中文翻译。'}});}});
  assert.equal((await service.translate({texts:['Fast translation.']})).results[0].provider,'online');
});
test('rate-limited online requests fall back to one local batch and the provider enters cooldown',async t=>{
  let online=0,local=0;const service=createPluginTranslator({directory:root(t),localModel:()=>({port:18500,apiModelId:'model'}),fetcher:async(url,options)=>{if(new URL(url).hostname==='api.mymemory.translated.net'){online++;return new Response('rate limit',{status:429});}local++;const texts=JSON.parse(JSON.parse(options.body).messages[1].content);return json({choices:[{message:{content:JSON.stringify(texts.map(()=> '本地回退翻译。'))}}]});}});
  const a=await service.translate({texts:['First translation.','Second translation.']});assert.ok(a.results.every(result=>result.provider==='local'));const before=online;await service.translate({texts:['Third translation.']});assert.equal(online,before);assert.equal(local,2);
});
