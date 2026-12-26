import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { createLlmProxy } from '../server/agent/llm-shape.mjs';
import { localSessionModel, apply } from '../server/agent/plugins/strata-context.mjs';

test('the real adapter model lookup gains local affinity without mutating remote defaults', async () => {
  const original = Object.freeze({ id: 'model', compat: Object.freeze({ supportsStore: false }), contextWindow: 32768 });
  const adapter = { modelOf:()=>original, async *streamWithSnapshot(o,s) { yield this.modelOf(s,o.provider,o.model); } };
  const llm = { adapters: new Map([['strata-local~s0', { adapter }]]), prepareCall: async()=>({}) };
  apply({llm, inject:()=>{}});
  await llm.prepareCall({provider:'strata-local~s0'});
  const [model] = await Array.fromAsync(adapter.streamWithSnapshot({provider:'strata-local~s0',model:'model'},{}));
  assert.equal(model.compat.sendSessionAffinityHeaders,true);
  assert.equal(model.compat.sessionAffinityFormat,'openrouter');
  assert.equal(original.compat.sendSessionAffinityHeaders,undefined);
  assert.equal(localSessionModel(original,'api-remote'),original);
});

test('successive agent requests map to the same chat; distinct chats remain isolated', async t => {
  const received=[];
  const upstream=http.createServer(async(req,res)=>{
    let body=''; for await (const chunk of req) body+=chunk;
    received.push({headers:req.headers,body:JSON.parse(body)});
    res.writeHead(200,{'content-type':'application/json'});res.end('{}');
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const proxy=createLlmProxy({targetOf:()=>`http://127.0.0.1:${upstream.address().port}/v1`,samplingNow:()=>null,
    sessionOf:id=>({'harness-a':'chat-a','harness-b':'chat-b'}[id]??id)});
  const server=http.createServer((req,res)=>proxy(req,res,'strata-local~s0','/v1/chat/completions'));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();upstream.closeAllConnections();upstream.close();});
  const payload={model:'local',messages:[{role:'user',content:'hello'}],stream:false};
  for(const id of ['harness-a','harness-b','harness-a']) {
    const response=await fetch(`http://127.0.0.1:${server.address().port}`,{method:'POST',headers:{'content-type':'application/json','x-session-id':id},body:JSON.stringify(payload)});
    assert.equal(response.status,200);await response.text();
  }
  assert.deepEqual(received.map(r=>r.headers['x-session-id']),['chat-a','chat-b','chat-a']);
  assert.ok(received.every(r=>r.headers['x-session-conversations']==='1'));
  assert.deepEqual(received[0].body.messages,payload.messages);
});
