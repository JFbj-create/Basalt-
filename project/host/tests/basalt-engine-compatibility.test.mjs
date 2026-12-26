import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { ggufFixture } from './helpers/local-gguf.mjs';
import { readGGUF } from '../server/gguf.mjs';
import { startPowerInfer, assertPowerInferModel } from '../server/basalt-powerinfer.mjs';
import { modelEngineCompatibility, preferredModelEngine } from '../server/basalt-engine-compatibility.mjs';
import { createEngineManager, ENGINE_DEFINITIONS } from '../server/basalt-engines.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { connectServiceEngine } from '../server/basalt-service-engine.mjs';

const fixture=t=>{const root=mkdtempSync(join(tmpdir(),'basalt-compatibility-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;};
test('Qwen4 PLE models are rejected by classic PowerInfer before any process or port is created',async t=>{
  const root=fixture(t),file=join(root,'qwen4.gguf');
  ggufFixture(file,{arch:'qwen4exp',tensorName:'blk.1.ple_key.weight'});
  const metadata=readGGUF(file);assert.equal(metadata.hasPleTensors,true);assert.deepEqual(metadata.tensorTypes,[0]);
  let spawned=false;
  await assert.rejects(startPowerInfer({executable:'not-needed.exe',model:file,spawnProcess:()=>{spawned=true;throw Error('must not run');}}),/不支持 qwen4exp/);
  assert.equal(spawned,false);
  const info={format:'gguf',architecture:'qwen4exp',strataConfig:{path:'prepared.json'}};
  assert.equal(modelEngineCompatibility(info,'powerinfer',ENGINE_DEFINITIONS).supported,false);
  assert.equal(preferredModelEngine(info,'powerinfer'),'strata');
});
test('classic supported tensors remain usable, while newer tensor formats and PLE are rejected',t=>{
  const root=fixture(t),file=join(root,'llama.gguf');ggufFixture(file,{arch:'llama'});
  assert.equal(assertPowerInferModel(file).metadata['general.architecture'],'llama');
  assert.equal(modelEngineCompatibility({format:'gguf',architecture:'llama',tensorTypes:[0,8]},'powerinfer',ENGINE_DEFINITIONS).supported,true);
  assert.equal(modelEngineCompatibility({format:'gguf',architecture:'llama',tensorTypes:[22]},'powerinfer',ENGINE_DEFINITIONS).supported,false);
  assert.equal(modelEngineCompatibility({format:'gguf',architecture:'llama',hasPleTensors:true},'powerinfer',ENGINE_DEFINITIONS).supported,false);
});
test('native control exposes incompatibility and prevents both saved selection and load from spawning',async t=>{
  const root=fixture(t),file=join(root,'qwen4.gguf');ggufFixture(file,{arch:'qwen4exp'});let spawned=false;
  const control=createNativeControl({directory:join(root,'profile'),fetcher:async()=>{throw Error('offline');},spawnProcess:()=>{spawned=true;throw Error('must not run');}});t.after(()=>control.close());await control.refresh();
  const model=control.importModel(file);
  assert.equal(control.models().find(m=>m.id===model.id).engineCompatibility.powerinfer.supported,false);
  assert.throws(()=>control.saveModelEngine(model.id,{engine:'powerinfer'}),/不支持 qwen4exp/);
  const job=control.operation('load',{model:model.id,engine:'powerinfer'});
  for(let i=0;i<100&&control.state().jobs.find(j=>j.id===job.id)?.state==='running';i++)await new Promise(r=>setTimeout(r,10));
  assert.match(control.state().jobs.find(j=>j.id===job.id).error,/不支持 qwen4exp/);assert.equal(spawned,false);
});
test('service availability is checked against a real local HTTP server, not a saved model ID',async t=>{
  const root=fixture(t),server=http.createServer((req,res)=>{assert.equal(req.url,'/v1/models');res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'qwen2'}]}));});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>server.close());
  const endpoint='http://127.0.0.1:'+server.address().port,manager=createEngineManager({directory:root});t.after(()=>manager.close());
  manager.save('zwaan',{endpoint,serviceModel:'qwen2'});
  assert.equal(manager.state().engines.find(e=>e.id==='zwaan').installed,false);
  await manager.probeService('zwaan');assert.equal(manager.state().engines.find(e=>e.id==='zwaan').installed,true);
  await new Promise(done=>server.close(done));await assert.rejects(manager.probeService('zwaan'));
  const row=manager.state().engines.find(e=>e.id==='zwaan');assert.equal(row.installed,false);assert.equal(row.serviceStatus.state,'offline');
  await assert.rejects(connectServiceEngine(row,{endpoint}),/未包含 Windows Zwaan.*Strata/);
});
