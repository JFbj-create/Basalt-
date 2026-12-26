/** Basalt engine adapter for the unmodified Strata 0.2.34 host and web UI. */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, statSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { NATIVE_FIELDS } from './native-settings.mjs';
import { QWEN4_ARCH } from './qwen4.mjs';
import { checkBasaltUpdates, installEngine } from './basalt-updates.mjs';
import { resolveModelFiles, discoverCompanions, companionFiles, discoverStrataConfig } from './basalt-model-files.mjs';
import { contextTokens, MODEL_OPTION_FIELDS, validateModelOptions } from './basalt-model-options.mjs';
import { createEngineManager, recommendEngine, engineDefinition, ENGINE_DEFINITIONS, buildEngineArgs, strataLauncher, radianceLauncher, powerInferLauncher } from './basalt-engines.mjs';
import { promisify } from 'node:util';
import { connectServiceEngine } from './basalt-service-engine.mjs';
import { createMagnitudeManager } from './basalt-magnitude.mjs';
import { modelEngineCompatibility, preferredModelEngine } from './basalt-engine-compatibility.mjs';
import { requestMetrics } from './basalt-request-metrics.mjs';
import { engineLoadProgress, readLogTail, prometheusTelemetry } from './basalt-engine-telemetry.mjs';
import { liveGpuMemory, gpuAllocationPlan, gpuRetryOptions, isGpuMemoryFailure, ollamaModelDefinition, llamaLoadedLayers } from './basalt-gpu-allocation.mjs';
import { effectiveContext, modelContext, validModelContext } from './basalt-context.mjs';
import { measureEngine } from './basalt-tune-benchmark.mjs';
import { tuningCandidates, tuningPolicy, TUNING_PROFILES, scoreMeasurements, comparisonDecision, throughputScore, balancedScore, confirmationCandidates, refineCandidates, candidateKey, medianMeasurement } from './basalt-autotune.mjs';
import { tuningSignature, validateTuningCheckpoint, restorableConfirmations } from './basalt-tune-checkpoint.mjs';
import { basaltKvFloor, isKvMemoryFailure, recoveryCandidates, smallerKvFloor } from './basalt-memory.mjs';
import { isBasaltFamily, engineHardwareIssue, kvCapability } from './basalt-engine-catalog.mjs';
import { optionalEngineLauncher } from './basalt-optional-engines.mjs';
import { planBasaltKvPlacement } from './basalt-kv-placement.mjs';
import { createBasaltLaunchAdapter } from './basalt-launch-compat.mjs';

const read = (file, fallback = {}) => { try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; } };
const DEFAULT_CONTEXT = 131072;
const defaults = { port: 8080, gpu: '0', kv: 'nvfp4', kv_pool: 16384, max_context: DEFAULT_CONTEXT, max_running: 2, spec: 8, drafter: 'auto', prefill: 'auto', resident_budget_gib: 14, checkpoint_pool_mib: 256, ple_row_cache: 131072, vram_reserve_mib: 512, ram_reserve_mib: 0, reasoning_effort: 'high', answer_room: 'auto', vision_default: true, vision_mode: 'dynamic', conversation_cache_mib: 2048, conversation_cache_slots: 6, conversation_cache_disk_mib: 16384, conversation_cache_min_free_mib: 2560, conversation_cache_disk_min_tokens: 8192, drafting_default: true };
const fieldMap = { effort: 'reasoning_effort', parallel: 'max_running', vram_reserve_mib: 'vram_reserve_mib', kv_resident: 'kv_resident', drafting: 'drafter', q4_mtp: 'drafter' };
const extraFields = [
  { id: 'prefill', label: '提示词预填充批量', group: 'Serving', type: 'string', hint: '填写 auto 自动分配，或 128 到 1048576 的整数。' },
  { id: 'max_context', label: '上下文长度', group: 'GPU & memory', type: 'number', min: 1024, max: 1048576, hint: '每次加载模型时分配的上下文容量。更长的上下文需要更多内存。' },
  { id: 'kv', label: '上下文缓存精度', group: 'GPU & memory', type: 'enum', choices: ['nvfp4', 'int8', 'fp16'], hint: '传递给 Basalt 的 --kv 参数，实际可用格式由模型与引擎决定。' },
  { id: 'kv_pool', label: '共享上下文缓存保底词元数', group: 'GPU & memory', type: 'number', min: 1024, max: 1048576, hint: '启动时为所有对话共享的 KV 缓存保留空间；这是显存保底，不会降低所选上下文长度。' },
  { id: 'resident_budget_gib', label: '内存专家缓存（GiB）', group: 'GPU & memory', type: 'number', min: 0, max: 1024, hint: '为专家缓存设置的内存预算。请为系统和其他应用保留足够内存。' },
  { id: 'spec', label: '推测解码词元数', group: 'Serving', type: 'number', min: 0, max: 64, hint: '每步尝试预测的词元数，设为 0 时停用。速度取决于模型和设备。' },
];
export function buildBasaltArgs(model, options, port, { includeExtraArgs = true, omitFlags = [] } = {}) {
  const m = { ...defaults, ...model };
  const tunedValues = m.autotune?.[options.engine ?? m.engine ?? 'basalt']?.values ?? {};
  for (const [id, value] of Object.entries({ ...tunedValues, ...(options.values ?? {}) })) {
    if (value != null && (id in defaults || id in fieldMap)) m[fieldMap[id] ?? id] = value;
  }
  const args = ['serve', m.path, '--host', '127.0.0.1', '--port', String(port), '--alias', m.alias];
  const placement = options.kvPlacement?.mode === 'streaming' ? options.kvPlacement : null;
  if (placement) {
    m.kv_resident = placement.resident;
    m.ram_reserve_mib = placement.ramReserveMiB;
    m.resident_budget_gib = placement.residentBudgetGiB;
  }
  const omitted = new Set(omitFlags);
  const put = (name, value) => { if (!omitted.has(name) && value !== undefined && value !== null && value !== '') args.push(name, String(value)); };
  put('--gpu', m.gpu);
  put('--kv', options.kv ?? m.kv);
  put('--kv-resident', m.kv_resident);
  if (!Number(m.kv_resident)) put('--kv-pool', basaltKvFloor(options.context ?? m.max_context, m.kv_pool));
  put('--max-context', options.context ?? m.max_context);
  // Let Basalt clamp the reply to the remaining context instead of turning a
  // long prompt into a 400 after the user has already waited for prefill.
  args.push('--fit-max-tokens');
  put('--max-running', Math.max(1, Math.min(6, Number(placement?.activeSlots ?? options.parallel ?? m.max_running) || 1)));
  if (placement) args.push('--mmap-experts', '--resident-cpu-experts');
  const drafting = options.values?.drafting ?? options.values?.q4_mtp ?? m.drafter;
  // Qwen4's GGUF blocks cannot serve as a native drafter. Other architectures
  // may store their draft tensors in the main pool instead of side sections.
  const noDraft = m.architecture === 'qwen4exp' && Array.isArray(m.draftModes) && (!m.draftModes.length || ['mtp', 'dmtp', 'dflash2'].includes(drafting) && !m.draftModes.includes(drafting));
  if (noDraft || drafting === 'off' || m.drafting_default === false) put('--spec', 0);
  else { if (['mtp', 'dmtp', 'dflash2'].includes(drafting)) put('--drafter', drafting); put('--spec', m.spec); }
  const visionOn = options.vision === undefined ? m.vision_default !== false : ['yes', 'on', 'gpu', 'cpu'].includes(String(options.vision).toLowerCase());
  const launchVramReserve = Math.max(256, Number(m.vram_reserve_mib) || defaults.vram_reserve_mib);
  for (const [key, flag] of Object.entries({ prefill: '--prefill', ram_reserve_mib: '--ram-reserve-mib', resident_budget_gib: '--resident-budget-gib', checkpoint_pool_mib: '--checkpoint-pool-mib', ple_row_cache: '--ple-row-cache', vram_reserve_mib: '--vram-reserve-mib', adapt_every: '--adapt-every', reasoning_effort: '--reasoning-effort', answer_room: '--answer-room' })) put(flag, key === 'vram_reserve_mib' ? launchVramReserve : m[key]);
  if (visionOn) put('--vision', ['dynamic', 'cpu'].includes(m.vision_mode) ? m.vision_mode : 'dynamic');
  for (const [key, flag] of Object.entries({ conversation_cache_mib: '--conversation-cache-mib', conversation_cache_slots: '--conversation-cache-slots', conversation_cache_min_free_mib: '--conversation-cache-min-free-mib', conversation_cache_disk_mib: '--conversation-cache-disk-mib', conversation_cache_disk_min_tokens: '--conversation-cache-disk-min-tokens' })) put(flag, m[key]);
  const cacheDir = m.conversation_cache_dir || process.env.BASALT_CONVERSATION_CACHE_DIR;
  if (Number(m.conversation_cache_disk_mib) > 0 && cacheDir) put('--conversation-cache-dir', cacheDir);
  if (includeExtraArgs && m.extra_args?.trim()) {
    const words = m.extra_args.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
    args.push(...words.map(w => w.replace(/^(["'])(.*)\1$/, '$2')));
  }
  return args;
}

export function normalizeBasaltMetrics(raw) {
  const metrics = structuredClone(raw);
  metrics.engine ??= {};
  metrics.engine.experts ??= metrics.engine.expert_total ?? metrics.engine.spill?.total;
  metrics.time ??= Date.now() / 1000;
  if (!metrics.conversation_cache && metrics.conversation) {
    metrics.conversation_cache = { ...metrics.conversation, restores: metrics.conversation.restored, enabled: metrics.engine.conversation_cache_mib > 0, slots: metrics.engine.conversation_cache_slots, budget_mib: metrics.engine.conversation_cache_mib };
  }
  metrics.live ??= { state: 'idle' };
  metrics.live.running ??= metrics.live.slots?.active ?? metrics.engine.running ?? (['reading', 'thinking', 'generating'].includes(metrics.live.state) ? 1 : 0);
  metrics.live.queued ??= metrics.live.slots?.queue_depth ?? 0;
  metrics.requests = (metrics.requests ?? []).sort((a, b) => Number(b.time) - Number(a.time));
  return metrics;
}

export function basaltModelReady(health, metrics) {
  return health?.loading !== true && health?.loaded !== false
    && !['starting', 'loading', 'unloaded', 'error'].includes(health?.status)
    && !['loading', 'unloaded', 'error'].includes(metrics?.live?.state);
}

export function basaltStartupFailure(log = '') {
  const failed = String(log).split(/\r?\n/).findLast(line => /\[server\]\s+error:/i.test(line) && /did not load:|model\s+['"]|no model passed its checks:/i.test(line));
  return failed ? failed.replace(/did not load:/i.test(failed) ? /^.*?did not load:\s*/i : /^.*?\[server\]\s+error:\s*/i, '') : null;
}

/** Basalt writes real weight-allocation progress to its process log before /metrics is available. */
export function basaltLoadProgress(logText = '') {
  const lines = String(logText).split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const loading = /(?:loading|reading|placing)\s+(?:model\s+)?(?:weights|tensors|experts)?[^\d]*(?:\[[^\]]*\]\s*)?([\d.]+)\s*\/\s*([\d.]+)\s*(GiB|GB|MiB|MB)?/i.exec(line);
    if (loading) {
      const scale = /^(?:mib|mb)$/i.test(loading[3] ?? '') ? 1 / 1024 : 1;
      const doneGb = Number(loading[1]) * scale, totalGb = Number(loading[2]) * scale;
      return { stage: 'weights', doneGb, totalGb, percent: totalGb > 0 ? Math.max(0, Math.min(100, Math.round(doneGb / totalGb * 100))) : null,
        text: `正在读取模型权重 ${doneGb.toFixed(1)} / ${totalGb.toFixed(1)} GiB` };
    }
    const percent = /(?:loading|reading|placing|initializing|starting)[^\d]*(\d{1,3})(?:\.\d+)?\s*%/i.exec(line);
    if (percent && Number(percent[1]) <= 100) return { stage: 'weights', percent: Number(percent[1]), text: line.trim() };
    if (/weights\s+loaded/i.test(line)) return { stage: 'readying', percent: 100, text: '模型权重读取完成，正在初始化上下文和视觉组件…' };
    const placed = /^\[server\]\s+placed\s+(cuda\d+|ram)\s+([\d.]+)\s*GiB\s+([\d.]+)s/i.exec(line);
    if (placed) return { stage: 'placement', percent: null, text: `正在分配模型权重：${placed[1]} ${placed[2]} GiB` };
    if (/planning weight allocation/i.test(line)) return { stage: 'planning', percent: null, text: '正在规划显存与内存分配…' };
  }
  return null;
}

/** Basalt logs prompt-prefill counters even when /metrics omits prompt_read. */
export function basaltPromptProgress(logText = '', expectedTotal = null) {
  const matches = [];
  for (const line of String(logText).split(/\r?\n/)) {
    const match = /\bpp\s*=\s*(\d+)\s*\/\s*(\d+)\b/i.exec(line);
    if (!match) continue;
    const done = Number(match[1]), total = Number(match[2]);
    if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || total <= 0) continue;
    if (Number.isFinite(expectedTotal) && expectedTotal > 0 && Math.abs(total - expectedTotal) > Math.max(4, expectedTotal * 0.01)) continue;
    matches.push({ done: Math.min(done, total), total });
  }
  if (!matches.length) return null;
  const total = matches.at(-1).total;
  const done = Math.max(...matches.filter(item => item.total === total).map(item => item.done));
  return { prompt_read: done, prompt_total: total };
}

export function reportedBasaltVision(metrics) {
  if (typeof metrics === 'string') {
    const match = /weights\s+loaded.*?images=([a-z0-9_-]+)/i.exec(metrics);
    if (match) return !/^(?:off|disabled|false|no|none)$/i.test(match[1]);
    return null;
  }
  const engine = metrics?.engine ?? {};
  for (const key of ['images', 'vision_enabled', 'vision', 'image_input']) {
    const value = engine[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (/^(?:off|disabled|false|no|none)$/i.test(value)) return false;
      if (/^(?:on|enabled|true|yes|dynamic|gpu|cpu)$/i.test(value)) return true;
    }
  }
  return null;
}

async function portFree(port) {
  return new Promise(resolve => { const server = createServer(); server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => server.close(() => resolve(true))); });
}
async function stopTree(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => {
    if (typeof child.once !== 'function') return resolve();
    child.once('exit', resolve);
    child.once('close', resolve);
  });
  if (process.platform === 'win32') await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
  else child.kill('SIGTERM');
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 15000))]);
}

