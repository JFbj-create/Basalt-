/** Validate native memory budgets before loading; optionally plan explicit Qwen KV streaming. */
import { setTimeout as delay } from 'node:timers/promises';
import { smallerKvFloor } from './basalt-memory.mjs';
const MiB = 1024 ** 2, GiB = 1024 ** 3;
const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** Exit status 0 only means that planning ran; memory.verdict decides whether it can start. */
export function nativeMemoryFailure(memory) {
  if (memory?.verdict !== 'no') return null;
  const cards = memory.cards ?? [];
  const giB = bytes => `${(bytes / GiB).toFixed(2)} GiB`;
  const overTotal = cards.find(card => count(card.total) !== null && card.total > 0 && card.weights > card.total);
  const constrained = overTotal ?? cards.find(card => card.weights + card.reserve + card.workspace + card.runtime + card.vision + card.kv.full > card.free);
  let message = '当前引擎判定此模型的内存或显存预算不足，已在加载权重前停止。';
  if (constrained) {
    const card = constrained;
    const total = count(card.total) !== null && card.total > 0 ? `总显存 ${giB(card.total)}，` : '';
    message = `模型显存预算不足：GPU ${card.visible ?? card.device ?? 0} ${total}当前可用 ${giB(card.free)}；本次加载需要显存驻留权重 ${giB(card.weights)}、上下文缓存 ${giB(card.kv.full)}、运行缓冲与预留 ${giB(card.workspace + card.runtime + card.vision + card.reserve)}。`;
    if (overTotal) {
      message += '权重本身已超过该显卡总容量，仅降低上下文或把 KV 放入内存也无法解决。请使用容量足够的显卡或兼容多卡方案，或改用更小的兼容模型。';
    } else {
      message += '请释放其他 GPU 任务占用，或调整加载参数；不会自动降低所选上下文和缓存精度。';
    }
  }
  if (!constrained && memory.why) message += ` 引擎诊断：${memory.why}`;
  // Preserve the engine's explicit floor limit for the existing bounded recovery.
  if (constrained && /limit is --kv-pool\s+\d+/i.test(memory.why ?? '')) message += ` 引擎诊断：${memory.why}`;
  return Object.assign(new Error(message), { code: 'BASALT_MEMORY_INSUFFICIENT', nativeReason: memory.why || '',
    memoryPlan: memory, weightsExceedTotal: !!overTotal });
}

export function nativeMemoryPlan(stdout, { context, kv }) {
  let data;
  try { data = JSON.parse(String(stdout).trim()); } catch { return null; }
  const memory = data?.memory;
  if (data?.error && memory?.verdict !== 'no' || !memory || Number(memory.context) !== Number(context) || memory.kv !== kv
      || !Array.isArray(memory.cards) || !memory.cards.length) return null;
  if (memory.cards.some(card => ['free', 'reserve', 'weights', 'workspace', 'runtime', 'vision'].some(k => count(card[k]) === null)
      || count(card.kv?.full) === null)) return null;
  return memory;
}

export function needsHostKv(memory) {
  return memory.cards.filter(card => card.role !== 'peer').some(card =>
    card.kv.full + card.reserve + card.weights + card.workspace + card.runtime + card.vision > card.free
      || memory.experts?.total > 0 && card.experts?.full === 0);
}

export function hostExpertBudget(memory, requestedGiB = 14) {
  const host = memory.host;
  if (!host || ['available', 'pinned', 'ple', 'pageable'].some(k => count(host[k] ?? (k === 'pageable' ? 0 : undefined)) === null)) return null;
  // available is the native planner's RAM after the system reserve. Keep allocation/transfer headroom as well.
  const free = host.available - host.pinned - host.ple - (host.pageable ?? 0) - 512 * MiB;
  const budget = Math.floor(Math.min(Math.max(.25, Number(requestedGiB) || 14), free / GiB) * 4) / 4;
  return budget >= .25 ? budget : null; // zero means unbounded auto to the native engine
}

