/** A zero from a lazy/dynamic engine is unknown, never a saved context choice. */
export const validModelContext = value => Number.isInteger(value) && value >= 128 && value <= 1048576;
export function modelContext(...values) {
  return values.find(validModelContext) ?? 32768;
}
export function effectiveContext(reported, requested, previous) {
  const chosen = modelContext(requested);
  const retained = validModelContext(previous) ? Math.min(previous, chosen) : chosen;
  // Basalt reports 32K while a dynamically selected context is still being
  // prepared. Keep the explicit larger choice in that case. A different
  // reported capacity is treated as a real runtime limit and may lower the
  // displayed value.
  if (validModelContext(reported)) {
    if (reported === 32768 && chosen > reported) return retained;
    return Math.min(reported, chosen);
  }
  return retained;
}
