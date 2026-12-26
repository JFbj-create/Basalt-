import { Select } from './ui';

export function GpuLayersChoice({ value, onChange }: { value: number | 'auto'; onChange: (value: number | 'auto') => void }) {
  return <div className="stack">
    <Select ariaLabel="GPU 层数分配方式" value={value === 'auto' ? 'auto' : value === 0 ? 'cpu' : 'manual'} options={[{ value: 'auto', label: '自动 · 根据可用显存分配' }, { value: 'cpu', label: 'CPU · 不卸载到显卡' }, { value: 'manual', label: '手动指定层数' }]} onChange={mode => onChange(mode === 'auto' ? 'auto' : mode === 'cpu' ? 0 : 1)}/>
    {value !== 'auto' && value > 0 ? <input className="st-input" type="number" min={1} max={999} aria-label="模型GPU层数" value={value} onChange={event => onChange(Number(event.target.value))}/> : null}
    <small className="muted">自动模式按模型、上下文和空闲显存分配，显存不足时降低占用后重试。手动层数保持不变。</small>
  </div>;
}
