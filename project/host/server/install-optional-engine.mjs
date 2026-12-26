/** Installer entry point. Uses exactly the same verified installer as Settings. */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createEngineManager, engineDefinition } from './basalt-engines.mjs';

const [rootArgument, id] = process.argv.slice(2);
if (!rootArgument || !id) throw new Error('缺少安装目录或引擎 ID。');
const root = resolve(rootArgument), definition = engineDefinition(id);
const engineRoot = join(root, 'engines');
let manager, previous = '';
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
manager = createEngineManager({ directory: join(engineRoot, '.managed'), bundledRoot: engineRoot,
  changed: () => {
    if (!manager) return;
    const row = manager.state().engines.find(e => e.id === id), job = row?.job;
    const update = job && JSON.stringify([job.state, job.message, job.percent]);
    if (job && update !== previous) { previous = update; output({ state: job.state, id, message: job.message, percent: job.percent, path: join(engineRoot, '.managed', 'packages', id) }); }
  },
});
try {
  const task = manager.install(id);
  let row;
  for (;;) {
    row = manager.state().engines.find(e => e.id === id);
    if (row?.job?.id === task.id && row.job.state !== 'running') break;
    await new Promise(r => setTimeout(r, 300));
  }
  if (row.job.state !== 'done') throw new Error(row.job.message);
  const executable = manager.executable(id);
  if (!executable) throw new Error('引擎安装未生成有效启动文件。');
  let pointers = {};
  const file = join(engineRoot, 'installed-components.json');
  try { pointers = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch {}
  pointers[id] = executable;
  await mkdir(engineRoot, { recursive: true });
  await writeFile(file + '.tmp', JSON.stringify(pointers, null, 2)); await rename(file + '.tmp', file);
  output({ state: 'done', id, message: `${definition.name} 已安装`, percent: 100, path: executable });
} catch (error) {
  output({ state: 'error', id, message: error.message, percent: 0 }); process.exitCode = 1;
} finally { manager.close(); }
