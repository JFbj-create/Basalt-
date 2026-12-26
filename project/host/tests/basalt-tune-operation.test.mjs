import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createNativeControl } from '../server/basalt-control.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';

// Exercise the real controller/launcher/benchmark/save pipeline with an isolated local-service double.
// This verifies orchestration, not hardware inference performance.
async function rig(t, mode, tuningDepth) {
  const directory = mkdtempSync(join(tmpdir(), 'basalt-tune-operation-'));
  const config = join(directory, 'legacy.json'), modelPath = join(directory, 'model.gguf'), exe = join(directory, 'ollama.exe');
  writeFileSync(config, '{"models":[]}'); writeFileSync(exe, 'fixture'); ggufFixture(modelPath, { context: 1048576 });
  const previous = process.env.BASALT_CONFIG; process.env.BASALT_CONFIG = config;
  let modelId, current = {}, control, creates = 0, retrying = false, rejectedDailyConfig;
  const steps = [], launches = [];
  control = createNativeControl({ directory: join(directory, 'data'), changed: state => {
    const step = state.jobs.filter(job => job.kind === 'autotune').at(-1)?.progress?.step;
    if (step && steps.at(-1) !== step) steps.push(step);
  }, runCommand: async (_exe, args) => {
    creates++; modelId = args[1];
    current = Object.fromEntries([...readFileSync(args.at(-1), 'utf8').matchAll(/PARAMETER (\w+) (\S+)/g)].map(m => [m[1], m[2]]));
    launches.push({ ...current });
    if (mode === 'enable-failure' && control.state().jobs.at(-1)?.progress?.step === 5) throw new Error('fixture: enable failed');
    return { stdout: '' };
  }, fetcher: async (url, options) => {
    if (url.endsWith('/metrics')) throw new Error('not an attached engine');
    if (url.endsWith('/api/version')) return Response.json({ version: 'test' });
    if (url.endsWith('/api/ps')) return Response.json({ models: [{ name: modelId + ':latest', context_length: 1048576 }] });
    if (url.endsWith('/api/generate')) return Response.json({ done: true });
    if (url.endsWith('/api/chat')) {
      const stage = control.state().jobs.at(-1).progress.step;
      if (mode === 'cancel' && stage === 3) await control.cancel(control.state().jobs.at(-1).id);
      const isBaseline = current.num_thread === '8' && current.num_batch === '512' && current.num_gpu === undefined;
      let multiplier = isBaseline ? 1 : 1.2;
      if (mode === 'synthetic-slower' && !isBaseline) multiplier = .8;
      if (mode === 'small-gain' && !isBaseline) multiplier = 1.02;
      if (['lucky', 'context-change', 'vision-change', 'draft-options'].includes(mode) && stage === 4 && !isBaseline) multiplier = .7;
      if (mode === 'baseline-failure' && !retrying && stage === 4 && isBaseline) throw new Error('fixture: baseline recheck failed');
      const request = JSON.parse(options.body);
      if (request.messages[0].content.includes('日常对话验证')) {
        if (mode === 'synthetic-slower' && !isBaseline) multiplier = 1.3;
        if (mode === 'fallback' && !isBaseline && stage === 4 && control.state().jobs.at(-1).progress.current.includes('日常对话验证')) {
          rejectedDailyConfig ??= JSON.stringify(current);
          if (JSON.stringify(current) === rejectedDailyConfig) multiplier = .7;
        }
        if (mode === 'daily-regression' && !isBaseline) multiplier = .7;
        if (mode === 'daily-short-regression' && !isBaseline) multiplier = request.messages[0].content.includes('周末') ? .7 : 1.5;
        if (mode === 'daily-failure' && !retrying && stage === 4 && control.state().jobs.at(-1).progress.current.includes('日常对话验证')) throw new Error('fixture: daily validation interrupted');
      }
      assert.equal(request.options.num_ctx, 1048576);
      return new Response(JSON.stringify({ done: true, prompt_eval_count: 1000, prompt_eval_duration: 1000000000 / multiplier,
        eval_count: 128, eval_duration: 2000000000 / multiplier }) + '\n', { headers: { 'content-type': 'application/x-ndjson' } });
    }
    throw new Error(`Unexpected request ${url}`);
  } });
  t.after(async () => { await control.close(); if (previous === undefined) delete process.env.BASALT_CONFIG; else process.env.BASALT_CONFIG = previous; rmSync(directory, { recursive: true, force: true }); });
  await control.refresh(); const model = control.importModel(modelPath);
  control.engineManager.save('ollama', { executable: exe, mode: 'service', endpoint: 'http://127.0.0.1:11435', threads: 8, batch: 512 });
  control.saveModelEngine(model.id, { engine: 'ollama', context: mode === 'context-change' ? 32768 : 1048576, vision: mode === 'vision-change' });
  const before = readFileSync(join(directory, 'data', 'basalt-models.json'), 'utf8');
  control.operation('autotune', { model: model.id, engine: 'ollama', context: 1048576, vision: 'no', ...(tuningDepth ? { tuningDepth } : {}), ...(mode === 'draft-options' ? { threads: 8, batch: 512 } : {}) });
  for (let i = 0; i < 1000 && control.state().jobs.at(-1).state === 'running'; i++) await delay(10);
  return { job: control.state().jobs.at(-1), steps, launches, creates, before,
    after: readFileSync(join(directory, 'data', 'basalt-models.json'), 'utf8'), control, model, retry: () => { retrying = true; } };
}

