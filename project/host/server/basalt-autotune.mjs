import { isBasaltFamily } from './basalt-engine-catalog.mjs';
import { contextTokens } from './basalt-model-options.mjs';
import { readGGUF } from './gguf.mjs';
import { inspectBasaltModel } from './basalt-model-files.mjs';
import { availableParallelism } from 'node:os';
import { readFileSync, existsSync } from 'node:fs';
import { basaltKvFloor } from './basalt-memory.mjs';

const unique = values => [...new Set(values.filter(value => value !== undefined && value !== null))];
const stable = value => JSON.stringify(value, Object.keys(value).sort());
export function candidateKey(candidate) {
  const { label, model, persist, ...options } = candidate;
  // Speculative token counts have no effect when draft decoding is disabled.
  if (options.drafting === 'off') delete options.spec;
  if (isBasaltFamily(options.engine) && (options.values?.drafting === 'off' || options.values?.q4_mtp === 'off')) {
    const values = { ...options.values }; delete values.spec; options.values = values;
  }
  // --fit-target is inactive with a manual layer count. Such a no-op must not
  // consume another test slot, including when combining the measured winners.
  if (options.engine === 'llama.cpp' && options.gpuLayers !== 'auto') delete options.vramReserve;
  if (options.engine === 'llama.cpp') {
    if (options.mlock === false) delete options.mlock;
    if (options.cpuMoe === false) delete options.cpuMoe;
    if (options.mmap === true) delete options.mmap;
  }
  return JSON.stringify(Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, value && typeof value === 'object' ? stable(value) : value])));
}
export function candidateCount(engine, depth = 'normal') {
  if (depth === 'extreme') {
    if (['llama.cpp', 'ollama'].includes(engine)) return 64;
    if ((isBasaltFamily(engine) || engine === 'strata')) return 48;
    return 32;
  }
  return ['llama.cpp', 'ollama'].includes(engine) ? 20 : 15;
}
export const TUNING_PROFILES = [0, 1, 3, 2];
export function tuningPolicy(depth = 'normal') {
  return { discoveryRounds: depth === 'normal' ? 1 : 2, dailyRounds: depth === 'normal' ? 1 : 2,
    minimumGain: depth === 'normal' ? .01 : .03, finalists: depth === 'extreme' ? 6 : 3 };
}
const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b), n = sorted.length;
  return n ? n % 2 ? sorted[n >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2 : null;
};

// A prepared Strata model can carry important launch values in its signed-off
// config while the Basalt profile only stores UI overrides. Preserve those
// effective values as the true baseline before exploring alternatives.
function preparedStrataOptions(model) {
  if (!model.strataConfig?.path) return {};
  try {
    const config = JSON.parse(readFileSync(model.strataConfig.path, 'utf8').replace(/^\uFEFF/, ''));
    const args = Array.isArray(config.args) ? config.args : Array.isArray(config.user_args) ? config.user_args : [];
    const fields = { '--spec': 'spec', '--prefill': 'prefill', '--vram-reserve-mib': 'vramReserve',
      '--ram-keep-gib': 'ramKeep', '--ple-row-cache': 'pleRowCache', '--ple-inflight': 'pleInflight',
      '--ple-io': 'pleIo', '--kv-resident': 'kvResident', '--kv': 'kv' };
    const options = {};
    for (let i = 0; i < args.length - 1; i++) if (fields[args[i]]) {
      const key = fields[args[i]], raw = args[++i];
      options[key] = key === 'pleIo' || key === 'kv' ? raw : Number.isFinite(Number(raw)) ? Number(raw) : raw;
    }
    if (config.drafting) options.drafting = config.drafting;
    options.__draftingAvailable = Boolean((typeof config.qwen4_mtp === 'string' && existsSync(config.qwen4_mtp)) ||
      (typeof model.companions?.mtp === 'string' && existsSync(model.companions.mtp)));
    options.__pleAvailable = Boolean((typeof model.companions?.ple === 'string' && existsSync(model.companions.ple)) ||
      args.some((value, index) => value === '--ple-gguf' && typeof args[index + 1] === 'string' && existsSync(args[index + 1])));
    return options;
  } catch { return {}; }
}

