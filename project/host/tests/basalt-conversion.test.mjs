import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createModelConversion } from '../server/basalt-conversion.mjs';
import { inspectBasaltModel, discoverStrataConfig } from '../server/basalt-model-files.mjs';
import { ggufFixture } from './helpers/local-gguf.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';

function rig(t, mode = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'basalt-conversion-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'main.gguf'), mtp = join(root, 'mtp.gguf');
  ggufFixture(source, { arch: 'qwen4exp' }); writeFileSync(mtp, 'sidecar');
  const main = { ...inspectBasaltModel(source), ready: true, companions: { mtp } };
  const models = [main], imports = [], calls = []; let locked = false;
  const native = { models: () => models, state: () => ({ instances: [], jobs: [] }),
    acquireModelFiles: () => { assert.equal(locked, false); locked = true; return () => { locked = false; }; },
    forgetConvertedSources: ids => { for (let i = models.length - 1; i >= 0; i--) if (ids.includes(models[i].id)) models.splice(i, 1); },
    importModel: path => { const model = inspectBasaltModel(path); models.push(model); imports.push(model); return model; } };
  const run = async (_python, args, { signal }) => {
    calls.push(args);
    if (mode === 'cancel') { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); signal.throwIfAborted(); }
    if (args.includes('--verify')) { assert.equal(existsSync(source), true); if (mode === 'verify-fails') throw new Error('fixture integrity failure'); return; }
    const out = args[args.indexOf('--out') + 1];
    if (args[0].endsWith('qwen4_split_gguf.py')) ggufFixture(out, { arch: 'qwen4exp' });
    else if (args[0].endsWith('qwen4_mtp_rt.py')) { mkdirSync(out); for (const file of ['experts.bin', 'experts.txt', 'dense.bin', 'dense.txt']) writeFileSync(join(out, file), 'fixture'); }
    else if (args[0].endsWith('iq_pack.py')) { mkdirSync(join(out, 'tokenizer'), { recursive: true }); for (const file of ['index.txt', 'dense.bin', 'native_experts.txt', 'tokenizer/tokenizer.json']) writeFileSync(join(out, file), '{}'); }
    else basaltFixture(out, { draftModes: args.includes('--mtp-gguf') && mode !== 'missing-mtp' ? ['mtp'] : [], ple: mode !== 'missing-ple' && (args.includes('--ple-gguf') || inspectBasaltModel(source).hasPleTable) });
  };
  const manager = createModelConversion({ native, directory: join(root, 'jobs'), run, python: () => 'fixture-python' });
  return { root, source, mtp, main, models, imports, calls, native, manager, locked: () => locked };
}
async function finish(manager) {
  for (let i = 0; i < 500 && manager.state().jobs.at(-1).state === 'running'; i++) await delay(10);
  return manager.state().jobs.at(-1);
}
test('conversion embeds selected MTP sections, verifies against its source and retains originals', async t => {
  const r = rig(t); r.manager.start({ model: r.main.id, target: 'basalt', includeCompanions: true });
  assert.equal(r.locked(), true);
  const job = await finish(r.manager); assert.equal(job.state, 'done', job.message);
  assert.equal(r.calls.length, 2); assert.equal(r.imports.length, 1); assert.equal(r.locked(), false);
  assert.equal(existsSync(r.source), true); assert.equal(existsSync(r.mtp), true);
  assert.equal(inspectBasaltModel(job.results[0].path).draftModes.includes('mtp'), true);
  for (const args of r.calls) assert.equal(args[args.indexOf('--mtp-gguf') + 1], r.mtp);
  assert.equal(existsSync(join(job.results[0].folder, 'mtp.gguf')), false);
  const manifest = JSON.parse(readFileSync(join(job.results[0].folder, 'conversion.json'), 'utf8'));
  assert.equal(manifest.embeddedMtp, true);
  assert.equal(existsSync(join(job.results[0].folder, 'sources', 'mtp.gguf')), false, 'large attachments are copied only once');
});
test('space estimates count attachment copies per output and an additional Strata MTP runtime', t => {
  const r = rig(t), mainBytes = statSync(r.source).size, mtpBytes = statSync(r.mtp).size;
  const options = { model: r.main.id, includeCompanions: true };
  assert.equal(r.manager.preview({ ...options, target: 'basalt' }).requiredBytes, mainBytes * 3 + mtpBytes + 256 * 1024 ** 2);
  assert.equal(r.manager.preview({ ...options, target: 'strata' }).requiredBytes, mainBytes * 3 + mtpBytes * 2 + 256 * 1024 ** 2);
  r.models.push({ ...r.main, id: 'shared-main' });
  assert.equal(r.manager.preview({ ...options, target: 'basalt', models: ['shared-main'] }).requiredBytes, (mainBytes * 3 + mtpBytes) * 2 + 256 * 1024 ** 2);
});
test('a converter that omits requested MTP sections never imports a false success or deletes sources', async t => {
 const r=rig(t,'missing-mtp');r.manager.start({model:r.main.id,target:'basalt',includeCompanions:true,keepOriginals:false});
 const job=await finish(r.manager);assert.equal(job.state,'error');assert.match(job.message,/MTP/);
 assert.equal(r.imports.length,0);assert.equal(existsSync(r.source),true);
});
test('a converter that loses the PLE table is rejected before import', async t => {
 const r=rig(t,'missing-ple');ggufFixture(r.source,{arch:'qwen4exp',tensorName:'per_layer_token_embd.weight'});
 r.manager.start({model:r.main.id,target:'basalt'});
 const job=await finish(r.manager);assert.equal(job.state,'error');assert.match(job.message,/PLE/);assert.equal(r.imports.length,0);
});
test('selected in-file next-n layers are sent through the MTP conversion path', async t => {
 const r=rig(t);r.main.companions={};rmSync(r.mtp);
 ggufFixture(r.source,{arch:'qwen4exp',extra:[['qwen4exp.nextn_predict_layers',4,1]]});
 r.manager.start({model:r.main.id,target:'basalt',includeCompanions:true});
 const job=await finish(r.manager);assert.equal(job.state,'done',job.message);
 assert.equal(r.calls[0][r.calls[0].indexOf('--mtp-gguf')+1],r.source);
});
test('failed output verification never imports a result or deletes originals', async t => {
  const r = rig(t, 'verify-fails'); r.manager.start({ model: r.main.id, target: 'basalt', keepOriginals: false });
  const job = await finish(r.manager); assert.equal(job.state, 'error'); assert.match(job.message, /integrity/);
  assert.equal(existsSync(r.source), true); assert.equal(r.imports.length, 0); assert.equal(r.locked(), false);
  assert.equal(readdirSync(r.root).some(name => name.includes('-basalt-')), false);
});
test('explicit original deletion happens only after conversion, verification and library import; sidecars remain', async t => {
  const r = rig(t); r.manager.start({ model: r.main.id, target: 'basalt', keepOriginals: false, includeCompanions: true });
  const job = await finish(r.manager); assert.equal(job.state, 'done', job.message);
  assert.equal(existsSync(r.source), false); assert.equal(existsSync(r.mtp), true);
  assert.ok(!r.models.some(model => model.id === r.main.id)); assert.equal(r.imports.length, 1);
});
test('shared source paths are preserved when deletion was selected', async t => {
  const r = rig(t); r.models.push({ ...r.main, id: 'other-record' });
  r.manager.start({ model: r.main.id, target: 'basalt', keepOriginals: false });
  const job = await finish(r.manager); assert.equal(job.state, 'done'); assert.equal(existsSync(r.source), true);
  assert.ok(job.warnings.some(text => text.includes('其他模型引用')));
});
test('cancellation waits for the converter to stop before releasing the lease and keeps source intact', async t => {
  const r = rig(t, 'cancel'); const job = r.manager.start({ model: r.main.id, target: 'basalt', keepOriginals: false });
  await delay(20); r.manager.cancel(job.id); assert.equal(r.locked(), true);
  assert.equal((await finish(r.manager)).state, 'cancelled'); assert.equal(r.locked(), false); assert.ok(existsSync(r.source));
});
test('Strata output is a prepared pack with discoverable launch config, not a renamed GGUF', async t => {
  const r = rig(t); const preview = r.manager.preview({ model: r.main.id, target: 'strata' });
  assert.match(preview.notice, /不是重新量化成 .strata/);
  r.manager.start({ model: r.main.id, target: 'strata' }); const job = await finish(r.manager);
  assert.equal(job.state, 'done', job.message); assert.ok(job.results[0].path.endsWith('.gguf'));
  const config = discoverStrataConfig(job.results[0].path, 'qwen4exp'); assert.ok(config);
  const stored = JSON.parse(readFileSync(config.path, 'utf8')); assert.ok(existsSync(stored.args[1]));
  assert.equal(existsSync(join(job.results[0].folder, 'sources', 'main.gguf')), false, 'without a PLE table the complete input is not redundantly copied before splitting');
  assert.equal(r.calls.find(args => args[0].endsWith('qwen4_split_gguf.py'))[2], r.source);
});

