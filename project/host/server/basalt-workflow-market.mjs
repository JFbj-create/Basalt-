import { createHmac } from 'node:crypto';
import { parseWorkflow } from './basalt-comfy-workflows.mjs';

const names = { tusi: '吐司', runninghub: 'RunningHub' };
const plain = value => String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const https = value => { try { const u = new URL(value); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; } };

// Decode only Nuxt's JSON data table; no remote JavaScript is evaluated.
export function decodeNuxt(html) {
  const match = html.match(/<script\b[^>]*\bid=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('站点页面格式已变化，请稍后重试或打开原站。');
  const table = JSON.parse(match[1]);
  if (!Array.isArray(table) || table.length > 150000) throw new Error('站点数据格式无效。');
  const memo = new Map();
  function resolve(index, depth = 0) {
    if (typeof index !== 'number') return index;
    if (index < 0) return null;
    if (!Number.isInteger(index) || index >= table.length || depth > 200) throw new Error('站点数据引用无效。');
    if (memo.has(index)) return memo.get(index);
    const value = table[index];
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value) && ['ShallowReactive', 'Reactive', 'Ref', 'ShallowRef'].includes(value[0])) return resolve(value[1], depth + 1);
    const out = Array.isArray(value) ? [] : Object.create(null); memo.set(index, out);
    for (const [key, v] of Object.entries(value)) if (!['__proto__', 'constructor', 'prototype'].includes(key)) out[key] = resolve(v, depth + 1);
    return out;
  }
  return resolve(0);
}

function tusiData(root) { return root.state?.['$svue-query']?.queries || []; }
export function normalizeWorkflow(provider, item) {
  const tusi = provider === 'tusi', stats = tusi ? item.statistic : item.statisticsInfo;
  const media = (tusi ? item.cover || item.showcases : item.covers)?.[0];
  const tags = (item.tags || []).map(t => plain(typeof t === 'string' ? t : t.name)).filter(Boolean);
  return { provider, id: String(item.id), name: plain(item.name), description: plain(item.description || item.desc),
    author: plain(item.owner?.name), nodes: Number(item.nodeCount) || undefined, tags,
    kind: /视频|动图|video|wan\d|animate/i.test([item.name, ...tags].join(' ')) ? 'video' : 'image',
    cover: https(media?.snapshot || media?.thumbnailUri || (!/\.mp4(?:\?|$)/i.test(media?.url || '') ? media?.url : '')),
    uses: Number(stats?.runCount || stats?.useCount || 0), likes: Number(stats?.starCount || stats?.collectCount || 0),
    url: tusi ? `https://tusi.cn/workflows/${item.id}` : `https://www.runninghub.cn/post/${item.id}` };
}

