import { existsSync, mkdirSync, writeFileSync, statSync, statfsSync, realpathSync, unlinkSync } from 'node:fs';
import { readdir, stat, rm } from 'node:fs/promises';
import { join, dirname, basename, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { inspectBasaltModel } from './basalt-model-files.mjs';
import { conversionCapability } from './conversion-capabilities.mjs';
import { readGGUF } from './gguf.mjs';
import { copyConversionFile, converterProgress } from './basalt-conversion-io.mjs';

const root = fileURLToPath(new URL('../../engines/', import.meta.url));
const clean = name => String(name).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(0, 85).replace(/[. ]+$/, '') || 'model';
const key = path => resolve(path).toLowerCase();
const progressBridge = fileURLToPath(new URL('./conversion-progress.py', import.meta.url));
export function runConverter(python, args, { signal, line }) {
  return new Promise((resolveRun, reject) => {
    signal.throwIfAborted();
    const instrument = /[\\/]converters[\\/]basalt[\\/]tools[\\/]convert[\\/]convert\.py$/i.test(args[0]);
    const child = spawn(python, ['-u', ...(instrument ? [progressBridge] : []), ...args], { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const sinks = [child.stdout, child.stderr].map(stream => {
      const decoder = new StringDecoder('utf8'); let pending = '';
      const output = text => { tail = (tail + text).slice(-12000); pending += text; const lines = pending.split(/[\r\n]+/); pending = lines.pop(); for (const text of lines) if (text.trim()) line(text.slice(0, 1200)); };
      stream.on('data', chunk => output(decoder.write(chunk)));
      return () => { output(decoder.end()); if (pending) line(pending); };
    });
    const stop = () => { if (process.platform === 'win32' && child.pid) execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}); else child.kill('SIGTERM'); };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', error => { signal.removeEventListener('abort', stop); reject(error); });
    child.once('close', code => { sinks.forEach(flush => flush()); signal.removeEventListener('abort', stop); if (signal.aborted) reject(signal.reason); else if (code !== 0) reject(new Error(`转换工具退出（${code}）：${tail.slice(-3500)}`)); else resolveRun(); });
  });
}
export function findConversionPython(native, engine) {
  for (const id of [engine, 'basalt', 'strata']) {
    let exe; try { exe = native.engineManager.executable(id); } catch { continue; }
    if (!exe) continue;
    let folder = dirname(exe);
    for (let n = 0; n < 4; n++, folder = dirname(folder)) {
      const python = join(folder, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
      if (existsSync(python)) return python;
    }
  }
  const bundled = join(root, 'strata/control/.venv/Scripts/python.exe');
  if (existsSync(bundled)) return bundled;
  throw new Error('没有找到转换所需的 Python 环境，请先安装 Basalt 引擎及其运行环境。');
}
export function createModelConversion({ native, directory, run = runConverter, python = engine => findConversionPython(native, engine), toolsRoot = root }) {
  const jobs = new Map(), aborts = new Map();
  let closing = false;
  const state = () => ({ progressVersion: 2, jobs: structuredClone([...jobs.values()].slice(-12)) });
  function inspect(input) {
    const ids = [...new Set([input.model, ...(Array.isArray(input.models) ? input.models : [])].filter(Boolean))];
    if (!ids.length || ids.length > 20) throw new Error('一次请选择 1 到 20 个模型。');
    const library = native.models();
    return { models: ids.map(id => {
      const model = library.find(item => item.id === id);
      if (!model) return { id, error: '模型记录不存在，请重新选择。', targets: {} };
      try {
        const info = inspectBasaltModel(model.path);
        if (info.format !== 'gguf') throw new Error('请选择 GGUF 主模型，必需分片会自动识别。');
        const metadata = readGGUF(info.path).metadata, warnings = [], attachments = [];
        const candidates = { ...info.companions, ...model.companions };
        for (const role of ['mtp', 'mmproj', 'ple']) {
          const file = candidates[role]; if (!file) continue;
          if (!existsSync(file) || !statSync(file).isFile()) { warnings.push(`${role.toUpperCase()} 附件已移动或删除，请重新选择。`); continue; }
          if (key(file) === key(info.path) || info.files.some(main => key(main.path) === key(file))) { warnings.push(`${role.toUpperCase()} 指向了主模型，已排除。`); continue; }
          // Automatically discovered sidecars must share a model identity or
          // use a generic component name in this model's own folder.
          if (!model.companions?.[role]) {
            const tokens = basename(info.path).toLowerCase().split(/[-_. ]+/).filter(t => t.length > 2 && !/^(gguf|model|bf16|f16|q\d.*|\d+)$/.test(t));
            const name = basename(file).toLowerCase();
            if (!tokens.some(t => name.includes(t)) && !/^(?:mmproj|mtp|ple|vision|projector|draft)(?:[-_.](?:f16|bf16|q\d[^.]*))?\.gguf$/i.test(name)) { warnings.push(`未自动选择无法确认归属的附件：${basename(file)}`); continue; }
          }
          attachments.push({ role, path: realpathSync(file), bytes: statSync(file).size });
        }
        const tokenizerError = !metadata['tokenizer.ggml.tokens'] || !metadata['tokenizer.ggml.merges'] ? '模型缺少完整的分词器词表或合并规则，请使用包含分词器的完整 GGUF。' : metadata['tokenizer.ggml.model'] !== 'gpt2' ? '当前转换工具需要 GPT-2 字节级 BPE 分词器。' : '';
        const targets = Object.fromEntries(['basalt', 'strata'].map(target =>
          [target, conversionCapability(target, info, tokenizerError)]));
        return { id, name: model.name, path: info.path, architecture: info.architecture, quant: info.quant, shards: info.files.length, files: info.files, bytes: info.files.reduce((n, f) => n + f.bytes, 0), embeddedMtp: Number(metadata[`${info.architecture}.nextn_predict_layers`]) > 0, embeddedPle: info.hasPleTable, attachments, warnings, targets };
      } catch (error) { return { id, name: model.name, error: error.message, targets: {} }; }
    }) };
  }
  function plan(input) {
    if (!['basalt', 'strata'].includes(input.target)) throw new Error('请选择 Basalt 或 Strata 格式。');
    const ids = [...new Set([input.model, ...(Array.isArray(input.models) ? input.models : [])])];
    if (!ids.length || ids.length > 20) throw new Error('一次请选择 1 到 20 个模型。');
    const identification = inspect(input);
    const library = native.models(), models = ids.map(id => {
      const model = library.find(model => model.id === id);
      const detected = identification.models.find(item => item.id === id);
      if (detected?.error) throw new Error(`${model?.name ?? '模型'}：${detected.error}`);
      if (!detected?.targets[input.target]?.supported) throw new Error(`${model?.name ?? '模型'}：${detected?.targets[input.target]?.reason ?? '此格式暂不支持。'}`);
      const info = inspectBasaltModel(model.path);
      const attachments = input.includeCompanions === true ? detected.attachments : [];
      if (input.includeCompanions === true && detected.warnings.some(text => /已移动或删除/.test(text))) throw new Error(detected.warnings.join('；'));
      return { model, info, attachments, detected };
    });
    if (native.state().jobs.some(job => job.state === 'running') || native.state().instances.some(instance => ids.includes(instance.model))) throw new Error('请先结束当前操作并卸载要转换的模型。');
    const output = String(input.outputDirectory || dirname(models[0].info.path)).trim();
    if (!isAbsolute(output) || !existsSync(output) || !statSync(output).isDirectory()) throw new Error('请选择已存在的输出文件夹完整路径。');
    const paths = models.flatMap(({ info, attachments }) => [...info.files.map(file => file.path), ...attachments.map(file => file.path)]);
    const source = [...new Set(paths.map(path => realpathSync(path)))].map(path => ({ path, bytes: statSync(path).size, mtimeMs: statSync(path).mtimeMs }));
    // Main weights may need a source copy, a split and a prepared pack. Large
    // sidecars (notably PLE) are copied once; MTP may also produce a runtime.
    // Count each output model separately, including shared input attachments.
    const requiredBytes = models.reduce((total, { info, attachments }) => total
      + info.files.reduce((sum, file) => sum + statSync(file.path).size * 3, 0)
      + attachments.reduce((sum, file) => sum + statSync(file.path).size * (input.target === 'basalt' && file.role === 'ple' && info.hasPleTable ? 0 : (input.target === 'strata' && file.role === 'mtp' || input.target === 'basalt' && file.role === 'mmproj') ? 2 : 1), 0), 0) + 256 * 1024 ** 2;
    const disk = statfsSync(output); if (Number(disk.bavail) * Number(disk.bsize) < requiredBytes) throw new Error(`输出磁盘可用空间不足，请至少预留 ${(requiredBytes / 1024 ** 3).toFixed(1)} GiB。`);
    return { ids, models, source, output: realpathSync(output), requiredBytes };
  }
  const preview = input => {
    const p = plan(input); python(input.target);
    return { componentVersion: 1, target: input.target, models: p.models.map(({ detected, attachments }) => ({ ...detected, attachments })), outputDirectory: p.output, requiredBytes: p.requiredBytes, freeBytes: Number(statfsSync(p.output).bavail) * Number(statfsSync(p.output).bsize),
      notice: input.target === 'strata' ? '生成 Strata 官方准备包，保留 GGUF 量化并复制其权重及所选附件；不是重新量化成 .strata 单文件。' : '生成 .basalt 容器并回读校验。Qwen4 的 MTP 转为真正的草稿分区；PLE 表保存在容器权重区，已有表时不重复加入 BF16 附件。' };
  };
  function start(input) {
    if (closing || [...jobs.values()].some(job => job.state === 'running')) throw new Error('已有转换正在进行。');
    const p = plan(input), interpreter = python(input.target);
    const release = native.acquireModelFiles(p.ids), abort = new AbortController();
    const job = { id: randomUUID(), state: 'running', target: input.target, model: input.model, models: p.ids, startedAt: new Date().toISOString(), step: 1, message: '正在检查模型与转换环境…', location: p.output, writtenBytes: 0, completed: 0, total: p.models.length, progress: null, logs: [], results: [], warnings: [], keepOriginals: input.keepOriginals !== false };
    jobs.set(job.id, job); aborts.set(job.id, abort);
    let progressAt = Date.now(), progressBytes = 0, progressPhase = '';
    const noteProgress = value => {
      const now = Date.now(), same = progressPhase === value.phase && value.done >= progressBytes;
      const speed = same && value.unit === 'bytes' && now > progressAt ? (value.done - progressBytes) / ((now - progressAt) / 1000) : null;
      job.progress = { ...value, section: value.section ?? (same ? job.progress?.section : undefined), speed, updatedAt: new Date().toISOString() };
      progressAt = now; progressBytes = value.done; progressPhase = value.phase;
      if (value.location) job.location = value.location;
    };
    let toolProgress = false, observedPhase = null, outputBase = 0;
    const log = line => { const progress = converterProgress(line); if (progress) { toolProgress = true; noteProgress(progress); return; } job.logs.push(line); if (job.logs.length > 80) job.logs.shift(); };
    void (async () => {
      const created = [];
      let outcome = 'done';
      const bytesIn = async folder => { let size = 0; for (const entry of await readdir(folder, { withFileTypes: true })) { const path = join(folder, entry.name); if (entry.isDirectory()) size += await bytesIn(path); else if (entry.isFile()) size += (await stat(path)).size; } return size; };
      let scanning = false;
      const sample = async () => { if (scanning) return; scanning = true; try {
        job.writtenBytes = (await Promise.all(created.map(bytesIn))).reduce((sum, bytes) => sum + bytes, 0);
        if (observedPhase === 'convert' && !toolProgress) noteProgress({ phase: 'convert', done: Math.max(0, job.writtenBytes - outputBase), total: null, unit: 'bytes' });
      } catch {} finally { scanning = false; } };
      const execute = async (args, phase = 'convert') => {
        await sample(); outputBase = job.writtenBytes; toolProgress = false; observedPhase = phase;
        noteProgress({ phase, done: 0, total: null, unit: 'bytes' });
        try { await run(interpreter, args, { signal: abort.signal, line: log }); } finally { await sample(); observedPhase = null; }
      };
      const progressTimer = setInterval(() => { void sample(); }, 750); progressTimer.unref();
      try {
        for (const { model, info, attachments } of p.models) {
          abort.signal.throwIfAborted();
          const folder = join(p.output, `${clean(model.name)}-${input.target}-${job.id.slice(0, 8)}-${job.completed + 1}`);
          mkdirSync(folder); created.push(folder); job.location = folder;
          const sourceFolder = join(folder, 'sources'); mkdirSync(sourceFolder);
          const copied = new Map();
          const copy = async (path, destinationFolder = sourceFolder) => {
            if (copied.has(key(path))) return copied.get(key(path));
            const out = join(destinationFolder, basename(path));
            if (existsSync(out)) throw new Error(`存在同名附件，不能覆盖：${basename(path)}`);
            job.location = out; await copyConversionFile(path, out, { signal: abort.signal, progress: noteProgress }); abort.signal.throwIfAborted();
            copied.set(key(path), out); return out;
          };
          job.step = 2; job.message = `正在转换 ${job.completed + 1}/${job.total}：${model.name}`;
          let out, importedPath, companionResult = {};
          for (const attachment of attachments) {
            if (input.target === 'basalt' && attachment.role === 'mmproj') continue; // embedded directly by the official converter
            if (input.target === 'basalt' && info.architecture === 'qwen4exp' && ['mtp', 'ple'].includes(attachment.role) && !(attachment.role === 'ple' && info.hasPleTable)) continue;
            if (input.target === 'basalt' && attachment.role === 'ple' && info.hasPleTable) {
              job.warnings.push(`${model.name}：主模型已包含 PLE 表，已随主模型转换；独立 PLE 附件保留在原处，跳过重复复制。`);
              continue;
            }
            companionResult[attachment.role] = await copy(attachment.path, input.target === 'basalt' ? folder : sourceFolder);
          }
          if (input.target === 'basalt') {
            out = join(folder, `${clean(model.name)}.basalt`); importedPath = out; job.location = out;
            const converter = join(toolsRoot, 'converters/basalt/tools/convert/convert.py');
            const args = [converter, '--gguf', info.path, '--out', out, '--compat-bf16', '--optimize-layout'];
            const companionArgs = [];
            if (info.architecture === 'qwen4exp') {
              const mtp = attachments.find(item => item.role === 'mtp');
              if (mtp) companionArgs.push('--mtp-gguf', mtp.path);
              else if (input.includeCompanions === true && Number(readGGUF(info.path).metadata['qwen4exp.nextn_predict_layers']) > 0) companionArgs.push('--mtp-gguf', info.path);
              const ple = attachments.find(item => item.role === 'ple');
              if (ple && !info.hasPleTable) companionArgs.push('--ple-gguf', ple.path);
            }
            args.push(...companionArgs);
            const projector = attachments.find(item => item.role === 'mmproj');
            if (projector) args.push('--mmproj', projector.path); else args.push('--no-vision');
            await execute(args); job.step = 3; job.message = '正在回读并校验全部容器分区与源权重…';
            await execute([converter, '--verify', out, '--gguf', info.path, '--workers', '2', ...companionArgs], 'verify-sections');
            const result = inspectBasaltModel(out); if (result.format !== 'basalt') throw new Error('转换结果不是有效 Basalt 容器。');
            if (companionArgs.includes('--mtp-gguf') && !result.draftModes.includes('mtp')) throw new Error('转换结果缺少完整 MTP 草稿分区，未导入模型。');
            if ((info.hasPleTable || companionArgs.includes('--ple-gguf')) && !result.hasPleTable) throw new Error('转换结果缺少已选择的 PLE 表，未导入模型。');
            // Keep independently selected sidecars next to the model so the
            // library can discover them; they are not silently claimed as MTP.
            if (companionResult.mtp) job.warnings.push(`${model.name}：此架构的独立 MTP 暂无嵌入路径，已复制保留，未启用推测解码。`);
            if (Number(readGGUF(info.path).metadata['qwen4exp.nextn_predict_layers']) > 0 && !companionArgs.includes('--mtp-gguf')) job.warnings.push(`${model.name}：未勾选一起处理附件，本次未转换 GGUF 内置的 MTP 草稿层。`);
          } else {
            let originalCopy;
            // The Qwen4 splitter reads the originals and writes a complete new
            // trunk. Keep a second full GGUF only when the PLE table needs it.
            if (info.architecture !== 'qwen4exp' || info.hasPleTable && !companionResult.ple) {
              for (const file of info.files) await copy(file.path);
              originalCopy = copied.get(key(info.path));
            }
            importedPath = originalCopy;
            let mtpRuntime;
            if (info.architecture === 'qwen4exp') {
              importedPath = join(sourceFolder, 'native-trunk.gguf'); job.location = importedPath;
              await execute([join(toolsRoot, 'strata/control/tools/qwen4_split_gguf.py'), '--gguf', info.path, '--out', importedPath]);
              const embeddedMtp = Number(readGGUF(info.path).metadata['qwen4exp.nextn_predict_layers']) > 0;
              const mtpInput = companionResult.mtp || (input.includeCompanions === true && embeddedMtp ? info.path : null);
              if (mtpInput) {
                mtpRuntime = join(folder, 'mtp-rt'); job.location = mtpRuntime;
                await execute([join(toolsRoot, 'strata/control/tools/qwen4_mtp_rt.py'), '--gguf', mtpInput, '--out', mtpRuntime, '--experts', 'native']);
                for (const name of ['experts.bin', 'experts.txt', 'dense.bin', 'dense.txt']) if (!existsSync(join(mtpRuntime, name))) throw new Error(`MTP 运行包缺少 ${name}`);
              }
            }
            out = join(folder, 'pack'); job.location = out;
            await execute([join(toolsRoot, 'strata/control/tools/iq_pack.py'), '--gguf', importedPath, '--out', out, '--compat-bf16', '--optimize-layout']);
            job.step = 3; job.message = '正在校验 Strata 准备包和所复制的权重…';
            for (const required of ['index.txt', 'dense.bin', 'native_experts.txt', 'tokenizer/tokenizer.json']) if (!existsSync(join(out, required))) throw new Error(`Strata 输出缺少 ${required}`);
            const args = ['--pack', out, '--native', importedPath];
            if (info.architecture === 'qwen4exp') {
              args.push('--native-dense-gguf', importedPath, '--kv', 'int8');
              if (companionResult.ple || originalCopy) args.push('--ple-gguf', companionResult.ple || originalCopy);
            }
            if (mtpRuntime) args.push('--mtp', mtpRuntime, '--spec', '3');
            const config = { arch: info.architecture === 'qwen4exp' ? 'qwen4exp_q4_lite' : 'qwen3next', exe: info.architecture === 'qwen4exp' ? 'component:strata-q4-lite' : 'component:strata', tokenizer: join(out, 'tokenizer'), args, ...(mtpRuntime ? { mtp: true, drafting: 'mtp' } : {}), ...(companionResult.mmproj ? { vision: { mmproj: companionResult.mmproj } } : {}) };
            writeFileSync(join(sourceFolder, 'strata-converted.json'), JSON.stringify(config, null, 2));
            inspectBasaltModel(importedPath);
          }
          const capabilities = input.target === 'basalt' ? inspectBasaltModel(importedPath) : null;
          writeFileSync(join(folder, 'conversion.json'), JSON.stringify({ version: 2, complete: true, target: input.target, source: info.path, output: importedPath, companions: companionResult, embeddedVision: capabilities?.readsPictures ?? false, embeddedPle: capabilities?.hasPleTable ?? false, embeddedMtp: capabilities?.draftModes?.includes('mtp') ?? false, pleTable: capabilities?.pleTable, convertedAt: new Date().toISOString() }, null, 2));
          job.results.push({ path: importedPath, folder, name: model.name }); job.completed++;
        }
        abort.signal.throwIfAborted();
        for (const source of p.source) { const now = statSync(source.path); if (now.size !== source.bytes || now.mtimeMs !== source.mtimeMs) throw new Error(`转换时源文件发生变化，请重新检查：${basename(source.path)}`); }
        job.step = 4; job.progress = null; job.message = '正在导入已校验的转换结果…';
        for (const result of job.results) { result.modelId = native.importModel(result.path).id; native.saveModelEngine?.(result.modelId, { engine: input.target }); }
        if (!job.keepOriginals) {
          // Never delete selected sidecars: other library models may use them.
          // Main shards are eligible only when unshared, unchanged, and every
          // output has passed verification and import.
          const others = native.models().filter(model => !p.ids.includes(model.id));
          const shared = new Set(others.flatMap(model => [model.path, ...(model.files ?? []).map(file => file.path), ...Object.values(model.companions ?? {})]).filter(Boolean).map(key));
          for (const { model, info } of p.models) {
            const files = info.files.map(file => file.path);
            if (files.some(file => shared.has(key(file)))) { job.warnings.push(`${model.name} 的源文件被其他模型引用，已保留。`); continue; }
            if (files.some(file => { const old = p.source.find(source => key(source.path) === key(file)), now = statSync(file); return !old || now.size !== old.bytes || now.mtimeMs !== old.mtimeMs; })) { job.warnings.push(`${model.name} 的源文件发生变化，已保留。`); continue; }
            try { for (const file of files) unlinkSync(file); native.forgetConvertedSources([model.id]); }
            catch (error) { job.warnings.push(`清理原文件未完成，转换结果已保留：${error.message}`); }
          }
        }
        job.step = 5; job.message = '转换与校验完成，已加入模型库。';
      } catch (error) {
        outcome = abort.signal.aborted ? 'cancelled' : 'error'; job.message = abort.signal.aborted ? '已取消转换，原模型保留。' : error.message;
        // Imported results remain available even if a later import failed.
        const imported = new Set(job.results.filter(result => result.modelId).map(result => result.folder));
        for (const folder of created) if (!imported.has(folder)) await rm(folder, { recursive: true, force: true }).catch(() => {});
      } finally {
        clearInterval(progressTimer);
        await sample(); job.finishedAt = new Date().toISOString();
        release(); aborts.delete(job.id);
        job.state = outcome;
        mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, `${job.id}.json`), JSON.stringify(job, null, 2));
      }
    })();
    return structuredClone(job);
  }
  return { state, inspect, preview, start, cancel: id => { aborts.get(id)?.abort(); return state(); }, close: () => { closing = true; for (const abort of aborts.values()) abort.abort(); } };
}
