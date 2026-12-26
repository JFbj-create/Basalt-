/** Text-only OpenAI adapter for PowerInfer's original /completion server. */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readGGUF } from './gguf.mjs';
import { modelEngineCompatibility } from './basalt-engine-compatibility.mjs';

export function assertPowerInferModel(file) {
  const info=readGGUF(file),compatible=modelEngineCompatibility({format:'gguf',path:file,architecture:info.metadata['general.architecture'],tensorTypes:info.tensorTypes,hasPleTensors:info.hasPleTensors},'powerinfer');
  if(!compatible.supported)throw new Error(compatible.reason);
  return info;
}

export function powerInferRequest(body) {
  if (body.tools?.length || body.tool_choice && body.tool_choice !== 'none') throw new Error('当前 PowerInfer 兼容接口不支持工具调用，请使用纯文本对话或选择 llama.cpp / Ollama。');
  if (!Array.isArray(body.messages) || !body.messages.length) throw new Error('请提供文本消息。');
  const prompt = body.messages.map(message => {
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string') throw new Error('PowerInfer 当前仅接受文本对话，不支持图片或工具消息。');
    return `${message.role === 'developer' ? 'system' : message.role}: ${message.content}`;
  }).join('\n\n') + '\n\nassistant:';
  const limit = body.max_completion_tokens ?? body.max_tokens ?? 512;
  if (!Number.isInteger(limit) || limit < 1 || limit > 32768) throw new Error('生成长度应为 1 到 32768。');
  const request = { prompt, n_predict: limit, stream: body.stream === true };
  for (const [from, to] of [['temperature','temperature'],['top_p','top_p'],['presence_penalty','presence_penalty'],['frequency_penalty','frequency_penalty'],['seed','seed']]) if (Number.isFinite(body[from])) request[to] = body[from];
  if (body.stop !== undefined) { const stops=typeof body.stop==='string'?[body.stop]:body.stop; if(!Array.isArray(stops)||stops.some(value=>typeof value!=='string'))throw new Error('停止词格式无效。'); request.stop=stops; }
  return request;
}
export function powerInferResult(value, model, id = `chatcmpl-${randomUUID()}`) {
  const prompt = Number(value.tokens_evaluated ?? value.timings?.prompt_n) || 0, completion = Number(value.tokens_predicted ?? value.timings?.predicted_n) || 0;
  return { id, object:'chat.completion', created:Math.floor(Date.now()/1000), model, choices:[{index:0,message:{role:'assistant',content:String(value.content || '')},finish_reason:value.stopped_limit?'length':'stop'}], usage:{prompt_tokens:prompt,completion_tokens:completion,total_tokens:prompt+completion} };
}
export async function startPowerInfer({ executable, model, alias, context = 2048, threads = 4, parallel = 1, port, spawnProcess = spawn, fetcher = fetch }) {
  assertPowerInferModel(model);
  const reservation = http.createServer();await new Promise((done, fail)=>{reservation.once('error',fail);reservation.listen(0,'127.0.0.1',done);});
  const nativePort = reservation.address().port;await new Promise(done=>reservation.close(done));
  const native = `http://127.0.0.1:${nativePort}`;
  const child=spawnProcess(executable,['--model',model,'--alias',alias,'--ctx-size',String(context),'--threads',String(threads),'--parallel',String(Math.max(1,Math.min(6,Number(parallel)||1))),'--host','127.0.0.1','--port',String(nativePort)],{cwd:dirname(executable),windowsHide:true,stdio:['ignore','inherit','inherit']});
  let ready=false,stopped=false;
  const json=(res,code,body)=>{res.writeHead(code,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));};
  const server=http.createServer(async(req,res)=>{
    const cancel=new AbortController();res.once('close',()=>{if(!res.writableEnded)cancel.abort();});
    try {
      if(!ready)return json(res,503,{error:{message:'PowerInfer 正在加载模型。'}});
      if(req.method==='GET'&&req.url==='/health')return json(res,200,{status:'ok'});
      if(req.method==='GET'&&req.url==='/v1/models')return json(res,200,{object:'list',data:[{id:alias,object:'model',owned_by:'powerinfer',context_length:context}]});
      if(req.method!=='POST'||!['/v1/chat/completions','/tokenize'].includes(req.url))return json(res,404,{error:{message:'不支持的 PowerInfer 接口。'}});
      const chunks=[];let size=0;for await(const bytes of req){size+=bytes.length;if(size>2*1024**2)throw new Error('请求过大。');chunks.push(bytes);}
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(req.url==='/tokenize'){const response=await fetcher(native+'/tokenize',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:cancel.signal});return json(res,response.status,await response.json());}
      const request=powerInferRequest(body),response=await fetcher(native+'/completion',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:cancel.signal});
      if(!response.ok)throw new Error(`PowerInfer 返回 HTTP ${response.status}：${(await response.text()).slice(0,1000)}`);
      if(!request.stream)return json(res,200,powerInferResult(await response.json(),alias));
      const id=`chatcmpl-${randomUUID()}`,created=Math.floor(Date.now()/1000);
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache'});
      const send=(delta,finish=null,usage)=>res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created,model:alias,choices:[{index:0,delta,finish_reason:finish}],...(usage?{usage}:{})})+'\n\n');
      send({role:'assistant',content:''});let pending='';const decoder=new TextDecoder();
      for await(const bytes of response.body){pending+=decoder.decode(bytes,{stream:true}).replaceAll('\r\n','\n');let at;while((at=pending.indexOf('\n\n'))>=0){const event=pending.slice(0,at);pending=pending.slice(at+2);const data=event.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');if(!data)continue;const value=JSON.parse(data);if(value.content)send({content:String(value.content)});if(value.stop)send({},value.stopped_limit?'length':'stop',powerInferResult(value,alias).usage);}}
      res.end('data: [DONE]\n\n');
    }catch(error){if(!res.headersSent)json(res,400,{error:{message:error.message,type:'invalid_request_error'}});else res.end();}
  });
  await new Promise((done, fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',done);});
  const failed=new Promise((_,reject)=>{child.once('error',reject);child.once('exit',code=>{if(!stopped)reject(new Error(`PowerInfer 启动失败（${code}）。`));});});
  const wait=async()=>{const deadline=Date.now()+180000;while(!stopped&&Date.now()<deadline){try{const response=await fetcher(native+'/props',{signal:AbortSignal.timeout(1000)});if(response.ok){ready=true;return;}}catch{}await new Promise(done=>setTimeout(done,250));}throw new Error('PowerInfer 加载超时或已停止。');};
  const close=()=>{stopped=true;ready=false;server.closeAllConnections();server.close();child.kill();};
  try{await Promise.race([wait(),failed]);}catch(error){close();throw error;}
  child.once('exit',()=>{ready=false;server.close();});
  return { server, child, close, port, nativePort };
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2),get=name=>args[args.indexOf(name)+1];
  try {const gateway=await startPowerInfer({executable:get('--engine'),model:get('--model'),alias:get('--alias'),context:Number(get('--context')),threads:Number(get('--threads')),parallel:Number(get('--parallel')),port:Number(get('--port'))});for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{gateway.close();process.exit(0);});}
  catch(error){process.stderr.write(error.message+'\n');process.exitCode=1;}
}
