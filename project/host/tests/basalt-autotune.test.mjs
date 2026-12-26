import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tuningCandidates, tuningPolicy, medianMeasurement, beatsBaseline, comparisonDecision, candidateKey, refineCandidates, candidateCount, balancedScore, scoreMeasurements, confirmationCandidates } from '../server/basalt-autotune.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';
import { buildEngineArgs, strataOptionOverrides, preparedStrataLauncher } from '../server/basalt-engines.mjs';
import { buildBasaltArgs } from '../server/basalt-control.mjs';
import { ollamaModelDefinition } from '../server/basalt-gpu-allocation.mjs';

function candidates(engine, modelPatch = {}) {
  const manager = { state: () => ({ defaultEngine: engine }), config: () => ({ gpuLayers: 'auto', batch: 512, threads: 8, ubatch: 128 }) };
  return tuningCandidates({ id: 'm', format: 'gguf', max_context: 32768, engine, ...modelPatch }, {}, manager, () => engine, value => value);
}

test('Basalt GPU branches share the native tuning axes and retain separate engine identities', () => {
  for (const engine of ['amperite', 'basalt-ada']) {
    const rows = candidates(engine, { format: 'basalt', kv: 'int8', max_context: 131072 });
    assert.equal(rows.length, 15);
    assert.ok(rows.every(row => row.engine === engine && row.context === 131072));
    assert.ok(rows.some(row => row.values.prefill !== rows[0].values.prefill));
    assert.ok(rows.some(row => row.values.spec !== rows[0].values.spec));
  }
});

test('selection score normalizes each workload and gives prefill and decode equal weight', () => {
  const baseline = { prefillTps: 1000, outputTps: 20 };
  assert.equal(balancedScore(baseline, baseline), 100);
  assert.ok(Math.abs(balancedScore({ prefillTps: 2000, outputTps: 20 }, baseline) - Math.sqrt(2) * 100) < 1e-8);
  assert.ok(Math.abs(balancedScore({ prefillTps: 1000, outputTps: 40 }, baseline) - Math.sqrt(2) * 100) < 1e-8);
  const list = [{ label: 'baseline', measurement: baseline }, { label: 'balanced', measurement: { prefillTps: 1200, outputTps: 24 } }, { label: 'prefill', measurement: { prefillTps: 2000, outputTps: 8 } }, { label: 'decode', measurement: { prefillTps: 300, outputTps: 50 } }];
  const finalists = confirmationCandidates(scoreMeasurements(list), list[0], 3);
  assert.deepEqual(finalists.map(item => item.label), ['baseline', 'balanced', 'prefill', 'decode']);
});

test('manual engine options take priority over older tuning while explicit drafts take priority over both', () => {
  const model = { id: 'm', max_context: 1048576, engine: 'ollama', engineOptions: { ollama: { threads: 4, batch: 256 } },
    autotune: { ollama: { threads: 16, batch: 2048, context: 32768 } } };
  const manager = { state: () => ({ defaultEngine: 'ollama' }), config: () => ({ threads: 8, batch: 512 }) };
  const baseline = tuningCandidates(model, {}, manager, () => 'ollama')[0];
  assert.equal(baseline.threads, 4); assert.equal(baseline.batch, 256); assert.equal(baseline.context, 1048576);
  const draft = tuningCandidates(model, { threads: 6, batch: 1024 }, manager, () => 'ollama')[0];
  assert.equal(draft.threads, 6); assert.equal(draft.batch, 1024);
});

