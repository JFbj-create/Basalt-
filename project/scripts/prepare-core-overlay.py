"""Record a frozen core and prepare verified, small final installation overlays."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import zipfile


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for data in iter(lambda: stream.read(4 * 1024 * 1024), b''):
            result.update(data)
    return result.hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def write(path, value):
    path = Path(path)
    if not path.resolve().is_relative_to(Path('F:/balast').resolve()):
        raise SystemExit('Build artifacts must stay below F:/balast.')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def asset_zip(resources, name, files, target):
    path = resources / (name + '.zip')
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for member, data in files.items():
            info = zipfile.ZipInfo(member, (2026, 12, 20, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    return dict(id=name, name=path.name, embedded=path.name, size=path.stat().st_size,
                sha256=digest(path), target=target, requires='BasaltLauncher.exe')


def snapshot(args):
    core = Path(args.core)
    composition = read(args.composition)
    stage = Path(composition['stage'])
    runtime = stage / 'engines/basalt'
    recipe = (stage / 'core-installer.nsi').read_text(encoding='utf-8-sig')
    home_rewrite = 'FileWrite $0 "home = $INSTDIR\\engines\\basalt\\python$\\r$\\n"'
    if home_rewrite not in recipe:
        raise SystemExit('Core NSIS recipe does not relocate the private Python home.')
    receipt = read(runtime / 'build-origin-receipt.json')
    for field, member in [('sha256', 'bin/basalt.exe'), ('upstreamSha256', 'bin/basalt-upstream.exe')]:
        if digest(runtime / member) != receipt[field]:
            raise SystemExit(f'Core runtime receipt mismatch: {member}')
    if receipt['cudaArchitectures'] != ['120']:
        raise SystemExit('Revalidate the native candidate architecture before packaging.')
    host_files = {p.relative_to(stage / 'host').as_posix(): dict(size=p.stat().st_size, sha256=digest(p))
                  for p in sorted((stage / 'host').rglob('*')) if p.is_file()}
    launchers = {}
    for source, target in [('venvlauncher.exe', 'python.exe'), ('venvwlauncher.exe', 'pythonw.exe')]:
        path = runtime / 'python/Lib/venv/scripts/nt' / source
        launchers[target] = dict(source=str(path), sha256=digest(path), size=path.stat().st_size)
    value = dict(schema=1, final=False, core=dict(file=str(core), size=core.stat().st_size, sha256=digest(core)),
                 compositionFile=str(Path(args.composition)), runtimeReceipt=receipt, hostFiles=host_files,
                 portableLaunchers=launchers, requiresPythonLauncherOverlay=True,
                 corePythonLauncherSha256=digest(runtime / '.venv/Scripts/python.exe'),
                 installerRewritesPythonHome=True, nsisRecipeSha256=digest(stage / 'core-installer.nsi'),
                 requiredInstallerFixes=['portable CPython venv launchers', 'uninstaller command quoting'],
                 hostStatus='Frozen preview snapshot; the final host is supplied by the required overlay.')
    write(args.output, value)
    print(json.dumps(dict(snapshot=str(args.output), core=value['core'], hostFiles=len(host_files))))


def overlay(args):
    core = Path(args.core)
    snapshot_data = read(args.snapshot)
    expected = snapshot_data['core']
    if core.stat().st_size != expected['size'] or digest(core) != expected['sha256']:
        raise SystemExit('Core differs from the recorded preview snapshot.')
    resources = Path(args.resources).resolve()
    if not resources.is_relative_to(Path('F:/balast').resolve()):
        raise SystemExit('Overlay resources must stay below F:/balast.')
    manifest_file = resources / 'compact-components.json'
    manifest = read(manifest_file)
    repair = next(a for a in manifest['requiredAssets'] if a['id'] == 'host-engine-ui-fix')
    repair_path = resources / repair['embedded']
    if repair_path.stat().st_size != repair['size'] or digest(repair_path) != repair['sha256']:
        raise SystemExit('Final host repair size/hash mismatch.')
    with zipfile.ZipFile(repair_path) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or any(PurePosixPath(n).is_absolute() or '..' in PurePosixPath(n).parts or '\\' in n for n in names):
            raise SystemExit('Unsafe or duplicate host repair member.')
        if 'package.json' not in names or 'dist/index.html' not in names or not any(n.startswith('server/') for n in names):
            raise SystemExit('The final overlay must contain complete server/dist/package.json.')
        final_host = {n: dict(size=archive.getinfo(n).file_size, sha256=hashlib.sha256(archive.read(n)).hexdigest()) for n in names}
    # Removed hashed Vite assets or server modules must not survive the snapshot.
    removals = sorted(set(snapshot_data['hostFiles']) - set(final_host))
    if any(not (name.startswith('dist/') or name.startswith('server/')) for name in removals):
        raise SystemExit('Unexpected removed core host root file.')
    manifest['coreHostRemovals'] = ['host/' + name for name in removals]
    # Ensure no earlier small host fix can overwrite the final full host overlay.
    manifest['requiredAssets'] = [a for a in manifest['requiredAssets'] if a['id'] not in
                                  ('host-engine-ui-fix', 'basalt-python-portability-fix', 'installation-composition', 'desktop-release-fix')]
    manifest['requiredAssets'].append(repair)
    launchers = {}
    for name, details in snapshot_data['portableLaunchers'].items():
        source = Path(details['source'])
        if digest(source) != details['sha256']:
            raise SystemExit('Portable CPython launcher changed since the core snapshot.')
        launchers[name] = source.read_bytes()
    python_asset = asset_zip(resources, 'basalt-python-portability-fix', launchers, 'engines/basalt/.venv/Scripts')
    manifest['requiredAssets'].append(python_asset)
    # The dependency core is immutable. Supply the actual release launcher,
    # including its embedded application version, through a verified overlay.
    launcher = Path(args.launcher).resolve()
    if not launcher.is_file() or not launcher.is_relative_to(Path('F:/balast').resolve()):
        raise SystemExit('A freshly built F:/balast desktop launcher is required.')
    desktop_asset = asset_zip(resources, 'desktop-release-fix',
                              {'BasaltLauncher.exe': launcher.read_bytes()}, '.')
    manifest['requiredAssets'].append(desktop_asset)
    # A frozen core must never bring back an older downloader after a client fix.
    transfer_root = Path(__file__).resolve().parent.parent / 'engines/swiftfetch'
    transfer_manifest = read(transfer_root / 'BUILD.json')
    if digest(transfer_root / 'swiftfetch.exe') != transfer_manifest['binarySHA256']:
        raise SystemExit('Download engine does not match its pinned build manifest.')
    transfer_asset = asset_zip(resources, 'download-engine-release-fix',
        {name: (transfer_root / name).read_bytes() for name in ('swiftfetch.exe', 'BUILD.json')}, 'engines/swiftfetch')
    manifest['requiredAssets'] = [a for a in manifest['requiredAssets'] if a['id'] != transfer_asset['id']] + [transfer_asset]
    value = dict(schema=1, core=expected, coreHostStatus=snapshot_data['hostStatus'],
                 runtimeReceipt=snapshot_data['runtimeReceipt'], finalHostOverlay=repair,
                 corePythonLauncherStatus='The core contains uv launchers; the required overlay replaces both with matching relocatable CPython launchers.',
                 installerRewritesPythonHome=snapshot_data.get('installerRewritesPythonHome'),
                 requiredInstallerFixes=snapshot_data.get('requiredInstallerFixes'),
                 finalHostFiles=final_host, removedCoreHostFiles=removals, pythonLauncherOverlay=python_asset,
                 releaseVersion=manifest['version'], desktopLauncherOverlay=desktop_asset, downloadEngineOverlay=transfer_asset,
                 desktopLauncher=dict(file=str(launcher), sha256=digest(launcher)),
                 frontendBuildLog=dict(file=str(Path(args.frontend_build_log)), sha256=digest(Path(args.frontend_build_log))),
                 installOrder=['core', 'remove obsolete core host files', 'required overlays including complete final host', 'selected optional installations'])
    receipt_asset = asset_zip(resources, 'installation-composition',
                              {'installation-composition.json': (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')},
                              'build-receipts')
    manifest['requiredAssets'].append(receipt_asset)
    write(manifest_file, manifest)
    write(args.output, value)
    print(json.dumps(dict(coreBytes=expected['size'], overlayBytes=sum(a['size'] for a in manifest['requiredAssets']),
                          finalHostFiles=len(final_host), removedCoreHostFiles=len(removals))))


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    command = commands.add_parser('snapshot')
    command.add_argument('--core', required=True)
    command.add_argument('--composition', required=True)
    command.add_argument('--output', required=True)
    command.set_defaults(run=snapshot)
    command = commands.add_parser('overlay')
    command.add_argument('--core', required=True)
    command.add_argument('--snapshot', required=True)
    command.add_argument('--resources', required=True)
    command.add_argument('--frontend-build-log', required=True)
    command.add_argument('--launcher', required=True)
    command.add_argument('--output', required=True)
    command.set_defaults(run=overlay)
    args = parser.parse_args()
    args.run(args)


if __name__ == '__main__':
    main()
