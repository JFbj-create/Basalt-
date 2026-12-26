import './helpers/isolate-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { OPTIONAL_ENGINES } from '../server/basalt-engine-catalog.mjs';
import { createEngineManager, engineDefinition, compareEngineVersions } from '../server/basalt-engines.mjs';
import { engineAsset } from '../server/basalt-updates.mjs';

const execute = promisify(execFile);
const project = fileURLToPath(new URL('../..', import.meta.url));
const bytes = Buffer.from('verified optional engine fixture');
const digest = createHash('sha256').update(bytes).digest('hex');
// Literal upstream names catch both over-escaped patterns and repository mixups.
const packages = [
  ['basalt-ada', 'KurrynDev13/Basalt-Ada', 'basalt-v1.2.3-windows-x64.zip'],
  ['seppia', 'sfumato-ai/seppia', 'seppia-windows-x86_64-cu128.zip'],
  ['polystrata', 'simplexai-labs/PolyStrata', 'strata-poly-windows-x64-deadbeef.zip'],
  ['magnitude', 'magnitudedev/magnitude', 'magnitude-cli-only-windows-x64-msvc.tar.gz'],
  ['qengine', 'bpx03/QEngine', 'QEngine-v1.2.3-win-x64.zip'],
];
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
function releaseFor(id, tag = 'v1.2.3') {
  const [, repo, name] = packages.find(row => row[0] === id);
  return { tag_name: tag, draft: false, prerelease: false, assets: [{ name, size: bytes.length, digest: `sha256:${digest}`, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}` }] };
}
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'basalt-engine-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path, content = 'fixture') {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}
function managerFor(t, root, options = {}) {
  const manager = createEngineManager({ directory: join(root, 'profile'), bundledRoot: join(root, 'engines'), fetcher: async () => { throw Error('unexpected network request'); }, ...options });
  t.after(() => manager.close());
  return manager;
}
const rowFor = (manager, id) => manager.state().engines.find(row => row.id === id);

test('engine discovery skips private Git and incomplete source staging trees', async t => {
  const root = await temporary(t);
  await put(join(root, 'profile/packages/polystrata/failed/.basalt-git/bin/strata-poly.exe'));
  await put(join(root, 'profile/packages/polystrata/failed/support.staging-abcd/strata-poly.exe'));
  const manager = managerFor(t, root);
  assert.equal(manager.executable('polystrata'), null);
  const real = await put(join(root, 'profile/packages/polystrata/complete/strata-poly.exe'));
  assert.equal(manager.executable('polystrata'), real);
});

test('engine discovery tolerates a package directory replaced by a file during rollback', async t => {
  const root = await temporary(t);
  await put(join(root, 'profile/packages/polystrata'));
  const manager = managerFor(t, root);
  assert.equal(manager.executable('polystrata'), null);
  assert.equal(rowFor(manager, 'polystrata').installed, false);
});

async function finished(manager, id, task) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = rowFor(manager, id).job;
    if (job?.id === task.id && job.state !== 'running') return job;
    await delay(10);
  }
  assert.fail(`optional engine job did not finish: ${id}`);
}

test('all seven optional engines retain their own upstream and supported installation policy', async t => {
  assert.deepEqual(OPTIONAL_ENGINES.map(row => row.id), ['amperite', 'basalt-ada', 'seppia', 'polystrata', 'magnitude', 'qengine', 'ninfer']);
  const root = await temporary(t), seen = [];
  const manager = managerFor(t, root, { fetcher: async url => { seen.push(String(url)); return json([]); } });
  for (const [id, repo, name] of packages) {
    assert.equal(engineDefinition(id).repo, repo);
    assert.equal(new RegExp(engineDefinition(id).assetPattern).test(name), true, `${id}: ${name}`);
  }
  assert.equal(engineDefinition('amperite').repo, 'Artiik373/amperite');
  assert.equal(engineDefinition('amperite').installation, 'source');
  assert.equal(engineDefinition('ninfer').repo, 'Neroued/ninfer');
  assert.equal(engineDefinition('ninfer').installation, 'external');
  for (const id of ['amperite', 'ninfer']) {
    const report = await manager.check(id);
    assert.equal(report.managedExternally, true);
    assert.equal(report.available, false);
  }
  assert.ok(seen.some(url => url.includes('/Artiik373/amperite/releases')));
  assert.ok(seen.some(url => url.includes('/Neroued/ninfer/releases')));
  assert.throws(() => manager.install('ninfer'), /Windows|WSL|Linux/);
});

for (const [id, repo, name] of packages) {
  test(`${id} checks the official Windows package and rejects lookalikes or unverified assets`, async t => {
    const root = await temporary(t), seen = [];
    let candidate = releaseFor(id);
    const good = structuredClone(candidate.assets[0]);
    candidate.assets.unshift({ ...good, name: `${name}.sig` }, { ...good, name: name.replace('windows', 'linux').replace('win-x64', 'linux-x64') });
    const manager = managerFor(t, root, { fetcher: async url => { seen.push(String(url)); return json([candidate]); } });
    const report = await manager.check(id);
    assert.equal(report.error, undefined);
    assert.equal(report.assetName, name);
    assert.equal(report.available, true);
    assert.ok(seen.every(url => url.includes(`/repos/${repo}/releases`)));
    for (const bad of [
      { ...good, name: `${name}.sig` },
      { ...good, name: name.replace(/\./g, 'X') },
      { ...good, digest: undefined },
      { ...good, browser_download_url: good.browser_download_url.replace(repo, 'foreign/engine') },
      { ...good, size: 0 },
    ]) {
      candidate = { ...releaseFor(id), assets: [bad] };
      assert.match((await manager.check(id)).error, /Windows|SHA-256/, `${id}: ${JSON.stringify(bad)}`);
    }
  });
}

test('Basalt Ada package validation is tied to its independent repository', () => {
  const release = releaseFor('basalt-ada');
  assert.equal(engineAsset(release, 'x64', 'KurrynDev13/Basalt-Ada').name, release.assets[0].name);
  assert.throws(() => engineAsset(release, 'x64'), /仓库/);
  release.assets[0].browser_download_url = release.assets[0].browser_download_url.replace('KurrynDev13/Basalt-Ada', 'jesdga95/basalt');
  assert.throws(() => engineAsset(release, 'x64', 'KurrynDev13/Basalt-Ada'), /仓库/);
});

for (const [id, previous, next] of [
  ['polystrata', 'v0.2.0-poly.18', 'v0.2.0-poly.19'],
  ['basalt-ada', 'v0.2.0-ada.3', 'v0.2.0-ada.4'],
  ['magnitude', '@magnitudedev/cli@0.3.53', '@magnitudedev/cli@0.3.54'],
]) {
  test(`${id} compares upstream tags and check() offers only a newer installed version`, async t => {
    assert.equal(compareEngineVersions(next, previous), 1);
    assert.equal(compareEngineVersions(previous, next), -1);
    assert.equal(compareEngineVersions(next, next), 0);
    const root = await temporary(t);
    const manager = managerFor(t, root, { fetcher: async () => json([releaseFor(id, next)]) });
    const executable = await put(join(root, 'selected', engineDefinition(id).program));
    manager.save(id, { executable, version: previous });
    let report = await manager.check(id);
    assert.equal(report.error, undefined);
    assert.equal(report.version, next);
    assert.equal(report.current, previous);
    assert.equal(report.available, true);
    assert.equal(report.comparisonKnown, true);
    manager.save(id, { version: next });
    report = await manager.check(id);
    assert.equal(report.available, false);
    assert.equal(report.comparisonKnown, true);
    manager.save(id, { version: 'unknown' });
    report = await manager.check(id);
    assert.equal(report.available, false);
    assert.equal(report.comparisonKnown, false);
  });
}

test('unknown versions remain incomparable instead of implying an update or downgrade', () => {
  for (const [left, right] of [['unknown', 'v1.2.3'], ['v1.2.3', 'unknown'], ['', 'v1.2.3'], [null, null]]) {
    assert.equal(compareEngineVersions(left, right), null);
  }
  assert.equal(compareEngineVersions('v0.2.0-poly.10', 'v0.2.0-poly.9'), 1);
  assert.equal(compareEngineVersions('v0.2.0-ada.10', 'v0.2.0-ada.9'), 1);
});

test('optional installed states are strict booleans for missing, selected, and service engines', async t => {
  const root = await temporary(t), manager = managerFor(t, root);
  for (const definition of OPTIONAL_ENGINES) {
    assert.equal(rowFor(manager, definition.id).installed, false, definition.id);
    if (definition.program) {
      const program = await put(join(root, 'selected', definition.id, definition.program));
      manager.save(definition.id, { executable: program });
      assert.equal(rowFor(manager, definition.id).installed, true, definition.id);
    }
    if (definition.service) {
      manager.recordServiceStatus(definition.id, true, 'fixture ready');
      assert.equal(rowFor(manager, definition.id).installed, true);
      manager.recordServiceStatus(definition.id, false, 'fixture offline');
      assert.equal(rowFor(manager, definition.id).installed, !!definition.program);
    }
    assert.equal(typeof rowFor(manager, definition.id).installed, 'boolean');
  }
});

test('system PATH python.exe and basalt.exe never impersonate any optional engine', async t => {
  const root = await temporary(t), path = join(root, 'system-bin');
  for (const name of ['python.exe', 'basalt.exe', 'seppia.exe', 'strata-poly.exe', 'magnitude.exe']) await put(join(path, name));
  // Keep this synchronous while PATH is changed; no real process is launched.
  const previous = process.env.PATH;
  try {
    process.env.PATH = path;
    const manager = managerFor(t, root);
    assert.equal(manager.executable('basalt'), join(path, 'basalt.exe'), 'fixture PATH is discoverable by the base engine');
    for (const { id } of OPTIONAL_ENGINES) {
      assert.equal(manager.executable(id), null, id);
      assert.equal(rowFor(manager, id).installed, false, id);
    }
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

for (const [id] of packages) {
  test(`${id} failed verified download leaves the previous configuration and executable intact`, { skip: id === 'basalt-ada' && process.platform !== 'win32' }, async t => {
    const root = await temporary(t), requests = [];
    let extracted = false, ran = false;
    const manager = managerFor(t, root, {
      fetcher: async url => { requests.push(String(url)); return String(url).includes('api.github.com/') ? json([releaseFor(id)]) : new Response(Buffer.alloc(bytes.length)); },
      extractArchive: async () => { extracted = true; throw Error('must not extract an unverified package'); },
      runExecutable: async () => { ran = true; throw Error('must not run an unverified package'); },
    });
    const old = await put(join(root, 'previous', engineDefinition(id).program), 'old working engine');
    manager.save(id, { executable: old, version: 'v1.0.0', threads: 3, ...(id === 'magnitude' ? { endpoint: 'http://127.0.0.1:4142', serviceModel: 'keep-me' } : {}) });
    const before = await readFile(join(root, 'profile', 'engines.json'), 'utf8');
    const job = await finished(manager, id, manager.install(id));
    assert.equal(job.state, 'error', job.message);
    assert.match(job.message, /校验/);
    assert.ok(requests.some(url => !url.includes('api.github.com/')));
    assert.equal(extracted, false);
    assert.equal(ran, false);
    assert.equal(manager.executable(id), old);
    assert.equal(await readFile(old, 'utf8'), 'old working engine');
    assert.equal(await readFile(join(root, 'profile', 'engines.json'), 'utf8'), before);
    assert.deepEqual(await readdir(join(root, 'profile', 'packages', id)), []);
  });
}

test('a verified ZIP is extracted and validated through injected runners before selection', async t => {
  const root = await temporary(t), calls = [];
  const manager = managerFor(t, root, {
    fetcher: async url => String(url).includes('api.github.com/') ? json([releaseFor('seppia')]) : new Response(bytes),
    extractArchive: async (archive, target) => {
      assert.deepEqual(await readFile(archive), bytes);
      await put(join(target, 'bin', 'seppia.exe'));
    },
    runExecutable: async (program, args, options) => {
      calls.push({ program, args, options });
      return { stdout: '--ctx --host --port --model-id --kv-grow --kv-host-budget', stderr: '' };
    },
  });
  const job = await finished(manager, 'seppia', manager.install('seppia'));
  assert.equal(job.state, 'done', job.message);
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['serve', '--help']]);
  assert.ok(calls.every(call => call.options.windowsHide === true));
  assert.equal(manager.executable('seppia'), calls[0].program);
  assert.equal(rowFor(manager, 'seppia').installed, true);
});

for (const scenario of ['safe', '../escape.exe', '/absolute.exe', 'C:\\escape.exe', '..\\escape.exe', 'symlink', 'extract failure']) {
  test(`Magnitude slash-tag tar installation: ${scenario}`, async t => {
    const root = await temporary(t), calls = [], tag = '@magnitudedev/cli@0.3.54';
    let target;
    const manager = managerFor(t, root, {
      fetcher: async url => String(url).includes('api.github.com/') ? json([releaseFor('magnitude', tag)]) : new Response(bytes),
      extractArchive: async () => assert.fail('tar.gz must use the checked tar runner'),
      runExecutable: async (program, args, options) => {
        calls.push({ program, args, options });
        if (program === 'tar.exe') {
          if (args[0] === '-tzf') return { stdout: ['safe', 'symlink', 'extract failure'].includes(scenario) ? 'bin/magnitude.exe\r\n' : `${scenario}\r\n`, stderr: '' };
          if (args[0] === '-tvzf') return { stdout: scenario === 'symlink' ? 'lrwxrwxrwx bin/magnitude.exe -> /escape\n' : '-rwxr-xr-x bin/magnitude.exe\n', stderr: '' };
          assert.equal(args[0], '-xzf');
          assert.equal(args[2], '-C');
          target = args[3];
          assert.equal(dirname(target), join(root, 'profile', 'packages', 'magnitude'));
          assert.match(relative(dirname(target), target), /^_magnitudedev_cli_0\.3\.54-[a-f0-9]{8}$/);
          await put(join(target, 'bin', 'magnitude.exe'));
          if (scenario === 'extract failure') throw Error('mock tar extraction failed');
        }
        return { stdout: 'magnitude 1.2.3', stderr: '' };
      },
    });
    const old = await put(join(root, 'previous', 'magnitude.exe'));
    manager.save('magnitude', { executable: old, version: 'v1.0.0', endpoint: 'http://127.0.0.1:4142', serviceModel: 'keep-me' });
    const before = await readFile(join(root, 'profile', 'engines.json'), 'utf8');
    const job = await finished(manager, 'magnitude', manager.install('magnitude'));
    if (scenario === 'safe') {
      assert.equal(job.state, 'done', job.message);
      assert.equal(manager.executable('magnitude'), join(target, 'bin', 'magnitude.exe'));
      assert.equal(rowFor(manager, 'magnitude').version, tag);
      assert.equal(manager.config('magnitude').endpoint, 'http://127.0.0.1:4142');
      assert.equal(manager.config('magnitude').serviceModel, 'keep-me');
      assert.deepEqual(calls.filter(call => call.program === 'tar.exe').map(call => call.args[0]), ['-tzf', '-tvzf', '-xzf']);
    } else {
      assert.equal(job.state, 'error', job.message);
      assert.match(job.message, /不安全路径|链接|mock tar extraction failed/);
      assert.equal(calls.some(call => call.args[0] === '-xzf'), scenario === 'extract failure');
      assert.equal(manager.executable('magnitude'), old);
      assert.equal(await readFile(join(root, 'profile', 'engines.json'), 'utf8'), before);
      assert.deepEqual(await readdir(join(root, 'profile', 'packages', 'magnitude')), []);
    }
    assert.ok(calls.every(call => call.options.windowsHide === true));
  });
}

// Run the real PowerShell planning block and probe, with a temporary manager
// wrapper that retains real inventory/option validation and mocks EXE execution.
const planner = String.raw`
$ErrorActionPreference='Stop'
$taskRoot=$env:BASALT_TEST_ROOT
$taskManifest=Get-Content -LiteralPath (Join-Path $taskRoot 'components.json') -Raw | ConvertFrom-Json
$taskIds=@($taskManifest.components | ForEach-Object {$_.id})
$taskInventory=@(@{id='qengine';installed=$true;path='unrelated-python.exe'})
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($env:BASALT_TEST_INSTALLER,[Text.Encoding]::UTF8),[ref]$tokens,[ref]$errors)
if($errors.Count){throw (($errors | ForEach-Object {$_.Message}) -join '; ')}
$ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in @('Under-Root','Invoke-Tool','Get-InstalledOnlineEngine')},$false) | ForEach-Object {Invoke-Expression $_.Extent.Text}
$planning=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.ForEachStatementAst] -and $node.Variable.VariablePath.UserPath -eq 'id' -and $node.Body.Extent.Text.Contains('$plan+=')},$true))
if($planning.Count -ne 1){throw 'Expected exactly one component planning loop'}
if($env:BASALT_TEST_RUN -eq '1') {
  $taskTools=Join-Path $taskRoot 'tools'
  $taskReport=@{components=@();success=$false;rebootRequired=$false}
  $script:taskStepIndex=0
  $PlanOnly=$false
  function Emit($Message,$State,$Id) {}
  function Write-SetupEvent($Value) {}
  function Get-BasaltToolInventory {param($InstallRoot,$OnlyIds)}
  function Save-BasaltToolInventory {param($InstallRoot,$Tools)}
  function Save-Report {
    if($env:BASALT_TEST_RACE_POINTER) {
      [IO.File]::WriteAllText((Join-Path $taskRoot 'engines\installed-components.json'),$env:BASALT_TEST_RACE_POINTER)
      $env:BASALT_TEST_RACE_POINTER=''
    }
    [IO.File]::WriteAllText((Join-Path $taskRoot 'report.json'),($taskReport | ConvertTo-Json -Depth 8))
  }
  $main=@($ast.EndBlock.Statements | Where-Object {$_ -is [Management.Automation.Language.TryStatementAst]})[-1]
  . ([scriptblock]::Create($main.Extent.Text))
  exit 0
}
$plan=@()
. ([scriptblock]::Create($planning[0].Extent.Text))
ConvertTo-Json -InputObject @($plan) -Depth 8 -Compress
`;
async function installerFixture(t) {
  const root = await temporary(t);
  await symlink(dirname(process.execPath), join(root, 'node'), 'junction');
  // Keep the current production validation, but resolve its application root
  // inside this fixture. A checkout's bundled Python must not mask a bad pack.
  for (const name of ['basalt-engines.mjs', 'basalt-optional-engines.mjs']) {
    const source = await readFile(join(project, 'host', 'server', name), 'utf8');
    const relocated = source.replace(/from '(\.\/[^']+)'/g, (match, specifier) => {
      if (specifier === './basalt-optional-engines.mjs') return match;
      return `from '${pathToFileURL(join(project, 'host', 'server', specifier)).href}'`;
    });
    await put(join(root, 'host', 'server', name === 'basalt-engines.mjs' ? 'basalt-engines.real.mjs' : name), relocated);
  }
  await put(join(root, 'host', 'server', 'basalt-engines.mjs'), `
