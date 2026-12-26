import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { createNativeControl, buildBasaltArgs, normalizeBasaltMetrics, basaltLoadProgress } from '../server/basalt-control.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';
const model={id:'qwen4-test',name:'Qwen4 test',alias:'test-model',path:'D:/models/test.basalt',kv:'nvfp4',max_context:32768,contextExplicit:true};
test('Basalt arguments keep model paths with spaces as one argument and honor load options',()=>{
 const args=buildBasaltArgs({...model,path:'D:/my models/test pack.basalt',gpu:'0,1',extra_args:'--api-key "local test key"'},{context:65536,vision:'no',values:{drafting:'off'}},18501);
 assert.equal(args[1],'D:/my models/test pack.basalt');
 assert.equal(args[args.indexOf('--max-context')+1],'65536');
 assert.equal(args[args.indexOf('--spec')+1],'0');
 assert.ok(!args.includes('--vision'));
 assert.equal(args.at(-1),'local test key');
});
test('Basalt metrics preserve engine measurements and sort latest requests first',()=>{
 const raw={engine:{expert_total:10240,expert_slots:1221},live:{state:'idle',slots:{active:0,queue_depth:2}},requests:[{time:10,decode_tok_s:35.9},{time:20,decode_tok_s:52.7}],hardware:{cpu:15}};
 const out=normalizeBasaltMetrics(raw);
 assert.equal(out.engine.experts,10240);assert.equal(out.live.running,0);assert.equal(out.live.queued,2);
 assert.equal(out.requests[0].decode_tok_s,52.7);assert.equal(out.hardware.cpu,15);
 assert.equal(raw.requests[0].time,10);assert.equal(out.hardware.gpu_temp,undefined);
});
test('Basalt branch launch uses only that branch saved tuning',()=>{
 const args=buildBasaltArgs({...model,engine:'basalt',autotune:{basalt:{values:{spec:4}},amperite:{values:{spec:16}}}},{engine:'amperite',vision:'no'},18501);
 assert.equal(args[args.indexOf('--spec')+1],'16');
});
test('Basalt conversation cache maps the reported restore count without invented readings',()=>{
 const out=normalizeBasaltMetrics({engine:{conversation_cache_mib:512,conversation_cache_slots:4},conversation:{restored:7,bytes:100},requests:[]});
 assert.equal(out.conversation_cache.restores,7);assert.equal(out.conversation_cache.enabled,true);assert.equal(out.conversation_cache.parks,undefined);
});
test('Basalt cold-start log becomes measured weight progress for the monitor',()=>{
 const progress=basaltLoadProgress('[server] planning weight allocation\n[server] loading model weights [===>] 9.7/19.5 GiB 1426 MB/s');
 assert.deepEqual(progress,{stage:'weights',doneGb:9.7,totalGb:19.5,percent:50,text:'正在读取模型权重 9.7 / 19.5 GiB'});
 assert.equal(basaltLoadProgress('[server] weights  loaded, ctx=262144 images=dynamic').percent,100);
 assert.match(basaltLoadProgress('[server] planning weight allocation').text,/规划显存与内存/);
});
async function rig(t,{alias='test-model',invalid=false,fetcher}={}){
 const dir=mkdtempSync(join(tmpdir(),'basalt-adapter-'));const config=join(dir,'config.json'),pack=join(dir,'test.basalt');basaltFixture(pack,{draftModes:['mtp']});
 writeFileSync(config,JSON.stringify({models:[{...model,path:pack,port:18509}],engine_path:pack}));
 const old={config:process.env.BASALT_CONFIG,port:process.env.BASALT_ATTACH_PORT};process.env.BASALT_CONFIG=config;process.env.BASALT_ATTACH_PORT='18509';
 const controller=createNativeControl({
  directory:join(dir,'data'),modelsDirectory:()=>dir,
  fetcher:fetcher??(async()=>new Response(JSON.stringify(invalid?{}:{engine:{model:alias,max_context:32768,version:'0.9.0'},live:{state:'idle',slots:{active:0}},requests:[]}))),
  hardwareProbe:()=>[{index:0,vram_gb:8}]
 });
 t.after(async()=>{await controller.close();for(const [name,value] of Object.entries({BASALT_CONFIG:old.config,BASALT_ATTACH_PORT:old.port})){if(value===undefined)delete process.env[name];else process.env[name]=value;}assert.ok(dir.startsWith(join(tmpdir(),'basalt-adapter-')));rmSync(dir,{recursive:true,force:true});});
 return {controller,dir};
}
test('an existing model is adopted with its real context and keys stay out of public state',async t=>{
 const {controller}=await rig(t);const s=await controller.refresh();assert.equal(s.instances.length,1);assert.equal(s.instances[0].context,32768);assert.equal(s.instances[0].external,true);assert.equal('key' in s.instances[0],false);assert.equal(controller.resolveInstance('test-model').model,model.id);
});
test('a different model on a known port is not adopted',async t=>{
 const {controller}=await rig(t,{alias:'other-model'});const s=await controller.refresh();assert.equal(s.instances.length,0);assert.throws(()=>controller.resolveInstance(),/加载/);
});
test('an incompatible Basalt GPU branch is rejected before unloading a working model',async t=>{
 const {controller}=await rig(t);const before=(await controller.refresh()).instances[0];
 const job=controller.operation('load',{model:model.id,engine:'amperite',vision:'no'});
 for(let n=0;n<100&&controller.state().jobs.find(j=>j.id===job.id)?.state==='running';n++)await new Promise(r=>setTimeout(r,5));
 const outcome=controller.state().jobs.find(j=>j.id===job.id);
 assert.equal(outcome.state,'error');assert.match(outcome.error,/sm_86|显卡/);
 assert.equal(controller.state().instances[0]?.id,before.id);
 assert.equal(controller.state().instances[0]?.status,'ready');
});
test('a non-engine metrics response is not adopted',async t=>{
 const {controller}=await rig(t,{invalid:true});assert.equal((await controller.refresh()).instances.length,0);
});
test('Basalt slot telemetry exposes each slot and its measured prefill counter',async t=>{
 const {controller}=await rig(t,{fetcher:async url=>url.endsWith('/slots')?new Response(JSON.stringify([{id:0,state:'prefill',is_processing:true,prompt_tokens:1000,prefill_done:400,reused:200,generated:0},{id:1,state:'decoding',is_processing:true,prompt_tokens:700,prefill_done:700,reused:650,generated:12,tok_s:24}])):new Response(JSON.stringify({engine:{model:'test-model',max_context:32768,version:'0.9.0'},live:{state:'reading',slots:{active:2,total:2,queue_depth:1}},requests:[]}))});
 await controller.refresh();await controller.poll();const live=controller.state().instances[0].metrics.live;
 assert.deepEqual(live.slot_details.map(slot=>[slot.id,slot.state,slot.prefill_done]),[[0,'prefill',400],[1,'decoding',700]]);
 assert.equal(live.prompt_read,400);assert.equal(live.prompt_total,1000);
});
test('unloading an adopted model uses its server API without terminating its owner',async t=>{
 const {controller}=await rig(t);const s=await controller.refresh();await controller.unload(s.instances[0].id);assert.equal(controller.state().instances.length,0);
});
test('unload publishes its busy state immediately and removes the instance after the server confirms',async t=>{
 let hold=false,release;const {controller}=await rig(t,{fetcher:async(url)=>{if(hold&&url.endsWith('/unload'))await new Promise(resolve=>release=resolve);return url.endsWith('/unload')?new Response('{}'):new Response(JSON.stringify({engine:{model:'test-model',max_context:32768,version:'0.9.0'},live:{state:'idle',slots:{active:0}},requests:[]}));}});
 const instance=(await controller.refresh()).instances[0];hold=true;const unloading=controller.unload(instance.id);await new Promise(resolve=>setImmediate(resolve));assert.equal(controller.state().instances[0].status,'unloading');await assert.rejects(controller.unload(instance.id),/正在卸载/);release();await unloading;assert.equal(controller.state().instances.length,0);
});
test('a rejected unload restores the model state and reports the server error',async t=>{
 let fail=false;const {controller}=await rig(t,{fetcher:async(url)=>url.endsWith('/unload')&&fail?new Response('{}',{status:503}):new Response(JSON.stringify({engine:{model:'test-model',max_context:32768,version:'0.9.0'},live:{state:'idle',slots:{active:0}},requests:[]}))});
 const instance=(await controller.refresh()).instances[0];fail=true;await assert.rejects(controller.unload(instance.id),/不能卸载模型 \(503\)/);assert.equal(controller.state().instances[0].status,'ready');
});
test('invalid settings leave every saved value unchanged',async t=>{
 const {controller,dir}=await rig(t);await controller.refresh();const file=join(dir,'data','basalt-models.json');const before=controller.settings(model.id);
 assert.throws(()=>controller.save(model.id,{values:{max_context:1,parallel:999}}),/范围/);assert.deepEqual(controller.settings(model.id),before);
 controller.save(model.id,{values:{max_context:65536,parallel:2}});assert.equal(JSON.parse(readFileSync(file,'utf8')).models[0].max_context,65536);
});
test('a saved model port is validated before writing',async t=>{
 const {controller}=await rig(t);await controller.refresh();assert.throws(()=>controller.saveModelPort(65536),/端口/);assert.equal(controller.modelPort().port,null);controller.saveModelPort(18520);assert.equal(controller.modelPort().port,18520);
});
test('RAM reserve rejects invalid input before changing saved preferences',async t=>{
 const {controller}=await rig(t);await controller.refresh();
 for(const value of [-1,1025,NaN,'4'])assert.throws(()=>controller.saveRamReserve(value),/预留内存/);
 assert.equal(controller.ramReserve().gib,null);assert.equal(controller.saveRamReserve(2.5).gib,2.5);
});
test('load options in values become real Basalt command arguments',()=>{
 const args=buildBasaltArgs(model,{values:{spec:3,resident_budget_gib:4,effort:'low',vram_reserve_mib:768}},49360);
 for(const [flag,value] of [['--spec','3'],['--resident-budget-gib','4'],['--reasoning-effort','low'],['--vram-reserve-mib','768']])assert.equal(args[args.indexOf(flag)+1],value);
});
test('known containers without a complete drafter override stale saved and tuned speculation',()=>{
 const args=buildBasaltArgs({...model,architecture:'qwen4exp',draftModes:[],spec:8,autotune:{basalt:{values:{spec:16,drafting:'mtp'}}}},{values:{spec:4}},49360);
 assert.equal(args[args.indexOf('--spec')+1],'0');
 assert.ok(!args.includes('--drafter'));
 assert.equal(args[args.indexOf('--prefill')+1],'auto');
});
test('matching embedded MTP is enabled, while an unavailable requested drafter is disabled',()=>{
 for(const [drafting,want] of [['auto','8'],['mtp','8'],['dmtp','0'],['off','0']]){
  const args=buildBasaltArgs({...model,architecture:'qwen4exp',draftModes:['mtp']},{values:{drafting}},49360);
  assert.equal(args[args.indexOf('--spec')+1],want);
 }
});
test('Basalt launch keeps two conversation slots and bounded RAM and disk parking enabled',()=>{
 const args=buildBasaltArgs({...model,max_running:2,vision_mode:'cpu',conversation_cache_dir:'F:\\balast\\work\\conversation-cache\\test'}, {},49360);
 for(const [flag,value] of [['--max-running','2'],['--vision','cpu'],['--conversation-cache-mib','2048'],['--conversation-cache-slots','6'],['--conversation-cache-min-free-mib','2560'],['--conversation-cache-disk-mib','16384'],['--conversation-cache-disk-min-tokens','8192'],['--conversation-cache-dir','F:\\balast\\work\\conversation-cache\\test']])assert.equal(args[args.indexOf(flag)+1],value);
});
test('a high custom port loads and successful model options persist with readable logs',async t=>{
 const {controller,dir}=await rig(t);await controller.refresh();await controller.unload(controller.state().instances[0].id);
 const config=join(dir,'config.json'), legacy=JSON.parse(readFileSync(config,'utf8'));legacy.models[0].drafting_default=false;writeFileSync(config,JSON.stringify(legacy));
 const server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 await controller.close();let spawned=false,actualArgs,mockChild;
 const loaded=createNativeControl({directory:join(dir,'load'),fetcher:async()=>{if(!spawned)throw new Error('not started');return new Response(JSON.stringify({engine:{model:'test-model',max_context:65536,version:'0.9.0'},live:{state:'idle'},requests:[]}));},spawnProcess:(_file,args)=>{actualArgs=args;spawned=true;mockChild=new EventEmitter();mockChild.exitCode=null;return mockChild;}});
 t.after(()=>{if(mockChild)mockChild.exitCode=0;return loaded.close()});await loaded.refresh();loaded.saveModelPort(port);
 const job=loaded.operation('install',{customModelId:model.id,model:'unlisted-alias',context:65536,values:{spec:3,q4_mtp:'on'}});
 for(let n=0;n<100&&loaded.state().jobs[0].state==='running';n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(loaded.state().jobs[0].state,'done',loaded.state().jobs[0].error);
 assert.equal(actualArgs[actualArgs.indexOf('--port')+1],String(port));
 const saved=JSON.parse(readFileSync(join(dir,'load','basalt-models.json'),'utf8'));assert.equal(saved.models[0].max_context,65536);assert.equal(saved.models[0].spec,3);assert.equal(saved.models[0].drafting_default,true);assert.equal(actualArgs[actualArgs.indexOf('--spec')+1],'3');
 const instance=loaded.state().instances[0];writeFileSync(join(dir,'load',`${instance.id}.log`),'engine ready\n');assert.equal(loaded.logs().at(-1).line,'engine ready');
});
test('catalog uses a recognized Qwen4 capability key while keeping the real display name and API alias',async t=>{
 const {controller}=await rig(t);const state=await controller.refresh(),size=state.catalog.families[0].sizes[0];
 assert.equal(size.model,'Balanced');assert.equal(size.displayName,model.name);assert.equal(size.custom,true);assert.equal(state.instances[0].apiModelId,model.alias);
});