const around = (value, factors, bounds = [1, Number.MAX_SAFE_INTEGER]) => {
  const current = Number(value);
  return Number.isFinite(current) ? factors.map(factor => Math.max(bounds[0], Math.min(bounds[1], Math.round(current * factor)))) : [];
};

export function tuningCandidates(model, args, engineManager, recommendEngine) {
  const depth = args.tuningDepth === 'extreme' ? 'extreme' : 'normal';
  const requested = { ...args }; delete requested.tuningDepth; delete requested.resumeFrom;
  const engine = requested.engine || model.engine || recommendEngine(model.format || 'gguf', engineManager.state().defaultEngine);
  if (!isBasaltFamily(engine) && !['strata', 'llama.cpp', 'ollama', 'koboldcpp', 'powerinfer'].includes(engine)) throw new Error('此引擎使用独立服务，当前接口不能更改加载参数，暂不支持自动调优。');
  const config = engineManager.config(engine), tuned = model.autotune?.[engine] ?? {}, options = model.engineOptions?.[engine] ?? {};
  const prepared = engine === 'strata' ? preparedStrataOptions(model) : {};
  const draftingAvailable = Boolean(prepared.__draftingAvailable || (typeof model.companions?.mtp === 'string' && existsSync(model.companions.mtp)));
  const pleAvailable = Boolean(prepared.__pleAvailable || (typeof model.companions?.ple === 'string' && existsSync(model.companions.ple)));
  delete prepared.__draftingAvailable;
  delete prepared.__pleAvailable;
  const base = { ...prepared, ...Object.fromEntries(Object.entries(tuned).filter(([key]) => !['measurement', 'savedAt'].includes(key))), ...options, ...requested,
    model: model.id, engine, context: contextTokens(args.context ?? model.max_context),
    gpuLayers: args.gpuLayers ?? model.gpuLayers ?? config.gpuLayers ?? 'auto',
    vision: args.vision ?? (model.vision_default ? 'yes' : 'no'), persist: false, autotuneTrial: true,
    values: { ...(tuned.values ?? {}), ...(requested.values ?? {}) } };
  if (isBasaltFamily(engine)) base.values = { prefill: model.prefill ?? 'auto', spec: model.spec ?? 8, kv: model.kv ?? 'nvfp4',
    resident_budget_gib: model.resident_budget_gib ?? 14,
    ...(model.kv_resident !== undefined ? { kv_resident: model.kv_resident } : {}), ram_reserve_mib: model.ram_reserve_mib ?? 0,
    checkpoint_pool_mib: Math.max(256, model.checkpoint_pool_mib ?? 256), kv_pool: basaltKvFloor(base.context, model.kv_pool ?? 16384),
    vram_reserve_mib: Math.max(256, model.vram_reserve_mib || 512), ...base.values };
  if (['llama.cpp', 'ollama', 'koboldcpp', 'powerinfer'].includes(engine)) base.threads ??= config.threads ?? 4;
  if (['llama.cpp', 'ollama'].includes(engine)) base.batch ??= config.batch ?? 512;
  if (engine === 'llama.cpp') { base.ubatch ??= config.ubatch ?? 128; base.flashAttention ??= 'auto'; base.cacheK ??= 'f16'; base.cacheV ??= 'f16'; base.vramReserve ??= 512; base.mmap ??= true; }
  // Keep the tested/saved KV precision at or above the requested 8-bit floor.
  // Engine names differ: Basalt uses int8, Strata uses fp8, llama.cpp uses q8_0.
  // Keep the current setting as the baseline when it already meets the floor.
  let kvFloorApplied = false;
  if (isBasaltFamily(engine) && !['int8', 'fp16'].includes(base.values.kv)) { base.values.kv = 'int8'; kvFloorApplied = true; }
  if (engine === 'strata' && !['fp8', 'int8', 'fp16'].includes(base.kv)) { base.kv = 'fp8'; kvFloorApplied = true; }
  if (engine === 'llama.cpp') {
    for (const key of ['cacheK', 'cacheV']) if (!['q8_0', 'f16'].includes(base[key])) { base[key] = 'q8_0'; kvFloorApplied = true; }
  }
  const baselineLabel = kvFloorApplied ? '当前设置（KV 精度提升至 8 位下限）' : '当前设置';
  const candidates = [{ ...base, label: baselineLabel }], seen = new Set([candidateKey(base)]);
  const add = (patch, label) => {
    const candidate = { ...base, ...patch, values: { ...base.values, ...(patch.values ?? {}) }, label };
    if (isBasaltFamily(engine) && Number(candidate.values.vram_reserve_mib) < 256) return;
    if (candidate.ubatch > candidate.batch && candidate.batch) return;
    const key = candidateKey(candidate);
    if (!seen.has(key)) { seen.add(key); candidates.push(candidate); }
  };
  const axis = (key, values, name, nested = false) => unique(values).map(value => [nested ? { values: { [key]: value } } : { [key]: value }, `${name} ${value}`]);
  const pairedAxis = (patches, name) => patches.map(([patch, label]) => [patch, `${name} ${label}`]);
  let basaltDraftModes = model.draftModes;
  if (isBasaltFamily(engine) && model.path && existsSync(model.path) && /\.basalt$/i.test(model.path)) {
    try { basaltDraftModes = inspectBasaltModel(model.path).draftModes; } catch {}
  }
  const basaltDraftAxis = pairedAxis([...(basaltDraftModes ?? ['mtp']), 'off']
    .filter(mode => mode !== (base.values?.drafting ?? model.drafter ?? 'auto') &&
      (mode !== 'off' || ['mtp', 'dmtp'].includes(base.values?.drafting ?? model.drafter)))
    .map(mode => [{ values: { drafting: mode } }, mode]), '草稿预测模式');
  const strataDraftAxis = pairedAxis(unique([4, 8, 16]).filter(spec => spec <= base.context)
    .map(spec => [{ drafting: 'mtp', spec }, `${spec} 词元`]), 'MTP 草稿');
  const kvPrecisionAxis = isBasaltFamily(engine) ? axis('kv', ['int8', 'fp16'], 'KV 缓存精度', true)
    : engine === 'strata' ? axis('kv', ['fp8', 'int8', 'fp16'], 'KV 缓存精度')
      : engine === 'llama.cpp' ? pairedAxis(['f16', 'q8_0'].map(value => [{ cacheK: value, cacheV: value }, `K/V 缓存 ${value}`]), 'KV 缓存精度') : [];
  let axes;
  if ((isBasaltFamily(engine) || engine === 'strata')) {
    const nested = isBasaltFamily(engine);
    // Sample the full range early; linear truncation used to test only tiny prefill sizes.
    axes = [axis('prefill', unique([...around(base.values?.prefill ?? base.prefill, depth === 'extreme' ? [.25, .375, .5, .625, .75, .875, 1.125, 1.25, 1.5, 1.75, 2, 3, 4] : [.5, .75, 1.25, 1.5, 2], [128, base.context]), 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 8192, 16384, 32768, 65536]).filter(n => n <= base.context), '预填充批量', nested),
      axis('spec', (model.drafting_default === false || (base.drafting === 'off' && !draftingAvailable) || base.values?.drafting === 'off') ? [] : unique([0, ...around(base.values?.spec ?? base.spec, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, .75, 1.25, 1.5, 2], [1, 64]), 1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64]), '推测词元', nested),
      axis(nested ? 'vram_reserve_mib' : 'vramReserve', unique([0, ...around(nested ? base.values?.vram_reserve_mib : base.vramReserve, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [0, 131072]), 128, 256, 384, 512, 768, 1024, 1536, 2048, 4096]), '预留显存 MiB', nested),
      nested ? axis('resident_budget_gib', unique([1, 2, 4, 8, 12, 14, 16, 20, 24, 32, ...around(base.values.resident_budget_gib, depth === 'extreme' ? [.5, .75, 1.25, 1.5, 2, 3, 4] : [.75, 1.5, 2], [1, 1024])]), '专家缓存 GiB', true)
        : axis('kvResident', unique([0, ...around(base.kvResident, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [0, base.context]), Math.min(1024, base.context), Math.min(4096, base.context), Math.min(16384, base.context), Math.min(65536, base.context), Math.min(262144, base.context)]), '常驻 KV 词元'),
      ...(nested ? [axis('kv_resident', unique([0, ...around(base.values.kv_resident ?? Math.min(8192, base.context), depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [0, base.context]), 1024, 4096, 8192, 16384, 32768, 65536, 131072]), '常驻 KV 词元', true),
        axis('ram_reserve_mib', unique([0, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, ...around(base.values.ram_reserve_mib, depth === 'extreme' ? [.5, 1.25, 1.5, 2, 3] : [.5, 1.5, 2], [0, 131072])]), '系统内存预留 MiB', true),
        axis('checkpoint_pool_mib', unique([Math.max(256, base.values.checkpoint_pool_mib), 512, 768, 1024, 2048, 4096, 8192, ...around(base.values.checkpoint_pool_mib, depth === 'extreme' ? [1.25, 1.5, 2, 3] : [1.5, 2], [256, 8192])]), '检查点缓存 MiB', true)] : []),
      ...(nested && model.drafting_default !== false && basaltDraftAxis.length ? [basaltDraftAxis] : []),
        ...(!nested ? [axis('ramKeep', unique([0, ...around(base.ramKeep, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [0, 1024]), 1, 2, 4, 8, 16, 24, 32]), '系统内存预留 GiB'),
        ...(pleAvailable ? [axis('pleRowCache', unique([0, ...around(base.pleRowCache, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [0, 16777216]), 16384, 32768, 65536, 131072, 262144, 524288, 1048576, 4194304]), 'PLE 行缓存'),
          axis('pleInflight', unique(around(base.pleInflight, depth === 'extreme' ? [.25, .5, .75, 1.25, 1.5, 2, 3, 4] : [.5, 1.5, 2], [1, 4096]).concat([16, 32, 64, 128, 256, 512, 1024, 2048, 4096])), 'PLE 并行读取'),
          axis('pleIo', ['direct', 'mmap', 'ram'], 'PLE 读取方式')] : []),
        ...(draftingAvailable && strataDraftAxis.length ? [strataDraftAxis] : [])] : []),
      ...(kvPrecisionAxis.length ? [kvPrecisionAxis] : [])];
  } else {
    let count = Number(model.layerCount), architecture = String(model.architecture || '');
    if (/\.gguf$/i.test(model.path || '')) { try {
      const metadata = readGGUF(model.path).metadata, detected = metadata['general.architecture'];
      count ||= Number(metadata[`${detected}.block_count`]); architecture ||= String(detected || '');
      model = { ...model, isMoe: model.isMoe === true || /moe|expert/i.test(architecture) || Number(metadata[`${detected}.expert_count`] || metadata[`${detected}.expert_used_count`]) > 1 };
    } catch {} }
    const isMoe = model.isMoe === true || /moe|expert/i.test(architecture);
    const fineFactors = depth === 'extreme' ? [.25, .375, .5, .625, .75, .875, 1.125, 1.25, 1.5, 1.75, 2, 3, 4] : [.5, .75, 1.25];
    const layerChoices = Number.isInteger(count) && count > 0
      ? unique(['auto', ...around(base.gpuLayers === 'auto' ? count : base.gpuLayers, fineFactors, [0, count]), count, 0]) : unique(['auto', ...around(base.gpuLayers === 'auto' ? 32 : base.gpuLayers, fineFactors, [0, 999]), 999, 128, 64, 32, 16, 8, 0]);
    const threads = Number(base.threads);
    axes = [axis('gpuLayers', layerChoices, 'GPU 层数'),
      axis('threads', unique([...around(threads, fineFactors, [1, 512]), 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, availableParallelism()]), '线程数')];
    if (['llama.cpp', 'ollama'].includes(engine)) axes.push(axis('batch', unique([...around(base.batch, depth === 'extreme' ? [.25, .375, .5, .625, .75, .875, 1.125, 1.25, 1.5, 1.75, 2, 3, 4] : [.5, .75, 1.5, 2, 4], [32, 32768]), 64, 128, 256, 384, 512, 768, 1024, 1536, 2048, 4096, 8192, 16384, 32768]), '提示词批量'));
    if (engine === 'llama.cpp') axes.push(axis('ubatch', unique([...around(base.ubatch, [.5, .75, 1.5, 2], [16, 8192]), 64, 128, 256, 512, 1024, 2048]).filter(value => value <= base.batch), '物理小批量'),
      axis('flashAttention', ['on', 'off', 'auto'], '闪存注意力'), axis('vramReserve', depth === 'extreme' ? [0, 128, 256, 384, 512, 768, 1024, 1536, 2048, 4096] : [0, 256, 1024], '预留显存 MiB'),
      axis('mmap', [false, true], '内存映射'), axis('mlock', [true, false], '锁定模型内存'),
      ...(isMoe ? [axis('cpuMoe', [true, false], 'MoE 专家放入 CPU')] : []),
      kvPrecisionAxis);
    if (engine === 'llama.cpp' && model.drafting_default !== false && typeof model.companions?.mtp === 'string' && existsSync(model.companions.mtp)) {
      axes.push(axis('draftMax', unique([2, 4, 6, 8, 12, 16, 24, 32, 48, 64, base.draftMax]).filter(value => value <= base.context), '草稿最大词元'));
    }
    // Known-supported controls only: Kobold has no llama --batch-size; PowerInfer's adapter is CPU-only.
    if (engine === 'powerinfer') axes = [axis('threads', unique([threads * 2, availableParallelism(), Math.max(1, Math.floor(threads / 2)), threads + 2, 1, ...Array.from({ length: 32 }, (_, n) => n + 1)].map(n => Math.min(512, n))), '线程数')];
  }
  const draftAxis = isBasaltFamily(engine) ? basaltDraftAxis : engine === 'strata' ? strataDraftAxis : [];
  if (draftAxis.length) { const at = axes.indexOf(draftAxis); if (at > 0) axes.unshift(axes.splice(at, 1)[0]); }
  axes = axes.filter(entries => entries.length);
  // Cover distant values early instead of spending the whole budget ascending
  // through small batches and caches. Include the original order afterwards.
  if (depth === 'extreme') axes = axes.map(entries => entries.length <= 6 ? entries : unique([
    entries[Math.floor(entries.length / 2)], entries.at(-1), entries[0],
    entries[Math.floor(entries.length * .75)], entries[Math.floor(entries.length * .25)], ...entries,
  ]));
  const limit = candidateCount(engine, depth);
  // Give every supported axis one real, non-no-op trial before spending slots
  // on extra values from the first few axes.
  for (const entries of axes) {
    if (candidates.length >= limit) break;
    for (const entry of entries) {
      const before = candidates.length;
      add(...entry);
      if (candidates.length > before) break;
    }
  }
  // Keep every small, explicitly requested drafter-size sweep together so a
  // budget cut cannot leave the user with only one MTP size measured.
  // Preserve complete small, high-impact precision/drafter sweeps within the
  // fixed per-engine budget, even when many other axes are available.
  for (const priorityAxis of [draftAxis, kvPrecisionAxis]) if (priorityAxis.length && candidates.length < limit) {
    for (const entry of priorityAxis) {
      if (candidates.length >= limit) break;
      add(...entry);
    }
  }
  for (let round = 0; round < Math.max(...axes.map(a => a.length)) && candidates.length < limit; round++) {
    for (const entries of axes) if (entries[round] && candidates.length < limit) add(...entries[round]);
  }
  // Fill a bounded interaction sweep; no repeated/no-op combinations count as a new test.
  for (let left = 0; left < axes.length && candidates.length < limit; left++) for (let right = left + 1; right < axes.length && candidates.length < limit; right++) {
    for (let a = 0; a < axes[left].length && candidates.length < limit; a++) for (let b = 0; b < axes[right].length && candidates.length < limit; b++) {
      const first = axes[left][a], second = axes[right][b];
      add({ ...first[0], ...second[0], values: { ...first[0].values, ...second[0].values } }, `${first[1]} · ${second[1]}`);
    }
  }
  return candidates;
}

