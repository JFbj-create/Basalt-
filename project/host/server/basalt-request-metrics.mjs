/** Request facts for engines without Strata's JSON dashboard. No synthetic prefill percentage. */
export function requestMetrics(instance, requests, now = Date.now()) {
  const rows = requests.filter(r => r.instanceId === instance.id).sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
  const active = rows.filter(r => ['queued','generating'].includes(r.state));
  const current = active.find(r => r.state === 'generating');
  const done = rows.filter(r => ['done','error'].includes(r.state));
  const live = {state: current ? current.phase ?? 'reading' : 'idle', running: current ? 1 : 0, queued: active.filter(r=>r.state==='queued').length,
    tok_s: current?.tps ?? null, prefill_tok_s_mean: current?.promptTps ?? null,
    generated: current?.tokensOut ?? null, prompt_tokens: current?.tokensIn ?? null};
  const history = instance.metrics?.history ?? {tok_s:[],prefill_tok_s_mean:[]};
  return {time:now/1000,live,requests:done.map(r=>({id:r.id,time:Date.parse(r.at)/1000,prompt_tokens:r.tokensIn,output_tokens:r.tokensOut,
    reused:r.cachedTokens,decode_tok_s:r.tps,prefill_tok_s_mean:r.promptTps,duration_s:r.durationMs/1000,finish:r.finishReason,error:r.error})),
    history:{tok_s:[...(history.tok_s??[]),live.tok_s].slice(-60),prefill_tok_s_mean:[...(history.prefill_tok_s_mean??[]),live.prefill_tok_s_mean].slice(-60)},telemetryLimited:true};
}
