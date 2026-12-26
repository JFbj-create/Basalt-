/** The Basalt library uses existing packs. Expose its queue to Strata's Downloads page. */
import { createDownloads } from './downloads.mjs';
import { resolveModelFiles } from './basalt-model-files.mjs';
import { basename, dirname } from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
export async function scanBasaltFiles(path, { verify = 'size', signal, onEvent } = {}) {
  signal?.throwIfAborted();
  const info = resolveModelFiles(path), files = [];
  let done = 0;
  for (const file of info.files) {
    let checksum;
    if (verify === 'sha') {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file.path, { signal: signal ?? undefined })) {
        signal?.throwIfAborted(); hash.update(chunk); done += chunk.length;
        onEvent?.({ name: basename(file.path), done_bytes: done, total_bytes: info.bytes });
      }
      checksum = hash.digest('hex');
    }
    files.push({ name: basename(file.path), path: file.path, bytes: file.bytes, role: 'model', verified: 'not_pinned', ...(checksum ? { sha256: checksum } : {}) });
  }
  return { ok: true, path: info.path, kind: 'file', folder: dirname(info.path), write_to: null, writes_nothing: true, files,
    builds: [{ family: 'qwen4-35b-a3b', model: 'Balanced', title: info.name, custom: true, state: 'complete', can_start: info.canLoad, can_import: true, format: info.format, architecture: info.architecture, context: info.contextLength, files, missing: [], optional_missing: [], download_gb: 0, prepared: [] }],
    problems: info.warnings, choices: [], use: { family: 'qwen4-35b-a3b', model: 'Balanced', gguf_dir: info.path, files: { model: info.path } } };
}
export function createBasaltDownloads() {
  return createDownloads({ control: {
    downloadsList: async () => ({ items: [] }),
    downloadsClear: async () => ({ items: [] }),
    scan: scanBasaltFiles,
    downloadsAdd: async () => { throw new Error('Basalt 模型使用本地 .basalt 文件，请在模型页面导入。'); },
    downloadsAction: async () => { throw new Error('这个下载任务不存在。'); },
  } });
}
