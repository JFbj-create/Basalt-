"""Build one <=900 MB EXE, with a pinned appended ZIP of compressed resources."""
import argparse, hashlib, json, pathlib, struct, zipfile
parser=argparse.ArgumentParser()
parser.add_argument('--stub',required=True)
parser.add_argument('--core',required=True)
parser.add_argument('--resources',required=True)
parser.add_argument('--output',required=True)
args=parser.parse_args()
root=pathlib.Path(args.resources);target=pathlib.Path(args.output)
for path in (root,target,pathlib.Path(args.core),pathlib.Path(args.stub)):
    if not path.resolve().is_relative_to(pathlib.Path('F:/balast').resolve()):
        raise SystemExit(f'Build inputs and outputs must be below F:/balast: {path}')
manifest=json.loads((root/'compact-components.json').read_text(encoding='utf-8-sig'))
OFFLINE_CHOICES={
    'python':dict(id='python',name='python-3.11.9-private.zip',embedded='python-3.11.9-private.zip',size=13176841,
                  sha256='ec19f9baa3c9b47a1d6b009adf9578ad8057bfee598b955477765a5b7c5e2c55'),
    'powerinfer':dict(id='powerinfer-windows',name='powerinfer-windows.zip',embedded='powerinfer-windows.zip',size=887754,
                      sha256='df26b38aa02a0e160a1f24bcb1017ddb93d7b0fb61760d81d071d1f5485b14dc')}
assets=list(manifest.get('requiredAssets', []))
for component in manifest['components']:
    embedded=[a for a in component['assets'] if 'embedded' in a]
    if component.get('defaultSelected'):
        raise SystemExit('Optional components must be unselected by default.')
    if embedded or component.get('bundled'):
        allowed=OFFLINE_CHOICES.get(component['id'])
        if not allowed or len(embedded)!=1 or len(component['assets'])!=1 or any(embedded[0].get(k)!=v for k,v in allowed.items()):
            raise SystemExit('Embedded optional asset is outside the exact id/hash/size whitelist.')
        assets.extend(embedded)
for asset in assets:
    name=asset.get('embedded', '')
    if not name or pathlib.PureWindowsPath(name).name != name:
        raise SystemExit(f'Invalid embedded asset name: {name!r}')
    source=root/name
    if not source.is_file() or source.stat().st_size != asset['size']:
        raise SystemExit(f'Missing or incorrect embedded asset size: {name}')
    with source.open('rb') as stream:
        digest=hashlib.sha256()
        for data in iter(lambda:stream.read(4*1024*1024),b''):digest.update(data)
    if digest.hexdigest().lower() != asset['sha256'].lower():
        raise SystemExit(f'Incorrect embedded asset SHA-256: {name}')
names={'compact-components.json','ToolInventory.psm1','Get-ToolInventory.ps1','Install-SelectedComponents.ps1','InstallerOperations.dll'}
names.update(asset['embedded'] for asset in assets)
for name in names:
    if not (root/name).is_file():raise SystemExit(f'Missing required installer file: {name}')
    if pathlib.Path(name).suffix.lower() in ('.ps1','.psm1'):
        data=(root/name).read_bytes()
        if not data.startswith(b'\xef\xbb\xbf'):
            raise SystemExit(f'Windows PowerShell runtime script requires UTF-8 BOM: {name}')
        data.decode('utf-8-sig',errors='strict')
payload=target.with_suffix('.build-payload.zip')
with zipfile.ZipFile(payload,'w',compression=zipfile.ZIP_STORED,allowZip64=False,strict_timestamps=False) as archive:
    archive.write(args.core,'core-setup.exe')
    for name in sorted(names):archive.write(root/name,name)
expected=pathlib.Path(args.stub).stat().st_size+payload.stat().st_size+8+hashlib.sha256().digest_size+len(b'BASALT044COMPACT')
if expected>900_000_000:
    payload.unlink()
    raise SystemExit(f'Build rejected: {expected:,} bytes exceeds the 900,000,000-byte limit.')
digest=hashlib.sha256()
temporary=target.with_suffix(target.suffix+'.tmp')
with temporary.open('wb') as output:
    with open(args.stub,'rb') as source:
        for data in iter(lambda:source.read(4*1024*1024),b''):output.write(data)
    offset=output.tell()
    with payload.open('rb') as source:
        for data in iter(lambda:source.read(4*1024*1024),b''):
            output.write(data);digest.update(data)
    output.write(struct.pack('<Q',offset));output.write(digest.digest());output.write(b'BASALT044COMPACT')
assert temporary.stat().st_size==expected and expected<=900_000_000
temporary.replace(target)
payload.unlink()
print(f'Built single EXE: {target.stat().st_size:,} bytes; limit 900,000,000 bytes.',flush=True)
