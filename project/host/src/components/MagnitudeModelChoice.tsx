import { magnitudeModelAvailable, type useMagnitudeSelection } from '../lib/magnitude';
import { Btn, ErrorNotice, Select } from './ui';

function warningText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const item = value as { message?: unknown; detail?: unknown };
    if (typeof item.message === 'string') return item.message;
    if (typeof item.detail === 'string') return item.detail;
  }
  return JSON.stringify(value) ?? String(value);
}

export function MagnitudeModelChoice({ selection, disabled = false }: {
  selection: ReturnType<typeof useMagnitudeSelection>;
  disabled?: boolean;
}) {
  const { value, result, busy, error, ready, scan, choose } = selection;
  const missing = !!value && !!result && !result.models.some(row => row.modelId === value);
  return <div className="stack magnitude-model-choice" aria-busy={busy}>
    <div className="row"><strong>Magnitude 模型身份</strong><Btn disabled={disabled || busy} onClick={() => void scan()}>{busy ? '正在扫描 Magnitude…' : '扫描 Magnitude 模型'}</Btn></div>
    <p className="small muted">扫描会启动 Magnitude 并登记当前模型所在文件夹。请核对后选择官方完整 ID；仅有一个候选也需要明确选择。选择 ID 不代表已验证其对应当前 GGUF 文件。</p>
    <label className="input-field"><span>Magnitude 官方完整模型 ID</span>
      <Select ariaLabel="Magnitude 官方完整模型 ID" menuClassName="magnitude-model-menu" value={missing ? '' : value} disabled={disabled || busy || !result?.models.length} translateLabels={false}
        options={[{ value: '', label: result ? '请选择官方完整模型 ID' : '请先扫描 Magnitude 模型' },
          ...(result?.models ?? []).map(row => ({ value: row.modelId, label: row.modelId + (magnitudeModelAvailable(row) ? '' : ' · 尚未安装或不可用'), title: row.modelId, disabled: !magnitudeModelAvailable(row) })),
          ...(!result && value ? [{ value, label: `${value}（已保存，尚未扫描）`, title: value }] : [])]}
        onChange={choose}/>
    </label>
    {value ? <p className="small magnitude-model-id">{missing ? '原选择（扫描未找到）：' : '当前完整 ID：'}<code>{value}</code></p> : null}
    {result && !result.models.length ? <p className="small" role="status">未找到可选择的 Magnitude 模型。请在 Magnitude 中检查模型后重新扫描。</p> : null}
    {value && result && !ready && !busy && !error ? <p className="small inline-error" role="status">原选择已缺失或不可用，请重新选择已安装的模型 ID。</p> : null}
    {result?.unsupported?.length ? <p className="small muted">另有 {result.unsupported.length} 个不支持的模型，未加入可选列表。</p> : null}
    {result?.warnings?.map((warning, index) => <p className="small muted" key={index}>{warningText(warning)}</p>)}
    {result?.limitation ? <p className="small muted">{result.limitation}</p> : null}
    {error ? <ErrorNotice message={error}/> : null}
  </div>;
}
