import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseList, updateCheckError } from '../server/basalt-release-check.mjs';
import { checkBasaltUpdates, latestRelease } from '../server/basalt-updates.mjs';
import { describeEngineError } from '../server/basalt-engines.mjs';

const fixture = [{ tag_name: 'v0.9.1', assets: [], prerelease: false, draft: false }];
const json = data => new Response(JSON.stringify(data));
function stalled(signal, onAbort = () => {}) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture stalled too long')), 2000);
    const stop = () => { clearTimeout(timer); onAbort(); reject(signal.reason); };
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
}

test('fast official metadata does not start mirror requests', async () => {
  const seen = [];
  const list = await releaseList('fixture/repo', { fetcher: async url => { seen.push(url); return json(fixture); } });
  assert.deepEqual(list, fixture); assert.equal(seen.length, 1); assert.match(seen[0], /^https:\/\/api.github.com\//);
});

test('a stalled official connection or JSON body falls back to a responsive mirror and cancels the loser', async () => {
  for (const bodyStalls of [false, true]) {
    let cancelled = false;
    const list = await releaseList('fixture/repo', { hedgeDelayMs: 5, timeoutMs: 500,
      fetcher: async (url, { signal }) => url.startsWith('https://api.github.com/') ?
        bodyStalls ? { ok: true, json: () => stalled(signal, () => { cancelled = true; }) } : stalled(signal, () => { cancelled = true; }) : json(fixture) });
    assert.deepEqual(list, fixture); assert.ok(cancelled);
  }
});

test('malformed mirror metadata cannot win over an actual release list', async () => {
  const result = await releaseList('fixture/repo', { hedgeDelayMs: 1,
    fetcher: async url => url.startsWith('https://api.github.com/') ? new Response('<html>bad gateway</html>') : json(fixture) });
  assert.deepEqual(result, fixture);
});

test('all-source timeout is bounded and translated; explicit cancellation remains cancellation', async () => {
  const started = Date.now();
  await assert.rejects(() => releaseList('fixture/repo', { timeoutMs: 60, hedgeDelayMs: 1,
    fetcher: (_, { signal }) => stalled(signal) }), /检查更新超时/);
  assert.ok(Date.now() - started < 1000);
  const controller = new AbortController();
  const pending = releaseList('fixture/repo', { signal: controller.signal, fetcher: (_, { signal }) => stalled(signal) });
  controller.abort(new Error('fixture user cancelled'));
  await assert.rejects(() => pending, /fixture user cancelled/);
  for (const render of [updateCheckError, describeEngineError]) {
    assert.match(render(new DOMException('The operation was aborted due to timeout.', 'TimeoutError')), /超时/);
  }
});

test('client and engine checks can recover via mirrors independently without changing version or asset validation', async () => {
  const seen = [];
  const fetcher = async url => {
    seen.push(url);
    if (url.startsWith('https://api.github.com/')) throw new DOMException('The operation was aborted due to timeout.', 'TimeoutError');
    return json(fixture);
  };
  assert.equal((await latestRelease('fixture/repo', { fetcher })).tag_name, 'v0.9.1');
  const result = await checkBasaltUpdates({ appVersion: '0.9.1', engineVersion: '0.9.1', fetcher });
  assert.equal(result.strata.status, 'current'); assert.equal(result.engine.status, 'current');
  assert.ok(seen.some(url => url.includes('gh-proxy')));
});
