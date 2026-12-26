import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPluginMarket, parseMcpConfig, pluginFetch, PLUGIN_SOURCES } from '../server/basalt-plugin-market.mjs';
import { readPluginZip, zipCrc } from '../server/basalt-plugin-zip.mjs';
const response = body => new Response(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
function fixture(t, fetcher) { const root=mkdtempSync(join(tmpdir(),'basalt-plugins-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const market=createPluginMarket({directory:join(root,'market'),skillsDirectory:join(root,'skills'),fetcher});t.after(()=>market.close());return {market,root}; }
function zip(entries) {
  const local=[],central=[];let offset=0;
  for(const [name,value,mode]of entries){const filename=Buffer.from(name),content=Buffer.from(value),head=Buffer.alloc(30);head.writeUInt32LE(0x04034b50);head.writeUInt16LE(20,4);head.writeUInt32LE(zipCrc(content),14);head.writeUInt32LE(content.length,18);head.writeUInt32LE(content.length,22);head.writeUInt16LE(filename.length,26);local.push(head,filename,content);const entry=Buffer.alloc(46);entry.writeUInt32LE(0x02014b50);entry.writeUInt16LE(20,6);entry.writeUInt32LE(zipCrc(content),16);entry.writeUInt32LE(content.length,20);entry.writeUInt32LE(content.length,24);entry.writeUInt16LE(filename.length,28);entry.writeUInt32LE(((mode||0o100644)<<16)>>>0,38);entry.writeUInt32LE(offset,42);central.push(entry,filename);offset+=head.length+filename.length+content.length;}
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...local,directory,end]);
}
const skill='---\nname: sample\ndescription: Sample skill\n---\n\nUse assets/reference.txt for this task.\n';
const wait = async (market,id) => {for(let n=0;n<200;n++){const job=market.list().find(j=>j.id===id);if(job?.state!=='running')return job;await new Promise(r=>setTimeout(r,5));}throw new Error('Install did not finish');};

test('a nested local ZIP installs instructions and attachments atomically into the skills library',async t=>{
  const {market,root}=fixture(t);const data=zip([['sample/SKILL.md',skill],['sample/assets/reference.txt','reference'],['sample/scripts/check.js','throw new Error("must never execute during install")']]);
  const result=await market.upload(data);const folder=join(root,'skills',result.result.id.slice(3));assert.equal(readFileSync(join(folder,'SKILL.md'),'utf8'),skill);assert.equal(readFileSync(join(folder,'assets/reference.txt'),'utf8'),'reference');assert.ok(existsSync(join(folder,'scripts/check.js')));assert.rejects(()=>market.upload(data),/已在技能库/);assert.equal(readdirSync(join(root,'market')).filter(n=>n.startsWith('stage-')).length,0);
});
test('ZIP traversal, Windows aliases, symbolic links, duplicate names and corrupted bytes are rejected',()=>{
  for(const name of ['../escape','/escape','C:/escape','folder\\escape','NUL.txt','dir /file','dir/../file'])assert.throws(()=>readPluginZip(zip([[name,'test']])));
  assert.throws(()=>readPluginZip(zip([['link','target',0o120777]])),/链接/);assert.throws(()=>readPluginZip(zip([['A.txt','one'],['a.txt','two']])),/重复/);
  const bad=zip([['SKILL.md',skill]]);bad[30+8]^=1;assert.throws(()=>readPluginZip(bad),/校验/);
});
test('ZIP without a skill never creates a usable library entry',async t=>{const {market,root}=fixture(t);await assert.rejects(()=>market.upload(zip([['README.md','Only docs']])) ,/SKILL.md/);assert.deepEqual(readdirSync(join(root,'skills')),[]);});
test('store install uses the registry artifact and digest, deduplicates clicks and survives a restart',async t=>{
  const archive=zip([['SKILL.md',skill],['assets/reference.txt','ok']]);let downloadCount=0;
  const fetcher=async input=>{const url=String(input);if(url.includes('/manifest'))return response({artifact:{url:'https://skillstore.io/artifact.zip',sha256:createHash('sha256').update(archive).digest('hex')}});if(url.endsWith('artifact.zip')){downloadCount++;return response(archive);}if(url.endsWith('.md'))return response(skill);return response({data:{slug:'sample',name:'sample',description:'Sample'}});};
  const {market,root}=fixture(t,fetcher),first=market.install('skillstore','sample'),second=market.install('skillstore','sample');assert.equal(first.id,second.id);const job=await wait(market,first.id);assert.equal(job.state,'done',job.message);assert.equal(downloadCount,1);market.close();const reopened=createPluginMarket({directory:join(root,'market'),skillsDirectory:join(root,'skills'),fetcher});t.after(()=>reopened.close());assert.equal((await reopened.detail('skillstore','sample')).installed,true);
});
test('a failed official digest leaves no installed skill',async t=>{
  const archive=zip([['SKILL.md',skill]]);const {market,root}=fixture(t,async input=>String(input).includes('/manifest')?response({artifact:{url:'https://skillstore.io/artifact.zip',sha256:'a'.repeat(64)}}):String(input).endsWith('.zip')?response(archive):String(input).endsWith('.md')?response(skill):response({data:{slug:'sample',name:'Sample'}}));const job=await wait(market,market.install('skillstore','sample').id);assert.equal(job.state,'error');assert.match(job.message,/SHA-256/);assert.deepEqual(readdirSync(join(root,'skills')),[]);
});
test('MCP installation registers tools only while its corresponding skill is enabled',async t=>{
  const html='<h1>Browser</h1><meta name="description" content="Automate browser"><code>{&quot;mcpServers&quot;:{&quot;browser&quot;:{&quot;command&quot;:&quot;npx&quot;,&quot;args&quot;:[&quot;-y&quot;,&quot;@playwright/mcp&quot;]}}}</code>';
  const {market}=fixture(t,async()=>response(html));const d=await market.detail('lobehub','browser');assert.equal(d.installable,true);const job=await wait(market,market.install('lobehub','browser').id);assert.equal(job.state,'done');assert.equal(Object.keys(market.mcpServers([job.result.id])).length,1);assert.deepEqual(market.mcpServers([]),{});
  assert.equal(parseMcpConfig('<code>{"mcpServers":{"example":{"command":"npx","args":["YOUR_API_KEY"]}}}</code>'),null);
  assert.deepEqual(parseMcpConfig('<code>{"mcpServers":{"browser":{"command":"npx","args":["@playwright/mcp"]}}}</code>').browser.args,['--yes','@playwright/mcp']);
});
test('plugin network requests reject private hosts and foreign redirects before following them',async()=>{
  let calls=0;await assert.rejects(()=>pluginFetch('http://127.0.0.1/internal',{fetcher:async()=>{calls++;}}),/来源|地址/);assert.equal(calls,0);
  await assert.rejects(()=>pluginFetch('https://skillstore.io/redirect',{fetcher:async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://example.com/attack.zip'}});}}),/地址/);assert.equal(calls,1);
});
test('five independent sources are exposed and invalid provider / plugin IDs are rejected',async t=>{
  assert.equal(PLUGIN_SOURCES.length,5);const {market}=fixture(t);await assert.rejects(()=>market.search({provider:'unknown'}),/来源/);assert.throws(()=>market.install('skills','../../escape'),/标识/);
});
test('LobeHub search uses the public search tool and respects an empty result',async t=>{
  let asked;
  const {market}=fixture(t,async(url,options)=>{assert.equal(String(url),'https://lobehub.com/api/mcp');asked=JSON.parse(options.body);return response({result:{structuredContent:{results:[],total:0}}});});
  const result=await market.search({provider:'lobehub',q:'not-present'});assert.equal(asked.params.name,'lobehub_search_marketplace');assert.equal(asked.params.arguments.query,'not-present');assert.deepEqual(result.items,[]);
});
test('installed plugins list all sources and local ZIPs without contacting registries',async t=>{
  const {market,root}=fixture(t,async()=>{throw new Error('offline');});
  const result=await market.upload(zip([['SKILL.md',skill]]));
  const library=market.library();assert.equal(library.length,1);assert.equal(library[0].skillId,result.result.id);assert.equal(library[0].provider,'local');assert.equal(library[0].name,'sample');assert.equal(library[0].body,'Use assets/reference.txt for this task.');
  assert.equal((await market.detail('local',library[0].id)).installed,true);
  const corrupt=join(root,'skills','market-skills-'+'0'.repeat(20));mkdirSync(corrupt);writeFileSync(join(corrupt,'SKILL.md'),skill);writeFileSync(join(corrupt,'.basalt-plugin.json'),JSON.stringify({provider:'skills',id:'wrong'}));assert.equal(market.library().length,1);
});
test('install history survives restart, marks interrupted work retryable and retains failed jobs',async t=>{
  const {root,market}=fixture(t,async()=>new Response('not found',{status:404}));
  const job=await wait(market,market.install('skillstore','missing').id);assert.equal(job.state,'error');market.close();
  const file=join(root,'market','installs.json'),jobs=JSON.parse(readFileSync(file,'utf8'));jobs.push({id:'interrupted',provider:'skills',pluginId:'org/repo/skill',state:'running'});writeFileSync(file,JSON.stringify(jobs));
  const next=createPluginMarket({directory:join(root,'market'),skillsDirectory:join(root,'skills'),fetcher:async()=>new Response('not found',{status:404})});t.after(()=>next.close());assert.equal(next.list().find(x=>x.id===job.id).state,'error');assert.equal(next.list().find(x=>x.id==='interrupted').state,'error');assert.match(next.list().find(x=>x.id==='interrupted').message,/中断/);
});
test('cancel during registry detail aborts the active download and leaves no installed folder',async t=>{
  let started;const ready=new Promise(resolve=>{started=resolve;});
  const {market,root}=fixture(t,async(url,{signal})=>new Promise((resolve,reject)=>{started();if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}));
  const job=market.install('skillshub','sample');await ready;market.cancel(job.id);const done=await wait(market,job.id);assert.equal(done.state,'cancelled');assert.deepEqual(readdirSync(join(root,'skills')),[]);assert.match(done.message,/取消/);
});
test('a remembered SkillsMP repository can resolve details after restart without a broad search',async t=>{
  const skillData=Buffer.from(skill),sha=createHash('sha1').update(Buffer.from(`blob ${skillData.length}\0`)).update(skillData).digest('hex');let searching=0;
  const fetcher=async url=>{url=String(url);if(url.includes('skillsmp.com/api/')){searching++;return response({data:{skills:[{id:'org-repo-sample',name:'sample',githubUrl:'https://github.com/org/repo/tree/main/skills/sample',description:'sample'}]}});}if(url.includes('api.github.com/'))return response([{type:'file',path:'skills/sample/SKILL.md',size:skillData.length,sha}]);return response(skill);};
  const {market,root}=fixture(t,fetcher);await market.search({provider:'skillsmp',q:'sample'});market.close();const next=createPluginMarket({directory:join(root,'market'),skillsDirectory:join(root,'skills'),fetcher});t.after(()=>next.close());const detail=await next.detail('skillsmp','org-repo-sample');assert.equal(detail.installable,true);assert.equal(searching,1);
});
test('Skills Hub pagination sends the registry cursor instead of repeating page one',async t=>{
  const requested=[];const {market}=fixture(t,async input=>{const url=new URL(input);requested.push(url);const cursor=url.searchParams.get('cursor');return response(cursor?{data:[{slug:'second',name:'second'}],hasMore:false,cursor:null}:{data:[{slug:'first',name:'first'}],hasMore:true,cursor:'opaque-cursor'});});
  assert.equal((await market.search({provider:'skillshub'})).items[0].id,'first');
  const second=await market.search({provider:'skillshub',page:2});assert.equal(second.items[0].id,'second');assert.equal(second.hasMore,false);assert.equal(requested[1].searchParams.get('cursor'),'opaque-cursor');assert.equal(requested[1].searchParams.has('page'),false);
});
test('all sources queries the five registries and keeps usable results when one is unavailable',async t=>{
  const hosts=new Set();const {market}=fixture(t,async input=>{const url=new URL(input);hosts.add(url.hostname);if(url.hostname==='skillsmp.com')return new Response('restricted',{status:403});if(url.hostname==='skillstore.io')return response({data:[{slug:'store-sample',name:'Store'}]});if(url.hostname==='api.skills-hub.ai')return response({data:[{slug:'hub-sample',name:'Hub'}],hasMore:false});if(url.hostname==='www.skills.sh')return response('<a href="/owner/repo/skill">Skill</a>');if(url.hostname==='lobehub.com')return response('<a href="/mcp/browser">Browser MCP</a>');throw Error('Unexpected host');});
  const result=await market.search({provider:'all'});assert.equal(hosts.size,5);assert.equal(result.items.length,4);assert.equal(result.warnings[0].provider,'skillsmp');assert.equal(new Set(result.items.map(i=>i.provider)).size,4);
});
test('transient registry download failures retry while permanent missing files fail without looping',async()=>{
  let attempts=0;const content=await pluginFetch('https://skillstore.io/archive.zip',{fetcher:async()=>++attempts===1?new Response('busy',{status:503}):response('archive')});assert.equal(content.toString(),'archive');assert.equal(attempts,2);
  attempts=0;await assert.rejects(()=>pluginFetch('https://skillstore.io/missing.zip',{fetcher:async()=>{attempts++;return new Response('missing',{status:404});}}),/404/);assert.equal(attempts,1);
});
test('MCP installation falls back to the official repository server manifest',async t=>{
  const {market}=fixture(t,async input=>{const url=String(input);if(url.includes('lobehub.com'))return response('<h1>REA</h1><a href="https://github.com/morluto/rea">Repository</a><code>npx rea-agents setup</code>');if(url.endsWith('README.md'))return response('# REA\nInstall through the MCP registry.');if(url.endsWith('server.json'))return response({name:'io.github.morluto/rea',packages:[{registryType:'npm',identifier:'rea-agents',version:'7.1.0',transport:{type:'stdio'},packageArguments:[{type:'positional',value:'mcp'}]}]});throw Error('Unexpected URL');});
  const detail=await market.detail('lobehub','morluto-rea');assert.equal(detail.installable,true);const job=await wait(market,market.install('lobehub','morluto-rea').id);assert.equal(job.state,'done',job.message);const servers=market.mcpServers([job.result.id]);assert.ok(Object.keys(servers)[0].length<=32);assert.deepEqual(Object.values(servers)[0].args,['--yes','rea-agents@7.1.0','mcp']);
});
test('a changed GitHub branch uses the immutable file recorded by its directory listing',async t=>{
  const bytes=Buffer.from(skill),sha=createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');let blobs=0;
  const {market}=fixture(t,async input=>{const url=String(input);if(url.includes('skillsmp.com'))return response({data:{skills:[{id:'sample',name:'Sample',githubUrl:'https://github.com/org/repo/tree/main/skills/sample'}]}});if(url.includes('/contents/'))return response([{type:'file',path:'skills/sample/SKILL.md',size:bytes.length,sha}]);if(url.includes('/git/blobs/')){blobs++;return response({encoding:'base64',content:bytes.toString('base64')});}if(url.includes('raw.githubusercontent.com'))return response('The branch moved to different content.');throw Error('Unexpected URL');});
  await market.search({provider:'skillsmp'});assert.equal((await market.detail('skillsmp','sample')).installable,true);const job=await wait(market,market.install('skillsmp','sample').id);assert.equal(job.state,'done',job.message);assert.ok(blobs>=1);
});
test('SkillsMP detail respects its maximum limit and can resolve a plugin not previously searched',async t=>{
  const bytes=Buffer.from(skill),sha=createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
  const {market}=fixture(t,async input=>{const url=new URL(input);if(url.hostname==='skillsmp.com'){assert.ok(Number(url.searchParams.get('limit'))<=50);return response({data:{skills:[{id:'sample-skill-md',name:'Sample',githubUrl:'https://github.com/org/repo/tree/main/skills/sample'}]}});}if(url.hostname==='api.github.com')return response([{type:'file',path:'skills/sample/SKILL.md',size:bytes.length,sha}]);return response(bytes);});
  assert.equal((await market.detail('skillsmp','sample-skill-md')).installable,true);
});