test('identification refreshes metadata, discovers new sidecars, and reports missing files and unsupported targets', t => {
  const r = rig(t);
  ggufFixture(r.source, { arch: 'qwen4exp', extra: [['qwen4exp.nextn_predict_layers', 4, 1]], tensorName: 'per_layer_token_embd.weight' });
  const vision = join(r.root, 'mmproj.gguf'); writeFileSync(vision, 'sidecar');
  const detected = r.manager.inspect({ model: r.main.id }).models[0];
  assert.equal(detected.embeddedMtp, true); assert.equal(detected.embeddedPle, true);
  assert.ok(detected.attachments.some(item => item.role === 'mmproj' && item.path === vision));
  assert.ok(r.manager.preview({ model: r.main.id, target: 'basalt', includeCompanions: true, keepOriginals: false }));
  rmSync(r.mtp);
  assert.throws(() => r.manager.preview({ model: r.main.id, target: 'basalt', includeCompanions: true }), /已移动或删除/);
  ggufFixture(r.source, { arch: 'llama' });
  const unsupported = r.manager.inspect({ model: r.main.id }).models[0];
  assert.equal(unsupported.targets.basalt.supported, false); assert.equal(unsupported.targets.strata.supported, false);
  assert.throws(() => r.manager.preview({ model: r.main.id, target: 'basalt' }), /架构/);
  rmSync(r.source); assert.match(r.manager.inspect({ model: r.main.id }).models[0].error, /不存在/);
});

