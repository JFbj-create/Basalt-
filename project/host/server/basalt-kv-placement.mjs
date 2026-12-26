/** Ask the native allocator before selecting GPU/RAM KV streaming. */
const MiB = 1024 ** 2, GiB = 1024 ** 3;
const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function nativeMemoryPlan(stdout, { context, kv }) {
  let data;
  try { data = JSON.parse(String(stdout).trim()); } catch { return null; }
  const memory = data?.memory;
  if (data?.error || !memory || Number(memory.context) !== Number(context) || memory.kv !== kv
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
  const unchanged = reason => ({ mode: 'elastic', reason });
  // Explicit placement and benchmark candidates must retain the settings the user selected.
  if (model.architecture !== 'qwen4exp' || options.persist === false || Number(values.kv_resident ?? model.kv_resident) > 0
      || !['nvfp4', 'int8', 'fp16'].includes(kv) || !/^\d+$/.test(gpu)
      || /--(?:kv-resident|kv-disk|kv-pool|vram-elastic|gpu-mode|mmap-experts)\b/.test(model.extra_args ?? '')) return null;
  const query = async placement => {
    signal?.throwIfAborted();
    const args = buildArgs(model, { ...options, ...(placement ? { kvPlacement: placement } : {}) }, port);
    const { stdout } = await runCommand(executable, [...args, '--gpu-plan'], {
      windowsHide: true, timeout: 30000, maxBuffer: 2 * MiB, signal,
    });
    return nativeMemoryPlan(stdout, { context, kv });
  };
  try {
    const baseline = await query(null);
    if (!baseline) return unchanged('原生引擎未提供完整的内存规划，继续使用弹性显存缓存。');
    if (!needsHostKv(baseline)) return unchanged('所选上下文可驻留显存；空闲对话按压力迁移到内存。');
    // context is a ceiling, not the currently allocated token count. Reserving
    // host backing for that ceiling forces every prefill onto the streaming
    // path, even for tiny prompts, and can evict the expert working set.
    // Keep native elastic growth + idle-session parking as the automatic path.
    // An explicitly requested streaming benchmark may still exercise it.
    if (options.kvPlacementMode !== 'streaming') return unchanged('优先使用弹性显存 KV；空闲对话按实际压力迁移到内存，不按最大上下文提前启用流式缓存。');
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
        return { ...placement, residentBudgetGiB: budget, requestedSlots: requested,
          hostKvMiB: Math.ceil(memory.host.pinned / MiB),
          reason: `KV 使用 GPU 与内存分层；${activeSlots} 个计算槽位，额外请求自动排队。` };
      }
    }
    return unchanged('当前内存不足以安全启用活跃 KV 流式缓存；保留弹性显存与空闲缓存迁移。');
  } catch (error) {
    if (signal?.aborted) throw error;
    return unchanged('内存规划暂不可用，保留当前缓存方案。');
  }
}
