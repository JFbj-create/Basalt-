"""Stream a prepared private runtime tree and signed NSIS client into ZIP64."""
import argparse
import os
import pathlib
import zipfile

parser=argparse.ArgumentParser()
parser.add_argument('--payload',required=True)
parser.add_argument('--client',required=True)
parser.add_argument('--output',required=True)
args=parser.parse_args()
root=pathlib.Path(args.payload).resolve()
output=pathlib.Path(args.output).resolve()
if root==output or root in output.parents:
    raise SystemExit('Place the output outside the source payload directory.')
if os.name=='nt' and not str(root).startswith('\\\\?\\'):
    root=pathlib.Path('\\\\?\\'+str(root))
files=sorted(path for path in root.rglob('*') if path.is_file() and '__pycache__' not in path.parts and path.suffix.lower() not in ('.pyc','.pyo'))
if not files or not pathlib.Path(args.client).is_file():
    raise SystemExit('The payload or signed client installer is missing.')
with zipfile.ZipFile(output,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=1,allowZip64=True,strict_timestamps=False) as archive:
    archive.write(args.client,'base/Basalt-client-setup.exe',compress_type=zipfile.ZIP_STORED)
    for index,path in enumerate(files,1):
        if path.is_symlink():
            raise SystemExit(f'Payload links must be materialized first: {path}')
        archive.write(path,'app/'+path.relative_to(root).as_posix())
        if index%500==0:
            print(f'Packed {index}/{len(files)} files',flush=True)
print(f'Packed {len(files)} files into {output.stat().st_size} bytes',flush=True)