// Replace remaining tail slots with combinations of the measured winners without increasing the user's budget.
export function refineCandidates(candidates, results, start, width = 3) {
  const baseline = candidates[0], ranked = scoreMeasurements(results).filter(item => item.label !== baseline.label).slice(0, width);
  if (ranked.length < 2) return;
  const seen = new Set(candidates.slice(0, start).map(candidateKey));
  const pool = [];
  const delta = candidate => {
    const out = {};
    for (const [key, value] of Object.entries(candidate)) if (!['label', 'score', 'error', 'measurement', 'values'].includes(key) && JSON.stringify(value) !== JSON.stringify(baseline[key])) out[key] = value;
    const values = Object.fromEntries(Object.entries(candidate.values ?? {}).filter(([key, value]) => value !== baseline.values?.[key]));
    if (Object.keys(values).length) out.values = values;
    return out;
  };
  for (let i = 0; i < ranked.length; i++) for (let j = i + 1; j < ranked.length; j++) {
    const a = delta(ranked[i]), b = delta(ranked[j]);
    pool.push({ ...baseline, ...a, ...b, values: { ...baseline.values, ...a.values, ...b.values }, label: `组合细搜：${ranked[i].label} + ${ranked[j].label}` });
  }
  let index = start;
  for (const item of [...pool, ...candidates.slice(start)]) {
    if (index >= candidates.length) break;
    const key = candidateKey(item);
    if (!seen.has(key) && !(item.ubatch > item.batch)) { candidates[index++] = item; seen.add(key); }
  }
}

