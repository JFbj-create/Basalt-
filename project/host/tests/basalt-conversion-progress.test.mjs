import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyConversionFile, converterProgress } from '../server/basalt-conversion-io.mjs';
import { runConverter } from '../server/basalt-conversion.mjs';

const temp = t => { const root = mkdtempSync(join(tmpdir(), 'conversion-progress-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };
test('streaming copies report copy and readback progress, preserve bytes, and reject a modified destination', async t => {
  const root = temp(t), source = join(root, 'source'), destination = join(root, 'saved');
  writeFileSync(source, Buffer.alloc(9 * 1024 ** 2, 173)); const seen = [];
  await copyConversionFile(source, destination, { progress: p => seen.push(p) });
  assert.deepEqual(readFileSync(destination), readFileSync(source));
  assert.ok(seen.some(p => p.phase === 'copy' && p.done > 0 && p.done < p.total));
  assert.ok(seen.some(p => p.phase === 'copy-verify' && p.done === p.total));
  await assert.rejects(copyConversionFile(source, join(root, 'corrupt'), { progress: p => { if (p.phase === 'copy-verify' && p.done === 0) writeFileSync(p.location, 'corrupt'); } }), /复制校验失败/);
});
test('cancellation interrupts an in-flight file copy', async t => {
  const root = temp(t), source = join(root, 'source'), signal = new AbortController();
  writeFileSync(source, Buffer.alloc(12 * 1024 ** 2));
  await assert.rejects(copyConversionFile(source, join(root, 'out'), { signal: signal.signal, progress: p => { if (p.done > 0) signal.abort(); } }), /aborted/i);
});
test('structured progress rejects invalid counts and reports actual tensor verification', () => {
  assert.deepEqual(converterProgress('  50/200 tensors checked'), { phase: 'verify-tensors', done: 50, total: 200, unit: 'tensors' });
  assert.equal(converterProgress('BASALT_CONVERSION_PROGRESS {"done":-2,"total":10}'), null);
  assert.equal(converterProgress('BASALT_CONVERSION_PROGRESS {"done":11,"total":10}'), null);
});
test('the Python IO bridge preserves upstream hash rejection and reports real section progress', { skip: !process.env.BASALT_TEST_PYTHON && 'Set BASALT_TEST_PYTHON for the installed converter environment' }, async t => {
  const root = temp(t), tools = join(root, 'converters', 'basalt', 'tools'), folder = join(tools, 'convert');
  mkdirSync(folder, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../../engines/converters/basalt/tools/model_file.py', import.meta.url)), join(tools, 'model_file.py'));
  const script = join(folder, 'convert.py'), out = join(root, 'sample.basalt');
  writeFileSync(script, `import sys\nfrom model_file import ModelWriter, ModelFile\nif '--verify' in sys.argv:\n    m = ModelFile(sys.argv[sys.argv.index('--verify') + 1])\n    sys.exit(0 if all(m.verify(n) for n in m.names()) else 2)\nelse:\n    w = ModelWriter(sys.argv[sys.argv.index('--out') + 1])\n    w.add_chunks('weights', (b'x' * (1 << 20) for _ in range(10)))\n    w.close()\n`);
  const lines = [], signal = new AbortController().signal;
  await runConverter(process.env.BASALT_TEST_PYTHON, [script, '--out', out], { signal, line: text => lines.push(text) });
  assert.ok(lines.some(line => converterProgress(line)?.phase === 'convert'));
  await runConverter(process.env.BASALT_TEST_PYTHON, [script, '--verify', out], { signal, line: text => lines.push(text) });
  assert.ok(lines.some(line => { const p = converterProgress(line); return p?.phase === 'verify-sections' && p.done === p.total && p.done > 0; }));
  const bytes = readFileSync(out); bytes[bytes.length - 1] ^= 1; writeFileSync(out, bytes);
  await assert.rejects(runConverter(process.env.BASALT_TEST_PYTHON, [script, '--verify', out], { signal, line: () => {} }), /退出（2）/);
});
