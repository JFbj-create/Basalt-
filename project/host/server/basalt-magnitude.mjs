/**
 * Opt-in Magnitude lifecycle; importing this module does no I/O.
 *
 * Control glue (one manager per control, never put its child in stopTree):
 *   const prepared = await magnitude.prepare({ config, model, modelId, signal });
 *   // If requiresModelSelection, show prepared.models and prepare again with the chosen modelId.
 *   // Only persist prepared.config.serviceModel after explicit selection / successful load.
 *   const linked = await magnitude.load(prepared, { context: args.context, signal });
 *   await magnitude.unload(linked.apiModelId, { signal });
 *   await magnitude.close(); // control shutdown, aborts pending operations
 *
 * Contract verified against magnitudedev/magnitude commit
 * b4f484fe059f2fe03c0264643d7c1508761b053b via the official GitHub contents API:
 * cli/src/commands/{models-status-runtime,custom-models-runtime,json-schemas,output}.ts
 * packages/acn-protocol/src/schemas/model-state.ts
 * packages/daemon-management/src/desktop-native/application-{host,owner}.ts
 *
 * CLI JSON is one document, no envelope and no Effect Option wrappers:
 * list: { initializing, preparation?, models, unsupported, hidden, warnings }
 * folder add: { path }; context: { modelId, context: {_tag:'Auto'|'Fixed', tokens?} }
 * load: { modelId } (ACK only); named stop: { modelId, stopped:boolean }
 * errors on stderr: { error: { message, code } } with nonzero exit status.
 * Ready is acquisitionState.residencyState._tag, actual context is
 * residencyState.allocation.contextWindowTokens, not the requested context.
 *
 * LIMITS: Windows installed magnitude.exe, local default 4141 only. A unique
 * MAGNITUDE_DESKTOP_STATE_DIR isolates CLI control, not model data/settings.
 * Default profile folder/context changes persist in Magnitude. list JSON strips
 * installation.primaryPath; origin.source.path is a folder, not file identity.
 * A Basalt GGUF path therefore only registers its parent folder. It NEVER
 * selects by filename, label, folder, sole candidate, or newly appearing row.
 * Choose an official canonical modelId (or model.magnitudeModelId). config.serviceModel
 * is accepted only without a Basalt file path, so a stale engine-wide ID cannot
 * silently replace a newly selected GGUF.
 * This selects that official identity; it does not attest to a Basalt file path.
 * No downloading, external attachment, process-tree killing, or restart adoption.
 * Cleanup signals only the direct serve ChildProcess; unproven descendants are
 * never killed. A surviving listener blocks the next prepare until it exits.
 */
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
export const MAGNITUDE_ENDPOINT = 'http://127.0.0.1:4141';
export const MAGNITUDE_FILE_ID_LIMITATION = '官方 models list JSON 不提供模型主文件路径，无法把所选 GGUF 精确映射到 modelId。请从扫描列表明确选择官方完整 ID；不会按文件名或唯一候选猜测。';
const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const schema = message => failure('MAGNITUDE_SCHEMA', `Magnitude CLI JSON 不兼容：${message}`);
const canonicalId = value => typeof value === 'string' && value.length <= 4096 &&
  (/^local:[a-z0-9._-]+:[0-9a-f]{12}$/.test(value) || /^hf:[^\s/:\\]+\/[^\s/:\\]+\/[^\s\\]+$/.test(value)) && !/[\x00-\x1f\x7f]/.test(value);
const alive = child => child && !child.killed && child.exitCode === null && child.signalCode === null;
const residency = model => model?.acquisitionState?.residencyState;
const busy = model => ['Requested', 'Loading', 'Ready', 'Stopping'].includes(residency(model)?._tag);

export function magnitudeEndpoint(config = {}) {
  let url;
  try { url = new URL(config.endpoint || MAGNITUDE_ENDPOINT); } catch { /* below */ }
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.port !== '4141' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || config.apiKey) {
    throw failure('MAGNITUDE_ENDPOINT', 'Magnitude 自管模式仅支持无认证的本机默认 http://127.0.0.1:4141。');
  }
  return MAGNITUDE_ENDPOINT;
}

