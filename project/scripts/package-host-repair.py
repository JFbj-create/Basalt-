"""Package a stable, successfully built host snapshot; never edit source manifests."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import zipfile


def build_path(value):
    result = Path(value).resolve()
    if not result.is_relative_to(Path('F:/balast').resolve()):
        raise SystemExit(f'Build output must be below F:/balast: {result}')
    return result


def fingerprint(paths):
    return {str(p): (p.stat().st_size, p.stat().st_mtime_ns) for p in paths}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--resources', required=True)
    parser.add_argument('--frontend-build-log', required=True,
                        help='Successful final Vite build log, newer than all host inputs.')
    parser.add_argument('--manifest', help='Input manifest; the output is written to resources only.')
    parser.add_argument('--check-only', action='store_true')
    parser.add_argument('--verify-existing', action='store_true')
    args = parser.parse_args()
    repo = Path(__file__).resolve().parent.parent
    host = repo / 'host'
    resources = build_path(args.resources)
    log = Path(args.frontend_build_log).resolve()
    if not log.is_file() or not re.search(r'\bbuilt in\s+[\d.]+\s*(?:ms|s)\b', log.read_text(encoding='utf-8-sig', errors='replace')):
        raise SystemExit('A successful final frontend build log is required; repair was not generated.')
    index = host / 'dist/index.html'
    if not index.is_file():
        raise SystemExit('Build host/dist before packaging the host repair.')
    inputs = [host / name for name in ('package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json', 'index.html')]
    inputs += [p for folder in ('src', 'server', 'public') for p in (host / folder).rglob('*') if p.is_file()]
    inputs = [p for p in inputs if p.is_file() and '__pycache__' not in p.parts and p.suffix != '.pyc']
    if max(p.stat().st_mtime_ns for p in inputs) > index.stat().st_mtime_ns or log.stat().st_mtime_ns < index.stat().st_mtime_ns:
        raise SystemExit('Host inputs are newer than dist or the final build log. Finish the main build first.')
    for name in ('icons/sprite.svg', 'brand/basalt-app.svg', 'brand/basalt-lockup-light.svg', 'brand/basalt-lockup-dark.svg'):
        asset = host / 'dist' / name
        source = host / 'public' / name
        if not source.is_file() or not asset.is_file() or asset.read_bytes() != source.read_bytes():
            raise SystemExit(f'Missing or stale application artwork: {name}')
    for link in re.findall(r'(?:src|href)=["\']([^"\']+)["\']', index.read_text(encoding='utf-8')):
        if link.startswith(('http:', 'https:', 'data:', '#')):
            continue
        local = (host / 'dist' / link.split('?', 1)[0].lstrip('/')).resolve()
        if not local.is_relative_to((host / 'dist').resolve()) or not local.is_file():
            raise SystemExit(f'Incomplete frontend output: {link}')
    sources = sorted(p for folder in ('server', 'dist') for p in (host / folder).rglob('*')
                     if p.is_file() and '__pycache__' not in p.parts and p.suffix != '.pyc')
    sources.append(host / 'package.json')
    before = fingerprint(list(dict.fromkeys(inputs + sources)))
    if args.verify_existing:
        with zipfile.ZipFile(resources / 'host-engine-ui-fix.zip') as archive:
            expected = {p.relative_to(host).as_posix(): p for p in sources}
            if set(archive.namelist()) != set(expected):
                raise SystemExit('Existing repair has a stale file list; regenerate after the final build.')
            for name, source in expected.items():
                if hashlib.sha256(archive.read(name)).digest() != hashlib.sha256(source.read_bytes()).digest():
                    raise SystemExit(f'Existing repair is stale: {name}')
    if args.check_only:
        print(json.dumps({'ready': True, 'files': len(sources), 'buildLog': str(log)}))
        return
    resources.mkdir(parents=True, exist_ok=True)
    target = resources / 'host-engine-ui-fix.zip'
    temporary = target.with_suffix('.zip.tmp')
    manifest_file = resources / 'compact-components.json'
    manifest_source = Path(args.manifest).resolve() if args.manifest else repo / 'compact-components.json'
    if manifest_file.resolve() == manifest_source.resolve():
        raise SystemExit('Use a separate manifest input; source manifests are never overwritten.')
    manifest = json.loads(manifest_source.read_text(encoding='utf-8-sig'))
    try:
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for source in sources:
                info = zipfile.ZipInfo(source.relative_to(host).as_posix(), (2026, 12, 20, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(info, source.read_bytes(), compresslevel=6)
        current = sorted(p for folder in ('server', 'dist') for p in (host / folder).rglob('*')
                         if p.is_file() and '__pycache__' not in p.parts and p.suffix != '.pyc') + [host / 'package.json']
        current_inputs = [p for folder in ('src', 'public') for p in (host / folder).rglob('*') if p.is_file()]
        if set(current) != set(sources) or set(current_inputs) != {p for p in inputs if any((host / folder) in p.parents for folder in ('src', 'public'))} or fingerprint(Path(p) for p in before) != before:
            raise SystemExit('Host changed during packaging. Finish edits and rebuild before retrying.')
        asset = dict(id='host-engine-ui-fix', name=target.name, embedded=target.name,
                     sha256=hashlib.sha256(temporary.read_bytes()).hexdigest(), size=temporary.stat().st_size,
                     target='host', requires='BasaltLauncher.exe')
        manifest['requiredAssets'] = [a for a in manifest.get('requiredAssets', []) if a['id'] != asset['id']] + [asset]
        manifest_temp = manifest_file.with_suffix('.json.tmp')
        manifest_temp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        os.replace(temporary, target)
        os.replace(manifest_temp, manifest_file)
        print(json.dumps(asset, ensure_ascii=False))
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
