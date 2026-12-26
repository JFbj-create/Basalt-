import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialOptions, validateTuningCheckpoint, restorableConfirmations, tuningSignature } from '../server/basalt-tune-checkpoint.mjs';

const baseline = { model: 'm', engine: 'ollama', context: 1048576, vision: 'no', threads: 8, label: '当前设置' };
const results = [baseline, { ...baseline, threads: 16, label: '线程数 16' }].map(item => ({ ...item, measurement: { prefillTps: 100, outputTps: 20 }, score: 1 }));
test('checkpoints reuse completed discovery measurements but always discard older confirmations', () => {
  const restored = validateTuningCheckpoint({ schemaVersion: 1, signature: 'fixture', results: results.map(item => ({ ...item, confirmation: { outputTps: 99 } })) }, 'fixture', baseline, 2);
  assert.equal(restored.length, 2); assert.equal(restored[0].measurement.prefillTps, 100);
  assert.equal(restored[0].confirmation, undefined);
  assert.deepEqual(trialOptions(restored[0]), baseline);
});
test('stale, duplicate, incomplete or context-changing checkpoints cannot be resumed', () => {
  const data = { schemaVersion: 1, signature: 'fixture', results };
  for (const candidate of [{ ...data, signature: 'changed' }, { ...data, results: [results[0], results[0]] },
    { ...data, results: [results[0]] }, { ...data, results: [results[0], { ...results[1], context: 32768 }] }]) {
    assert.throws(() => validateTuningCheckpoint(candidate, 'fixture', baseline, 2), /重新开始/);
  }
});

test('tuning signature changes when the candidate sweep changes, even if its baseline is unchanged', () => {
  const directory = mkdtempSync(join(tmpdir(), 'basalt-tune-signature-'));
  try {
    const modelFile = join(directory, 'model.gguf'), exe = join(directory, 'engine.exe');
    writeFileSync(modelFile, 'model'); writeFileSync(exe, 'engine');
    const model = { id: 'm', path: modelFile };
    const one = { ...baseline }, two = { ...baseline, threads: 16 };
    const first = tuningSignature(model, exe, {}, one, [one, two]);
    const changedSweep = tuningSignature(model, exe, {}, one, [one, { ...baseline, threads: 12 }]);
    assert.notEqual(first, changedSweep);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('only a complete recent confirmation cohort can skip completed work before a daily retry', () => {
  const now = Date.now(), finalists = [baseline, { ...baseline, label: '线程数 16', threads: 16 }];
  const data = { confirmationComplete: true, results: finalists.map(item => ({ ...item, confirmation: {
    engine: 'ollama', context: 1048576, testedAt: new Date(now - 1000).toISOString(), samples: [0, 1, 3, 2, 0, 1, 3, 2, 0, 1, 3, 2].map(profile => ({ profile })),
  } })) };
  assert.equal(restorableConfirmations(data, finalists, now).size, 2);
  assert.equal(restorableConfirmations({ ...data, confirmationComplete: false }, finalists, now).size, 0);
  assert.equal(restorableConfirmations({ ...data, results: data.results.slice(1) }, finalists, now).size, 0);
  assert.equal(restorableConfirmations(data, finalists, now + 61 * 60 * 1000).size, 0);
});
