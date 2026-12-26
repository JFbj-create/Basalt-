/** Independent Basalt profile. Existing Strata and legacy Basalt files stay intact. */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
export const basaltEnabled = process.env.BASALT_LAUNCHER === '1' || !!process.env.BASALT_PROFILE;
if (basaltEnabled) {
const roaming = process.env.APPDATA || process.cwd();
const root = process.env.BASALT_PROFILE || join(roaming, 'BasaltLauncher', 'strata');
const put = (key, value) => { process.env[key] ??= value; };
put('STRATA_HOME', root);
put('STRATA_DATA_DIR', join(root, 'runtime'));
put('STRATA_COMPONENTS_DIR', join(root, 'components'));
put('STRATA_DESKTOP_DATA_DIR', root);
put('STRATA_WORKSPACE', process.env.BASALT_INSTALL_DIR ? join(resolve(process.env.BASALT_INSTALL_DIR),'work','project') : join(root, 'workspace'));
mkdirSync(process.env.STRATA_WORKSPACE,{recursive:true});
put('STRATA_DOCUMENTS_DIR', join(root, 'documents'));
put('STRATA_MODELS_DIR', join(root, 'models'));
put('STRATA_REAL_ENGINE', '1');
put('STRATA_NO_ACQUIRE', '1');
put('STRATA_NO_BUNDLED_ENGINE', '1');
// The Basalt carrier in the existing installation may be older than the host.
// The host is the source of truth for the UI version and must not keep showing
// the version baked into that carrier.
process.env.STRATA_APP_VERSION = '0.2.45';
const data = join(process.env.STRATA_HOME, 'data');
mkdirSync(data, { recursive: true });
const legacyFile = process.env.BASALT_CONFIG || join(roaming, 'BasaltLauncher', 'config.json');
let legacy = {};
try { legacy = JSON.parse(readFileSync(legacyFile, 'utf8').replace(/^\uFEFF/, '')); } catch {}
const stateFile = join(data, 'state.json');
if (!existsSync(stateFile)) {
  writeFileSync(stateFile, JSON.stringify({ version: 1, setup: { complete: true, dismissed: true, flowVersion: 2, step: 5, history: [] }, serving: { otherDevices: false, apiKey: legacy.settings?.api_key || null, pauseServing: false }, modelsDir: process.env.STRATA_MODELS_DIR }, null, 2));
}
const marker = join(data, 'basalt-import.json');
if (!existsSync(marker) && existsSync(legacyFile)) {
  copyFileSync(legacyFile, join(data, 'basalt-before-import.json'));
  const chats = join(data, 'chats'); mkdirSync(chats, { recursive: true });
  const iso = value => new Date(value ? (value < 1e11 ? value * 1000 : value) : Date.now()).toISOString();
  let count = 0;
  for (const chat of legacy.chats ?? []) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(chat.id)) continue;
    const path = join(chats, `${chat.id}.json`); if (existsSync(path)) continue;
    const effort = ({ off: 'Off', none: 'Off', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'X-High' })[chat.options?.effort] ?? 'High';
    const messages = (chat.messages ?? []).map((m, index) => {
      const input = /prompt\s+(\d+)/i.exec(m.stats || '');
      const rate = /([\d.]+)\s*tok\/s/i.exec(m.stats || '');
      return { id: m.id || `${chat.id}-${index}`, role: m.role, content: m.content || '', reasoning: m.thinking || undefined, at: iso(m.created || chat.created), streaming: false, error: m.error || undefined, tokens: m.tokens ?? m.completion_tokens ?? undefined, inputTokens: input ? Number(input[1]) : undefined, tps: rate ? Number(rate[1]) : undefined, ...(m.image ? { media: [{kind: 'image', src: m.image, title: '旧对话图片', caption: ''}] } : {}) };
    });
    const latest = messages.findLast(m => m.role === 'assistant');
    if (latest && chat.last_context) latest.contextUsed = chat.last_context;
    const session = { id: chat.id, title: chat.title || '新对话', createdAt: iso(chat.created), updatedAt: iso(chat.updated), workspace: 'root', tokensIn: messages.reduce((n,m) => n+(m.inputTokens || 0),0), tokensOut: messages.reduce((n,m) => n+(m.tokens || 0),0), preferences: { mode: chat.options?.mode === 'auto' ? 'bypass' : chat.options?.mode || 'manual', thinking: effort, thinkingBudget: chat.options?.budget || 0 }, messages };
    writeFileSync(path, JSON.stringify({ v: 1, rev: 1, savedAt: new Date().toISOString(), session })); count++;
  }
  writeFileSync(marker, JSON.stringify({ source: legacyFile, importedChats: count, at: new Date().toISOString() }, null, 2));
}
}
