/** Request facts for engines without Strata's JSON dashboard. No synthetic prefill percentage. */
export function requestMetrics(instance, requests, now = Date.now()) {
  const rows = requests.filter(r => r.instanceId === instance.id).sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
  const active = rows.filter(r => ['queued','generating'].includes(r.state));
  const running = active.filter(r => r.state === 'generating');
  const done = rows.filter(r => ['done','error'].includes(r.state));
  const sum = (list, key) => { const values = list.map(r => r[key]).filter(n => typeof n === 'number' && Number.isFinite(n) && n >= 0); return values.length ? values.reduce((a, b) => a + b, 0) : null; };
  const live = {state: running.length ? running.some(r => ['thinking', 'generating'].includes(r.phase)) ? 'generating' : 'reading' : instance.status === 'loading' ? 'loading' : 'idle', running: running.length, queued: active.length - running.length,
    tok_s: sum(running, 'tps'), prefill_tok_s_mean: sum(running, 'promptTps'),
    generated: sum(running, 'tokensOut'), prompt_tokens: sum(running, 'tokensIn')};
  const history = instance.metrics?.history ?? {tok_s:[],prefill_tok_s_mean:[]};
  return {time:now/1000,live,requests:done.map(r=>({id:r.id,time:Date.parse(r.at)/1000,prompt_tokens:r.tokensIn,output_tokens:r.tokensOut,
    reused:r.cachedTokens,prompt_read:r.promptRead,prompt_ms:r.promptMs,decode_ms:r.decodeMs,decode_tok_s:r.tps,prefill_tok_s_mean:r.promptTps,duration_s:Number.isFinite(r.durationMs)?r.durationMs/1000:null,finish:r.finishReason,error:r.error})),
    history:{tok_s:[...(history.tok_s??[]),live.tok_s].slice(-60),prefill_tok_s_mean:[...(history.prefill_tok_s_mean??[]),live.prefill_tok_s_mean].slice(-60)},telemetryLimited:true};
}
