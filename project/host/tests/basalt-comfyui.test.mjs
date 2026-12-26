import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { createComfyManager } from '../server/basalt-comfyui.mjs';
import { parseWorkflow, workflowToPrompt, workflowWithPrompt, workflowSummary, createWorkflowRecord, builtInWorkflows } from '../server/basalt-comfy-workflows.mjs';
import { COMFY_MANIFEST, comfyReleaseAsset, rankComfyMirrors, validateSevenZipListing, installComfy, comfyInstalledRoot } from '../server/basalt-comfy-install.mjs';

const fixture=t=>{const d=mkdtempSync(join(tmpdir(),'basalt-comfy-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const schema=(required,more={})=>({input:{required},...more});
const info={
  Model:schema({unet_name:[['model.safetensors']]}),VAE:schema({vae_name:[['vae.safetensors']]}),Encoder:schema({clip_name:[['encoder.safetensors']]}),
  Text:schema({text:['STRING',{multiline:true}],clip:['CLIP']}),Sampler:schema({seed:['INT',{min:0,max:2**32}],steps:['INT',{min:1,max:100}],model:['MODEL'],positive:['CONDITIONING'],vae:['VAE']}),
  Save:schema({images:['IMAGE']}),
};
const prompt={
  '1':{class_type:'Model',inputs:{unet_name:'old'}},'2':{class_type:'VAE',inputs:{vae_name:'old'}},'3':{class_type:'Encoder',inputs:{clip_name:'old'}},
  '4':{class_type:'Text',inputs:{text:'画一只猫',clip:['3',0]}},'5':{class_type:'Sampler',inputs:{seed:1,steps:20,model:['1',0],positive:['4',0],vae:['2',0]}},'6':{class_type:'Save',inputs:{images:['5',0]}},
};
const graph={version:.4,nodes:[
  {id:1,type:'Model',widgets_values:['model.safetensors']},{id:2,type:'VAE',widgets_values:['vae.safetensors']},{id:3,type:'Encoder',widgets_values:['encoder.safetensors']},
  {id:4,type:'Text',widgets_values:['画一只猫'],inputs:[{name:'clip',link:1}]},
  {id:5,type:'Sampler',widgets_values:[1,'randomize',20],inputs:[{name:'model',link:2},{name:'positive',link:3},{name:'vae',link:4}]},
  {id:6,type:'Save',widgets_values:[],inputs:[{name:'images',link:5}]},
],links:[[1,3,0,4,0,'CLIP'],[2,1,0,5,0,'MODEL'],[3,4,0,5,1,'CONDITIONING'],[4,2,0,5,2,'VAE'],[5,5,0,6,0,'IMAGE']],extra:{author:'fixture',viewport:{x:1,y:2}}};

test('workflow import preserves full graph, supports API and rejects unrelated JSON',()=>{
  const record=createWorkflowRecord('我的工作流',JSON.stringify(graph));
  assert.deepEqual(record.document,graph);assert.deepEqual(parseWorkflow(record.document).graph.extra,graph.extra);
  assert.equal(workflowSummary(record).nodes,6);assert.equal(workflowSummary(record).kind,'image');
  assert.deepEqual(parseWorkflow({prompt,workflow:graph}).prompt,prompt);
  assert.throws(()=>parseWorkflow({foo:'bar'}),/节点/);assert.throws(()=>parseWorkflow('bad'),/JSON/);
});

test('ordinary ComfyUI graph converts links and seed controls without shifting widget values',()=>{
  const result=workflowToPrompt(graph,info);
  assert.deepEqual(result['4'].inputs,{text:'画一只猫',clip:['3',0]});
  assert.equal(result['5'].inputs.steps,20);assert.equal(result['5'].inputs.seed,1);
  assert.deepEqual(result['5'].inputs.model,['1',0]);assert.deepEqual(graph.nodes[4].widgets_values,[1,'randomize',20]);
});

test('saving simple parameters updates both executable prompt and editable graph while retaining metadata',()=>{
  const converted=workflowToPrompt(graph,info);converted['4'].inputs.text='夜晚的城市';converted['5'].inputs.steps=30;
  const result=workflowWithPrompt(graph,converted,info);
  assert.equal(result.workflow.nodes[3].widgets_values[0],'夜晚的城市');assert.deepEqual(result.workflow.nodes[4].widgets_values,[1,'randomize',30]);
  assert.deepEqual(result.workflow.extra,graph.extra);assert.equal(result.prompt['5'].inputs.steps,30);
  assert.equal(graph.nodes[3].widgets_values[0],'画一只猫');
});

test('custom widgets and missing nodes give actionable original-editor fallback',()=>{
  const extra=structuredClone(graph);extra.nodes[3].widgets_values.push('custom');
  assert.throws(()=>workflowToPrompt(extra,info),/原版编辑器/);
  assert.throws(()=>workflowToPrompt(graph,{...info,Text:undefined}),/缺少节点 Text/);
  const bypass=structuredClone(graph);bypass.nodes[0].mode=4;assert.throws(()=>workflowToPrompt(bypass,info),/旁路/);
});

async function rig(t){
  const d=fixture(t),calls=[],history={},queue={queue_running:[],queue_pending:[]};
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks);calls.push({path:url.pathname,raw});
    const json=value=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    if(url.pathname==='/system_stats')return json({system:{comfyui_version:'test'}});
    if(url.pathname==='/object_info')return json(info);
    if(url.pathname==='/prompt'){const input=JSON.parse(raw);calls.at(-1).body=input;const id='prompt-'+calls.length;queue.queue_pending.push([0,id]);return json({prompt_id:id,node_errors:{}});}
    if(url.pathname==='/queue'){if(req.method==='POST'){const input=JSON.parse(raw);queue.queue_pending=queue.queue_pending.filter(row=>!input.delete?.includes(row[1]));}return json(queue);}
    if(url.pathname.startsWith('/history/')){const id=url.pathname.split('/').at(-1);return json(history[id]?{[id]:history[id]}:{});}
    if(url.pathname==='/interrupt')return json({});
    if(url.pathname==='/upload/image')return json({name:'reference.png',subfolder:'',type:'input'});
    if(url.pathname==='/view'){res.writeHead(200,{'content-type':'image/png'});return res.end(Buffer.from('fixture-png'));}
    res.writeHead(404);res.end();
  });await new Promise(done=>server.listen(0,'127.0.0.1',done));
  t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done);}));
  const manager=createComfyManager({directory:join(d,'data'),installBase:join(d,'engine'),endpoint:`http://127.0.0.1:${server.address().port}`,startTimeoutMs:2000});t.after(()=>manager.close());
  for(const name of ['model.safetensors','vae.safetensors','encoder.safetensors'])writeFileSync(join(d,name),'weights-fixture');
  const pack=manager.savePack({path:join(d,'model.safetensors'),vae:join(d,'vae.safetensors'),textEncoders:[join(d,'encoder.safetensors')],modelKind:'diffusion'});
  const workflow=manager.saveWorkflow({name:'端到端工作流',document:graph});
  return {d,manager,pack,workflow,calls,history,queue};
}