export async function planBasaltKvPlacement({ model, options, executable, port, runCommand, buildArgs, signal }) {
  const values = { ...(model.autotune?.[options.engine ?? model.engine ?? 'basalt']?.values ?? {}), ...(options.values ?? {}) };
  const context = Number(options.context ?? model.max_context ?? 131072), kv = options.kv ?? values.kv ?? model.kv ?? 'nvfp4';
  const gpu = String(model.gpu ?? '0');
  const qwenPlacement = model.architecture === 'qwen4exp';
  const unchanged = reason => ({ mode: qwenPlacement ? 'elastic' : 'native', reason });
  // Explicit placement and benchmark candidates must retain the settings the user selected.
  if (options.persist === false || Number(values.kv_resident ?? model.kv_resident) > 0
      || !['nvfp4', 'int8', 'fp16', 'fp8'].includes(kv) || !/^\d+$/.test(gpu)
      || /--(?:kv-resident|kv-disk|kv-pool|vram-elastic|gpu-mode|mmap-experts)\b/.test(model.extra_args ?? '')) return null;
  let launchValues = {}, floorRepaired = false, confirmedFailure = null;
  const notes = [];
  const answer = value => ({ ...value, ...(Object.keys(launchValues).length ? { launchValues: { ...launchValues } } : {}), ...(notes.length ? { notes: [...notes] } : {}) });
  const query = async placement => {
    signal?.throwIfAborted();
    const args = buildArgs(model, { ...options, values: { ...options.values, ...launchValues }, ...(placement ? { kvPlacement: placement } : {}) }, port);
    let result;
    try {
      result = await runCommand(executable, [...args, '--gpu-plan'], { windowsHide: true, timeout: 30000, maxBuffer: 2 * MiB, signal });
    } catch (error) {
      signal?.throwIfAborted();
      // Some engine versions return nonzero while still providing the complete
      // memory plan. Do not discard the diagnostic and blindly spawn weights.
      if (typeof error?.code !== 'number' || !error.stdout) throw error;
      result = error;
    }
    const plan = nativeMemoryPlan(result.stdout, { context, kv });
    if (plan) return plan;
    let data; try { data = JSON.parse(String(result.stdout).trim()); } catch { /* Older builds may not expose planning JSON. */ }
    if (typeof data?.error === 'string' && data.error.trim()) {
      throw Object.assign(new Error(`引擎加载前检查失败：${data.error.slice(0, 1200)}`), { code: 'BASALT_PREFLIGHT_FAILED' });
    }
    if (typeof result.code === 'number') throw result;
    return null;
  };
  try {
    let baseline = await query(null);
    if (!baseline) return unchanged('原生引擎未提供完整的内存规划，保留当前缓存方案。');
    let failure = nativeMemoryFailure(baseline);
    confirmedFailure = failure;
    // Only the engine's explicit KV-floor capacity is actionable. This changes
    // the startup reservation, never the context ceiling, precision or batch.
    const floor = smallerKvFloor(baseline.why ?? '', context, values.kv_pool ?? model.kv_pool ?? 16384);
    if (failure && !failure.weightsExceedTotal && floor !== null && !options.kvFloorRetried) {
      launchValues.kv_pool = floor; floorRepaired = true;
      const checked = await query(null);
      if (!checked) throw failure;
      baseline = checked; failure = nativeMemoryFailure(checked);
      confirmedFailure = failure;
      notes.push(`加载前已按引擎容量将共享 KV 启动保底调整为 ${floor} 词元；上下文、缓存精度和预填充批量保持不变。`);
    }
    // A terminated GPU process can release allocations slightly later than its
    // process handle. Wait only after this loader actually stopped an instance,
    // only if the required working set fits physical capacity, and at most 3s.
    if (failure && !failure.weightsExceedTotal && options.gpuReleasePending && !floorRepaired) {
      const transient = plan => plan.cards.some(card => count(card.total) !== null && card.total > card.free
        && card.weights + card.reserve + card.workspace + card.runtime + card.vision + (card.kv.bytes ?? card.kv.full) <= card.total);
      for (const milliseconds of [250, 750, 1500]) {
        if (!transient(baseline)) break;
        await delay(milliseconds, undefined, { signal });
        const checked = await query(null); if (!checked) break;
        baseline = checked; failure = nativeMemoryFailure(checked);
        confirmedFailure = failure;
        if (!failure) { notes.push('已等待上一模型释放显存，加载前复查通过。'); break; }
        if (failure.weightsExceedTotal) break;
      }
    }
    if (failure && floorRepaired) failure.kvFloorRetried = true;
    if (failure && (failure.weightsExceedTotal || !qwenPlacement || options.kvPlacementMode !== 'streaming')) throw failure;
    if (!qwenPlacement) return answer(unchanged('已检查模型的实际内存与显存规划，使用此架构的原生缓存方案。'));
    if (!needsHostKv(baseline)) return answer(unchanged('所选上下文可驻留显存；空闲对话按压力迁移到内存。'));
    // context is a ceiling, not the currently allocated token count. Reserving
    // host backing for that ceiling forces every prefill onto the streaming
    // path, even for tiny prompts, and can evict the expert working set.
    // Keep native elastic growth + idle-session parking as the automatic path.
    // An explicitly requested streaming benchmark may still exercise it.
    if (options.kvPlacementMode !== 'streaming') return answer(unchanged('优先使用弹性显存 KV；空闲对话按实际压力迁移到内存，不按最大上下文提前启用流式缓存。'));
    const requested = Math.max(1, Math.min(6, Number(options.parallel ?? model.max_running) || 1));
    const ramReserveMiB = Math.max(2560, Number(values.ram_reserve_mib ?? model.ram_reserve_mib) || 0);
    const requestedBudget = values.resident_budget_gib ?? model.resident_budget_gib ?? 14;
    for (let activeSlots = requested; activeSlots >= 1; activeSlots--) {
      // Larger resident windows avoid transfers where they fit. The native engine enforces its format/window minimum.
      for (const resident of [...new Set([65536, 32768, 20480].filter(n => n < context))]) {
        const placement = { mode: 'streaming', resident, activeSlots, ramReserveMiB, residentBudgetGiB: .25 };
        const memory = await query(placement);
        if (!memory || !['fits', 'ram'].includes(memory.verdict)) continue;
        const budget = hostExpertBudget(memory, requestedBudget);
        if (budget === null) continue;
        return answer({ ...placement, residentBudgetGiB: budget, requestedSlots: requested,
          hostKvMiB: Math.ceil(memory.host.pinned / MiB),
          reason: `KV 使用 GPU 与内存分层；${activeSlots} 个计算槽位，额外请求自动排队。` });
      }
    }
    if (failure) throw failure;
    return unchanged('当前内存不足以安全启用活跃 KV 流式缓存；保留弹性显存与空闲缓存迁移。');
  } catch (error) {
    if (signal?.aborted || ['BASALT_MEMORY_INSUFFICIENT', 'BASALT_PREFLIGHT_FAILED'].includes(error?.code)) throw error;
    if (confirmedFailure) throw confirmedFailure;
    if (floorRepaired) throw Object.assign(new Error('共享 KV 启动保底已重新规划，但容量复查未完成；请重试加载。'), { code: 'BASALT_PREFLIGHT_FAILED' });
    return unchanged('内存规划暂不可用，保留当前缓存方案。');
  }
}