export function medianMeasurement(samples) {
  if (!samples.length) throw new Error('测速未产生有效样本。');
  const spread = values => {
    const center = median(values);
    return center > 0 ? median(values.map(value => Math.abs(value - center))) / center : 0;
  };
  const profiles = unique(samples.map(s => s.profile));
  const profileStats = profiles.map(profile => { const group = samples.filter(s => s.profile === profile); return { profile,
    prefillTps: median(group.map(s => s.prefillTps)), outputTps: median(group.map(s => s.outputTps)),
    prefillMad: spread(group.map(s => s.prefillTps)), outputMad: spread(group.map(s => s.outputTps)) }; });
  return { ...samples[0], prefillTps: median(samples.map(s => s.prefillTps)), outputTps: median(samples.map(s => s.outputTps)),
    prefillMs: median(samples.map(s => s.prefillMs)), generationMs: median(samples.map(s => s.generationMs)),
    promptTokens: median(samples.map(s => s.promptTokens)), outputTokens: median(samples.map(s => s.outputTokens)),
    memoryMiB: median(samples.map(s => s.memoryMiB)), runs: samples.reduce((sum, s) => sum + (s.runs ?? 1), 0),
    ttftMs: median(samples.map(s => s.ttftMs)),
    prefillMad: profileStats.length ? Math.max(...profileStats.map(s => s.prefillMad)) : spread(samples.map(s => s.prefillTps)),
    outputMad: profileStats.length ? Math.max(...profileStats.map(s => s.outputMad)) : spread(samples.map(s => s.outputTps)), profileStats, samples };
}

