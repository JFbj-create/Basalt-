import test from 'node:test';
import assert from 'node:assert/strict';
import { requestMetrics } from '../server/basalt-request-metrics.mjs';
test('other engines remain in prefill before the first token and keep completed timing records',()=>{
 const i={id:'one'},r={id:'r',instanceId:'one',state:'generating',at:new Date(0).toISOString()};
 assert.equal(requestMetrics(i,[r]).live.state,'reading');
 assert.equal(requestMetrics(i,[{...r,phase:'generating',tps:12}]).live.tok_s,12);
 const out=requestMetrics(i,[{...r,state:'done',tokensIn:100,tokensOut:20,tps:12,promptTps:200,durationMs:2000},{...r,instanceId:'two'}]);
 assert.equal(out.live.state,'idle');assert.equal(out.requests.length,1);assert.equal(out.requests[0].prefill_tok_s_mean,200);
 assert.equal(out.live.prompt_total,undefined,'no fabricated percentage');
});
