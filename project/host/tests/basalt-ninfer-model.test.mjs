import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, openSync, closeSync, writeSync, writeFileSync, readFileSync, truncateSync, rmSync, rmdirSync, unlinkSync, statSync, symlinkSync, linkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectBasaltModel, resolveModelFiles, listModelCandidates, basaltLocalPreview } from '../server/basalt-model-files.mjs';

// Real v3 schema/framing: upstream src/artifact/{schema.cpp,framing.h,reader.cpp}.
// Payload bytes are synthetic; these fixtures test import, not engine execution.
const entryMagic = Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]);
const partMagic = Buffer.from([78, 73, 78, 80, 82, 84, 0, 3]);
const temp = t => {
  const root = mkdtempSync(join(tmpdir(), 'basalt-ninfer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
function directory() {
  return {
    components: { text: { config: { model_type: 'qwen4_moe', max_position_embeddings: 262144 }, resources: { 'chat_template.jinja': 'template' } }, vision: { config: {}, target: 'text' } },
    objects: [
      { id: 'template', kind: 'resource', encoding: 'raw_bytes_v1', offset: 0, bytes: 16 },
      { id: 'weights', kind: 'tensor', shape: [4, 4], format: 'f32', layout: 'contiguous_le_v1', offset: 16, bytes: 64 },
    ],
    bindings: { 'text.weight': { object: 'weights' } },
    uses: [{ parameter: 'text.weight', input: 'hidden', activation_policy: 'A16Only' }],
    files: [{ path: null, payload_bytes: 80 }],
    metadata: { name: 'Official schema fixture' }, provenance: {},
  };
}
function fixture(file, root = directory(), { text = JSON.stringify(root) } = {}) {
  const json = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const id = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const paths = [];
  for (const [index, record] of root.files.entries()) {
    const path = index ? join(file, '..', record.path) : file;
    const header = Buffer.alloc(32);
    (index ? partMagic : entryMagic).copy(header);
    header.writeBigUInt64LE(BigInt(index || json.length), 8); id.copy(header, 16);
    const start = index ? 4096 : Math.ceil((32 + json.length) / 4096) * 4096;
    const fd = openSync(path, 'w');
    try { writeSync(fd, header, 0, 32, 0); if (!index) writeSync(fd, json, 0, json.length, 32); }
    finally { closeSync(fd); }
    truncateSync(path, start + record.payload_bytes); paths.push(path);
  }
  return { paths, json, start: Math.ceil((32 + json.length) / 4096) * 4096 };
}
function alter(file, callback) { const bytes = readFileSync(file); callback(bytes); writeFileSync(file, bytes); }

test('NInfer v3 metadata drives format, context and service preview independent of the filename', t => {
  const file = join(temp(t), 'vision-renamed.NINFER'); fixture(file);
  const before = readFileSync(file), info = inspectBasaltModel(file);
  assert.equal(info.format, 'ninfer'); assert.equal(info.version, 3);
  assert.equal(info.recommendedEngine, 'ninfer'); assert.equal(info.canLoad, true);
  assert.equal(info.architecture, 'qwen4_moe'); assert.equal(info.contextLength, 262144);
  assert.equal(info.hasChatTemplate, true); assert.equal(info.readsPictures, true);
  assert.equal(info.name, 'Official schema fixture'); assert.equal(info.bytes, before.length);
  assert.match(info.warnings.join(' '), /Linux \/ WSL NInfer 服务/);
  assert.match(info.warnings.join(' '), /Windows 客户端可连接/);
  const preview = basaltLocalPreview(file);
  assert.equal(preview.variant.local.format, 'ninfer'); assert.equal(preview.variant.contextMax, 262144);
  assert.match(preview.variant.blurb, /已部署/); assert.deepEqual(readFileSync(file), before);
});

test('NInfer directory resolution and candidate list include main files and identify renamed continuations', t => {
  const root = temp(t), file = join(root, 'model.ninfer'), meta = directory();
  meta.files = [{ path: null, payload_bytes: 40 }, { path: 'second.ninfer', payload_bytes: 40 }];
  fixture(file, meta);
  assert.equal(resolveModelFiles(root).path, file);
  assert.deepEqual(listModelCandidates(root).map(item => [item.name, item.role]), [['model.ninfer', 'model'], ['second.ninfer', 'shard']]);
  assert.equal(listModelCandidates(file)[0].role, 'model');
  assert.throws(() => inspectBasaltModel(join(root, 'second.ninfer')), /续片.*主/);
  fixture(join(root, 'another.ninfer')); assert.throws(() => resolveModelFiles(root), /多个模型/);
});

test('NInfer checks exact lengths, 64-bit part indexes and all 16 identity bytes on every continuation', t => {
  const root = temp(t), file = join(root, 'model.ninfer'), meta = directory();
  meta.files = [{ path: null, payload_bytes: 20 }, { path: 'model.ninfer.part-0001', payload_bytes: 20 }, { path: 'other.bin', payload_bytes: 40 }];
  const { paths } = fixture(file, meta), original = paths.map(path => readFileSync(path));
  assert.equal(inspectBasaltModel(file).files.length, 3);
  assert.equal(inspectBasaltModel(file).bytes, paths.reduce((n, path) => n + statSync(path).size, 0));
  for (let index = 0; index < paths.length; index++) {
    for (const delta of [-1, 1]) {
      truncateSync(paths[index], original[index].length + delta);
      assert.throws(() => inspectBasaltModel(file), /长度/);
      writeFileSync(paths[index], original[index]);
    }
    if (index) {
      for (const at of [0, 7, 8, 15, 16, 31]) {
        alter(paths[index], bytes => { bytes[at] ^= 1; });
        assert.throws(() => inspectBasaltModel(file), /identity/);
        writeFileSync(paths[index], original[index]);
      }
      rmSync(paths[index]); assert.throws(() => inspectBasaltModel(file), /分片缺失/); writeFileSync(paths[index], original[index]);
    }
  }
});

test('NInfer rejects legacy, renamed, truncated, oversized and unsafe 64-bit entry headers', t => {
  const file = join(temp(t), 'bad.ninfer');
  writeFileSync(file, 'NINFER'); assert.throws(() => inspectBasaltModel(file), /不完整/);
  for (const change of [bytes => { bytes[0] = 0; }, bytes => { bytes[7] = 2; }, bytes => bytes.writeBigUInt64LE(0n, 8), bytes => bytes.writeBigUInt64LE(0xffffffffffffffffn, 8), bytes => bytes.writeBigUInt64LE(16n * 1024n ** 2n + 1n, 8)]) {
    fixture(file); alter(file, change); assert.throws(() => inspectBasaltModel(file));
  }
  fixture(file); truncateSync(file, 40); assert.throws(() => inspectBasaltModel(file), /元数据长度/);
});

test('NInfer parses padded metadata JSON and rejects invalid UTF-8 and duplicate JSON members', t => {
  const file = join(temp(t), 'model.ninfer'), root = directory();
  fixture(file, root, { text: JSON.stringify(root) + ' '.repeat(8192) }); assert.equal(inspectBasaltModel(file).format, 'ninfer');
  const original = JSON.stringify(root);
  for (const text of ['{}', 'null', '[]', '{', Buffer.from([0xff]), '\ufeff' + original, original.replace('"components":', '"components":{},"components":'), original.replace('"name":"Official schema fixture"', '"name":"first","na\\u006de":"second"')]) {
    fixture(file, root, { text }); assert.throws(() => inspectBasaltModel(file), /NInfer/);
  }
});

test('NInfer rejects traversal, absolute, Windows alias and duplicate sibling paths before opening them', t => {
  const file = join(temp(t), 'model.ninfer');
  for (const path of ['.', '..', '../escape', '..\\escape', '/root', 'C:\\escape', 'C:escape', 'file:stream', '\\\\host\\file', 'NUL', 'con.txt', 'CON .txt', 'COM1', 'file.', 'file ', 'a\0b', 'MODEL.NINFER']) {
    const root = directory(); root.files.push({ path, payload_bytes: 1 });
    fixture(file, directory(), { text: JSON.stringify(root) });
    assert.throws(() => inspectBasaltModel(file), /路径|标识符/);
  }
  const root = directory(); root.files.push({ path: 'part.bin', payload_bytes: 1 }, { path: 'PART.BIN', payload_bytes: 1 });
  fixture(file, directory(), { text: JSON.stringify(root) }); assert.throws(() => inspectBasaltModel(file), /重复/);
});

test('NInfer rejects symlink escapes and duplicate physical files', t => {
  const root = temp(t), models = join(root, 'models'); mkdirSync(models);
  const file = join(models, 'main.ninfer'), meta = directory();
  meta.files.push({ path: 'part.bin', payload_bytes: 1 }); fixture(file, meta);
  const part = join(models, 'part.bin'), outside = join(root, 'outside.bin');
  const outsideBytes = readFileSync(part);
  writeFileSync(outside, outsideBytes); rmSync(part);
  let junction = false;
  try { symlinkSync(outside, part, 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('File symlinks require Windows privileges; testing junction escape instead.');
    // A directory junction needs no file-symlink privilege and must also fail.
    symlinkSync(root, part, 'junction'); junction = true;
  }
  try { assert.throws(() => inspectBasaltModel(file), junction ? undefined : /路径越界/); }
  finally {
    // Remove only the link itself; never recursively remove the junction target.
    if (junction) rmdirSync(part);
    else unlinkSync(part);
  }
  assert.equal(fs.existsSync(part), false);
  assert.deepEqual(readFileSync(outside), outsideBytes);
  assert.equal(statSync(file).isFile(), true);
  linkSync(file, part); assert.throws(() => inspectBasaltModel(file));
});

test('NInfer validates schema ranges, object references, component targets and use bindings', t => {
  const file = join(temp(t), 'model.ninfer');
  const cases = [
    root => { delete root.components.text; }, root => { root.extra = 1; },
    root => { root.files[0].path = 'main.ninfer'; }, root => { root.files[0].payload_bytes = '80'; },
    root => { root.files[0].payload_bytes = 0; }, root => { root.files[0].payload_bytes = 2 ** 53; },
    root => { root.objects = []; }, root => { root.objects[1].id = 'template'; },
    root => { root.objects[1].offset = 0; }, root => { root.objects[1].bytes = 65; },
    root => { root.objects[1].shape = [0]; }, root => { root.objects[1].shape = Array(17).fill(1); },
    root => { root.objects[1].shape = [2 ** 40, 2 ** 40]; },
    root => { root.objects[1].layout_parameters = { bad: 0 }; },
    root => { root.components.vision.target = 'missing'; },
    root => { root.components.text.resources['chat_template.jinja'] = 'weights'; },
    root => { root.bindings['text.weight'].object = 'template'; },
    root => { root.bindings['text.weight'] = { parts: [{ object: 'weights', range: [0, 17] }] }; },
    root => { root.bindings['text.weight'] = { parts: [] }; },
    root => { root.uses[0].parameter = 'missing'; }, root => { root.uses.push(structuredClone(root.uses[0])); },
    root => { root.uses[0].activation_policy = 'unknown'; },
    root => { root.uses[0].auxiliaries = { scale: { object: 'missing' } }; },
    root => { root.components.text.proposal = { domain: 'full', rows: 2 }; },
    root => { root.metadata.name = 123; }, root => { root.provenance = []; },
  ];
  for (const [index, change] of cases.entries()) {
    const root = directory(); change(root);
    fixture(file, directory(), { text: JSON.stringify(root) });
    assert.throws(() => inspectBasaltModel(file), /NInfer/, `invalid schema case ${index}`);
  }
});

test('NInfer accepts schema features without guessing codec or chat capabilities', t => {
  const file = join(temp(t), 'model.ninfer'), root = directory();
  root.objects[1].format = 'future_format'; root.objects[1].layout = 'future_layout';
  root.bindings['text.weight'] = { parts: [{ object: 'weights', range: [0, 8] }, { object: 'weights', range: [8, 16] }] };
  root.components.text.proposal = { domain: 'indexed', rows: 16 };
  root.uses[0].auxiliaries = { divisor: { object: 'weights' } };
  root.components.vision.target = 'vision';
  delete root.components.text.resources; delete root.components.text.config.max_position_embeddings;
  fixture(file, root);
  const info = inspectBasaltModel(file);
  assert.equal(info.contextLength, null); assert.equal(info.hasChatTemplate, false); assert.equal(info.readsPictures, false);
  assert.match(info.warnings.join(' '), /上下文上限需由服务确认/);
  root.components.text.resources = { chat_template: 'template' }; fixture(file, root);
  assert.equal(inspectBasaltModel(file).hasChatTemplate, false);
});

test('NInfer uses only the text context, rejects invalid dimensions and respects the client context cap', t => {
  const file = join(temp(t), 'model.ninfer'), root = directory();
  root.metadata.max_position_embeddings = 1; root.components.vision.config.max_position_embeddings = 2;
  root.components.text.config.max_position_embeddings = 2097152; fixture(file, root);
  assert.equal(inspectBasaltModel(file).contextLength, 1048576);
  for (const value of ['262144', 0, -1, 1.5, null, 2 ** 32]) {
    root.components.text.config.max_position_embeddings = value; fixture(file, root);
    assert.throws(() => inspectBasaltModel(file), /整数|u32/);
  }
});

test('NInfer reads metadata and headers only, even with a large sparse weight payload', t => {
  const file = join(temp(t), 'model.ninfer'), root = directory();
  root.files = [{ path: null, payload_bytes: 128 * 1024 ** 2 }, { path: 'part.bin', payload_bytes: 128 * 1024 ** 2 }];
  const { json } = fixture(file, root), reads = [], read = fs.readSync;
  const mock = t.mock.method(fs, 'readSync', function(fd, buffer, offset, length, position) {
    reads.push({ length, position }); return read.call(this, fd, buffer, offset, length, position);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(inspectBasaltModel(file).files.length, 2);
    assert.deepEqual(reads, [{ length: 32, position: 0 }, { length: json.length, position: 32 }, { length: 32, position: 0 }]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});