test('full 20-candidate sweep goes through steps 1–5 and saves only after enabling a confirmed faster setting', async t => {
  const r = await rig(t, 'faster');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.deepEqual(r.steps, [1, 2, 3, 4, 5]);
  assert.equal(r.job.result.candidates.length, 20);
  assert.equal(r.creates, 20 + 4 + r.job.result.dailyValidations.length * 4 + 1); // Every finalist gets its own ABBA validation.
  assert.deepEqual(r.job.result.dailyValidation.sequence, ['baseline', 'selected', 'selected', 'baseline']);
  assert.equal(r.job.result.dailyValidation.baseline.samples.length, 4);
  assert.equal(r.job.result.dailyValidation.selected.samples.length, 4);
  assert.equal(r.job.result.improved, true);
  assert.ok(r.launches.every(item => item.num_ctx === '1048576'));
  const saved = JSON.parse(r.after).models[0];
  assert.equal(saved.autotune.ollama.measurement.context, 1048576);
  assert.ok(saved.engineOptions.ollama.threads > 0);
  assert.ok(r.job.result.chosen.prefillTps > r.job.result.baseline.prefillTps);
  assert.equal(r.control.state().instances.length, 1);
});

test('fast discovery followed by slow confirmation preserves the original settings file exactly', async t => {
  const r = await rig(t, 'lucky');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(r.before, r.after);
  assert.equal(r.launches.at(-1).num_thread, '8');
  assert.equal(r.launches.at(-1).num_batch, '512');
  assert.match(r.job.summary, /保留原设置/);
});

test('failed baseline recheck cannot save a new winner', async t => {
  const r = await rig(t, 'baseline-failure');
  assert.equal(r.job.state, 'error'); assert.match(r.job.error, /当前设置复测未完成/);
  assert.equal(r.before, r.after); assert.deepEqual(r.steps, [1, 2, 3, 4]);
});

test('retrying failed confirmation restores all 20 trials and repeats only confirmation and final enable', async t => {
  const r = await rig(t, 'baseline-failure');
  assert.equal(r.job.state, 'error'); assert.equal(r.job.canResume, true);
  const createsBefore = r.creates;
  r.retry();
  r.control.operation('autotune', { model: r.model.id, engine: 'ollama', context: 1048576, vision: 'no', resumeFrom: r.job.id });
  for (let i = 0; i < 1000 && r.control.state().jobs.at(-1).state === 'running'; i++) await delay(10);
  const job = r.control.state().jobs.at(-1);
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.result.resumedFrom, r.job.id);
  assert.equal(job.result.candidates.length, 20);
  assert.deepEqual(r.steps.slice(-5), [1, 2, 3, 4, 5]);
  assert.equal(r.launches.length - createsBefore, 4 + job.result.dailyValidations.length * 4 + 1, 'Repeat confirmations and every finalist validation, without repeating discovery.');
  assert.equal(job.result.improved, true);
});

test('failed final enable never persists an otherwise faster candidate', async t => {
  const r = await rig(t, 'enable-failure');
  assert.equal(r.job.state, 'error'); assert.match(r.job.error, /enable failed/);
  assert.equal(r.before, r.after);
});

test('cancelling a sweep stops before confirmation or saving', async t => {
  const r = await rig(t, 'cancel');
  assert.equal(r.job.state, 'cancelled'); assert.equal(r.before, r.after);
  assert.deepEqual(r.steps, [1, 2, 3]); assert.equal(r.control.state().instances.length, 0);
});

test('no improvement still persists the newly requested 1M context after successfully enabling it', async t => {
  const r = await rig(t, 'context-change');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(JSON.parse(r.before).models[0].max_context, 32768);
  assert.equal(JSON.parse(r.after).models[0].max_context, 1048576);
  assert.equal(r.job.result.saved.context, 1048576);
  assert.equal(r.control.readyInstances()[0].requestedContext, 1048576);
});

test('explicitly disabling vision is saved even when the current parameters remain fastest', async t => {
  const r = await rig(t, 'vision-change');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(JSON.parse(r.before).models[0].vision_default, true);
  assert.equal(JSON.parse(r.after).models[0].vision_default, false);
  assert.equal(r.control.readyInstances()[0].vision, false);
});

