import test from 'node:test';
import assert from 'node:assert/strict';
import { basaltPromptProgress } from '../server/basalt-control.mjs';

test('Basalt prompt progress tracks the active request and ignores stale totals', () => {
  const log = [
    '[server] s1 read pp=1024/90000 500t/s 2s',
    '[server] s? read pp=2048/90000 510t/s 4s',
    '[server] s1 read pp=4096/131542 520t/s 8s',
    '[server] s? read pp=3072/131542 520t/s 8s',
  ].join('\n');
  assert.deepEqual(basaltPromptProgress(log, 131540), { prompt_read: 4096, prompt_total: 131542 });
  assert.equal(basaltPromptProgress(log, 64000), null);
  assert.equal(basaltPromptProgress('[server] idle'), null);
});
