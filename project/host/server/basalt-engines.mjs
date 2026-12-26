import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, rm, rename, copyFile } from 'node:fs/promises';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { downloadVerified, extract, installEngine as installBasalt, compareVersions } from './basalt-updates.mjs';
import { OPTIONAL_ENGINES, isBasaltFamily, kvCapability, engineHardwareIssue } from './basalt-engine-catalog.mjs';
import { optionalEngineLauncher, prepareOptionalEngine, installSourceEngine } from './basalt-optional-engines.mjs';
import { getDownloadEngine } from './basalt-transfer.mjs';
import { discoverServiceModels } from './basalt-service-engine.mjs';
import { releaseList, updateCheckError } from './basalt-release-check.mjs';
const execute = promisify(execFile), APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const ENGINE_DEFINITIONS = [
  ...OPTIONAL_ENGINES,
  {
    "id": "strata",
    "name": "Strata",
    "repo": "Niko1221/Strata",
    "formats": [
      "gguf",
      "strata"
    ],
    "program": "strata.exe",
    "summary": "低显存混合推理，原生模型包",
    "description": "面向消费级设备，支持原生模型包及兼容 GGUF、CPU/GPU 混合推理。",
    "backends": ["CUDA 13", "CUDA 12", "HIP", "SYCL", "CPU"]
  },
  {
    "id": "llama.cpp",
    "name": "llama.cpp",
    "repo": "ggml-org/llama.cpp",
    "formats": [
      "gguf"
    ],
    "program": "llama-server.exe",
    "summary": "通用 GGUF，CPU 与多种显卡",
    "description": "C/C++ 轻量推理，支持 GGUF、CPU、CUDA 和 Vulkan 等后端。",
    "backends": ["CUDA 13", "CUDA 12", "Vulkan", "CPU"]
  },
  {
    "id": "ollama",
    "name": "Ollama",
    "repo": "ollama/ollama",
    "formats": [
      "gguf"
    ],
    "program": "ollama.exe",
    "summary": "本机模型管理，开箱即用",
    "description": "本机服务与模型管理；导入 GGUF 会创建一份模型副本。",
    "backends": ["Ollama 服务", "CPU/GPU 自动"]
  },
  {
    "id": "koboldcpp",
    "name": "KoboldCpp",
    "repo": "LostRuins/koboldcpp",
    "formats": [
      "gguf"
    ],
    "program": "koboldcpp.exe",
    "summary": "单文件运行，聊天与创作",
    "description": "单个可执行文件运行 GGUF，支持 CPU/GPU、聊天、创作和多模态扩展。",
    "backends": ["CUDA", "Vulkan", "CPU"]
  },
  {
    "id": "basalt",
    "name": "Basalt",
    "repo": "jesdga95/basalt",
    "formats": [
      "basalt"
    ],
    "program": "basalt.exe",
    "summary": "专家缓存与卸载，原生模型包",
    "description": "面向混合专家模型，使用 .basalt 模型包及专家缓存。原生主内核仅支持 CUDA Blackwell sm_120，CPU 仅用于专家辅助；RTX 30/40 系列需选择对应兼容分支。",
    "backends": ["CUDA Blackwell sm_120", "CPU 仅专家辅助", "专家缓存"]
  },
  {
    "id": "ktransformers",
    "name": "KTransformers",
    "repo": "kvcache-ai/ktransformers",
    "formats": [
      "safetensors",
      "gguf"
    ],
    "summary": "CPU/GPU 协同，超大 MoE",
    "description": "通过 CPU/GPU 异构计算与专家卸载运行大型 MoE；连接已部署的兼容服务。",
    "port": 30000,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:30000"
  },
  {
    "id": "sglang",
    "name": "SGLang",
    "repo": "sgl-project/sglang",
    "formats": [
      "safetensors"
    ],
    "summary": "前缀缓存，高并发推理",
    "description": "面向大语言与多模态模型，擅长前缀复用、高吞吐和智能体负载。",
    "port": 30000,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:30000"
  },
  {
    "id": "exllamav3",
    "name": "ExLlamaV3",
    "repo": "turboderp-org/exllamav3",
    "formats": [
      "exl3",
      "safetensors"
    ],
    "summary": "EXL3 低比特量化，消费级显卡",
    "description": "消费级 CUDA/ROCm 显卡推理，支持 EXL3 量化与并行；官方推荐 TabbyAPI 服务。",
    "port": 5000,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:5000"
  },
  {
    "id": "lmdeploy",
    "name": "LMDeploy",
    "repo": "InternLM/lmdeploy",
    "formats": [
      "safetensors"
    ],
    "summary": "TurboMind 加速，量化与多模态",
    "description": "提供 TurboMind / PyTorch 后端，支持量化、批处理和视觉语言模型部署。",
    "port": 23333,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:23333"
  },
  {
    "id": "radiance",
    "name": "Radiance",
    "repo": "adamczhang/Brilliance",
    "formats": ["rad"],
    "summary": "AMD Radiance，Windows Brilliance 适配",
    "description": "上游位于 codeberg.org/StillDeadcode/radiance；Windows 发行版 Brilliance 面向 AMD RDNA4 / R9700，使用 .rad 模型。",
    "port": 8000,
    "notice": "Radiance 原生上游使用 Linux / AMD；Windows 版由 adamczhang/Brilliance 维护。",
    "program": "radiance.exe",
    "endpoint": "http://127.0.0.1:8000"
  },
  {
    "id": "powerinfer",
    "name": "PowerInfer",
    "repo": "Tiiny-AI/PowerInfer",
    "formats": [
      "gguf"
    ],
    "summary": "激活稀疏，CPU/GPU 协同",
    "description": "包内为经典 Windows CPU 版本，仅支持其对应的 Llama / Falcon 模型和旧量化格式。不能加载 Qwen4、PLE 或 IQ 系列模型；不支持图片与工具调用。",
    "port": 8080,
    "program": "server.exe",
    "endpoint": "http://127.0.0.1:8080"
  },
  {
    "id": "warp",
    "name": "WARP",
    "repo": "sqliteai/warp",
    "formats": [
      "waste",
      "warp"
    ],
    "summary": "磁盘专家流式加载，节省内存",
    "description": "C 语言轻量运行时，按需从磁盘读取 MoE 专家，以有界内存缓存运行大型模型。",
    "port": 8080,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:8080"
  },
  {
    "id": "zwaan",
    "name": "Zwaan Inference",
    "repo": "zwaan-labs/zwaan-inference",
    "formats": [
      "gguf"
    ],
    "summary": "硬件自适应，分层内存管理",
    "description": "需要先在 Linux / WSL 部署并启动 zwaand 服务；Windows 安装包未包含可直接运行的 Zwaan 引擎。原生后端主要支持 Qwen2，Qwen4 需要另行配置 reference 后端。",
    "notice": "安装 Basalt 不会启动 Zwaan。可连接已部署的本机服务；Qwen4 已准备模型可直接选择 Strata。",
    "port": 8080,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:8080"
  },
  {
    "id": "cheetah",
    "name": "Cheetah",
    "repo": "DA3M0/Cheetah",
    "formats": [
      "safetensors",
      "cheetah"
    ],
    "summary": "显存/内存/磁盘分层，CPU/Vulkan",
    "description": "Rust/C 本地推理，使用 Safetensors 准备目录；Ant 分层管理显存、内存和磁盘。",
    "port": 8080,
    "service": true,
    "program": "",
    "endpoint": "http://127.0.0.1:8080"
  }
];
export const engineDefinition = id => { const def = ENGINE_DEFINITIONS.find(e => e.id === id); if (!def) throw new Error('请选择支持的推理引擎。'); return def; };
export function compareEngineVersions(left, right) {
  const build = value => /^b(\d+)$/.exec(value || '');
  if (build(left) && build(right)) return Math.sign(Number(build(left)[1]) - Number(build(right)[1]));
  const parse = value => /(?:^v?|@)(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?$/.exec(String(value || ''));
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let n = 1; n <= 3; n++) if (+a[n] !== +b[n]) return Math.sign(+a[n] - +b[n]);
  if (a[4] === b[4]) return 0;
  if (!a[4] || !b[4]) return !a[4] ? 1 : -1;
  const x = a[4].split('.'), y = b[4].split('.');
  for (let n = 0; n < Math.max(x.length, y.length); n++) {
    if (x[n] === y[n]) continue;
    if (x[n] === undefined || y[n] === undefined) return x[n] === undefined ? -1 : 1;
    const numeric = /^\d+$/.test(x[n]) && /^\d+$/.test(y[n]);
    return numeric ? Math.sign(+x[n] - +y[n]) : x[n] < y[n] ? -1 : 1;
  }
  return 0;
}
export function describeEngineError(error) {
  const code = error?.cause?.code || error?.code || '';
  if (/timeout|timed out|aborted|TimeoutError/i.test(`${error?.name} ${error?.message} ${code}`)) return updateCheckError(error);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|UND_ERR|ECONNRESET/i.test(`${error?.message} ${code}`)) return `无法连接版本服务器，请检查网络或代理后重试${code ? `（${code}）` : ''}。已内置的引擎仍可离线使用。`;
  return error?.message || '引擎操作失败，请查看日志。';
}
export function recommendEngine(format, preferred) {
  if (preferred && ENGINE_DEFINITIONS.find(e => e.id === preferred)?.formats.includes(format)) return preferred;
  return ({ basalt: 'basalt', strata: 'strata', rad: 'radiance', safetensors: 'sglang', exl3: 'exllamav3', cheetah: 'cheetah', waste: 'warp', warp: 'warp' })[format] || 'llama.cpp';
}
function findProgram(root, names, depth = 0) {
  let entries;
  // Installation rollback can remove a package while the UI polls its state.
  // Never walk source/dependency scratch trees looking for engine executables.
  try {
    for (const name of names) { const p = join(root, name); try { if (statSync(p).isFile()) return p; } catch (error) { if (!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) throw error; } }
    if (depth >= 4) return null;
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) { if (['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) return null; throw error; }
  for (const entry of entries) if (entry.isDirectory() && !['.venv', 'node_modules', '.git', '.basalt-git', 'python-deps'].includes(entry.name) && !entry.name.includes('.staging-')) { const p = findProgram(join(root, entry.name), names, depth + 1); if (p) return p; }
  return null;
}
export function validateEngineConfig(input, def) {
  const config = {};
  if (input.executable !== undefined) {
    const path = String(input.executable).trim().replace(/^"(.*)"$/, '$1');
    if (path && (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile() || !/\.exe$/i.test(path))) throw new Error('请选择存在的引擎 EXE 文件。');
    config.executable = path;
  }
  if (input.endpoint !== undefined) {
    const url = new URL(input.endpoint || def.endpoint || 'http://127.0.0.1:11434');
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('引擎服务地址必须是本机 HTTP 地址，例如 http://127.0.0.1:11434。');
    config.endpoint = url.origin;
  }
  if (input.mode !== undefined) { if (!['managed', 'service'].includes(input.mode) || input.mode === 'service' && def.id !== 'ollama' && !def.service || def.service && input.mode !== 'service') throw new Error('此引擎请使用本机服务连接模式。'); config.mode = input.mode; }
  for (const [key, min, max] of [['gpuLayers', 0, 999], ['threads', 1, 512], ['batch', 16, 8192]]) if (input[key] !== undefined) {
    if (key === 'gpuLayers' && input[key] === 'auto') { config[key] = 'auto'; continue; }
    const n = Number(input[key]); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${{gpuLayers:'显卡加载层数',threads:'处理器线程数',batch:'批量大小'}[key]} 超出允许范围。`); config[key] = n;
  }
  if (input.serviceModel !== undefined) { const value = String(input.serviceModel).trim(); if (value.length > 240 || /[\x00-\x1f]/.test(value)) throw new Error('服务模型 ID 无效。'); config.serviceModel = value; }
  if (input.apiKey !== undefined && input.apiKey !== '') { const value = String(input.apiKey); if (value.length > 4096 || /[\r\n]/.test(value)) throw new Error('服务密钥无效。'); config.apiKey = value; }
  if (input.clearApiKey === true) config.apiKey = '';
  if (input.version !== undefined) config.version = String(input.version).slice(0, 60);
  if (input.backend !== undefined) { if (def.id !== 'llama.cpp' || !['auto', 'cpu', 'cuda12', 'cuda13', 'vulkan'].includes(input.backend)) throw new Error('请选择有效的 llama.cpp 计算后端。'); config.backend = input.backend; }
  if (input.variant !== undefined) { if (def.id !== 'strata' || !['standard','q4_lite'].includes(input.variant)) throw new Error('请选择有效的 Strata 引擎规格。'); config.variant = input.variant; }
  return config;
}
export async function verifyEngineOptions(id, program, config, runExecutable = execute) {
  if (id === 'qengine' || id === 'polystrata') return prepareOptionalEngine(engineDefinition(id), null, program, { verifyOnly: true, runExecutable });
  if (id === 'strata') { if (!existsSync(join(dirname(program), 'engine-component.json'))) throw new Error('Strata 更新包缺少官方组件清单，已保留原引擎。'); return; }
  if (id === 'radiance') { if (!radianceScript(program)) throw new Error('Radiance Windows 包缺少 serve.ps1，已保留原引擎。'); return; }
  if (id === 'powerinfer') { const result=await runExecutable(program,['--help'],{cwd:dirname(program),windowsHide:true,timeout:30000,maxBuffer:1024**2});const text=`${result.stdout}${result.stderr}`;if(!text.includes('--model')||!text.includes('--parallel'))throw new Error('PowerInfer 启动参数验证失败。');return; }
  await runExecutable(program, ['--version'], { cwd: dirname(program), windowsHide: true, timeout: 30000, maxBuffer: 1024 ** 2 });
  const help = await runExecutable(program, id === 'seppia' ? ['serve', '--help'] : ['--help'], { cwd: dirname(program), windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 ** 2 });
  const text = String(help.stdout || '') + String(help.stderr || '');
  const required = id === 'seppia' ? ['--ctx', '--host', '--port', '--model-id', '--kv-grow', '--kv-host-budget'] : id === 'llama.cpp' ? ['--model', '--ctx-size', '--n-gpu-layers', '--parallel', '--host', '--port', '--alias', '--jinja', ...(config.threads ? ['--threads'] : []), ...(config.batch ? ['--batch-size'] : [])] : id === 'koboldcpp' ? ['--model', '--contextsize', '--gpulayers', '--host', '--port', '--quiet', '--parallelrequests', ...(config.threads ? ['--threads'] : [])] : id === 'ollama' ? ['serve', 'create'] : [];
  const missing = required.filter(flag => !text.includes(flag));
  if (missing.length) throw new Error(`新引擎缺少当前加载选项 ${missing.join('、')}，已保留原引擎和参数。`);
}
export function buildEngineArgs(id, model, options, port, config = {}) {
  if (engineDefinition(id).service) throw new Error('此引擎通过本机服务连接，不支持 llama.cpp 启动参数。');
  config = { ...config, ...model.engineOptions?.[id] };
  for (const key of ['threads', 'batch', 'ubatch', 'flashAttention', 'cacheK', 'cacheV', 'mmap', 'mlock', 'cpuMoe', 'draftMax']) if (options[key] !== undefined) config[key] = options[key];
  const context = options.context ?? model.max_context ?? 8192, vision = ['yes', 'on', 'gpu', 'cpu'].includes(options.vision ?? (model.vision_default ? 'yes' : 'no'));
  const parallel = Math.max(1, Math.min(6, Number(options.parallel ?? model.max_running) || 1));
  const mmproj = options.mmproj || model.companions?.mmproj, ple = options.ple || model.companions?.ple, mtp = options.mtpPath || model.companions?.mtp;
  const layers = options.gpuLayers ?? config.gpuLayers ?? 'auto';
  if (id === 'seppia') return ['serve', model.path, '--host', '127.0.0.1', '--port', String(port), '--model-id', model.alias, '--ctx', String(context), '--kv-grow', 'on', '--kv-host-budget', 'auto', '--quant', 'kv=int8', '--vision', vision ? 'on' : 'off', ...(config.prefill ? ['--prefill-chunk', String(config.prefill)] : [])];
  if (id === 'ollama') return ['serve'];
  if (id === 'koboldcpp') {
    const args = ['--model', model.path, '--host', '127.0.0.1', '--port', String(port), '--contextsize', String(context), '--quiet', '--contbatch', String(parallel)];
    if (layers !== 'auto') args.push('--gpulayers', String(layers)); else args.push('--autofit');
    if (layers === 0 || options.hardwareBackend === 'cpu') args.push('--usecpu');
    else if (options.hardwareBackend === 'cuda') args.push('--usecuda');
    else if (options.hardwareBackend === 'vulkan') args.push('--usevulkan');
    if (vision && mmproj) args.push('--mmproj', mmproj);
    if (config.threads) args.push('--threads', String(config.threads));
    return args;
  }
  const args = ['--model', model.path, '--host', '127.0.0.1', '--port', String(port), '--alias', model.alias, '--ctx-size', String(context), '--parallel', String(parallel), '--n-gpu-layers', String(layers)];
  if (id === 'llama.cpp') args.push('--jinja', '--metrics');
  if (vision && mmproj) args.push('--mmproj', mmproj);
  if (config.threads) args.push('--threads', String(config.threads));
  if (config.batch) args.push('--batch-size', String(config.batch));
  if (id === 'llama.cpp') {
    if (layers === 'auto') args.push('--fit', 'on', '--fit-target', String(options.vramReserve ?? config.vramReserve ?? 512));
    if (!config.batch) args.push('--batch-size', String(options.batch ?? 512));
    if (!config.ubatch) args.push('--ubatch-size', String(options.ubatch ?? 128));
    if (config.ubatch) args.push('--ubatch-size', String(config.ubatch));
    if (config.flashAttention) args.push('--flash-attn', config.flashAttention);
    if (config.cacheK) args.push('--cache-type-k', config.cacheK);
    if (config.cacheV) args.push('--cache-type-v', config.cacheV);
    if (config.mmap === false) args.push('--no-mmap');
    if (config.mlock) args.push('--mlock');
    if (config.cpuMoe) args.push('--cpu-moe');
    if (mtp && config.draftMax) args.push('--model-draft', mtp, '--draft-max', String(config.draftMax));
  }
  // Strata's separate native packs use its main engine's --model argument. Auxiliary inputs remain explicit.
  if (id === 'strata' && ple) args.push('--ple', ple);
  if (id === 'strata' && mtp && model.drafting_default !== false) args.push('--model-draft', mtp);
  return args;
}

export function createEngineManager({ directory, legacyEngine = () => '', hardwareProbe = () => [], fetcher = fetch, runExecutable = execute, extractArchive = extract, changed = () => {}, bundledRoot = join(APP_ROOT, 'engines') }) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'engines.json'); let saved = {};
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  saved.configs ??= {}; saved.defaultEngine ??= 'llama.cpp';
  const reports = new Map(), jobs = new Map(), aborts = new Map(), serviceStatus = new Map();
  const persist = () => { writeFileSync(file + '.tmp', JSON.stringify(saved, null, 2)); renameSync(file + '.tmp', file); changed(); };
  function executable(id) {
    const def = engineDefinition(id), config = saved.configs[id] ?? {};
    if (def.service && !def.installableService) return null;
    if (config.executable && existsSync(config.executable)) return config.executable;
    try {
      const components = JSON.parse(readFileSync(join(bundledRoot, 'installed-components.json'), 'utf8').replace(/^\uFEFF/, ''));
      const selected = id === 'llama.cpp' ? components[`llama-${selectedBackend()}`] : components[id];
      if (typeof selected === 'string' && existsSync(selected) && statSync(selected).isFile()) return selected;
    } catch {}
    if (id === 'basalt') { const old = legacyEngine(); if (old && existsSync(old)) return old; }
    const names = id === 'strata' ? ['strata.exe', 'strata-server.exe', 'strata-q4-lite.exe'] : [def.program];
    if (id === 'strata' && config.variant === 'q4_lite') {
      const local = findProgram(join(directory, 'packages', 'strata-q4-lite'), ['strata.exe', 'strata-q4-lite.exe']);
      const existing = findProgram(join(process.env.LOCALAPPDATA || '', 'Strata', 'components', 'shapes', 'q4_lite', 'engine'), ['strata.exe', 'strata-q4-lite.exe']);
      if (local || existing) return local || existing;
      return null;
    }
    if (id === 'llama.cpp') {
      const backend = selectedBackend();
      const selected = [join(directory, 'packages', id, backend), join(bundledRoot, id, backend)].map(root => findProgram(root, names)).find(Boolean);
      if (selected) return selected;
    }
    const local = findProgram(join(directory, 'packages', id), names); if (local) return local;
    const bundled = findProgram(join(bundledRoot, id), names); if (bundled) return bundled;
    if (OPTIONAL_ENGINES.some(e => e.id === id)) return null;
    const candidates = id === 'ollama' ? [join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe')] : [];
    for (const dir of (process.env.PATH || '').split(';')) candidates.push(join(dir, def.program));
    return candidates.find(p => existsSync(p) && statSync(p).isFile()) ?? null;
  }
  function selectedBackend() {
    const explicit = saved.configs['llama.cpp']?.backend;
    if (explicit && explicit !== 'auto') return explicit;
    const cards = hardwareProbe();
    if (cards.some(card => /nvidia|cuda/i.test(`${card.vendor || ''} ${card.name || ''} ${card.backend || ''}`))) return 'cuda13';
    return cards.length ? 'vulkan' : 'cpu';
  }
  const config = id => ({ gpuLayers: 'auto', threads: Math.max(1, Math.min(8, Number(process.env.NUMBER_OF_PROCESSORS) || 4)), mode: engineDefinition(id).service ? 'service' : 'managed', endpoint: engineDefinition(id).endpoint || 'http://127.0.0.1:11434', serviceModel: '', ...(id === 'llama.cpp' ? { backend: 'auto' } : {}), ...saved.configs[id] });
  function discoveredVersion(path) {
    if (!path) return null;
    const candidates = [dirname(path), dirname(dirname(path)), dirname(dirname(dirname(path)))];
    for (const root of candidates) {
      for (const file of ['engine-component.json', 'BUILD.json', 'version.json', 'MANIFEST.json']) {
        try {
          const value = JSON.parse(readFileSync(join(root, file), 'utf8').replace(/^\uFEFF/, ''));
          const found = value.version || value.engineVersion || value.tag_name || value.build;
          if (typeof found === 'string' && (/^(?:v?\d+\.\d+\.\d+|b\d+)$/i.test(found) || /^v?\d+\.\d+\.\d+/.test(found))) return found.replace(/^v/, '');
        } catch {}
      }
    }
    const text = candidates.join('\\');
    return text.match(/(?:^|[\\/])v(\d+\.\d+\.\d+)(?:[-\\/]|$)/i)?.[1]
      || text.match(/(?:^|[\\/])b(\d+)(?:[-\\/]|$)/i)?.[0]?.replace(/.*b/i, 'b')
      || null;
  }
  function state() {
    let manifest = {}; try { manifest = JSON.parse(readFileSync(join(bundledRoot, 'manifest.json'), 'utf8')).engines || {}; } catch {}
    return { defaultEngine: saved.defaultEngine, engines: ENGINE_DEFINITIONS.map(def => {
      const path = executable(def.id), { apiKey, ...c } = config(def.id);
      const bundled = !!path && resolve(path).toLowerCase().startsWith(resolve(bundledRoot).toLowerCase());
      const item = manifest[def.id], auxiliary = item?.sourceArchive && existsSync(join(bundledRoot, item.sourceArchive)) || item?.cli && existsSync(join(bundledRoot, item.cli));
      const backends = def.backends ?? ({
        ktransformers: ['CUDA', 'CPU/GPU 异构', '服务 API'], sglang: ['CUDA', '前缀缓存', '服务 API'], exllamav3: ['CUDA', 'EXL3', '服务 API'],
        lmdeploy: ['CUDA', 'TurboMind', 'PyTorch', '服务 API'], radiance: ['AMD HIP', 'Windows Brilliance'], powerinfer: ['CUDA', 'CPU 稀疏推理'],
        warp: ['CPU', 'Vulkan', '磁盘专家缓存'], zwaan: ['Linux/WSL 服务', 'CPU/GPU 分层'], cheetah: ['CUDA', 'Vulkan', 'CPU/GPU 分层']
      }[def.id] ?? ['服务 API']);
      const service = def.service ? serviceStatus.get(def.id) || { state: 'unchecked', message: '尚未检测，需要先部署并启动服务。' } : null;
      const hardwareIssue = engineHardwareIssue(def, hardwareProbe());
      const compatibility = hardwareIssue || (service ? (service.state === 'ready' ? '服务已响应，接口兼容' : '等待外部服务检测') : path ? `Windows 包已适配${def.id === 'llama.cpp' ? ` · 当前后端 ${selectedBackend()}` : ''}` : '等待安装 Windows 包');
      return { ...def, kvCapability: kvCapability(def.id), hardwareIssue, installable: !def.service || !!def.installableService, backends, backend: def.id === 'llama.cpp' ? selectedBackend() : null, compatibility, ...(auxiliary ? { packageStatus: item.kind, notice: item.notice } : {}), ...(service ? { serviceStatus: service } : {}), config: { ...c, hasApiKey: !!apiKey, executable: path || c.executable || '' }, installed: !!(path || (def.service && service?.state === 'ready')), bundled, version: c.version || readComponentVersion(path) || (bundled ? readBundledVersion(def.id) : null) || discoveredVersion(path), update: reports.get(def.id) ?? null, job: [...jobs.values()].filter(j => j.engine === def.id).at(-1) ?? null };
    }) };
  }
  function readComponentVersion(path) { try { return JSON.parse(readFileSync(join(dirname(path),'engine-component.json'),'utf8')).version || null; } catch { return null; } }
  function readBundledVersion(id) { try { return JSON.parse(readFileSync(join(bundledRoot, 'manifest.json'), 'utf8')).engines[id]?.version ?? null; } catch { return null; } }
  async function releases(id) {
    const def = engineDefinition(id);
    const list = await releaseList(def.repo, { fetcher });
    // llama.cpp publishes numbered bXXXX builds as GitHub prereleases. They are
    // the official Windows binaries, so excluding all prereleases made llama
    // appear to have no update even when a new build was available.
    const stable = list.filter(r => !r.draft && Array.isArray(r.assets) && (!r.prerelease || (id === 'llama.cpp' && /^b\d+$/.test(r.tag_name))));
    return id === 'llama.cpp' ? stable.find(r => /^b\d+$/.test(r.tag_name)) : stable[0];
  }
  function assetFor(id, release) {
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const patterns = { 'llama.cpp': /-bin-win-cpu-x64\.zip$/, ollama: /^ollama-windows-amd64\.zip$/, koboldcpp: /^koboldcpp\.exe$/i, strata: /^strata-engine-.*-windows-x86_64-(?:cuda-cuda13|cuda-cuda12|hip|sycl)\.tar\.gz$/, radiance: /^Brilliance-.*-win64\.zip$/i };
    if (id === 'strata' && config(id).variant === 'q4_lite') patterns[id] = /^strata-q4-lite-.*-windows-x86_64-(?:cuda-cuda13|cuda-cuda12|hip|sycl)\.tar\.gz$/;
    if (id === 'llama.cpp') patterns[id] = { cpu: /^llama-b\d+-bin-win-cpu-x64\.zip$/, cuda12: /^llama-b\d+-bin-win-cuda-12\.\d+-x64\.zip$/, cuda13: /^llama-b\d+-bin-win-cuda-13\.\d+-x64\.zip$/, vulkan: /^llama-b\d+-bin-win-vulkan-x64\.zip$/ }[selectedBackend()];
    const matcher = engineDefinition(id).assetPattern ? new RegExp(engineDefinition(id).assetPattern) : patterns[id];
    const matches = assets.filter(a => matcher instanceof RegExp && matcher.test(a.name));
    const priority = id === 'strata' ? ['cuda-cuda13', 'cuda-cuda12', 'hip', 'sycl'] : [];
    const asset = priority.length
      ? matches.sort((a, b) => priority.findIndex(p => a.name.includes(p)) - priority.findIndex(p => b.name.includes(p)))[0]
      : matches[0] ?? (id === 'koboldcpp' ? assets.find(a => a.name === 'koboldcpp.exe') : null);
    if (!asset || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest || '') || !asset.browser_download_url?.startsWith(`https://github.com/${engineDefinition(id).repo}/releases/download/`) || !Number.isSafeInteger(asset.size) || asset.size < 1) throw new Error('此引擎版本缺少对应 Windows 包或官方 SHA-256。');
    return { ...asset, sha256: asset.digest.slice(7) };
  }
  const releaseVersion = (id, release, asset) => id === 'strata' ? /^strata-(?:engine|q4-lite)-(.+?)-windows-/.exec(asset.name)?.[1] || release.tag_name : release.tag_name;
  async function check(id) {
    if (engineDefinition(id).service && !engineDefinition(id).installableService || engineDefinition(id).installation === 'source') {
      try {
        const release = await releases(id);
        const result = { version: release?.tag_name || null, available: false, comparisonKnown: false, managedExternally: true, message: release ? '此引擎在独立环境中维护，请在部署环境更新版本。' : '仓库尚无正式发布版本，请在部署环境维护。' };
        reports.set(id,result); changed(); return result;
      } catch (error) { const result = { managedExternally:true, available:false, comparisonKnown:false, message:`未能联网检查 ${engineDefinition(id).name} 版本；本机服务连接仍可使用。`, error: describeEngineError(error) }; reports.set(id,result); changed(); return result; }
    }
    try { const release = await releases(id); if (!release) throw new Error('尚未发布可用版本。'); const asset = id === 'basalt' ? null : assetFor(id, release), version = releaseVersion(id, release, asset); const current = state().engines.find(e => e.id === id); const result = { version, current: current.version, available: !current.installed || (current.version ? (compareEngineVersions(version, current.version) ?? 0) > 0 : false), comparisonKnown: compareEngineVersions(version, current.version) !== null, assetName: asset?.name, downloadUrl: asset ? 'https://gh-proxy.com/' + asset.browser_download_url : null, message: '下载通过国内加速链接，安装前校验官方 SHA-256。' }; reports.set(id, result); changed(); return result; } catch (error) { const result = { error: describeEngineError(error) }; reports.set(id, result); changed(); return result; }
  }
  async function checkAll() {
    const rows = state().engines;
    const engines = await Promise.all(rows.map(async e => ({ id: e.id, name: e.name, installed: e.installed, ...(await check(e.id)) })));
    return { checkedAt: new Date().toISOString(), engines };
  }
  function install(id) {
    const definition = engineDefinition(id);
    if (definition.service && !definition.installableService) throw new Error(definition.unavailableReason || '此引擎需要在独立环境部署，请先连接服务。');
    engineDefinition(id); if ([...jobs.values()].some(j => j.state === 'running')) throw new Error('请等待当前引擎下载完成。');
    const abort = new AbortController(), job = { id: randomUUID(), engine: id, state: 'running', percent: 0, message: '正在检查版本…' }; jobs.set(job.id, job); aborts.set(job.id, abort);
    const progress = value => { job.message = value.summary || '正在通过国内加速下载…'; if (value.total) job.percent = Math.round(value.downloaded / value.total * 100); changed(); };
    void (async () => {
      if (definition.installation === 'source') { const result = await installSourceEngine(definition, { directory, signal: abort.signal, progress, runExecutable, baseExecutable: executable('basalt') }); saved.configs[id] = { ...saved.configs[id], executable: result.executable, version: result.version }; persist(); return; }
      if (isBasaltFamily(id)) { const old = executable(id); const result = await installBasalt({ enginesDirectory: join(directory, 'packages', id), repo: definition.repo, selectedRelease: id === 'basalt' ? null : await releases(id), previousExecutable: old || executable('basalt'), fetcher, runExecutable, extractArchive, signal: abort.signal, onProgress: progress }); saved.configs[id] = { ...saved.configs[id], executable: result.executable, version: result.version }; persist(); return; }
      const release = await releases(id), asset = assetFor(id, release), parent = join(directory, 'packages', id === 'strata' && config(id).variant === 'q4_lite' ? 'strata-q4-lite' : id, ...(id === 'llama.cpp' ? [selectedBackend()] : [])), target = join(parent, `${String(release.tag_name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100)}-${randomUUID().slice(0, 8)}`), archive = join(directory, asset.name + '.part-' + randomUUID());
      await mkdir(parent, { recursive: true });
      try {
        await downloadVerified(asset, archive, { fetcher, signal: abort.signal, resume: true, downloadEngine: fetcher === fetch ? getDownloadEngine() : null, onProgress: progress }); job.message = '校验通过，正在安装…'; changed();
        if (asset.name.endsWith('.zip')) await extractArchive(archive, target, abort.signal);
        else if (asset.name.endsWith('.exe')) { await mkdir(target); await copyFile(archive, join(target, engineDefinition(id).program)); }
        else {
          const listing = await runExecutable('tar.exe', ['-tzf', archive], { windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 ** 2 });
          if (listing.stdout.split(/\r?\n/).some(p => /(^[/\\]|^[A-Za-z]:|(^|[/\\])\.\.([/\\]|$))/.test(p))) throw new Error('引擎压缩包包含不安全路径。');
          const verbose = await runExecutable('tar.exe', ['-tvzf', archive], { windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 ** 2 });
          if (verbose.stdout.split(/\r?\n/).some(p => p && !/^[-d]/.test(p))) throw new Error('引擎包包含链接或不支持的条目。');
          await mkdir(target); await runExecutable('tar.exe', ['-xzf', archive, '-C', target], { windowsHide: true, timeout: 300000 });
        }
        let program = findProgram(target, [engineDefinition(id).program]); if (!program) throw new Error('引擎安装包中未找到启动程序。');
        if (id === 'llama.cpp' && selectedBackend().startsWith('cuda')) {
          const suffix = /-bin-win-(cuda-\d+\.\d+-x64)\.zip$/.exec(asset.name)?.[1];
          const runtime = (Array.isArray(release?.assets) ? release.assets : []).find(a => a.name === `cudart-llama-bin-win-${suffix}.zip`);
          if (!runtime || !/^sha256:[a-f0-9]{64}$/i.test(runtime.digest || '') || !runtime.browser_download_url?.startsWith(`https://github.com/${engineDefinition(id).repo}/releases/download/`) || !Number.isSafeInteger(runtime.size) || runtime.size < 1) throw new Error('CUDA 更新包缺少官方运行库或校验信息，已保留原引擎。');
          const runtimeArchive = archive + '-cudart';
          try { await downloadVerified({ ...runtime, sha256: runtime.digest.slice(7) }, runtimeArchive, { fetcher, signal: abort.signal, resume: true, downloadEngine: fetcher === fetch ? getDownloadEngine() : null, onProgress: progress }); await extractArchive(runtimeArchive, target, abort.signal); } finally { await rm(runtimeArchive, { force: true }).catch(() => {}); }
        }
        await prepareOptionalEngine(definition, target, program, { signal: abort.signal, progress, fetcher, runExecutable, release });
        job.message = '正在验证新引擎支持当前加载参数…'; changed();
        await verifyEngineOptions(id, program, config(id), runExecutable);
        saved.configs[id] = { ...saved.configs[id], executable: program, version: releaseVersion(id, release, asset) }; persist();
      } catch (error) { await rm(target, { recursive: true, force: true }).catch(() => {}); throw error; }
      finally { await rm(archive, { force: true }).catch(() => {}); }
    })().then(() => { job.state = 'done'; job.percent = 100; job.message = '安装完成，已保留模型与引擎参数，下次加载使用新版本。'; }).catch(error => { job.state = abort.signal.aborted ? 'cancelled' : 'error'; job.message = error.message; }).finally(() => { aborts.delete(job.id); changed(); });
    return { ...job };
  }
  let batchRunning=false,batchClosed=false;
  function recordServiceStatus(id,ready,message) {serviceStatus.set(id,{state:ready?'ready':'offline',message,checkedAt:new Date().toISOString()});changed();}
  async function probeService(id) {
    const def=engineDefinition(id);if(!def.service)throw new Error('此引擎由客户端直接启动。');
    try{const models=await discoverServiceModels(config(id),{fetcher});recordServiceStatus(id,true,`服务已响应，发现 ${models.length} 个模型。`);return models;}
    catch(error){recordServiceStatus(id,false,'服务未启动或无法访问。');throw error;}
  }
  function installAll() {
    if(batchRunning)throw new Error('引擎批量更新正在进行。');
    const queue=state().engines.filter(e=>e.installed&&e.update?.available).map(e=>e.id);
    if(!queue.length)throw new Error('请先检查更新，当前没有已安装引擎的可用更新。');
    batchRunning=true;void(async()=>{for(const id of queue){if(batchClosed)break;try{const job=install(id);for(;;){const current=jobs.get(job.id);if(batchClosed||current?.state!=='running')break;await new Promise(r=>setTimeout(r,500));}}catch(error){reports.set(id,{error:error.message});changed();}}})().finally(()=>{batchRunning=false;});return {ok:true,engines:queue};
  }
  async function checkAndInstallAll() {
    const checked = await checkAll();
    const queue = state().engines.filter(e => e.installed && !e.service && e.update?.available).map(e => e.id);
    if (!queue.length) return { ok: true, checkedAt: checked.checkedAt, engines: [], checked: checked.engines };
    return { ...installAll(), checkedAt: checked.checkedAt, checked: checked.engines };
  }
  return { state, config, executable, check, checkAll, checkAndInstallAll, install, installAll, probeService, recordServiceStatus, setDefault(id) { engineDefinition(id); saved.defaultEngine = id; persist(); return state(); }, save(id, input) { const def = engineDefinition(id); const next = validateEngineConfig(input, def); saved.configs[id] = { ...saved.configs[id], ...next }; serviceStatus.delete(id); persist(); return state(); }, cancel(id) { aborts.get(id)?.abort(); return state(); }, close() { batchClosed=true;for (const a of aborts.values()) a.abort(); }, directory };
}

function radianceScript(program) {
  if (!program) return null;
  for (const root of [dirname(program), dirname(dirname(program))]) { const script = join(root, 'serve.ps1'); if (existsSync(script)) return script; }
  return null;
}
export function radianceLauncher(model, options, program, cards = []) {
  const script = radianceScript(program);
  if (!script) throw new Error('Radiance Windows 运行包不完整，缺少 serve.ps1。');
  const cpu = options.gpuLayers === 0 || !cards.some(card => /amd|radeon/i.test(`${card.vendor || ''} ${card.name || ''}`));
  return { executable: process.env.BASALT_POWERSHELL || 'powershell.exe', cwd: dirname(script), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Model', model.path, '-Listen', '127.0.0.1', '-Port', String(options.port), '-ApiKey', 'off', '-NoPrompt', ...(cpu ? ['-Cpu'] : [])], env: { BRILLIANCE_NO_UPDATE_CHECK: '1', BRILLIANCE_HF_CACHE: join(APP_ROOT, 'work', 'radiance-cache') } };
}
export function powerInferLauncher(model, options, program) {
  return {executable:process.execPath,cwd:dirname(program),args:[fileURLToPath(new URL('./basalt-powerinfer.mjs',import.meta.url)),'--engine',program,'--model',model.path,'--alias',model.alias,'--context',String(options.context??model.max_context),'--threads',String(options.threads||4),'--parallel',String(Math.max(1,Math.min(6,Number(options.parallel??model.max_running)||1))),'--port',String(options.port)],env:{}};
}

export function strataLauncher(model, options, directory, engineExecutable) {
  const root = join(APP_ROOT, 'engines', 'strata', 'control'), python = join(root, 'python', 'python.exe');
  if (!existsSync(python)) throw new Error('Strata Control 运行组件缺失，请重新安装客户端。');
  if (model.strataConfig?.path) return preparedStrataLauncher(model, options, directory, engineExecutable, {root, python});
  let components = join(APP_ROOT, 'engines', 'strata', 'components');
  if (engineExecutable && !resolve(engineExecutable).startsWith(resolve(components))) {
    // Expose the selected package through the directory layout expected by the unchanged upstream launcher.
    const manifest = join(dirname(engineExecutable), 'engine-component.json');
    if (!existsSync(manifest)) throw new Error('Strata 引擎目录缺少 engine-component.json，请选择完整官方引擎包。');
    components = join(directory, 'strata-components');
    const engineRoot = join(components, 'engine'); mkdirSync(engineRoot, { recursive: true });
    const link = join(engineRoot, 'selected-' + createHash('sha256').update(engineExecutable).digest('hex').slice(0, 12));
    // A junction points only to the explicitly selected engine directory and avoids copying CUDA libraries.
    if (!existsSync(link)) symlinkSync(dirname(engineExecutable), link, 'junction');
  }
  const overrides = strataOptionOverrides(model, options);
  return { executable: python, cwd: root, args: [join(root, 'strata.py'), 'launch', '--model-path', model.path, '--custom-label', model.alias, '--context', String(options.context ?? model.max_context), '--vision', options.vision === 'yes' ? 'on' : 'off', '--port', String(options.port), '--listen', '127.0.0.1', '--parallel', String(options.parallel ?? 1), '--tune', 'skip', '--no-tui', '--no-api-key', '--yes', '--output', 'json', '--data-dir', join(directory, 'strata-model-data'), ...overrides],
    env: { STRATA_HOME: join(directory, 'strata-profile'), STRATA_DATA_DIR: join(directory, 'strata-model-data'), STRATA_RUNTIME_DIR: join(directory, 'strata-runtime'), STRATA_SETTINGS_FILE: join(directory, 'strata-app-settings.json'), STRATA_COMPONENTS_DIR: components, STRATA_CONTROL_DIR: root, STRATA_NO_ACQUIRE: '1', PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' } };
}

export function strataOptionOverrides(model, options) {
  const choices = { ...model.engineOptions?.strata, ...options }, args = [];
  for (const [key, flag] of Object.entries({ spec: 'spec', prefill: 'prefill', vramReserve: 'vram-reserve-mib', ramKeep: 'ram-keep-gib', pleRowCache: 'ple-row-cache', pleInflight: 'ple-inflight', pleIo: 'ple-io', kvResident: 'kv-resident' })) {
    if (choices[key] !== undefined) args.push('--set', `${flag}=${choices[key]}`);
  }
  if (choices.kv) args.push('--kv', choices.kv);
  if (choices.drafting) args.push('--drafting', choices.drafting);
  return args;
}

export function preparedStrataLauncher(model, options, directory, engineExecutable, runtime = {}) {
  const root = runtime.root || join(APP_ROOT, 'engines', 'strata', 'control'), python = runtime.python || join(root, 'python', 'python.exe');
  const source = JSON.parse(readFileSync(model.strataConfig.path, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(source.args) || !source.tokenizer || !existsSync(source.tokenizer)) throw new Error('已准备的 Strata 配置不完整，缺少参数或分词器。');
  const variant = model.strataConfig.variant;
  if (variant === 'q4_lite') {
    const roots = [join(dirname(dirname(engineExecutable || '')), 'q4_lite'), join(process.env.LOCALAPPDATA || '', 'Strata', 'components', 'shapes', 'q4_lite', 'engine')];
    let selectedId; try { selectedId = JSON.parse(readFileSync(join(dirname(engineExecutable), 'engine-component.json'), 'utf8')).id; } catch {}
    if (selectedId !== 'strata-q4-lite') {
      const names = /\/strata-q4-lite$/.test(source.exe || '') ? ['strata-q4-lite.exe'] : ['strata.exe'];
      const found = roots.map(r => findProgram(r, names)).find(Boolean);
      if (found) engineExecutable = found;
      else throw new Error('此已准备模型需要 Strata 的 Qwen4 专用引擎。请在引擎设置选择 Qwen4 专用更新包并安装，或选择本机 strata-q4-lite.exe。');
    }
    if (model.format === 'gguf' && /strata-q4-lite\.exe$/i.test(engineExecutable || '') && existsSync(join(dirname(engineExecutable), 'strata.exe'))) engineExecutable = join(dirname(engineExecutable), 'strata.exe');
  }
  if (!engineExecutable || !existsSync(engineExecutable)) throw new Error('已准备模型需要的 Strata 引擎不存在。');
  const config = { ...source, exe: engineExecutable, cwd: existsSync(source.cwd || '') ? source.cwd : root, host: '127.0.0.1', port: options.port, api_key: '', open_browser: false, model_name: model.alias, parallel: options.parallel || 1, log: join(directory, 'engine.log'), lib_dirs: [...new Set([dirname(engineExecutable), ...(source.lib_dirs || [])])] };
  const args = source.args.slice();
  function flag(name, value) { for (let at; (at = args.indexOf(name)) >= 0;) args.splice(at, at + 1 < args.length && !args[at + 1].startsWith('--') ? 2 : 1); if (value !== undefined && value !== null && value !== '') args.push(name, String(value)); }
  flag('--max-context', options.context ?? model.max_context);
  const choices = { ...model.engineOptions?.strata, ...options };
  for (const [key, name] of Object.entries({spec:'--spec',prefill:'--prefill',vramReserve:'--vram-reserve-mib',ramKeep:'--ram-keep-gib',pleRowCache:'--ple-row-cache',pleInflight:'--ple-inflight',pleIo:'--ple-io',kv:'--kv',kvResident:'--kv-resident'})) if (choices[key] !== undefined) flag(name, choices[key]);
  if (model.companions?.ple) flag('--ple-gguf', model.companions.ple);
  if (choices.drafting) { config.drafting = choices.drafting; config.mtp = choices.drafting !== 'off'; if (choices.drafting === 'off') { flag('--spec', 0); flag('--mtp', null); delete config.qwen4_mtp; } }
  if (options.vision !== 'yes') { delete config.vision; flag('--vision', null); config.ui_vision_enabled = false; }
  else if (model.companions?.mmproj) { const visual = { ...(source.vision || {}), mmproj: model.companions.mmproj }; const localVision = join(dirname(engineExecutable), 'strata-vision.exe'); if (existsSync(localVision)) visual.exe = localVision; config.vision = visual; flag('--vision', model.companions.mmproj); }
  config.args = args; config.args_written = args.slice();
  // Control re-applies captured user_args after args. Keep the private launch copy
  // consistent so stale context/vision/tuning flags cannot override the UI choice.
  config.user_args = args.slice();
  mkdirSync(directory, { recursive: true }); const file = join(directory, 'prepared-run.json'); writeFileSync(file, JSON.stringify(config, null, 2));
  return { mode: 'direct', executable: python, cwd: root, args: ['-m', 'serve.server', '--engine', 'strata', '--config', file, '--host', '127.0.0.1', '--port', String(options.port), '--parallel', String(options.parallel || 1)], env: { PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', STRATA_HOME: join(directory, 'profile'), STRATA_RUNTIME_DIR: join(directory, 'runtime') } };
}
