/** Bounded ZIP reader. Entries are validated before anything is written to disk. */
import { inflateRawSync } from 'node:zlib';
export const PLUGIN_LIMITS = { archive: 64 * 1024 ** 2, bytes: 64 * 1024 ** 2, file: 16 * 1024 ** 2, files: 500 };
const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
export function zipCrc(bytes) { let crc = 0xffffffff; for (const b of bytes) crc = table[(crc ^ b) & 255] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; }
export function pluginPath(name) {
  if (typeof name !== 'string' || !name || name.length > 240 || /[\\\x00-\x1f\x7f:*?"<>|]/.test(name) || name.startsWith('/')) throw new Error('插件包包含不安全的文件路径。');
  const parts = name.replace(/\/$/, '').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || parts.length > 20) throw new Error('插件包包含不安全的文件路径。');
  return name;
}
export function readPluginZip(buffer, limits = PLUGIN_LIMITS) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > limits.archive) throw new Error('插件 ZIP 无效或超过 64 MB。');
  let end = -1;
  for (let p = buffer.length - 22; p >= Math.max(0, buffer.length - 65557); p--) if (buffer.readUInt32LE(p) === 0x06054b50 && p + 22 + buffer.readUInt16LE(p + 20) === buffer.length) { end = p; break; }
  if (end < 0) throw new Error('插件 ZIP 的目录无效。');
  const count = buffer.readUInt16LE(end + 10), size = buffer.readUInt32LE(end + 12), start = buffer.readUInt32LE(end + 16);
  if (!count || count > limits.files * 4 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6) || buffer.readUInt16LE(end + 8) !== count || start + size !== end) throw new Error('插件 ZIP 的目录或文件数量无效。');
  let cursor = start, total = 0; const entries = [], seen = new Set(), ranges = [];
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('插件 ZIP 的文件目录损坏。');
    const flags = buffer.readUInt16LE(cursor + 8), method = buffer.readUInt16LE(cursor + 10), crc = buffer.readUInt32LE(cursor + 16), packed = buffer.readUInt32LE(cursor + 20), bytes = buffer.readUInt32LE(cursor + 24), nameLength = buffer.readUInt16LE(cursor + 28), extra = buffer.readUInt16LE(cursor + 30), comment = buffer.readUInt16LE(cursor + 32), attributes = buffer.readUInt32LE(cursor + 38), offset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extra + comment > end) throw new Error('插件 ZIP 的目录越界。');
    const nameBuffer = buffer.subarray(cursor + 46, cursor + 46 + nameLength), name = pluginPath(nameBuffer.toString('utf8')), key = name.replace(/\/$/, '').toLowerCase();
    cursor += 46 + nameLength + extra + comment;
    const kind = (attributes >>> 16) & 0xf000;
    if ((flags & 1) || ![0, 8].includes(method) || (kind && kind !== 0x8000 && kind !== 0x4000) || seen.has(key)) throw new Error('插件 ZIP 包含加密、链接、重复名称或不支持的条目。');
    seen.add(key);
    if (offset + 30 > start || buffer.readUInt32LE(offset) !== 0x04034b50) throw new Error('插件 ZIP 的文件头无效。');
    const localLength = buffer.readUInt16LE(offset + 26), dataStart = offset + 30 + localLength + buffer.readUInt16LE(offset + 28), dataEnd = dataStart + packed;
    if (dataEnd > start || !nameBuffer.equals(buffer.subarray(offset + 30, offset + 30 + localLength)) || buffer.readUInt16LE(offset + 8) !== method || buffer.readUInt16LE(offset + 6) !== flags || ranges.some(([a,b]) => offset < b && dataEnd > a)) throw new Error('插件 ZIP 的文件数据或名称不一致。');
    ranges.push([offset, dataEnd]);
    if (name.endsWith('/')) { if (bytes || packed) throw new Error('插件 ZIP 的文件夹条目无效。'); continue; }
    total += bytes;
    if (bytes > limits.file || total > limits.bytes || entries.length >= limits.files) throw new Error('插件解压后超过文件数量或大小限制。');
    let content; try { const raw = buffer.subarray(dataStart, dataEnd); content = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: Math.max(1, bytes) }); } catch { throw new Error('插件 ZIP 的压缩数据无效。'); }
    if (content.length !== bytes || zipCrc(content) !== crc) throw new Error('插件 ZIP 文件校验失败。');
    entries.push({ name, content });
  }
  if (cursor !== end) throw new Error('插件 ZIP 的目录大小不一致。');
  return entries;
}