test('three model assets are mandatory and missing files are rechecked before every start',async t=>{
  const {d,manager,pack}=await rig(t);
  assert.throws(()=>manager.savePack({path:pack.path,vae:pack.vae,textEncoders:[]}),/编码器/);
  assert.equal(manager.models()[0].ready,true);rmSync(pack.vae);assert.equal(manager.models()[0].ready,false);
  await assert.rejects(manager.start(pack.id,'http://127.0.0.1:8791'),/缺少/);
  assert.equal(manager.state().running,false);
  assert.throws(()=>manager.configure({port:80}),/端口/);
});

test('model path automatically discovers MiniMax-style VAE and text encoders', t=>{
  const d=fixture(t),root=join(d,'minimax'),modelDir=join(root,'diffusion_models'),vaeDir=join(root,'vae'),encoderDir=join(root,'text_encoders');
  mkdirSync(modelDir,{recursive:true});mkdirSync(vaeDir,{recursive:true});mkdirSync(encoderDir,{recursive:true});
  const model=join(modelDir,'minimax_h3_image_pruned_nvfp4.safetensors'),vae=join(vaeDir,'minimax_h3_image_vae_fp16.safetensors'),encoder=join(encoderDir,'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors');
  for(const file of [model,vae,encoder])writeFileSync(file,'weights');
  const manager=createComfyManager({directory:join(d,'data'),installBase:join(d,'engine')});t.after(()=>manager.close());
  const detected=manager.detect(model);
  assert.equal(detected.model,realpathSync(model));assert.equal(detected.vae,realpathSync(vae));assert.deepEqual(detected.textEncoders,[realpathSync(encoder)]);assert.deepEqual(detected.missing,[]);assert.equal(detected.confidence,'high');
  const pack=manager.savePack({path:model,modelKind:'diffusion'});assert.equal(pack.vae,realpathSync(vae));assert.deepEqual(pack.textEncoders,[realpathSync(encoder)]);
});