test('manually changing tuned options clears stale tuning and the next load uses the manual settings', async t => {
  const r = await rig(t, 'faster');
  assert.equal(r.job.state, 'done', r.job.error);
  r.control.saveModelEngine(r.model.id, { engine: 'ollama', options: { threads: 4, batch: 256 } });
  assert.equal(r.control.models()[0].autotune?.ollama, undefined);
  r.control.operation('load', { model: r.model.id, engine: 'ollama', vision: 'no' });
  for (let i = 0; i < 1000 && r.control.state().jobs.at(-1).state === 'running'; i++) await delay(10);
  assert.equal(r.control.state().jobs.at(-1).state, 'done', r.control.state().jobs.at(-1).error);
  assert.equal(r.launches.at(-1).num_thread, '4');
  assert.equal(r.launches.at(-1).num_batch, '256');
  assert.equal(r.launches.at(-1).num_ctx, '1048576');
});

test('explicit unchanged option drafts do not trigger a spurious tuning save', async t => {
  const r = await rig(t, 'draft-options');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(r.before, r.after);
});

test('a synthetic benchmark winner that slows ordinary conversation cannot replace the current parameters', async t => {
  const r = await rig(t, 'daily-regression');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(r.job.result.dailyValidation.passed, false);
  assert.ok(r.job.result.dailyValidation.selected.outputTps < r.job.result.dailyValidation.baseline.outputTps);
  assert.equal(r.before, r.after);
  assert.equal(r.launches.at(-1).num_thread, '8'); assert.equal(r.launches.at(-1).num_batch, '512');
});

test('a candidate slower on synthetic prompts still wins when actual conversations are reliably faster', async t => {
  const r = await rig(t, 'synthetic-slower');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, true);
  assert.ok(r.job.result.dailyValidations.length > 0);
  assert.ok(r.job.result.candidates.some(item => item.relativeScore > 125));
  const saved = JSON.parse(r.after).models[0].autotune.ollama;
  assert.ok(saved.measurement.outputTps > r.job.result.baseline.outputTps);
  assert.equal(r.launches.at(-1).num_thread, String(saved.threads));
  assert.equal(r.launches.at(-1).num_batch, String(saved.batch));
});

test('retry after an interrupted daily check retains the complete recent confirmation cohort', async t => {
  const r = await rig(t, 'daily-failure');
  assert.equal(r.job.state, 'error'); assert.equal(r.job.canResume, true); assert.equal(r.before, r.after);
  const before = r.launches.length; r.retry();
  r.control.operation('autotune', { model: r.model.id, engine: 'ollama', context: 1048576, vision: 'no', resumeFrom: r.job.id });
  for (let i = 0; i < 1000 && r.control.state().jobs.at(-1).state === 'running'; i++) await delay(10);
  const job = r.control.state().jobs.at(-1);
  assert.equal(job.state, 'done', job.error); assert.equal(job.result.improved, true);
  assert.equal(r.launches.length - before, job.result.dailyValidations.length * 4 + 1, 'Only the finalist daily checks and final enable need repeating.');
  assert.equal(job.result.dailyValidation.passed, true);
});

test('faster long conversation cannot hide a short-conversation regression during ABBA confirmation', async t => {
  const r = await rig(t, 'daily-short-regression');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, false);
  assert.equal(r.job.result.dailyValidation.passed, false);
  assert.deepEqual(r.job.result.dailyValidation.sequence, ['baseline', 'selected', 'selected', 'baseline']);
  assert.equal(r.before, r.after);
  assert.equal(r.launches.at(-1).num_thread, '8');
  assert.equal(r.launches.at(-1).num_batch, '512');
});

test('a failed first finalist falls back to another verified faster candidate', async t => {
  const r = await rig(t, 'fallback');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.result.improved, true);
  assert.ok(r.job.result.dailyValidations.length >= 2);
  assert.equal(r.job.result.dailyValidations[0].passed, false);
  assert.equal(r.job.result.dailyValidation.passed, true);
  assert.ok(r.job.result.candidates.some(item => /回退/.test(item.decision?.reason)));
  assert.ok(r.job.result.candidates.some(item => /通过/.test(item.decision?.reason)));
});

test('quick mode saves a reproducible two-percent gain and reports real discovery and validation counts', async t => {
  const r = await rig(t, 'small-gain', 'normal');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.tuningDepth, 'normal');
  assert.equal(r.job.result.improved, true);
  assert.equal(r.job.result.candidates.length, 20);
  assert.equal(r.job.result.candidates[0].measurement.samples.length, 4);
  assert.equal(r.job.result.dailyValidation.selected.samples.length, 4);
  assert.match(r.job.result.reason, /已保存/);
  assert.ok(JSON.parse(r.after).models[0].autotune.ollama);
});

test('deep mode tests the larger budget and compares multiple validated finalists before saving', async t => {
  const r = await rig(t, 'faster', 'extreme');
  assert.equal(r.job.state, 'done', r.job.error);
  assert.equal(r.job.tuningDepth, 'extreme');
  assert.equal(r.job.result.candidates.length, 64);
  assert.equal(r.job.result.candidates[0].measurement.samples.length, 8);
  assert.equal(r.job.result.dailyValidations.length, 6);
  assert.ok(r.job.result.dailyValidations.every(item => item.passed));
  assert.deepEqual(r.steps, [1, 2, 3, 4, 5]);
});
