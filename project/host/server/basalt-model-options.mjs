export const CONTEXT_PRESETS = [8192, 32768, 65536, 131072, 196608, 262144, 393216, 524288, 1048576];
export function contextTokens(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(String(value));
  const number = match ? Number(match[1]) * (match[2]?.toLowerCase() === 'm' ? 1048576 : match[2] ? 1024 : 1) : NaN;
  if (!Number.isInteger(number) || number < 128 || number > 1048576) throw new Error('上下文长度应在 128 到 1,048,576 个词元之间，可选择 8K、32K、64K、128K、192K、256K、384K、512K、1M。');
  return number;
}
export const MODEL_OPTION_FIELDS = [
  { id: 'parallel', label: '同时处理的请求数', type: 'number', min: 1, max: 6, engines: ['llama.cpp', 'strata', 'koboldcpp', 'ollama', 'powerinfer'], hint: '最多六段对话同时生成；增加并发会按请求数占用更多上下文缓存。' },
  { id: 'threads', label: '处理器线程数', type: 'number', min: 1, max: 512, engines: ['llama.cpp', 'koboldcpp', 'ollama', 'powerinfer'], hint: '留空使用引擎默认值。' },
  { id: 'batch', label: '提示词批量大小', type: 'number', min: 16, max: 8192, engines: ['llama.cpp', 'ollama'], hint: '每批处理的词元数。' },
  { id: 'ubatch', label: '物理小批量大小', type: 'number', min: 16, max: 8192, engines: ['llama.cpp'], hint: '影响提示词处理的显存峰值。' },
  { id: 'flashAttention', label: '闪存注意力加速', type: 'enum', choices: [{value:'auto',label:'自动'}, {value:'on',label:'开启'}, {value:'off',label:'关闭'}], engines: ['llama.cpp'], hint: '需要对应引擎后端与模型支持。' },
  { id: 'cacheK', label: '键缓存精度', type: 'enum', choices: ['f16', 'q8_0', 'q4_0'], engines: ['llama.cpp'], hint: '低精度缓存更省显存，效果由模型决定。' },
  { id: 'cacheV', label: '值缓存精度', type: 'enum', choices: ['f16', 'q8_0', 'q4_0'], engines: ['llama.cpp'], hint: '量化值缓存可能需要开启注意力加速。' },
  { id: 'mmap', label: '使用文件内存映射', type: 'boolean', engines: ['llama.cpp'], hint: '关闭时传递禁用内存映射选项。' },
  { id: 'mlock', label: '将模型锁定在内存', type: 'boolean', engines: ['llama.cpp'], hint: '需要足够的可用内存和系统权限。' },
  { id: 'cpuMoe', label: '混合专家放在处理器内存', type: 'boolean', engines: ['llama.cpp'], hint: '用于支持此模式的混合专家模型。' },
  { id: 'drafting', label: '草稿预测模式', type: 'enum', choices: [{value:'auto',label:'自动'}, {value:'off',label:'关闭'}, {value:'mtp',label:'使用多词元预测'}, {value:'dflash2',label:'使用闪存草稿第二版'}], engines: ['strata'], hint: '使用引擎实际支持的草稿方式。' },
  { id: 'draftMax', label: '草稿最大预测词元数', type: 'number', min: 1, max: 64, engines: ['llama.cpp'], hint: '有匹配的独立草稿模型时传递给引擎。' },
  { id: 'spec', label: '每步推测的词元数', type: 'number', min: 0, max: 64, engines: ['strata'], hint: '设为 0 关闭推测解码。' },
  { id: 'prefill', label: '提示词预填充批量', type: 'number', min: 128, max: 1048576, engines: ['strata'], hint: '根据当前模型和显存调整。' },
  { id: 'vramReserve', label: '为其他程序预留显存（MiB）', type: 'number', min: 0, max: 131072, engines: ['strata', 'llama.cpp', 'ollama'], hint: '给桌面及其他应用预留显存。llama.cpp 与客户端启动的 Ollama 默认保留 512 MiB；独立 Ollama 服务需在服务端配置。' },
  { id: 'ramKeep', label: '为系统预留内存（吉字节）', type: 'number', min: 0, max: 1024, engines: ['strata'], hint: '避免模型占满系统内存。' },
  { id: 'pleRowCache', label: '词嵌入表行缓存数', type: 'number', min: 0, max: 16777216, engines: ['strata'], hint: '用于分层词嵌入表读取。' },
  { id: 'pleInflight', label: '词嵌入表并行读取数', type: 'number', min: 1, max: 4096, engines: ['strata'], hint: '仅支持此选项的原生模型生效。' },
  { id: 'pleIo', label: '词嵌入表读取方式', type: 'enum', choices: [{value:'direct',label:'直接读取磁盘'}, {value:'mmap',label:'文件内存映射'}, {value:'ram',label:'全部载入内存'}], engines: ['strata'], hint: '大词嵌入表使用全部载入内存需要很多内存。' },
  { id: 'kv', label: '上下文缓存精度', type: 'enum', choices: ['fp16','fp8','int8','q4_0','k8v4'], engines: ['strata'], hint: '支持范围由所选引擎决定。' },
  { id: 'kvResident', label: '常驻显存的上下文词元数', type: 'number', min: 0, max: 1048576, engines: ['strata'], hint: '控制上下文缓存的显存占用。' },
];
export function validateModelOptions(engine, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模型参数格式不正确。');
  const next = {};
  for (const [id, value] of Object.entries(input)) {
    const field = MODEL_OPTION_FIELDS.find(f => f.id === id && f.engines.includes(engine));
    if (!field) throw new Error('此引擎不支持所选模型参数。');
    if (value == null || value === '') continue;
    if (field.type === 'number' && (!Number.isInteger(value) || value < field.min || value > field.max)) throw new Error(`${field.label} 应在 ${field.min} 到 ${field.max} 之间。`);
    if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${field.label} 应选择开启或关闭。`);
    if (field.type === 'enum' && !field.choices.some(v => (typeof v === 'string' ? v : v.value) === value)) throw new Error(`${field.label} 选项无效。`);
    next[id] = value;
  }
  return next;
}
