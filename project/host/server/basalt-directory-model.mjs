/** Metadata for models deployed by service engines; this does not convert or load weights. */
import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
export function inspectDirectoryModel(directory) {
  directory = realpathSync(directory);
  if (!statSync(directory).isDirectory()) throw new Error('请选择完整的模型目录。');
  const entries = readdirSync(directory, { withFileTypes: true });
  const tensors = entries.filter(e => e.isFile() && /\.safetensors$/i.test(e.name));
  const warp = /\.(waste|warp)$/i.test(directory);
  if (!warp && (!tensors.length || !existsSync(join(directory, 'config.json')))) return null;
  let config = {};
  const configFile = join(directory, warp ? 'manifest.json' : 'config.json');
  if (existsSync(configFile)) { if (statSync(configFile).size > 4 * 1024 ** 2) throw new Error('模型配置超过大小限制。'); try { config = JSON.parse(readFileSync(configFile, 'utf8')); } catch { throw new Error('模型配置不是有效 JSON。'); } }
  const files = [];
  function walk(dir, depth) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ['node_modules', '__pycache__'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) walk(path, depth + 1);
      else if (entry.isFile()) { const s = statSync(path); files.push({ path, bytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs }); }
      if (files.length > 10000) throw new Error('模型目录文件过多，请选择单个模型的目录。');
    }
  }
  walk(directory, 0);
  if (!files.length) throw new Error('模型目录为空。');
  const format = warp ? /\.warp$/i.test(directory) ? 'warp' : 'waste' : /exl3/i.test(config.quantization_config?.quant_method || '') ? 'exl3' : 'safetensors';
  const context = Number(config.max_position_embeddings ?? config.text_config?.max_position_embeddings ?? 32768);
  return { id: `local-${createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0,24)}`, path: directory, name: basename(directory), format, files, bytes: files.reduce((n,f)=>n+f.bytes,0), architecture: config.model_type || config.architectures?.[0] || format, contextLength: Number.isInteger(context) && context >= 128 ? Math.min(context,1048576) : 32768, quant: format.toUpperCase(), hasChatTemplate: true, readsPictures: !!config.vision_config, companions: {}, canLoad: true, recommendedEngine: warp ? 'warp' : format === 'exl3' ? 'exllamav3' : 'sglang', warnings: ['此目录供独立部署的推理引擎使用；请在引擎设置填写已加载的服务模型 ID。'] };
}
