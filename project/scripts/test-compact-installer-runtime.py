"""Exercise scripts extracted from the final EXE with Windows PowerShell 5.1.

Uses isolated, synthetic component payloads; never installs the real core,
downloads optional engines, changes installed-app registry entries, or restarts
the user's application. Run before publishing an installer.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import zipfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--installer', required=True, type=Path)
parser.add_argument('--output-directory', required=True, type=Path)
parser.add_argument('--report', required=True, type=Path)
args = parser.parse_args()
base = Path('F:/balast').resolve()
for path in (args.installer, args.output_directory, args.report):
    if not path.resolve().is_relative_to(base):
        parser.error(f'Regression inputs and outputs must stay below {base}: {path}')
args.output_directory.mkdir(parents=True, exist_ok=False)
args.report.parent.mkdir(parents=True, exist_ok=True)
magic = b'BASALT044COMPACT'
with args.installer.open('rb') as stream:
    stream.seek(-(8 + 32 + len(magic)), 2)
    footer = stream.read()
    assert footer[-len(magic):] == magic, 'Invalid installer footer'
    offset = struct.unpack('<Q', footer[:8])[0]
    assert 0 < offset < 10_000_000, 'Unexpected launcher length'
    stream.seek(0)
    stub = args.output_directory / 'launcher.exe'
    stub.write_bytes(stream.read(offset))
with zipfile.ZipFile(args.installer) as archive:
    for name in ('compact-components.json', 'ToolInventory.psm1',
                 'Get-ToolInventory.ps1', 'Install-SelectedComponents.ps1',
                 'InstallerOperations.dll'):
        (args.output_directory / name).write_bytes(archive.read(name))
    release_manifest = json.loads(archive.read('compact-components.json').decode('utf-8-sig'))
    desktop = next(a for a in release_manifest['requiredAssets'] if a['id'] == 'desktop-release-fix')
    import io
    with zipfile.ZipFile(io.BytesIO(archive.read(desktop['embedded']))) as overlay:
        (args.output_directory / 'release-launcher.exe').write_bytes(overlay.read('BasaltLauncher.exe'))
    lifecycle = next(a for a in release_manifest['requiredAssets'] if a['id'] == 'application-lifecycle')
    lifecycle_directory = args.output_directory / 'lifecycle-payload'
    with zipfile.ZipFile(io.BytesIO(archive.read(lifecycle['embedded']))) as overlay:
        expected = {'uninstall.exe', 'tools/lifecycle/BasaltMaintenance.exe', 'tools/lifecycle/BasaltMaintenance.exe.config', 'tools/lifecycle/NSIS-COPYING.txt'}
        assert set(overlay.namelist()) == expected, 'Unexpected lifecycle payload'
        overlay.extractall(lifecycle_directory)
harness = args.output_directory / 'Test-CompactInstallerRuntime.ps1'
harness.write_text(Path(__file__).with_name(harness.name).read_text(encoding='utf-8-sig'),
                   encoding='utf-8-sig')
powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
completed = subprocess.run([
    str(powershell), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', str(harness), '-ResourceDirectory', str(args.output_directory),
    '-StubFile', str(stub), '-ResultFile', str(args.report),
], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=300)
output = completed.stdout.decode('utf-8-sig', errors='replace')
(args.output_directory / 'regression.log').write_text(output, encoding='utf-8')
print(output, end='', flush=True)
if completed.returncode:
    raise SystemExit(f'Windows PowerShell runtime regression failed ({completed.returncode}).')
report = json.loads(args.report.read_text(encoding='utf-8-sig'))
assert report['passed'] and report['powershell'].startswith('5.1.'), report
lifecycle_harness = args.output_directory / 'Test-Lifecycle.ps1'
lifecycle_harness.write_text(Path(__file__).with_name(lifecycle_harness.name).read_text(encoding='utf-8-sig'), encoding='utf-8-sig')
lifecycle_report = args.output_directory / 'lifecycle-regression.json'
lifecycle_result = subprocess.run([
    str(powershell), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', str(lifecycle_harness), '-PayloadDirectory', str(lifecycle_directory),
    '-ResultFile', str(lifecycle_report),
], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180)
lifecycle_output = lifecycle_result.stdout.decode('utf-8-sig', errors='replace')
(args.output_directory / 'lifecycle-regression.log').write_text(lifecycle_output, encoding='utf-8')
print(lifecycle_output, end='', flush=True)
lifecycle_data = json.loads(lifecycle_report.read_text(encoding='utf-8-sig'))
report['tests'].extend(lifecycle_data['tests'])
report['lifecycle'] = lifecycle_data
report['passed'] = report['passed'] and lifecycle_result.returncode == 0 and lifecycle_data['passed']
args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
assert report['passed'], 'Packaged shortcut/uninstall regression failed.'
plan_root = args.output_directory / '发布包计划 0.2.46'
assert not plan_root.exists()
entry = subprocess.run([str(args.installer.resolve()), '--plan-json',
                        '--select=python,powerinfer', '/D=' + str(plan_root.resolve())],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
try:
    assert entry.returncode == 0, (entry.returncode, entry.stderr.decode('utf-8-sig', errors='replace'))
    plan = json.loads(entry.stdout.decode('utf-8-sig', errors='strict'))
    assert Path(plan['root']) == plan_root.resolve(), plan
    assert {item['id'] for item in plan['plan']} == {'python', 'powerinfer'}, plan
    assert not plan['networkRequired'] and not plan_root.exists(), plan
except Exception as error:
    report['passed'] = False
    report['tests'].append(dict(name='Final EXE entry point UTF-8 plan with no installation', passed=False, error=str(error)))
    args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    raise
report['tests'].append(dict(name='Final EXE entry point UTF-8 plan with no installation', passed=True))
print('PASS Final EXE entry point UTF-8 plan with no installation', flush=True)
report['installer'] = str(args.installer.resolve())
with args.installer.open('rb') as stream:
    report['installerSha256'] = hashlib.file_digest(stream, 'sha256').hexdigest()
args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')

