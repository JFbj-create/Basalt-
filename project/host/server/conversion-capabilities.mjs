/** Converter adapters describe real weight transforms, separately from launch settings. */
export const CONVERSION_ADAPTERS = Object.freeze({
  basalt: {
    architectures: ['qwen4exp', 'qwen3next', 'qwen35moe', 'qwen38moe', 'deepseek41', 'glm5next'],
    passes: ['原生权重池编码', '专家权重交错布局', '重复权重去除', '分区与源张量校验'],
    companions: { qwen4exp: ['mtp', 'ple', 'mmproj'] },
  },
  strata: {
    architectures: ['qwen4exp', 'qwen3next'],
    passes: ['主干与草稿权重拆分', '原生权重池编码', '专家权重索引', '附件与输出完整性检查'],
    companions: { qwen4exp: ['mtp', 'ple', 'mmproj'] },
  },
});

export function conversionCapability(target, info, tokenizerError = '') {
  const adapter = CONVERSION_ADAPTERS[target];
  let reason = '';
  if (!adapter?.architectures.includes(info.architecture)) reason = `${info.architecture} 架构尚无对应的 ${target} 权重转换路径。`;
  else if (target === 'strata' && info.architecture === 'qwen4exp' && info.files.length > 1) reason = '当前 Strata 的 Qwen4 转换需要单文件 GGUF。';
  else reason = tokenizerError;
  return { supported: !reason, reason, passes: adapter?.passes ?? [], embeddedCompanions: adapter?.companions[info.architecture] ?? [] };
}
