import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
export const projectTitle = title => {
  const value=String(title||'新对话').replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g,' ').replace(/\s+/g,' ').replace(/[. ]+$/,'').trim().slice(0,64)||'新对话';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value)?'对话 '+value:value;
};
/** Own only the per-chat directories recorded here. Never merge with a foreign folder. */
export function createChatProjects({root,file,titleOf=()=>'',isRunning=()=>false}) {
  mkdirSync(root,{recursive:true});root=realpathSync(root);let saved={};try{saved=JSON.parse(readFileSync(file,'utf8'));}catch{}
  const owned=path=>typeof path==='string'&&dirname(resolve(path))===resolve(root)&&(!existsSync(path)||!lstatSync(path).isSymbolicLink());
  const persist=()=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file+'.tmp',JSON.stringify(saved,null,2));renameSync(file+'.tmp',file);};
  function folder(id){
    if(!id)return root;
    if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id))throw new Error('对话标识无效。');
    const supplied=titleOf(id),title=projectTitle(supplied==='New conversation'?'新对话':supplied),suffix=createHash('sha256').update(id).digest('hex').slice(0,8);
    let target=join(root,`${title}-${suffix}`),before=saved[id]?.path;
    if(before&&!owned(before))throw new Error('对话工作目录不在默认项目目录内。');
    if(before&&existsSync(before)){
      if(resolve(target)!==resolve(before)&&!isRunning(id)&&!existsSync(target)){
        if(!owned(target))throw new Error('对话工作目录越界。');
        try{renameSync(before,target);saved[id]={path:target,title};persist();return target;}catch { return before; }
      }
      return before;
    }
    let n=2;while(existsSync(target))target=join(root,`${title}-${suffix}-${n++}`);
    if(!owned(target))throw new Error('对话工作目录越界。');mkdirSync(target,{recursive:true});saved[id]={path:target,title};persist();return target;
  }
  return {folder,root};
}
