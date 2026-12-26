import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { liveGpuMemory, gpuAllocationPlan, gpuRetryOptions, isGpuMemoryFailure, ollamaModelDefinition } from '../server/basalt-gpu-allocation.mjs';
import { buildEngineArgs, verifyEngineOptions } from '../server/basalt-engines.mjs';
import { validateModelOptions } from '../server/basalt-model-options.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';

const metadata = { metadata: {'general.architecture':'llama','llama.block_count':32,'llama.embedding_length':4096,'llama.attention.head_count':32,'llama.attention.head_count_kv':8},size:16*1024**3 };
test('allocation uses live free VRAM and KV cost, preserving requested context and unknown readings',()=>{
  const model={max_context:8192},options={gpuLayers:'auto',context:8192};
  const roomy=gpuAllocationPlan(model,options,[{freeMiB:12288}],metadata),busy=gpuAllocationPlan(model,options,[{freeMiB:4096}],metadata);
  assert.ok(roomy.estimatedLayers>busy.estimatedLayers);assert.ok(busy.estimatedLayers>0);
  const longer=gpuAllocationPlan(model,{...options,context:32768},[{freeMiB:4096}],metadata);assert.ok(longer.estimatedLayers<busy.estimatedLayers);
  assert.equal(gpuAllocationPlan(model,options,[{totalMiB:8192}],metadata).estimatedLayers,null);
  assert.equal(gpuAllocationPlan(model,options,[{freeMiB:128}],metadata).estimatedLayers,0);
  assert.equal(gpuRetryOptions({...options,batch:512},busy,1).context,8192);
});
test('live NVIDIA readings match UUID, malformed or missing free memory stays unknown',async()=>{
  const cards=[{index:1,uuid:'GPU-test',vendor:'nvidia',vramGb:8}];
  const result=await liveGpuMemory(cards,async()=>({stdout:'0, GPU-test, 8192, 768\n'}));assert.equal(result[0].freeMiB,768);
  assert.equal((await liveGpuMemory(cards,async()=>({stdout:'0, GPU-test, 8192, N/A\n'})))[0].freeMiB,null);
  assert.equal((await liveGpuMemory(cards,async()=>{throw Error('no driver');}))[0].freeMiB,null);
  const mixed=await liveGpuMemory([{id:'GPU-test',index:5,vendor:'nvidia'},{index:0,vendor:'amd'}],async()=>({stdout:'0, GPU-test, 8192, 768\n'}));
  assert.equal(mixed[0].freeMiB,768);assert.equal(mixed[1].freeMiB,null);
});
test('llama auto-fit reserves VRAM and caps scratch defaults without overriding explicit manual values',()=>{
  const model={path:'model.gguf',alias:'fixture',max_context:32768};
  const args=buildEngineArgs('llama.cpp',model,{gpuLayers:'auto'},18500);
  for(const [flag,value] of [['--fit','on'],['--fit-target','512'],['--batch-size','512'],['--ubatch-size','128']])assert.equal(args[args.indexOf(flag)+1],value);
  const manual=buildEngineArgs('llama.cpp',model,{gpuLayers:12},18500,{batch:1024,ubatch:256});
  assert.ok(!manual.includes('--fit'));assert.equal(manual[manual.indexOf('--n-gpu-layers')+1],'12');assert.equal(manual[manual.indexOf('--batch-size')+1],'1024');
  assert.ok(isGpuMemoryFailure('CUDA error: out of memory'));assert.ok(!isGpuMemoryFailure('unsupported model architecture'));
});
test('managed GGUF engines accept six request slots and clamp stale saved values',()=>{
  const model={path:'model.gguf',alias:'fixture',max_context:32768,max_running:99};
  for(const engine of ['llama.cpp','strata','koboldcpp','ollama','powerinfer']) {
    const options=buildEngineArgs(engine,model,{parallel:99,gpuLayers:0},18500);
    if(engine==='llama.cpp')assert.equal(options[options.indexOf('--parallel')+1],'6');
    if(engine==='strata')assert.equal(options[options.indexOf('--parallel')+1],'6');
    if(engine==='koboldcpp')assert.equal(options[options.indexOf('--contbatch')+1],'6');
    assert.deepEqual(validateModelOptions(engine,{parallel:6}),{parallel:6});
    assert.throws(()=>validateModelOptions(engine,{parallel:7}),/请求数/);
  }
  const help=async(_program,args)=>({stdout:args[0]==='--help'?'--model --contextsize --gpulayers --host --port --quiet --parallelrequests':'version',stderr:''});
  return verifyEngineOptions('koboldcpp','koboldcpp.exe',{},help);
});
test('Ollama model definition retains manual allocation after warmup and leaves auto to the scheduler',()=>{
  assert.match(ollamaModelDefinition({path:'C:\\models\\m.gguf'},{context:8192,batch:256,gpuLayers:12}),/PARAMETER num_gpu 12\n/);
  assert.doesNotMatch(ollamaModelDefinition({path:'C:\\models\\m.gguf'},{context:8192,gpuLayers:'auto'}),/num_gpu/);
});

