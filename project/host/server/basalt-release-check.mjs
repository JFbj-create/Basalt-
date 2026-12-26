import { setTimeout as delay } from 'node:timers/promises';

export function updateCheckError(error) {
  const detail = `${error?.name || ''} ${error?.message || ''} ${error?.cause?.code || error?.code || ''}`;
  if (/timeout|timed out|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(detail)) return '检查更新超时，请检查网络或代理后重试。当前已安装版本仍可使用。';
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|UND_ERR|ECONNRESET|AbortError|aborted/i.test(detail)) return '无法连接更新服务器，请检查网络或代理后重试。当前已安装版本仍可使用。';
  return error?.message || '检查更新失败，请稍后重试。';
}

/** Only public release metadata is mirrored; downloads still require their pinned hashes/signatures. */
export async function releaseList(repo, { fetcher = fetch, signal, timeoutMs = 10000, hedgeDelayMs = 350, sources } = {}) {
  const official = `https://api.github.com/repos/${repo}/releases?per_page=30`;
  const urls = sources ?? [official, 'https://gh-proxy.org/' + official, 'https://gh-proxy.com/' + official];
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([stop.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    return await Promise.any(urls.map(async (url, index) => {
      if (index && hedgeDelayMs) await delay(index * hedgeDelayMs, undefined, { signal: combined });
      combined.throwIfAborted();
      const response = await fetcher(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'BasaltLauncher' }, signal: combined });
      if (!response.ok) throw new Error(`版本服务器返回 HTTP ${response.status}。请稍后重试。`);
      const list = await response.json();
      if (!Array.isArray(list)) throw new Error('版本清单格式无效。');
      return list;
    }));
  } catch (error) {
    signal?.throwIfAborted();
    const reason = deadline.aborted ? deadline.reason : error.errors?.find(e => /timeout|timed out/i.test(`${e.name} ${e.message}`)) ?? error.errors?.[0] ?? error;
    throw new Error(updateCheckError(reason), { cause: reason });
  } finally {
    stop.abort();
  }
}