test('prepared Strata baseline inherits every managed launch option before exploring candidates', () => {
  const directory = mkdtempSync(join(tmpdir(), 'basalt-autotune-strata-'));
  try {
    const path = join(directory, 'Strata-config.json'), mtp = join(directory, 'mtp'), ple = join(directory, 'ple.gguf');
    writeFileSync(mtp, 'fixture'); writeFileSync(ple, 'fixture');
    writeFileSync(path, JSON.stringify({ args: ['--spec', '7', '--prefill', '512', '--kv', 'fp8', '--kv-resident', '8192',
      '--vram-reserve-mib', '384', '--ram-keep-gib', '3', '--ple-row-cache', '0', '--ple-inflight', '256', '--ple-io', 'direct'],
      drafting: 'off', qwen4_mtp: mtp }));
    const model = { id: 'm', engine: 'strata', max_context: 196608, strataConfig: { path }, companions: { ple }, engineOptions: { strata: { prefill: 1024 } } };
    const manager = { state: () => ({ defaultEngine: 'strata' }), config: () => ({}) };
    const list = tuningCandidates(model, {}, manager, () => 'strata');
    const baseline = list[0];
    assert.equal(list.length, 15);
    assert.equal(baseline.spec, 7);
    assert.equal(baseline.prefill, 1024, 'explicit profile setting overrides the prepared config');
    assert.equal(baseline.kv, 'fp8');
    assert.equal(baseline.kvResident, 8192);
    assert.equal(baseline.vramReserve, 384);
    assert.equal(baseline.ramKeep, 3);
    assert.equal(baseline.pleRowCache, 0);
    assert.equal(baseline.pleInflight, 256);
    assert.equal(baseline.pleIo, 'direct');
    assert.equal(baseline.drafting, 'off');
    assert.ok(list.some(candidate => candidate.drafting === 'mtp'), 'models with a prepared MTP drafter test it against the current mode');
    assert.ok(new Set(list.filter(candidate => candidate.drafting === 'mtp').map(candidate => candidate.spec)).size >= 2,
      'the MTP sweep tests more than one speculative token count');
    assert.ok(list.some(candidate => candidate.pleRowCache !== baseline.pleRowCache));
    assert.ok(list.some(candidate => candidate.pleIo !== baseline.pleIo));
    assert.equal(new Set(list.map(candidateKey)).size, list.length);
    assert.ok(list.every(candidate => ['fp8', 'int8', 'fp16'].includes(candidate.kv)));
    assert.ok(list.some(candidate => candidate.kv === 'int8'));
    assert.ok(list.some(candidate => candidate.kv === 'fp16'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('MTP tuning trial reaches the prepared Strata config with its selected mode and speculative count', () => {
  const directory = mkdtempSync(join(tmpdir(), 'basalt-mtp-launch-'));
  try {
    const modelPath = join(directory, 'model.gguf'), mtp = join(directory, 'mtp.gguf'), tokenizer = join(directory, 'tokenizer');
    const executable = join(directory, 'strata.exe'), configPath = join(directory, 'Strata-config.json');
    for (const path of [modelPath, mtp, executable]) writeFileSync(path, 'fixture');
    mkdirSync(tokenizer);
    writeFileSync(configPath, JSON.stringify({ args: ['--spec', '7', '--max-context', '32768'], tokenizer,
      qwen4_mtp: mtp, qwen4_mtp_mode: 'on', drafting: 'off' }));
    const model = { path: modelPath, alias: 'm', max_context: 32768, strataConfig: { path: configPath } };
    const launch = preparedStrataLauncher(model, { context: 32768, port: 18500, vision: 'no', drafting: 'mtp', spec: 4 }, directory, executable,
      { root: directory, python: executable });
    const prepared = JSON.parse(readFileSync(launch.args[launch.args.indexOf('--config') + 1], 'utf8'));
    assert.equal(prepared.drafting, 'mtp');
    assert.equal(prepared.mtp, true);
    assert.equal(prepared.qwen4_mtp, mtp);
    assert.equal(prepared.args[prepared.args.indexOf('--spec') + 1], '4');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('default sweep uses 15 settings and covers distinct Basalt tuning axes', () => {
  const list = candidates('basalt');
  assert.equal(list.length, 15);
  assert.match(list[0].label, /^当前设置/);
  assert.ok(list.some(item => item.values?.prefill !== undefined));
  assert.ok(list.some(item => item.values?.spec !== undefined));
  assert.ok(list.some(item => item.values?.kv !== undefined));
  assert.ok(list.some(item => item.values?.vram_reserve_mib !== undefined));
  assert.ok(list.some(item => ['auto', 'mtp', 'off'].includes(item.values?.drafting)), 'Basalt tests supported draft decoding modes');
  const mtp = list.find(item => item.values?.drafting === 'mtp');
  assert.ok(buildBasaltArgs({ path: 'x.basalt', max_context: 32768, drafting_default: true }, mtp, 18500).includes('mtp'),
    'the selected MTP mode reaches Basalt launch arguments');
  assert.ok(list.some(item => item.values?.kv_resident !== undefined));
  assert.ok(list.some(item => item.values?.kv === 'fp16'));
  assert.ok(list.some(item => item.values?.ram_reserve_mib !== undefined));
  assert.ok(list.some(item => item.values?.checkpoint_pool_mib !== undefined));
  assert.ok(!buildBasaltArgs({ path: 'x.basalt', max_context: 32768 }, list[0], 18500).includes('--kv-resident'),
    'the baseline does not gain a new KV residency override');
  const resident = list.find(item => item.values?.kv_resident !== list[0].values?.kv_resident);
  const basaltArgs = buildBasaltArgs({ path: 'x.basalt', max_context: 32768 }, resident, 18500);
  assert.equal(basaltArgs[basaltArgs.indexOf('--kv-resident') + 1], String(resident.values.kv_resident));
  const launchKeys = list.map(item => JSON.stringify(buildBasaltArgs({ path: 'x.basalt', max_context: 32768, drafting_default: true }, item, 18500)));
  assert.equal(new Set(launchKeys).size, launchKeys.length, 'each Basalt candidate changes the real command line');
});

test('llama.cpp and Ollama sweep exactly 20 candidates and test their supported controls', () => {
  const llama = candidates('llama.cpp', { architecture: 'qwen2moe' });
  const ollama = candidates('ollama');
  assert.equal(llama.length, 20);
  assert.equal(ollama.length, 20);
  assert.ok(llama.some(item => item.ubatch !== undefined));
  assert.ok(llama.some(item => item.flashAttention !== undefined));
  assert.ok(llama.some(item => item.cacheK !== undefined));
  assert.ok(llama.some(item => item.cacheV !== undefined));
  assert.ok(llama.some(item => item.mlock !== undefined));
  assert.ok(llama.some(item => item.cpuMoe !== undefined));
  assert.ok(llama.some(item => item.vramReserve !== undefined));
  assert.ok(ollama.some(item => item.batch !== undefined));
  assert.ok(ollama.some(item => item.threads !== undefined));
  assert.ok(!candidates('llama.cpp', { architecture: 'llama' }).some(item => item.cpuMoe !== undefined),
    'MoE-only controls are not wasted on dense models');
});

test('throughput uses repeated median and rejects improvements inside the noise floor', () => {
  const measured = medianMeasurement([
    { prefillTps: 100, outputTps: 20, prefillMs: 1, generationMs: 1, promptTokens: 10, outputTokens: 10 },
    { prefillTps: 400, outputTps: 40, prefillMs: 3, generationMs: 3, promptTokens: 30, outputTokens: 30 },
    { prefillTps: 200, outputTps: 30, prefillMs: 2, generationMs: 2, promptTokens: 20, outputTokens: 20 },
  ]);
  assert.equal(measured.prefillTps, 200);
  assert.equal(measured.outputTps, 30);
  assert.equal(beatsBaseline({ prefillTps: 201, outputTps: 30 }, { prefillTps: 200, outputTps: 30 }), false);
  assert.equal(beatsBaseline({ prefillTps: 220, outputTps: 33 }, { prefillTps: 200, outputTps: 30 }), true);
});

test('all supported sweeps are distinct and preserve context, vision and cache precision at boundary sizes', () => {
  for (const engine of ['basalt', 'strata', 'llama.cpp', 'ollama', 'koboldcpp', 'powerinfer']) for (const context of [128, 8192, 1048576]) {
    const list = candidates(engine, { max_context: context, vision_default: true });
    assert.equal(list.length, candidateCount(engine), `${engine}/${context}`);
    assert.equal(new Set(list.map(candidateKey)).size, list.length);
    assert.ok(list.every(item => item.context === context && item.vision === 'yes' && item.persist === false && item.autotuneTrial === true));
    if (engine === 'llama.cpp') assert.ok(list.every(item => item.ubatch <= item.batch && ['f16', 'q8_0', 'q4_0'].includes(item.cacheK) && item.cacheK === item.cacheV));
    if (engine === 'basalt') assert.ok(list.every(item => ['int8', 'fp16'].includes(item.values.kv)));
  }
});

test('KV precision sweep enforces an eight-bit minimum for each supported engine', () => {
  const basalt = candidates('basalt', { kv: 'nvfp4' });
  assert.equal(basalt[0].values.kv, 'int8');
  assert.match(basalt[0].label, /8 位下限/);
  assert.ok(basalt.every(item => ['int8', 'fp16'].includes(item.values.kv)));
  assert.ok(basalt.some(item => item.values.kv === 'fp16'));

  const strata = candidates('strata', { engineOptions: { strata: { kv: 'q4_0' } } });
  assert.equal(strata[0].kv, 'fp8');
  assert.match(strata[0].label, /8 位下限/);
  assert.ok(strata.every(item => ['fp8', 'int8', 'fp16'].includes(item.kv)));
  assert.ok(['fp8', 'int8', 'fp16'].every(value => strata.some(item => item.kv === value)));

  const llama = candidates('llama.cpp', { engineOptions: { 'llama.cpp': { cacheK: 'q4_0', cacheV: 'q4_0' } } });
  assert.equal(llama[0].cacheK, 'q8_0');
  assert.equal(llama[0].cacheV, 'q8_0');
  assert.match(llama[0].label, /8 位下限/);
  assert.ok(llama.every(item => ['q8_0', 'f16'].includes(item.cacheK) && ['q8_0', 'f16'].includes(item.cacheV)));
  assert.ok(llama.some(item => item.cacheK === 'f16' && item.cacheV === 'f16'));
});

test('Basalt vision baseline matches the normal launcher instead of silently changing memory reservation', () => {
  const model = { id: 'm', path: 'x.basalt', max_context: 1048576, vision_default: true, vram_reserve_mib: 512 };
  const base = candidates('basalt', model)[0];
  const normal = buildBasaltArgs(model, { vision: 'yes' }, 18500), tuned = buildBasaltArgs(model, base, 18500);
  const value = (args, flag) => args[args.indexOf(flag) + 1];
  assert.equal(value(tuned, '--vram-reserve-mib'), value(normal, '--vram-reserve-mib'));
  assert.equal(value(tuned, '--max-context'), '1048576');
});

test('refinement combines measured winners without changing budget, context or introducing duplicates', () => {
  const list = candidates('llama.cpp', { max_context: 1048576 });
  const results = list.slice(0, 17).map((item, i) => ({ ...item, measurement: { prefillTps: 100 + i * 10, outputTps: 20 + i } }));
  const previous = list.slice(0, 17).map(candidateKey);
  refineCandidates(list, results, 17);
  assert.equal(list.length, 20);
  assert.deepEqual(list.slice(0, 17).map(candidateKey), previous);
  assert.equal(new Set(list.map(candidateKey)).size, 20);
  assert.ok(list.every(item => item.context === 1048576 && item.ubatch <= item.batch));
  assert.ok(list.slice(17).some(item => item.label.startsWith('组合细搜')));
});

test('real launch arguments honor candidate overrides instead of saved engine settings', () => {
  const model = { path: 'D:/model.gguf', alias: 'm', engineOptions: { 'llama.cpp': { threads: 2, batch: 256, ubatch: 64, flashAttention: 'off', mmap: true } } };
  const args = buildEngineArgs('llama.cpp', model, { context: 1048576, gpuLayers: 'auto', threads: 12, batch: 2048, ubatch: 512, flashAttention: 'on', mmap: false }, 18500);
  for (const [flag, expected] of Object.entries({ '--threads': '12', '--batch-size': '2048', '--ubatch-size': '512', '--flash-attn': 'on', '--ctx-size': '1048576' })) {
    assert.equal(args[args.indexOf(flag) + 1], expected, flag);
    assert.equal(args.filter(value => value === flag).length, 1);
  }
  assert.ok(args.includes('--no-mmap'));
  assert.deepEqual(strataOptionOverrides({ engineOptions: { strata: { prefill: 128 } } }, { prefill: 8192, spec: 16, vramReserve: 0, kvResident: 65536 }), ['--set', 'spec=16', '--set', 'prefill=8192', '--set', 'vram-reserve-mib=0', '--set', 'kv-resident=65536']);
  assert.match(ollamaModelDefinition(model, { context: 1048576, threads: 12, batch: 2048, gpuLayers: 32 }), /PARAMETER num_thread 12\n/);
});

test('noise is measured within prompt profiles and a long-prompt regression cannot hide behind a short-prompt gain', () => {
  const samples = [0, 1, 0, 1].map(profile => ({ profile, prefillTps: profile ? 1000 : 100, outputTps: 20 }));
  const baseline = medianMeasurement(samples);
  assert.equal(baseline.prefillMad, 0);
  const regression = medianMeasurement(samples.map(s => ({ ...s, prefillTps: s.profile ? 900 : 500, outputTps: 40 })));
  assert.equal(beatsBaseline(regression, baseline), false);
  assert.equal(beatsBaseline({ ...baseline, prefillTps: 2000, outputTps: 19 }, baseline), false);
  const faster = medianMeasurement(samples.map(s => ({ ...s, prefillTps: s.prefillTps * 1.1, outputTps: 22 })));
  assert.equal(beatsBaseline(faster, baseline), true);
});

test('inactive manual-GPU reservation changes do not count as distinct llama trials', () => {
  const list = candidates('llama.cpp', { gpuLayers: 0 });
  assert.equal(list.length, 20);
  const launchKeys = list.map(item => JSON.stringify(buildEngineArgs('llama.cpp', { path: 'D:/model.gguf', alias: 'm' }, item, 18500)));
  assert.equal(new Set(launchKeys).size, launchKeys.length, 'every candidate must alter real engine launch behavior');
  assert.equal(new Set(launchKeys).size, 20);
  const manual = list[0];
  assert.equal(candidateKey(manual), candidateKey({ ...manual, vramReserve: 8192 }));
});

test('PowerInfer thread search respects the supported upper limit', () => {
  const manager = { state: () => ({ defaultEngine: 'powerinfer' }), config: () => ({ threads: 512 }) };
  const list = tuningCandidates({ id: 'm', max_context: 1048576, engine: 'powerinfer' }, {}, manager, () => 'powerinfer');
  assert.equal(list.length, 15);
  assert.ok(list.every(item => item.threads >= 1 && item.threads <= 512));
});

test('the existing tuning action can run an internal extreme search without changing the tuning UI contract', () => {
  for (const engine of ['basalt', 'strata', 'llama.cpp', 'ollama']) {
    const manager = { state: () => ({ defaultEngine: engine }), config: () => ({ gpuLayers: 'auto', batch: 512, threads: 8, ubatch: 128 }) };
    const list = tuningCandidates({ id: 'm', format: 'gguf', max_context: 1048576, engine }, { engine, tuningDepth: 'extreme' }, manager, () => engine);
    assert.equal(list.length, candidateCount(engine, 'extreme'));
    assert.equal(new Set(list.map(candidateKey)).size, list.length);
    assert.ok(list.every(item => item.context === 1048576 && item.autotuneTrial === true));
    if (engine === 'basalt') assert.ok(list.every(item => ['int8', 'fp16'].includes(item.values.kv)));
    if (engine === 'strata') assert.ok(list.every(item => ['fp8', 'int8', 'fp16'].includes(item.kv)));
    if (engine === 'llama.cpp') assert.ok(list.every(item => ['q8_0', 'f16'].includes(item.cacheK) && item.cacheK === item.cacheV));
  }
});

test('repeated samples reduce the noise gate without accepting a regression or one lucky run', () => {
  const baseline = medianMeasurement(Array.from({ length: 16 }, (_, n) => ({ profile: n % 2,
    prefillTps: n % 4 < 2 ? 90 : 110, outputTps: n % 4 < 2 ? 18 : 22 })));
  const faster = medianMeasurement(baseline.samples.map(sample => ({ ...sample, prefillTps: sample.prefillTps * 1.1, outputTps: sample.outputTps * 1.1 })));
  assert.equal(comparisonDecision(faster, baseline).accepted, true);
  assert.ok(comparisonDecision(faster, baseline).requiredGain < .1);
  assert.equal(comparisonDecision({ ...faster, outputTps: baseline.outputTps * .9 }, baseline).accepted, false);
  assert.equal(comparisonDecision({ prefillTps: 110, outputTps: 22, prefillMad: .1 }, { prefillTps: 100, outputTps: 20 }).accepted, false);
  assert.match(comparisonDecision(baseline, baseline).reason, /未达到/);
});

test('quick mode tests fewer repeats and accepts repeatable small improvements', () => {
  assert.ok(tuningPolicy('normal').discoveryRounds < tuningPolicy('extreme').discoveryRounds);
  assert.ok(tuningPolicy('normal').dailyRounds < tuningPolicy('extreme').dailyRounds);
  const baseline = { prefillTps: 100, outputTps: 20 }, candidate = { prefillTps: 102, outputTps: 20.4 };
  assert.equal(comparisonDecision(candidate, baseline, tuningPolicy('normal').minimumGain).accepted, true);
  assert.equal(comparisonDecision(candidate, baseline, tuningPolicy('extreme').minimumGain).accepted, false);
});

test('Basalt reads actual embedded draft modes and excludes zero expert memory', () => {
  const folder = mkdtempSync(join(tmpdir(), 'basalt-draft-capabilities-'));
  try {
    const path = join(folder, 'model.basalt'); basaltFixture(path, { draftModes: ['mtp', 'dflash2'] });
    const manager = { state: () => ({ defaultEngine: 'basalt' }), config: () => ({}) };
    const list = tuningCandidates({ id: 'm', path, engine: 'basalt', max_context: 1048576 }, { tuningDepth: 'extreme' }, manager, () => 'basalt');
    assert.ok(list.some(item => item.values.drafting === 'dflash2'));
    assert.ok(!list.some(item => item.values.drafting === 'dmtp'));
    assert.ok(list.every(item => item.values.resident_budget_gib > 0));
    assert.ok(list.every(item => item.values.checkpoint_pool_mib >= 128));
    assert.ok(list.slice(0, 12).some(item => Number(item.values.prefill) >= 1024), 'broad prefill choices must appear early');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
