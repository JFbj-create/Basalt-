import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/client';
import { useBasaltData, type LocalPack } from '../lib/basalt';
import { Btn, Dialog, ErrorNotice, Icon } from './ui';
import '../styles/model-conversion.css';

type FileInfo = { path: string; bytes: number };
type Detected = { id: string; name?: string; path?: string; architecture?: string; quant?: string; bytes?: number; shards?: number; embeddedMtp?: boolean; embeddedPle?: boolean; attachments?: (FileInfo & { role: string })[]; warnings?: string[]; error?: string; targets: Record<string, { supported: boolean; reason: string }> };
type Preview = { componentVersion?: number; notice: string; requiredBytes: number; freeBytes: number; models: Detected[] };
type Progress = { phase: string; done: number; total: number | null; unit: string; speed?: number | null; section?: string };
type ConversionJob = { id: string; model: string; models?: string[]; state: string; step: number; message: string; location: string; completed: number; total: number; writtenBytes: number; startedAt?: string; finishedAt?: string; progress?: Progress | null; warnings: string[]; logs: string[]; results: { path: string }[] };
const gb = (n = 0) => (n / 1024 ** 3).toFixed(2);
const roleName = (role: string) => ({ mtp: 'MTP 草稿模型', mmproj: '视觉投影器', ple: 'PLE 词嵌入' } as Record<string, string>)[role] ?? role;
const phases: Record<string, string> = { copy: '正在复制文件', 'copy-verify': '正在校验复制结果', convert: '正在转换权重', 'verify-sections': '正在校验分区 SHA-256', 'verify-tensors': '正在比对源模型张量' };
const steps = ['检查资源', '转换权重', '回读校验', '加入模型库', '完成'];
const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);

