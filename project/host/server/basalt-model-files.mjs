/** Read model metadata without loading weights or changing the source files. */
import { closeSync, fstatSync, openSync, readSync, readFileSync, existsSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { inspectDirectoryModel } from './basalt-directory-model.mjs';
import { readGGUF } from './gguf.mjs';

const HEADER = 65536, MAX_META = 16 * 1024 ** 2;
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
const safeInteger = value => { const n = Number(value); if (!Number.isSafeInteger(n) || n < 0) throw new Error('模型文件的大小或偏移量无效。'); return n; };
function readAt(file, offset, size) {
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(offset + size) || offset + size > stat.size) throw new Error(`${basename(file)} 文件不完整。`);
    const buffer = Buffer.alloc(size);
    if (readSync(fd, buffer, 0, size, offset) !== size) throw new Error(`${basename(file)} 读取失败。`);
    return buffer;
  } finally { closeSync(fd); }
}
const fileRecord = path => { const s = statSync(path); return { path, bytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs }; };

const NINFER_MAGIC = Buffer.from([78, 73, 78, 70, 69, 82, 0, 3]);
const NINFER_PART_MAGIC = Buffer.from([78, 73, 78, 80, 82, 84, 0, 3]);
const ninferError = message => { throw new Error(`NInfer v3：${message}`); };
const jsonObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
function ninferMembers(value, required, optional = []) {
  if (!jsonObject(value) || required.some(key => !own(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) ninferError(`元数据字段无效（${required.join(', ')}）。`);
}
function ninferId(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !value.isWellFormed()) ninferError('标识符必须是有效的非空字符串且不含 NUL。');
  return value;
}
function ninferInteger(value, positive = false) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) ninferError('长度、偏移量或维度不是安全整数。');
  return value;
}
function ninferSum(a, b) { return ninferInteger(a + b); }

function ninferJson(bytes) {
  let text, root;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    root = JSON.parse(text, (key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) ninferError('JSON 数值无效。');
      return value;
    });
  } catch { ninferError('元数据不是有效的 UTF-8 JSON。'); }
  // JSON.parse accepts duplicate members; the official v3 reader rejects them.
  const stack = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]/g)) {
    const token = match[0], frame = stack.at(-1);
    if (token === '{' || token === '[') stack.push({ object: token === '{', key: true, keys: new Set() });
    else if (token === '}' || token === ']') stack.pop();
    else if (token === ',' && frame?.object) frame.key = true;
    else if (token.startsWith('"') && frame?.object && frame.key) {
      const key = JSON.parse(token);
      if (frame.keys.has(key)) ninferError(`JSON 字段重复：${clean(key)}。`);
      frame.keys.add(key); frame.key = false;
    }
  }
  return root;
}

/** Structural contract from upstream src/artifact/schema.cpp (master, v3).
 * Unknown tensor codecs are deliberately left to the service, as in Reader.
 */
