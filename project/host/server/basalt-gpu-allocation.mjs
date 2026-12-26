import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readGGUF } from './gguf.mjs';

const execute = promisify(execFile), MiB = 1024 ** 2;
export const isGpuMemoryFailure = error => /out of (?:device )?memory|cudaMalloc|hipErrorOutOfMemory|not enough (?:free |available |system |gpu )?memory|insufficient (?:free |available |gpu )?memory|(?:failed|unable) to allocate[^\n]*(?:memory|buffer)|(?:cuda|vulkan|ggml)[^\n]*(?:alloc[^\n]*fail|error_out_of_device_memory)/i.test(String(error?.message || error));

// Query at load time. The hardware inventory contains capacity, not free VRAM.
// Missing readings stay unknown; they never mean that every GPU has zero space.
export async function liveGpuMemory(cards, run = execute) {
  let readings = [];
  if (cards.some(card => /nvidia|cuda/i.test(`${card.vendor || ''} ${card.name || ''} ${card.backend || ''}`))) {
    try {
      const { stdout } = await run('nvidia-smi', ['--query-gpu=index,uuid,memory.total,memory.free', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 3000, maxBuffer: 65536 });
      readings = stdout.trim().split(/\r?\n/).flatMap(line => {
        const [index, uuid, total, free] = line.split(',').map(value => value.trim());
        return [total, free].every(v => v !== '' && Number.isFinite(Number(v))) && Number(total) > 0 && Number(free) >= 0 && Number(free) <= Number(total) ? [{ index: Number(index), uuid, totalMiB: Number(total), freeMiB: Number(free) }] : [];
      });
    } catch {}
  }
  return cards.map(card => {
    const uuid = card.uuid || (/^GPU-/i.test(card.id || '') ? card.id : null);
    const nvidia = /nvidia|cuda/i.test(`${card.vendor || ''} ${card.name || ''} ${card.backend || ''}`);
    const reading = nvidia ? readings.find(g => uuid ? g.uuid === uuid : g.index === (card.sensorIndex ?? card.index)) : null;
    return { ...card, ...(reading || {}), totalMiB: reading?.totalMiB ?? card.totalMiB ?? (card.vramGb ?? card.vram_gb) * 1024, freeMiB: reading?.freeMiB ?? card.freeMiB ?? null };
  });
}

export function gpuAllocationPlan(model, options, cards, metadata) {
  const reserveMiB = options.vramReserve ?? 512;
  const known = cards.filter(card => Number.isFinite(card.freeMiB) && card.freeMiB >= 0);
  const freeMiB = known.length === cards.length && known.length ? known.reduce((sum, card) => sum + card.freeMiB, 0) : null;
  const automatic = (options.gpuLayers ?? 'auto') === 'auto';
  let info = metadata;
  if (!info && /\.gguf$/i.test(model.path || '')) { try { info = readGGUF(model.path); } catch {} }
  const m = info?.metadata || {}, arch = m['general.architecture'];
  const layers = Number(m[`${arch}.block_count`]);
  const heads = Number(m[`${arch}.attention.head_count`]), kvHeads = Number(m[`${arch}.attention.head_count_kv`] ?? heads);
  const headDim = Number(m[`${arch}.embedding_length`]) / heads;
  const keyDim = Number(m[`${arch}.attention.key_length`] ?? headDim), valueDim = Number(m[`${arch}.attention.value_length`] ?? headDim);
  const context = options.context ?? model.max_context ?? 8192;
  const cacheBytes = type => type === 'q8_0' ? 34 / 32 : type === 'q4_0' ? 18 / 32 : 2;
  // An upper bound for dense KV. Hybrid/recurrent architectures may use less;
  // this estimate is used only after a real allocation failure, not on first load.
  const kvPerLayer = context * kvHeads * (keyDim * cacheBytes(options.cacheK) + valueDim * cacheBytes(options.cacheV)) / MiB;
  const weightMiB = (model.file_bytes || info?.size || 0) / MiB;
  const weightPerLayer = layers > 0 ? weightMiB / layers : null;
  const scratchMiB = Math.max(128, Math.min(512, (options.batch ?? 512) / 2));
  const availableMiB = freeMiB === null ? null : Math.max(0, known.reduce((sum, card) => sum + Math.max(0, card.freeMiB - reserveMiB), 0) - scratchMiB);
  const costMiB = weightPerLayer + kvPerLayer;
  const estimatedLayers = availableMiB !== null && layers > 0 && costMiB > 0 && Number.isFinite(costMiB) ? Math.max(0, Math.min(layers + 1, Math.floor(availableMiB / costMiB))) : null;
  return { automatic, reserveMiB, freeMiB, availableMiB, estimatedLayers, blockCount: layers > 0 ? layers : null, batch: options.batch ?? 512, ubatch: options.ubatch ?? 128 };
}

export function gpuRetryOptions(options, plan, attempt) {
  const previous = options.gpuLayers;
  let layers = plan.estimatedLayers;
  if (typeof previous === 'number') layers = layers === null ? Math.floor(previous / 2) : Math.min(layers, Math.floor(previous * .75));
  else if (layers !== null && plan.blockCount) layers = Math.min(layers, Math.floor((plan.blockCount + 1) * .75));
  if (layers === null && plan.blockCount) layers = Math.floor(plan.blockCount / (attempt + 1));
  if (layers === null) return null;
  if (previous === 0) return null;
  return { ...options, gpuLayers: Math.max(0, layers), batch: Math.max(32, Math.min(options.batch ?? 512, 256 / attempt)), ubatch: Math.max(32, Math.min(options.ubatch ?? 128, 64 / attempt)) };
}

// Keep the actual loading options in the model definition as well as warmup.
// Otherwise a later OpenAI chat request can reload a different GPU allocation.
export function ollamaModelDefinition(model, options) {
  if (/[\r\n"]/g.test(model.path)) throw new Error('Ollama 模型路径包含无法导入的字符。');
  return `FROM "${model.path.replaceAll('\\', '/')}"\nPARAMETER num_ctx ${options.context}\nPARAMETER num_batch ${options.batch ?? 512}\n` + (options.threads ? `PARAMETER num_thread ${options.threads}\n` : '') + (options.gpuLayers === 'auto' ? '' : `PARAMETER num_gpu ${options.gpuLayers}\n`);
}

export function llamaLoadedLayers(text) {
  const matches = [...text.matchAll(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers/gi)];
  return matches.length ? Number(matches.at(-1)[1]) : null;
}
