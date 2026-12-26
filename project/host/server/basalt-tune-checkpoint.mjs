import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { candidateKey, TUNING_PROFILES } from './basalt-autotune.mjs';

export function trialOptions(result) {
  return Object.fromEntries(Object.entries(result).filter(([key]) => !['measurement', 'score', 'relativeScore', 'actualConversation', 'confirmation', 'confirmationError', 'confirmedScore', 'decision', 'error'].includes(key)));
}
export function tuningSignature(model, executable, config, baseline, candidates = [baseline]) {
  const paths = [...new Set([model.path, executable, model.strataConfig?.path,
    ...(model.files ?? []).map(file => file.path), ...Object.values(model.companions ?? {})].filter(Boolean).map(path => resolve(path)))].sort();
  const files = paths.map(path => { const s = statSync(path); return [path, s.size, s.mtimeMs]; });
  const options = Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'apiKey').sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify({ algorithm: 'basalt-autotune-v5-balanced-conversations', model: model.id, files, options,
    baseline: candidateKey(baseline), candidates: candidates.map(candidateKey) })).digest('hex');
}
export function validateTuningCheckpoint(data, signature, baseline, budget) {
  if (data?.schemaVersion !== 1 || data.signature !== signature || data.results?.length !== budget ||
      candidateKey(trialOptions(data.results[0])) !== candidateKey(baseline) ||
      new Set(data.results.map(result => candidateKey(trialOptions(result)))).size !== budget ||
      !data.results.every(result => result.engine === baseline.engine && result.model === baseline.model && result.context === baseline.context && result.vision === baseline.vision)) {
    throw new Error('已完成测试的模型、引擎或起始参数已变化，请重新开始调优。');
  }
  return data.results.map(result => ({ ...trialOptions(result), ...(result.measurement ? { measurement: result.measurement } : { error: result.error }), score: 0 }));
}

// Only reuse a complete, recent cohort. A missing baseline or an interrupted
// confirmation requires all finalists to be measured again under one cohort.
export function restorableConfirmations(data, finalists, now = Date.now()) {
  if (data?.confirmationComplete !== true) return new Map();
  const found = finalists.map(candidate => [candidate.label, data.results.find(item => item.label === candidate.label)?.confirmation]);
  if (found.some(([, measurement], index) => !measurement || measurement.context !== finalists[index].context ||
      measurement.engine !== finalists[index].engine || measurement.samples?.length !== TUNING_PROFILES.length * 3 ||
      TUNING_PROFILES.some(profile => measurement.samples.filter(sample => sample.profile === profile).length !== 3) ||
      !Number.isFinite(Date.parse(measurement.testedAt)) || now - Date.parse(measurement.testedAt) < 0 || now - Date.parse(measurement.testedAt) > 60 * 60 * 1000)) return new Map();
  return new Map(found);
}