test('an unrelated unique sidecar is not automatically attached to a model', t => {
  const r = rig(t); r.main.companions = {}; rmSync(r.mtp);
  writeFileSync(join(r.root, 'mmproj-unrelated-family.gguf'), 'sidecar');
  const detected = r.manager.inspect({ model: r.main.id }).models[0];
  assert.equal(detected.attachments.length, 0); assert.ok(detected.warnings.some(text => text.includes('无法确认归属')));
});

test('a PLE projection alone is not mistaken for the large embedded PLE table', t => {
  const r = rig(t); ggufFixture(r.source, { arch: 'qwen4exp', tensorName: 'blk.0.ple_key.weight' });
  assert.equal(r.manager.inspect({ model: r.main.id }).models[0].embeddedPle, false);
});

test('missing tokenizer metadata is caught before writing any output', t => {
  const r = rig(t); ggufFixture(r.source, { arch: 'qwen4exp', tokenizerMerges: false });
  const detected = r.manager.inspect({ model: r.main.id }).models[0];
  assert.equal(detected.targets.basalt.supported, false); assert.match(detected.targets.basalt.reason, /分词器/);
  assert.throws(() => r.manager.start({ model: r.main.id, target: 'basalt' }), /分词器/);
  assert.equal(r.locked(), false); assert.equal(r.calls.length, 0);
});

test('Basalt embeds the original projector directly and skips a duplicate external PLE table', async t => {
  const r = rig(t), vision = join(r.root, 'mmproj.gguf'), ple = join(r.root, 'ple.gguf');
  ggufFixture(r.source, { arch: 'qwen4exp', tensorName: 'per_layer_token_embd.weight' });
  writeFileSync(vision, 'projector'); writeFileSync(ple, 'large table fixture');
  r.manager.start({ model: r.main.id, target: 'basalt', includeCompanions: true });
  const job = await finish(r.manager); assert.equal(job.state, 'done', job.message);
  const conversion = r.calls.find(args => args.includes('--out'));
  assert.equal(conversion[conversion.indexOf('--mmproj') + 1], vision);
  assert.equal(existsSync(join(job.results[0].folder, 'mmproj.gguf')), false);
  assert.equal(existsSync(join(job.results[0].folder, 'ple.gguf')), false);
  assert.equal(existsSync(ple), true); assert.ok(job.warnings.some(text => text.includes('跳过重复复制')));
});

test('tools without structured events still expose observed output bytes during conversion', async t => {
  const r = rig(t); let observed;
  const manager = createModelConversion({ native: r.native, directory: join(r.root, 'fallback-jobs'), python: () => 'fixture-python', run: async (_python, args) => {
    const out = args[args.indexOf('--out') + 1];
    if (args[0].endsWith('qwen4_split_gguf.py')) {
      ggufFixture(out, { arch: 'qwen4exp' });
      await delay(900);
      observed = manager.state().jobs.at(-1).progress;
    } else {
      mkdirSync(join(out, 'tokenizer'), { recursive: true });
      for (const file of ['index.txt', 'dense.bin', 'native_experts.txt', 'tokenizer/tokenizer.json']) writeFileSync(join(out, file), '{}');
    }
  } });
  manager.start({ model: r.main.id, target: 'strata', includeCompanions: false });
  const job = await finish(manager);
  assert.equal(job.state, 'done', job.message);
  assert.equal(observed?.phase, 'convert'); assert.equal(observed?.unit, 'bytes');
  assert.ok(observed.done > 0); assert.equal(observed.total, null);
});
