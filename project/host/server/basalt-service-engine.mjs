/** Connect a local service and infer its model from the chosen model's path/name. */
const modelKey=value=>String(value||'').replaceAll('\\','/').replace(/\/(?:config\.json|model[^/]*\.safetensors)$/i,'').replace(/\/+$/,'').split('/').at(-1).replace(/\.(?:gguf|basalt|strata|waste|warp)$/i,'').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g,'');
export async function discoverServiceModels(config,{fetcher=fetch,signal}={}) {
  const response=await fetcher(config.endpoint+'/v1/models',{headers:config.apiKey?{authorization:`Bearer ${config.apiKey}`}:{},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000)});
  if(!response.ok)throw new Error(`本机引擎服务检查失败（HTTP ${response.status}），请检查服务或认证。`);
  const body=await response.json();if(!Array.isArray(body.data))throw new Error('服务没有返回有效模型列表。');return body.data.filter(m=>typeof m.id==='string'&&m.id);
}
export function selectServiceModel(models,config,pack={}) {
  if(config.serviceModel){const exact=models.find(m=>m.id===config.serviceModel);if(!exact)throw new Error(`服务未列出模型“${config.serviceModel}”，请在引擎设置重新选择。`);return exact;}
  const keys=new Set([pack.path,pack.name,pack.alias].filter(Boolean).map(modelKey));
  const matching=models.filter(model=>keys.has(modelKey(model.id))||[model.root,model.path,model.name].some(value=>value&&keys.has(modelKey(value))));
  if(matching.length===1)return matching[0];
  if(!matching.length&&models.length===1)return models[0];
  if(!models.length)throw new Error('本机引擎尚未加载模型，请先启动对应服务。');
  throw new Error('发现多个服务模型，未能唯一匹配。请在引擎设置点击“检测服务模型”后下拉选择，无需手填 ID。');
}
export async function connectServiceEngine(def,config,{fetcher=fetch,signal,model}={}) {
  let models;try{models=await discoverServiceModels(config,{fetcher,signal});}catch(error){if(signal?.aborted)throw error;const message=/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|UND_ERR|ECONNRESET|TimeoutError|timed out/i.test(`${error.name} ${error.message} ${error.cause?.code}`)?`本机服务 ${config.endpoint} 没有响应。${def.id==='zwaan'?'此安装包未包含 Windows Zwaan 运行程序；需要先在 Linux / WSL 部署并启动 zwaand，再到“设置 → 推理引擎”检测服务模型。Qwen4 模型可改选 Strata；Zwaan 原生后端不支持此架构。':'请先在对应环境部署并启动服务，再到引擎设置检测服务模型。'}客户端已保留当前模型和参数。`:error.message;const failure=new Error(`${def.name}：${message||'尚未启动，请先在对应环境启动服务。'}`);failure.code='ENGINE_SERVICE_UNAVAILABLE';throw failure;}
  const selected=selectServiceModel(models,config,model),context=Number(selected.max_model_len??selected.context_length??selected.max_context_length);
  return{baseUrl:config.endpoint,port:Number(new URL(config.endpoint).port||80),apiModelId:selected.id,key:config.apiKey||'',serviceConnection:true,external:true,...(Number.isInteger(context)&&context>0?{context,contextVerified:true}:{contextVerified:false})};
}
