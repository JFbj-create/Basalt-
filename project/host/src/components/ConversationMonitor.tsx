import { tr } from '../lib/i18n';
import { conversationProgress, type ConversationReading } from '../lib/conversation-monitor';
import { Icon } from './ui';

function stateText(row: ConversationReading) {
  if (!row.is_processing) return '已就绪';
  if (['reading', 'prefill', 'prompt'].includes(row.state ?? '')) return '读取提示词';
  if (['generating', 'decoding'].includes(row.state ?? '')) return '正在生成';
  return '等待响应';
}
export function ConversationSummary({ rows }: { rows: ConversationReading[] }) {
  const active = rows.filter(r => r.is_processing).length;
  return <span className="conversation-summary">
    <Icon name="chat" size={15}/><b>{rows.length} 个对话</b>
    <span className="conversation-summary__dots" aria-hidden="true">{rows.map(row =>
      <i key={row.key} data-active={row.is_processing || undefined} data-current={row.current || undefined}/>)}</span>
    <small>{active ? `${active} 个运行中` : '全部就绪'}</small>
  </span>;
}
export function ConversationDetails({ rows }: { rows: ConversationReading[] }) {
  return <div className="conversation-details" aria-label="对话运行状态">{rows.map((row, index) => {
    const progress = conversationProgress(row);
    return <div className="conversation-details__row" data-current={row.current || undefined} key={row.key}>
      <span className="conversation-details__number">{index + 1}</span>
      <span className="conversation-details__body"><strong title={row.title}><span>{row.title || tr('New chat')}</span>{row.current ? <small>当前</small> : null}</strong>
        <span><i data-active={row.is_processing || undefined}/>{stateText(row)}</span>
        {progress !== null ? <span className="conversation-details__progress" role="progressbar" aria-label={`${row.title} 预填充进度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><i style={{ width: `${progress}%` }}/></span> : null}
      </span>
      <span className="conversation-details__value">{progress !== null ? `${progress}%` : row.is_processing && Number(row.tok_s) > 0 ? <>{Number(row.tok_s).toFixed(1)}<small>tok/s</small></> : '—'}</span>
    </div>;
  })}</div>;
}
