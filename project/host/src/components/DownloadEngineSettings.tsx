import { useState } from 'react';
import { api } from '../lib/client';
import { useBasaltData } from '../lib/basalt';
import { Btn, ErrorNotice, Field, Icon, Select } from './ui';

interface Options {
  connections: number; maxFiles: number; retries: number; stallSeconds: number; proxy: string;
  connectionMode: 'adaptive' | 'fixed'; chunkMiB: number; memoryPercent: number;
  workerThreads: number; retryDelayMs: number; resume: boolean;
}
interface Engine { name: string; version: string; installed: boolean; active: number; strategy?: string; settings: Options; defaults: Options }
const DEFAULT_OPTIONS: Options = {
  connections: 128, maxFiles: 2, retries: 4, stallSeconds: 90, proxy: '',
  connectionMode: 'adaptive', chunkMiB: 0, memoryPercent: 8, workerThreads: 4, retryDelayMs: 600, resume: true,
};

export function DownloadEngineSettings() {
  const { data, error, refresh } = useBasaltData<Engine>('/api/basalt/download-engine', 3000);
  const [draft, setDraft] = useState<Options | null>(null), [failure, setFailure] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const values = draft || (data ? { ...DEFAULT_OPTIONS, ...data.settings } : null);
  function change<K extends keyof Options>(key: K, value: Options[K]) {
    if (values) { setDraft({ ...values, [key]: value }); setNotice(''); }
  }
  async function save(input = values) {
    if (!input) return; setBusy(true); setFailure('');
    try { await api.post('/api/basalt/download-engine', input); await refresh(); setDraft(null); setNotice('下载引擎设置已保存，新任务开始时生效。'); }
    catch (e) { setFailure(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  return <div className="stack stack--lg settings-body"><section className="settings-section">
    <h2 className="h3">下载引擎设置</h2>
    <div className="st-card native-choice stack">
      <div className="row"><span className="basalt-engine-icon"><Icon name="download" size={24}/></span><div>
        <h3 className="h4">SwiftFetch {data?.version || '3.0.0'}</h3>
        <p className="small muted">{data?.installed ? '内置下载引擎' : '正在检查下载组件'} · 默认 128 并发连接 · 当前任务 {data?.active ?? 0}</p>
      </div></div>
      <p className="small" role="status">当前策略：{data?.strategy || '按原有来源顺序、断点续传、失败重试和校验'}</p>
      <p className="small muted">模型市场、推理引擎更新和客户端更新共用以下设置。下载来源沿用原有顺序，保存后对新任务生效。</p>
      {values ? <>
        <h3 className="h4">连接与并发</h3>
        <Field label="连接分配方式" hint="自动分配根据文件大小降低连接数；使用设定上限时仍受空闲内存和服务器限制。">
          <Select ariaLabel="连接分配方式" value={values.connectionMode} options={[{ value: 'adaptive', label: '自动分配（推荐）' }, { value: 'fixed', label: '使用设定上限' }]} onChange={v => change('connectionMode', v)}/>
        </Field>
        <Field label="每个文件的下载并发上限" hint="范围 4–256，默认 128。实际连接数受文件大小、内存预算和服务器限制。">
          <input className="st-input" type="number" min={4} max={256} aria-label="下载并发线程" value={values.connections} onChange={e => change('connections', Number(e.target.value))}/>
        </Field>
        <Field label="同时下载的文件数" hint="范围 1–4，默认 2。多个任务共享可用内存预算。">
          <input className="st-input" type="number" min={1} max={4} aria-label="同时下载文件数" value={values.maxFiles} onChange={e => change('maxFiles', Number(e.target.value))}/>
        </Field>
        <Field label="下载工作线程数" hint="范围 1–32，默认 4。这是每个下载进程处理网络和磁盘任务的线程数。">
          <input className="st-input" type="number" min={1} max={32} aria-label="下载工作线程数" value={values.workerThreads} onChange={e => change('workerThreads', Number(e.target.value))}/>
        </Field>
        <h3 className="h4">分段与内存</h3>
        <Field label="下载分段大小" hint="自动在 4–16 MiB 中选择。较大分段减少请求次数，也会占用更多内存。">
          <Select ariaLabel="下载分段大小" value={String(values.chunkMiB)} options={[{ value: '0', label: '自动（推荐）' }, { value: '4', label: '4 MiB' }, { value: '8', label: '8 MiB' }, { value: '16', label: '16 MiB' }]} onChange={v => change('chunkMiB', Number(v))}/>
        </Field>
        <Field label="空闲内存预算（%）" hint="范围 1–25，默认 8。按启动下载时的空闲内存和活动任务数限制分段连接；最少保留 4 路连接。">
          <input className="st-input" type="number" min={1} max={25} aria-label="空闲内存预算" value={values.memoryPercent} onChange={e => change('memoryPercent', Number(e.target.value))}/>
        </Field>
        <h3 className="h4">续传与重试</h3>
        <Field label="断点续传" hint="开启后，可续传任务保留已经完成的分段；关闭后，新任务从头下载。更改分段大小可能使旧分段失效。">
          <button className="st-toggle" role="switch" aria-label="断点续传" aria-checked={values.resume} onClick={() => change('resume', !values.resume)}/>
        </Field>
        <Field label="失败重试次数" hint="范围 0–5，默认 4。原有来源各尝试一次后，最多额外重试此次数。分段内部失败仍由引擎处理。">
          <input className="st-input" type="number" min={0} max={5} aria-label="下载失败重试次数" value={values.retries} onChange={e => change('retries', Number(e.target.value))}/>
        </Field>
        <Field label="重试等待时间（毫秒）" hint="范围 0–10000，默认 600。连续失败后逐步延长等待，最长 30 秒；设为 0 可立即重试。">
          <input className="st-input" type="number" min={0} max={10000} aria-label="重试等待时间" value={values.retryDelayMs} onChange={e => change('retryDelayMs', Number(e.target.value))}/>
        </Field>
        <Field label="无进展超时（秒）" hint="范围 30–600，默认 90。连续没有收到新数据达到此时间后重新尝试。">
          <input className="st-input" type="number" min={30} max={600} aria-label="下载无进展超时" value={values.stallSeconds} onChange={e => change('stallSeconds', Number(e.target.value))}/>
        </Field>
        <Field label="下载代理" hint="留空使用系统环境。支持 HTTP、HTTPS 和 SOCKS5。">
          <input className="st-input" aria-label="下载代理地址" value={values.proxy} placeholder="http://127.0.0.1:7890" onChange={e => change('proxy', e.target.value)}/>
        </Field>
        <div className="row">
          <Btn variant="primary" disabled={busy || !data?.installed} onClick={() => void save()}>保存下载设置</Btn>
          <Btn disabled={busy || !data?.installed} onClick={() => void save(data?.defaults || DEFAULT_OPTIONS)}>恢复默认</Btn>
          <a className="st-btn st-btn--ghost" href="https://github.com/JFbj-create/SwiftFetch" target="_blank" rel="noreferrer">SwiftFetch 源码</a>
        </div>
      </> : null}
      <p className="xs muted">下载后继续核对模型和引擎的官方摘要，客户端安装包继续验证发布签名。当前正在执行的任务保持原设置。</p>
      {data && !data.installed ? <ErrorNotice message="SwiftFetch 组件缺失，请重新安装完整客户端。"/> : null}
      {error || failure ? <ErrorNotice message={error || failure}/> : null}
      {notice ? <p className="small" role="status">{notice}</p> : null}
    </div>
  </section></div>;
}
