import { useEffect, useState } from 'react';
import { nativeAction, useNative, type NativeJob } from '../lib/native';
import { isBasaltFamily, supportsAutoTune } from '../lib/basalt';
import { Btn, Dialog, ErrorNotice, Icon } from './ui';

interface TuneMeasurement { prefillTps?: number; outputTps?: number; context?: number; }
interface TuneCandidate { label: string; error?: string; relativeScore?: number; actualConversation?: TuneMeasurement; measurement?: TuneMeasurement; confirmation?: TuneMeasurement; decision?: { reason: string }; }
interface TuneResult { improved?: boolean; reason?: string; baselineAdjusted?: boolean; baselineRecovery?: { reason: string }; baseline?: TuneMeasurement; chosen?: TuneMeasurement; candidates?: TuneCandidate[]; }
type Depth = 'normal' | 'extreme';
const STEPS = [
  ['cpu', '检测资源完整性', '检查模型文件及运行所需资源'],
  ['gauge', '测试当前设置', '测量当前参数的预填充和输出速度'],
  ['sliders', '逐组尝试参数', '真实启动引擎并测试候选参数'],
  ['thinking', '确认最佳参数', '重复比较候选与基准，验证实际对话'],
  ['disk', '保存并启用', '保存到当前模型并重新加载启用'],
] as const;
const fmt = (value: unknown) => value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value).toFixed(1) : '—';
const budget = (engine: string, depth: Depth) => depth === 'extreme'
  ? (['llama.cpp', 'ollama'].includes(engine) ? 64 : isBasaltFamily(engine) || engine === 'strata' ? 48 : 32)
  : (['llama.cpp', 'ollama'].includes(engine) ? 20 : 15);

