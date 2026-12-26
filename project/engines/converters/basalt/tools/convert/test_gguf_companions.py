"""Small non-inference fixtures exercising companion conversion and rollback."""
import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import model_sections as S
import hc8 as H
from gguf_companions import GgufMtp, add_ple, attach_mtp, verify_mtp, verify_mtp_hc8, repair_mtp_hc8
from model_file import ModelFile, ModelWriter, append_section, undo_append
from gguf_reader import GGUFFile


def write_gguf(path, kv, tensors):
    def text(v):
        b = str(v).encode()
        return struct.pack('<Q', len(b)) + b
    def value(v):
        if isinstance(v, str):
            return 8, text(v)
        if isinstance(v, list):
            kind = 8 if not v or isinstance(v[0], str) else 4
            return 9, struct.pack('<IQ', kind, len(v)) + b''.join(text(x) if kind == 8 else struct.pack('<I', x) for x in v)
        if isinstance(v, float):
            return 6, struct.pack('<f', v)
        return 4, struct.pack('<I', v)
    meta = b''
    for k, v in kv.items():
        kind, b = value(v)
        meta += text(k) + struct.pack('<I', kind) + b
    directory, weights = b'', b''
    for name, shape in tensors:
        offset = len(weights)
        data = (np.arange(int(np.prod(shape)), dtype=np.float32) % 251 - 125) / 500
        raw = data.astype('<f4').tobytes()
        directory += text(name) + struct.pack('<I', len(shape)) + struct.pack('<' + 'Q' * len(shape), *shape) + struct.pack('<IQ', 0, offset)
        weights += raw + b'\0' * ((-len(raw)) % 32)
    head = b'GGUF' + struct.pack('<IQQ', 3, len(tensors), len(kv)) + meta + directory
    path.write_bytes(head + b'\0' * ((-len(head)) % 32) + weights)


class CompanionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        p = 'qwen4exp.'
        self.kv = {'general.architecture':'qwen4exp', 'general.name':'fixture', 'general.license':'apache-2.0',
                   p+'block_count':2, p+'embedding_length':64, p+'expert_count':2,
                   p+'expert_feed_forward_length':64, p+'hyper_connection.count':2,
                   p+'hyper_connection.low_rank':32, p+'attention.head_count':2,
                   p+'attention.head_count_kv':1, p+'attention.key_length':32,
                   p+'attention.layer_norm_rms_epsilon':1e-6, p+'rope.freq_base':10000.0,
                   'tokenizer.ggml.model':'gpt2', 'tokenizer.ggml.tokens':['a', 'b'],
                   'tokenizer.ggml.merges':[], 'tokenizer.chat_template':'{{ messages }}'}
        # Derive the input schema without reading bytes, then create real F32
        # tensors; all subsequent code goes through the normal header reader.
        stub = object.__new__(GgufMtp)
        for name, val in dict(h=64, ff=64, ne=2, hc=2, lr=32, nh=2, nkv=1, hd=32, shared=64).items():
            setattr(stub, name, val)
        stub.prefix, stub.tensors = 'blk.2.', {'blk.2.hc_attn_down_inject.weight':None, 'blk.2.hc_ffn_down_inject.weight':None}
        inputs = {suffix:shape for _, _, suffix, shape, _ in stub.specs()}
        inputs.update({'ffn_gate_exps.weight':[64,64,2], 'ffn_up_exps.weight':[64,64,2], 'ffn_down_exps.weight':[64,64,2]})
        self.draft = self.root / 'mtp.gguf'
        write_gguf(self.draft, {**self.kv, p+'block_count':3, p+'nextn_predict_layers':1}, [('blk.2.'+n, s) for n,s in inputs.items()])
        self.main = self.root / 'main.gguf'
        write_gguf(self.main, self.kv, [('test.weight', [64])])

    def pack(self):
        out = self.root / 'test.basalt'
        w = ModelWriter(str(out))
        w.add_bytes('gguf', b'original PLE weights fixture')
        matrix = np.full((32, 128), 0x3f00, dtype=np.uint16)
        w.add_bytes('hc8', H.table([('blk.0.hc_attn_down.weight', 32, 128, H.quantize(matrix))]))
        w.add_bytes('meta', json.dumps({'gguf_kv':self.kv, 'tensors':{}}).encode())
        w.close()
        return out

    def test_mapping_keeps_norms_and_splits_both_axes_correctly(self):
        mtp = GgufMtp(self.draft, self.kv)
        raw = b''.join(mtp.dense_chunks())
        index = {r[0]:r for line in mtp.dense_index().decode().splitlines() if (r:=line.split())}
        norm = index['pre_fc_norm_embedding.weight']
        actual = np.frombuffer(raw[int(norm[4]):int(norm[4])+int(norm[5])], dtype='<f4')
        expected = mtp.values(mtp.tensors['blk.2.nextn.enorm.weight'])
        np.testing.assert_array_equal(actual, expected)  # no second +1 offset
        down, inject = index['attn_hyper_connection.input_mix_weight_down.weight'], index['attn_hyper_connection.block_inject_weight.weight']
        self.assertEqual(down[2:4], ['32', '128'])
        self.assertEqual(inject[2:4], ['2', '128'])
        self.assertEqual(index['fc_embedding.weight'][2:4], ['64', '64'])
        def matrix(row):
            data = np.frombuffer(raw[int(row[4]):int(row[4])+int(row[5])],dtype=np.uint8)
            typ = S.ggufq.GGMLQuantizationType.Q8_0 if row[1] == 'q8_0' else S.ggufq.GGMLQuantizationType.BF16
            return S._dequantize(data,typ.name).reshape(int(row[2]),int(row[3]))
        eh = mtp.values(mtp.tensors['blk.2.nextn.eh_proj.weight'])
        np.testing.assert_allclose(matrix(index['fc_embedding.weight']),eh[:,:64],atol=0.003)
        np.testing.assert_allclose(matrix(index['fc_hidden.weight']),eh[:,64:],atol=0.003)
        merged = mtp.values(mtp.tensors['blk.2.hc_attn_down_inject.weight'])
        np.testing.assert_allclose(matrix(down),merged[:32],atol=0.001)
        np.testing.assert_allclose(matrix(inject),merged[32:],atol=0.001)
        self.assertEqual(len(b''.join(mtp.expert_chunks())), mtp.expert_bytes)

    def test_wrong_vocabulary_geometry_and_missing_tensor_are_rejected(self):
        with self.assertRaisesRegex(S.ConvertError, '词表'):
            GgufMtp(self.draft, {**self.kv, 'tokenizer.ggml.tokens':['different']})
        with self.assertRaisesRegex(S.ConvertError, 'embedding_length'):
            GgufMtp(self.draft, {**self.kv, 'qwen4exp.embedding_length':128})
        data = self.draft.read_bytes().replace(b'nextn.enorm.weight', b'nextn.xnorm.weight')
        self.draft.write_bytes(data)
        with self.assertRaisesRegex(S.ConvertError, 'enorm'):
            GgufMtp(self.draft, self.kv)

    def test_append_verifies_real_bytes_and_preserves_existing_sections(self):
        pack = self.pack()
        original = ModelFile(str(pack)).sections['gguf']
        main_copies = H.read_table(ModelFile(str(pack)).read('hc8'))
        attach_mtp(pack, self.draft, self.root / 'undo')
        m = ModelFile(str(pack))
        self.assertEqual(m.sections['gguf'], original)
        self.assertTrue(all(m.verify(n) for n in m.names()))
        copies = H.read_table(m.read('hc8'))
        self.assertEqual({name:copy for name,copy in copies.items() if not name.startswith('mtp.')}, main_copies)
        # Names and dimensions below are required by the native MtpDrafter
        # loader, independent of the converter's index-discovery logic.
        expected = {
            f'mtp.{p}.{suffix}.weight':shape
            for p in ('attn_hyper_connection', 'mlp_hyper_connection', 'hyper_connection_mixer')
            for suffix, shape in [('input_mix_weight_down',(32,128)), ('input_mix_weight_up',(128,32))]
        }
        expected.update({f'mtp.{p}.block_inject_weight.weight':(2,128)
                         for p in ('attn_hyper_connection','mlp_hyper_connection')})
        self.assertEqual({name:copy[:2] for name,copy in copies.items() if name.startswith('mtp.')}, expected)
        self.assertEqual(verify_mtp_hc8(pack), 8)
        verify_mtp(pack, self.draft, self.kv)
        self.assertEqual(json.loads((self.root/'undo/transaction.json').read_text())['state'], 'done')
        with open(pack, 'r+b') as f:
            f.seek(m.section('mtp/experts')[0]); f.write(b'changed')
        self.assertFalse(ModelFile(str(pack)).verify('mtp/experts'))

    def stale_hc8_pack(self):
        pack = self.pack()
        old_hc8 = ModelFile(str(pack)).read('hc8')
        attach_mtp(pack, self.draft, self.root / 'attach-undo')
        stale = self.root / 'stale-hc8'
        stale.write_bytes(old_hc8)
        append_section(str(pack), 'hc8', str(stale), ModelFile(str(pack)).read('meta'), str(self.root/'stale-undo'), replace=True)
        return pack

    def test_stale_hc8_with_valid_hash_is_rejected_then_repaired_and_undoable(self):
        pack = self.stale_hc8_pack()
        before = pack.read_bytes()
        self.assertTrue(ModelFile(str(pack)).verify('hc8'))
        with self.assertRaisesRegex(S.ConvertError, 'HC8.*mtp.attn_hyper_connection.input_mix_weight_down.weight'):
            verify_mtp(pack, self.draft, self.kv)
        self.assertEqual(repair_mtp_hc8(pack, self.root/'repair-undo'), 8)
        verify_mtp(pack, self.draft, self.kv)
        undo_append(str(pack), str(self.root/'repair-undo'))
        self.assertEqual(pack.read_bytes(), before)

    def test_hc8_repair_readback_failure_rolls_back_bit_for_bit(self):
        pack = self.stale_hc8_pack()
        before = pack.read_bytes()
        with patch('gguf_companions.verify_mtp_hc8', side_effect=RuntimeError('injected HC8 failure')):
            with self.assertRaisesRegex(RuntimeError, 'injected HC8'):
                repair_mtp_hc8(pack, self.root/'repair-undo')
        self.assertEqual(pack.read_bytes(), before)

    def test_hc8_repair_checks_activity_before_mutating_model(self):
        pack = self.stale_hc8_pack()
        before = pack.read_bytes()
        def busy():
            raise RuntimeError('model is busy')
        with self.assertRaisesRegex(RuntimeError, 'busy'):
            repair_mtp_hc8(pack, self.root/'repair-undo', before_commit=busy)
        self.assertEqual(pack.read_bytes(), before)

    def test_hc8_verifier_checks_quantized_payload_not_just_names_and_shapes(self):
        pack = self.pack()
        attach_mtp(pack, self.draft, self.root/'attach-undo')
        m = ModelFile(str(pack))
        copies = H.read_table(m.read('hc8'))
        name = 'mtp.attn_hyper_connection.input_mix_weight_down.weight'
        r,c,srow,blob = copies[name]
        copies[name] = r,c,srow,bytes([blob[0] ^ 1]) + blob[1:]
        source = self.root/'changed-hc8'
        source.write_bytes(H.table([(n,r,c,b) for n,(r,c,_,b) in copies.items()]))
        append_section(str(pack),'hc8',str(source),m.read('meta'),str(self.root/'change-undo'),replace=True)
        self.assertTrue(ModelFile(str(pack)).verify('hc8'))
        with self.assertRaisesRegex(S.ConvertError, 'HC8.*不匹配'):
            verify_mtp_hc8(pack)

    def test_append_failure_rolls_back_bit_for_bit(self):
        pack = self.pack()
        original = pack.read_bytes()
        with patch('gguf_companions.verify_mtp', side_effect=RuntimeError('injected readback failure')):
            with self.assertRaisesRegex(RuntimeError, 'injected'):
                attach_mtp(pack, self.draft, self.root / 'undo')
        self.assertEqual(pack.read_bytes(), original)

    def test_cli_full_conversion_and_source_verification(self):
        out = self.root / 'converted.basalt'
        command = [sys.executable, str(HERE/'convert.py')]
        args = ['--gguf',str(self.main),'--mtp-gguf',str(self.draft)]
        run = subprocess.run(command + args + ['--out',str(out),'--no-vision','--compat-bf16'], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        run = subprocess.run(command + args + ['--verify',str(out),'--workers','1'], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn('source comparison OK', run.stdout)

    def test_ple_companion_is_embedded_without_overriding_main_metadata(self):
        kv = {**self.kv, 'qwen4exp.ple.layers':[0], 'qwen4exp.ple.head_offsets':[0,64], 'qwen4exp.ple.head_vocab_sizes':[64,64]}
        write_gguf(self.main, kv, [('blk.0.ple_key.weight',[256,128])])
        ple = self.root / 'ple.gguf'
        write_gguf(ple, {'general.name':'do not override'}, [('per_layer_token_embd.weight',[128,128])])
        model = S.SourceModel([self.main])
        self.addCleanup(model.close)
        add_ple(model, ple)
        self.assertIn('per_layer_token_embd.weight',model.where)
        self.assertEqual(model.files[0].metadata['general.name'],'fixture')
        self.assertEqual(model.files[-1].metadata,{})
        out = self.root/'with-ple.basalt'
        command = [sys.executable,str(HERE/'convert.py'),'--gguf',str(self.main),'--ple-gguf',str(ple)]
        run = subprocess.run(command+['--out',str(out),'--no-vision','--compat-bf16'],capture_output=True,text=True)
        self.assertEqual(run.returncode,0,run.stdout+run.stderr)
        meta = json.loads(ModelFile(str(out)).read('meta'))
        self.assertIn('per_layer_token_embd.weight',meta['tensors'])
        run = subprocess.run(command+['--verify',str(out),'--workers','1'],capture_output=True,text=True)
        self.assertEqual(run.returncode,0,run.stdout+run.stderr)
        with self.assertRaisesRegex(S.ConvertError,'已有'):
            add_ple(model,ple)


if __name__ == '__main__':
    unittest.main()