export function throughputScore(m) { return m?.prefillTps > 0 && m?.outputTps > 0 ? Math.sqrt(m.prefillTps * m.outputTps) : 0; }
// Normalize each workload against the same baseline before combining its two
// speeds. Otherwise a fast long-prompt result can hide a slower short chat.
export function balancedScore(candidate, baseline) {
  if (!(throughputScore(candidate) > 0 && throughputScore(baseline) > 0)) return 0;
  const profiles = (baseline.profileStats ?? []).map(before => {
    const after = candidate.profileStats?.find(item => item.profile === before.profile);
    return after && throughputScore(after) > 0 ? Math.log(after.prefillTps / before.prefillTps) * .5 + Math.log(after.outputTps / before.outputTps) * .5 : null;
  });
  if (profiles.length && profiles.every(Number.isFinite)) return 100 * Math.exp(profiles.reduce((a, b) => a + b, 0) / profiles.length);
  return 100 * throughputScore(candidate) / throughputScore(baseline);
}
export function scoreMeasurements(items) {
  const baseline = items[0]?.measurement;
  for (const item of items) item.score = item.measurement ? balancedScore(item.measurement, baseline) * (1 - Math.min(.25, ((item.measurement.prefillMad || 0) + (item.measurement.outputMad || 0)) / 2)) : 0;
  return items.filter(item => throughputScore(item.measurement) > 0).slice().sort((a, b) => b.score - a.score);
}
export function confirmationCandidates(ranked, baseline, count) {
  const pool = ranked.filter(item => item.label !== baseline.label), selected = [];
  const add = item => { if (item && selected.length < count && !selected.some(value => value.label === item.label)) selected.push(item); };
  add(pool[0]);
  add(pool.slice().sort((a, b) => b.measurement.prefillTps - a.measurement.prefillTps)[0]);
  add(pool.slice().sort((a, b) => b.measurement.outputTps - a.measurement.outputTps)[0]);
  for (const candidate of pool) add(candidate);
  return [baseline, ...selected];
}
export function beatsBaseline(candidate, baseline, minimumGain = .03) {
  return comparisonDecision(candidate, baseline, minimumGain).accepted;
}

