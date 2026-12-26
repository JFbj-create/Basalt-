/** Configure private tools for this app and its model/agent children only. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const APP_TOOLS = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools');
function discoveredTools(root) {
  try { const value = JSON.parse(readFileSync(join(root, 'installed-tools.json'), 'utf8').replace(/^\uFEFF/, '')); return Object.fromEntries((value.tools || []).filter(row => row.installed === true && typeof row.id === 'string').map(row => [row.id, row])); } catch { return {}; }
}
export function bundledToolServers(root = APP_TOOLS) {
  const existing = discoveredTools(root).sculta;
  const local = join(root, 'sculta', 'sculta-mcp.exe');
  const command = existsSync(local) ? local : existing?.path ? join(dirname(existing.path), 'sculta-mcp.exe') : local;
  return existsSync(command) ? { 'basalt-sculta': { command, args: [], timeout_s: 120 } } : {};
}
export function configureToolchain({ root = APP_TOOLS, env = process.env, run = execFileSync, platform = process.platform } = {}) {
  const detected = discoveredTools(root);
  const chosen = (id, relative) => { const local=join(root, ...relative); return existsSync(local) ? local : typeof detected[id]?.path === 'string' && existsSync(detected[id].path) ? detected[id].path : local; };
  const python = chosen('python', ['python', '3.11', 'python.exe']);
  const powershell = chosen('powershell', ['powershell', '7.6.6', 'pwsh.exe']);
  const rustc = chosen('rust', ['rust', 'toolchain', 'bin', 'rustc.exe']), rust = dirname(rustc);
  const paths = [join(root, 'bin')];
  for (const [command, home] of [[python, 'BASALT_PYTHON'], [powershell, 'BASALT_POWERSHELL']]) if (existsSync(command)) { env[home] = command; paths.push(dirname(command)); }
  if (existsSync(python) && !env.STRATA_PYTHON) env.STRATA_PYTHON = python;
  if (existsSync(join(rust, 'cargo.exe'))) {
    paths.push(rust); env.CARGO_HOME ||= join(root, 'rust', 'cargo');
    env.RUSTC = join(rust, 'rustc.exe'); env.RUSTDOC = join(rust, 'rustdoc.exe');
  }
  for (const version of ['12.8.1', '13.5.1']) {
    const local = join(root, 'cuda', version);
    const cuda = existsSync(join(local, 'bin', 'nvcc.exe')) ? local : detected[version.startsWith('13') ? 'cuda13' : 'cuda12']?.root || local;
    if (!existsSync(join(cuda, 'bin', 'nvcc.exe'))) continue;
    env[`CUDA_PATH_V${version.split('.').slice(0,2).join('_')}`] = cuda;
    env.CUDA_PATH = cuda; env.CUDACXX = join(cuda, 'bin', 'nvcc.exe');
    paths.unshift(join(cuda, 'bin'));
  }
  const sculta = dirname(chosen('sculta', ['sculta', 'sculta.exe']));
  if (existsSync(sculta)) { paths.push(sculta); for (const name of readdirSync(sculta, { withFileTypes: true })) if (name.isDirectory()) paths.push(join(sculta, name.name)); }
  if (platform === 'win32') {
    const devcmd = [join(root, 'msvc-buildtools'), join(root, 'visual-studio-community'), detected.msvc?.root, detected.vscommunity?.root].filter(Boolean).map(home => join(home, 'Common7', 'Tools', 'VsDevCmd.bat')).find(existsSync);
    if (devcmd) {
      try {
        const output = run('cmd.exe', ['/d', '/s', '/c', `"chcp 65001>nul && call "${devcmd}" -no_logo -arch=x64 -host_arch=x64 >nul && set"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 20000, env });
        for (const line of String(output).split(/\r?\n/)) { const at = line.indexOf('='); if (at > 0) env[line.slice(0, at)] = line.slice(at + 1); }
      } catch { /* A cancelled compiler setup must not stop an otherwise usable client. */ }
    }
  }
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = [...new Set([...paths.filter(existsSync), ...(env[pathKey] || '').split(delimiter)].filter(Boolean))].join(delimiter);
  env.BASALT_TOOLS_ROOT = root;
  return { root, python: existsSync(python) ? python : null, powershell: existsSync(powershell) ? powershell : null, cuda: env.CUDA_PATH || null };
}

export const toolchain = configureToolchain();
