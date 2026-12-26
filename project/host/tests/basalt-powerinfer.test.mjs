import test from 'node:test';
import assert from 'node:assert/strict';
import { powerInferRequest,powerInferResult } from '../server/basalt-powerinfer.mjs';
import { powerInferLauncher, verifyEngineOptions } from '../server/basalt-engines.mjs';
test('PowerInfer adapter preserves roles and sampling while refusing unsupported image and tool requests',()=>{
 const request=powerInferRequest({messages:[{role:'system',content:'Answer briefly.'},{role:'user',content:'Hello'}],max_tokens:16,temperature:0,top_p:0.8,stream:true});
 assert.match(request.prompt,/system: Answer briefly\./);assert.match(request.prompt,/user: Hello\n\nassistant:$/);assert.equal(request.n_predict,16);assert.equal(request.temperature,0);assert.equal(request.stream,true);
 assert.throws(()=>powerInferRequest({messages:[{role:'user',content:[{type:'image_url'}]}]}),/文本/);
 assert.throws(()=>powerInferRequest({messages:[{role:'user',content:'Hi'}],tools:[{}]}),/工具/);
 assert.throws(()=>powerInferRequest({messages:[{role:'user',content:'Hi'}],max_tokens:-1}),/长度/);
});
test('PowerInfer response carries native generated text, counts and actual stopping reason',()=>{
 const result=powerInferResult({content:'Hello!',tokens_evaluated:8,tokens_predicted:3,stopped_limit:true},'test');
 assert.equal(result.choices[0].message.content,'Hello!');assert.equal(result.choices[0].finish_reason,'length');assert.deepEqual(result.usage,{prompt_tokens:8,completion_tokens:3,total_tokens:11});
});
test('PowerInfer launch passes the selected slot count and verifies a parallel-capable binary',async()=>{
 const launch=powerInferLauncher({path:'model.gguf',alias:'fixture',max_context:8192,max_running:6},{context:8192,threads:4,parallel:6,port:18500},'powerinfer.exe');
 assert.equal(launch.args[launch.args.indexOf('--parallel')+1],'6');
 await assert.doesNotReject(verifyEngineOptions('powerinfer','powerinfer.exe',{},async()=>({stdout:'--model --parallel',stderr:''})));
 await assert.rejects(verifyEngineOptions('powerinfer','powerinfer.exe',{},async()=>({stdout:'--model',stderr:''})),/启动参数验证失败/);
});
