import {useState} from 'react';
import {api} from '../lib/client';
import type {MarketDownload} from '../lib/basalt';
import {Btn,Dialog,ErrorNotice} from './ui';
export function MarketDownloadActions({task,refresh}:{task:MarketDownload;refresh:()=>unknown}) {
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[remove,setRemove]=useState(false),[deleteFiles,setDeleteFiles]=useState(false);
 async function act(action:string){setBusy(true);setError('');try{await api.post(`/api/basalt/market/downloads/${task.id}/${action}`,{deleteFiles});await refresh();setRemove(false);}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
 return <><div className="row">{task.state==='running'?<Btn size="sm" disabled={busy} onClick={()=>void act('pause')}>暂停</Btn>:null}{['paused','error','cancelled'].includes(task.state)?<Btn size="sm" disabled={busy} onClick={()=>void act('resume')}>{task.state==='error'?'重试':'继续'}</Btn>:null}<Btn size="sm" disabled={busy} onClick={()=>setRemove(true)}>移除</Btn></div>{error?<ErrorNotice message={error}/>:null}<Dialog open={remove} title="移除下载任务" onClose={()=>setRemove(false)} actions={<><Btn disabled={busy} onClick={()=>setRemove(false)}>保留任务</Btn><Btn disabled={busy} onClick={()=>void act('remove')}>确认移除</Btn></>}><p>{task.title||task.repo}</p><p className="small muted">{task.path}</p><label className="native-toggle"><input type="checkbox" checked={deleteFiles} onChange={e=>setDeleteFiles(e.target.checked)}/><span>同时删除此任务下载的文件和未完成分段</span></label><p className="small muted">删除文件后需要重新下载。正在加载或使用的模型请先卸载。</p></Dialog></>;
}
