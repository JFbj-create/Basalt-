import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const python = fileURLToPath(new URL('../../engines/strata/control/python/python.exe', import.meta.url));
const helper = fileURLToPath(new URL('../server/basalt_poly_compat.py', import.meta.url));
function adapt(config, flags) {
  const result = spawnSync(python, ['-c', `import json,sys,runpy; m=runpy.run_path(${JSON.stringify(helper)}); v=json.load(sys.stdin); print(json.dumps(m['adapt_config'](v['config'],set(v['flags']))))`], {
    input: JSON.stringify({ config, flags }), encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
test('legacy binary profile config leaves PolyStrata native profile selection intact without mutating shared settings', { skip: !existsSync(python) }, () => {
  const args = ['--model', 'model with spaces.gguf', '--serve', '--max-context', '262144', '--kv', 'q8_0'];
  const cfg = { args, args_written: args, user_args: args, expert_profile_save: 'learned profile.bin', expert_profile_save_every: 1, vision: { mmproj: 'image.gguf' }, parallel: 2, drafting: 'mtp' };
  const out = adapt(cfg, ['--expert-profile']);
  assert.equal(out.expert_profile_save, undefined);
  assert.equal(out.expert_profile_save_every, undefined);
  for (const key of ['args', 'args_written', 'user_args']) {
    assert.ok(!out[key].includes('--serve'));
    assert.deepEqual(out[key], ['--model', 'model with spaces.gguf', '--max-context', '262144', '--kv', 'q8_0']);
  }
  assert.deepEqual(out.vision, cfg.vision); assert.equal(out.parallel, 2); assert.equal(out.drafting, 'mtp');
  assert.ok(cfg.args.includes('--serve')); assert.equal(cfg.expert_profile_save_every, 1);
});
test('raw legacy flags are omitted and explicitly chosen native profiles are preserved', { skip: !existsSync(python) }, () => {
  const cfg = { args: ['--expert-profile-save', 'learned.bin', '--expert-profile-save-every', '1', '--expert-profile', 'chosen.bin'] };
  assert.deepEqual(adapt(cfg, ['--expert-profile']).args, ['--expert-profile', 'chosen.bin']);
  assert.deepEqual(adapt({ args: cfg.args.slice(0, 4) }, ['--expert-profile']).args, []);
});
test('newer engines retain supported profile-saving settings and unsupported interval is omitted', { skip: !existsSync(python) }, () => {
  const cfg = { args: ['--model', 'x'], expert_profile_save: 'learned.bin', expert_profile_save_every: 1 };
  assert.deepEqual(adapt(cfg, ['--expert-profile-save', '--expert-profile-save-every']), cfg);
  assert.deepEqual(adapt(cfg, ['--expert-profile-save']), { args: cfg.args, expert_profile_save: 'learned.bin' });
  assert.deepEqual(adapt(cfg, []), { args: cfg.args });
});
