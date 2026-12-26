import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectBasaltModel, resolveModelFiles, basaltLocalPreview } from '../server/basalt-model-files.mjs';
import { createBasaltDownloads } from '../server/basalt-downloads.mjs';
import { createNativeControl } from '../server/basalt-control.mjs';
import { browseLocalModels } from '../server/local-models.mjs';
import { basaltFixture } from './helpers/local-basalt.mjs';

test('container PLE is detected inside gguf weights, and only complete draft components enable MTP', t => {
 const root=temp(t), file=join(root,'table.basalt');
 basaltFixture(file,{ple:true,draftModes:['mtp']});
 const info=inspectBasaltModel(file);
 assert.equal(info.hasPleTable,true);
 assert.deepEqual(info.pleTable,{bytes:64,type:'Q5_1',section:'gguf'});
 assert.deepEqual(info.draftModes,['mtp']);
 const bytes=readFileSync(file);
 const at=bytes.indexOf(Buffer.from('mtp/experts'));
 bytes.write('mtp/removed',at);writeFileSync(file,bytes);
 assert.deepEqual(inspectBasaltModel(file).draftModes,[]);
});
import { ggufFixture } from './helpers/local-gguf.mjs';
const temp = t => { const path = mkdtempSync(join(tmpdir(), 'basalt-import-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };
const waitJob = async control => { for (let i = 0; i < 100 && control.state().jobs.at(-1)?.state === 'running'; i++) await new Promise(r => setTimeout(r, 10)); return control.state().jobs.at(-1); };

test('Basalt metadata comes from the manifest, independent of the file name', t => {
  const root = temp(t), file = join(root, 'renamed.BASALT'); const original = basaltFixture(file, { name: 'User model', architecture: 'qwen4exp', vision: true });
  const info = inspectBasaltModel(`"${file}"`);
  assert.equal(info.format, 'basalt'); assert.equal(info.name, 'User model'); assert.equal(info.architecture, 'qwen4exp'); assert.equal(info.contextLength, 131072); assert.equal(info.readsPictures, true); assert.equal(info.canLoad, true);
  assert.deepEqual(readFileSync(file), original);
  assert.equal(basaltLocalPreview(file).variant.local.format, 'basalt');
});
test('invalid, truncated and renamed files are rejected before registration', t => {
  const root = temp(t), file = join(root, 'bad.basalt'); writeFileSync(file, 'test'); assert.throws(() => inspectBasaltModel(file), /不完整/);
  const data = basaltFixture(file); data[65536] ^= 1; writeFileSync(file, data); assert.throws(() => inspectBasaltModel(file), /校验失败/);
  ggufFixture(file); assert.throws(() => inspectBasaltModel(file), /不完整|BASALTMF/);
  writeFileSync(join(root, 'old.strata'), 'STRATA'); assert.throws(() => inspectBasaltModel(join(root, 'old.strata')), /不完整|有效/);
});
test('Basalt multi-part packs require the first part and matching complete companion files', t => {
  const root = temp(t), first = join(root, 'pack-01.basalt'), second = join(root, 'pack-02.basalt');
  const one = basaltFixture(first), firstHeader = Buffer.from(one.subarray(0, 65536)), metadata = one.subarray(65536);
  firstHeader.writeUInt32LE(3, 8); firstHeader.writeUInt32LE(2, 12); firstHeader[25] = 1;
  const id = Buffer.alloc(32, 7); id.copy(firstHeader, 32);
  const entry = 64 + 128; firstHeader.write('experts', entry); firstHeader.writeBigUInt64LE(65536n, entry + 64); firstHeader.writeBigUInt64LE(16n, entry + 72); firstHeader[entry + 112] = 1;
  firstHeader.writeBigUInt64LE(65552n, 64 + 256); id.copy(firstHeader, 64 + 256 + 8);
  const secondFile = Buffer.alloc(65552); secondFile.write('BASALTMF'); secondFile.writeUInt32LE(3, 8); secondFile.writeBigUInt64LE(65552n, 16); secondFile[24] = 1; secondFile[25] = 1; id.copy(secondFile, 32);
  writeFileSync(first, Buffer.concat([firstHeader, metadata])); writeFileSync(second, secondFile);
  assert.equal(inspectBasaltModel(first).files.length, 2); assert.equal(resolveModelFiles(root).path, first);
  assert.throws(() => inspectBasaltModel(second), /第一|分片/);
  secondFile[32] = 8; writeFileSync(second, secondFile); assert.throws(() => inspectBasaltModel(first), /不匹配/);
  rmSync(second); assert.throws(() => inspectBasaltModel(first), /分卷缺失/);
});
test('GGUF metadata is recognized and recommends a compatible inference engine', t => {
  const root = temp(t), file = join(root, 'model.gguf'); ggufFixture(file, { name: 'GGUF user model', arch: 'llama', context: 65536 });
  const info = inspectBasaltModel(file);
  assert.equal(info.format, 'gguf'); assert.equal(info.architecture, 'llama'); assert.equal(info.contextLength, 65536); assert.equal(info.canLoad, true); assert.equal(info.recommendedEngine, 'llama.cpp');
});
test('GGUF shards are resolved from any part and missing or mismatched shards are rejected', t => {
  const root = temp(t), first = join(root, 'model-00001-of-00002.gguf'), second = join(root, 'model-00002-of-00002.gguf');
  ggufFixture(first, { splitNo: 0, splitCount: 2 }); ggufFixture(second, { splitNo: 1, splitCount: 2 });
  assert.equal(inspectBasaltModel(second).path, first); assert.equal(inspectBasaltModel(second).files.length, 2);
  rmSync(first); assert.throws(() => inspectBasaltModel(second));
});
test('directory scanning and browser show model formats and refuse ambiguous main files', async t => {
  const root = temp(t), file = join(root, 'm.basalt'); basaltFixture(file); writeFileSync(join(root, 'notes.txt'), 'keep');
  assert.equal(resolveModelFiles(root).path, file);
  const scan = await createBasaltDownloads().scan(root);
  assert.equal(scan.builds[0].can_start, true); assert.equal(scan.builds[0].can_import, true); assert.equal(scan.use.gguf_dir, file); assert.equal(scan.writes_nothing, true);
  const gguf = join(root, 'm.gguf'); ggufFixture(gguf); assert.throws(() => resolveModelFiles(root), /多个模型/);
  assert.deepEqual(browseLocalModels(root).entries.map(e => e.name), ['m.basalt', 'm.gguf']);
});
test('background verification reads local files and returns a checksum without claiming an upstream pin', async t => {
  const root = temp(t), file = join(root, 'm.basalt'); basaltFixture(file); const downloads = createBasaltDownloads();
  const { id } = downloads.startVerify(file);
  for (let i = 0; i < 100 && downloads.verifyStatus(id).state === 'running'; i++) await new Promise(r => setTimeout(r, 10));
  const check = downloads.verifyStatus(id);
  assert.equal(check.state, 'done', check.error); assert.match(check.result.files[0].sha256, /^[a-f0-9]{64}$/); assert.equal(check.result.files[0].verified, 'not_pinned');
});
test('both formats register persistently, deduplicate, expose tuning parameters and preserve weights', async t => {
  const root = temp(t), config = join(root, 'config.json'), basalt = join(root, 'm.basalt'), gguf = join(root, 'm.gguf');
  const original = basaltFixture(basalt); ggufFixture(gguf); writeFileSync(config, JSON.stringify({ models: [] }));
  const old = process.env.BASALT_CONFIG; process.env.BASALT_CONFIG = config;
  t.after(() => { if (old === undefined) delete process.env.BASALT_CONFIG; else process.env.BASALT_CONFIG = old; });
  let spawned = 0;
  const options = { directory: join(root, 'data'), fetcher: async () => { throw new Error('No inference for import tests'); }, spawnProcess: () => { spawned++; throw new Error('must not spawn'); } };
  const control = createNativeControl(options); t.after(() => control.close()); await control.refresh();
  const first = control.importModel(basalt, 'My model'); assert.equal(control.importModel(basalt).id, first.id);
  control.operation('register', { ownPath: gguf, displayName: 'My GGUF' }); const job = await waitJob(control); assert.equal(job.state, 'done', job.error);
  const second = control.state().installed.models.find(m => m.model !== first.id);
  assert.equal(control.settings(first.id).modelFile.format, 'basalt'); assert.equal(control.settings(second.model).modelFile.format, 'gguf');
  control.save(second.model, { values: { max_context: 16384, resident_budget_gib: 4, spec: 3 } }); assert.equal(control.settings(second.model).values.max_context, 16384);
  control.operation('load', { model: second.model, engine: 'basalt' }); const refused = await waitJob(control); assert.equal(refused.state, 'error'); assert.match(refused.error, /不支持/); assert.equal(spawned, 0);
  await control.close(); const restarted = createNativeControl(options); t.after(() => restarted.close()); await restarted.refresh();
  assert.equal(restarted.state().installed.models.length, 2); assert.equal(restarted.settings(second.model).values.spec, 3);
  restarted.operation('remove', { model: first.id }); await waitJob(restarted); assert.deepEqual(readFileSync(basalt), original);
});
