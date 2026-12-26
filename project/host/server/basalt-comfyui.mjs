import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, realpathSync, createReadStream } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { COMFY_MANIFEST, comfyInstalledRoot, installComfy } from './basalt-comfy-install.mjs';
import { latestRelease, compareVersions } from './basalt-updates.mjs';
import { builtInWorkflows, createWorkflowRecord, workflowSummary, workflowToPrompt, workflowWithPrompt, parseWorkflow, WORKFLOW_SOURCES } from './basalt-comfy-workflows.mjs';

const read = (p, fallback) => { try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; } };
const atomic = (p, value) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + '.tmp', JSON.stringify(value, null, 2)); renameSync(p + '.tmp', p); };
const filePath = value => {
  if (typeof value !== 'string' || !isAbsolute(value.trim()) || /[\x00-\x1f]/.test(value)) throw new Error('请填写模型文件的完整路径。');
  let p; try { p = realpathSync(value.trim().replace(/^"(.*)"$/, '$1')); } catch { throw new Error('文件不存在，请检查路径。'); }
  if (!statSync(p).isFile() || statSync(p).size < 1 || !/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(p)) throw new Error('请选择完整的模型权重文件（Safetensors、CKPT、GGUF 等）。');
  return p;
};
const COMFY_WEIGHT_EXT = /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i;
const cleanToken = value => String(value).toLowerCase().replace(/\.[^.]+$/, '').split(/[^a-z0-9]+/).filter(Boolean);
const uniquePaths = values => [...new Map(values.filter(Boolean).map(value => [resolve(value).toLowerCase(), value])).values()];
function scanComfyFiles(modelPath) {
  const modelDir = dirname(modelPath), roots = uniquePaths([modelDir, dirname(modelDir), dirname(dirname(modelDir))]);
  const files = new Map(), visited = new Set();
  function walk(directory, depth) {
    let real;
    try { real = realpathSync(directory); } catch { return; }
    const key = real.toLowerCase();
    if (visited.has(key) || depth < 0) return;
    visited.add(key);
    let entries;
    try { entries = readdirSync(real, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(real, entry.name);
      if (entry.isFile() && COMFY_WEIGHT_EXT.test(entry.name)) files.set(full.toLowerCase(), full);
      else if (entry.isDirectory() && depth > 0) walk(full, depth - 1);
    }
  }
  for (const root of roots) walk(root, 2);
  return [...files.values()].filter(path => path.toLowerCase() !== modelPath.toLowerCase());
}
function rankComfyAsset(modelPath, candidate, role) {
  const relative = candidate.toLowerCase().slice(dirname(modelPath).length), parts = relative.split(/[\\/]/);
  const name = basename(candidate).toLowerCase(), tokens = cleanToken(name);
  let score = 0;
  if (role === 'vae') {
    if (parts.some(part => ['vae', 'autoencoder'].includes(part))) score += 130;
    if (/vae|autoencoder|(^|[-_.])ae([-_.]|$)/i.test(name)) score += 90;
  } else {
    if (parts.some(part => ['text_encoders', 'text-encoders', 'clip'].includes(part))) score += 130;
    if (/text.?encoder|clip|t5|qwen|llama|gemma|mt5|umt5/i.test(name)) score += 75;
  }
  if (parts.includes('models')) score += 10;
  const modelTokens = cleanToken(basename(modelPath));
  score += modelTokens.filter(token => token.length > 2 && tokens.includes(token)).length * 12;
  return score;
}
function detectComfyAssets(inputPath) {
  const model = filePath(inputPath), scanned = scanComfyFiles(model);
  const rank = role => scanned.map(path => ({ path, score: rankComfyAsset(model, path, role) })).filter(item => item.score >= 80).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const vaeCandidates = rank('vae'), encoderCandidates = rank('text');
  const vae = vaeCandidates[0]?.score >= 80 ? vaeCandidates[0].path : null;
  const encoderTop = encoderCandidates[0]?.score || 0;
  const textEncoders = encoderCandidates.filter(item => item.score >= Math.max(80, encoderTop - 28)).slice(0, 4).map(item => item.path);
  return {
    model,
    vae,
    textEncoders,
    candidates: { vae: vaeCandidates.slice(0, 12), textEncoders: encoderCandidates.slice(0, 12) },
    missing: [...(!vae ? ['VAE'] : []), ...(!textEncoders.length ? ['文本编码器'] : [])],
    confidence: !vae || !textEncoders.length ? 'low' : vaeCandidates.length > 1 || encoderCandidates.length > textEncoders.length ? 'medium' : 'high',
  };
}
const modelName = (path, role) => `${role}-${createHash('sha256').update(resolve(path).toLowerCase()).digest('hex').slice(0,10)}-${basename(path)}`;
const live = child => !!child && child.exitCode == null && !child.killed;

export function createComfyManager({ directory, installBase, fetcher = fetch, spawnProcess = spawn, install = installComfy, now = Date.now, endpoint: testEndpoint, startTimeoutMs = 180000 } = {}) {
  mkdirSync(directory, { recursive: true });
  const base = installBase || join(process.env.BASALT_INSTALL_DIR || resolve(directory, '../../..'), 'engines', 'comfyui');
  const settingsFile = join(directory, 'comfyui.json'), workflowFile = join(directory, 'comfy-workflows.json'), historyFile = join(directory, 'comfy-history.json');
  let saved = { port: 8188, variant: 'nvidia-cu126', cpu: false, packs: [], ...read(settingsFile, {}) };
  let workflows = read(workflowFile, []), jobs = read(historyFile, []).map(j => ['queued','running'].includes(j.state) ? { ...j, state: 'interrupted', message: '客户端曾退出，可重新生成。' } : j);
  let child, socket, installAbort, installation = null, running = false, connecting = null, selectedPack = null, objectInfo = null, apiError = '', stopped = false;
  let logs = [], checked = null, polling = false, wsClientId = 'basalt-'+randomUUID();
  const endpoint = () => testEndpoint || `http://127.0.0.1:${saved.port}`;
  const persist = () => atomic(settingsFile, saved), saveJobs = () => atomic(historyFile, jobs.slice(-50));
  const log = line => { logs = [...logs, { at: new Date().toISOString(), line: String(line).slice(-2000) }].slice(-120); };
  async function request(path, options = {}, timeout = 12000) {
    const response = await fetcher(endpoint() + path, { ...options, signal: options.signal || AbortSignal.timeout(timeout) });
    if (!response.ok) {
      let body = ''; try { body = (await response.text()).slice(0,2500); } catch {}
      throw new Error(`ComfyUI 请求失败（${response.status}）${body}`);
    }
    return response.json();
  }
  const post = (path, body) => request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  function installed() { const pointer = read(join(base, 'current.json'), {}); return { root: comfyInstalledRoot(base), version: pointer.version || null }; }
  function models() {
    return saved.packs.map(p => {
      const required = [p.path, p.vae, ...(p.textEncoders || [])], missing = required.filter(f => !f || !existsSync(f));
      if (!p.textEncoders?.length) missing.push('文本编码器');
      return { ...p, format: extname(p.path).slice(1), engine: 'comfyui', max_context: 32768, file_bytes: existsSync(p.path) ? statSync(p.path).size : 0, ready: !missing.length, missing, changed: [], diffusion: true, alias: p.id };
    });
  }
  function state() {
    const i = installed();
    return { installed: !!i.root, version: i.version, root: i.root || base, endpoint: endpoint(), running, starting: !!connecting, managed: live(child), selectedPack, config: { port: saved.port, variant: saved.variant, cpu: saved.cpu }, installation, update: checked, logs, error: apiError,
      models: models(), workflows: [...builtInWorkflows(), ...workflows].map(workflowSummary), jobs: jobs.slice(-50).reverse(), sources: WORKFLOW_SOURCES };
  }
  function engineRow() {
    const s = state();
    return { id: 'comfyui', name: 'ComfyUI', repo: COMFY_MANIFEST.repository, formats: ['safetensors','ckpt','gguf'], summary: '画图与视频 · 工作流创作', description: '联网安装独立环境；启动前检查模型本体、VAE 和文本编码器。支持原版工作流与编辑器。', installed: s.installed, bundled: false, version: s.version, config: { executable: s.root, mode: 'managed', endpoint: s.endpoint, gpuLayers: 'auto' }, update: checked, job: installation };
  }
  function configure(input) {
    if (live(child) || connecting) throw new Error('请先停止 ComfyUI 再修改安装规格或端口。');
    if (input.port !== undefined && (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535)) throw new Error('端口应为 1024 到 65535 之间的整数。');
    if (input.variant !== undefined && !COMFY_MANIFEST.assets[input.variant]) throw new Error('安装规格无效。');
    saved = { ...saved, ...(input.port !== undefined ? { port: input.port } : {}), ...(input.variant ? { variant: input.variant } : {}), ...(input.cpu !== undefined ? { cpu: input.cpu === true } : {}) }; persist(); return state();
  }
  function savePack(input, id) {
    const detected = detectComfyAssets(input.path), path = detected.model, vae = filePath(input.vae || detected.vae);
    const textEncoders = [...new Set((Array.isArray(input.textEncoders) ? input.textEncoders : [input.textEncoder]).filter(Boolean).map(filePath))];
    const resolvedTextEncoders = textEncoders.length ? textEncoders : detected.textEncoders.map(filePath);
    if (!resolvedTextEncoders.length || resolvedTextEncoders.length > 4) throw new Error('自动检测未找到文本编码器，请展开“高级设置”手动指定。');
    const kind = input.modelKind === 'checkpoint' ? 'checkpoint' : 'diffusion';
    if (extname(path).toLowerCase() === '.gguf' && kind !== 'diffusion') throw new Error('GGUF 图像权重请使用“独立扩散模型”，并安装工作流需要的 GGUF 节点。');
    const existing = saved.packs.find(p => p.id === id || p.path.toLowerCase() === path.toLowerCase());
    if (existing && running && selectedPack === existing.id) throw new Error('请先停止当前图像模型再修改附件。');
    const pack = { id: existing?.id || `comfy-${randomUUID()}`, name: String(input.name || basename(path,extname(path))).trim().slice(0,160), path, vae, textEncoders: resolvedTextEncoders, modelKind: kind };
    saved.packs = [...saved.packs.filter(p => p.id !== pack.id), pack]; persist(); return models().find(p => p.id === pack.id);
  }
  function removePack(id) {
    if (running && selectedPack === id) throw new Error('请先停止此模型。');
    saved.packs = saved.packs.filter(p => p.id !== id); persist(); return { removed: id };
  }
  function requirePack(id) {
    const pack = models().find(p => p.id === id);
    if (!pack) throw new Error('请先在“模型”中添加一套 ComfyUI 模型。');
    if (!pack.ready) throw new Error('模型本体、VAE、文本编码器必须齐全，缺少：' + pack.missing.join('、'));
    for (const f of [pack.path,pack.vae,...pack.textEncoders]) filePath(f);
    return pack;
  }
  function writeModelPaths(root) {
    const entries = [];
    for (const p of saved.packs) {
      // Keep the original weights in place. ComfyUI receives named search roots;
      // no multi-gigabyte copy or hard-link permission is required.
      entries.push({ path: dirname(p.path), role: p.modelKind === 'checkpoint' ? 'checkpoints' : 'diffusion_models' });
      entries.push({ path: dirname(p.vae), role: 'vae' });
      for (const file of p.textEncoders || []) entries.push({ path: dirname(file), role: 'text_encoders' });
    }
    const yaml = entries.map((e,index) => `basalt_${index}:\n  base_path: ${JSON.stringify(e.path.replaceAll('\\','/'))}\n  ${e.role}: .\n`).join('\n');
    const config = join(directory,'comfy-model-paths.yaml'); writeFileSync(config,yaml);
    return config;
  }
  function installBridge(root, origin) {
    const target = join(root,'ComfyUI','custom_nodes','basalt_workflow_bridge'); mkdirSync(join(target,'web'),{recursive:true});
    writeFileSync(join(target,'__init__.py'),'WEB_DIRECTORY = "./web"\nNODE_CLASS_MAPPINGS = {}\nNODE_DISPLAY_NAME_MAPPINGS = {}\n');
    const js = readFileSync(new URL('./comfy-bridge.js.txt',import.meta.url),'utf8').replace('__BASALT_PARENT_ORIGIN__',JSON.stringify(origin));
    writeFileSync(join(target,'web','basalt.js'),js);
  }
  async function refreshInfo() {
    objectInfo = await request('/object_info',{},30000);
    if (!objectInfo || !Object.keys(objectInfo).length) throw new Error('ComfyUI 节点列表为空，请查看引擎日志。');
    return objectInfo;
  }
  function connectProgress() {
    if(typeof WebSocket!=='function')return;
    socket = new WebSocket(endpoint().replace(/^http/,'ws')+'/ws?clientId='+wsClientId);
    socket.addEventListener('error',()=>{});
    socket.addEventListener('message',event=>{
      if(typeof event.data!=='string')return;
      try {
        const {type,data}=JSON.parse(event.data),j=jobs.find(j=>j.id===data?.prompt_id)||jobs.find(j=>j.state==='running');
        if(!j)return;
        if(type==='execution_start'){j.state='running';j.message='正在加载模型和准备工作流…';}
        if(type==='executing'&&data.node){j.state='running';j.node=String(data.node);j.message=`正在执行节点 #${data.node}`;}
        if(type==='progress'&&data.max>0){j.state='running';j.percent=Math.min(99,Math.round(data.value/data.max*100));j.message=`正在采样 ${data.value} / ${data.max}${j.node?' · 节点 #'+j.node:''}`;}
        if(type==='execution_error'){j.state='error';j.message=`节点 ${data.node_type||data.node_id} 失败：${data.exception_message||'请查看引擎日志'}`;saveJobs();}
      }catch{}
    });
  }
  async function start(id, origin) {
    requirePack(id);
    if (connecting) { if (selectedPack !== id) throw new Error('另一个模型正在启动，请稍后。'); return connecting; }
    if (running) {
      if (selectedPack !== id) throw new Error('请先停止当前 ComfyUI，再启动另一套模型。');
      return state();
    }
    if (installation?.state === 'running') throw new Error('ComfyUI 正在安装，请等待完成。');
    selectedPack = id; stopped=false;
    connecting = (async () => {
      try {
        // Never silently attach to an unrelated service occupying this port.
        try { await request('/system_stats',{},1500); if (!testEndpoint) throw new Error('端口已被已有 ComfyUI 使用，请在画图视频页设置另一个端口，或先关闭原服务。'); } catch (e) { if (/端口已被/.test(e.message)) throw e; }
        if (!testEndpoint) {
          const { root } = installed(); if (!root) throw new Error('ComfyUI 尚未安装，请先点击“联网安装”。');
          const paths = writeModelPaths(root); installBridge(root, origin);
          const output = join(directory,'comfy-output'), input = join(directory,'comfy-input'), user = join(directory,'comfy-user');
          for (const p of [output,input,user]) mkdirSync(p,{recursive:true});
          const args = ['-s','ComfyUI/main.py','--windows-standalone-build','--listen','127.0.0.1','--port',String(saved.port),'--disable-auto-launch','--extra-model-paths-config',paths,'--output-directory',output,'--input-directory',input,'--user-directory',user,'--temp-directory',join(directory,'comfy-temp')];
          if (saved.cpu) args.push('--cpu');
          const owned = spawnProcess(join(root,'python_embeded','python.exe'),args,{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONUTF8:'1',PYTHONUNBUFFERED:'1',PYTHONNOUSERSITE:'1'}});
          child = owned;
          owned.stdout?.on('data',bytes => log(bytes.toString('utf8'))); owned.stderr?.on('data',bytes => log(bytes.toString('utf8')));
          owned.once('error',e => {apiError=e.message;log(e.message);});
          owned.once('close',code => { if(child!==owned)return;running=false; objectInfo=null; socket?.close(); log(`ComfyUI 已退出（${code}）`); if (!stopped && code) apiError='ComfyUI 启动失败，请查看下方日志。'; for(const j of jobs.filter(j=>['running','queued'].includes(j.state))){j.state='error';j.message='ComfyUI 已退出。';}saveJobs(); });
        }
        const deadline = now() + startTimeoutMs; let last;
        while (now() < deadline) {
          if (stopped) throw new Error('启动已取消。');
          if (!testEndpoint && !live(child)) throw new Error(apiError || 'ComfyUI 进程已退出，请查看日志。');
          try { await request('/system_stats',{},2000); await refreshInfo(); running=true;apiError='';if(!testEndpoint)connectProgress();return state(); } catch(e){last=e;}
          await new Promise(done=>setTimeout(done,500));
        }
        throw new Error(`ComfyUI 启动超时。${last?.message || ''}`);
      } catch(e) { apiError=e.message; if(live(child))child.kill(); selectedPack=null; throw e; }
      finally { connecting=null; }
    })();
    stopped=false;
    return connecting;
  }
  async function stop() {
    stopped=true;
    socket?.close();
    if(live(child)) {
      const owned=child;
      await new Promise((done,reject)=>{const timer=setTimeout(()=>{owned.removeListener('close',finish);reject(new Error('ComfyUI 尚未完全退出，请稍后重试。'));},10000);const finish=()=>{clearTimeout(timer);done();};owned.once('close',finish);owned.kill();});
    }
    running=false;selectedPack=null;objectInfo=null;return state();
  }
  function workflow(id) { const item=[...builtInWorkflows(),...workflows].find(w=>w.id===id);if(!item)throw new Error('工作流不存在。');return item; }
  function saveWorkflow(input,id) {
    if(id?.startsWith('builtin-'))throw new Error('内置示例请另存为自己的工作流。');
    const record=createWorkflowRecord(input.name,input.document);
    if(id){if(!workflows.some(w=>w.id===id))throw new Error('工作流不存在。');record.id=id;}
    workflows=[...workflows.filter(w=>w.id!==record.id),record];atomic(workflowFile,workflows);return {...workflowSummary(record),document:record.document};
  }
  function deleteWorkflow(id){if(id.startsWith('builtin-'))throw new Error('内置示例不能删除。');workflows=workflows.filter(w=>w.id!==id);atomic(workflowFile,workflows);return {removed:id};}
  function catalog() {
    if(!objectInfo)return {files:{},nodes:[]};
    const files={};
    for(const [type,schema] of Object.entries(objectInfo)) for(const [name,def] of Object.entries({...schema.input?.required,...schema.input?.optional}))if(Array.isArray(def[0])&& /(?:ckpt|unet|vae|clip|model)_name\d*$/.test(name)){files[type]??={};files[type][name]=def[0];}
    return {files,nodes:Object.keys(objectInfo)};
  }
  function prepared(document, packId, overrides={}) {
    const pack=requirePack(packId);if(!running)throw new Error('请先从模型页启动 ComfyUI。');if(selectedPack!==packId)throw new Error('当前运行的模型与所选模型不一致，请重新启动。');
    const prompt=workflowToPrompt(document,objectInfo), fields=[];
    let vaeUsed=false, encoderUsed=false, modelUsed=false;
    for(const [id,node] of Object.entries(prompt)){
      const definitions={...objectInfo[node.class_type]?.input?.required,...objectInfo[node.class_type]?.input?.optional};
      for(const [name,def] of Object.entries(definitions)){
        const key=`${id}:${name}`;
        if(Object.hasOwn(overrides,key)){
          const value=overrides[key];if(Array.isArray(value)||value&&typeof value==='object')throw new Error('节点参数应为文本或数字。');
          if(Array.isArray(node.inputs[name])&&name!=='image')throw new Error('已连接的参数不能在简化页覆盖，请在原版编辑器修改。');
          const [type,options={}] = def;
          if(['INT','FLOAT'].includes(type) && (typeof value!=='number'||!Number.isFinite(value)||type==='INT'&&!Number.isInteger(value)||options.min!=null&&value<options.min||options.max!=null&&value>options.max))throw new Error(`参数 ${name} 超出节点允许的数值范围。`);
          if(type==='STRING'&&typeof value!=='string'||type==='BOOLEAN'&&typeof value!=='boolean'||Array.isArray(type)&&!type.includes(value))throw new Error(`参数 ${name} 的格式或选项无效。`);
          node.inputs[name]=value;
        }
        if (/(?:ckpt|unet|diffusion_model)_name$/.test(name)) {node.inputs[name]=selectFile(def[0],pack.path);modelUsed=true;}
        if(name==='vae_name'){node.inputs[name]=selectFile(def[0],pack.vae);vaeUsed=true;}
        const encoder=/^clip_name(\d*)$/.exec(name);
        if(encoder){const file=pack.textEncoders[Number(encoder[1]||1)-1];if(!file)throw new Error(`${node.class_type} 需要 ${encoder[1]} 个文本编码器，请到模型页补齐。`);node.inputs[name]=selectFile(def[0],file);encoderUsed=true;}
        const current=node.inputs[name],type=def[0],options=def[1]||{};
        if(current!==undefined&&!Array.isArray(current)&&(Array.isArray(type)||['STRING','INT','FLOAT','BOOLEAN'].includes(type)))fields.push({key,id,name,label:node._meta?.title||objectInfo[node.class_type]?.display_name||node.class_type,value:current,type: Array.isArray(type)?'select':type,choices:Array.isArray(type)?type:undefined,min:options.min,max:options.max,step:options.step,multiline:options.multiline});
      }
    }
    // CheckpointLoader can supply embedded CLIP/VAE, but this product explicitly
    // requires the user's three assets and only runs a graph using external ones.
    if(!modelUsed||!vaeUsed||!encoderUsed)throw new Error('此工作流需要包含模型加载、VAE 加载和文本编码器加载节点。请选用兼容示例，或在原版编辑器补齐后保存。');
    return {prompt,fields,document:workflowWithPrompt(document,prompt,objectInfo)};
  }
  function selectFile(choices,path) {
    const name=basename(path),matches=Array.isArray(choices)?choices.filter(v=>typeof v==='string'&&(v===name||v.replaceAll('\\','/').endsWith('/'+name))):[];
    if(matches.length!==1)throw new Error(matches.length?`存在同名文件 ${name}，请更名以避免加载错误。`:`ComfyUI 未发现 ${name}。请停止后重新启动模型，检查文件格式与节点插件。`);
    return matches[0];
  }
  async function inspectWorkflow(input){const item=input.document?{document:input.document}:workflow(input.workflowId);const result=prepared(item.document,input.packId,input.values);return {document:result.document,fields:result.fields,nodes:Object.entries(result.prompt).map(([id,n])=>({id,type:n.class_type,title:n._meta?.title||objectInfo[n.class_type]?.display_name||n.class_type})),catalog:catalog()};}
  async function generate(input){
    const item=input.document?{document:input.document,name:input.name||'临时工作流'}:workflow(input.workflowId),{prompt}=prepared(item.document,input.packId,input.values);
    // Server-side node validation happens before queueing or allocating VRAM.
    const response=await post('/prompt',{prompt,client_id:wsClientId,extra_data:{extra_pnginfo:{workflow:parseWorkflow(item.document).graph||undefined}}});
    if(response.error||Object.keys(response.node_errors||{}).length)throw new Error('节点校验未通过：'+JSON.stringify(response.node_errors||response.error));
    if(!response.prompt_id)throw new Error('ComfyUI 未返回任务编号。');
    const j={id:response.prompt_id,name:item.name,packId:input.packId,state:'queued',percent:0,message:'已加入生成队列',createdAt:new Date().toISOString(),outputs:[]};jobs.push(j);saveJobs();return j;
  }
  async function pollJobs(){
    if(polling||!running||!jobs.some(j=>['queued','running'].includes(j.state)))return;
    polling=true;
    try{
      const queue=await request('/queue');
      for(const j of jobs.filter(j=>['queued','running'].includes(j.state))){
        const history=await request('/history/'+encodeURIComponent(j.id)),item=history[j.id];
        if(item){
          if(item.status?.status_str==='error'){j.state='error';j.message='生成失败：'+JSON.stringify(item.status.messages||[]).slice(-2000);}
          else if(item.status?.completed||Object.keys(item.outputs||{}).length){j.state='done';j.percent=100;j.message='生成完成';j.outputs=[];for(const [node,output]of Object.entries(item.outputs||{}))for(const [kind,values]of Object.entries(output))if(Array.isArray(values))for(const value of values)if(value?.filename&&typeof value.filename==='string'){const index=j.outputs.length;j.outputs.push({...value,kind,node,url:`/api/basalt/comfy/jobs/${encodeURIComponent(j.id)}/outputs/${index}`});}}
          saveJobs();
        }else if((queue.queue_running||[]).some(row=>row[1]===j.id)){j.state='running';j.message='正在生成，请稍候…';}
        else if(!(queue.queue_pending||[]).some(row=>row[1]===j.id)&&now()-Date.parse(j.createdAt)>10000){j.state='error';j.message='任务已从 ComfyUI 队列移除，请重试。';saveJobs();}
      }
    }catch(e){apiError=e.message;}finally{polling=false;}
  }
  const timer=setInterval(()=>{void pollJobs();},2000);timer.unref?.();
  async function cancel(id){const j=jobs.find(j=>j.id===id);if(!j)throw new Error('任务不存在。');const queue=await request('/queue');if((queue.queue_running||[]).some(row=>row[1]===id))await post('/interrupt',{prompt_id:id});else await post('/queue',{delete:[id]});j.state='cancelled';j.message='任务已取消';saveJobs();return j;}
  async function serveOutput(id,index,res,req){
    const output=jobs.find(j=>j.id===id)?.outputs?.[Number(index)];if(!output)throw new Error('结果文件不存在。');
    const root=join(directory,output.type==='temp'?'comfy-temp':'comfy-output'),path=resolve(root,output.subfolder||'',output.filename);
    if(!resolve(path).toLowerCase().startsWith(resolve(root).toLowerCase()+'\\'))throw new Error('结果文件路径无效。');
    if(existsSync(path)){
      const actual=realpathSync(path),actualRoot=realpathSync(root);
      if(!actual.toLowerCase().startsWith(actualRoot.toLowerCase()+'\\')||!statSync(actual).isFile())throw new Error('结果文件路径无效。');
      const size=statSync(actual).size,mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.mp4':'video/mp4','.webm':'video/webm','.mov':'video/quicktime','.mp3':'audio/mpeg','.wav':'audio/wav'}[extname(actual).toLowerCase()]||'application/octet-stream';
      let start=0,end=size-1,status=200;
      const match=/^bytes=(\d+)-(\d*)$/.exec(req?.headers?.range||'');
      if(match){start=Number(match[1]);end=match[2]?Math.min(size-1,Number(match[2])):size-1;if(start>end||start>=size){res.writeHead(416,{'content-range':`bytes */${size}`});res.end();return;}status=206;}
      res.writeHead(status,{'content-type':mime,'content-length':end-start+1,'accept-ranges':'bytes',...(status===206?{'content-range':`bytes ${start}-${end}/${size}`}:{}) ,'x-content-type-options':'nosniff','cache-control':'private, max-age=3600',...(mime==='application/octet-stream'?{'content-disposition':'attachment'}:{})});
      await new Promise((done,reject)=>{const stream=createReadStream(actual,{start,end});stream.on('error',reject);res.on('close',()=>{stream.destroy();done();});stream.on('end',done);stream.pipe(res);});return;
    }
    const query=new URLSearchParams({filename:output.filename,subfolder:output.subfolder||'',type:output.type||'output'}),response=await fetcher(endpoint()+'/view?'+query,{signal:AbortSignal.timeout(120000)});if(!response.ok||!response.body)throw new Error('结果文件无法读取，请确认 ComfyUI 仍在运行。');const type=response.headers.get('content-type')||'application/octet-stream';res.writeHead(200,{'content-type':type,'x-content-type-options':'nosniff','cache-control':'no-store',...(!/^(image|video|audio)\//.test(type)?{'content-disposition':'attachment'}:{})});await new Promise((done,reject)=>{const stream=Readable.fromWeb(response.body);stream.on('error',reject);res.on('close',()=>{stream.destroy();done();});stream.on('end',done);stream.pipe(res);});}
  async function upload(input){if(!running)throw new Error('请先启动 ComfyUI。');if(typeof input.data!=='string'||input.data.length>24*1024**2||!/^data:image\/(png|jpeg|webp);base64,/.test(input.data))throw new Error('请选择小于 16 MB 的 PNG、JPEG 或 WebP 图片。');const bytes=Buffer.from(input.data.split(',')[1],'base64');const form=new FormData();form.set('image',new Blob([bytes]),`basalt-${randomUUID()}.${/png/.test(input.data.slice(0,24))?'png':/webp/.test(input.data.slice(0,24))?'webp':'jpg'}`);form.set('overwrite','false');return request('/upload/image',{method:'POST',body:form},30000);}
  async function check(){try{const release=await latestRelease(COMFY_MANIFEST.repository,{fetcher});const s=installed();checked={version:release?.tag_name,current:s.version,available:!s.version||compareVersions(release?.tag_name,s.version)>0,message:release?`可用版本 ${release.tag_name}，下载时测速并校验官方摘要。`:'未找到正式版本。'};}catch(e){checked={error:e.message};}return checked;}
  function installEngine(input={}){
    if(installation?.state==='running')return installation;
    if(live(child)||connecting)throw new Error('请先停止 ComfyUI 再安装更新。');
    if(input.variant||input.cpu!==undefined)configure(input);
    installAbort=new AbortController();installation={id:randomUUID(),state:'running',percent:0,message:'准备联网安装 ComfyUI…',path:base};
    void install({base,variant:saved.variant,update:!!input.update,signal:installAbort.signal,onProgress:p=>{installation={...installation,...p};}}).then(()=>{installation={...installation,state:'done',percent:100};}).catch(e=>{installation={...installation,state:'error',message:e.message};});return installation;
  }
  return {state,models,engineRow,configure,savePack,detect: detectComfyAssets,removePack,start,stop,check,install:installEngine,catalog,workflow,saveWorkflow,deleteWorkflow,inspectWorkflow,generate,cancel,serveOutput,upload,pollJobs,prepared,
    cancelInstall(){installAbort?.abort(new Error('安装已取消，下载分段已保留。'));return state();},
    close(){clearInterval(timer);installAbort?.abort();stopped=true;socket?.close();if(live(child))child.kill();},
  };
}
