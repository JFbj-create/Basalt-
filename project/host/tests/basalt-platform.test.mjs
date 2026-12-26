import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { modelFileRole, listModelCandidates, inspectBasaltModel } from '../server/basalt-model-files.mjs';
import { recommendEngine, buildEngineArgs, createEngineManager, validateEngineConfig, engineDefinition, ENGINE_DEFINITIONS } from '../server/basalt-engines.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { createModelMarket } from '../server/basalt-market.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';
const root = t => { const d = mkdtempSync(join(tmpdir(), 'basalt-platform-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const response = d => new Response(JSON.stringify(d), { headers: { 'content-type': 'application/json' } });

test('model roles separate main models from PLE, MTP, vision and continuation shards', t => {
  const d = root(t); const expected = { 'Qwen4-Q4_K_M.gguf': 'model', 'trunk40-Q4_K_M.gguf': 'model', 'Qwen4-engram-BF16.gguf': 'ple', 'model-PLE-Q8.gguf': 'ple', 'mtp-Qwen.gguf': 'mtp', 'Qwen-MTP.gguf': 'mtp', 'mmproj-Qwen.gguf': 'mmproj', 'adapter-lora.gguf': 'adapter', 'model-00002-of-00003.gguf': 'shard', 'model-00001-of-00003.gguf': 'model' };
  for (const [name, role] of Object.entries(expected)) { assert.equal(modelFileRole(name), role, name); writeFileSync(join(d, name), 'fixture'); }
  assert.equal(listModelCandidates(d).filter(f => f.role === 'model').length, 3);
});
test('a Strata package is recognized with its own header and assigned to Strata', t => {
  const d = root(t), file = join(d, 'Model.strata'), data = Buffer.alloc(64); Buffer.from([83,84,82,65,84,65,0,1]).copy(data); writeFileSync(file, data);
  const model = inspectBasaltModel(file); assert.equal(model.format, 'strata'); assert.equal(model.recommendedEngine, 'strata'); assert.deepEqual(readFileSync(file), data);
});
test('format recommendations and explicit engine arguments preserve paths and CPU selection', () => {
  assert.equal(recommendEngine('gguf', 'basalt'), 'llama.cpp'); assert.equal(recommendEngine('strata', 'llama.cpp'), 'strata'); assert.equal(recommendEngine('gguf', 'koboldcpp'), 'koboldcpp'); assert.equal(recommendEngine('basalt', 'ollama'), 'basalt');
  const m = { path: 'D:/my models/model.gguf', alias: 'test', max_context: 4096, companions: { mmproj: 'D:/my models/mmproj.gguf' } };
  const args = buildEngineArgs('llama.cpp', m, { vision: 'yes', gpuLayers: 0 }, 18510, { threads: 4 }); assert.equal(args[args.indexOf('--model') + 1], m.path); assert.equal(args[args.indexOf('--n-gpu-layers') + 1], '0'); assert.ok(args.includes('--mmproj')); assert.ok(args.includes('--jinja'));
  const kobold = buildEngineArgs('koboldcpp', m, { vision: 'no' }, 18511); assert.ok(kobold.includes('--contextsize')); assert.ok(!kobold.includes('--mmproj'));
});
test('engine config rejects remote endpoints, invalid paths and invalid GPU counts', () => {
  const def = engineDefinition('ollama'); assert.throws(() => validateEngineConfig({ endpoint: 'https://example.com' }, def), /本机/); assert.throws(() => validateEngineConfig({ endpoint: 'http://127.0.0.1:11434/path' }, def), /本机/); assert.throws(() => validateEngineConfig({ executable: 'relative.exe' }, def), /EXE/); assert.throws(() => validateEngineConfig({ gpuLayers: -1 }, def), /范围/); assert.equal(validateEngineConfig({ endpoint: 'http://127.0.0.1:11434' }, def).endpoint, 'http://127.0.0.1:11434');
});
test('llama release selection follows b build tags and never selects an unrelated semver release', async t => {
  const d = root(t); const manager = createEngineManager({ directory: d, bundledRoot: join(d, 'none'), fetcher: async () => response([{ tag_name: 'v1.2.0', assets: [] }, { tag_name: 'b100', assets: [{ name: 'llama-b100-bin-win-cpu-x64.zip', digest: 'sha256:' + 'a'.repeat(64), size: 10, browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b100/llama-b100-bin-win-cpu-x64.zip' }] }]) });
  t.after(() => manager.close()); const check = await manager.check('llama.cpp'); assert.equal(check.version, 'b100'); assert.match(check.downloadUrl, /gh-proxy/); manager.setDefault('ollama'); assert.equal(manager.state().defaultEngine, 'ollama');
});

test('one update check visits the client and visible engines, hiding uninstalled optional engines',async t=>{
 const d=root(t),urls=[];
 const control=createNativeControl({directory:join(d,'updates'),fetcher:async url=>{urls.push(url);return response([]);}});t.after(()=>control.close());await control.refresh();
 const result=await control.checkUpdates();
 const visible=control.engineManager.state().engines;
 assert.deepEqual(result.engines.map(e=>e.id).sort(),visible.map(e=>e.id).sort());
 for(const repo of ['JFbj-create/Basalt-',...visible.map(e=>engineDefinition(e.id).repo)])assert.ok(urls.some(url=>url.includes('/repos/'+repo+'/releases')),repo);
 assert.equal(result.strata.status,'no-releases');
});
test('deleted model files cannot report ready, cannot auto-load and remain removable', async t => {
  const d = root(t), file = join(d, 'model.gguf'), config = join(d, 'config.json'); ggufFixture(file); writeFileSync(config, JSON.stringify({ models: [] })); const before = process.env.BASALT_CONFIG; process.env.BASALT_CONFIG = config;
  const control = createNativeControl({ directory: join(d, 'data'), fetcher: async () => { throw new Error('offline'); } }); t.after(async () => { await control.close(); if (before === undefined) delete process.env.BASALT_CONFIG; else process.env.BASALT_CONFIG = before; }); await control.refresh(); const model = control.importModel(file); control.saveAutoLoad(true); rmSync(file);
  assert.equal(control.models()[0].ready, false); assert.equal(control.state().installed.models[0].ready, false); assert.ok(control.state().installed.models[0].missing_files.includes(file)); assert.equal(control.state().catalog.families[0].sizes[0].installed, false);
  control.operation('load', { model: model.id }); for (let i = 0; i < 50 && control.state().jobs.at(-1).state === 'running'; i++) await new Promise(r => setTimeout(r, 10)); assert.match(control.state().jobs.at(-1).error, /删除/);
});
test('market categories and ModelScope search come from live-shaped provider data', async t => {
  const d = root(t), urls = [];
  const market = createModelMarket({ directory: join(d, 'market'), modelDirectory: () => d, fetcher: async (url, options) => { urls.push({ url, options }); if (url.includes('/tasks?')) return response({ Code: 200, Data: { Domains: [{ ChineseName: '文本', Tasks: [{ Name: 'text-generation', ChineseName: '文本生成' }] }] } }); return response({ Code: 200, Data: { Model: { Models: [{ Path: 'Qwen', Name: 'Qwen3-GGUF', Tasks: [{ Name: 'text-generation' }], Tags: ['gguf'] }], TotalCount: 1 } } }); } }); t.after(() => market.close());
  const categories = await market.categories('modelscope'); assert.equal(categories.items[0].id, 'text-generation'); const result = await market.search({ provider: 'modelscope', query: 'Qwen', category: 'text-generation' }); assert.equal(result.items[0].id, 'Qwen/Qwen3-GGUF'); assert.equal(result.items[0].task, 'text-generation'); const body = JSON.parse(urls.at(-1).options.body); assert.equal(body.Name, 'Qwen'); assert.equal(body.SortBy, 'Default'); assert.equal(body.Criterion[0].values[0], 'text-generation');
});
test('market blocks malformed repositories, traversal paths and downloads lacking official digests', async t => {
  const d = root(t), market = createModelMarket({ directory: join(d, 'm'), modelDirectory: () => d, fetcher: async () => response({ sha: 'a'.repeat(40), siblings: [{ rfilename: 'model.gguf', size: 100 }] }) }); t.after(() => market.close());
  await assert.rejects(market.files('huggingface', '../private'), /仓库/); await assert.rejects(market.download({ provider: 'huggingface', repo: 'user/repo', files: ['../escape.gguf'] }), /路径/); await assert.rejects(market.download({ provider: 'huggingface', repo: 'user/repo', files: ['model.gguf'] }), /SHA-256/);
});

test('Hugging Face pagination follows provider cursors and never sends unsupported skip offsets', async t => {
  const d = root(t), urls = [];
  const market = createModelMarket({ directory: d, modelDirectory: () => d, fetcher: async url => {
    urls.push(url); const second = new URL(url).searchParams.has('cursor');
    return new Response(JSON.stringify([{ id: second ? 'owner/second' : 'owner/first' }]), { headers: { 'content-type': 'application/json', ...(!second ? { link: '<https://huggingface.co/api/models?limit=24&cursor=site-token>; rel="next"' } : {}) } });
  } }); t.after(() => market.close());
  assert.equal((await market.search({ query: 'test' })).hasMore, true);
  const next = await market.search({ query: 'test', page: 2 }); assert.equal(next.items[0].id, 'owner/second'); assert.equal(next.hasMore, false);
  assert.match(urls[1], /hf-mirror\.com.*cursor=site-token/); assert.ok(urls.every(url => !url.includes('skip=')));
  await assert.rejects(market.search({ query: 'new query', page: 2 }), /重新搜索/);
});

async function engineRig(t, fetcher, spawnProcess, runCommand) {
  const d = root(t), modelPath = join(d, 'model.gguf'), executable = join(d, 'mock-engine.exe'), config = join(d, 'config.json');
  ggufFixture(modelPath); writeFileSync(executable, 'mock executable'); writeFileSync(config, '{"models":[]}');
  const previous = process.env.BASALT_CONFIG; process.env.BASALT_CONFIG = config;
  const control = createNativeControl({ directory: join(d, 'data'), fetcher, spawnProcess, runCommand });
  t.after(async () => { await control.close(); if (previous === undefined) delete process.env.BASALT_CONFIG; else process.env.BASALT_CONFIG = previous; });
  await control.refresh(); const model = control.importModel(modelPath);
  return { control, model, executable };
}
async function settleJob(control) {
  for (let n = 0; n < 200 && control.state().jobs.at(-1).state === 'running'; n++) await new Promise(r => setTimeout(r, 10));
  return control.state().jobs.at(-1);
}
test('Ollama imports and warms a GGUF through its configured service and unloads only its model', async t => {
  const calls = [], commands = []; let apiId;
  const { control, model, executable } = await engineRig(t, async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/metrics')) throw new Error('no legacy engine');
    if (url.endsWith('/api/ps')) return response({ models: [{ name: apiId + ':latest' }] });
    return response({ version: 'test' });
  }, () => { throw new Error('must preserve existing service'); }, async (program, args, options) => { commands.push({ program, args, options }); apiId = args[1]; return { stdout: '' }; });
  control.engineManager.save('ollama', { executable, mode: 'service', endpoint: 'http://127.0.0.1:11435' });
  control.operation('load', { model: model.id, engine: 'ollama', vision: 'no', context: 2048, gpuLayers: 0 });
  const job = await settleJob(control); assert.equal(job.state, 'done', job.error);
  assert.equal(commands[0].args[0], 'create'); assert.equal(commands[0].options.env.OLLAMA_HOST, 'http://127.0.0.1:11435');
  assert.match(readFileSync(commands[0].args.at(-1), 'utf8'), /PARAMETER num_ctx 2048/);
  const warm = calls.find(c => c.url.endsWith('/api/generate')); assert.equal(JSON.parse(warm.options.body).options.num_gpu, 0);
  const instance = control.state().instances[0]; assert.equal(instance.external, true); assert.equal(instance.baseUrl, 'http://127.0.0.1:11435');
  await control.unload(instance.id); assert.equal(control.state().instances.length, 0); assert.equal(JSON.parse(calls.at(-1).options.body).keep_alive, 0);
});
test('KoboldCpp launches the chosen GGUF with CPU options and waits for an actual model response', async t => {
  let started = false, args, child;
  const { control, model, executable } = await engineRig(t, async url => {
    if (!started || !url.endsWith('/v1/models')) throw new Error('not ready'); return response({ data: [{ id: 'local-model' }] });
  }, (_program, argv) => { args = argv; started = true; child = new EventEmitter(); child.exitCode = null; return child; });
  t.after(() => { if (child) child.exitCode = 0; });
  control.engineManager.save('koboldcpp', { executable });
  control.operation('load', { model: model.id, engine: 'koboldcpp', context: 2048, vision: 'no', gpuLayers: 0 });
  const job = await settleJob(control); assert.equal(job.state, 'done', job.error); assert.equal(control.state().instances[0].status, 'ready');
  assert.equal(args[args.indexOf('--model') + 1], model.path); assert.equal(args[args.indexOf('--gpulayers') + 1], '0'); child.exitCode = 0;
  await control.unload(control.state().instances[0].id); assert.equal(control.state().instances.length, 0);
});

test('Strata readiness and polling retain native prefill, speeds, sensors and request history', async t => {
  let started=false,child,state='reading';
  const {control,model,executable}=await engineRig(t,async url=>{
    if(!started)throw new Error('not started');
    if(url.endsWith('/v1/models'))return response({data:[{id:'native-strata'}]});
    if(url.endsWith('/metrics'))return response({engine:{version:'0.1.77',max_context:32768},live:{state,prompt_read:256,prompt_total:1024,tok_s:22,prefill_tok_s_mean:109},hardware:{cpu:20,ram_used:1234,disk_read_mb:50},requests:[{time:10,decode_tok_s:22,prompt_ms:1000,prompt_tokens:109,reused:0}]});
    throw new Error('unexpected URL '+url);
  },()=>{started=true;child=new EventEmitter();child.exitCode=null;return child;});
  t.after(()=>{if(child)child.exitCode=0;});
  writeFileSync(join(executable,'..','engine-component.json'),JSON.stringify({id:'strata-engine'}));
  control.engineManager.save('strata',{executable});
  control.operation('load',{model:model.id,engine:'strata',context:32768,vision:'no'});
  const job=await settleJob(control);assert.equal(job.state,'done',job.error);
  let instance=control.state().instances[0];assert.equal(instance.phase,'reading');assert.equal(instance.metrics.live.prompt_read,256);assert.equal(instance.metrics.requests[0].decode_tok_s,22);assert.equal(instance.metrics.hardware.cpu,20);
  state='generating';await control.poll();instance=control.state().instances[0];assert.equal(instance.phase,'generating');assert.equal(instance.metrics.live.prefill_tok_s_mean,109);
  child.exitCode=0;
});

test('market downloads use the chosen folder and the formal Hugging Face download URL', async t => {
  const d=root(t),payload=Buffer.from('GGUF fixture'),digest=createHash('sha256').update(payload).digest('hex'),urls=[];
  const market=createModelMarket({directory:join(d,'market'),modelDirectory:()=>join(d,'default'),fetcher:async url=>{
    urls.push(url);return url.includes('/api/models/')?response({sha:'a'.repeat(40),siblings:[{rfilename:'model.gguf',lfs:{size:payload.length,sha256:digest}}]}):new Response(payload);
  }});t.after(()=>market.close());
  const custom=join(d,'chosen'),task=await market.download({provider:'huggingface',repo:'owner/model',files:['model.gguf'],directory:custom});
  for(let n=0;n<100&&market.list()[0].state==='running';n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(market.list()[0].state,'done',market.list()[0].message);assert.equal(task.path,join(custom,'model'));
  assert.ok(existsSync(join(task.path,'model.gguf')));assert.ok(urls.some(url=>url.includes('/resolve/'+ 'a'.repeat(40) + '/model.gguf?download=true')));
  await assert.rejects(market.download({provider:'huggingface',repo:'owner/model',files:['model.gguf'],directory:'relative-path'}),/完整路径/);
});
test('a corrupt market download fails checksum validation and leaves no usable model file', async t => {
  const d = root(t), market = createModelMarket({ directory: join(d, 'market'), modelDirectory: () => join(d, 'models'), fetcher: async url => url.includes('/api/models/') ? response({ sha: 'b'.repeat(40), siblings: [{ rfilename: 'model.gguf', lfs: { size: 4, sha256: 'a'.repeat(64) } }] }) : new Response('GGUF') }); t.after(() => market.close());
  const task = await market.download({ provider: 'huggingface', repo: 'owner/model', files: ['model.gguf'] });
  for (let i = 0; i < 200 && market.list()[0].state === 'running'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(market.list()[0].state, 'error'); assert.match(market.list()[0].message, /校验失败/); assert.equal(existsSync(join(task.path, 'model.gguf')), false);
});