export function BasaltTune({ open, onClose, model, engine, context, gpuLayers, modelName = model, engineName = engine, options = {}, vision }: {
  open: boolean; onClose: () => void; model: string; engine: string; context: number; gpuLayers: number | 'auto';
  modelName?: string; engineName?: string; options?: Record<string, string | number | boolean>; vision?: boolean;
}) {
  const native = useNative();
  const [selectedDepth, setSelectedDepth] = useState<Depth>('normal');
  const [jobId, setJobId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stageFloor, setStageFloor] = useState({ jobId: '', step: 1 });
  const running = native?.jobs.find(item => item.kind === 'autotune' && item.model === model && item.state === 'running');
  const job = (native?.jobs.find(item => item.id === jobId) ?? running) as (NativeJob & { tuningDepth?: Depth; canResume?: boolean }) | undefined;
  const result = job?.state === 'done' ? job.result as TuneResult | null : null;
  const progress = (job?.progress ?? {}) as { step?: number; text?: string; candidate?: number; candidates?: number; current?: string; results?: { measurement?: TuneMeasurement; error?: string }[] };
  useEffect(() => {
    if (!job?.id) return;
    const incoming = Number.isInteger(progress.step) ? Math.max(1, Math.min(5, progress.step!)) : 1;
    setStageFloor(current => current.jobId === job.id ? { jobId: job.id, step: Math.max(current.step, incoming) } : { jobId: job.id, step: incoming });
  }, [job?.id, progress.step]);
  useEffect(() => {
    if (!open) { setJobId(''); setError(''); }
    if (open && running && !jobId) setJobId(running.id);
  }, [open, running?.id, jobId]);
  useEffect(() => { setSelectedDepth('normal'); setJobId(''); setError(''); }, [model, engine]);
  const activeStep = Math.max(0, Math.min(4, (stageFloor.jobId === job?.id ? stageFloor.step : Number(progress.step) || 1) - 1));
  const ratio = progress.candidates ? Math.min(1, (progress.candidate ?? 0) / progress.candidates) : 0;
  const retryFrom = job?.state === 'error' && job.canResume && job.tuningDepth === selectedDepth ? job.id : undefined;
  async function start() {
    if (!supportsAutoTune(engine)) return;
    setBusy(true); setError('');
    try {
      const started = await nativeAction<NativeJob>('operations', { kind: 'autotune', args: {
        ...options, model, engine, context, gpuLayers, tuningDepth: selectedDepth,
        ...(vision === undefined ? {} : { vision: vision ? 'yes' : 'no' }), ...(retryFrom ? { resumeFrom: retryFrom } : {}),
      } });
      setJobId(started.id);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  async function stop() {
    if (!job) return;
    setBusy(true);
    try { await nativeAction(`operations/${job.id}/cancel`); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  const content = job?.state === 'running' ? <div className="tune-run basalt-tune-run">
    <ol className="tune-steps2" aria-label="调优步骤">{STEPS.map(([icon, title, detail], index) => {
      const state = index < activeStep ? 'done' : index === activeStep ? 'run' : 'pending';
      return <li key={title} className="tune-step" data-s={state} aria-current={state === 'run' ? 'step' : undefined}>
        <span className="tune-step__badge"><Icon name={state === 'done' ? 'check' : icon} size={22}/></span>
        <span className="tune-step__text"><strong>{title}</strong><small>{state === 'run' ? progress.text || detail : state === 'done' ? '已完成' : detail}</small></span>
        <span className="tune-step__state">{state === 'done' ? '完成' : state === 'run' ? '进行中' : '等待'}</span>
      </li>;
    })}</ol>
    <aside className="tune-live" aria-live="polite">
      <span className="label">当前进度</span>
      <div className="tune-live__big">{progress.candidate ?? 0}<small>{progress.candidates ? ` / ${progress.candidates} 组参数` : '组参数'}</small></div>
      <div className="tune-live__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}><i style={{ transform: `scaleX(${Math.max(.03, ratio)})` }}/></div>
      <p className="small muted">{progress.current || '正在准备测试环境…'}</p>
      <ul className="tune-live__list">{(progress.results ?? []).slice(-6).map((item, index) => <li key={index}>
        <span>{item.error ? '失败' : `第 ${Math.max(0, (progress.results?.length ?? 0) - 6) + index + 1} 组`}</span>
        <b>{item.measurement ? `预填充 ${fmt(item.measurement.prefillTps)} · 输出 ${fmt(item.measurement.outputTps)}` : '跳过'}</b>
      </li>)}</ul>
      {error ? <ErrorNotice message={error}/> : null}
    </aside>
  </div> : result ? <div className="stack">
    <section className="tune-outcome" data-tone={result.improved ? 'ok' : 'neutral'}>
      <div className="tune-outcome__tile"><Icon name="check" size={34}/></div>
      <div className="tune-outcome__body" role="status">
        <h3>{result.improved ? '调优完成，已应用提速参数' : '调优完成，保留基准设置'}</h3>
        <p>{result.reason || (result.improved ? '重复复测确认提速，参数已保存到当前模型，下次加载会自动使用。' : '本次候选未能稳定超过基准，继续使用基准参数。')}</p>
        <dl className="tune-outcome__facts">
          <div><dt>预填充</dt><dd>{fmt(result.chosen?.prefillTps)} 词元/秒</dd></div>
          <div><dt>输出</dt><dd>{fmt(result.chosen?.outputTps)} 词元/秒</dd></div>
          <div><dt>上下文</dt><dd>{result.chosen?.context ? `${Number(result.chosen.context).toLocaleString()} 词元` : '—'}</dd></div>
        </dl>
      </div>
    </section>
    {result.baselineAdjusted ? <p className="small muted">本次基准已按你的要求将 KV 缓存提升至至少 8 位；对比数据均来自这一精度下的测试。</p> : null}
    {result.baselineRecovery ? <p className="small muted">起始设置的 KV 显存不足，已恢复可用工作空间后重新测量基准。这里的速度对比来自恢复后的同一套基准。</p> : null}
    <section className="st-card basalt-tune-result">
      <h3 className="h4">实测对比</h3>
      <div className="basalt-tune-metrics">
        <div><strong>{fmt(result.baseline?.prefillTps)}</strong><span>预填充词元/秒 · 基准设置</span></div>
        <div><strong>{fmt(result.chosen?.prefillTps)}</strong><span>预填充词元/秒 · 启用设置</span></div>
        <div><strong>{fmt(result.baseline?.outputTps)}</strong><span>输出词元/秒 · 基准设置</span></div>
        <div><strong>{fmt(result.chosen?.outputTps)}</strong><span>输出词元/秒 · 启用设置</span></div>
      </div>
      <p className="xs muted">共测试 {result.candidates?.length ?? 0} 组参数，包含基准。基准评分 100；预填充和输出速度各占 50%，短长对话分别比较，通过波动与回退检查后自动启用得分最高的配置。冷提示词测试与实际对话速度分别记录。</p>
      <details className="basalt-tune-audit"><summary className="small">查看候选速度与未采用原因</summary>
        <table><thead><tr><th>配置</th><th>预填充 / 输出（词元/秒）</th><th>结果说明</th></tr></thead>
          <tbody>{(result.candidates ?? []).map((candidate, index) => {
            const measurement = candidate.actualConversation ?? candidate.confirmation ?? candidate.measurement;
            return <tr key={index}><td>{candidate.label}{candidate.relativeScore !== undefined ? <><br/>综合评分 {fmt(candidate.relativeScore)}</> : null}</td><td>{fmt(measurement?.prefillTps)} / {fmt(measurement?.outputTps)}<br/>{candidate.actualConversation ? '实际对话' : candidate.confirmation ? '合成提示词复测' : '初测'}</td><td>{candidate.error || candidate.decision?.reason || '未进入最终复测'}</td></tr>;
          })}</tbody>
        </table>
      </details>
    </section>
  </div> : <div className="stack">
    {error || job?.state === 'error' ? <ErrorNotice message={error || job?.error || '调优失败，请检查引擎日志'}/> : null}
    <div className="basalt-tune-heading"><Icon name="gauge" size={26}/><div>
      <h3 className="h3">选择调优方式</h3>
      <p className="small muted">按当前电脑、模型和引擎实测预填充与输出速度。测试期间暂时卸载模型；保持所选上下文，KV 缓存精度至少 8 位。</p>
    </div></div>
    <div className="basalt-tune-modes" role="radiogroup" aria-label="选择调优方式">
      {([{ value: 'normal', title: '快速调优', detail: `最多 ${budget(engine, 'normal')} 组，优先测试常用参数；小幅提速经复测确认后即可保存。`, icon: 'bolt' },
        { value: 'extreme', title: '深度调优', detail: `最多 ${budget(engine, 'extreme')} 组，扩大参数范围、组合细搜并增加重复测试，尽力寻找更快档位。`, icon: 'gauge' }] as const).map(mode =>
        <button key={mode.value} type="button" role="radio" aria-checked={selectedDepth === mode.value} className="basalt-tune-mode"
          onClick={() => setSelectedDepth(mode.value)}
          onKeyDown={e => { if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
            e.preventDefault(); setSelectedDepth(mode.value === 'normal' ? 'extreme' : 'normal');
            const sibling = mode.value === 'normal' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
            (sibling as HTMLElement | null)?.focus();
          } }}>
          <Icon name={mode.icon} size={20}/><span><strong>{mode.title}</strong><small>{mode.detail}</small></span><i aria-hidden="true">{selectedDepth === mode.value ? '✓' : ''}</i>
        </button>)}
    </div>
    <p className="xs muted">深度模式耗时更长；实际用时取决于模型加载和推理速度。没有通过复测的提速不会覆盖基准。</p>
    <dl className="summary-list basalt-tune-summary">
      <div><dt>模型</dt><dd>{modelName}</dd></div><div><dt>引擎</dt><dd>{engineName}</dd></div>
      <div><dt>当前上下文</dt><dd>{context.toLocaleString()} 词元</dd></div>
      {['llama.cpp', 'ollama', 'koboldcpp'].includes(engine) ? <div><dt>GPU 层数</dt><dd>{gpuLayers === 'auto' ? '自动' : gpuLayers}</dd></div> : null}
    </dl>
  </div>;
  return <Dialog open={open} wide={!!job?.state && job.state !== 'error'} title={job?.state === 'done' ? '模型调优完成' : '模型调优'} onClose={job?.state === 'running' ? () => {} : onClose}
    actions={job?.state === 'running' ? <Btn disabled={busy} onClick={() => void stop()}>停止</Btn> : <>
      <Btn onClick={onClose}>关闭</Btn>
      <Btn variant="primary" icon="gauge" disabled={busy} onClick={() => result ? setJobId('') : void start()}>{result ? '重新选择调优方式' : retryFrom ? '重试未完成复测' : selectedDepth === 'normal' ? '开始快速调优' : '开始深度调优'}</Btn>
    </>}>{content}</Dialog>;
}
