"""Measure exactly the cache/debug exclusions used by the core NSIS recipe."""
import argparse
import json
import os
from pathlib import Path
import stat

EXCLUDED = {'__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.git'}
SUFFIXES = {'.pyc', '.pyo', '.pdb', '.obj'}


def measure(root):
    count = total = 0
    pending = [str(root)]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    if entry.name not in EXCLUDED and not (entry.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                        pending.append(entry.path)
                elif entry.is_file() and Path(entry.name).suffix.lower() not in SUFFIXES:
                    count += 1
                    total += entry.stat().st_size
    return {'files': count, 'bytes': total}


parser = argparse.ArgumentParser()
parser.add_argument('--stage', required=True)
parser.add_argument('--payload', required=True)
args = parser.parse_args()
parts = []
for part in ('host', 'node', 'harness', 'engines/basalt', 'engines/strata', 'engines/llama.cpp', 'engines/swiftfetch', 'engines/converters'):
    root = Path(args.payload if part in ('node', 'harness', 'engines/strata', 'engines/llama.cpp', 'engines/swiftfetch') else args.stage) / part
    parts.append({'path': part, 'source': str(root), **measure(root)})
top_bytes = sum(p.stat().st_size for p in Path(args.stage).iterdir() if p.is_file() and p.suffix != '.nsi')
top_bytes += sum(p.stat().st_size for p in (Path(args.stage) / 'engines').iterdir() if p.is_file())
print(json.dumps({'components': parts, 'rawBytes': top_bytes + sum(p['bytes'] for p in parts)}), flush=True)