import { readFileSync } from 'node:fs';
import { createEngineManager, verifyEngineOptions as verify } from './basalt-engines.real.mjs';
export { createEngineManager };
export const verifyEngineOptions = (id, program, config) => verify(id, program, config, async file => {
  if (readFileSync(file, 'utf8') === 'broken') throw Error('broken engine');
  return { stdout: '--ctx --host --port --model-id --kv-grow --kv-host-budget --model --metrics-port --served-name --max-ctx --vision --engine --config --parallel --offline --no-api-key --serve --max-context --kv', stderr: '' };
});
`);
  const invoke = async (env = {}) => execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(planner, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 30000,
    env: { ...process.env, BASALT_TEST_ROOT: root, BASALT_TEST_INSTALLER: join(project, 'scripts', 'Install-SelectedComponents.ps1'), ...env },
  });
  return { root, invoke, plan: async () => JSON.parse((await invoke()).stdout.trim()) };
}

test('engine-online skip-existing uses selected manager pointers and rejects unrelated EXEs or broken packages', { skip: process.platform !== 'win32' }, async t => {
  const { root, plan } = await installerFixture(t), components = [];
  for (const { id, program } of OPTIONAL_ENGINES.filter(def => def.program)) {
    components.push({ id, name: id, kind: 'engine-online', engine: id, target: `engines\\${id}`, downloadBytes: 42 });
    await put(join(root, 'engines', id, 'llama-server.exe'));
    await put(join(root, 'engines', id, program));
  }
  await put(join(root, 'components.json'), JSON.stringify({ components }));
  // No pointer: even an EXE with the correct basename is only a partial package.
  assert.ok((await plan()).every(row => row.action === 'download-install'));
  const pointers = {};
  for (const component of components) pointers[component.id] = join(root, 'engines', component.id, engineDefinition(component.id).program);
  await put(join(root, 'engines', 'installed-components.json'), JSON.stringify(pointers));
  // QEngine's selected python.exe alone still lacks the native package markers.
  let planned = await plan();
  assert.equal(planned.find(row => row.id === 'qengine').action, 'download-install');
  assert.equal(planned.find(row => row.id === 'polystrata').action, 'download-install');
  for (const id of ['amperite', 'basalt-ada', 'seppia', 'magnitude']) {
    assert.equal(planned.find(row => row.id === id).action, 'skip-existing', id);
    assert.equal(planned.find(row => row.id === id).path, pointers[id]);
    assert.equal(planned.find(row => row.id === id).downloadBytes, 0);
  }
  await put(join(root, 'engines', 'qengine', 'server', 'app.py'));
  await mkdir(join(root, 'engines', 'qengine', 'build'));
  for (const file of ['terminal/serve/server.py', 'terminal/tools/strata_tokenizer.py', 'terminal/requirements.txt']) {
    await put(join(root, 'engines', 'polystrata', 'support', file));
  }
  await mkdir(join(root, 'engines', 'polystrata', 'support', 'python-deps'));
  assert.equal((await plan()).find(row => row.id === 'polystrata').action, 'download-install', 'a private deps overlay cannot replace the required bundled interpreter');
  const python = await put(join(root, 'engines', 'strata', 'control', 'python', 'python.exe'));
  planned = await plan();
  for (const id of ['qengine', 'polystrata']) assert.equal(planned.find(row => row.id === id).action, 'skip-existing', id);
  await writeFile(python, 'broken');
  assert.equal((await plan()).find(row => row.id === 'polystrata').action, 'download-install', 'broken bundled Python must fail real option validation');
  await writeFile(python, 'fixture');
  await writeFile(pointers.qengine, 'broken');
  await writeFile(pointers.seppia, 'broken');
  await rm(pointers.magnitude);
  planned = await plan();
  for (const id of ['qengine', 'seppia', 'magnitude']) assert.equal(planned.find(row => row.id === id).action, 'download-install', id);
  // Settings can select a new path before installed-components is refreshed.
  const selected = await put(join(root, 'engines', '.managed', 'packages', 'seppia', 'selected', 'seppia.exe'));
  await put(join(root, 'engines', '.managed', 'engines.json'), JSON.stringify({ configs: { seppia: { executable: selected } } }));
  assert.equal((await plan()).find(row => row.id === 'seppia').path, selected);
});

for (const scenario of ['install', 'late-existing', 'broken-install']) {
  test(`engine-online installer rechecks and verifies selected pointers: ${scenario}`, { skip: process.platform !== 'win32' }, async t => {
    const { root, invoke } = await installerFixture(t);
    await put(join(root, 'components.json'), JSON.stringify({ components: [{ id: 'seppia', name: 'Seppia', kind: 'engine-online', engine: 'seppia', target: 'engines/.managed/packages/seppia', downloadBytes: 42 }] }));
    const selected = await put(join(root, 'engines', '.managed', 'packages', 'seppia', 'v1.2.3', 'seppia.exe'));
    const pointers = JSON.stringify({ seppia: selected });
    await put(join(root, 'host', 'server', 'install-optional-engine.mjs'), `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
