import { isBasaltFamily } from './basalt-engine-catalog.mjs';
/** Resource exhaustion is distinct from a conversation exceeding its token limit. */
export function isKvMemoryFailure(error) {
  const text = [typeof error === 'string' ? error : error?.message, error?.cause?.message, error?.failure?.message, error?.error?.message].filter(Boolean).join(' ');
  return /elastic KV:|context the KV pool has room for|KV pool had no room|expert.cache.*(?:below|slots|room)|VRAM.*(?:pool may use|window graphs)|(?:CUDA|GPU).*out of memory/i.test(text);
}

// A prompt must have backing before auto-sized expert weights consume the card.
// This is an aggregate floor, not the user's context limit or a per-chat cap.
export function basaltKvFloor(context, configured = 16384) {
  return Math.max(0, Math.min(Number(context) || 131072, Number(configured) || 0));
}

/** Only accept the engine's explicit KV-floor capacity; never guess from an OOM. */
export function smallerKvFloor(error, context, current = 16384) {
  const text = typeof error === 'string' ? error : error?.message ?? '';
  const match = /limit is --kv-pool\s+(\d+)/i.exec(text);
  if (!match) return null;
  const capacity = Math.floor(Number(match[1]) / 128) * 128;
  return capacity >= 1024 && capacity < basaltKvFloor(context, current) ? capacity : null;
}

export function recoveryCandidates(candidate) {
  if (!isBasaltFamily(candidate.engine)) return [];
  const values = candidate.values ?? {};
  const reserve = Math.max(512, Number(values.vram_reserve_mib) || 0);
  return [256, 128].map((prefill, index) => ({
    ...candidate, label: `${candidate.label}（KV 空间恢复 ${index + 1}）`,
    values: { ...values, prefill, vram_reserve_mib: reserve, kv_pool: basaltKvFloor(candidate.context),
      checkpoint_pool_mib: Math.max(256, Number(values.checkpoint_pool_mib) || 256) },
  }));
}
