const placeholder = value => /YOUR[_ -]|<[^>]+>|\$\{|API_KEY_HERE|REPLACE_ME/i.test(JSON.stringify(value));
const decode = text => text.replace(/&quot;|&#34;/g,'"').replace(/&#39;|&#x27;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
/** Read documented JSON/JSONC configurations, without evaluating page code. */
function configJson(text) {
  try{return JSON.parse(text);}catch{}
  let output='',string=false,escape=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i],next=text[i+1];
    if(string){output+=ch;if(escape)escape=false;else if(ch==='\\')escape=true;else if(ch==='"')string=false;continue;}
    if(ch==='"'){string=true;output+=ch;continue;}
    if(ch==='/'&&next==='/'){while(i<text.length&&text[i]!=='\n')i++;output+='\n';continue;}
    if(ch==='/'&&next==='*'){i+=2;while(i<text.length&&!(text[i]==='*'&&text[i+1]==='/'))i++;i++;continue;}
    output+=ch;
  }
  // Remove trailing commas only outside strings.
  let clean='';string=false;escape=false;
  for(let i=0;i<output.length;i++){const ch=output[i];if(!string&&ch===','){let j=i+1;while(/\s/.test(output[j]||'')&&j<output.length)j++;if(/[}\]]/.test(output[j]||''))continue;}clean+=ch;if(string){if(escape)escape=false;else if(ch==='\\')escape=true;else if(ch==='"')string=false;}else if(ch==='"')string=true;}
  try{return JSON.parse(clean);}catch{return null;}
}
export function normalizeMcpServers(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))return null;
  const result={};
  for(const [name,server]of Object.entries(input)){
    if(!/^[\w-]{1,80}$/.test(name)||!server||typeof server!=='object'||placeholder(server))continue;
    const common={...(server.env&&typeof server.env==='object'&&!Array.isArray(server.env)?{env:server.env}:{}),...(server.headers&&typeof server.headers==='object'&&!Array.isArray(server.headers)?{headers:server.headers}:{})};
    if(typeof server.command==='string'&&server.command.trim()&&(server.args===undefined||Array.isArray(server.args)&&server.args.every(a=>typeof a==='string'))){const args=server.args||[];result[name]={command:server.command,args:/^npx(?:\.cmd)?$/i.test(server.command)&&!args.some(a=>a==='-y'||a==='--yes')?['--yes',...args]:args,...common};}
    else if(typeof server.url==='string'){try{const url=new URL(server.url);if(url.protocol==='https:'&&!url.username&&!url.password)result[name]={url:url.href,transport:server.type||server.transport||'streamable-http',...common};}catch{}}
  }
  return Object.keys(result).length?result:null;
}
export function parseMcpConfig(document) {
  const blocks=[...document.matchAll(/<(?:code|pre)\b[^>]*>([\s\S]*?)<\/(?:code|pre)>/gi)].map(m=>decode(m[1].replace(/<[^>]*>/g,'')));
  blocks.push(...[...document.matchAll(/```(?:jsonc?|javascript|js)?\s*\n([\s\S]*?)```/gi)].map(m=>m[1]));
  if(document.trim().startsWith('{'))blocks.unshift(document.trim());
  for(const block of blocks){const value=configJson(block.trim());if(!value)continue;const result=normalizeMcpServers(value.mcpServers||value.mcp?.servers||value.servers);if(result)return result;}
  return null;
}
export function manifestMcpConfig(manifest) {
  const name=String(manifest.name||'server').split('/').at(-1).replace(/[^\w-]/g,'-').slice(0,60)||'server';
  for(const pkg of manifest.packages||[]){
    if(pkg.transport?.type!=='stdio'||!['npm','pypi'].includes(pkg.registryType)||typeof pkg.identifier!=='string')continue;
    if(pkg.registryType==='npm'&&!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(pkg.identifier)||pkg.registryType==='pypi'&&!/^[\w.-]+$/.test(pkg.identifier))continue;
    const env={};let unsupported=false;
    for(const entry of pkg.environmentVariables||[]){if(entry.isRequired&&!entry.default){unsupported=true;break;}if(entry.default)env[entry.name]=String(entry.default);}
    const args=[];for(const entry of [...(pkg.runtimeArguments||[]),...(pkg.packageArguments||[])]){if(entry.value===undefined){if(entry.isRequired)unsupported=true;continue;}if(entry.type==='named'&&entry.name)args.push(entry.name);args.push(String(entry.value));}
    if(unsupported||placeholder(args))continue;
    const version=typeof pkg.version==='string'&&/^[\w.+-]+$/.test(pkg.version)?pkg.version:null;
    return normalizeMcpServers({[name]:{command:pkg.registryType==='npm'?'npx':'uvx',args:[...(pkg.registryType==='npm'?['--yes']:[]),pkg.identifier+(version?(pkg.registryType==='npm'?'@':'==')+version:''),...args],...(Object.keys(env).length?{env}:{})}});
  }
  return null;
}
export const pluginMcpName = (digest,name) => `p-${digest.slice(0,10)}-${name.replace(/[^\w-]/g,'-').slice(0,18)}`;