export function ModelConversion({ open, onClose, model, models, onChanged }: { open: boolean; onClose: () => void; model: LocalPack; models: LocalPack[]; onChanged: () => void }) {
  const [target, setTarget] = useState('basalt'), [selected, setSelected] = useState<string[]>([]), [attachments, setAttachments] = useState(true), [keep, setKeep] = useState(true), [directory, setDirectory] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [checking, setChecking] = useState(false), [preview, setPreview] = useState<Preview | null>(null), [previewKey, setPreviewKey] = useState('');
  const [detected, setDetected] = useState<Detected[] | null>(null), [detectionError, setDetectionError] = useState(''), [checkError, setCheckError] = useState(''), [revision, setRevision] = useState(0);
  const [jobId, setJobId] = useState(''), [startedJob, setStartedJob] = useState<ConversionJob | null>(null), [now, setNow] = useState(Date.now());
  const changed = useRef(onChanged); changed.current = onChanged;
  const progressPanel = useRef<HTMLElement>(null);
  const { data, error: pollError, refresh } = useBasaltData<{ jobs: ConversionJob[]; progressVersion?: number }>(open ? '/api/basalt/conversions' : null, open ? 750 : 0);
  const recent = data?.jobs.filter(job => job.model === model.id || job.models?.includes(model.id)).at(-1);
  const job = jobId ? data?.jobs.find(job => job.id === jobId) ?? startedJob : recent;
  const running = job?.state === 'running';
  const input = { model: model.id, models: selected, target, includeCompanions: attachments, keepOriginals: keep, outputDirectory: directory };
  const inputKey = JSON.stringify(input), selectionKey = JSON.stringify([model.id, ...selected]);
  const identified = !!detected?.length && detected.every(item => !item.error && item.targets[target]?.supported);
  const outdatedConverter = previewKey === inputKey && !!preview && target === 'basalt' && preview.componentVersion !== 1;
  const validPreview = previewKey === inputKey && !!preview && identified && !checking && !outdatedConverter;
  useEffect(() => { if (open) { setDirectory(model.path.replace(/[\\/][^\\/]+$/, '')); setSelected([]); setError(''); setPreview(null); setPreviewKey(''); setJobId(''); setStartedJob(null); } }, [open, model.id, model.path]);
  useEffect(() => { if (job?.state === 'done') changed.current(); }, [job?.id, job?.state]);
  useEffect(() => { if (open && running) progressPanel.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, [open, job?.id, running]);
  useEffect(() => { if (!running) return; const timer = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(timer); }, [running]);
  useEffect(() => {
    if (!open || running) return;
    let active = true; setDetected(null); setDetectionError('');
    void api.post<{ models: Detected[] }>('/api/basalt/conversions/inspect', { model: model.id, models: selected }).then(result => { if (active) setDetected(result.models); }).catch(e => {
      if (!active) return;
      // An already-running conversion keeps its original backend until the
      // application can restart. Keep the updated page usable in that interval.
      if (e instanceof ApiError && e.status === 404) {
        const allowed = ['qwen4exp', 'qwen3next', 'qwen35moe', 'qwen38moe', 'deepseek41', 'glm5next'];
        setDetected([model, ...models.filter(item => selected.includes(item.id))].map(item => ({ id: item.id, name: item.name, architecture: item.architecture, bytes: item.file_bytes, attachments: Object.entries(item.companions ?? {}).map(([role, path]) => ({ role, path, bytes: 0 })), targets: { basalt: { supported: allowed.includes(item.architecture ?? ''), reason: '当前转换工具暂不支持此架构。' }, strata: { supported: ['qwen4exp', 'qwen3next'].includes(item.architecture ?? ''), reason: '当前 Strata 准备包支持 Qwen4 / Qwen3-Next。' } } })));
      } else setDetectionError(messageOf(e));
    });
    return () => { active = false; };
  }, [open, selectionKey, revision, running]);
  useEffect(() => {
    if (!open || running || !identified) { setChecking(false); return; }
    let active = true; setChecking(true); setCheckError('');
    const timer = setTimeout(() => { void api.post<Preview>('/api/basalt/conversions/preview', JSON.parse(inputKey)).then(result => {
      if (active) { setPreview(result); setPreviewKey(inputKey); }
    }).catch(e => { if (active) { setPreview(null); setPreviewKey(''); setCheckError(messageOf(e)); } }).finally(() => { if (active) setChecking(false); }); }, 400);
    return () => { active = false; clearTimeout(timer); };
  }, [open, inputKey, detected, identified, revision, running]);
  async function start() {
    if (!validPreview || running || busy) return;
    setBusy(true); setError('');
    try { const result = await api.post<ConversionJob>('/api/basalt/conversions', input); setStartedJob(result); setJobId(result.id); void refresh(); }
    catch (e) { setError(messageOf(e)); setPreviewKey(''); setRevision(n => n + 1); }
    finally { setBusy(false); }
  }
  async function chooseDirectory() {
    setBusy(true); setError('');
    try { const result = await api.post<{ path?: string }>('/api/basalt/choose-model-directory', {}); if (result.path) setDirectory(result.path); }
    catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  async function cancel() {
    if (!job) return;
    setBusy(true); setError('');
    try { await api.post(`/api/basalt/conversions/${job.id}/cancel`, {}); void refresh(); }
    catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  const tensorCounts = !job?.progress && job?.step === 3 ? job.logs.map(line => /\b(\d+)\/(\d+) tensors checked\b/.exec(line)).filter(match => match !== null).at(-1) : null;
  const logProgress: Progress | null = tensorCounts && Number(tensorCounts[2]) > 0 && Number(tensorCounts[1]) <= Number(tensorCounts[2]) ? { phase: 'verify-tensors', done: Number(tensorCounts[1]), total: Number(tensorCounts[2]), unit: 'tensors' } : null;
  const progress = job?.progress ?? logProgress;
  const percent = progress && progress.total && progress.total > 0 ? Math.min(100, progress.done / progress.total * 100) : null;
  const elapsed = job?.startedAt ? Math.max(0, Math.floor(((job.finishedAt ? Date.parse(job.finishedAt) : now) - Date.parse(job.startedAt)) / 1000)) : 0;
  const otherModels = models.filter(item => item.id !== model.id && item.format === 'gguf');
  return <Dialog open={open} title="格式转换" onClose={onClose} wide className="conversion-dialog" actions={<>
    <span className="conversion-footer-note">{running ? '关闭窗口后仍会继续转换，可随时回来查看。' : checking ? '正在检查文件和保存空间…' : validPreview ? `已就绪 · ${selected.length + 1} 个模型` : '检查通过后即可开始'}</span>
    <Btn variant="ghost" onClick={onClose}>{running ? '后台继续' : '关闭'}</Btn>
    {running ? <Btn disabled={busy} onClick={() => void cancel()}>取消转换</Btn> : <Btn variant="primary" icon="play" disabled={busy || !validPreview} onClick={() => void start()}>{busy ? '正在启动…' : '开始转换'}</Btn>}
  </>}>
    <div className="model-conversion">
      {error || detectionError ? <ErrorNotice message={error || detectionError}/> : null}
      {outdatedConverter && !running ? <ErrorNotice message="新版 MTP / PLE 转换功能需要重新打开软件后才能启用。请先退出 Basalt，再重新打开。"/> : null}
      {job ? <section ref={progressPanel} className="conversion-status" data-state={job.state} aria-label="转换进度">
        <div className="conversion-heading"><span className="conversion-emblem"><Icon name={job.state === 'done' ? 'check' : job.state === 'error' ? 'warning' : 'refresh'} size={21}/></span><div><h3 className="h4">{job.message}</h3><p className="small muted">{job.state === 'running' ? '正在处理' : job.state === 'done' ? '转换完成' : job.state === 'cancelled' ? '转换已取消' : '转换未完成'} · {job.completed} / {job.total} 个模型 · 已用时 {Math.floor(elapsed / 60)} 分 {elapsed % 60} 秒</p></div></div>
        <ol className="conversion-steps" aria-label="转换阶段">{steps.map((step, i) => <li key={step} data-current={job.step === i + 1} data-done={job.step > i + 1 || job.state === 'done'} aria-current={job.step === i + 1 ? 'step' : undefined}><span>{job.step > i + 1 || job.state === 'done' ? <Icon name="check" size={13}/> : i + 1}</span>{step}</li>)}</ol>
        <div className="conversion-progress-label"><strong>{job.state === 'running' ? phases[progress?.phase ?? ''] ?? (job.step === 2 ? '正在转换文件' : job.step === 3 ? '正在校验结果' : '正在准备转换') : job.state === 'done' ? '已完成全部校验' : '任务已停止'}</strong><span>{job.state === 'done' ? '完成' : percent !== null ? `${percent.toFixed(1)}%` : running ? '处理中' : ''}</span></div>
        <progress aria-label="当前阶段进度" max={100} value={job.state === 'done' ? 100 : percent ?? undefined}/>
        <div className="conversion-metrics"><span>结果大小 <strong>{gb(job.writtenBytes)} GiB</strong></span>{progress ? <span>{progress.unit === 'tensors' ? `已检查 ${progress.done} / ${progress.total} 个张量` : `${progress.phase === 'convert' ? '已处理' : '已检查'} ${gb(progress.done)}${progress.total ? ` / ${gb(progress.total)}` : ''} GiB`}</span> : null}<span>{running && progress?.speed && progress.speed > 0 ? `${(progress.speed / 1024 ** 2).toFixed(1)} MiB/s` : ''}</span></div>
        {progress?.section ? <p className="small muted">当前分区：{progress.section}</p> : null}
        <p className="conversion-path"><Icon name="folder" size={15}/><span>当前位置：{job.location}</span></p>
        {pollError ? <p role="alert" className="small">进度连接暂时中断，正在重新连接：{pollError}</p> : null}
        {running && data && !data.progressVersion ? <p className="small muted">此任务由旧版转换进程启动，正在显示已有的文件大小、日志与可识别的张量进度；新的分区进度将在软件重新启动后的转换中启用。</p> : null}
        {job.warnings.map((warning, i) => <p key={i} className="conversion-warning">{warning}</p>)}
        {job.results.map(result => <p key={result.path} className="conversion-path"><Icon name="file" size={15}/><span>{result.path}</span></p>)}
        {job.logs.length ? <details className="conversion-log"><summary>查看详细日志</summary><pre>{job.logs.join('\n')}</pre></details> : null}
      </section> : null}
      <fieldset disabled={running || busy} className="conversion-fields">
        <section className="conversion-section">
          <div className="conversion-section-title"><span>1</span><h3 className="h4">确认模型与资源</h3><button type="button" className="text-btn" onClick={() => setRevision(n => n + 1)} disabled={running || busy}>重新识别</button></div>
          <div className="conversion-source"><Icon name="model-file" size={27}/><div><strong>{model.name}</strong><p className="small muted">{!detected ? running ? '本次转换正在使用已选资源' : '正在读取模型元数据与分片目录…' : detected[0]?.error ? '文件检查未通过' : `GGUF · ${detected[0]?.architecture}${detected[0]?.shards ? ` · ${detected[0].shards} 个分片` : ''} · ${gb(detected[0]?.bytes)} GiB`}</p></div></div>
          <p className="conversion-path"><span>{model.path}</span></p>
          {detected?.map(item => <div className="conversion-detected" key={item.id}>
            {detected.length > 1 ? <strong className="small">{item.name}</strong> : null}
            {item.error ? <p className="conversion-warning" role="alert">{item.error}</p> : <>
              <div className="conversion-tags"><span>主模型与分片完整</span><span>{item.embeddedMtp ? '包含内置 MTP' : '未检测到内置 MTP'}</span>{item.embeddedPle ? <span>包含内置 PLE</span> : null}</div>
              {item.embeddedPle ? <p className="small muted">主模型自带 PLE 表，将随权重写入容器并校验。</p> : null}
              {item.embeddedMtp && target === 'basalt' ? <p className="small muted">{attachments ? 'GGUF 内置 MTP 将转换成草稿分区，并比对源权重。' : '本次未选择转换内置 MTP。'}</p> : null}
              {item.attachments?.length ? <ul className="conversion-files">{item.attachments.map(file => <li key={`${file.role}:${file.path}`}><Icon name="attach" size={15}/><span><strong>{roleName(file.role)}</strong><small>{file.path}</small><small>{!attachments ? '本次不处理此独立附件' : target === 'basalt' && file.role === 'mmproj' ? '直接嵌入视觉分区，跳过中间副本' : target === 'basalt' && file.role === 'ple' && item.embeddedPle ? '主模型已包含 PLE，保留原精度，不重复加入 BF16 副本' : target === 'basalt' && item.architecture === 'qwen4exp' && file.role === 'mtp' ? '转换并嵌入 MTP 草稿分区，完成后比对源权重' : target === 'basalt' && item.architecture === 'qwen4exp' && file.role === 'ple' ? '校验哈希词表与维度后，嵌入 PLE 权重表' : file.role === 'mtp' && target === 'basalt' ? '此架构暂无嵌入路径，复制保留并提示' : '随本次转换一起处理'}</small></span><small>{gb(file.bytes)} GiB</small></li>)}</ul> : <p className="small muted">未发现独立附件，可仅转换主模型。</p>}
              {item.warnings?.map(warning => <p key={warning} className="conversion-warning">{warning}</p>)}
            </>}
          </div>)}
          <label className="conversion-check"><input type="checkbox" checked={attachments} onChange={event => setAttachments(event.target.checked)}/><span><strong>一起处理已识别的附件</strong><small>MTP、视觉投影器和 PLE；必需分片始终一起处理。</small></span></label>
          <details className="conversion-batch"><summary>同时转换其他模型{selected.length ? `（已选 ${selected.length} 个）` : ''}</summary><div className="conversion-batch-list">{otherModels.length ? otherModels.map(item => <label key={item.id} className="conversion-check"><input type="checkbox" checked={selected.includes(item.id)} disabled={!item.ready || selected.length >= 19 && !selected.includes(item.id)} onChange={event => setSelected(ids => event.target.checked ? [...new Set([...ids, item.id])] : ids.filter(id => id !== item.id))}/><span><strong>{item.name}</strong><small>{item.ready ? item.path : '文件不完整，请先修复模型路径'}</small></span></label>) : <p className="small muted">模型库中暂无其他 GGUF 模型。</p>}</div></details>
        </section>
        <section className="conversion-section">
          <div className="conversion-section-title"><span>2</span><h3 className="h4">选择转换格式</h3></div>
          <div className="conversion-targets" role="radiogroup" aria-label="转换目标格式">{[{ id: 'basalt', title: 'Basalt', tag: '.basalt 模型文件', text: '转换原生权重与专家布局，去除重复权重，逐分区校验。' }, { id: 'strata', title: 'Strata', tag: '引擎准备包', text: '转换主干与草稿权重，保留量化，生成原生权重池。' }].map(option => <label key={option.id} className="conversion-target" data-selected={target === option.id}><input type="radio" name={`conversion-target-${model.id}`} value={option.id} checked={target === option.id} onChange={() => setTarget(option.id)}/><span><strong>{option.title}<small>{option.tag}</small></strong><p>{option.text}</p></span></label>)}</div>
          <p className="small muted">{target === 'basalt' ? 'Qwen4 支持将匹配的独立或内置 MTP 转成真正的草稿分区。PLE 表保存在容器权重区；已包含 PLE 时保留原精度，不重复复制。所选组件未通过校验时不会标记完成。' : '目前支持 Qwen4 / Qwen3-Next。结果是权重、分词器与配置组成的准备包，不是 .strata 单文件。'}</p>
          {detected?.filter(item => !item.error && !item.targets[target]?.supported).map(item => <p key={item.id} className="conversion-warning" role="alert">{item.name}：{item.targets[target]?.reason}</p>)}
        </section>
        <section className="conversion-section">
          <div className="conversion-section-title"><span>3</span><h3 className="h4">保存位置与原文件</h3></div>
          <label className="input-field"><span>保存到文件夹</span><div className="conversion-directory"><input aria-label="转换保存位置" value={directory} onChange={event => setDirectory(event.target.value)}/><Btn icon="folder" onClick={() => void chooseDirectory()}>选择文件夹</Btn></div></label>
          <label className="conversion-check"><input type="checkbox" checked={keep} onChange={event => setKeep(event.target.checked)}/><span><strong>转换后保留原模型</strong><small>{keep ? '转换完成后，原模型仍可继续使用。' : '全部校验并加入模型库后，再删除未共享的原主模型；共享文件及附件保留。'}</small></span></label>
          <div className="conversion-readiness" role="status"><Icon name={validPreview ? 'check' : checkError ? 'warning' : 'info'} size={18}/><div><strong>{checking ? '正在检查转换环境和磁盘空间…' : validPreview ? '转换条件已通过' : checkError ? '请处理以下问题' : '等待模型识别与条件检查'}</strong>{validPreview ? <><p>建议预留 {gb(preview?.requiredBytes)} GiB · 当前可用 {gb(preview?.freeBytes)} GiB</p><p>{preview?.notice}</p></> : checkError ? <p>{checkError}</p> : <p>自动检查模型架构、完整分片、转换环境和保存位置。</p>}</div></div>
        </section>
      </fieldset>
    </div>
  </Dialog>;
}