function ninferDirectory(root, entryName) {
  ninferMembers(root, ['components', 'objects', 'bindings', 'uses', 'files'], ['metadata', 'provenance']);
  if (!Array.isArray(root.files) || !root.files.length) ninferError('files 必须是非空数组。');
  const names = new Set([entryName.toLowerCase()]);
  let payloadBytes = 0;
  for (const [index, file] of root.files.entries()) {
    ninferMembers(file, ['path', 'payload_bytes']);
    if (index === 0) {
      if (file.path !== null) ninferError('files[0].path 必须为 null。');
    } else {
      const name = ninferId(file.path), key = name.toLowerCase();
      // Sibling names only; reject Windows ADS, device names and path aliases too.
      if (/[\x00-\x1f\x7f\\/:*?"<>|]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(name) || names.has(key)) ninferError('分片路径不安全或重复。');
      names.add(key);
    }
    payloadBytes = ninferSum(payloadBytes, ninferInteger(file.payload_bytes, true));
  }
  if (!Array.isArray(root.objects) || !root.objects.length) ninferError('objects 必须是非空数组。');
  const objects = new Map();
  let previousEnd = 0;
  for (const object of root.objects) {
    if (object?.kind === 'tensor') {
      ninferMembers(object, ['id', 'kind', 'shape', 'format', 'layout', 'offset', 'bytes'], ['layout_parameters']);
      if (!Array.isArray(object.shape) || object.shape.length > 16) ninferError('tensor shape 秩无效。');
      let elements = 1n;
      for (const dim of object.shape) elements *= BigInt(ninferInteger(dim, true));
      if (elements > 0xffffffffffffffffn) ninferError('tensor shape 元素数量溢出。');
      ninferId(object.format); ninferId(object.layout);
      if (own(object, 'layout_parameters')) {
        ninferMembers(object.layout_parameters, ['exception_count']);
        ninferInteger(object.layout_parameters.exception_count);
      }
    } else if (object?.kind === 'resource') {
      ninferMembers(object, ['id', 'kind', 'encoding', 'offset', 'bytes']);
      ninferId(object.encoding);
    } else ninferError('object kind 无效。');
    const id = ninferId(object.id), offset = ninferInteger(object.offset), end = ninferSum(offset, ninferInteger(object.bytes, true));
    if (objects.has(id) || offset < previousEnd || end > payloadBytes) ninferError('object 标识重复、范围重叠、顺序错误或超出 payload。');
    previousEnd = end; objects.set(id, object);
  }
  const reference = (id, kind) => {
    const object = objects.get(ninferId(id));
    if (object?.kind !== kind) ninferError('引用对象缺失或类型不匹配。');
    return object;
  };
  const binding = value => {
    if (jsonObject(value) && Object.keys(value).length === 1 && own(value, 'object')) { reference(value.object, 'tensor'); return; }
    ninferMembers(value, ['parts']);
    if (!Array.isArray(value.parts) || !value.parts.length) ninferError('binding parts 必须是非空数组。');
    let total = 0n;
    for (const part of value.parts) {
      ninferMembers(part, ['object', 'range']);
      const object = reference(part.object, 'tensor');
      if (!Array.isArray(part.range) || part.range.length !== 2) ninferError('binding range 无效。');
      const begin = ninferInteger(part.range[0]), end = ninferInteger(part.range[1]);
      const elements = object.shape.reduce((n, dim) => n * BigInt(dim), 1n);
      if (begin >= end || BigInt(end) > elements) ninferError('binding range 超出 tensor。');
      total += BigInt(end - begin);
      if (total > 0xffffffffffffffffn) ninferError('binding 元素数量溢出。');
    }
  };
  if (!jsonObject(root.components) || !own(root.components, 'text')) ninferError('components 缺少 text。');
  for (const [name, component] of Object.entries(root.components)) {
    ninferId(name); ninferMembers(component, ['config'], ['target', 'resources', 'proposal']);
    if (!jsonObject(component.config)) ninferError('component config 必须是对象。');
    if (own(component, 'target') && !own(root.components, ninferId(component.target))) ninferError('component target 缺失。');
    if (own(component, 'resources')) {
      if (!jsonObject(component.resources)) ninferError('resources 必须是对象。');
      for (const [role, id] of Object.entries(component.resources)) { ninferId(role); reference(id, 'resource'); }
    }
    if (own(component, 'proposal')) {
      const proposal = component.proposal;
      ninferMembers(proposal, ['domain'], ['rows']);
      if (name !== 'text' || !(proposal.domain === 'full' && !own(proposal, 'rows') || proposal.domain === 'indexed' && own(proposal, 'rows'))) ninferError('proposal 无效。');
      if (own(proposal, 'rows')) ninferInteger(proposal.rows, true);
    }
  }
  if (!jsonObject(root.bindings)) ninferError('bindings 必须是对象。');
  for (const [name, value] of Object.entries(root.bindings)) { ninferId(name); binding(value); }
  if (!Array.isArray(root.uses)) ninferError('uses 必须是数组。');
  const uses = new Set();
  for (const use of root.uses) {
    ninferMembers(use, ['parameter', 'input'], ['activation_policy', 'auxiliaries']);
    const key = JSON.stringify([ninferId(use.parameter), ninferId(use.input)]);
    if (!own(root.bindings, use.parameter) || uses.has(key)) ninferError('Use 参数缺失或重复。');
    uses.add(key);
    if (own(use, 'activation_policy') && !['A16Only', 'AllowA8', 'AllowA4'].includes(use.activation_policy)) ninferError('activation_policy 无效。');
    if (own(use, 'auxiliaries')) {
      if (!jsonObject(use.auxiliaries)) ninferError('auxiliaries 必须是对象。');
      for (const [role, value] of Object.entries(use.auxiliaries)) { ninferId(role); binding(value); }
    }
  }
  for (const field of ['metadata', 'provenance']) if (own(root, field) && !jsonObject(root[field])) ninferError(`${field} 必须是对象。`);
  if (root.metadata && own(root.metadata, 'name')) ninferId(root.metadata.name);
  return root;
}

/** Read only the entry directory and 32-byte headers; never read weight payloads.
 * Framing: upstream src/artifact/framing.h and src/artifact/reader.cpp.
 */
function readNinfer(file) {
  const head = readAt(file, 0, 32);
  if (head.subarray(0, 8).equals(NINFER_PART_MAGIC)) ninferError('这是续片，请选择主 .ninfer 文件。');
  if (!head.subarray(0, 8).equals(NINFER_MAGIC)) ninferError('需要 NINFER\\0\\3 主文件头；旧版本需用官方工具升级。');
  const length = safeInteger(head.readBigUInt64LE(8));
  if (!length || length > MAX_META || length > statSync(file).size - 32) ninferError('元数据长度无效或超过读取上限。');
  const directory = ninferDirectory(ninferJson(readAt(file, 32, length)), basename(file));
  const start = Math.ceil((32 + length) / 4096) * 4096, folder = realpathSync(dirname(file));
  const files = [], paths = new Set([file.toLowerCase()]), identities = new Set();
  for (const [index, record] of directory.files.entries()) {
    let path = file, header = head;
    if (index) {
      try { path = realpathSync(join(folder, record.path)); } catch { ninferError(`分片缺失或无法访问：${clean(record.path)}。`); }
      if (dirname(path).toLowerCase() !== folder.toLowerCase() || paths.has(path.toLowerCase())) ninferError('分片路径越界或指向重复文件。');
      paths.add(path.toLowerCase()); header = readAt(path, 0, 32);
      if (!header.subarray(0, 8).equals(NINFER_PART_MAGIC) || header.readBigUInt64LE(8) !== BigInt(index) || !header.subarray(16, 32).equals(head.subarray(16, 32))) ninferError(`分片 identity、序号或版本不匹配：${clean(record.path)}。`);
    }
    const stat = statSync(path, { bigint: true }), identity = `${stat.dev}:${stat.ino}`;
    if (identities.has(identity)) ninferError('分片指向重复文件。');
    identities.add(identity);
    const item = fileRecord(path);
    if (!stat.isFile() || item.bytes !== ninferSum(index ? 4096 : start, record.payload_bytes)) ninferError(`文件长度与目录不符：${clean(basename(path))}。`);
    files.push(item);
  }
  files.reduce((bytes, item) => ninferSum(bytes, item.bytes), 0);
  const text = directory.components.text, config = text.config;
  let contextLength = null;
  if (own(config, 'max_position_embeddings')) {
    contextLength = ninferInteger(config.max_position_embeddings, true);
    if (contextLength > 0xffffffff) ninferError('max_position_embeddings 超出官方 u32 范围。');
    contextLength = Math.min(contextLength, 1048576);
  }
  const warnings = ['此 .ninfer 模型供已部署的 Linux / WSL NInfer 服务使用；Windows 客户端可连接该服务，请填写服务地址和已加载的模型 ID。导入仅校验元数据与分片结构，实际架构、权重和运行能力由服务校验。'];
  if (contextLength === null) warnings.push('元数据未声明 max_position_embeddings，上下文上限需由服务确认。');
  // Resource roles are filenames (tools/convert/resources.py), not guessed aliases.
  const chat = text.resources && own(text.resources, 'chat_template.jinja') ? directory.objects.find(object => object.id === text.resources['chat_template.jinja']) : null;
  return { format: 'ninfer', version: 3, path: file, files, name: clean(directory.metadata?.name) || clean(basename(file, extname(file))), architecture: clean(config.model_type) || 'unknown', contextLength, quant: 'NInfer v3', hasChatTemplate: chat?.encoding === 'raw_bytes_v1', readsPictures: own(directory.components, 'vision') && directory.components.vision.target === 'text', companions: {}, recommendedEngine: 'ninfer', canLoad: true, warnings };
}

function candidateRole(path) {
  if (!/\.ninfer$/i.test(path)) return modelFileRole(basename(path));
  try { if (readAt(path, 0, 8).equals(NINFER_PART_MAGIC)) return 'shard'; } catch {}
  return 'model';
}

/** Radiance v2 header, defined by upstream abi/rad_format.h. Read no weights. */
function readRadiance(file) {
  const head = readAt(file, 0, 248), size = statSync(file).size;
  if (head.subarray(0, 4).toString() !== 'RAD1' || head.readUInt32LE(4) !== 2) throw new Error('请选择 Radiance v2 的完整 .rad 模型，旧 Brilliance 容器需要先转换。');
  const integer = offset => safeInteger(head.readBigUInt64LE(offset));
  if (integer(8) !== size) throw new Error('Radiance 模型被截断或尚未下载完成。');
  const offset = integer(56), length = integer(64), dataOffset = integer(168), dataBytes = integer(176);
  if (offset < 248 || length < 1 || length > MAX_META || offset + length > size || dataOffset < 248 || dataOffset + dataBytes > size || integer(96) < 1) throw new Error('Radiance 模型目录或字符串区无效。');
  const strings = readAt(file, offset, length);
  const text = at => { const start=integer(at), end=strings.indexOf(0,start); if(start>=length||end<start||end-start>4096)throw new Error('Radiance 模型字符串索引无效。');return clean(strings.subarray(start,end).toString('utf8')); };
  return { format:'rad', path:file, files:[fileRecord(file)], name:text(24)||clean(basename(file,'.rad')), architecture:text(16)||'radiance', quant:text(32)||'RAD', contextLength:32768, hasChatTemplate:true, readsPictures:false, companions:{}, canLoad:true, recommendedEngine:'radiance', warnings:['使用内置 Radiance Windows / Brilliance 引擎。NVIDIA 设备使用 CPU 路径，AMD GPU 支持范围由上游决定。'] };
}

function readBasalt(file) {
  const head = readAt(file, 0, HEADER);
  if (head.subarray(0, 8).toString() !== 'BASALTMF') throw new Error('文件没有 BASALTMF 标识，请选择完整的 .basalt 模型文件，修改扩展名无法转换格式。');
  const version = head.readUInt32LE(8), count = head.readUInt32LE(12), part = head[24], extra = head[25];
  if (![2, 3].includes(version)) throw new Error(`不支持 .basalt 格式版本 ${version}，请使用引擎上游工具迁移。`);
  if (part !== 0) throw new Error('请选择 .basalt 模型的第一个分卷（-01.basalt）。');
  if (extra > 98 || version === 2 && extra || count < 1 || 64 + count * 128 + extra * 40 > HEADER) throw new Error('.basalt 文件头无效。');
  const files = [fileRecord(file)], sizes = [safeInteger(head.readBigUInt64LE(16))];
  if (sizes[0] < HEADER || files[0].bytes < sizes[0]) throw new Error('.basalt 模型文件被截断。');
  if (extra && !/-01\.basalt$/i.test(file)) throw new Error('多分卷模型的第一卷需要以 -01.basalt 结尾。');
  for (let i = 1; i <= extra; i++) {
    const path = file.replace(/-01\.basalt$/i, `-${String(i + 1).padStart(2, '0')}.basalt`);
    const start = 64 + count * 128 + (i - 1) * 40, size = safeInteger(head.readBigUInt64LE(start));
    let h; try { h = readAt(path, 0, HEADER); } catch { throw new Error(`模型分卷缺失或不完整 ${basename(path)}`); }
    if (h.subarray(0, 8).toString() !== 'BASALTMF' || h.readUInt32LE(8) !== 3 || h[24] !== i || h[25] !== extra || !h.subarray(32, 64).equals(head.subarray(32, 64)) || !head.subarray(start + 8, start + 40).equals(head.subarray(32, 64)) || safeInteger(h.readBigUInt64LE(16)) !== size || statSync(path).size < size) throw new Error(`模型分卷不匹配或不完整 ${basename(path)}`);
    files.push(fileRecord(path)); sizes.push(size);
  }
  const sections = new Map(), ranges = [];
  for (let i = 0; i < count; i++) {
    const at = 64 + i * 128, name = head.subarray(at, at + 64).toString('utf8').replace(/\0.*$/s, '');
    const offset = safeInteger(head.readBigUInt64LE(at + 64)), size = safeInteger(head.readBigUInt64LE(at + 72)), part = head[at + 112];
    if (!name || sections.has(name) || part > extra || offset < HEADER || offset + size > sizes[part] || !Number.isSafeInteger(offset + size)) throw new Error('.basalt 模型分区表无效。');
    if (ranges.some(r => r.part === part && offset < r.end && offset + size > r.start)) throw new Error('.basalt 模型分区发生重叠。');
    ranges.push({ part, start: offset, end: offset + size });
    sections.set(name, { offset, size, part, digest: head.subarray(at + 80, at + 112) });
  }
  const metaSection = sections.get('meta');
  if (!metaSection || metaSection.size < 2 || metaSection.size > MAX_META) throw new Error('.basalt 文件缺少有效的模型元数据。');
  const bytes = readAt(files[metaSection.part].path, metaSection.offset, metaSection.size);
  if (!createHash('sha256').update(bytes).digest().equals(metaSection.digest)) throw new Error('.basalt 模型元数据校验失败。');
  let meta; try { meta = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('.basalt 模型元数据不是有效 JSON。'); }
  const kv = meta?.gguf_kv ?? {}, architecture = clean(kv['general.architecture'] ?? meta?.architecture ?? meta?.arch) || 'unknown';
  const context = kv[`${architecture}.context_length`] ?? meta?.max_context ?? 131072;
  const draftModes = ['mtp', 'dmtp', 'dflash2'].filter(mode => mode === 'mtp' && architecture === 'qwen4exp'
    ? ['dense', 'dense.index', 'experts'].every(name => sections.get(`${mode}/${name}`)?.size > 0)
    : [...sections.keys()].some(name => name === mode || name.startsWith(`${mode}/`)));
  const ple = meta?.tensors?.['per_layer_token_embd.weight'];
  const pleSection = sections.get(ple?.section || 'gguf');
  const hasPleTable = !!(ple && pleSection && ple.bytes > 0 && Number.isSafeInteger(ple.offset) && ple.offset >= 0 && ple.offset + ple.bytes <= pleSection.size);
  return { format: 'basalt', path: file, files, name: clean(kv['general.name'] ?? meta?.name) || clean(basename(file, extname(file))), architecture, contextLength: Number.isInteger(context) && context >= 1024 ? Math.min(context, 1048576) : 32768, quant: clean(meta?.quantization ?? meta?.quant) || 'BASALT', hasChatTemplate: !!(kv['tokenizer.chat_template'] || sections.has('tokenizer/chat_template')), readsPictures: [...sections.keys()].some(n => n.startsWith('vision/')), draftModes, hasPleTable, pleTable: hasPleTable ? { bytes: ple.bytes, type: ple.type, section: ple.section || 'gguf' } : null, canLoad: true, warnings: [], version, sectionCount: count };
}

function readGguf(file) {
  if (/^(mmproj|vision|mtp|draft)[-_ .]/i.test(basename(file))) throw new Error('这是视觉投影器或草稿模型，请选择主模型文件。');
  let info = readGGUF(file), split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(basename(file));
  const count = info.metadata['split.count'] ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 256) throw new Error('GGUF 分片数量无效。');
  if (count > 1) {
    if (!split || Number(split[3]) !== count) throw new Error('GGUF 分片名称与文件元数据不匹配。');
    file = join(dirname(file), `${split[1]}-00001-of-${split[3]}.gguf`);
    info = readGGUF(file);
  }
  const m = info.metadata, architecture = clean(m['general.architecture']) || 'unknown', files = [];
  if (/^(clip|whisper|stable[-_]?diffusion)$/i.test(architecture)) throw new Error('这是视觉、语音或图像组件，请选择文本主模型的 GGUF 文件。');
  let tensors = 0, hasPleTable = false;
  if (m['general.type'] && m['general.type'] !== 'model') throw new Error('这是适配器或辅助文件，请选择完整的主模型 GGUF。');
  for (let i = 0; i < count; i++) {
    const path = count === 1 ? file : join(dirname(file), `${split[1]}-${String(i + 1).padStart(5, '0')}-of-${split[3]}.gguf`);
    let current; try { current = i === 0 ? info : readGGUF(path); } catch (e) { throw new Error(`GGUF 分片缺失或无效 ${basename(path)} ${e.message}`); }
    if (count > 1 && (current.metadata['split.no'] !== i || current.metadata['split.count'] !== count || current.metadata['split.tensors.count'] !== m['split.tensors.count'] || current.metadata['general.architecture'] !== m['general.architecture'])) throw new Error('GGUF 分片不属于同一个完整模型。');
    files.push(fileRecord(path)); tensors += current.tensorCount; hasPleTable ||= current.hasPleTable;
  }
  if (tensors < 1 || count > 1 && tensors !== m['split.tensors.count']) throw new Error('GGUF 模型缺少权重或分片。');
  const context = m[`${architecture}.context_length`];
  const companions = discoverCompanions(file);
  return { format: 'gguf', path: file, files, name: clean(m['general.name']) || clean(basename(file, extname(file))), architecture, tensorTypes: info.tensorTypes, hasPleTensors: info.hasPleTensors, hasPleTable, contextLength: Number.isInteger(context) && context >= 1024 ? Math.min(context, 1048576) : 32768, quant: `GGUF${Number.isInteger(m['general.file_type']) ? ` · type ${m['general.file_type']}` : ''}`, hasChatTemplate: !!m['tokenizer.chat_template'], readsPictures: !!companions.mmproj, companions, recommendedEngine: 'llama.cpp', canLoad: true, warnings: ['GGUF 使用 llama.cpp、Strata、Ollama、KoboldCpp 或其他兼容引擎加载。视觉投影器与主模型必须匹配，PLE 和 MTP 辅助文件不会当作主模型导入。'] };
}

export function modelFileRole(name) {
  if (/(?:^|[-_. ])(?:mmproj|vision|projector|clip)(?:[-_. ]|$)/i.test(name)) return 'mmproj';
  if (/(?:^|[-_. ])(?:mtp|draft|drafter|dflash|dfly)(?:[-_. ]|\d|$)/i.test(name)) return 'mtp';
  if (/(?:^|[-_. ])(?:ple|engram|embedding|embeddings|token[-_]?embd)(?:[-_. ]|$)/i.test(name)) return 'ple';
  if (/(?:^|[-_. ])(?:lora|adapter|control[-_]?vector)(?:[-_. ]|$)/i.test(name)) return 'adapter';
  if (/-[0-9]{5}-of-[0-9]{5}\.gguf$/i.test(name) && !/-00001-of-/i.test(name) || /-(?:0[2-9]|[1-9][0-9])\.basalt$/i.test(name)) return 'shard';
  return 'model';
}
export function companionFiles(file) {
  return readdirSync(dirname(file)).filter(n => /\.(gguf|strata)$/i.test(n) && ['mmproj', 'mtp', 'ple'].includes(modelFileRole(n))).map(name => ({ name, path: join(dirname(file), name), role: modelFileRole(name) }));
}
export function discoverCompanions(file) {
  const names = readdirSync(dirname(file)).filter(n => /\.(gguf|strata)$/i.test(n));
  const result = {};
  for (const role of ['mmproj', 'mtp', 'ple']) {
    const candidates = names.filter(n => modelFileRole(n) === role);
    const stem = basename(file, extname(file)).toLowerCase().replace(/-\d{5}-of-\d{5}/, ''), words = stem.split(/[-_ .]+/).filter(w => w.length > 2 && !/^(gguf|bf16|q\d|k|xl|model)$/.test(w));
    const ranked = candidates.map(name => ({name, score: words.filter(w => name.toLowerCase().includes(w)).length})).sort((a,b) => b.score - a.score);
    if (ranked.length === 1 || ranked[0]?.score > ranked[1]?.score) result[role] = join(dirname(file), ranked[0].name);
  }
  return result;
}
export function discoverStrataConfig(file, architecture) {
  const folder = dirname(file);
  for (const name of readdirSync(folder).filter(n => /^(strata[-_]?.*|.*[-_]strata)\.json$/i.test(n))) {
    const path = join(folder, name);
    try {
      if (statSync(path).size > 1024 * 1024) continue;
      const config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      if (architecture && !['strata','unknown'].includes(architecture) && !String(config.arch || '').startsWith(architecture)) continue;
      if (!Array.isArray(config.args) || !config.args.every(v => typeof v === 'string') || !config.tokenizer || !existsSync(config.tokenizer)) continue;
      const packAt = config.args.indexOf('--pack'), pack = packAt >= 0 ? config.args[packAt + 1] : null;
      if (pack && existsSync(pack) && /qwen4|q4_lite|qwen3next|qwen35|hy4|inkling|ling/i.test(config.arch || '')) return { path, variant: /q4.?lite/i.test(config.arch || '') || config.exe === 'component:strata-q4-lite' ? 'q4_lite' : 'standard' };
    } catch {}
  }
  return null;
}
function readStrata(file) {
  const h = readAt(file, 0, 32);
  if (!h.subarray(0, 8).equals(Buffer.from([83, 84, 82, 65, 84, 65, 0, 1]))) throw new Error('这不是有效的 .strata 模型包，修改扩展名无法转换格式。');
  const companions = discoverCompanions(file);
  return { format: 'strata', path: file, files: [fileRecord(file)], name: clean(basename(file, extname(file))), architecture: 'strata', contextLength: 32768, quant: 'STRATA', hasChatTemplate: true, readsPictures: !!companions.mmproj, companions, canLoad: true, recommendedEngine: 'strata', warnings: ['使用 Strata 内置引擎加载，具体架构与资源需求由引擎校验。'] };
}

export function inspectBasaltModel(input) {
  let file = typeof input === 'string' ? input.trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  if (!file || !isAbsolute(file) || /[\0\r\n]/.test(file)) throw new Error('请输入模型文件的完整路径。');
  try { file = realpathSync(file); } catch { throw new Error('模型文件不存在或无法访问，请检查路径与文件权限。'); }
  if (statSync(file).isDirectory()) { const info = inspectDirectoryModel(file); if (info) return info; }
  if (/\.safetensors$/i.test(file)) { const info = inspectDirectoryModel(dirname(file)); if (info) return info; }
  if (!statSync(file).isFile()) throw new Error('请选择 .basalt、.gguf、.strata、.rad 或 .ninfer 模型文件。');
  const format = extname(file).toLowerCase();
  if (!['.basalt', '.gguf', '.strata', '.rad', '.ninfer'].includes(format)) throw new Error('请选择 .basalt、.gguf、.strata、.rad 或 .ninfer 主模型文件。');
  if (format !== '.ninfer' && !['model', ...(format === '.gguf' ? ['shard'] : [])].includes(modelFileRole(basename(file)))) throw new Error('这是模型分片或辅助文件。请选择主模型，分片模型请选择第一片。');
  const result = format === '.ninfer' ? readNinfer(file) : format === '.basalt' ? readBasalt(file) : format === '.strata' ? readStrata(file) : format === '.rad' ? readRadiance(file) : readGguf(file);
  result.recommendedEngine ??= format === '.basalt' ? 'basalt' : 'strata';
  result.bytes = result.files.reduce((n, f) => n + f.bytes, 0);
  result.id = `local-${createHash('sha256').update(result.path.toLowerCase()).digest('hex').slice(0, 24)}`;
  return result;
}

export function resolveModelFiles(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择 .basalt、.gguf、.strata、.rad 或 .ninfer 模型文件。');
  let path; try { path = realpathSync(input.trim().replace(/^(["'])(.*)\1$/, '$2')); } catch { throw new Error('模型文件或文件夹不存在，请检查位置后重新选择。'); }
  if (!statSync(path).isDirectory()) return inspectBasaltModel(path);
  const serviceModel = inspectDirectoryModel(path); if (serviceModel) return serviceModel;
  const paths = readdirSync(path, { withFileTypes: true }).filter(e => e.isFile() && /\.(basalt|gguf|strata|rad|ninfer)$/i.test(e.name) && candidateRole(join(path, e.name)) === 'model').map(e => join(path, e.name));
  if (paths.length !== 1) throw new Error(paths.length ? '文件夹中有多个模型，请选择具体的 .basalt、.gguf、.strata、.rad 或 .ninfer 文件。' : '此文件夹没有 .basalt、.gguf、.strata、.rad 或 .ninfer 主模型文件。');
  return inspectBasaltModel(paths[0]);
}

export function listModelCandidates(input) {
  const path = realpathSync(input.trim().replace(/^(["'])(.*)\1$/, '$2'));
  if (statSync(path).isDirectory()) {
    const serviceModel = inspectDirectoryModel(path); if (serviceModel) return [{ path, name:serviceModel.name, role:'model', bytes:serviceModel.bytes }];
  }
  const folders = statSync(path).isDirectory() ? readdirSync(path,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.name.startsWith('.')).flatMap(e=>{const p=join(path,e.name);try{const m=inspectDirectoryModel(p);return m?[{path:p,name:e.name,role:'model',bytes:m.bytes}]:[];}catch{return [];}}) : [];
  const entries = statSync(path).isDirectory() ? readdirSync(path, { withFileTypes: true }).filter(e => e.isFile()).map(e => join(path, e.name)) : [path];
  return [...folders, ...entries.filter(p => /\.(basalt|gguf|strata|rad|ninfer)$/i.test(p)).map(p => ({ path: p, name: basename(p), role: candidateRole(p), bytes: statSync(p).size }))];
}

export function basaltLocalPreview(input) {
  const info = resolveModelFiles(input), gb = info.bytes / 1024 ** 3;
  return { variant: { id: info.id, name: info.name, family: 'Local models', quant: info.quant, label: `${info.name} · ${info.format.toUpperCase()}`, params: '', blurb: info.warnings.join(' '), role: 'option', tier: 'local', ramClass: { minGb: gb, maxGb: gb + 6, label: 'From the file size' }, diskGb: gb, downloadGb: 0, contextMax: info.contextLength, layerCount: 1, experts: 0, kvKbPerToken: 0, hasDraft: false, kvModes: ['INT8', 'FP16'], tags: ['local'], source: { repo: 'local', file: basename(info.path), bytes: info.bytes }, local: { path: info.path, files: info.files, architecture: info.architecture, hasChatTemplate: info.hasChatTemplate, contextLength: info.contextLength, shards: info.files.length, metadataSignature: createHash('sha256').update(JSON.stringify({ format: info.format, architecture: info.architecture, context: info.contextLength })).digest('hex'), format: info.format, canLoad: info.canLoad } }, files: info.files.map(f => basename(f.path)), warnings: info.warnings };
}