async function setup(t,{engine='llama.cpp',manual=false,failure='CUDA error: out of memory',alwaysFail=false,managed=false,parallel=1}={}) {
  const directory=mkdtempSync(join(tmpdir(),'basalt-gpu-recovery-')),modelFile=join(directory,'model.gguf'),exe=join(directory,'engine.exe');
  ggufFixture(modelFile,{arch:'llama'});writeFileSync(exe,'fixture');
  const children=[],starts=[],definitions=[],warms=[];let apiId,allocations=0;
  const control=createNativeControl({directory:join(directory,'profile'),hardwareProbe:()=>[{index:0,vendor:'nvidia',vramGb:8}],gpuMemoryProbe:async cards=>{allocations++;return cards.map(card=>({...card,freeMiB:2048}));},
    spawnProcess:(_program,args,options)=>{starts.push({args,env:options.env});const child=new EventEmitter();child.exitCode=null;children.push(child);
      if(engine==='llama.cpp'&&(starts.length===1||alwaysFail)){writeSync(options.stdio[2],failure);child.exitCode=1;}
      return child;
    },
    runCommand:async(_program,args)=>{apiId=args[1];definitions.push(readFileSync(args.at(-1),'utf8'));return {stdout:''};},
    fetcher:async(url,options={})=>{
      if(url.endsWith('/api/generate')){const body=JSON.parse(options.body);if(body.keep_alive===0)return new Response('{}');warms.push(body);if(warms.length===1||alwaysFail){if(managed)children.at(-1).exitCode=1;return new Response(failure,{status:500});}}
      const body=url.endsWith('/api/ps')?{models:[{name:apiId,size_vram:256*1024**2}]}:url.endsWith('/v1/models')?{data:[{id:'fixture'}]}:url.endsWith('/props')?{default_generation_settings:{n_ctx:8192}}:{version:'fixture'};
      return new Response(JSON.stringify(body));
    }});
  t.after(async()=>{for(const child of children)child.exitCode=0;await control.close();rmSync(directory,{recursive:true,force:true});});
  await control.refresh();const model=control.importModel(modelFile);
  control.engineManager.save(engine,{executable:exe,...(engine==='ollama'?{mode:managed?'managed':'service'}:{})});
  control.saveModelEngine(model.id,{gpuLayers:manual?12:'auto'});
  control.operation('load',{model:model.id,engine,vision:'no',context:8192,parallel});
  for(let n=0;n<400&&control.state().jobs.at(-1).state==='running';n++)await new Promise(done=>setTimeout(done,10));
  return {control,starts,definitions,warms,model,allocations};
}
test('llama allocation failure retries with fewer layers, leaves persisted auto and requested context intact',async t=>{
  const {control,starts,model}=await setup(t);
  assert.equal(control.state().jobs.at(-1).state,'done',control.state().jobs.at(-1).error);
  assert.equal(starts.length,2);assert.equal(starts[0].args[starts[0].args.indexOf('--n-gpu-layers')+1],'auto');
  assert.ok(Number(starts[1].args[starts[1].args.indexOf('--n-gpu-layers')+1])>0);
  assert.equal(control.models().find(m=>m.id===model.id).gpuLayers,'auto');assert.equal(control.state().instances[0].context,8192);
  assert.equal(control.state().instances[0].gpuAllocation.retries,1);
});
test('manual GPU allocation and architecture errors never trigger automatic retries',async t=>{
  const manual=await setup(t,{manual:true});assert.equal(manual.starts.length,1);assert.equal(manual.control.state().jobs.at(-1).state,'error');
  const incompatible=await setup(t,{failure:'unsupported model architecture'});assert.equal(incompatible.starts.length,1);assert.equal(incompatible.control.state().jobs.at(-1).state,'error');
});
test('Ollama memory recovery persists the resulting layers for later chat requests and tracks actual VRAM',async t=>{
  const {control,definitions,warms,model}=await setup(t,{engine:'ollama'});
  assert.equal(control.state().jobs.at(-1).state,'done',control.state().jobs.at(-1).error);assert.equal(warms.length,2);
  assert.ok(!Object.hasOwn(warms[0].options,'num_gpu'));assert.ok(warms[1].options.num_gpu>0);
  assert.match(definitions[1],new RegExp('PARAMETER num_gpu '+warms[1].options.num_gpu));
  assert.equal(control.models().find(m=>m.id===model.id).gpuLayers,'auto');assert.equal(control.state().instances[0].gpuMemoryBytes,256*1024**2);
});
test('managed Ollama applies the selected six-slot cap and a VRAM reserve; recovery stops after two retries',async t=>{
  const {control,starts,warms}=await setup(t,{engine:'ollama',managed:true,alwaysFail:true,parallel:6});
  assert.equal(control.state().jobs.at(-1).state,'error');assert.equal(warms.length,3);
  assert.equal(starts[0].env.OLLAMA_NUM_PARALLEL,'6');assert.equal(starts[0].env.OLLAMA_MAX_LOADED_MODELS,'1');assert.equal(starts[0].env.OLLAMA_GPU_OVERHEAD,String(512*1024**2));
});
