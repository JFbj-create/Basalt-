/** Model constraints for the bundled classic PowerInfer build and service engines. */
export function modelEngineCompatibility(model, engine, definitions = []) {
  const def = definitions.find(item => item.id === engine), format = model.format || model.path?.split('.').at(-1)?.toLowerCase();
  if (def && !def.formats.includes(format)) return { supported: false, reason: `${def.name} 不支持 .${format}。` };
  const architecture = String(model.architecture || '').toLowerCase();
  if (engine === 'powerinfer') {
    if (!['llama', 'falcon'].includes(architecture)) return { supported: false, reason: `包内 PowerInfer 经典版不支持 ${architecture || '尚未识别的'} 架构。它不能加载此 Qwen / PLE 模型；${model.strataConfig ? '此模型已准备 Strata 配置，请选择 Strata。' : '请选择支持此架构的 Strata 或较新 llama.cpp 引擎。'}`, recommendedEngine: model.strataConfig ? 'strata' : 'llama.cpp' };
    if (model.tensorTypes?.some(type => ![0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(type))) return { supported: false, reason: '包内 PowerInfer 经典版不支持此模型使用的 IQ / BF16 等新张量格式，请选择较新 llama.cpp 或 Strata。', recommendedEngine: model.strataConfig ? 'strata' : 'llama.cpp' };
    if (model.hasPleTensors) return { supported: false, reason: '包内 PowerInfer 不支持 PLE 张量，请选择 Strata。', recommendedEngine: 'strata' };
  }
  return { supported: true, ...(def?.service ? { requiresService: true, reason: `${def.name} 需要单独部署并启动的本机服务，安装客户端不会启动该服务。` } : {}) };
}

export function preferredModelEngine(model, fallback) {
  if (model.strataConfig && /^qwen4/i.test(model.architecture || '')) return 'strata';
  return fallback;
}