writeFileSync(join(root, 'installer-ran'), 'yes');
writeFileSync(${JSON.stringify(selected)}, ${JSON.stringify(scenario === 'broken-install' ? 'broken' : 'fixture')});
writeFileSync(join(root, 'engines', 'installed-components.json'), ${JSON.stringify(pointers)});
console.log(JSON.stringify({ state: 'done', message: 'fixture installed', percent: 100 }));
`);
    const run = invoke({ BASALT_TEST_RUN: '1', BASALT_TEST_RACE_POINTER: scenario === 'late-existing' ? pointers : '' });
    if (scenario === 'broken-install') await assert.rejects(run);
    else await run;
    const report = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'));
    const component = report.components.find(row => row.id === 'seppia');
    if (scenario === 'broken-install') {
      assert.equal(component.status, 'failed');
      assert.equal(report.success, false);
      assert.deepEqual(JSON.parse(await readFile(join(root, 'engines', 'installed-components.json'), 'utf8')), {});
    } else {
      assert.equal(report.success, true);
      assert.equal(component.status, scenario === 'late-existing' ? 'skipped-existing' : 'installed');
      assert.equal(component.path, selected);
      assert.deepEqual(JSON.parse(await readFile(join(root, 'engines', 'installed-components.json'), 'utf8')), { seppia: selected });
    }
    if (scenario === 'late-existing') await assert.rejects(readFile(join(root, 'installer-ran')), { code: 'ENOENT' });
    else assert.equal(await readFile(join(root, 'installer-ran'), 'utf8'), 'yes');
  });
}
