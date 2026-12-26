import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const wanWorkflow = JSON.parse(readFileSync(new URL('./workflows/wan21-text-to-video.json', import.meta.url), 'utf8'));

export const WORKFLOW_SOURCES = [
  { id: 'tusi', name: '吐司', url: 'https://tusi.cn/workflows', description: '浏览吐司工作流，在原站下载 JSON 后导入。需要登录的资源请在原站登录。' },
  { id: 'runninghub', name: 'RunningHub', url: 'https://www.runninghub.cn/page-workflow?rh_home_source=3ffc9dd2-7b16-48af-ad36-83ab653b9615', description: '浏览图片、视频工作流，下载 JSON 后即可加入本地工作流库。' },
];

export function parseWorkflow(input) {
  let value = input;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > 12 * 1024 ** 2) throw new Error('工作流 JSON 超过 12 MB，请精简后再导入。');
    try { value = JSON.parse(value.replace(/^\uFEFF/, '')); } catch { throw new Error('文件不是有效的 JSON 工作流。'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请选择 ComfyUI 导出的 JSON 工作流。');
  const graph = Array.isArray(value.nodes) ? value : Array.isArray(value.workflow?.nodes) ? value.workflow : value.extra_pnginfo?.workflow;
  const candidate = value.prompt || value.output || value.extra_pnginfo?.prompt || (!graph ? value : null);
  const prompt = candidate && typeof candidate === 'object' && !Array.isArray(candidate) && Object.keys(candidate).length && Object.values(candidate).every(n => n && typeof n.class_type === 'string' && n.inputs && typeof n.inputs === 'object' && !Array.isArray(n.inputs)) ? candidate : null;
  if (graph && (!Array.isArray(graph.links) || graph.nodes.length > 4000 || graph.links.length > 20000)) throw new Error('工作流连线或节点数量无效。');
  if (!graph && !prompt) throw new Error('未找到 ComfyUI 节点。支持普通工作流 JSON 与 API 格式 JSON。');
  if (prompt && Object.keys(prompt).length > 4000) throw new Error('工作流节点过多。');
  return { graph: graph || null, prompt, original: value };
}

export function workflowSummary(item) {
  const parsed = parseWorkflow(item.document);
  const types = parsed.graph ? parsed.graph.nodes.map(n => n.type) : Object.values(parsed.prompt).map(n => n.class_type);
  return { id: item.id, name: item.name, kind: /video|wan|ltx|hunyuanvideo|animatediff|vhs_/i.test(types.join(' ')) ? 'video' : 'image', nodes: types.length, updatedAt: item.updatedAt, builtIn: !!item.builtIn, description: item.description || '' };
}

// Conversion is intentionally strict. Dynamic/custom widgets and subgraphs can
// always use the bundled original frontend's graphToPrompt through our bridge.
export function workflowToPrompt(document, info) {
  const parsed = parseWorkflow(document);
  if (parsed.prompt) {
    const result = structuredClone(parsed.prompt);
    for (const n of Object.values(result)) if (!info[n.class_type]) throw new Error(`缺少节点 ${n.class_type}。请在原版编辑器安装对应节点后重试。`);
    return result;
  }
  const graph = parsed.graph, nodes = new Map(graph.nodes.map(n => [String(n.id), n]));
  const links = new Map(graph.links.map(l => Array.isArray(l) ? [String(l[0]), { origin: String(l[1]), slot: l[2] }] : [String(l.id), { origin: String(l.origin_id), slot: l.origin_slot }]));
  function source(id, visited = new Set()) {
    if (visited.has(String(id))) throw new Error('工作流存在循环连线。');
    visited.add(String(id));
    const link = links.get(String(id)), node = link && nodes.get(link.origin);
    if (!node) throw new Error('工作流有断开的连线，请在原版编辑器检查。');
    if (node.type === 'Reroute') return source(node.inputs?.[0]?.link, visited);
    if (node.type === 'PrimitiveNode') return node.widgets_values?.[0];
    if (node.mode === 2 || node.mode === 4) throw new Error('此工作流包含停用或旁路节点，请用原版编辑器运行或重新导出 API 格式。');
    return [link.origin, link.slot];
  }
  const prompt = {};
  for (const node of graph.nodes) {
    if (['Reroute', 'PrimitiveNode', 'Note', 'MarkdownNote'].includes(node.type) || node.mode === 2) continue;
    if (node.mode === 4) throw new Error('旁路节点需要使用原版编辑器转换。');
    const schema = info[node.type];
    if (!schema) throw new Error(`缺少节点 ${node.type}。请在原版编辑器安装对应节点后重试。`);
    const definitions = { ...schema.input?.required, ...schema.input?.optional };
    const order = [...(schema.input_order?.required || Object.keys(schema.input?.required || {})), ...(schema.input_order?.optional || Object.keys(schema.input?.optional || {}))];
    const inputs = {}, widgets = node.widgets_values || [], objectWidgets = !Array.isArray(widgets);
    let at = 0;
    for (const name of order) {
      const [type, options = {}] = definitions[name] || [], linked = node.inputs?.find(i => i.name === name);
      const widget = (Array.isArray(type) || ['INT', 'FLOAT', 'STRING', 'BOOLEAN'].includes(type)) && (!options.forceInput || linked?.widget);
      if (widget) {
        const value = objectWidgets ? widgets[name] : widgets[at++];
        if (value !== undefined) inputs[name] = value;
        if (!objectWidgets && ['seed', 'noise_seed'].includes(name) && ['fixed', 'increment', 'decrement', 'randomize'].includes(widgets[at])) at++;
      }
      if (linked?.link != null) inputs[name] = source(linked.link);
    }
    if (!objectWidgets && at !== widgets.length) throw new Error(`节点 ${node.type} 使用自定义参数，请在“原版编辑器”打开并保存，自动保留完整运行参数。`);
    prompt[String(node.id)] = { class_type: node.type, inputs, _meta: { title: node.title || schema.display_name || node.type } };
  }
  if (!Object.keys(prompt).length) throw new Error('工作流没有可运行的节点。');
  return prompt;
}

export function workflowWithPrompt(document, prompt, info) {
  const parsed = parseWorkflow(document);
  if (!parsed.graph) return prompt;
  const graph = structuredClone(parsed.graph);
  for (const node of graph.nodes) {
    const inputs = prompt[String(node.id)]?.inputs, schema = info[node.type];
    if (!inputs || !schema) continue;
    const defs = {...schema.input?.required,...schema.input?.optional};
    const order = [...(schema.input_order?.required || Object.keys(schema.input?.required || {})),...(schema.input_order?.optional || Object.keys(schema.input?.optional || {}))];
    let at = 0;
    for (const name of order) {
      const [type, options = {}] = defs[name] || [], linked = node.inputs?.find(i=>i.name===name);
      if (!(Array.isArray(type)||['INT','FLOAT','STRING','BOOLEAN'].includes(type)) || options.forceInput && !linked?.widget) continue;
      if (Array.isArray(node.widgets_values)) {
        if (inputs[name] !== undefined && !Array.isArray(inputs[name])) node.widgets_values[at] = inputs[name];
        at++;
        if (['seed','noise_seed'].includes(name) && ['fixed','increment','decrement','randomize'].includes(node.widgets_values[at])) at++;
      } else if (node.widgets_values && inputs[name] !== undefined && !Array.isArray(inputs[name])) node.widgets_values[name] = inputs[name];
    }
  }
  return { workflow: graph, prompt };
}

export function builtInWorkflows() {
  const prompt = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: '', weight_dtype: 'default' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: '', clip_name2: '', type: 'flux', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: '' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '一只坐在窗边的猫，温暖的阳光，细腻的毛发', clip: ['2', 0] } },
    '5': { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: 3.5 } },
    '6': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    '7': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '8': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0], seed: 1, steps: 20, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'Basalt' } },
  };
  const checkpoint = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '一幅宁静的山水画，晨光，精细细节', clip: ['9', 0] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: '模糊，低画质', clip: ['9', 0] } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: '' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '6': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['5', 0], seed: 1, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
    '7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['4', 0] } },
    '8': { class_type: 'SaveImage', inputs: { images: ['7', 0], filename_prefix: 'Basalt' } },
    '9': { class_type: 'CLIPLoader', inputs: { clip_name: '', type: 'stable_diffusion', device: 'default' } },
  };
  return [
    { id: 'builtin-sd', name: '基础文生图 · SD 1.5 / 2.x', builtIn: true, description: '适合完整 Checkpoint + 对应外置 VAE + 对应外置 CLIP。SDXL、SD3 等请导入模型作者提供的匹配工作流。', document: checkpoint },
    { id: 'builtin-flux', name: '基础文生图 · FLUX.1', builtIn: true, description: '选择 FLUX.1 扩散模型与 VAE，文本编码器依次为 CLIP-L、T5XXL（需两个）。GGUF 需要相应插件和工作流；其他架构请导入作者提供的 JSON。', document: prompt },
    { id: 'builtin-wan21', name: '基础文生视频 · WAN 2.1 1.3B', builtIn: true, description: 'ComfyUI 官方本地文生视频流程。需要 WAN 2.1 T2V 1.3B 模型、wan_2.1_vae 和 UMT5-XXL 编码器。默认 832×480、33 帧；首次使用保留默认参数。', document: wanWorkflow },
  ];
}

export function createWorkflowRecord(name, document) {
  document = parseWorkflow(document).original;
  const clean = String(name || '我的工作流').trim().slice(0, 120);
  return { id: randomUUID(), name: clean || '我的工作流', document, updatedAt: new Date().toISOString() };
}