export function createNativeControl({ directory, changed = () => {}, hardwareProbe = () => [], gpuMemoryProbe = liveGpuMemory, modelsDirectory = () => '', fetcher = fetch, spawnProcess = spawn, runCommand = promisify(execFile), appUpdater = null, beforeUpdate = async () => {}, afterUpdate = async () => {}, requests = () => [], engineInstaller = installEngine, magnitudeManagerFactory = createMagnitudeManager } = {}) {
  mkdirSync(directory, { recursive: true });
  const adaptBasaltLaunch = createBasaltLaunchAdapter(runCommand);
  const legacyFile = process.env.BASALT_CONFIG || join(process.env.APPDATA || '', 'BasaltLauncher', 'config.json');
  const legacy = read(legacyFile);
  const file = join(directory, 'basalt-models.json');
  const resumeFile = join(directory, 'basalt-update-resume.json');
  let saved = read(file, { models: legacy.models ?? [], engine: legacy.engine_path ?? '', preferences: {} });
  saved.models ??= []; saved.preferences ??= {};
  let contextNeedsRepair = saved.models.some(m => !validModelContext(m.max_context));
  saved.models = saved.models.map(m => {
    const next = { ...defaults, ...m, max_context: modelContext(m.max_context) };
    // Older Basalt builds replaced an explicit 1M choice with the engine's
    // temporary 32K report. Restore the model-declared capacity once unless
    // the user has explicitly saved a different context afterwards.
    if (!next.contextExplicit && validModelContext(next.sourceContext) && next.sourceContext > next.max_context && next.max_context <= 32768) {
      next.max_context = Math.min(next.sourceContext, DEFAULT_CONTEXT);
      contextNeedsRepair = true;
    }
    if (!next.contextExplicit && next.max_context === 32768 && (!validModelContext(next.sourceContext) || next.sourceContext >= DEFAULT_CONTEXT)) {
      next.max_context = DEFAULT_CONTEXT;
      contextNeedsRepair = true;
    }
    return next;
  });
  let closing = false, polling = false, defaultId = null;
  const modelFileLeases = new Set();
  const instances = new Map(), children = new Map(), instanceLogs = new Map(), jobs = new Map(), logs = [], aborts = new Map(), planningLoads = new Map();
  const persist = () => { const temp = file + '.tmp'; writeFileSync(temp, JSON.stringify(saved, null, 2)); renameSync(temp, file); };
  if (contextNeedsRepair) persist();
  function importModel(path, label) {
    const info = resolveModelFiles(path);
    let m = saved.models.find(m => resolve(m.path).toLowerCase() === info.path.toLowerCase());
    const name = String(label || m?.name || info.name).replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, ' ').trim().slice(0, 80);
    if (!name) throw new Error('请输入模型显示名称。');
    if (!m) {
      m = { ...defaults, id: info.id, alias: `basalt-${randomUUID().slice(0, 8)}`, path: info.path, max_context: Math.min(modelContext(info.contextLength, defaults.max_context), DEFAULT_CONTEXT), vision_default: info.readsPictures };
      saved.models.push(m);
    }
    const companions = { ...info.companions, ...Object.fromEntries(Object.entries(m.companions || {}).filter(([,p]) => p && existsSync(p))) };
    m.draftModes = info.draftModes;
    m.hasPleTable = info.hasPleTable;
    m.pleTable = info.pleTable;
    Object.assign(m, { name, format: info.format, architecture: info.architecture, tensorTypes: info.tensorTypes, hasPleTensors: info.hasPleTensors, file_bytes: info.bytes, file_count: info.files.length, files: info.files, canLoad: info.canLoad, sourceContext: info.contextLength, visionPrepared: info.readsPictures === true, companions, companionCandidates: statSync(info.path).isFile() ? companionFiles(info.path) : [], strataConfig: statSync(info.path).isFile() ? discoverStrataConfig(info.path, info.architecture) : null, metadataVersion: 2, engine: recommendEngine(info.format, m.engine || engineManager.state().defaultEngine) });
    m.engine = preferredModelEngine(m, m.engine);
    if (m.engine === 'strata' && m.strataConfig?.variant === 'q4_lite' && !engineManager.config('strata').variant && !engineManager.config('strata').executable) engineManager.save('strata', { variant: 'q4_lite' });
    persist(); emit(); return structuredClone(m);
  }
  const fields = [...NATIVE_FIELDS.filter(f => f.id in fieldMap).map(f => ({ ...f, supported: true, ...(f.id === 'effort' ? { hint: '未在请求中指定时使用的推理强度，实际行为由模型和 Basalt 引擎决定。' } : {}), ...(f.id === 'drafting' ? { choices: ['auto', 'mtp', 'dmtp', 'dflash2', 'off'], hint: 'Basalt 的草稿解码方式。自动使用模型包提供的草稿层，关闭时只运行主模型。可用方式由模型包中的草稿组件决定。' } : {}), ...(f.id === 'q4_mtp' ? { hint: '使用模型包中的 MTP 草稿层，实际支持范围与内存开销由模型和 Basalt 引擎决定。' } : {}) })), ...extraFields.map(f => ({ ...f, supported: true }))];
  const currentModelsDirectory = () => saved.preferences.modelDirectory || modelsDirectory();
  const findModel = id => { const m = saved.models.find(m => m.id === id); if (!m) throw new Error('找不到这个 Basalt 模型，请重新选择。'); return { ...defaults, ...m }; };
  const enginePath = () => {
    if (saved.engine && existsSync(saved.engine)) return saved.engine;
    const packaged = fileURLToPath(new URL('../../engines/basalt/bin/basalt.exe', import.meta.url));
    if (existsSync(packaged)) return packaged;
    const base = join(dirname(legacyFile), 'engines');
    for (const ver of existsSync(base) ? readdirSync(base).sort().reverse() : []) { const p = join(base, ver, 'bin', 'basalt.exe'); if (existsSync(p)) return p; }
    throw new Error('找不到 Basalt 引擎，请配置 BasaltLauncher 的引擎路径。');
  };
  const engineManager = createEngineManager({ directory: join(directory, 'engines'), hardwareProbe, legacyEngine: () => { try { return enginePath(); } catch { return ''; } }, fetcher, changed: () => emit() });
  let magnitudeManager, closePromise;
  function magnitudeOpen(signal) {
    signal?.throwIfAborted();
    if (closing) throw Object.assign(new Error('Magnitude 控制器已关闭。'), { code: 'MAGNITUDE_CLOSED' });
  }
  function managedMagnitude(signal) {
    magnitudeOpen(signal);
    return magnitudeManager ??= magnitudeManagerFactory({ executable: engineManager.executable('magnitude'), fetcher, spawnProcess, runCommand });
  }
  function magnitudeId(value) {
    if (value === null || value === '') return '';
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)
      || !(/^local:[a-z0-9._-]+:[0-9a-f]{12}$/.test(value) || /^hf:[^\s/:\\]+\/[^\s/:\\]+\/[^\s\\]+$/.test(value))) {
      throw new Error('请选择 Magnitude 官方列表中的完整 canonical modelId，不能使用名称或缩写。');
    }
    return value;
  }
  function magnitudeSelection(model, prepared) {
    return { model: model.id, items: (prepared.models ?? []).map(item => ({ id: item.modelId,
      label: `${item.presentation?.displayName || item.modelId} · ${item.modelId}` })), message: prepared.limitation || '请明确选择 Magnitude 官方完整模型 ID；不会按名称或唯一候选猜测。' };
  }
  const magnitudeConfig = model => ({ ...engineManager.config('magnitude'), ...model.engineOptions?.magnitude });
  async function magnitudeModels(id, { signal } = {}) {
    await started;
    const model = findModel(id);
    if (!/\.gguf$/i.test(model.path) || !modelStatus(model).ready) throw new Error('Magnitude 扫描需要已存在且完整的 GGUF 模型文件。');
    // Discovery must work even when this model's previously selected ID went stale.
    const prepared = await managedMagnitude(signal).prepare({ config: magnitudeConfig(model), model, modelId: '', signal });
    magnitudeOpen(signal);
    return { models: prepared.models, requiresModelSelection: prepared.requiresModelSelection,
      limitation: prepared.limitation, warnings: prepared.warnings };
  }
  async function prepareMagnitude(model, args, signal) {
    try {
      const prepared = await managedMagnitude(signal).prepare({ config: magnitudeConfig(model), model,
        modelId: args.magnitudeModelId === undefined ? undefined : magnitudeId(args.magnitudeModelId), signal });
      magnitudeOpen(signal);
      if (prepared.requiresModelSelection || !prepared.modelId) throw Object.assign(new Error(prepared.limitation || '请先明确选择 Magnitude 官方完整模型 ID。'), {
        code: 'MAGNITUDE_MODEL_SELECTION_REQUIRED', magnitudeSelection: magnitudeSelection(model, prepared) });
      return prepared;
    } catch (error) {
      if (!error.magnitudeSelection && Array.isArray(error.models)) error.magnitudeSelection = magnitudeSelection(model, error);
      engineManager.recordServiceStatus('magnitude', false, error.message);
      throw error;
    }
  }
  function modelStatus(m) {
    const source = m.files?.length ? m.files : [{ path: m.path }], missing = [], changedFiles = [];
    for (const f of source) { try { const s = statSync(f.path); if (!s.isFile()) missing.push(f.path); else if (f.bytes != null && f.bytes !== s.size) changedFiles.push(f.path); } catch { missing.push(f.path); } }
    return { ready: !missing.length && !changedFiles.length, missing, changed: changedFiles };
  }
  const emit = () => { if (!closing) changed(state()); };
  const readyInstances = () => [...instances.values()].filter(i => i.status === 'ready');
  function resolveInstance(id) {
    const ready = readyInstances().filter(i => i.phase !== 'unavailable');
    const i = id ? ready.find(i => i.id === id || i.model === id || i.apiModelId === id || i.aliases.includes(id)) : ready.find(i => i.id === defaultId) ?? ready[0];
    if (!i) throw new Error(ready.length ? 'Choose a loaded model ID.' : '请先在模型页面加载 Basalt 模型。');
    return i;
  }
  function state() {
    const sizes = saved.models.map(m => { let bytes = 0; try { bytes = statSync(m.path).size; } catch {} return { id: m.id, model: 'Balanced', label: m.name, displayName: m.name, custom: true, about: m.path, installed: modelStatus(m).ready, files_on_disk: modelStatus(m).ready, download_gb: 0, ram_needed_gb: m.resident_budget_gib ?? 0, experts_gb: 0, format: m.format ?? (/\.gguf$/i.test(m.path) ? 'gguf' : 'basalt'), images: m.vision_default !== false, on_this_pc: modelStatus(m).ready ? 'Ready' : 'Missing files', qwen4: { build: 'Balanced', contexts: [8192, 32768, 65536, 131072, 196608, 262144, 393216, 524288, 1048576], engine_exists: true, engine_images: true, kv: m.kv ?? defaults.kv, kv_choices: ['nvfp4', 'int8', 'fp16'], kv_default: m.kv ?? defaults.kv, dflash2_note: 'Basalt 适配尚未验证 DFlash2，请先使用自动或 MTP。', mtp_available: true, mtp_default: m.drafter !== 'off', parallel_ready: true, parallel_choices: [1, 2, 3, 4, 5, 6], parallel_max: 6 } }; });
    let engine = ''; try { engine = engineManager.executable('basalt') || enginePath(); } catch {}
    const engineVersion = readyInstances().find(i => !i.engine || isBasaltFamily(i.engine))?.metrics?.engine?.version ?? /[\\/]v([0-9.]+)[\\/]/.exec(engine)?.[1] ?? null;
    const installedEngineVersion = engineManager.config('basalt').version || saved.engineVersion || engineVersion;
    const engineState = engineManager.state();
    const basaltRow = engineState.engines.find(e => e.id === 'basalt');
    if (basaltRow && installedEngineVersion) basaltRow.version = installedEngineVersion;
    return { backend: 'basalt', engineState, available: true, checking: false, packaged: false, repo: dirname(engine || file), version: process.env.STRATA_APP_VERSION || '0.2.46', summary: 'Basalt · Engine Basalt', error: null, engine: { usable: !!engine, version: installedEngineVersion, notice: engine ? null : '未找到 Basalt 引擎' }, visionReader: true, downloadDirectory: currentModelsDirectory(),
      catalog: { families: [{ family: 'qwen4-35b-a3b', title: 'Qwen4-35B-A3B', about: 'Basalt 本地模型', experimental: false, images: true, sizes }], contexts: [8192, 32768, 65536, 131072, 196608, 262144, 393216, 524288, 1048576], recommendation: { family: 'qwen4-35b-a3b', model: sizes[0]?.id, context: saved.models[0]?.max_context ?? DEFAULT_CONTEXT, why: '' }, context_note: '' },
      installed: { models: saved.models.map(m => ({ model: m.id, model_name: m.name, custom: true, base_family: 'qwen4-35b-a3b', base_model: 'Balanced', display_name: m.name, custom_bytes: m.file_bytes, config: file, ready: modelStatus(m).ready, missing_files: [...modelStatus(m).missing, ...modelStatus(m).changed], context: m.max_context, contextChosen: m.contextExplicit === true, kv: m.kv, visionPrepared: m.visionPrepared !== false, visionChosen: m.visionChosen === true, visionEnabled: [...instances.values()].find(i => i.model === m.id && i.status === 'ready')?.vision ?? m.vision_default !== false, lingMtp: m.drafter === 'off' ? 'off' : m.drafter === 'auto' ? 'auto' : 'on', drafting: m.drafter ?? 'auto', draftLayer: m.drafting_default !== false && m.drafter !== 'off' })), data_folder: currentModelsDirectory(), engine: { version: installedEngineVersion } },
      hardware: { ram_gb: 0, gpus: hardwareProbe().map(g => ({ ...g, name: g.name ?? `GPU ${g.index}`, usable: true })) }, fields,
      instances: [...instances.values()].map(({ key, ...instance }) => {
        const active = requests().filter(request => request.instanceId === instance.id && ['queued', 'generating'].includes(request.state));
        if (!active.length) return structuredClone(instance);
        const current = active.find(request => request.state === 'generating') ?? active[0];
        const live = instance.metrics?.live ?? {};
        const phase = current.phase ?? (current.state === 'queued' ? 'queued' : 'reading');
        const enginePhase = live.state;
        const effectivePhase = ['reading', 'thinking', 'generating'].includes(enginePhase) ? enginePhase : phase;
        return { ...structuredClone(instance), phase: effectivePhase, metrics: instance.metrics ? { ...instance.metrics, live: { ...live, state: effectivePhase, running: Math.max(Number(live.running) || 0, current.state === 'generating' ? 1 : 0), queued: Math.max(Number(live.queued) || 0, active.filter(request => request.state === 'queued').length) } } : null };
      }), defaultId, jobs: [...jobs.values()].slice(-12), capabilities: { responses: true, updates: true, rollback: false, calibration: false, componentUpdates: false, dflash2: true }, stoppedForUpdate: null };
  }
  async function metricsAt(port, requestedContext, previousContext, knownEngine) {
    const res = await fetcher(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) throw new Error(`Basalt metrics HTTP ${res.status}`);
    const raw = await res.json();
    const knownDashboard = ['strata', 'polystrata'].includes(knownEngine) && typeof raw.engine?.model === 'string' && typeof raw.live?.state === 'string';
    if (!raw.engine || !('max_context' in raw.engine) || !knownDashboard && !('engine' in raw.engine || 'version' in raw.engine)) throw new Error('端口没有返回 Basalt 引擎指标。');
    if (knownDashboard) raw.engine.engine ??= knownEngine;
    const metrics = normalizeBasaltMetrics(raw);
    if (validModelContext(requestedContext)) metrics.engine.max_context = effectiveContext(metrics.engine.max_context, requestedContext, previousContext);
    return metrics;
  }
  async function attach(port, model, expected = {}) {
    const health = await fetcher(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) });
    if (!health.ok) throw new Error('模型尚未加载完成。');
    const metrics = await metricsAt(port, expected.context ?? model.max_context);
    if (!basaltModelReady(await health.json().catch(() => ({})), metrics)) throw new Error('Basalt 服务已启动，模型尚未加载完成。');
    if (metrics.engine.model !== model.alias) throw new Error('该端口正在运行另一个模型。');
    const actualVision = reportedBasaltVision(metrics);
    if (expected.context && metrics.engine.max_context !== expected.context) {
      const error = new Error(`端口仍运行旧 Basalt 配置：所选上下文 ${expected.context.toLocaleString()}，实际 ${metrics.engine.max_context.toLocaleString()}。新设置未应用。`);
      error.code = 'BASALT_STALE_INSTANCE'; throw error;
    }
    if (typeof expected.vision === 'boolean' && actualVision !== null && actualVision !== expected.vision) {
      const error = new Error(`端口仍运行旧 Basalt 配置：视觉应为${expected.vision ? '开启' : '关闭'}，实际为${actualVision ? '开启' : '关闭'}。新设置未应用。`);
      error.code = 'BASALT_STALE_INSTANCE'; throw error;
    }
    const old = [...instances.values()].find(i => i.port === port); if (old) return old;
    const i = { id: `basalt-${randomUUID()}`, engine: isBasaltFamily(expected.engine ?? model.engine) ? (expected.engine ?? model.engine) : 'basalt', model: model.id, label: model.name, apiModelId: model.alias, aliases: [model.id, model.alias], arch: QWEN4_ARCH, port, key: '', gpus: String(model.gpu ?? '0').split(',').map(Number).filter(Number.isFinite), context: metrics.engine.max_context, requestedContext: model.max_context, parallel: model.max_running ?? 1, vision: actualVision ?? model.vision_default !== false, visionReady: true, status: 'ready', phase: metrics.live.state, loadedAt: new Date().toISOString(), error: null, metrics, external: true, mcpServers: {}, mcpTimeoutS: 60 };
    instances.set(i.id, i); defaultId ??= i.id; emit(); return i;
  }
  const started = (async () => {
    for (const model of saved.models.slice()) if (model.metadataVersion !== 2 && existsSync(model.path) && /\.(gguf|strata)$/i.test(model.path)) { try { importModel(model.path, model.name); } catch (error) { logs.push({ at: new Date().toISOString(), line: `模型文件识别失败 ${error.message}` }); } }
    const ports = process.env.BASALT_ATTACH_PORT ? [Number(process.env.BASALT_ATTACH_PORT)] : [...new Set(saved.models.map(m => m.port).filter(Boolean))];
    for (const port of ports) for (const model of saved.models) { if (!modelStatus(model).ready || model.engine && !isBasaltFamily(model.engine)) continue; try { await attach(port, model); break; } catch {} }
    if (!instances.size && saved.preferences.autoLoad === true && saved.models.some(m => m.id === saved.preferences.lastLoaded && modelStatus(m).ready)) queueMicrotask(() => { if (!closing) operation('load', { model: saved.preferences.lastLoaded }); });
  })();
  void started.then(() => {
    const resume = read(resumeFile, null);
    if (!resume || Date.now() - Date.parse(resume.at) > 86400000 || !Array.isArray(resume.models)) return;
    try { unlinkSync(resumeFile); } catch {}
    queueMicrotask(async () => {
      for (const args of resume.models) {
        if (closing || [...instances.values()].some(i => i.model === args.model)) continue;
        try { await load(args, new AbortController().signal); }
        catch (error) { logs.push({ at: new Date().toISOString(), line: `更新后恢复模型失败 ${error.message}` }); emit(); }
      }
    });
  });
  async function poll() {
    if (closing || polling) return; polling = true;
    try {
      // Poll loading instances too. A Basalt process can finish model loading and
      // expose /health before the original load waiter receives its response.
      // Without this recovery path the UI stays on "Loading" forever and never
      // reaches the live prefill counters.
      await Promise.all([...instances.values()].filter(i => i.status === 'ready' || i.status === 'loading').map(async i => {
        try {
          i.metrics = i.engine && !isBasaltFamily(i.engine) ? await otherMetrics(i) : await metricsAt(i.port, i.requestedContext ?? i.context, i.context);
          if (isBasaltFamily(i.engine)) {
            try {
              const response = await fetcher(`http://127.0.0.1:${i.port}/slots`, { signal: AbortSignal.timeout(1200) });
              if (response.ok) {
                const payload = await response.json();
                const rows = Array.isArray(payload) ? payload : Array.isArray(payload.slots) ? payload.slots : payload && typeof payload === 'object' ? [payload] : [];
                i.metrics.live.slot_details = rows.map(slot => ({ id: slot.id, session_id: slot.session_id ?? slot.conversation_id ?? null, state: slot.state ?? (slot.is_processing ? 'active' : 'idle'), is_processing: slot.is_processing === true, prompt_tokens: slot.prompt_tokens ?? null, prefill_done: slot.prefill_done ?? null, reused: slot.reused ?? null, generated: slot.generated ?? null, tok_s: slot.tok_s ?? null, ctx_used: slot.ctx_used ?? null, prompt_ms: slot.prompt_ms ?? null }));
                const reading = rows.filter(slot => slot.state === 'prefill' && Number.isFinite(slot.prefill_done) && Number.isFinite(slot.prompt_tokens));
                if (reading.length === 1) { i.metrics.live.prompt_read = reading[0].prefill_done; i.metrics.live.prompt_total = reading[0].prompt_tokens; }
              }
            } catch {}
          }
          if (i.status === 'loading' && i.metrics?.engine?.model === i.apiModelId) {
            const health = await fetcher(`http://127.0.0.1:${i.port}/health`, { signal: AbortSignal.timeout(1200) });
            if (health.ok && basaltModelReady(await health.json().catch(() => ({})), i.metrics)) {
              i.status = 'ready';
              i.phase = i.metrics.live?.state ?? 'idle';
              i.context = i.metrics.engine.max_context ?? i.context;
              i.loadProgress = undefined;
              i.error = null;
              defaultId ??= i.id;
              emit();
            }
          }
          if (isBasaltFamily(i.engine) && i.metrics.live?.state === 'reading' && !(Number.isFinite(i.metrics.live.prompt_read) && Number.isFinite(i.metrics.live.prompt_total) && i.metrics.live.prompt_total > 0)) {
            const logPath = instanceLogs.get(i.id);
            if (logPath && existsSync(logPath)) {
              const progress = basaltPromptProgress(readFileSync(logPath, 'utf8').slice(-64000), i.metrics.live.prompt_total ?? i.metrics.live.prompt_tokens);
              if (progress) Object.assign(i.metrics.live, progress);
            }
          }
          i.context = effectiveContext(i.metrics.engine.max_context, i.requestedContext ?? i.context); i.phase = i.metrics.live.state; i.error = null;
        } catch (e) {
          // A not-yet-ready loading process is expected to reject /metrics for a
          // while. Keep its loading state and log progress instead of replacing
          // it with an unavailable state that can never recover in the UI.
          if (i.status !== 'loading') { i.metrics = null; i.phase = 'unavailable'; i.error = e.message; }
        }
      })); emit();
    } finally { polling = false; }
  }
  const timer = setInterval(() => { void poll(); }, 1000); timer.unref();
  async function load(args, signal) {
    await started;
    if (modelFileLeases.size) throw new Error('模型文件正在转换，请等待转换完成或取消转换。');
    const model = updatedModel(findModel(args.model), { values: args.values ?? {} });
    if (args.context !== undefined) args = { ...args, context: contextTokens(args.context) };
    if (/\.(gguf|strata)$/i.test(model.path)) { model.companions = { ...discoverCompanions(model.path), ...Object.fromEntries(Object.entries(model.companions || {}).filter(([,p]) => p && existsSync(p))) }; model.strataConfig = discoverStrataConfig(model.path, model.architecture); }
    if (args.drafting != null) model.drafter = args.drafting;
    else if (args.mtp != null) model.drafter = args.mtp;
    if (args.drafting != null || args.mtp != null || args.values?.drafting != null || args.values?.q4_mtp != null) model.drafting_default = model.drafter !== 'off';
    if (Array.isArray(args.gpus) && args.gpus.length) model.gpu = args.gpus.join(',');
    else if (typeof args.gpus === 'string' && /^\d+(,\d+)*$/.test(args.gpus)) model.gpu = args.gpus;
    else if (Number.isInteger(args.gpu) && args.gpu >= 0) model.gpu = String(args.gpu);
    if (args.gpuRoles && typeof args.gpuRoles === 'object') {
      const selected = Object.entries(args.gpuRoles).filter(([,role]) => role === 'main' || role === 'helper').map(([id]) => id);
      if (selected.length) model.gpu = selected.join(',');
    }
    if (saved.preferences.ramReserve != null) model.ram_reserve_mib = saved.preferences.ramReserve * 1024;
    if (args.resourceProfile === 'performance') { model.ram_reserve_mib = 0; model.vram_reserve_mib = 0; }
    const source = modelStatus(model);
    if (!source.ready) throw new Error(source.missing.length ? '模型文件已移动或删除，请重新选择文件。' : '模型文件大小已改变，请重新检查并导入。');
    const format = model.format || (/\.gguf$/i.test(model.path) ? 'gguf' : /\.strata$/i.test(model.path) ? 'strata' : 'basalt');
    const selectedEngine = args.engine || model.engine || recommendEngine(format, engineManager.state().defaultEngine);
    // Refresh container capabilities: old imports and saved tunings may predate
    // a conversion, and spec >= 2 cannot run without a real drafter section.
    if (isBasaltFamily(selectedEngine) && format === 'basalt') {
      const current = resolveModelFiles(model.path);
      model.draftModes = current.draftModes;
      model.architecture = current.architecture;
    }
    if (!engineDefinition(selectedEngine).formats.includes(format)) throw new Error(`${engineDefinition(selectedEngine).name} 不支持 .${format}，请选择推荐引擎。`);
    const hardwareIssue = engineHardwareIssue(engineDefinition(selectedEngine), hardwareProbe());
    if (hardwareIssue) throw new Error(hardwareIssue);
    const compatible = modelEngineCompatibility(model, selectedEngine, ENGINE_DEFINITIONS);
    if (!compatible.supported) throw new Error(compatible.reason);
    // The UI's explicit load values win over a saved tuning. Other tuned values
    // (batch, prefill, threads, etc.) are applied only when the caller did not
    // provide a value for this load.
    const tuned = model.autotune?.[selectedEngine] ?? {};
    args = { ...tuned, ...model.engineOptions?.[selectedEngine], ...args, engine: selectedEngine,
      context: args.context ?? model.max_context,
      parallel: Math.max(1, Math.min(6, Number(args.parallel ?? model.max_running) || 1)),
      vision: args.vision ?? (model.vision_default ? 'yes' : 'no'),
      gpuLayers: args.gpuLayers ?? model.gpuLayers ?? tuned.gpuLayers ?? engineManager.config(selectedEngine).gpuLayers ?? 'auto',
      values: { ...(tuned.values ?? {}), ...(args.values ?? {}) } };
    // Selection/ownership errors must leave the current model running.
    const magnitudePrepared = selectedEngine === 'magnitude' ? await prepareMagnitude(model, args, signal) : undefined;
    if (magnitudePrepared) magnitudeOpen(signal);
    let basaltExecutable, launchCompatibility;
    const compatibleBasaltArgs = (m, options, port) => buildBasaltArgs(m, options, port, { omitFlags: launchCompatibility?.omittedFlags });
    if (isBasaltFamily(selectedEngine)) {
      basaltExecutable = engineManager.executable(selectedEngine) || (selectedEngine === 'basalt' ? enginePath() : null);
      if (!basaltExecutable) throw new Error('此引擎尚未安装，请到设置 → 推理引擎安装。');
      const generatedArgs = buildBasaltArgs(model, args, 18500, { includeExtraArgs: false });
      const fullArgs = buildBasaltArgs(model, args, 18500);
      // Reject invalid manual options before releasing a healthy active model.
      // Tuning trials must not benchmark a silently substituted candidate.
      const strictFlags = args.persist === false ? Object.keys(args.values ?? {}).map(key => ({ prefill: '--prefill', spec: '--spec', drafting: '--drafter', q4_mtp: '--drafter', ple_row_cache: '--ple-row-cache', adapt_every: '--adapt-every', resident_budget_gib: '--resident-budget-gib', checkpoint_pool_mib: '--checkpoint-pool-mib', vram_reserve_mib: '--vram-reserve-mib', ram_reserve_mib: '--ram-reserve-mib' })[key]).filter(Boolean) : [];
      launchCompatibility = await adaptBasaltLaunch({ executable: basaltExecutable, model, generatedArgs,
        extraArgs: fullArgs.slice(generatedArgs.length), strictFlags, signal });
      signal.throwIfAborted();
    }
    const active = [...instances.values()];
    // Basalt owns one active model slot. Switching model or engine must release the old
    // process first so the next launch gets the full memory budget and a clean context.
    // This also applies when the model path is unchanged but context, vision, GPU or
    // another engine option changed.
    for (const instance of active) await unload(instance.id, true);
    if (active.some(instance => !instance.external)) args = { ...args, gpuReleasePending: true };
    if (!isBasaltFamily(selectedEngine)) return loadOtherEngine(model, { ...args, engine: selectedEngine }, signal, magnitudePrepared);
    let port = Number(saved.preferences.modelPort || model.port || 18500);
    if (!(await portFree(port))) {
      try { if (selectedEngine !== 'basalt') throw new Error('此分支需要独立服务端口。'); return await attach(port, model, { context: args.context, vision: args.vision !== 'no', engine: selectedEngine }); } catch (error) {
        if (error?.code === 'BASALT_STALE_INSTANCE') throw error;
        for (port = 18500; port < 18600 && !(await portFree(port)); port++);
        if (port >= 18600) throw new Error('没有可用的模型服务端口。');
      }
    }
    const id = `basalt-${randomUUID()}`;
    const i = { id, engine: selectedEngine, model: model.id, label: model.name, apiModelId: model.alias, aliases: [model.id, model.alias], arch: QWEN4_ARCH, port, key: '', gpus: String(model.gpu).split(',').map(Number), context: args.context ?? model.max_context, requestedContext: args.context ?? model.max_context, parallel: args.parallel, vision: args.vision ? args.vision !== 'no' : model.vision_default, visionReady: true, loadProgress: { stage: 'starting', percent: null, text: '正在启动 Basalt 引擎…' }, status: 'loading', phase: 'loading', loadedAt: new Date().toISOString(), error: null, metrics: null, external: false, mcpServers: {}, mcpTimeoutS: 60 };
    const log = join(directory, `${id}.log`);
    const executable = basaltExecutable;
    if (!executable) throw new Error('此引擎尚未安装，请到设置 → 推理引擎安装。');
    i.loadProgress = { stage: 'planning', percent: null, text: '正在规划 GPU 与内存中的上下文缓存…' };
    instances.set(id, i); emit();
    const planningAbort = new AbortController();
    const planningSignal = AbortSignal.any([signal, planningAbort.signal]);
    planningLoads.set(id, planningAbort);
    let kvPlacement;
    try {
      kvPlacement = await planBasaltKvPlacement({ model, options: args, executable, port, runCommand, buildArgs: compatibleBasaltArgs, signal: planningSignal });
      planningSignal.throwIfAborted();
      if (kvPlacement?.launchValues) args = { ...args, values: { ...args.values, ...kvPlacement.launchValues } };
      for (const note of kvPlacement?.notes ?? []) logs.push({ at: new Date().toISOString(), instanceId: id, line: note });
      if (kvPlacement?.mode === 'streaming' || kvPlacement?.launchValues) {
        const generatedArgs = buildBasaltArgs(model, { ...args, kvPlacement }, port, { includeExtraArgs: false });
        const fullArgs = buildBasaltArgs(model, { ...args, kvPlacement }, port);
        launchCompatibility = await adaptBasaltLaunch({ executable, model, generatedArgs, extraArgs: fullArgs.slice(generatedArgs.length), signal: planningSignal });
      }
    } catch (error) {
      instances.delete(id); emit();
      if (planningAbort.signal.aborted) throw planningAbort.signal.reason;
      const floor = !signal.aborted && args.persist !== false && !args.kvFloorRetried && !error.kvFloorRetried && !Number(model.kv_resident)
        ? smallerKvFloor(error, args.context, args.values?.kv_pool ?? model.kv_pool) : null;
      if (floor !== null) {
        logs.push({ at: new Date().toISOString(), line: `加载前检查发现共享 KV 保底超过当前容量，按引擎建议调整为 ${floor} 词元；上下文、预填充批量和缓存精度保持不变。` });
        return load({ ...args, kvFloorRetried: true, values: { ...args.values, kv_pool: floor } }, signal);
      }
      logs.push({ at: new Date().toISOString(), line: error.message });
      throw error;
    }
    finally { planningLoads.delete(id); }
    if (kvPlacement) { args = { ...args, kvPlacement }; i.kvPlacement = kvPlacement; }
    i.launchCompatibility = { verified: launchCompatibility.verified, omittedFlags: launchCompatibility.omittedFlags, notes: launchCompatibility.notes };
    for (const line of launchCompatibility.notes) logs.push({ at: new Date().toISOString(), instanceId: id, line });
    let fd, child;
    try {
      signal.throwIfAborted();
      fd = openSync(log, 'a');
      child = spawnProcess(executable, compatibleBasaltArgs(model, args, port), { cwd: dirname(dirname(executable)), windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
      for (const note of launchCompatibility.notes) writeFileSync(fd, `[兼容检查] ${note}\n`);
    } catch (error) { instances.delete(id); emit(); throw error; }
    finally { if (fd !== undefined) closeSync(fd); }
    children.set(id, child); instanceLogs.set(id, log); instances.set(id, i); emit();
    let spawnError;
    child.once('error', e => { spawnError = e; });
    try {
      const deadline = Date.now() + 30 * 60 * 1000;
      while (Date.now() < deadline) {
        signal.throwIfAborted(); if (spawnError) throw spawnError;
        const logTail = existsSync(log) ? readFileSync(log, 'utf8').slice(-16000) : '';
        const failure = basaltStartupFailure(logTail);
        if (failure) throw new Error(`Basalt 模型加载失败：${failure}`);
        const progress = basaltLoadProgress(logTail);
        if (progress && JSON.stringify(progress) !== JSON.stringify(i.loadProgress)) { i.loadProgress = progress; emit(); }
        if (child.exitCode !== null) { const tail = readFileSync(log, 'utf8').slice(-3000); throw new Error(`Basalt 启动失败 (${child.exitCode})\n${tail}`); }
        try { const metrics = await metricsAt(port, i.requestedContext); const health = await fetcher(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }); if (health.ok && metrics.engine.model === model.alias && basaltModelReady(await health.json().catch(() => ({})), metrics)) {
          const actualVision = reportedBasaltVision(metrics) ?? reportedBasaltVision(existsSync(log) ? readFileSync(log, 'utf8').slice(-16000) : ''), requestedVision = i.vision;
          i.metrics = metrics; i.status = 'ready'; i.phase = metrics.live.state; i.context = metrics.engine.max_context; i.vision = actualVision ?? i.vision; i.visionReady = actualVision !== false; i.picturesNote = requestedVision && actualVision === false ? 'Basalt 实际以视觉关闭运行：当前引擎或视觉组件没有启用。' : undefined; i.loadProgress = undefined; defaultId ??= id;
          const stored = saved.models.find(m => m.id === model.id);
          if (args.persist !== false) Object.assign(stored, model, { engine: selectedEngine, gpu: model.gpu, port, max_context: i.requestedContext, max_running: i.parallel });
          if (args.kv != null && args.persist !== false) stored.kv = args.kv;
          if (args.vision != null && args.persist !== false) { stored.vision_default = i.vision; stored.visionChosen = true; stored.visionPrepared = i.vision || stored.visionPrepared !== false; }
          if (args.persist !== false) { saved.preferences.lastLoaded = model.id; persist(); }
          emit(); return i;
        } } catch {}
        await new Promise(resolve => setTimeout(resolve, 750));
      }
      throw new Error('模型加载超过 30 分钟，请查看引擎日志。');
    } catch (e) {
      await stopTree(child); children.delete(id); instanceLogs.delete(id); instances.delete(id);
      logs.push({ at: new Date().toISOString(), instanceId: id, line: e.message }); emit();
      // A fixed floor can exceed the space left on a busy/small card. Retry once
      // with the engine's stated capacity, keeping context and KV precision.
      // Benchmarks must measure exactly the requested parameters, so do not
      // silently substitute values during tuning (persist:false).
      const floor = !signal.aborted && args.persist !== false && !args.kvFloorRetried && !Number(model.kv_resident)
        ? smallerKvFloor(e, args.context, args.values?.kv_pool ?? model.kv_pool) : null;
      if (floor !== null) {
        logs.push({ at: new Date().toISOString(), line: `当前空闲显存不足，共享 KV 保底按引擎建议调整为 ${floor} 词元；所选上下文和缓存精度保持不变。` });
        return load({ ...args, kvFloorRetried: true, values: { ...args.values, kv_pool: floor } }, signal);
      }
      throw e;
    }
  }
  function saveModelEngine(id, input = {}) {
    const model = findModel(id), format = model.format || (/\.gguf$/i.test(model.path) ? 'gguf' : /\.strata$/i.test(model.path) ? 'strata' : 'basalt'), next = { ...model };
    if (input.magnitudeModelId !== undefined) next.magnitudeModelId = magnitudeId(input.magnitudeModelId);
    if (input.engine !== undefined) { const def = engineDefinition(input.engine); if (!def.formats.includes(format)) throw new Error(`此引擎不支持 .${format}。`); const compatible = modelEngineCompatibility(model, def.id, ENGINE_DEFINITIONS); if (!compatible.supported) throw new Error(compatible.reason); next.engine = def.id; }
    if (input.gpuLayers !== undefined) { if (input.gpuLayers !== 'auto' && (!Number.isInteger(input.gpuLayers) || input.gpuLayers < 0 || input.gpuLayers > 999)) throw new Error('GPU 层数应为 auto 或 0 到 999。'); next.gpuLayers = input.gpuLayers; }
    if (input.vision !== undefined) next.vision_default = input.vision === true;
    if (input.context !== undefined) { next.max_context = contextTokens(input.context); next.contextExplicit = true; }
    if (input.options !== undefined) {
      const options = validateModelOptions(next.engine, input.options);
      next.engineOptions = { ...model.engineOptions, [next.engine]: options };
      if (JSON.stringify(options) !== JSON.stringify(model.engineOptions?.[next.engine] ?? {})) {
        next.autotune = { ...model.autotune }; delete next.autotune[next.engine];
      }
    }
    if (input.companions !== undefined) {
      next.companions = {};
      const detected = discoverCompanions(model.path);
      for (const role of ['mmproj', 'mtp', 'ple']) { const path = String(input.companions?.[role] || detected[role] || '').trim().replace(/^"(.*)"$/, '$1'); if (!path) continue; if (!existsSync(path) || !statSync(path).isFile() || !/\.(gguf|strata|basalt)$/i.test(path)) throw new Error('辅助模型文件不存在或格式无效。'); next.companions[role] = resolve(path); }
    }
    Object.assign(saved.models.find(m => m.id === id), next); persist(); emit(); return structuredClone(next);
  }
  async function otherMetrics(instance) {
    const root = instance.baseUrl || `http://127.0.0.1:${instance.port}`, endpoint = instance.engine === 'ollama' ? '/api/ps' : '/v1/models';
    const response = await fetcher(root + endpoint, { headers: instance.key ? { authorization: `Bearer ${instance.key}` } : {}, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('引擎服务没有响应。');
    const body = await response.json();
    if (instance.engine === 'ollama') {
      const loaded = (body.models ?? []).find(m => m.name === instance.apiModelId || m.name?.replace(/:latest$/, '') === instance.apiModelId);
      if (!loaded) throw new Error('Ollama 模型已卸载。');
      if (Number.isInteger(loaded.context_length) && loaded.context_length > 0) instance.context = Math.min(instance.context, loaded.context_length);
      if (loaded.size_vram === 0) instance.gpus = [];
      if (Number.isFinite(loaded.size_vram)) instance.gpuMemoryBytes = loaded.size_vram;
    }
    if (instance.serviceConnection && !body.data?.some(m => m.id === instance.apiModelId)) throw new Error('所连接的服务模型已卸载或不再可用。');
    if (instance.engine !== 'ollama' && !body.data?.length) throw new Error('引擎尚未就绪。');
    if (['strata', 'radiance'].includes(instance.engine) && body.data?.[0]?.id) instance.apiModelId = body.data[0].id;
    // Strata serves the full dashboard separately from the OpenAI model list.
    // Reading /v1/models alone loses prefill progress, timings and request history.
    if (['strata', 'polystrata'].includes(instance.engine)) {
      try {
        const metrics = await metricsAt(instance.port, instance.requestedContext ?? instance.context, instance.context, instance.engine);
        if (metrics.live && metrics.engine) return metrics;
      } catch { /* A missing optional dashboard must not prevent an otherwise healthy server from loading. */ }
    }
    if (!instance.contextVerified && instance.engine === 'llama.cpp') {
      try { const r = await fetcher(root + '/props', { signal: AbortSignal.timeout(2000) }); if (r.ok) { const props = await r.json(); const context = props.default_generation_settings?.n_ctx; if (Number.isInteger(context) && context > 0) instance.context = Math.min(instance.context, context); instance.contextVerified = true; } } catch {}
    }
    const metrics = requestMetrics(instance, requests());
    if (instance.engine === 'llama.cpp') {
      try {
        const r = await fetcher(root + '/metrics', { headers: instance.key ? { authorization: `Bearer ${instance.key}` } : {}, signal: AbortSignal.timeout(1000) });
        if (r.ok) { const native = prometheusTelemetry(await r.text()); for (const key of ['tok_s', 'prefill_tok_s_mean']) if (native[key] > 0) metrics.live[key] = native[key]; }
      } catch { /* Disabled Prometheus: retain per-request facts. */ }
    }
    return { ...metrics, engine: { engine: instance.engine, version: engineManager.state().engines.find(e => e.id === instance.engine)?.version, model: instance.apiModelId, max_context: instance.context } };
  }
  async function loadMagnitude(model, args, signal, prepared) {
    const manager = managedMagnitude(signal);
    let linked;
    try {
      linked = await manager.load(prepared, { context: args.context, signal });
      magnitudeOpen(signal);
      if (!linked.magnitudeManaged || linked.apiModelId !== prepared.modelId || linked.config?.serviceModel !== prepared.modelId) {
        throw new Error('Magnitude 返回的精确模型 ID 与所选模型不一致，拒绝连接。');
      }
      // Manager config can contain credentials; it is not an instance property.
      const { config: linkedConfig, ...connection } = linked;
      const i = { id: `local-${randomUUID()}`, engine: 'magnitude', model: model.id, label: model.name,
        aliases: [model.id, model.alias], arch: model.architecture, gpus: [], context: args.context,
        requestedContext: args.context, parallel: 1, vision: model.vision_default === true,
        visionReady: model.vision_default === true, status: 'ready', phase: 'idle', loadedAt: new Date().toISOString(),
        error: null, mcpServers: {}, mcpTimeoutS: 60, ...connection };
      i.metrics = await otherMetrics(i);
      magnitudeOpen(signal);
      if (args.persist !== false) {
        const stored = saved.models.find(m => m.id === model.id);
        Object.assign(stored, { engine: 'magnitude', magnitudeModelId: linkedConfig.serviceModel });
        saved.preferences.lastLoaded = model.id;
        persist();
      }
      instances.set(i.id, i); defaultId = i.id;
      engineManager.recordServiceStatus('magnitude', true, '自管 Magnitude 精确模型已加载。');
      emit(); return i;
    } catch (error) {
      // load() rolls back its own failures. Once it returns, control owns rollback
      // for metrics/cancellation failures; close() already handles shutdown cleanup.
      if (linked && !closing) {
        try { await manager.unload(prepared.modelId); }
        catch (cleanup) { error.message += `；Magnitude 清理失败：${cleanup.message}`; }
      }
      engineManager.recordServiceStatus('magnitude', false, error.message);
      throw error;
    }
  }
  async function loadOtherEngine(model, args, signal, magnitudePrepared) {
    const engine = args.engine, config = { ...engineManager.config(engine), ...model.engineOptions?.[engine] }, executable = engineManager.executable(engine);
    const cards = hardwareProbe(), hardwareBackend = cards.some(card => /nvidia|cuda/i.test(`${card.vendor || ''} ${card.name || ''} ${card.backend || ''}`)) ? 'cuda' : cards.length ? 'vulkan' : 'cpu';
    args = { ...config, ...args, hardwareBackend, gpuLayers: args.gpuLayers ?? model.gpuLayers ?? config.gpuLayers ?? 'auto', parallel: Math.max(1, Math.min(6, Number(args.parallel ?? config.parallel ?? model.max_running) || 1)), context: args.context ?? model.max_context };
    const requestedLayers = args.gpuLayers;
    const adaptive = ['llama.cpp', 'ollama'].includes(engine) && requestedLayers === 'auto';
    let allocation;
    if (adaptive) {
      allocation = gpuAllocationPlan(model, args, await gpuMemoryProbe(cards));
      args = { ...args, batch: args.batch ?? allocation.batch, ubatch: args.ubatch ?? allocation.ubatch, vramReserve: allocation.reserveMiB };
    }
    if (engineDefinition(engine).service) {
      if (engine === 'magnitude') return loadMagnitude(model, args, signal, magnitudePrepared);
      let linked;try { linked = await connectServiceEngine(engineDefinition(engine), config, { fetcher, signal, model }); engineManager.recordServiceStatus(engine,true,'服务已连接。'); } catch(error) { engineManager.recordServiceStatus(engine,false,error.message); throw error; }
      const existing = [...instances.values()].find(i => i.serviceConnection && i.engine === engine && i.model === model.id); if (existing) return existing;
      const i = { id: `local-${randomUUID()}`, engine, model: model.id, label: model.name, aliases: [model.id, model.alias], arch: model.architecture, gpus: [], context: args.context, requestedContext: args.context, parallel: 1, vision: model.vision_default === true, visionReady: model.vision_default === true, status: 'ready', phase: 'idle', loadedAt: new Date().toISOString(), error: null, mcpServers: {}, mcpTimeoutS: 60, ...linked };
      i.metrics = await otherMetrics(i); instances.set(i.id, i); defaultId = i.id; const stored = saved.models.find(m => m.id === model.id); stored.engine = engine; persist(); emit(); return i;
    }
    if (!executable && !(engine === 'ollama' && config.mode === 'service')) throw new Error(`${engineDefinition(engine).name} 尚未安装，请在“设置 → 关于 → 引擎”下载或选择 EXE。`);
    let port = Number(saved.preferences.modelPort || 18500);
    while (port < 65535 && !(await portFree(port))) port++;
    if (port >= 65535) throw new Error('没有空闲服务端口。');
    const id = `local-${randomUUID()}`, vision = args.vision ? ['yes', 'on'].includes(args.vision) : model.vision_default === true;
    if (engine === 'powerinfer' && vision) throw new Error('PowerInfer 兼容接口目前只支持文本，请关闭图片识别。');
    if (engine === 'powerinfer') args.gpuLayers = 0;
    if (vision && engine === 'ollama') throw new Error('本地 GGUF 的独立 mmproj 暂不能通过 Ollama 导入，请关闭图片识别，或选择 llama.cpp / KoboldCpp。');
    if (vision && model.format === 'gguf' && !model.companions?.mmproj) throw new Error('已开启图片识别，请先选择与模型匹配的 mmproj 视觉投影器。');
    const i = { id, engine, model: model.id, label: model.name, apiModelId: engine === 'ollama' ? `basalt-${model.id}` : model.alias, aliases: [model.id, model.alias], arch: model.architecture === 'qwen4exp' && engine === 'strata' ? QWEN4_ARCH : model.architecture, port, key: '', gpus: args.gpuLayers === 'auto' ? hardwareProbe().map(card => card.index) : Number(args.gpuLayers) > 0 ? [0] : [], gpuLayers: args.gpuLayers, context: args.context ?? model.max_context, requestedContext: args.context ?? model.max_context, parallel: args.parallel ?? 1, vision, visionReady: vision, status: 'loading', phase: 'loading', loadedAt: new Date().toISOString(), error: null, metrics: null, external: engine === 'ollama' && config.mode === 'service', mcpServers: {}, mcpTimeoutS: 60 };
    if (allocation) i.gpuAllocation = { ...allocation, effectiveLayers: 'auto', retries: 0, message: '自动分配：按当前空闲显存加载，为桌面预留 '+allocation.reserveMiB+' MiB。' };
    if (i.external) { i.baseUrl = config.endpoint; i.port = Number(new URL(config.endpoint).port || 80); }
    let child, spawnError;
    const log = join(directory, `${id}.log`), env = { ...process.env, PYTHONUTF8: '1' };
    instanceLogs.set(id, log);
    i.loadProgress = { stage: 'starting', percent: null, text: '正在启动推理引擎…' };
    if (engine === 'ollama') {
      env.OLLAMA_HOST = i.baseUrl || `http://127.0.0.1:${port}`; env.OLLAMA_MODELS = join(directory, 'ollama-models');
      if (!i.external) {
        env.OLLAMA_NUM_PARALLEL = String(i.parallel || 1);env.OLLAMA_MAX_LOADED_MODELS = '1';
        env.OLLAMA_GPU_OVERHEAD = String((args.vramReserve ?? 512) * 1024 ** 2);
        if (env.OLLAMA_FLASH_ATTENTION === undefined) env.OLLAMA_FLASH_ATTENTION = 'true';
      }
      if (i.external && i.gpuAllocation) i.gpuAllocation.message = '自动分配：由独立 Ollama 服务调度；显存预留和并发以服务端配置为准。';
    }
    instances.set(id, i); emit();
    let retries = 0;
    while (true) { try {
      if (!i.external) {
        const fd = openSync(log, 'a');
        try {
          const launch = engine === 'strata' ? strataLauncher(model, { ...args, port, vision: vision ? 'yes' : 'no' }, join(directory, 'strata-models', model.id), executable) : optionalEngineLauncher(engine, model, { ...args, port, vision: vision ? 'yes' : 'no' }, join(directory, 'optional-models', model.id), executable) || (engine === 'radiance' ? radianceLauncher(model, { ...args, port }, executable, hardwareProbe()) : engine === 'powerinfer' ? powerInferLauncher(model,{...args,port},executable) : null);
          if (['strata', 'polystrata'].includes(engine) && launch) { i.strataLaunch = launch; i.strataLog = log; }
          child = spawnProcess(launch?.executable || executable, launch?.args || buildEngineArgs(engine, model, { ...args, gpuLayers: args.gpuLayers ?? model.gpuLayers }, port, { ...config, batch: args.batch ?? config.batch, ubatch: args.ubatch ?? config.ubatch }), { cwd: launch?.cwd || dirname(executable), windowsHide: true, stdio: ['ignore', fd, fd], env: { ...env, ...launch?.env } });
        }
        finally { closeSync(fd); }
        child.once('error', e => { spawnError = e; }); children.set(id, child);
      }
      if (engine === 'ollama') {
        const base = i.baseUrl || `http://127.0.0.1:${port}`;
        let available = false;
        for (let n = 0; n < 60; n++) { signal.throwIfAborted(); try { const r = await fetcher(base + '/api/version', { signal: AbortSignal.timeout(1000) }); if (r.ok) { available = true; break; } } catch {} if (spawnError) throw spawnError; if (child && child.exitCode !== null) throw new Error('Ollama 启动失败。'); await new Promise(r => setTimeout(r, 500)); }
        if (!available) throw new Error('无法连接 Ollama，请启动本机服务或选择正确的 EXE。');
        if (!executable) throw new Error('导入 GGUF 还需要 Ollama EXE，请在引擎设置中选择。');
        const modelfile = join(directory, `${model.id}.Modelfile`);
        writeFileSync(modelfile, ollamaModelDefinition(model, { ...args, context: i.context }));
        await runCommand(executable, ['create', i.apiModelId, '-f', modelfile], { windowsHide: true, env: { ...env, OLLAMA_HOST: base }, signal, timeout: 1800000, maxBuffer: 4 * 1024 ** 2 });
        const warm = await fetcher(base + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: i.apiModelId, prompt: '', stream: false, keep_alive: -1, options: { num_ctx: i.context, ...(args.gpuLayers === 'auto' ? {} : { num_gpu: Number(args.gpuLayers) }), num_thread: args.threads, num_batch: args.batch ?? 512 } }), signal: AbortSignal.any([signal, AbortSignal.timeout(1800000)]) });
        if (!warm.ok) throw new Error(`Ollama 加载失败 ${await warm.text()}`);
        const warmBody = await warm.json();if (warmBody.error) throw new Error(`Ollama 加载失败 ${warmBody.error}`);
      }
      const deadline = Date.now() + 1800000;
      while (Date.now() < deadline) {
        signal.throwIfAborted(); if (spawnError) throw spawnError;
        const progress = engineLoadProgress(readLogTail(log));
        if (progress && JSON.stringify(progress) !== JSON.stringify(i.loadProgress)) { i.loadProgress = progress; emit(); }
        if (engine === 'strata' && child?.exitCode === 0) {
          const result = strataResult(i);
          if (result?.serving === false) throw new Error(result.message || result.engine_problem || 'Strata 未能启动模型，请查看引擎日志。');
        }
        if (child && child.exitCode !== null && !(engine === 'strata' && child.exitCode === 0)) throw new Error(`引擎退出 (${child.exitCode})\n${readFileSync(log, 'utf8').slice(-4000)}`);
        try { i.metrics = await otherMetrics(i); i.status = 'ready'; i.phase = i.metrics.live.state; i.context = i.metrics.engine.max_context ?? i.context; i.loadProgress = undefined;
          if (engine === 'llama.cpp' && i.gpuAllocation && existsSync(log)) { const layers = llamaLoadedLayers(readFileSync(log, 'utf8').slice(-64000)); if (layers !== null) { i.gpuAllocation.effectiveLayers = layers; i.gpuAllocation.message = `自动分配完成：${layers === 0 ? '使用 CPU' : '显卡加载 '+layers+' 层'}，上下文 ${i.context}。`;if (layers === 0) i.gpus = []; } }
          defaultId = id;
          if (args.persist !== false) {
            const stored = saved.models.find(m => m.id === model.id);
            Object.assign(stored, { engine, max_context: i.context, max_running: i.parallel, vision_default: vision, gpuLayers: requestedLayers });
            saved.preferences.lastLoaded = model.id;
            persist();
          }
          emit(); return i; } catch {}
        await new Promise(r => setTimeout(r, 500));
      }
      throw new Error('引擎加载超时，请查看日志。');
    } catch (error) {
      await stopTree(child);children.delete(id);child = null;spawnError = null;
      if (adaptive && !args.autotuneTrial && retries < 2 && !signal.aborted && isGpuMemoryFailure(error)) {
        if (engine === 'ollama' && i.external) {
          try { await fetcher(i.baseUrl+'/api/generate', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:i.apiModelId,keep_alive:0,stream:false}),signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])}); } catch {}
        }
        allocation = gpuAllocationPlan(model, args, await gpuMemoryProbe(cards));
        const retry = gpuRetryOptions(args, allocation, retries + 1);
        if (retry) {
          args = retry;retries++;i.gpuLayers = args.gpuLayers;i.gpus = args.gpuLayers === 0 ? [] : cards.map(card => card.index);
          i.gpuAllocation = { ...allocation, effectiveLayers: args.gpuLayers, retries, message: `显存不足，自动重试：${args.gpuLayers === 0 ? '使用 CPU' : '显卡加载 '+args.gpuLayers+' 层'}，上下文保持 ${i.context}。` };
          logs.push({ at: new Date().toISOString(), instanceId: id, line: i.gpuAllocation.message });
          // Keep only the next attempt's errors in the per-process log so an
          // earlier allocation failure cannot cause unrelated retries later.
          if (existsSync(log)) writeFileSync(log, '');
          emit();continue;
        }
      }
      if (i.strataLaunch && i.strataLaunch.mode !== 'direct') await stopStrata(i).catch(e => logs.push({ at: new Date().toISOString(), instanceId: id, line: e.message }));
      instances.delete(id); if (engine === 'strata' && /not a model size|unsupported.*architecture|cannot be used as they are/i.test(error.message)) error = new Error('Strata 尚未识别此模型的量化规格或架构。已检查同目录配置；若没有可用的已准备配置，请使用兼容的 llama.cpp，或安装支持该规格的 Strata 引擎。原始详细错误见引擎日志。'); logs.push({ at: new Date().toISOString(), instanceId: id, line: error.message }); emit(); throw error;
    } }
  }
  async function measureLoaded(job, instance, abort, step = 1, profiles, rounds) {
    if (instance.requestedContext && instance.context !== instance.requestedContext) throw new Error('引擎实际上下文与所选上下文不一致，该组参数不能参与比较。');
    return measureEngine(instance, { fetcher, rounds: rounds ?? (step === 4 ? 3 : 2), profiles, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45 * 60 * 1000)]),
      onProgress: text => { job.progress = { ...(job.progress ?? {}), step, stage: 'measuring', text }; job.summary = text; emit(); } });
  }
  const getTuningCandidates = (model, args) => tuningCandidates(model, args, engineManager, recommendEngine);
  function saveAutotune(modelId, candidate, measurement) {
    const stored = saved.models.find(m => m.id === modelId); if (!stored) throw new Error('找不到要保存调优结果的模型。');
    const engine = candidate.engine;
    const allowed = new Set(MODEL_OPTION_FIELDS.filter(f => f.engines.includes(engine)).map(f => f.id));
    const options = Object.fromEntries(Object.entries(candidate).filter(([key, value]) => allowed.has(key) && value !== undefined));
    stored.engine = engine;
    stored.max_context = contextTokens(candidate.context);
    stored.contextExplicit = true;
    if (candidate.vision !== undefined) stored.vision_default = ['yes', 'on', 'gpu', 'cpu'].includes(candidate.vision);
    if (candidate.gpuLayers !== undefined) stored.gpuLayers = candidate.gpuLayers;
    if (isBasaltFamily(engine)) for (const [key, value] of Object.entries(candidate.values ?? {})) {
      if (key !== 'max_context' && (key in defaults || key in fieldMap)) stored[fieldMap[key] ?? key] = value;
    }
    if (Object.keys(options).length) stored.engineOptions = { ...(stored.engineOptions ?? {}), [engine]: { ...(stored.engineOptions?.[engine] ?? {}), ...validateModelOptions(engine, options) } };
    const savedCandidate = { ...options, ...Object.fromEntries(['engine', 'context', 'vision', 'gpuLayers', 'values', 'vramReserve'].map(key => [key, candidate[key]]).filter(([, value]) => value !== undefined)) };
    stored.autotune = { ...(stored.autotune ?? {}), [engine]: { ...savedCandidate, measurement, savedAt: new Date().toISOString() } };
    persist(); emit();
  }
  function operation(kind, args = {}) {
    if (modelFileLeases.size) throw new Error('模型文件正在转换，请等待转换完成或取消转换。');
    if ([...jobs.values()].some(j => j.state === 'running')) throw new Error('请等待当前操作完成。');
    const job = { id: randomUUID(), kind, model: args.model, state: 'running', startedAt: new Date().toISOString(), summary: '正在处理…', error: null, result: null };
    if (kind === 'autotune') job.tuningDepth = args.tuningDepth === 'extreme' ? 'extreme' : 'normal';
    const abort = new AbortController(); jobs.set(job.id, job); aborts.set(job.id, abort); emit();
    Promise.resolve().then(async () => {
      if (kind === 'load') { job.summary = '正在加载模型…'; emit(); const i = await load(args, abort.signal); job.result = { instanceId: i.id }; }
      else if (kind === 'install' || kind === 'register') {
        let m = saved.models.find(m => m.id === args.customModelId || m.id === args.model || m.alias === args.model);
        if (args.ownPath || args.gguf_dir) {
          m = importModel(args.ownPath || args.gguf_dir, args.displayName || args.custom_label);
        }
        if (!m) throw new Error('请先选择本地 .basalt、.gguf 或 .strata 模型文件。');
        job.model = m.id;
        if (kind === 'register' || args.loadAfter === false) { job.result = { modelId: m.id, format: m.format }; job.summary = '已添加到模型库，原文件保留，可在模型设置中调优。'; }
        else { const i = await load({ ...args, model: m.id }, abort.signal); job.result = { instanceId: i.id }; }
      }
      else if (kind === 'benchmark') {
        job.summary = '正在加载模型并测试预填充速度…'; emit();
        const instance = await load({ ...args, vision: 'no' }, abort.signal);
        job.result = await measureLoaded(job, instance, abort);
        job.summary = '测速完成，模型保持加载。';
      }
      else if (kind === 'autotune') {
        const model = findModel(args.model), results = [];
        const policy = tuningPolicy(args.tuningDepth);
        job.progress = { step: 1, stage: 'integrity', text: '正在检测模型文件和必需资源…', candidate: 0, candidates: 0, results: [] }; job.summary = '正在检测资源完整性…'; emit();
        const files = resolveModelFiles(model.path);
        if (!files.files?.length || files.canLoad === false) throw new Error(files.warnings?.join('；') || '模型资源不完整，无法开始调优。');
        const candidates = getTuningCandidates(model, { ...args, resumeFrom: undefined });
        if (!candidates.length) throw new Error('没有可用于调优的参数组合。');
        job.progress = { step: 1, stage: 'integrity', text: `资源检查完成，共确认 ${files.files.length} 个模型文件`, candidate: 0, candidates: candidates.length, results: [] }; emit();
        const baselineCandidate = candidates[0];
        validateModelOptions(baselineCandidate.engine, Object.fromEntries(MODEL_OPTION_FIELDS
          .filter(field => field.engines.includes(baselineCandidate.engine) && Object.hasOwn(args, field.id)).map(field => [field.id, args[field.id]])));
        const previousCandidate = getTuningCandidates(model, { engine: baselineCandidate.engine })[0];
        let requestedSettingsChanged = model.engine !== baselineCandidate.engine || candidateKey(previousCandidate) !== candidateKey(baselineCandidate) || baselineCandidate.label.includes('8 位下限');
        let signature = tuningSignature(model, engineManager.executable(baselineCandidate.engine), engineManager.config(baselineCandidate.engine), baselineCandidate, candidates);
        const checkpointDirectory = join(directory, 'autotune-checkpoints');
        const checkpointPath = id => { if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('调优续测记录无效。'); return join(checkpointDirectory, `${id}.json`); };
        let resumed = false, restoredCheckpoint = null, confirmationComplete = false;
        if (args.resumeFrom) {
          restoredCheckpoint = read(checkpointPath(args.resumeFrom));
          if (restoredCheckpoint.baselineRecovery?.values) {
            const rebuilt = getTuningCandidates(model, { ...args, values: restoredCheckpoint.baselineRecovery.values });
            Object.assign(baselineCandidate, rebuilt[0], { label: '当前设置（已恢复 KV 空间）' });
            candidates.splice(1, candidates.length - 1, ...rebuilt.slice(1));
            job.baselineRecovery = restoredCheckpoint.baselineRecovery; requestedSettingsChanged = true;
            signature = tuningSignature(model, engineManager.executable(baselineCandidate.engine), engineManager.config(baselineCandidate.engine), baselineCandidate, candidates);
          }
          results.push(...validateTuningCheckpoint(restoredCheckpoint, signature, baselineCandidate, candidates.length));
          resumed = true;
        }
        const checkpoint = () => {
          mkdirSync(checkpointDirectory, { recursive: true });
          const path = checkpointPath(job.id), temp = path + '.tmp';
          writeFileSync(temp, JSON.stringify({ schemaVersion: 1, signature, results, confirmationComplete, baselineRecovery: job.baselineRecovery ?? null, savedAt: new Date().toISOString() })); renameSync(temp, path);
          job.canResume = true;
        };
        if (!resumed) {
        job.progress = { step: 2, stage: 'baseline', text: '正在启动当前设置并测量预填充、输出速度…', candidate: 1, candidates: candidates.length, current: baselineCandidate.label, results }; job.summary = '正在测试当前设置…'; emit();
        let baselineInstance;
        try {
          baselineInstance = await load(baselineCandidate, abort.signal);
          const measurement = await measureLoaded(job, baselineInstance, abort, 2, TUNING_PROFILES, policy.discoveryRounds);
          results.push({ ...baselineCandidate, measurement, score: 0 });
          job.progress = { step: 2, stage: 'baseline-complete', text: '当前设置测试完成', candidate: 1, candidates: candidates.length, current: baselineCandidate.label, results }; emit();
        } catch (error) {
          abort.signal.throwIfAborted();
          if (isKvMemoryFailure(error) && isBasaltFamily(baselineCandidate.engine)) {
            if (baselineInstance) { await unload(baselineInstance.id, true); baselineInstance = null; }
            let recovered = false, lastError = error;
            for (const candidate of recoveryCandidates(baselineCandidate)) {
              job.progress = { step: 2, stage: 'baseline-recovery', text: '当前设置的 KV 显存不足，正在调整预填充工作空间并重新测量基准…', candidate: 1, candidates: candidates.length, results }; job.summary = job.progress.text; emit();
              try {
                baselineInstance = await load(candidate, abort.signal);
                const measurement = await measureLoaded(job, baselineInstance, abort, 2, TUNING_PROFILES, policy.discoveryRounds);
                const rebuilt = getTuningCandidates(model, { ...args, values: candidate.values });
                Object.assign(baselineCandidate, rebuilt[0], { label: '当前设置（已恢复 KV 空间）' });
                candidates.splice(1, candidates.length - 1, ...rebuilt.slice(1));
                results.push({ ...baselineCandidate, measurement, score: 0 });
                job.baselineRecovery = { reason: error.message, values: { ...candidate.values } };
                requestedSettingsChanged = true;
                signature = tuningSignature(model, engineManager.executable(baselineCandidate.engine), engineManager.config(baselineCandidate.engine), baselineCandidate, candidates);
                recovered = true; break;
              } catch (retryError) {
                abort.signal.throwIfAborted(); lastError = retryError;
                if (!isKvMemoryFailure(retryError)) break;
              } finally { if (baselineInstance) { await unload(baselineInstance.id, true).catch(() => {}); baselineInstance = null; } }
            }
            if (!recovered) throw new Error(`当前设置没有足够的 KV 显存，已尝试恢复工作空间；尚未开始候选测试，原参数未保存。${lastError.message}`);
          } else {
          results.push({ ...baselineCandidate, error: error.message, score: -Infinity });
          job.progress = { step: 2, stage: 'baseline-complete', text: '当前设置测试失败，将继续尝试候选参数', candidate: 1, candidates: candidates.length, current: baselineCandidate.label, results }; emit();
          }
        } finally { if (baselineInstance) await unload(baselineInstance.id, true).catch(() => {}); }
        job.progress = { step: 3, stage: 'candidate-sweep', text: candidates.length > 1 ? '正在逐组尝试候选参数…' : '没有额外候选组合，当前设置作为唯一候选参与比较', candidate: 1, candidates: candidates.length, current: candidates.length > 1 ? candidates[1].label : baselineCandidate.label, results }; job.summary = '正在逐组尝试参数…'; emit();
        for (let index = 0; index < candidates.length; index++) {
          if (index === 0) continue;
          abort.signal.throwIfAborted();
          if (args.tuningDepth === 'extreme' && index === Math.floor(candidates.length * .75)) refineCandidates(candidates, results, index, 6);
          if (index === candidates.length - 3) refineCandidates(candidates, results, index);
          const candidate = candidates[index];
          job.progress = { step: 3, stage: 'candidate-load', text: `正在启动第 ${index + 1}/${candidates.length} 组候选参数…`, candidate: index + 1, candidates: candidates.length, current: candidate.label, results }; job.summary = `正在逐组尝试参数：${candidate.label}`; emit();
          let instance;
          try {
            instance = await load(candidate, abort.signal);
            const measurement = await measureLoaded(job, instance, abort, 3, TUNING_PROFILES, policy.discoveryRounds);
            results.push({ ...candidate, measurement, score: 0 });
            job.progress = { step: 3, stage: 'candidate', text: `第 ${index + 1} 组候选参数测试完成`, candidate: index + 1, candidates: candidates.length, current: candidate.label, results }; emit();
          } catch (error) {
            abort.signal.throwIfAborted();
            results.push({ ...candidate, error: error.message, score: -Infinity });
            job.progress = { step: 3, stage: 'candidate', text: `第 ${index + 1} 组候选参数失败，继续测试下一组`, candidate: index + 1, candidates: candidates.length, current: candidate.label, results }; emit();
          } finally { if (instance) await unload(instance.id, true).catch(() => {}); }
        }
        } else {
          for (const step of [2, 3]) { job.progress = { step, stage: 'restored', text: `已恢复 ${results.length} 组已完成测试，准备重新复测当前设置与前三名`, candidate: results.length, candidates: candidates.length, results }; job.summary = job.progress.text; emit(); }
        }
        checkpoint();
        const usable = results.filter(item => item.measurement);
        if (!usable.length) throw new Error('所有候选参数都无法稳定加载或完成测速。');
        const baseline = results[0]?.measurement ? results[0] : null;
        const ranked = scoreMeasurements(usable);
        job.progress = { step: 4, stage: 'compare', text: '正在平衡比较预填充与输出速度，并复测最佳候选…', candidate: candidates.length, candidates: candidates.length, current: ranked[0].label, results }; job.summary = '正在确认最佳参数…'; emit();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 700);
          abort.signal.addEventListener('abort', () => { clearTimeout(timer); reject(abort.signal.reason); }, { once: true });
        });
        abort.signal.throwIfAborted();
        const confirmed = [];
        const finalists = confirmationCandidates(ranked, candidates[0], policy.finalists);
        const reusable = restorableConfirmations(restoredCheckpoint, finalists);
        for (const candidate of finalists) {
          job.progress = { step: 4, stage: 'confirm', text: `正在复测最佳候选：${candidate.label}`, candidate: candidates.length, candidates: candidates.length, current: candidate.label, results }; job.summary = `正在复测最佳参数：${candidate.label}`; emit();
          let instance;
          try {
            let confirmation = reusable.get(candidate.label);
            if (!confirmation) { instance = await load(candidate, abort.signal); confirmation = await measureLoaded(job, instance, abort, 4, TUNING_PROFILES); }
            // Confirmations decide the winner; a lucky discovery run cannot outweigh a slow recheck.
            const confirmedCandidate = { ...candidate, measurement: { ...confirmation, confirmation } };
            confirmedCandidate.confirmedScore = throughputScore(confirmedCandidate.measurement);
            confirmed.push(confirmedCandidate);
            candidate.confirmation = confirmation;
            if (candidate.label === candidates[0].label) results[0].confirmation = confirmation;
          } catch (error) {
            abort.signal.throwIfAborted();
            candidate.confirmationError = error.message;
            if (candidate.label === candidates[0].label) results[0].confirmationError = error.message;
            emit();
          } finally { if (instance) await unload(instance.id, true).catch(() => {}); }
          checkpoint();
        }
        confirmationComplete = confirmed.length === finalists.length;
        checkpoint();
        const baselineMeasurement = confirmed.find(item => item.label === candidates[0].label)?.measurement ?? null;
        if (!baselineMeasurement) throw new Error(`当前设置复测未完成，无法可靠比较，未保存新参数。${results[0]?.confirmationError ? `原因：${results[0].confirmationError}` : ''} 已完成的候选测试已保存，可重试复测。`);
        // Confirmation narrows the shortlist; it must not reject a potentially
        // useful candidate solely because the earlier baseline was noisy.
        // The interleaved actual-conversation measurements decide acceptance.
        for (const item of results) item.decision = item.error
          ? { accepted: false, reason: item.error }
          : { accepted: false, reason: '初测排名未进入最终复测' };
        results[0].decision = { accepted: true, reason: '本次测试的基准设置' };
        for (const item of confirmed) if (item.label !== candidates[0].label) {
          const stored = results.find(result => result.label === item.label);
          if (stored) stored.decision = comparisonDecision(item.measurement, baselineMeasurement, policy.minimumGain);
        }
        // Synthetic workloads order contenders, but must never veto their
        // actual-chat validation: a synthetic loser can win in conversation.
        const shortlist = confirmed.filter(item => item.label !== candidates[0].label)
          .sort((a, b) => balancedScore(b.measurement, baselineMeasurement) - balancedScore(a.measurement, baselineMeasurement));
        let chosen = null, dailyValidation = null, chosenValidation = null;
        const dailyValidations = [];
        for (const contender of shortlist) {
          const validation = { passed: false, candidate: contender.label, baseline: null, selected: null, sequence: [] };
          const dailySamples = { baseline: [], selected: [] };
          // Symmetric ABBA order limits thermal and filesystem-cache bias.
          // A rejected first finalist does not prevent other finalists being tried.
          for (const [name, candidate] of [['baseline', candidates[0]], ['selected', contender], ['selected', contender], ['baseline', candidates[0]]]) {
            job.progress = { step: 4, stage: 'daily-validation', text: `正在验证候选 ${dailyValidations.length + 1}/${shortlist.length} · 日常对话 ${validation.sequence.length + 1}/4：${candidate.label}`, candidate: candidates.length, candidates: candidates.length, current: `${candidate.label} · 日常对话验证`, results }; job.summary = job.progress.text; emit();
            let instance;
            try {
              instance = await load(candidate, abort.signal);
              const measurement = await measureLoaded(job, instance, abort, 4, [3, 2], policy.dailyRounds);
              dailySamples[name].push(...measurement.samples);
              validation[name] = { ...measurement, ...medianMeasurement(dailySamples[name]) };
              validation.sequence.push(name);
            } finally { if (instance) await unload(instance.id, true).catch(() => {}); }
          }
          const decision = comparisonDecision(validation.selected, validation.baseline, policy.minimumGain);
          validation.passed = decision.accepted;
          validation.decision = decision;
          dailyValidations.push(validation);
          dailyValidation = validation;
          const stored = results.find(item => item.label === contender.label);
          if (stored) { stored.decision = { ...decision, reason: `日常对话验证：${decision.reason}` }; stored.actualConversation = validation.selected; stored.relativeScore = balancedScore(validation.selected, validation.baseline); }
          if (validation.passed && (!chosenValidation || decision.gain > chosenValidation.decision.gain)) {
            chosen = contender; chosenValidation = validation;
          }
          // Do not stop at the first passing candidate. The shortlist is small,
          // but a later candidate can be measurably faster after the same
          // daily-dialogue validation. Choose only after every finalist has
          // completed the identical validation path.
        }
        if (chosenValidation) dailyValidation = chosenValidation;
        const reason = chosen
          ? `已启用“${chosen.label}”。${dailyValidation.decision.reason}；实际对话验证通过，参数已保存。`
          : dailyValidation
            ? `已验证 ${dailyValidations.length} 个较快候选，均未通过实际对话验证。最近候选：${dailyValidation.decision.reason}。保留基准设置。`
            : `最终复测没有确认可验证的提速候选。最佳候选：${results.find(item => item.label === confirmed.filter(item => item.label !== candidates[0].label).sort((a, b) => b.confirmedScore - a.confirmedScore)[0]?.label)?.decision?.reason || '候选复测失败或速度未超过基准'}。保留基准设置。`;
        if (chosen) {
          job.progress = { step: 4, stage: 'confirmed', text: `日常对话复测通过，综合评分 ${dailyValidation.decision.score.toFixed(1)}，预填充与生成综合提速 ${(dailyValidation.decision.gain * 100).toFixed(1)}%，最佳参数：${chosen.label}`, candidate: candidates.length, candidates: candidates.length, current: chosen.label, results };
          job.summary = '最佳参数复测通过，准备保存…'; emit();
        } else {
          job.progress = { step: 4, stage: 'confirmed', text: '复测没有确认稳定提速，将保留当前参数', candidate: candidates.length, candidates: candidates.length, current: baseline?.label ?? '当前设置', results };
          job.summary = '没有候选项稳定超过当前设置，保留当前参数…'; emit();
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        abort.signal.throwIfAborted();
        job.progress = { step: 5, stage: 'save', text: chosen ? '正在保存最佳参数并重新加载启用…' : '正在重新加载并保留当前参数…', candidate: candidates.length, candidates: candidates.length, current: chosen?.label ?? baseline?.label ?? '当前设置', results };
        job.summary = chosen ? '正在保存并启用最佳参数…' : '正在保留当前参数并重新加载…'; emit();
        const selected = chosen ?? candidates[0];
        const loaded = await load({ ...selected, persist: false }, abort.signal);
        abort.signal.throwIfAborted();
        if (chosen || requestedSettingsChanged) saveAutotune(model.id, selected, dailyValidation?.selected && chosen ? dailyValidation.selected : baselineMeasurement);
        job.result = { engine: selected.engine, model: model.name, improved: !!chosen, reason, baselineRecovery: job.baselineRecovery ?? null, tuningDepth: job.tuningDepth, baselineAdjusted: baselineCandidate.values?.kv === 'int8' && model.kv === 'nvfp4' || baselineCandidate.label.includes('8 位下限'), baseline: dailyValidation?.baseline ?? baselineMeasurement, chosen: chosen ? dailyValidation.selected : dailyValidation?.baseline ?? baselineMeasurement, dailyValidation, dailyValidations, candidates: results.map(item => ({ label: item.label, score: item.score, relativeScore: item.relativeScore, actualConversation: item.actualConversation, error: item.error, decision: item.decision, confirmationError: item.confirmationError, confirmation: item.confirmation, measurement: item.measurement, context: item.context, gpuLayers: item.gpuLayers, values: item.values, batch: item.batch, prefill: item.prefill })), saved: chosen ?? (requestedSettingsChanged ? selected : null), resumedFrom: args.resumeFrom ?? null, instanceId: loaded.id, testedAt: new Date().toISOString() };
        job.summary = chosen ? '调优完成，已应用稳定提速参数。' : '调优完成，候选设置未能稳定超过当前参数，已保留原设置。';
      }
      else if (kind === 'remove') { if ([...instances.values()].some(i => i.model === args.model)) throw new Error('请先卸载模型。'); saved.models = saved.models.filter(m => m.id !== args.model); persist(); job.summary = '已移除模型记录，模型文件保留。'; }
      else if (kind === 'update-engine') {
        const progress = value => {
          job.step = value.step; job.summary = value.summary;
          if (value.total) job.result = { install: { download: { percent: value.downloaded / value.total * 100, done_gb: value.downloaded / 1e9, total_gb: value.total / 1e9 } } };
          emit();
        };
        let previousExecutable = ''; try { previousExecutable = enginePath(); } catch {}
        const result = await engineInstaller({ enginesDirectory: join(dirname(legacyFile), 'engines'), previousExecutable, installedVersion: state().installed.engine.version, fetcher, signal: abort.signal, onProgress: progress });
        abort.signal.throwIfAborted();
        if (!result.current) { saved.engine = result.executable; saved.engineVersion = result.version; persist(); }
        job.result = result;
        job.summary = result.current ? 'Basalt 引擎已是最新版本。' : 'Basalt 引擎已安装，下次加载模型时使用新版本。当前模型继续运行。';
      }
      else if (kind === 'update-strata') {
        if (!appUpdater || appUpdater.unavailable) throw new Error('请在 Basalt 桌面客户端中执行更新。');
        const checked = await appUpdater.check();
        if (!checked.available) { job.summary = 'Basalt 客户端已是最新版本。'; }
        else {
          job.appUpdateFrom = state().version; job.appUpdateTo = checked.version;
          job.summary = '正在后台下载并验证 Basalt 客户端…'; emit();
          await appUpdater.download({ signal: abort.signal, onProgress: status => {
            job.result = { install: { download: { percent: status.total > 0 ? status.downloaded / status.total * 100 : 0, done_gb: (status.downloaded ?? 0) / 1e9, total_gb: (status.total ?? 0) / 1e9 } } }; emit();
          } });
          while (requests().some(request => ['queued', 'generating'].includes(request.state)) || [...instances.values()].some(i => i.status === 'loading' || (i.metrics?.live?.running ?? 0) > 0 || ['reading', 'generating', 'thinking'].includes(i.phase))) {
            abort.signal.throwIfAborted(); job.summary = '更新已准备好，等待当前模型任务完成…'; emit();
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          await beforeUpdate(); abort.signal.throwIfAborted();
          const models = [...instances.values()].filter(i => !i.external).map(i => ({ model: i.model, context: i.context, parallel: i.parallel, gpus: i.gpus, vision: i.vision ? 'yes' : 'no' }));
          writeFileSync(resumeFile, JSON.stringify({ at: new Date().toISOString(), models }));
          job.summary = '正在静默安装 Basalt，安装后将重新打开…'; emit();
          await appUpdater.apply({ signal: abort.signal });
        }
      }
      else throw new Error('此操作需要对应的 Basalt 引擎支持，当前版本未提供。');
      job.state = 'done'; if (!['register', 'remove', 'update-engine', 'update-strata', 'benchmark', 'autotune'].includes(kind) && !(kind === 'install' && args.loadAfter === false)) job.summary = '已完成';
    }).catch(async e => { if (kind === 'update-strata') { try { unlinkSync(resumeFile); } catch {} await afterUpdate().catch(() => {}); } job.state = abort.signal.aborted || e.code === 'BASALT_LOAD_CANCELLED' ? 'cancelled' : 'error'; job.error = e.message; job.summary = e.message; if (e.magnitudeSelection) job.result = { ...job.result, magnitudeSelection: e.magnitudeSelection }; }).finally(() => { aborts.delete(job.id); emit(); });
    return structuredClone(job);
  }
  function strataResult(i) {
    try { for (const line of readFileSync(i.strataLog, 'utf8').split(/\r?\n/).reverse()) { try { const value = JSON.parse(line); if (value && typeof value === 'object' && ('profile' in value || 'serving' in value)) return value; } catch {} } } catch {}
    return null;
  }
  async function stopStrata(i) {
    const launch = i.strataLaunch, result = strataResult(i), profile = result?.profile || result?.result?.profile;
    // Each model has its own private runtime directory, including while launch is still preparing it.
    const args = profile ? ['runtime', 'stop', '--profile', profile, '--output', 'json'] : ['launch', '--stop', '--output', 'json'];
    await runCommand(launch.executable, [launch.args[0], ...args], { cwd: launch.cwd, env: { ...process.env, ...launch.env }, windowsHide: true, timeout: 60000 });
  }
  async function unload(id, force = false) {
    const i = instances.get(id); if (!i) throw new Error('模型连接已结束。');
    if (i.status === 'unloading') throw new Error('模型正在卸载，请等待当前操作完成。');
    if (!force && i.metrics?.live?.running > 0) throw new Error('请先停止正在生成的回答。');
    const previousStatus = i.status, previousError = i.error;
    planningLoads.get(id)?.abort(Object.assign(new Error('模型加载已取消。'), { code: 'BASALT_LOAD_CANCELLED' }));
    i.status = 'unloading'; emit();
    try {
      if (i.engine === 'strata' && i.strataLaunch && i.strataLaunch.mode !== 'direct') {
        await stopStrata(i);
      } else if (i.engine === 'ollama' && i.external) {
        const response = await fetcher((i.baseUrl || `http://127.0.0.1:${i.port}`) + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: i.apiModelId, keep_alive: 0, stream: false }), signal: AbortSignal.timeout(60000) });
        if (!response.ok) throw new Error('Ollama 尚未完成卸载。');
      } else if (i.magnitudeManaged && i.engine === 'magnitude') {
        if (!magnitudeManager) throw new Error('Magnitude 所有权已丢失，拒绝卸载外部服务。');
        await magnitudeManager.unload(i.apiModelId);
      } else if (i.serviceConnection) {
        // The deployment environment owns this service; disconnect without unloading or stopping it.
      } else if (i.external) {
        const response = await fetcher(`http://127.0.0.1:${i.port}/unload`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${i.port}` }, body: '{}', signal: AbortSignal.timeout(60000) });
        if (!response.ok) throw new Error(`Basalt 暂时不能卸载模型 (${response.status})`);
      } else await stopTree(children.get(id));
    } catch (error) {
      if (instances.get(id) === i) { i.status = previousStatus; i.error = previousError; emit(); }
      throw error;
    }
    children.delete(id); instanceLogs.delete(id); instances.delete(id); if (defaultId === id) defaultId = readyInstances()[0]?.id ?? null; emit(); return state();
  }
  function effectiveBasaltModel(model) { const m = { ...model }; for (const [key, value] of Object.entries(m.autotune?.basalt?.values ?? {})) if (key !== 'max_context' && (key in defaults || key in fieldMap)) m[fieldMap[key] ?? key] = value; return m; }
  function settings(id) { const m = effectiveBasaltModel(findModel(id)); return { model: id, values: Object.fromEntries(fields.map(f => [f.id, m[fieldMap[f.id] ?? f.id] ?? null])), mcp: {}, restartNeeded: true, speedSwitches: [], modelFile: { engine: m.engine || recommendEngine(m.format || (/\.gguf$/i.test(m.path) ? 'gguf' : /\.strata$/i.test(m.path) ? 'strata' : 'basalt'), engineManager.state().defaultEngine), format: m.format ?? (/\.gguf$/i.test(m.path) ? 'gguf' : 'basalt'), architecture: m.architecture ?? null, path: m.path, context: m.sourceContext ?? null, canLoad: true } }; }
  function updatedModel(model, { values = {}, base = {} }) { const next = { ...model }; for (const f of fields) { if (!(f.id in values) || JSON.stringify(values[f.id]) === JSON.stringify(base[f.id])) continue; const v = values[f.id]; if (v === null) continue; if (f.id === 'prefill') { if (v !== 'auto' && !(/^[0-9]+$/.test(String(v)) && Number.isInteger(Number(v)) && Number(v) >= 128 && Number(v) <= 1048576)) throw new Error('提示词预填充批量应为 auto 或 128 到 1048576 的整数。'); next.prefill = v === 'auto' ? 'auto' : Number(v); continue; } if (f.type === 'number' && (!Number.isFinite(v) || v < f.min || v > f.max)) throw new Error(`${f.label} 超出允许范围。`); if (f.choices && !f.choices.includes(v)) throw new Error(`${f.label} 的选项无效。`); next[fieldMap[f.id] ?? f.id] = v; } return next; }
  function save(id, args) { const model = saved.models.find(m => m.id === id); findModel(id); Object.assign(model, updatedModel(effectiveBasaltModel(model), args));
    if (fields.some(field => args.values?.[field.id] != null && JSON.stringify(args.values[field.id]) !== JSON.stringify(args.base?.[field.id]))) {
      model.autotune = { ...model.autotune }; delete model.autotune.basalt;
    }
    persist(); emit(); return settings(id); }
  const pref = (name, value) => { saved.preferences[name] = value; persist(); return value; };
  return {
    importModel,
    magnitudeModels,
    modelFilesBusy: () => modelFileLeases.size > 0,
    acquireModelFiles: ids => {
      if (modelFileLeases.size || [...jobs.values()].some(job => job.state === 'running')) throw new Error('请等待当前操作完成。');
      for (const id of ids) {
        findModel(id);
        if ([...instances.values()].some(instance => instance.model === id)) throw new Error('请先卸载需要转换的模型。');
      }
      const token = randomUUID(); modelFileLeases.add(token);
      return () => modelFileLeases.delete(token);
    },
    forgetConvertedSources: ids => {
      if (!modelFileLeases.size) throw new Error('转换文件锁已失效。');
      saved.models = saved.models.filter(model => !ids.includes(model.id)); persist(); emit();
    },
    modelOptions: engine => MODEL_OPTION_FIELDS.filter(f => f.engines.includes(engine)), rescanModel: id => { const model = findModel(id); const updated = importModel(model.path, model.name); return updated; },
    checkUpdates: async () => { const [result, all] = await Promise.all([checkBasaltUpdates({ appVersion: state().version, engineVersion: state().installed.engine.version, appUpdater, fetcher }), engineManager.checkAll()]); return {...result, engines: all.engines}; },
    state, refresh: async () => { await started; return state(); }, poll, hasPollTimer: () => true, hasMcpClient: () => false, readyInstances, resolveInstance, defaultInstanceId: () => defaultId, hasLive: () => readyInstances().length > 0, hasActiveWork: () => [...instances.values()].some(i => i.status === 'loading' || ['reading', 'generating', 'thinking'].includes(i.phase)),
    clientSettings: () => ({ setupComplete: saved.preferences.setupComplete === true, modelDirectory: currentModelsDirectory(), defaultEngine: engineManager.state().defaultEngine }), saveClientSettings: input => { Object.assign(saved.preferences, input); persist(); emit(); return { setupComplete: saved.preferences.setupComplete === true, modelDirectory: currentModelsDirectory(), defaultEngine: engineManager.state().defaultEngine }; },
    engineManager, modelStatus, models: () => saved.models.map(m => ({ ...m, ...modelStatus(m), engineCompatibility: Object.fromEntries(ENGINE_DEFINITIONS.map(e => [e.id, modelEngineCompatibility(m, e.id, ENGINE_DEFINITIONS)])), engine: m.engine || recommendEngine(m.format || (/\.gguf$/i.test(m.path) ? 'gguf' : /\.strata$/i.test(m.path) ? 'strata' : 'basalt'), engineManager.state().defaultEngine) })), saveModelEngine, operation, unload, activityChanged: emit, setDefault: id => { defaultId = resolveInstance(id).id; emit(); return state(); }, cancel: async id => { aborts.get(id)?.abort(); return state(); },
    settings, save, settingsHints: async () => ({}), settingsFile: id => ({ model: id, path: file, name: basename(file), note: 'Basalt 模型配置', valid: true }), openSettingsFile: async () => { execFile('notepad.exe', [file], { windowsHide: true }, () => {}); return { path: file }; },
    configure: async () => state(), logs: () => {
      const output = [...logs];
      for (const i of instances.values()) {
        const path = join(directory, `${i.id}.log`);
        if (existsSync(path)) {
          try { for (const line of readFileSync(path, 'utf8').slice(-64000).split(/\r?\n/).filter(Boolean).slice(-300)) output.push({ at: i.loadedAt, instanceId: i.id, line }); } catch {}
        }
      }
      return output.slice(-300);
    }, benchmarkReport: () => null, hasPendingResume: () => false, writeUpdateResume: () => {}, dismissRestart: () => state(),
    plan: async args => ({ plan: { allowed: true, model: args.model, context: args.context, summary: '加载本地 Basalt 模型' } }), resetPlan: async args => ({ model: args.model, changes: [] }),
    localPreview: async path => { try { const info = resolveModelFiles(path); return { setup_path: info.path, model_dir: dirname(info.path), file_kind: info.format, file_count: info.files.length, total_bytes: info.bytes, file_set_status: 'plausible', reads_pictures: info.readsPictures, issues: [], messages: info.warnings, candidate_selection: { family: 'qwen4-35b-a3b', model: 'Balanced', custom: true, suggested_label: info.name } }; } catch (error) { return { file_count: 0, total_bytes: 0, file_set_status: 'invalid', issues: [error.message], plain_issues: [error.message], candidate_selection: null }; } },
    ramReserve: () => ({ gib: saved.preferences.ramReserve ?? null }), saveRamReserve: gib => { if (gib !== null && (!Number.isFinite(gib) || gib < 0 || gib > 1024)) throw new Error('预留内存必须在 0 到 1024 GiB 之间。'); return { gib: pref('ramReserve', gib) }; },
    modelPort: () => ({ port: saved.preferences.modelPort ?? null, defaultPort: 18500, activePorts: [...instances.values()].map(i => i.port) }), saveModelPort: port => { if (port !== null && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('端口必须在 1024 到 65535 之间。'); return { port: pref('modelPort', port), defaultPort: 18500 }; },
    downloadSource: () => ({ source: saved.preferences.source ?? 'auto', choices: ['auto', 'huggingface', 'modelscope'] }), saveDownloadSource: source => ({ source: pref('source', source) }),
    autoLoad: () => ({ enabled: saved.preferences.autoLoad === true, lastLoaded: saved.preferences.lastLoaded ? { model: saved.preferences.lastLoaded } : null }), saveAutoLoad: enabled => ({ enabled: pref('autoLoad', enabled) }),
    promptCacheSpread: () => ({ enabled: false, customized: false }), savePromptCacheSpread: () => { throw new Error('此选项需要 Basalt 对应的引擎接口。'); },
    tuneStatus: async () => ({ running: false, applied: false }), tuneEffective: async () => ({ applied: false }), tuneOff: async () => ({ applied: false }), tunePresets: { list: async () => ({ presets: [] }), undoFor: async () => ({ applied: false }), action: async () => { throw new Error('当前 Basalt 不支持 Strata 自动调优。'); } },
    interruptedMove: async () => null, setDownloadDirectory: () => { throw new Error('模型使用原文件位置。'); },
    close: () => {
      if (closePromise) return closePromise;
      closing = true; engineManager.close(); clearInterval(timer);
      for (const a of aborts.values()) a.abort();
      for (const a of planningLoads.values()) a.abort(Object.assign(new Error('模型加载已取消。'), { code: 'BASALT_LOAD_CANCELLED' }));
      closePromise = (async () => {
        const errors = [];
        // Start shutdown immediately, including discovery-only/pending managers.
        const magnitudeClosed = magnitudeManager ? Promise.resolve().then(() => magnitudeManager.close()).catch(error => ({ errors: [error] })) : null;
        for (const i of instances.values()) if (i.engine === 'strata' && i.strataLaunch) await unload(i.id).catch(() => {});
        await Promise.all([...children.values()].map(stopTree));
        if (magnitudeClosed) errors.push(...((await magnitudeClosed)?.errors ?? []));
        for (const error of errors) logs.push({ at: new Date().toISOString(), line: `Magnitude 关闭失败：${error.message || error}` });
        instances.clear(); defaultId = null;
        return { errors };
      })();
      return closePromise;
    },
  };
}



