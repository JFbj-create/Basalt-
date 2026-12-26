import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createDownloadEngine, DOWNLOAD_DEFAULTS, transferProfile } from '../server/basalt-transfer.mjs';
import { contextTokens, CONTEXT_PRESETS, validateModelOptions } from '../server/basalt-model-options.mjs';
import { discoverCompanions, discoverStrataConfig } from '../server/basalt-model-files.mjs';
import { preparedStrataLauncher, createEngineManager } from '../server/basalt-engines.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';
const root = t => { const d=mkdtempSync(join(tmpdir(),'basalt-v38-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d; };
test('download preferences default to 128 adaptive connections and invalid input cannot destroy saved options',t=>{
  const d=root(t),engine=createDownloadEngine({directory:d});t.after(()=>engine.close());assert.equal(engine.state().settings.connections,128);assert.deepEqual(engine.state().settings,DOWNLOAD_DEFAULTS);assert.deepEqual(engine.state().defaults,DOWNLOAD_DEFAULTS);
  engine.save({connections:64,maxFiles:3});assert.throws(()=>engine.save({connections:999,retries:1}),/下载并发/);assert.equal(engine.state().settings.connections,64);assert.equal(engine.state().settings.retries,4);
  const reopened=createDownloadEngine({directory:d});t.after(()=>reopened.close());assert.equal(reopened.state().settings.connections,64);assert.equal(reopened.state().settings.maxFiles,3);
});
test('large model transfers can reach 128 connections while limiting per-connection buffers',()=>{
  assert.deepEqual(transferProfile(8*1024**3,128),{connections:128,maxConnections:128,baseChunk:4*1024**2});
  assert.equal(transferProfile(1024**3,128).connections,96);
  assert.equal(transferProfile(256*1024**2,128).connections,48);
  assert.equal(transferProfile(32*1024**2,128).connections,16);
  assert.equal(transferProfile(8*1024**3,32).connections,32);
  assert.equal(transferProfile(8*1024**3,128,3*1024**3).connections,40,'bounded streaming windows scale down with available memory');
  assert.equal(transferProfile(8*1024**3,128,32*1024**3).connections,128,'high-memory machines can reach the configured ceiling');
});
test('all requested context presets and K/M notation are accepted, malformed contexts fail clearly',()=>{
  for(const n of CONTEXT_PRESETS)assert.equal(contextTokens(n),n);assert.equal(contextTokens('192k'),196608);assert.equal(contextTokens('1M'),1048576);assert.equal(contextTokens('8k'),8192);for(const value of ['wrong',0,1048577,NaN])assert.throws(()=>contextTokens(value),/上下文长度/);
});
test('automatic companion matching selects the related model among multiple projections',t=>{
  const d=root(t),main=join(d,'Qwen4-35B-Q4_K_M.gguf');for(const n of ['Qwen4-35B-Q4_K_M.gguf','mmproj-Qwen4-35B.gguf','mmproj-Qwen3-8B.gguf','Qwen4-35B-engram-BF16.gguf','mtp-Qwen4-35B.gguf'])writeFileSync(join(d,n),'fixture');
  const found=discoverCompanions(main);assert.equal(found.mmproj,join(d,'mmproj-Qwen4-35B.gguf'));assert.match(found.ple,/engram/);assert.match(found.mtp,/mtp-/);
});
test('prepared Strata config keeps native model and auxiliary flags while applying selected context to a private copy',t=>{
  const d=root(t),tokenizer=join(d,'tokenizer'),pack=join(d,'pack');mkdirSync(tokenizer);mkdirSync(pack);const executable=join(d,'strata.exe'),file=join(d,'Qwen4.gguf'),ple=join(d,'Qwen4-engram.gguf');writeFileSync(executable,'fixture');writeFileSync(file,'fixture');writeFileSync(ple,'fixture');
  const original=JSON.stringify({exe:'component:strata',cwd:d,arch:'qwen4exp',tokenizer,args:['--pack',pack,'--native',file,'--ple-gguf',ple,'--max-context','8192'],qwen4_mtp:join(d,'mtp-runtime')});const config=join(d,'Strata-config.json');writeFileSync(config,original);
  const detected=discoverStrataConfig(file,'qwen4exp');assert.equal(detected.path,config);assert.equal(discoverStrataConfig(file,'llama'),null);
  const launch=preparedStrataLauncher({path:file,alias:'qwen',max_context:32768,strataConfig:detected,companions:{ple},engineOptions:{strata:{spec:7,pleIo:'direct'}}},{context:196608,port:49364,vision:'no'},join(d,'private'),executable,{root:d,python:executable});
  assert.equal(launch.mode,'direct');assert.ok(launch.args.includes('serve.server'));assert.ok(!launch.args.includes('launch'));const generated=JSON.parse(readFileSync(launch.args[launch.args.indexOf('--config')+1],'utf8'));
  assert.deepEqual(generated.user_args,generated.args,'captured user flags cannot override the selected context or vision setting');
  assert.equal(generated.args[generated.args.indexOf('--max-context')+1],'196608');assert.equal(generated.args[generated.args.indexOf('--native')+1],file);assert.equal(generated.args[generated.args.indexOf('--ple-gguf')+1],ple);assert.equal(generated.args[generated.args.indexOf('--spec')+1],'7');assert.equal(readFileSync(config,'utf8'),original);
  // Old shape packages contain a separate .strata-only host. GGUF must use the component's main entrypoint.
  const lite=join(d,'strata-q4-lite.exe');writeFileSync(lite,'standalone fixture');writeFileSync(join(d,'engine-component.json'),JSON.stringify({id:'strata-q4-lite',entrypoint:'strata.exe'}));
  const gguf=preparedStrataLauncher({format:'gguf',path:file,alias:'qwen',max_context:32768,strataConfig:{path:config,variant:'q4_lite'},companions:{ple}},{context:32768,port:49364,vision:'no'},join(d,'private-gguf'),lite,{root:d,python:executable});
  assert.equal(JSON.parse(readFileSync(gguf.args[gguf.args.indexOf('--config')+1],'utf8')).exe,executable);
});
test('model options validate by engine and remain independent from unsupported controls',()=>{
  assert.deepEqual(validateModelOptions('llama.cpp',{threads:8,batch:512,flashAttention:'auto',mmap:false}),{threads:8,batch:512,flashAttention:'auto',mmap:false});assert.throws(()=>validateModelOptions('ollama',{pleIo:'ram'}),/不支持/);assert.throws(()=>validateModelOptions('strata',{prefill:1}),/提示词/);
});
test('engine update verifies CLI compatibility before switching and preserves backend and saved preferences',async t=>{
  const d=root(t),old=join(d,'old.exe');writeFileSync(old,'old');const archive=Buffer.from('archive fixture'),digest=createHash('sha256').update(archive).digest('hex');let help='--model --ctx-size --n-gpu-layers --parallel --host --port --alias --jinja --threads --batch-size';
  const manager=createEngineManager({directory:join(d,'manager'),bundledRoot:join(d,'none'),fetcher:async url=>url.includes('api.github.com')?new Response(JSON.stringify([{tag_name:'b200',assets:[{name:'llama-b200-bin-win-vulkan-x64.zip',size:archive.length,digest:'sha256:'+digest,browser_download_url:'https://github.com/ggml-org/llama.cpp/releases/download/b200/llama-b200-bin-win-vulkan-x64.zip'}]}])):new Response(archive),extractArchive:async(_archive,target)=>{mkdirSync(target,{recursive:true});writeFileSync(join(target,'llama-server.exe'),'new');},runExecutable:async(_program,args)=>({stdout:args[0]==='--help'?help:'version'})});t.after(()=>manager.close());manager.save('llama.cpp',{executable:old,backend:'vulkan',threads:6,gpuLayers:14,batch:512,version:'b100'});
  assert.match((await manager.check('llama.cpp')).assetName,/vulkan/);manager.install('llama.cpp');for(let n=0;n<200&&manager.state().engines.find(e=>e.id==='llama.cpp').job?.state==='running';n++)await new Promise(r=>setTimeout(r,10));let entry=manager.state().engines.find(e=>e.id==='llama.cpp');assert.equal(entry.job.state,'done',entry.job.message);assert.equal(entry.config.gpuLayers,14);assert.equal(entry.config.threads,6);assert.equal(entry.config.backend,'vulkan');assert.equal(entry.version,'b200');const successful=entry.config.executable;
  help='unsupported';manager.install('llama.cpp');for(let n=0;n<200&&manager.state().engines.find(e=>e.id==='llama.cpp').job?.state==='running';n++)await new Promise(r=>setTimeout(r,10));entry=manager.state().engines.find(e=>e.id==='llama.cpp');assert.equal(entry.job.state,'error');assert.equal(entry.config.executable,successful);assert.match(entry.job.message,/保留原引擎/);
});
test('atomic model save accepts all presets and persists per-engine tuning without rewriting weights',async t=>{
  const d=root(t),config=join(d,'config.json'),file=join(d,'model.gguf');writeFileSync(config,'{"models":[]}');ggufFixture(file);const original=readFileSync(file),previous=process.env.BASALT_CONFIG;process.env.BASALT_CONFIG=config;
  const control=createNativeControl({directory:join(d,'data'),fetcher:async()=>{throw new Error('offline')}});t.after(async()=>{await control.close();if(previous===undefined)delete process.env.BASALT_CONFIG;else process.env.BASALT_CONFIG=previous;});await control.refresh();const model=control.importModel(file);
  for(const context of CONTEXT_PRESETS){control.saveModelEngine(model.id,{engine:'llama.cpp',context,options:{threads:8,batch:512}});assert.equal(control.models()[0].max_context,context);}assert.equal(control.models()[0].engineOptions['llama.cpp'].threads,8);assert.deepEqual(readFileSync(file),original);
});