test('actual HTTP ComfyUI protocol: start, inspect, prompt, queue, history, outputs and image upload',async t=>{
  const {manager,pack,workflow,calls,history}=await rig(t);
  await manager.start(pack.id,'http://127.0.0.1:8791');assert.equal(manager.state().running,true);
  const inspection=await manager.inspectWorkflow({workflowId:workflow.id,packId:pack.id});assert.ok(inspection.fields.some(f=>f.name==='text'));
  const j=await manager.generate({workflowId:workflow.id,packId:pack.id,values:{'4:text':'写入的新提示词','5:steps':24}});
  const submission=calls.find(c=>c.path==='/prompt').body;
  assert.equal(submission.prompt['4'].inputs.text,'写入的新提示词');assert.equal(submission.prompt['5'].inputs.steps,24);
  assert.equal(submission.prompt['1'].inputs.unet_name,'model.safetensors');assert.equal(submission.prompt['2'].inputs.vae_name,'vae.safetensors');
  assert.equal(submission.prompt['3'].inputs.clip_name,'encoder.safetensors');assert.deepEqual(submission.extra_data.extra_pnginfo.workflow,graph);
  history[j.id]={status:{completed:true,status_str:'success'},outputs:{'6':{images:[{filename:'result.png',subfolder:'',type:'output'}]}}};
  await manager.pollJobs();const done=manager.state().jobs.find(x=>x.id===j.id);assert.equal(done.state,'done');assert.equal(done.outputs[0].filename,'result.png');
  assert.match(done.outputs[0].url,/\/outputs\/0$/);
  const uploaded=await manager.upload({data:'data:image/png;base64,aGVsbG8='});assert.equal(uploaded.name,'reference.png');
  assert.match(calls.find(c=>c.path==='/upload/image').raw.toString(),/Content-Disposition: form-data/i);
  await manager.stop();assert.equal(manager.state().running,false);
});

test('queued cancellation deletes only the selected prompt and never globally clears tasks',async t=>{
  const {manager,pack,workflow,calls}=await rig(t);await manager.start(pack.id,'http://127.0.0.1:8791');
  const j=await manager.generate({workflowId:workflow.id,packId:pack.id});await manager.cancel(j.id);
  const deletion=calls.filter(c=>c.path==='/queue'&&c.raw.length).map(c=>JSON.parse(c.raw)).at(-1);
  assert.deepEqual(deletion,{delete:[j.id]});assert.equal(manager.state().jobs[0].state,'cancelled');
});

test('model switching requires stopping first; record removal leaves model files untouched',async t=>{
  const {manager,pack,d}=await rig(t);await manager.start(pack.id,'http://127.0.0.1:8791');
  assert.throws(()=>manager.removePack(pack.id),/先停止/);
  writeFileSync(join(d,'another.safetensors'),'weights');const second=manager.savePack({path:join(d,'another.safetensors'),vae:pack.vae,textEncoders:pack.textEncoders});
  await assert.rejects(manager.start(second.id,'http://127.0.0.1:8791'),/停止/);await manager.stop();manager.removePack(pack.id);assert.ok(existsSync(pack.path));
});

test('API JSON and graph roundtrip persist across manager restart; built-in examples are read-only',async t=>{
  const {manager,d,workflow}=await rig(t);assert.deepEqual(manager.workflow(workflow.id).document,graph);
  assert.throws(()=>manager.deleteWorkflow('builtin-sd'),/不能删除/);
  manager.close();const reopened=createComfyManager({directory:join(d,'data'),installBase:join(d,'engine')});t.after(()=>reopened.close());
  assert.deepEqual(reopened.workflow(workflow.id).document,graph);assert.equal(reopened.models().length,1);
  assert.ok(builtInWorkflows().every(w=>{const p=parseWorkflow(w.document);return p.prompt||p.graph;}));
  assert.equal(workflowSummary(builtInWorkflows().find(w=>w.id==='builtin-wan21')).kind,'video');
});

test('mirror benchmarking validates ranged binary responses and ranks measured transfer speeds',async()=>{
  const results=await rankComfyMirrors('https://github.com/Comfy-Org/ComfyUI/releases/download/v1/a.7z',{fetcher:async(url)=>{
    if(url.startsWith('https://gh-proxy.com/'))return new Response('<html>error</html>',{status:200,headers:{'content-type':'text/html'}});
    if(!url.startsWith('https://gh-proxy.org/'))await new Promise(done=>setTimeout(done,25));
    return new Response(new Uint8Array(4096),{status:206,headers:{'content-range':'bytes 0-4095/10000','content-type':'application/octet-stream'}});
  }});
  assert.equal(results[0].source,'gh-proxy.org');assert.equal(results.at(-1).available,false);
});

