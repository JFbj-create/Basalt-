"""Explicit GGUF companions for Qwen4 packs; never mistake a copied file for an embedded section.

The next-n mapping follows the local qwen4_mtp_rt.py converter. Basalt's
Q2_0 expert layout and numeric codecs are provided by model_sections itself.
All reads are bounded to one dense matrix or one expert, not the full model.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from contextlib import nullcontext
from pathlib import Path

import numpy as np
import hc8 as H
import model_sections as S
from gguf_reader import GGUFFile
from quant_codecs import q2_0, q8_0

TABLE = "per_layer_token_embd.weight"


def add_ple(model, path):
    if not path:
        return
    kv = model.files[0].metadata
    if kv.get("general.architecture") != "qwen4exp":
        raise S.ConvertError("独立 PLE 嵌入目前需要 qwen4exp 架构")
    if TABLE in model.where:
        raise S.ConvertError("主模型已有 PLE 表，不能用独立附件覆盖")
    path = Path(path)
    g = GGUFFile(path)
    tables = [t for t in g.tensors if t.name == TABLE]
    if len(g.tensors) != 1 or len(tables) != 1:
        raise S.ConvertError("PLE 附件必须仅包含 per_layer_token_embd.weight 表")
    t = tables[0]
    vocab = kv.get("qwen4exp.ple.head_vocab_sizes", [])
    offsets = kv.get("qwen4exp.ple.head_offsets", [])
    if not vocab or len(vocab) != len(offsets) or any(o != sum(vocab[:i]) for i, o in enumerate(offsets)):
        raise S.ConvertError("主模型缺少完整的 PLE 哈希词表配置，无法安全嵌入附件")
    # The final table row count may be rounded up by the source converter.
    rows = sum(vocab)
    layers = kv.get('qwen4exp.ple.layers', [])
    widths = {model.where[f'blk.{layer}.ple_key.weight'][1].shape[0] // len(vocab)
              for layer in layers if f'blk.{layer}.ple_key.weight' in model.where}
    if len(t.shape) != 2 or len(widths) != 1 or t.shape[0] not in widths or not rows <= t.shape[1] <= ((rows + 511) // 512) * 512:
        raise S.ConvertError(f"PLE 表维度 {t.shape} 与主模型哈希词表不匹配")
    n = t.expected_bytes()
    if n is None or g.data_start + t.offset + n > path.stat().st_size:
        raise S.ConvertError("PLE 附件不完整或精度暂不支持")
    # Only the main model supplies metadata/tokenizer; the companion supplies
    # exactly one tensor and cannot override its name, context or architecture.
    g.metadata.clear()
    model.files.append(g)
    model.paths.append(path)
    model.sizes.append(path.stat().st_size)
    model.where[TABLE] = (g, t, path)


class GgufMtp:
    tuned = None
    tuned_sha256 = None

    def __init__(self, path, main_kv):
        self.path = Path(path)
        self.g = GGUFFile(self.path)
        kv = self.g.metadata
        if main_kv.get("general.architecture") != "qwen4exp" or kv.get("general.architecture") != "qwen4exp":
            raise S.ConvertError("此 MTP GGUF 嵌入路径仅支持 qwen4exp")
        p = "qwen4exp."
        k, n = int(kv.get(p + "nextn_predict_layers", 0)), int(kv.get(p + "block_count", 0))
        main_layers = int(main_kv.get(p + "block_count", 0)) - int(main_kv.get(p + "nextn_predict_layers", 0))
        if k != 1 or n - k != main_layers:
            raise S.ConvertError("MTP 草稿层数量或层编号与主模型不匹配")
        keys = ["embedding_length", "expert_count", "expert_feed_forward_length", "hyper_connection.count",
                "hyper_connection.low_rank", "attention.head_count", "attention.head_count_kv", "attention.key_length",
                "attention.layer_norm_rms_epsilon", "rope.freq_base"]
        for key in keys:
            source, target = kv.get(p + key), main_kv.get(p + key)
            same = math.isclose(source, target, rel_tol=1e-6) if key in ['attention.layer_norm_rms_epsilon', 'rope.freq_base'] and isinstance(source, (int, float)) and isinstance(target, (int, float)) else source == target
            if not same:
                raise S.ConvertError(f"MTP 与主模型的 {key} 不匹配")
        tokens, draft_tokens = main_kv.get("tokenizer.ggml.tokens"), kv.get("tokenizer.ggml.tokens")
        if not tokens or not draft_tokens or tokens != draft_tokens:
            raise S.ConvertError("MTP 与主模型词表不匹配，不能嵌入")
        self.h = int(kv[p + "embedding_length"])
        self.ff = int(kv[p + "expert_feed_forward_length"])
        self.ne = int(kv[p + "expert_count"])
        self.hc = int(kv[p + "hyper_connection.count"])
        self.lr = int(kv[p + "hyper_connection.low_rank"])
        self.nh = int(kv[p + "attention.head_count"])
        self.nkv = int(kv[p + "attention.head_count_kv"])
        self.hd = int(kv[p + "attention.key_length"])
        self.shared = int(kv.get(p + "expert_shared_feed_forward_length") or self.ff)
        if min(self.h, self.ff, self.ne, self.hc, self.lr, self.nh, self.nkv, self.hd) < 1 or self.h % 64 or self.ff % 64:
            raise S.ConvertError("MTP 维度不满足 Basalt Q2_0 草稿层要求")
        self.prefix = f"blk.{n - k}."
        self.tensors = {t.name: t for t in self.g.tensors}
        self.dense_lines = []
        # Validate every required tensor, its byte range and encoding before any
        # large conversion starts. Dense values are not read by this pass.
        self.dense_specs = list(self.specs())
        for _, _, suffix, shape, _ in self.dense_specs:
            self.require(suffix, shape)
        for suffix, shape in [("ffn_gate_exps.weight", [self.h, self.ff, self.ne]),
                              ("ffn_up_exps.weight", [self.h, self.ff, self.ne]),
                              ("ffn_down_exps.weight", [self.ff, self.h, self.ne])]:
            self.require(suffix, shape)

    def require(self, suffix, shape):
        t = self.tensors.get(self.prefix + suffix)
        if t is None or t.shape != shape:
            raise S.ConvertError(f"MTP 缺失或维度不匹配：{self.prefix}{suffix}，应为 {shape}")
        n = t.expected_bytes()
        if n is None or self.g.data_start + t.offset + n > self.path.stat().st_size:
            raise S.ConvertError(f"MTP 张量不完整：{t.name}")
        if t.type_name not in ("F32", "F16", "BF16") and t.type_name not in S.ggufq.GGMLQuantizationType.__members__:
            raise S.ConvertError(f"MTP 张量精度暂不支持：{t.type_name}")
        return t

    def specs(self):
        n, hc, lr, ff = self.h, self.hc * self.h, self.lr, self.shared
        def row(dst, kind, src, shape, sl=None):
            return dst, kind, src, shape, sl
        yield row("pre_fc_norm_embedding.weight", "f32", "nextn.enorm.weight", [n])
        yield row("pre_fc_norm_hidden.weight", "f32", "nextn.hnorm.weight", [hc])
        yield row("fc_embedding.weight", "q8_0", "nextn.eh_proj.weight", [2 * n, n], (1, 0, n))
        yield row("fc_hidden.weight", "q8_0", "nextn.eh_proj.weight", [2 * n, n], (1, n, 2 * n))
        for dst, src in [("attn_hyper_connection", "hc_attn"), ("mlp_hyper_connection", "hc_ffn")]:
            yield row(f"{dst}.hc_norm.weight", "f32", f"{src}_norm.weight", [hc])
            if self.prefix + src + "_down_inject.weight" in self.tensors:
                yield row(f"{dst}.input_mix_weight_down.weight", "bf16", f"{src}_down_inject.weight", [hc, lr + self.hc], (0, 0, lr))
                yield row(f"{dst}.block_inject_weight.weight", "bf16", f"{src}_down_inject.weight", [hc, lr + self.hc], (0, lr, lr + self.hc))
            else:
                yield row(f"{dst}.input_mix_weight_down.weight", "bf16", f"{src}_down.weight", [hc, lr])
                yield row(f"{dst}.block_inject_weight.weight", "bf16", f"{src}_inject.weight", [hc, self.hc])
            yield row(f"{dst}.input_mix_weight_up.weight", "bf16", f"{src}_up.weight", [lr, hc])
        for dst, src, shape in [
            ("q_proj", "attn_q", [n, self.nh * 2 * self.hd]),
            ("k_proj", "attn_k", [n, self.nkv * self.hd]),
            ("v_proj", "attn_v", [n, self.nkv * self.hd]),
            ("o_proj", "attn_output", [self.nh * self.hd, n])]:
            yield row(f"self_attn.{dst}.weight", "q8_0", src + ".weight", shape)
        for a in ("q", "k"):
            yield row(f"self_attn.{a}_norm.weight", "f32", f"attn_{a}_norm.weight", [self.hd])
        indexer = ['k_proj', 'q_proj', 'k_norm', 'q_norm']
        if any(self.prefix + f'indexer.{part}.weight' in self.tensors for part in indexer):
            dim = int(self.g.metadata.get('qwen4exp.attention.indexer.key_length', 0))
            heads = int(self.g.metadata.get('qwen4exp.attention.indexer.head_count', 0))
            if dim < 1 or heads < 1:
                raise S.ConvertError('MTP 索引注意力缺少维度配置')
            for dst, shape, kind in [('k_proj',[n,dim],'bf16'),('q_proj',[n,dim * heads],'bf16'),
                                     ('k_norm',[dim],'f32'),('q_norm',[dim],'f32')]:
                yield row(f'self_attn.indexer.{dst}.weight', kind, f'indexer.{dst}.weight', shape)
        yield row("mlp.gate.weight", "bf16", "ffn_gate_inp.weight", [n, self.ne])
        yield row("mlp.shared_expert_gate.weight", "bf16", "ffn_gate_inp_shexp.weight", [n])
        for dst, src, shape in [("gate_proj", "gate", [n, ff]), ("up_proj", "up", [n, ff]), ("down_proj", "down", [ff, n])]:
            yield row(f"mlp.shared_expert.{dst}.weight", "q8_0", f"ffn_{src}_shexp.weight", shape)
        yield row("hyper_connection_mixer.hc_norm.weight", "f32", "nextn.hc_head_norm.weight", [hc])
        yield row("hyper_connection_mixer.input_mix_weight_down.weight", "bf16", "nextn.hc_head_down.weight", [hc, lr])
        yield row("hyper_connection_mixer.input_mix_weight_up.weight", "bf16", "nextn.hc_head_up.weight", [lr, hc])

    def values(self, tensor, expert=None, reader=None):
        n = tensor.expected_bytes()
        if expert is not None:
            n //= self.ne
        with (open(self.path, "rb", buffering=0) if reader is None else nullcontext(reader)) as f:
            f.seek(self.g.data_start + tensor.offset + (expert * n if expert is not None else 0))
            raw = f.read(n)
        if len(raw) != n:
            raise S.ConvertError(f"MTP 源文件读取不完整：{tensor.name}")
        values = S._dequantize(np.frombuffer(raw, dtype=np.uint8), tensor.type_name)
        if not np.isfinite(values).all():
            raise S.ConvertError(f"MTP 张量包含无效数值：{tensor.name}")
        shape = tensor.shape[:-1] if expert is not None else tensor.shape
        return values.reshape(tuple(reversed(shape)))

    def dense_chunks(self):
        with open(self.path, "rb", buffering=0) as reader:
            self.dense_lines = []
            off = 0
            previous, cached = None, None
            for name, kind, suffix, shape, sl in self.dense_specs:
                if suffix != previous:
                    cached = self.values(self.require(suffix, shape), reader=reader)
                    previous = suffix
                values = cached
                if sl:
                    axis, start, stop = sl
                    values = values[start:stop, :] if axis == 0 else values[:, start:stop]
                values = np.ascontiguousarray(values).reshape(-1, values.shape[-1])
                rows, cols = values.shape
                if kind == "q8_0":
                    raw = q8_0(values)
                elif kind == "f32":
                    raw = values.astype("<f4").tobytes()  # GGUF norms already include +1
                else:
                    raw = S.ggufq.quantize(values, S.ggufq.GGMLQuantizationType.BF16).tobytes()
                pad = (-off) % 256
                if pad:
                    yield b"\0" * pad
                    off += pad
                yield raw
                self.dense_lines.append(f"{name} {kind} {rows} {cols} {off} {len(raw)}")
                off += len(raw)

    def dense_index(self):
        return ("\n".join(self.dense_lines) + "\n").encode()

    @property
    def expert_bytes(self):
        return self.ne * 3 * (self.h * self.ff * 18 // 64)

    def expert_chunks(self, pool=None, depth=16):
        # A single expert bounds peak memory; the caller's multiprocessing pool
        # is deliberately unused, avoiding a second full mmap per worker.
        tensors = [self.tensors[self.prefix + f"ffn_{role}_exps.weight"] for role in ("gate", "up", "down")]
        with open(self.path, "rb", buffering=0) as reader:
            for e in range(self.ne):
                gate, up, down = [self.values(t, e, reader=reader) for t in tensors]
                gu = q2_0(np.concatenate((gate, up))).reshape(2 * self.ff, self.h // 64, 18)
                dn = q2_0(down).reshape(self.h, self.ff // 64, 18)
                yield S.mtp_blob(gu, dn)

    def source_sha256(self):
        h = hashlib.sha256()
        with open(self.path, "rb") as f:
            for chunk in iter(lambda: f.read(16 << 20), b""):
                h.update(chunk)
        return h.hexdigest()


def _mtp_hc8(m, dense_path=None, index=None):
    """Use the same HC quantizer and names that the native MTP loader requires."""
    index = m.read('mtp/dense.index') if index is None else index
    def read(name, off, size):
        if dense_path is None:
            file, base, length = m.at(name)
        else:
            file, base, length = str(dense_path), 0, Path(dense_path).stat().st_size
        if off < 0 or size < 0 or off + size > length:
            raise S.ConvertError('MTP HC8 索引超出权重范围')
        with open(file, 'rb') as f:
            f.seek(base + off)
            data = f.read(size)
        if len(data) != size:
            raise S.ConvertError('MTP HC8 权重读取不完整')
        return data
    return H.read_table(H.section(read, b'', index))


def verify_mtp_hc8(pack):
    from model_file import ModelFile
    m = ModelFile(str(pack))
    expected = _mtp_hc8(m)
    if not expected or 'hc8' not in m.sections or not m.verify('hc8'):
        raise S.ConvertError('MTP 缺少完整 HC8 权重副本，请修复后再加载')
    actual = H.read_table(m.read('hc8'))
    for name, copy in expected.items():
        if actual.get(name) != copy:
            raise S.ConvertError(f'MTP HC8 权重副本缺失或不匹配：{name}')
    return len(expected)


def _merged_mtp_hc8(m, dense_path=None, index=None):
    copies = {}
    if 'hc8' in m.sections:
        if not m.verify('hc8'):
            raise S.ConvertError('原 HC8 分区校验失败，已取消修复')
        copies = H.read_table(m.read('hc8'))
    # Preserve existing main-model copies, including --one-copy packs whose
    # original BF16 hyper-connection tensors are no longer in dense.
    copies = {name: copy for name, copy in copies.items() if not name.startswith('mtp.')}
    copies.update(_mtp_hc8(m, dense_path, index))
    return H.table([(name, r, c, blob) for name, (r, c, _srow, blob) in copies.items()])


def repair_mtp_hc8(pack, undo_dir, before_commit=None):
    """Repair an older attached drafter without recoding its main/PLE weights."""
    from model_file import ModelFile, append_section, undo_append
    m = ModelFile(str(pack), one_file=True)
    for name in ('meta', 'mtp/dense', 'mtp/dense.index', 'mtp/experts'):
        if name not in m.sections or not m.verify(name):
            raise S.ConvertError(f'MTP 分区缺失或校验失败：{name}')
    data = _merged_mtp_hc8(m)
    with tempfile.TemporaryDirectory(prefix='hc8-stage-', dir=Path(undo_dir).parent) as tmp:
        out = Path(tmp) / 'hc8'
        out.write_bytes(data)
        if before_commit:
            before_commit()
        current = ModelFile(str(pack))
        if current.sections != m.sections or current.total_bytes != m.total_bytes:
            raise S.ConvertError('目标模型发生变化，已取消修复')
        append_section(str(pack), 'hc8', str(out), m.read('meta'), str(undo_dir), replace='hc8' in m.sections)
        try:
            count = verify_mtp_hc8(pack)
            current = ModelFile(str(pack))
            if any(current.sections.get(n) != v for n, v in m.sections.items() if n not in ('hc8', 'meta')):
                raise S.ConvertError('原模型分区意外发生变化')
        except BaseException:
            undo_append(str(pack), str(undo_dir))
            raise
    print(f'MTP HC8: {count} copies repaired and verified; undo: {undo_dir}', flush=True)
    return count


def verify_mtp(pack, path, kv):
    from model_file import ModelFile
    mtp, m = GgufMtp(path, kv), ModelFile(pack)
    # Recompute transformed sections from the source, not just header hashes.
    for name, chunks in [("mtp/dense", mtp.dense_chunks()), ("mtp/experts", mtp.expert_chunks())]:
        h, size = hashlib.sha256(), 0
        for b in chunks:
            h.update(b)
            size += len(b)
        if name not in m.sections or m.section(name)[1] != size or m.sections[name][2] != h.digest():
            raise S.ConvertError(f"MTP 源权重比对失败：{name}")
    if m.read("mtp/dense.index") != mtp.dense_index():
        raise S.ConvertError("MTP 索引与源权重不一致")
    verify_mtp_hc8(pack)
    print("MTP: dense / dense.index / experts / hc8 source comparison OK", flush=True)


def attach_mtp(pack, path, undo_dir, before_commit=None):
    """Append the drafter and update its HC8 copies using reversible writes.

    Caller must hold the application's model-file lease. Each committed append
    has its own undo record; on an error all committed appends are undone in
    reverse order. Existing weights, including PLE, never move or get recoded.
    """
    from model_file import ModelFile, append_section, undo_append
    pack, undo = Path(pack), Path(undo_dir)
    original = ModelFile(str(pack))
    if len(original.parts) != 1 or any(n.startswith('mtp/') for n in original.names()):
        raise S.ConvertError('请选择尚未嵌入 MTP 的单文件 Basalt 模型')
    meta = json.loads(original.read('meta'))
    mtp = GgufMtp(path, meta['gguf_kv'])
    source_stat = mtp.path.stat()
    undo.mkdir(parents=False, exist_ok=False)
    journal = {'pack':str(pack), 'source':str(path), 'state':'preparing', 'committed':[]}
    def record():
        target = undo / 'transaction.json'
        pending = undo / 'transaction.json.tmp'
        pending.write_text(json.dumps(journal, indent=2), encoding='utf8')
        os.replace(pending, target)
    record()
    try:
        with tempfile.TemporaryDirectory(prefix='mtp-stage-', dir=undo) as tmp:
            pieces = []
            for name, chunks in [('dense', mtp.dense_chunks()), ('dense.index', None), ('experts', mtp.expert_chunks())]:
                out = Path(tmp) / name
                with open(out, 'wb') as f:
                    for b in chunks if chunks is not None else [mtp.dense_index()]:
                        f.write(b)
                pieces.append((f'mtp/{name}', out))
                print(f'MTP staged: {name} {out.stat().st_size} bytes', flush=True)
            hc8_file = Path(tmp) / 'hc8'
            hc8_file.write_bytes(_merged_mtp_hc8(original, Path(tmp) / 'dense', mtp.dense_index()))
            pieces.append(('hc8', hc8_file))
            meta['mtp'] = {'source_sha256':mtp.source_sha256(), 'source_format':'gguf-nextn',
                           'expert_format':'q2_0', 'draft_vocab':False, 'dense':{'tuning':None}}
            meta.setdefault('sources', []).append({'file':str(path), 'bytes':source_stat.st_size, 'sha256':meta['mtp']['source_sha256']})
            if (mtp.path.stat().st_size, mtp.path.stat().st_mtime_ns) != (source_stat.st_size, source_stat.st_mtime_ns):
                raise S.ConvertError('MTP 源文件在转换过程中发生变化')
            current = ModelFile(str(pack))
            if current.sections != original.sections or current.total_bytes != original.total_bytes:
                raise S.ConvertError('目标模型发生变化，已取消写入')
            for i, (name, file) in enumerate(pieces):
                if before_commit:
                    before_commit()
                slot = str(undo / f'append-{i + 1}')
                old_meta = ModelFile(str(pack)).read('meta')
                new_meta = json.dumps(meta, ensure_ascii=False, separators=(',', ':')).encode() if i == len(pieces) - 1 else old_meta
                append_section(str(pack), name, str(file), new_meta, slot, replace=name in original.sections)
                journal['committed'].append(slot)
                journal['state'] = 'appending'
                record()
            m = ModelFile(str(pack))
            if any(not m.verify(n) for n in ['meta', 'mtp/dense', 'mtp/dense.index', 'mtp/experts', 'hc8']):
                raise S.ConvertError('新增 MTP 分区回读校验失败')
            verify_mtp(str(pack), path, meta['gguf_kv'])
            if any(m.sections.get(n) != section for n, section in original.sections.items() if n not in ('meta', 'hc8')):
                raise S.ConvertError('原模型分区意外发生变化')
            journal['state'] = 'done'
            record()
    except BaseException:
        for slot in reversed(journal['committed']):
            undo_append(str(pack), slot)
        journal['state'] = 'rolled-back'
        record()
        raise
    print(f'MTP attached and verified: {pack}; undo: {undo}', flush=True)
