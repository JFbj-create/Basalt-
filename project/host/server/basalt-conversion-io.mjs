import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createHash } from 'node:crypto';

// Hash the source while copying, then verify the saved file. Bounded buffers,
// backpressure and cancellation apply to the entire copy and verification.
export async function copyConversionFile(source, destination, { signal, progress = () => {} } = {}) {
  const before = statSync(source), total = before.size, digest = createHash('sha256');
  let done = 0;
  progress({ phase: 'copy', done: 0, total, unit: 'bytes', location: destination });
  await pipeline(createReadStream(source, { highWaterMark: 4 * 1024 ** 2 }), new Transform({
    transform(chunk, _encoding, callback) {
      digest.update(chunk); done += chunk.length;
      progress({ phase: 'copy', done, total, unit: 'bytes', location: destination });
      callback(null, chunk);
    },
  }), createWriteStream(destination, { flags: 'wx', highWaterMark: 4 * 1024 ** 2 }), { signal });
  const saved = createHash('sha256'); done = 0;
  progress({ phase: 'copy-verify', done, total, unit: 'bytes', location: destination });
  for await (const chunk of createReadStream(destination, { highWaterMark: 4 * 1024 ** 2, signal })) {
    saved.update(chunk); done += chunk.length;
    progress({ phase: 'copy-verify', done, total, unit: 'bytes', location: destination });
  }
  const after = statSync(source);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || done !== total || digest.digest('hex') !== saved.digest('hex')) throw new Error('复制校验失败，源文件可能已改变。');
  return total;
}

export function converterProgress(line) {
  const prefix = 'BASALT_CONVERSION_PROGRESS ';
  if (line.startsWith(prefix)) {
    try {
      const value = JSON.parse(line.slice(prefix.length));
      if (Number.isFinite(value.done) && value.done >= 0 && (value.total == null || Number.isFinite(value.total) && value.total >= value.done)) return value;
    } catch {}
    return null;
  }
  const tensors = /\b(\d+)\/(\d+) tensors checked\b/.exec(line);
  return tensors ? { phase: 'verify-tensors', done: Number(tensors[1]), total: Number(tensors[2]), unit: 'tensors' } : null;
}
