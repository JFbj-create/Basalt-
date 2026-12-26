/** Optional engines. Installation and runtime protocols are deliberately separate. */
export const OPTIONAL_ENGINES = [
  { id: 'amperite', name: 'Amperite（RTX 30 系列）', repo: 'Artiik373/amperite', formats: ['basalt'], program: 'basalt.exe', family: 'basalt', backends: ['CUDA sm_86'], summary: 'Basalt Ampere 分支', description: '面向 RTX 30 / Ampere sm_86 的 Basalt 分支，使用原生 .basalt 模型包。上游暂未发布 Windows 二进制包，需要本机编译。', installation: 'source', hardware: 'sm86' },
  { id: 'basalt-ada', name: 'Basalt Ada（RTX 40 系列）', repo: 'KurrynDev13/Basalt-Ada', formats: ['basalt'], program: 'basalt.exe', family: 'basalt', backends: ['CUDA sm_89'], summary: 'Basalt Ada 分支', description: '面向 RTX 40 / Ada sm_89 的 Basalt 分支；安装完整独立环境，使用 .basalt 模型包。', assetPattern: '^basalt-.*-windows-x64\\.zip$', hardware: 'sm89' },
  { id: 'seppia', name: 'Seppia', repo: 'sfumato-ai/seppia', formats: ['gguf', 'safetensors', 'exl3'], program: 'seppia.exe', backends: ['CUDA sm_86 / sm_89 / sm_120'], summary: '弹性 KV 与 GPU / 内存缓存', description: '独立 C++ / CUDA 推理，支持 GGUF、Safetensors 与 EXL3。使用 BUSL-1.1 许可证，商业使用限制请查阅上游许可。', assetPattern: '^seppia-windows-x86_64-cu128\\.zip$', port: 8003 },
  { id: 'polystrata', name: 'PolyStrata', repo: 'simplexai-labs/PolyStrata', formats: ['gguf'], program: 'strata-poly.exe', backends: ['CUDA', 'CPU/GPU 专家分层'], summary: 'PolyStrata 原生推理引擎', description: '安装 strata-poly 原生引擎及其配套服务端；使用 GGUF，模型架构和分词器须受上游支持。', assetPattern: '^strata-poly-windows-x64-[a-f0-9]+\\.zip$', supportSource: true },
  { id: 'magnitude', name: 'Magnitude', repo: 'magnitudedev/magnitude', formats: ['gguf'], program: 'magnitude.exe', service: true, installableService: true, backends: ['CUDA', 'Vulkan', 'CPU', 'GPU / RAM / SSD 分层'], summary: '硬件自适应分层推理服务', description: '安装官方 CLI 完整包。首次安装后在引擎设置启动服务、扫描模型目录并选择服务模型；由 Magnitude 原生调度 GPU / 内存缓存。', assetPattern: '^magnitude-cli-only-windows-x64-msvc\\.tar\\.gz$', endpoint: 'http://127.0.0.1:4141', port: 4141 },
  { id: 'qengine', name: 'QEngine', repo: 'bpx03/QEngine', formats: ['safetensors'], program: 'python.exe', backends: ['CUDA RTX 30 / 40 / 50'], summary: '原生 CUDA 与多对话 KV 归档', description: '安装官方便携包和独立 Python 环境；需要 QEngine 已转换的模型目录，不直接使用普通 GGUF 或 Basalt 权重。', assetPattern: '^QEngine-.*-win-x64\\.zip$' },
  { id: 'ninfer', name: 'NInfer', repo: 'Neroued/ninfer', formats: ['ninfer'], program: '', service: true, backends: ['Linux / WSL', 'RTX 5090 / DGX Spark'], summary: 'NInfer 原生模型服务', description: '上游仅提供 Linux 构建流程，使用 .ninfer 模型。Windows 客户端可连接已部署的 WSL / Linux 服务。', endpoint: 'http://127.0.0.1:8080', port: 8080, installation: 'external', unavailableReason: '上游没有 Windows 安装包；请先在 WSL / Linux 部署，再连接服务。' },
];

export const isBasaltFamily = id => id === 'basalt' || OPTIONAL_ENGINES.some(e => e.id === id && e.family === 'basalt');

/** Report actual backend capabilities; never advertise active paging for an API-only backend. */
export function kvCapability(id) {
  if (isBasaltFamily(id)) return { mode: 'native-elastic', gpu: true, host: 'idle-session', label: '弹性显存 KV / 空闲对话内存缓存', activePaging: false };
  if (id === 'seppia') return { mode: 'native-elastic', gpu: true, host: 'idle-prefix', label: '弹性显存 KV / 内存前缀驻留', activePaging: false };
  if (id === 'strata' || id === 'polystrata') return { mode: 'native', gpu: true, host: 'native', label: '原生 GPU / 内存调度（依架构与版本）', activePaging: false };
  if (id === 'magnitude' || id === 'qengine') return { mode: 'native', gpu: true, host: 'native', label: '引擎原生内存分层与多对话缓存', activePaging: false };
  if (id === 'llama.cpp' || id === 'ollama' || id === 'koboldcpp') return { mode: 'backend-allocation', gpu: true, host: 'backend-allocation', label: '后端自动分配；不支持透明迁移活跃 KV 页', activePaging: false };
  return { mode: 'external', gpu: null, host: 'external', label: '由部署的服务管理 KV 缓存', activePaging: false };
}

export function engineHardwareIssue(def, cards = []) {
  if (!def.hardware) return null;
  const names = cards.map(c => c.name || '').join(' ');
  if (!cards.length) return '尚未检测到兼容显卡。';
  if (def.hardware === 'sm86' && !/RTX\s*(?:30\d\d|A[23456]000)/i.test(names)) return '此分支需要 Ampere sm_86 显卡（RTX 30 / 部分 RTX A 系列）。';
  if (def.hardware === 'sm89' && !/RTX\s*(?:40\d\d|[2456]000\s+Ada)/i.test(names)) return '此分支需要 Ada sm_89 显卡（RTX 40 / RTX Ada 系列）。';
  return null;
}
