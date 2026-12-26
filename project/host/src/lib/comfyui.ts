export interface ComfyPack { id: string; name: string; path: string; vae: string; textEncoders: string[]; modelKind: 'checkpoint'|'diffusion'; ready: boolean; missing: string[]; diffusion: true }
export interface ComfyDetection { model: string; vae: string|null; textEncoders: string[]; candidates: { vae: { path: string; score: number }[]; textEncoders: { path: string; score: number }[] }; missing: string[]; confidence: 'high'|'medium'|'low' }
export interface Workflow { id: string; name: string; kind: 'image'|'video'; nodes: number; builtIn?: boolean; description?: string; document?: unknown }
export interface ComfyJob { id: string; name: string; state: string; message: string; percent: number; createdAt: string; node?: string; outputs: {filename:string;url:string;kind:string}[] }
export interface ComfyState { installed: boolean; version?: string; root: string; running: boolean; managed: boolean; starting?: boolean; endpoint: string; selectedPack: string|null; config: { port: number; variant: string; cpu: boolean }; installation?: { state: string; percent: number; message: string; path?: string; speed?: number; downloaded?: number; total?: number; source?: string }; error: string; logs: {at:string;line:string}[]; workflows: Workflow[]; models: ComfyPack[]; jobs: ComfyJob[]; update?: {message?:string;error?:string;version?:string;available?:boolean} }
export interface WorkflowField { key: string; id: string; name: string; label: string; value: string|number|boolean; type: string; choices?: (string|number|boolean)[]; min?: number; max?: number; step?: number; multiline?: boolean }
export const TUSI_LOGIN = 'https://tusi.cn/login?redirect=%2Fworkflows';
export const WORKFLOW_SOURCES = [
  {id:'tusi',name:'吐司',url:'https://tusi.cn/workflows',description:'文生图、图生图与视频工作流。首次进入会用系统浏览器打开登录页。'},
  {id:'runninghub',name:'RunningHub',url:'https://www.runninghub.cn/page-workflow?rh_home_source=3ffc9dd2-7b16-48af-ad36-83ab653b9615',description:'浏览创作者的 ComfyUI 工作流，下载 JSON 即可导入本地。'},
];
export const comfyMessage=(e:unknown)=>e instanceof Error?e.message:String(e);
export function downloadWorkflow(name:string,document:unknown) {
  const url=URL.createObjectURL(new Blob([JSON.stringify(document,null,2)],{type:'application/json'}));
  const a=window.document.createElement('a');a.href=url;a.download=name.replace(/[<>:"/\\|?*]/g,'_')+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),3000);
}