test('release downloads require official repository and SHA-256; archives reject traversal and links',()=>{
  const a=COMFY_MANIFEST.assets['nvidia-cu126'];assert.match(a.sha256,/^[a-f0-9]{64}$/);assert.ok(a.size>1024**3);
  assert.throws(()=>comfyReleaseAsset({tag_name:'v1',assets:[{name:a.name,digest:'sha256:'+'a'.repeat(64),size:100,url:'https://evil.test'}]},'nvidia-cu126'),/摘要/);
  assert.equal(validateSevenZipListing('Path = ComfyUI_windows_portable\\ComfyUI\\main.py\nSize = 5\nAttributes = A\n','stage'),1);
  assert.throws(()=>validateSevenZipListing('Path = ..\\escape.py\nSize = 1\n','stage'),/不安全/);
  assert.throws(()=>validateSevenZipListing('Path = normal\nSize = 1\nSymbolic Link = C:\\outside\n','stage'),/链接/);
});

test('installer component is network-only and every optional component remains manually selected',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../../compact-components.json',import.meta.url),'utf8'));
  const component=manifest.components.find(c=>c.id==='comfyui');assert.ok(component);assert.equal(component.bundled,false);assert.deepEqual(component.assets,[]);
  assert.equal(component.kind,'comfy-online');assert.ok(manifest.components.every(c=>c.defaultSelected===false));
});

test('parameters outside node limits or invalid dropdowns fail before queueing a prompt',async t=>{
  const {manager,pack,workflow,calls}=await rig(t);await manager.start(pack.id,'http://127.0.0.1:8791');
  await assert.rejects(manager.generate({workflowId:workflow.id,packId:pack.id,values:{'5:steps':0}}),/数值范围/);
  await assert.rejects(manager.generate({workflowId:workflow.id,packId:pack.id,values:{'5:steps':NaN}}),/数值范围/);
  assert.equal(calls.filter(c=>c.path==='/prompt').length,0);
});

test('saved results remain accessible after engine stop and support video byte ranges',async t=>{
  const {manager,pack,workflow,history,d}=await rig(t);await manager.start(pack.id,'http://127.0.0.1:8791');
  const j=await manager.generate({workflowId:workflow.id,packId:pack.id});
  history[j.id]={status:{completed:true},outputs:{'6':{images:[{filename:'video.mp4',subfolder:'',type:'output'}]}}};
  await manager.pollJobs();const output=join(d,'data','comfy-output');mkdirSync(output,{recursive:true});writeFileSync(join(output,'video.mp4'),'0123456789');await manager.stop();
  const server=http.createServer((req,res)=>void manager.serveOutput(j.id,0,res,req).catch(e=>{res.writeHead(400);res.end(e.message);}));
  await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done);}));
  const response=await fetch(`http://127.0.0.1:${server.address().port}`,{headers:{range:'bytes=2-5'}});
  assert.equal(response.status,206);assert.equal(response.headers.get('content-range'),'bytes 2-5/10');assert.equal(response.headers.get('content-type'),'video/mp4');assert.equal(await response.text(),'2345');
});

test('failed install and invalid variant leave the existing version pointer unchanged',async t=>{
  const d=fixture(t),base=join(d,'engine'),oldRoot=join(base,'versions','old');mkdirSync(join(oldRoot,'ComfyUI'),{recursive:true});mkdirSync(join(oldRoot,'python_embeded'),{recursive:true});writeFileSync(join(oldRoot,'ComfyUI','main.py'),'# fixture');writeFileSync(join(oldRoot,'python_embeded','python.exe'),'fixture');
  writeFileSync(join(base,'current.json'),JSON.stringify({root:oldRoot,version:'v0.1.0'}));
  const original=readFileSync(join(base,'current.json'),'utf8');let attempts=0;
  await assert.rejects(installComfy({base,variant:'invalid'}),/规格/);
  await assert.rejects(installComfy({base,fetcher:async()=>new Response('bad',{status:503}),download:async()=>{attempts++;throw new Error('模拟断网');}}),/模拟断网/);
  assert.ok(attempts>0);assert.equal(readFileSync(join(base,'current.json'),'utf8'),original);assert.equal(comfyInstalledRoot(base),oldRoot);
});

test('WAN video example keeps all official nodes and retains template attribution',()=>{
  const video=builtInWorkflows().find(w=>w.id==='builtin-wan21');const types=video.document.nodes.map(n=>n.type);
  for(const type of ['UNETLoader','CLIPLoader','VAELoader','EmptyHunyuanLatentVideo','CreateVideo','SaveVideo'])assert.ok(types.includes(type),type);
  assert.equal(video.document.extra.basaltSource.repository,'Comfy-Org/workflow_templates');assert.ok(video.document.nodes.every(n=>n.title));
});
