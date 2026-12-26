import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModelMarket} from '../server/basalt-market.mjs';
const wait=async predicate=>{for(let n=0;n<100;n++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}assert.fail('condition timed out');};
test('pause keeps SwiftFetch segments, resume skips completed files, removal deletes only owned files',async t=>{
 const root=mkdtempSync(join(tmpdir(),'basalt-pause-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let attempts=0,registered=[];
 const market=createModelMarket({directory:join(root,'market'),modelDirectory:()=>root,
  fetcher:async()=>new Response(JSON.stringify({sha:'a'.repeat(40),siblings:[{rfilename:'Q4/model-Q4.gguf',lfs:{size:10,sha256:'b'.repeat(64)}},{rfilename:'vision/mmproj.gguf',lfs:{size:10,sha256:'c'.repeat(64)}}]})),
  transfer:{download:async({target,signal,onProgress,resume})=>{
   assert.equal(resume,true);attempts++;
   const part=target+'.swiftfetch-part';
   if(attempts===1){writeFileSync(part,'segments');onProgress({downloaded:5,connections:128,speed:123});await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}
   if(attempts===2)assert.equal(readFileSync(part,'utf8'),'segments');
   writeFileSync(target,'downloaded');rmSync(part,{force:true});onProgress({downloaded:10,connections:128,speed:0});
  }},onComplete:async paths=>{registered=paths;return [];}});
 t.after(()=>market.close());
 const task=await market.download({provider:'huggingface',repo:'owner/repo',files:['Q4/model-Q4.gguf','vision/mmproj.gguf']});
 assert.equal(task.path,join(root,'model-Q4'));await wait(()=>attempts===1);
 await market.action(task.id,'pause');assert.equal(market.list()[0].state,'paused');assert.equal(market.list()[0].speed,0);
 await market.action(task.id,'resume');await wait(()=>market.list()[0].state==='done');
 assert.equal(attempts,3);assert.deepEqual(registered,[join(task.path,'model-Q4.gguf')]);assert.ok(existsSync(join(task.path,'mmproj.gguf')));
 const unrelated=join(task.path,'keep.txt');writeFileSync(unrelated,'keep');
 await market.action(task.id,'remove',true);assert.equal(market.list().length,0);assert.ok(existsSync(unrelated));assert.equal(existsSync(join(task.path,'model-Q4.gguf')),false);
});
