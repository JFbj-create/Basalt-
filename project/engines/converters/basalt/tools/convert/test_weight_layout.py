"""Byte-preserving layout passes against the existing synthetic converter fixture."""
import contextlib
import io
import json
import unittest
import test_convert
import convert
import weight_layout as W
from model_file import ModelFile


class LayoutTests(unittest.TestCase):
    def setUp(self):
        self.fx = test_convert.ConvertTest()
        self.fx.setUp()

    def tearDown(self):
        self.fx.tearDown()

    def convert(self, **kw):
        with contextlib.redirect_stdout(io.StringIO()):
            convert.convert(self.fx.args(**kw))
        return self.fx.model()

    def test_creation_removes_only_materialized_copies(self):
        before = self.convert()
        original = json.loads(before.read('meta'))
        old_gguf = before.section('gguf')[1]
        saved = {n: before.read(n) for n in before.names() if n not in ('gguf','meta')}
        after = self.convert(force=True, optimize_layout=True)
        meta = json.loads(after.read('meta'))
        pooled = W.pooled_names(after.read('dense.index'))
        self.assertGreater(meta['weight_layout']['removed_payload_bytes'], 0)
        self.assertLess(after.section('gguf')[1], old_gguf)
        self.assertTrue(set(original['tensors']) - set(meta['tensors']) <= pooled)
        for name, data in saved.items():
            self.assertEqual(after.read(name), data, name)
        self.assertTrue(all(after.verify(n) for n in after.names()))

    def test_repack_preserves_native_weights_and_all_companions(self):
        before = self.convert()
        old = json.loads(before.read('meta'))
        out = self.fx.t / 'compact.basalt'
        W.repack(before.path, out)
        after = ModelFile(str(out))
        meta = json.loads(after.read('meta'))
        for name in before.names():
            if name not in ('meta', 'gguf'):
                self.assertEqual(before.read(name), after.read(name), name)
        original_bytes, new_bytes = before.read('gguf'), after.read('gguf')
        for name, e in meta['tensors'].items():
            if e.get('section', 'gguf') == 'gguf':
                prev = old['tensors'][name]
                self.assertEqual(original_bytes[prev['offset']:prev['offset']+prev['bytes']], new_bytes[e['offset']:e['offset']+e['bytes']])
        with self.assertRaises(Exception):
            W.repack(before.path, before.path)
        self.assertTrue(all(after.verify(n) for n in after.names()))