export function parseMagnitudeJson(stdout) {
  let value;
  try { value = JSON.parse(String(stdout).replace(/^\uFEFF/, '')); } catch { throw schema('需要单个完整 JSON 文档'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw schema('需要 JSON 对象');
  if (value.error) throw failure('MAGNITUDE_CLI', String(value.error.message || 'CLI 返回错误'), { cliCode: value.error.code });
  return value;
}

export function magnitudeModels(document) {
  if (typeof document.initializing !== 'boolean' || !['models', 'unsupported', 'hidden', 'warnings'].every(key => Array.isArray(document[key]))) {
    throw schema('models list 应包含 initializing/models/unsupported/hidden/warnings');
  }
  const seen = new Set();
  for (const model of [...document.models, ...document.hidden]) {
    if (!canonicalId(model?.modelId) || seen.has(model.modelId) || typeof model.acquisitionState?._tag !== 'string') throw schema('模型身份或 acquisitionState 无效');
    seen.add(model.modelId);
  }
  return document.models;
}

export function selectMagnitudeModel(document, modelId) {
  const models = magnitudeModels(document);
  if (!canonicalId(modelId)) throw failure('MAGNITUDE_MODEL_SELECTION_REQUIRED', MAGNITUDE_FILE_ID_LIMITATION, { models });
  const exact = models.find(model => model.modelId === modelId);
  if (!exact) {
    const unsupported = document.unsupported.find(model => model.modelId === modelId);
    if (unsupported) throw failure('MAGNITUDE_UNSUPPORTED_MODEL', `Magnitude 不支持该模型：${unsupported.detail || modelId}`, { unsupported });
    if (document.hidden.some(model => model.modelId === modelId)) throw failure('MAGNITUDE_HIDDEN_MODEL', '该模型已被 Magnitude 隐藏，请先明确取消隐藏。');
    throw failure('MAGNITUDE_MODEL_NOT_FOUND', `Magnitude 未列出精确模型 ID：${modelId}`, { models });
  }
  return exact;
}

// No shell, no .cmd/.bat shims, and never run an installer or a download command.
async function installedCli(executable, env) {
  const candidates = executable ? [executable] : [
    ...(env.PATH || env.Path || '').split(delimiter).filter(Boolean).map(part => join(part.replace(/^"|"$/g, ''), 'magnitude.exe')),
    join(homedir(), '.magnitude', 'bin', 'magnitude.exe'),
  ];
  for (const candidate of candidates) {
    if (!/^[a-z]:[\\/]/i.test(candidate) || basename(candidate).toLowerCase() !== 'magnitude.exe') continue;
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return await realpath(candidate); } catch { /* next */ }
  }
  throw failure('MAGNITUDE_CLI_MISSING', '未找到已安装的官方 magnitude.exe；请先安装官方 CLI 或传入其绝对路径。');
}

// Inspection is read-only. Creation times prevent accepting recycled parent PIDs.
const PROCESS_SNAPSHOT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Avoid importing NetTCPIP's expensive CIM provider on every lifecycle command.
$listeners = @(& "$env:SystemRoot\\System32\\netstat.exe" -ano -p TCP | ForEach-Object {
  $fields = $_.Trim() -split '\\s+'
  if ($fields.Length -eq 5 -and $fields[0] -eq 'TCP' -and $fields[1] -match ':4141$' -and $fields[3] -eq 'LISTENING') { [int]$fields[4] }
} | Select-Object -Unique)
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect TCP listeners' }
# A localized/unrecognized netstat row must not be mistaken for a free port.
$bound = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 4141 })
if ($bound.Count -gt 0 -and $listeners.Count -eq 0) { throw 'Cannot resolve the owner of port 4141' }
$processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
  if ($null -ne $_.CreationDate) {
    @{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; started = $_.CreationDate.ToUniversalTime().ToString('o') }
  }
})
@{ listeners = $listeners; processes = $processes } | ConvertTo-Json -Depth 4 -Compress
`;
async function inspectWindows({ signal }) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await exec(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PROCESS_SNAPSHOT, 'utf16le').toString('base64')],
    { windowsHide: true, shell: false, signal, timeout: 30000, maxBuffer: 4 * 1024 ** 2 });
  const snapshot = parseMagnitudeJson(result.stdout);
  if (!Array.isArray(snapshot.listeners) || !Array.isArray(snapshot.processes)) throw failure('MAGNITUDE_OWNERSHIP', '无法读取本机端口/进程归属。');
  return snapshot;
}

export function magnitudeOwnsListener(snapshot, rootPid, rootStarted) {
  const rows = new Map(snapshot.processes.map(row => [row.pid, row]));
  const root = rows.get(rootPid);
  if (!root || !Number.isFinite(Date.parse(root.started)) || (rootStarted && root.started !== rootStarted) || !snapshot.listeners.length) return false;
  return snapshot.listeners.every(listener => {
    const seen = new Set();
    let row = rows.get(listener);
    while (row && !seen.has(row.pid)) {
      if (row.pid === rootPid) return true;
      seen.add(row.pid);
      const parent = rows.get(row.parentPid);
      if (!parent || !Number.isFinite(Date.parse(row.started)) || Date.parse(parent.started) > Date.parse(row.started)) return false;
      row = parent;
    }
    return false;
  });
}

export function createMagnitudeManager({ executable, env = process.env, platform = process.platform,
  spawnProcess = spawn, runCommand = exec, inspectProcesses = inspectWindows, resolveCli = installedCli,
  fetcher = fetch, pollMs = 250 } = {}) {
  let child, childError, cli, stateDirectory, childStarted, rootStarted, closed = false, tail = Promise.resolve();
  const shutdown = new AbortController(), ownedModels = new Set(), preparedValues = new WeakMap();
  let commandEnv;

  const scoped = async (signal, timeoutMs, work) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1800000) throw failure('MAGNITUDE_TIMEOUT', '超时应大于 0 且不超过 30 分钟。');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(failure('MAGNITUDE_TIMEOUT', 'Magnitude 操作超时。')), timeoutMs);
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    let onAbort;
    try {
      combined.throwIfAborted();
      return await Promise.race([
        Promise.resolve().then(() => work(combined)),
        new Promise((_, reject) => { onAbort = () => reject(combined.reason); combined.addEventListener('abort', onAbort, { once: true }); }),
      ]);
    }
    catch (error) { if (combined.aborted) throw combined.reason; throw error; }
    finally { clearTimeout(timer); if (onAbort) combined.removeEventListener('abort', onAbort); }
  };
  const serial = (options, work) => {
    const signal = AbortSignal.any([shutdown.signal, ...(options.signal ? [options.signal] : [])]);
    // Timeout includes queueing. An expired queued call never starts later.
    return scoped(signal, options.timeoutMs ?? 300000, async operationSignal => {
      const operation = tail.then(() => { operationSignal.throwIfAborted(); return work(operationSignal); });
      tail = operation.catch(() => {});
      return operation;
    });
  };
  const checkChild = () => {
    if (childError) throw failure('MAGNITUDE_SERVE_EXIT', `Magnitude serve 启动失败：${childError.message}`);
    if (!alive(child)) throw failure('MAGNITUDE_SERVE_EXIT', 'Magnitude serve 已退出；不会接管当前端口上的其他服务。');
  };
  async function assertOwned(signal) {
    signal.throwIfAborted(); checkChild();
    const snapshot = await inspectProcesses({ signal });
    checkChild(); signal.throwIfAborted();
    const root = snapshot.processes.find(row => row.pid === child.pid);
    if (!rootStarted && root && Date.parse(root.started) >= childStarted - 2000) rootStarted = root.started;
    if (!rootStarted || !magnitudeOwnsListener(snapshot, child.pid, rootStarted)) {
      throw failure('MAGNITUDE_OWNERSHIP', '4141 监听进程不再能证明属于本模块启动的 serve；已拒绝发送控制命令。');
    }
  }
  async function command(args, signal) {
    await assertOwned(signal);
    let result;
    try {
      result = await runCommand(cli, [...args, '--json'], { env: commandEnv, windowsHide: true, shell: false, signal, timeout: 30000, maxBuffer: 8 * 1024 ** 2 });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error.stderr) { try { parseMagnitudeJson(error.stderr); } catch (parsed) { if (parsed.code === 'MAGNITUDE_CLI') throw parsed; } }
      throw failure('MAGNITUDE_CLI', `Magnitude 命令失败：${error.message}`, { cause: error });
    }
    signal.throwIfAborted();
    await assertOwned(signal);
    return parseMagnitudeJson(result.stdout);
  }
  async function list(signal) {
    const document = await command(['models', 'list'], signal);
    magnitudeModels(document);
    return document;
  }
  async function ensureServer(config, signal) {
    magnitudeEndpoint(config);
    if (platform !== 'win32') throw failure('MAGNITUDE_PLATFORM', '当前自管实现仅支持 Windows 官方 CLI，其他平台请使用外部服务连接。');
    if (closed) throw failure('MAGNITUDE_CLOSED', 'Magnitude manager 已关闭。');
    if (child) { await assertOwned(signal); return; }
    const before = await inspectProcesses({ signal });
    if (before.listeners.length) throw failure('MAGNITUDE_PORT_IN_USE', '本机 4141 已被占用；不会启动、接管或停止已有服务。');
    cli = await resolveCli(executable, env);
    signal.throwIfAborted();
    stateDirectory = await mkdtemp(join(tmpdir(), 'basalt-magnitude-'));
    // Official CLI observes this control namespace. Inherited development,
    // endpoint, data, port or service-session overrides must not redirect it.
    commandEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^MAGNITUDE_/i.test(key)));
    commandEnv.MAGNITUDE_DESKTOP_STATE_DIR = stateDirectory;
    signal.throwIfAborted();
    childStarted = Date.now();
    child = spawnProcess(cli, ['serve'], { env: commandEnv, windowsHide: true, shell: false, detached: false, stdio: 'ignore' });
    child.once('error', error => { childError = error; });
    while (true) {
      signal.throwIfAborted(); checkChild();
      const snapshot = await inspectProcesses({ signal });
      checkChild();
      if (snapshot.listeners.length) { await assertOwned(signal); break; }
      await delay(pollMs, undefined, { signal });
    }
    // CLI readiness is stricter than TCP bind. Reads target our private control.
    while (true) {
      try { await list(signal); return; }
      catch (error) { if (!['MAGNITUDE_CLI'].includes(error.code)) throw error; }
      await delay(pollMs, undefined, { signal });
    }
  }
  async function stopModel(modelId, signal) {
    if (!ownedModels.has(modelId)) return { modelId, stopped: false, owned: false };
    const value = await command(['models', 'stop', modelId], signal);
    if (value.modelId !== modelId || typeof value.stopped !== 'boolean') throw schema('stop 应返回精确 modelId 和 stopped');
    while (true) {
      const document = await list(signal);
      const row = [...document.models, ...document.hidden].find(model => model.modelId === modelId);
      if (!document.initializing && (!row || !busy(row))) break;
      await delay(pollMs, undefined, { signal });
    }
    ownedModels.delete(modelId);
    return { ...value, owned: true };
  }
  async function rollback(modelId, error) {
    try { await scoped(undefined, 10000, signal => stopModel(modelId, signal)); }
    catch (cleanupError) { error.cleanupError = cleanupError; }
  }

  async function prepare({ config = {}, model = {}, modelId, signal, timeoutMs } = {}) {
    return serial({ signal, timeoutMs }, async current => {
      try { await ensureServer(config, current); }
      catch (error) { if (alive(child) && !ownedModels.size) child.kill(); throw error; }
      const selectedId = modelId ?? model.magnitudeModelId ?? (model.path ? undefined : config.serviceModel);
      if (selectedId && !canonicalId(selectedId)) throw failure('MAGNITUDE_MODEL_SELECTION_REQUIRED', '请使用官方列表中的完整 canonical modelId。');
      if (model.path) {
        const file = await realpath(model.path);
        if (!/\.gguf$/i.test(file) || !(await stat(file)).isFile()) throw failure('MAGNITUDE_MODEL_FORMAT', 'Magnitude 自动扫描只接受已存在的 GGUF 文件。');
        const folder = dirname(file), added = await command(['models', 'folders', 'add', folder], current);
        if (typeof added.path !== 'string' || resolve(added.path).toLowerCase() !== resolve(folder).toLowerCase()) throw schema('folders add 应回显加入的 path');
      }
      let document;
      while (true) {
        document = await list(current);
        // discovery.complete prevents selecting against the catalog before scanning finishes.
        if (!document.initializing && document.preparation?.discovery?.complete === true) break;
        await delay(pollMs, undefined, { signal: current });
      }
      const exact = selectedId ? selectMagnitudeModel(document, selectedId) : undefined;
      const nextConfig = { ...config, endpoint: MAGNITUDE_ENDPOINT, serviceModel: exact?.modelId || '' };
      const value = { config: nextConfig, modelId: exact?.modelId ?? null, models: document.models,
        unsupported: document.unsupported, warnings: document.warnings, requiresModelSelection: !exact,
        limitation: MAGNITUDE_FILE_ID_LIMITATION };
      preparedValues.set(value, { modelId: exact?.modelId, config: { ...nextConfig } });
      return value;
    });
  }

  async function load(prepared, { context = 'auto', signal, timeoutMs = 1800000 } = {}) {
    return serial({ signal, timeoutMs }, async current => {
      const selection = preparedValues.get(prepared);
      if (!selection?.modelId) throw failure('MAGNITUDE_MODEL_SELECTION_REQUIRED', MAGNITUDE_FILE_ID_LIMITATION);
      const modelId = selection.modelId;
      if (context !== 'auto' && (!Number.isSafeInteger(context) || context < 1)) throw failure('MAGNITUDE_CONTEXT', 'context 应为 auto 或正整数词元数。');
      const document = await list(current), model = selectMagnitudeModel(document, modelId);
      if (document.models.some(row => busy(row) && !ownedModels.has(row.modelId))) throw failure('MAGNITUDE_MODEL_IN_USE', 'Magnitude 已有非本模块加载的模型；拒绝替换或更改其上下文。');
      if ([...ownedModels].some(id => id !== modelId)) throw failure('MAGNITUDE_MODEL_IN_USE', '请先 unload 当前自管模型，再加载另一个模型。');
      if (!model.acquisitionState.residencyState || model.acquisitionState._tag === 'Unavailable') throw failure('MAGNITUDE_MODEL_UNAVAILABLE', '所选 Magnitude 模型尚未在本机安装或当前不可用。');
      try {
        const changed = await command(['models', 'context', modelId, String(context)], current);
        if (changed.modelId !== modelId || (context === 'auto' ? changed.context?._tag !== 'Auto' : changed.context?._tag !== 'Fixed' || changed.context.tokens !== context)) throw schema('context 应回显精确 modelId 和所请求的 ContextChoice');
        // Claim before dispatch: cancellation/nonzero exit can follow server acceptance.
        ownedModels.add(modelId);
        const ack = await command(['models', 'load', modelId], current);
        if (ack.modelId !== modelId) throw schema('load 应返回精确 modelId');
        while (true) {
          const latest = await list(current);
          if (!latest.initializing) {
            const row = selectMagnitudeModel(latest, modelId), state = residency(row);
            if (state?._tag === 'Failed') throw failure('MAGNITUDE_LOAD_FAILED', `Magnitude 加载失败：${state.failure?.message || state.failure?._tag || modelId}`);
            if (state?._tag === 'Stopped') throw failure('MAGNITUDE_LOAD_STOPPED', `Magnitude 加载已停止：${state.reason}`);
            if (state?._tag === 'Ready') {
              const actualContext = state.allocation?.contextWindowTokens;
              if (!Number.isSafeInteger(actualContext) || actualContext < 1) throw schema('Ready allocation 缺少 contextWindowTokens');
              if (context !== 'auto' && actualContext !== context) throw failure('MAGNITUDE_CONTEXT_MISMATCH', `实际上下文 ${actualContext} 与请求 ${context} 不一致。`);
              await assertOwned(current);
              const response = await fetcher(MAGNITUDE_ENDPOINT + '/v1/models', { signal: current, redirect: 'error' });
              if (!response.ok) throw failure('MAGNITUDE_API', `Magnitude 模型接口返回 HTTP ${response.status}`);
              const api = await response.json();
              await assertOwned(current);
              if (!Array.isArray(api.data) || api.data.filter(item => item.id === modelId).length !== 1) throw failure('MAGNITUDE_API_MODEL_MISMATCH', 'OpenAI 模型列表未列出精确 modelId；拒绝连接其他模型。');
              return { baseUrl: MAGNITUDE_ENDPOINT, port: 4141, apiModelId: modelId, key: '', serviceConnection: true,
                external: false, magnitudeManaged: true, context: actualContext, contextVerified: true,
                config: { ...selection.config, serviceModel: modelId } };
            }
          }
          await delay(pollMs, undefined, { signal: current });
        }
      } catch (error) { await rollback(modelId, error); throw error; }
    });
  }
  const unload = (modelId, { signal, timeoutMs = 60000 } = {}) => serial({ signal, timeoutMs }, current => stopModel(modelId, current));
  let closing;
  function close() {
    if (closing) return closing;
    closed = true;
    shutdown.abort(failure('MAGNITUDE_CLOSED', 'Magnitude manager 已关闭。'));
    closing = (async () => {
      await tail;
      const errors = [];
      for (const id of ownedModels) {
        try { await scoped(undefined, 10000, current => stopModel(id, current)); } catch (error) { errors.push(error); }
      }
      // Only a ChildProcess this manager created, never a PID from port inspection.
      if (alive(child)) {
        await new Promise(done => {
          const timer = setTimeout(finish, 2000);
          function finish() { clearTimeout(timer); child.removeListener('exit', finish); done(); }
          child.once('exit', finish);
          child.kill();
        });
      }
      if (stateDirectory && (!child || child.exitCode !== null || child.signalCode !== null)) {
        const target = resolve(stateDirectory), parent = resolve(tmpdir());
        if (dirname(target) === parent && basename(target).startsWith('basalt-magnitude-')) await rm(target, { recursive: true, force: true }).catch(error => errors.push(error));
      }
      return { errors };
    })();
    return closing;
  }
  return { prepare, load, unload, close };
}
