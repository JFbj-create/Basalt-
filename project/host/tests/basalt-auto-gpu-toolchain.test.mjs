import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { buildEngineArgs, createEngineManager, engineDefinition, validateEngineConfig, describeEngineError } from '../server/basalt-engines.mjs';
import { configureToolchain, bundledToolServers } from '../server/basalt-toolchain.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';
import { agentEnvironment } from '../server/agent/harness-runtime.mjs';
import { inspectBasaltModel } from '../server/basalt-model-files.mjs';
import { radianceLauncher } from '../server/basalt-engines.mjs';
function fixture(t) { const d=mkdtempSync(join(tmpdir(),'basalt-auto-')); t.after(()=>rmSync(d,{recursive:true,force:true})); return d; }
function file(path) { mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,'fixture');return path; }

test('automatic GPU mode reaches llama.cpp without forcing CPU or an unbounded layer count',()=>{
 const model={path:'model.gguf',alias:'test',max_context:8192};
 const args=buildEngineArgs('llama.cpp',model,{},18500);
 assert.equal(args[args.indexOf('--n-gpu-layers')+1],'auto');
 assert.equal(buildEngineArgs('llama.cpp',model,{gpuLayers:0},18500)[args.indexOf('--n-gpu-layers')+1],'0');
 assert.equal(validateEngineConfig({gpuLayers:'auto'},engineDefinition('ollama')).gpuLayers,'auto');
 assert.throws(()=>validateEngineConfig({gpuLayers:'invalid'},engineDefinition('ollama')),/范围/);
});
test('automatic backend chooses bundled CUDA and preserves an explicit CPU choice',t=>{
 const d=fixture(t),bundled=join(d,'bundled');const cpu=file(join(bundled,'llama.cpp','llama-server.exe'));const cuda=file(join(bundled,'llama.cpp','cuda13','llama-server.exe'));
 const manager=createEngineManager({directory:join(d,'profile'),bundledRoot:bundled,hardwareProbe:()=>[{index:0,name:'NVIDIA RTX',vendor:'nvidia'}]});t.after(()=>manager.close());
 assert.equal(manager.executable('llama.cpp'),cuda);assert.equal(manager.config('ollama').mode,'managed');assert.equal(manager.config('ollama').gpuLayers,'auto');
 manager.save('llama.cpp',{backend:'cpu'});assert.equal(manager.executable('llama.cpp'),cpu);
});
test('private tools and compilers resolve under the installation root without changing the machine PATH',t=>{
 const d=fixture(t),env={PATH:'existing'};
 for(const name of ['python/3.11/python.exe','powershell/7.6.6/pwsh.exe','rust/toolchain/bin/cargo.exe','cuda/12.8.1/bin/nvcc.exe','cuda/13.5.1/bin/nvcc.exe','sculta/sculta-mcp.exe','msvc-buildtools/Common7/Tools/VsDevCmd.bat'])file(join(d,...name.split('/')));
 let command;const result=configureToolchain({root:d,env,platform:'win32',run:(program,args,options)=>{command={program,args,options};return 'INCLUDE=private-includes\nLIB=private-libs\nPATH=compiler-path';}});
 assert.equal(result.python,join(d,'python','3.11','python.exe'));assert.equal(env.STRATA_PYTHON,result.python);
 assert.equal(env.CUDA_PATH,join(d,'cuda','13.5.1'));assert.equal(env.CUDA_PATH_V12_8,join(d,'cuda','12.8.1'));assert.equal(env.CARGO_HOME,join(d,'rust','cargo'));
 assert.equal(env.INCLUDE,'private-includes');assert.ok(env.PATH.split(delimiter).includes('compiler-path'));assert.equal(command.program,'cmd.exe');
 assert.equal(command.options.windowsVerbatimArguments,true,'cmd.exe must receive its own quoting for compiler paths containing spaces');
 assert.match(command.args.at(-1),/chcp 65001/,'development environment paths must retain Chinese characters');
 assert.equal(bundledToolServers(d)['basalt-sculta'].command,join(d,'sculta','sculta-mcp.exe'));
});
test('Ollama automatic warmup omits num_gpu and keeps auto in persisted model settings',async t=>{
 const d=fixture(t),modelFile=join(d,'model.gguf'),exe=file(join(d,'ollama.exe')),legacy=join(d,'legacy.json');ggufFixture(modelFile);writeFileSync(legacy,'{"models":[]}');
 const previous=process.env.BASALT_CONFIG;process.env.BASALT_CONFIG=legacy;let warm,apiId;
 const control=createNativeControl({directory:join(d,'data'),fetcher:async(url,options={})=>{if(url.endsWith('/metrics'))throw Error('unused');if(url.endsWith('/api/generate'))warm=JSON.parse(options.body);return new Response(JSON.stringify(url.endsWith('/api/ps')?{models:[{name:apiId}]}:{version:'test'}));},runCommand:async(_program,args)=>{apiId=args[1];return {stdout:''};},spawnProcess:()=>new EventEmitter()});
 t.after(async()=>{await control.close();if(previous===undefined)delete process.env.BASALT_CONFIG;else process.env.BASALT_CONFIG=previous;});
 await control.refresh();const model=control.importModel(modelFile);control.engineManager.save('ollama',{executable:exe,mode:'service'});control.saveModelEngine(model.id,{gpuLayers:'auto'});
 control.operation('load',{model:model.id,engine:'ollama',vision:'no'});
 for(let n=0;n<100&&control.state().jobs.at(-1).state==='running';n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(control.state().jobs.at(-1).state,'done',control.state().jobs.at(-1).error);assert.ok(!Object.hasOwn(warm.options,'num_gpu'));assert.equal(control.models()[0].gpuLayers,'auto');
});
test('network failures explain the failed connection while retaining offline use',()=>{assert.match(describeEngineError(new TypeError('fetch failed',{cause:{code:'ECONNRESET'}})),/内置.*离线/);});
test('the model shell inherits private SDK paths while ambient credentials stay filtered',()=>{
 const env=agentEnvironment({PATH:'private-bin',CARGO_HOME:'private-cargo',CUDA_PATH_V13_5:'private-cuda',INCLUDE:'private-include',LIB:'private-lib',BASALT_TOOLS_ROOT:'private-tools',SOME_API_KEY:'secret'});
 assert.equal(env.CARGO_HOME,'private-cargo');assert.equal(env.CUDA_PATH_V13_5,'private-cuda');assert.equal(env.INCLUDE,'private-include');assert.equal(env.LIB,'private-lib');assert.ok(!Object.hasOwn(env,'SOME_API_KEY'));
});
test('Radiance imports its real RAD1 header, rejects truncated containers and launches the official Windows selector',t=>{
 const d=fixture(t),model=join(d,'test.rad'),data=Buffer.alloc(4096);data.write('RAD1');data.writeUInt32LE(2,4);data.writeBigUInt64LE(4096n,8);data.writeBigUInt64LE(1n,16);data.writeBigUInt64LE(7n,24);data.writeBigUInt64LE(12n,32);data.writeBigUInt64LE(248n,56);data.writeBigUInt64LE(16n,64);data.writeBigUInt64LE(1n,96);data.writeBigUInt64LE(4096n,168);data.write('\0qwen4\0test\0q4\0',248);writeFileSync(model,data);
 assert.equal(inspectBasaltModel(model).format,'rad');assert.equal(inspectBasaltModel(model).architecture,'qwen4');assert.equal(inspectBasaltModel(model).recommendedEngine,'radiance');
 const exe=file(join(d,'bin','radiance.exe'));file(join(d,'serve.ps1'));
 const cpu=radianceLauncher({path:model},{port:18500},exe,[{vendor:'nvidia'}]);assert.ok(cpu.args.includes('-Cpu'));assert.ok(cpu.args.includes('-NoPrompt'));assert.ok(cpu.args.includes(model));
 assert.ok(!radianceLauncher({path:model},{port:18500},exe,[{vendor:'amd'}]).args.includes('-Cpu'));
 writeFileSync(model,data.subarray(0,1024));assert.throws(()=>inspectBasaltModel(model),/截断/);
});
test('existing tools selected by the installer remain available to models without duplicate installs',t=>{
 const d=fixture(t),root=join(d,'app','tools'),existing=join(d,'existing');mkdirSync(root,{recursive:true});
 const python=file(join(existing,'python.exe')),powershell=file(join(existing,'pwsh.exe')),sculta=file(join(existing,'sculta.exe'));file(join(existing,'sculta-mcp.exe'));
 writeFileSync(join(root,'installed-tools.json'),JSON.stringify({tools:[{id:'python',installed:true,path:python},{id:'powershell',installed:true,path:powershell},{id:'sculta',installed:true,path:sculta}]}));
 const env={PATH:'original'};const result=configureToolchain({root,env,platform:'linux'});
 assert.equal(result.python,python);assert.equal(env.BASALT_POWERSHELL,powershell);assert.equal(bundledToolServers(root)['basalt-sculta'].command,join(existing,'sculta-mcp.exe'));
});