export function createWorkflowMarket({ fetcher = globalThis.fetch, now = Date.now } = {}) {
  const cache = new Map();
  const tusiCursors = new Map();
  function provider(id) { if (!Object.hasOwn(names, id)) throw new Error('请选择吐司或 RunningHub。'); return id; }
  async function request(url, body) {
    const r = await fetcher(url, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { accept: 'application/json,text/html', 'content-type': 'application/json' }, signal: AbortSignal.timeout(16000) });
    if (!r.ok) throw new Error(`站点暂时无法访问（${r.status}），请稍后重试。`);
    let text = '', size = 0;
    if (r.body) { for await (const chunk of r.body) { size += chunk.byteLength; if (size > 18 * 1024 ** 2) throw new Error('站点返回的数据过大。'); text += Buffer.from(chunk).toString('binary'); } text = Buffer.from(text, 'binary').toString('utf8'); }
    else text = await r.text();
    if (Buffer.byteLength(text) > 18 * 1024 ** 2) throw new Error('站点返回的数据过大。');
    if (!body) return decodeNuxt(text);
    const result = JSON.parse(text);
    if (String(result.code) !== '0') throw new Error(plain(result.msg || result.message) || '站点要求登录或暂时无法提供此资源。');
    return result.data;
  }
  async function tusiRequest(body) {
    const path = '/community-web/v1/portal/workflow/template/list';
    const timestamp = String(now());
    const digest = createHmac('sha256', '2TJhRTpCpUIgnWl3qwIaoMMt3KhL2nkC').update(path + timestamp).digest('hex');
    const signature = Buffer.from(digest).toString('base64');
    const response = await fetcher(`https://api.tusiart.cn${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-request-timestamp': timestamp,
        'x-request-sign': signature,
        'x-request-package-sign-version': '0.0.1',
        'x-request-sign-version': 'v1',
        'x-request-sign-type': 'HMAC_SHA256',
        'x-request-package-id': '2000',
      },
      signal: AbortSignal.timeout(16000),
    });
    if (!response.ok) throw new Error(`吐司暂时无法访问（${response.status}），请稍后重试。`);
    const text = await response.text();
    let result;
    try { result = JSON.parse(text); } catch {
      const root = decodeNuxt(text);
      const legacy = tusiData(root).find(q => q.queryKey?.[0] === 'workflowTemplateList')?.state?.data;
      const rows = legacy?.pages?.flatMap(page => page.workflowTemplates || []) || [];
      if (!rows.length) throw new Error('吐司返回的数据格式无效。');
      return { workflowTemplates: rows, cursor: '', legacy: true };
    }
    if (String(result.code) !== '0') throw new Error(plain(result.msg || result.message) || '吐司暂时无法提供工作流。');
    return result.data || {};
  }
  async function runningHubExport(workflowId) {
    const response = await fetcher('https://www.runninghub.cn/api/workflow/export', {
      method: 'POST',
      body: JSON.stringify({ workflowId }),
      headers: { accept: 'application/json, application/octet-stream', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`RunningHub 导出失败（${response.status}），请先登录或检查工作流权限。`);
    const type = response.headers.get('content-type') || '';
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 18 * 1024 ** 2) throw new Error('工作流文件超过 18 MB，未保存。');
    if (/json/i.test(type) || bytes[0] === 123) {
      let result;
      try { result = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('RunningHub 返回的工作流文件无效。'); }
      // The successful export response is the ComfyUI graph itself. Only an
      // object with the portal envelope shape is an API error or wrapper.
      if (Object.hasOwn(result, 'code') || Object.hasOwn(result, 'data')) {
        if (String(result.code) !== '0' || result.data?.workflowContent === null) throw new Error(plain(result.msg || result.message) || 'RunningHub 未授权导出此工作流。');
        return result.data?.workflowContent || result.data;
      }
      return result;
    }
    return bytes.toString('utf8');
  }
  async function cached(key, load) {
    const previous = cache.get(key); if (previous && now() - previous.at < 60000) return previous.value;
    const value = await load(); if (cache.size >= 80) cache.delete(cache.keys().next().value);
    cache.set(key, { at: now(), value }); return value;
  }
  async function search(input = {}) {
    const id = provider(input.provider || 'tusi'), page = Math.max(1, Math.min(4000, Math.floor(Number(input.page) || 1)));
    const query = String(input.query || '').trim().slice(0, 200), kind = input.kind || 'all', size = 24;
    return cached(JSON.stringify([id, page, query, kind]), async () => {
      let items, hasMore, notice = '';
      if (id === 'runninghub') {
        const data = await request('https://www.runninghub.cn/api/search/workflow', { size, current: page, search: query, tags: [], sort: '' });
        items = (data.records || []).map(x => normalizeWorkflow(id, x)); hasMore = data.hasNext === true || page < Number(data.pages || 0);
        if (kind !== 'all') notice = '类型筛选作用于当前页；站点搜索与分页实时同步。';
      } else {
        const cursorKey = JSON.stringify([query, kind]);
        const cursors = tusiCursors.get(cursorKey) || new Map([[1, '0']]);
        let cursor = cursors.get(page);
        if (cursor === undefined && page > 1) {
          const previous = await search({ provider: id, query, kind, page: page - 1 });
          cursor = tusiCursors.get(cursorKey)?.get(page) || (previous.hasMore ? String(previous.nextCursor || '') : '');
        }
        if (!cursor) return { items: [], page, hasMore: false, source: names[id], syncedAt: new Date(now()).toISOString(), notice: '没有更多公开工作流。' };
        const data = await tusiRequest({ size: String(size), cursor, sort: 'HOT_TODAY', visibility: 'FLAW', type: 'COMFY_WORKFLOW' });
        const rows = Array.isArray(data.workflowTemplates) ? data.workflowTemplates : [];
        items = rows.map(x => normalizeWorkflow(id, x));
        if (data.legacy) {
          const filtered = kind === 'all' ? items : items.filter(x => x.kind === kind);
          items = query ? filtered.filter(x => `${x.name} ${x.description} ${x.author}`.toLowerCase().includes(query.toLowerCase())) : filtered;
          hasMore = items.length > page * size;
          items = items.slice((page - 1) * size, page * size);
          notice = '吐司公开工作流已使用兼容数据源；下一次刷新会优先使用官方接口分页。';
          return { items, page, hasMore, nextCursor: hasMore ? 'legacy' : '', source: names[id], syncedAt: new Date(now()).toISOString(), notice };
        }
        const nextCursor = String(data.cursor || '');
        cursors.set(page, cursor); if (nextCursor && nextCursor !== cursor) cursors.set(page + 1, nextCursor);
        tusiCursors.set(cursorKey, cursors);
        hasMore = !!nextCursor && nextCursor !== cursor && rows.length > 0;
        if (kind !== 'all') items = items.filter(x => x.kind === kind);
        notice = '吐司公开工作流已使用官方接口分页，下一页会继续读取真实资源。';
        return { items, page, hasMore, nextCursor, source: names[id], syncedAt: new Date(now()).toISOString(), notice };
      }
      if (id === 'runninghub' && kind !== 'all') items = items.filter(x => x.kind === kind);
      return { items, page, hasMore, source: names[id], syncedAt: new Date(now()).toISOString(), notice };
    });
  }
  async function detail(input) {
    const id = provider(input.provider), workflowId = String(input.id || '');
    if (!/^\d{1,30}$/.test(workflowId)) throw new Error('工作流编号无效。');
    return cached(`${id}:${workflowId}`, async () => {
      let raw, document, allowed = true;
      if (id === 'tusi') {
        const root = await request(`https://tusi.cn/workflows/${workflowId}`);
        raw = tusiData(root).find(q => q.queryKey?.[0] === 'templateDetails')?.state?.data;
        if (!raw) throw new Error('工作流可能已下架或需要登录，请在原站查看。');
        allowed = raw.isWorkflowPrivate !== true && raw.isAvailable !== false;
        document = allowed ? raw.workflowJson : null;
      } else {
        raw = await request('https://www.runninghub.cn/api/portal/workflow/detail', { workflowId });
        allowed = raw.publishAccess?.granted !== false && raw.publishAccess?.encrypted !== true && !raw.publishAccess?.needPassword;
        document = allowed ? raw.workflowContent : null;
        if (allowed && !document) document = await runningHubExport(workflowId);
      }
      let parsed;
      if (document) { try { parsed = parseWorkflow(document).original; } catch {} }
      return { ...normalizeWorkflow(id, raw), downloadable: allowed && !!parsed,
        document: parsed, customNodes: (raw.customNodes || []).map(plain).slice(0, 150), models: (raw.usedModels || []).map(plain).slice(0, 150),
        notice: parsed ? '下载后保留完整节点与参数；作者使用的额外模型、自定义节点需另外配置。' : '作者未公开可直接下载的 JSON，或需要账号授权。请在原站登录并下载，再导入本地。' };
    });
  }
  return { search, detail };
}
