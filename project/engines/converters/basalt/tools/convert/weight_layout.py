"""Lossless, architecture-independent storage passes for indexed model weights.

Native quantized tensors remain in gguf. Only tensors actually materialized in
the dense pool lose their redundant gguf copy; no weights are requantized.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
from model_file import ModelFile, TENSOR_ALIGN
import model_sections as S


def pooled_names(index: bytes) -> set[str]:
    rows = [line.split() for line in index.decode('utf8').splitlines()
            if line.strip() and not line.startswith('#')]
    if any(len(row) != 19 for row in rows):
        raise S.ConvertError('dense.index 的版本或行结构不支持无损布局优化')
    return {row[0] for row in rows if int(row[4]) > 0}


def compact_tensors(tensors, index: bytes):
    pooled = pooled_names(index)
    removed = [t for t in tensors if t[0] in pooled]
    return [t for t in tensors if t[0] not in pooled], {
        'version': 1, 'pass': 'dense-single-copy', 'numeric_change': False,
        'removed_tensors': len(removed), 'removed_payload_bytes': sum(t[3] for t in removed),
        'preserved': ['native_quantization', 'experts', 'mtp', 'ple', 'vision', 'tokenizer'],
    }


def repack(source, output):
    """Compact an existing indexed pack into a new atomic output, preserving all side sections."""
    source, output = Path(source), Path(output)
    if source.resolve() == output.resolve() or output.exists():
        raise S.ConvertError('优化输出必须是新文件，原模型会保留')
    base = ModelFile(str(source))
    for name in ('meta', 'dense.index', 'gguf'):
        print(f'checking source section: {name}', flush=True)
        if not base.verify(name):
            raise S.ConvertError(f'原模型分区校验失败：{name}')
    meta = json.loads(base.read('meta'))
    pooled = pooled_names(base.read('dense.index'))
    tensors = meta['tensors']
    removed = {n for n, e in tensors.items() if n in pooled and e.get('section', 'gguf') == 'gguf'}
    keep = sorted((n for n, e in tensors.items() if n not in removed and e.get('section', 'gguf') == 'gguf'),
                  key=lambda n: tensors[n]['offset'])
    g_path, g_off, g_size = base.at('gguf')
    for n in keep:
        e = tensors[n]
        if e['offset'] < 0 or e['bytes'] < 0 or e['offset'] + e['bytes'] > g_size:
            raise S.ConvertError(f'权重索引越界：{n}')
    partial, writer = S.stage_pack(output)
    try:
        for name in base.names():
            if name == 'meta':
                continue
            print(f'writing weight section: {name}', flush=True)
            if name == 'gguf':
                offsets = writer.add_parts(name, [(g_path, g_off + tensors[n]['offset'], tensors[n]['bytes']) for n in keep], TENSOR_ALIGN)
                for n, off in zip(keep, offsets):
                    tensors[n]['offset'] = off
            else:
                writer.add_file(name, *base.at(name))
                if writer.entries[-1][3] != base.sections[name][2]:
                    raise S.ConvertError(f'原分区损坏：{name}')
        saved = sum(tensors[n]['bytes'] for n in removed)
        for n in removed:
            del tensors[n]
        meta['weight_layout'] = {'version': 1, 'pass': 'dense-single-copy', 'numeric_change': False,
                                 'removed_tensors': len(removed), 'removed_payload_bytes': saved}
        writer.add_bytes('meta', json.dumps(meta, ensure_ascii=False, separators=(',', ':')).encode('utf8'))
        writer.close()
        S.publish_pack(partial, output, False)
        return meta['weight_layout']
    except BaseException:
        writer.f.close()
        partial.unlink(missing_ok=True)
        raise


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='无损优化已转换模型的权重布局，保留原文件')
    parser.add_argument('--source', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    print(json.dumps(repack(args.source, args.out), ensure_ascii=False))