export function comparisonDecision(candidate, baseline, minimumGain = .03) {
  if (!(throughputScore(candidate) > 0)) return { accepted: false, reason: '未完成有效测速' };
  if (!(throughputScore(baseline) > 0)) return { accepted: false, reason: '基准复测未完成，不能保存候选' };
  // MAD describes individual-run spread. The uncertainty of a repeated median
  // must also account for the number of repeats within each prompt profile.
  const uncertainty = measurement => {
    const profiles = measurement.profileStats ?? [];
    const repeats = profiles.length ? Math.min(...profiles.map(profile => (measurement.samples ?? []).filter(sample => sample.profile === profile.profile).length)) : 0;
    const spread = Math.max(measurement.prefillMad || 0, measurement.outputMad || 0);
    return repeats > 1 ? spread / Math.sqrt(repeats) : spread;
  };
  const requiredGain = Math.max(minimumGain, 2 * Math.max(uncertainty(candidate), uncertainty(baseline)));
  const score = balancedScore(candidate, baseline), gain = score / 100 - 1;
  if (!noThroughputRegression(candidate, baseline)) return { accepted: false, gain, requiredGain, reason: '某类提示词的预填充或输出回退超过 2%，未采用' };
  if (gain < requiredGain) return { accepted: false, gain, requiredGain,
    reason: `综合提速 ${(gain * 100).toFixed(1)}%，未达到本批复测要求 ${(requiredGain * 100).toFixed(1)}%（含测速波动）` };
  return { accepted: true, gain, score, requiredGain, reason: `综合评分 ${score.toFixed(1)}（基准 100，预填充与输出各占 50%），复测提速 ${(gain * 100).toFixed(1)}%，通过波动与回退检查` };
}

export function noThroughputRegression(candidate, baseline) {
  if (!(throughputScore(candidate) > 0 && throughputScore(baseline) > 0)) return false;
  for (const before of baseline.profileStats ?? []) {
    const after = candidate.profileStats?.find(item => item.profile === before.profile);
    if (!after || after.prefillTps < before.prefillTps * .98 || after.outputTps < before.outputTps * .98) return false;
  }
  return candidate.prefillTps >= baseline.prefillTps * .98 && candidate.outputTps >= baseline.outputTps * .98;
}
