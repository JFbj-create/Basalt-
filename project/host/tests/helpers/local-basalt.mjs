import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
/** Valid metadata-only fixture. Never used for real model inference. */
export function basaltFixture(path, { architecture = 'qwen4exp', context = 131072, name = 'Basalt test model', vision = false, draftModes = [], ple = false } = {}) {
  const metadata = Buffer.from(JSON.stringify({ gguf_kv: { 'general.architecture': architecture, 'general.name': name, [`${architecture}.context_length`]: context }, quant: 'NVFP4', tensors: ple ? { 'per_layer_token_embd.weight': { type: 'Q5_1', bytes: 64, offset: 0 } } : {} }));
  const header = Buffer.alloc(65536), entries = [['meta', metadata], ...(ple ? [['gguf', Buffer.alloc(64)]] : []), ...(vision ? [['vision/mmproj', Buffer.from('fixture')]] : []), ...draftModes.flatMap(mode => mode === 'dflash2' ? [[mode, Buffer.from('fixture')]] : ['dense', 'dense.index', 'experts'].map(part => [`${mode}/${part}`, Buffer.from('fixture')]))];
  header.write('BASALTMF'); header.writeUInt32LE(2, 8); header.writeUInt32LE(entries.length, 12);
  let offset = header.length;
  const chunks = [header];
  entries.forEach(([name, bytes], i) => { const at = 64 + i * 128; header.write(name, at); header.writeBigUInt64LE(BigInt(offset), at + 64); header.writeBigUInt64LE(BigInt(bytes.length), at + 72); createHash('sha256').update(bytes).digest().copy(header, at + 80); chunks.push(bytes); offset += bytes.length; });
  header.writeBigUInt64LE(BigInt(offset), 16);
  const file = Buffer.concat(chunks); writeFileSync(path, file); return file;
}
