import {spawn} from 'node:child_process';
import {snapshot,registrations} from './adapters.mjs';
// The installed Codex process alone owns its login and refresh. No auth-file reads.
export function readCodexQuota({command='codex',args=['app-server'],timeoutMs=10000,spawnProcess=spawn}={}){
  if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000)throw Error('Invalid timeout');
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{stdio:['pipe','pipe','ignore'],windowsHide:true});
    let buffer='',done=false;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);child.stdin.end();child.kill();error?reject(Error('Codex quota unavailable')):resolve(value);};
    const timer=setTimeout(()=>finish(true),timeoutMs);
    const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
    child.stdin.on('error',()=>finish(true));
    child.on('error',()=>finish(true));child.on('exit',()=>{if(!done)finish(true);});
    child.stdout.on('data',chunk=>{buffer+=chunk.toString();if(buffer.length>262144){finish(true);return;}let line;while((line=buffer.indexOf('\n'))>=0){const raw=buffer.slice(0,line);buffer=buffer.slice(line+1);let m;try{m=JSON.parse(raw);}catch{finish(true);return;}if(m.id===1){if(m.error){finish(true);return;}send({method:'initialized',params:{}});send({method:'account/rateLimits/read',id:2});}else if(m.id===2){finish(!!m.error||!m.result||typeof m.result!=='object',m.result);}}});
    send({method:'initialize',id:1,params:{clientInfo:{name:'relayhall_quota_reporter',version:'1.0.0'},capabilities:{}}});
  });
}
export async function collectCodexRegistration(reg,options){
  const checkedAt=()=>new Date().toISOString();
  registrations({schemaVersion:'rh.quota-registrations/1',accounts:[reg]});
  if(reg.provider!=='openai')throw Error('Codex reporter requires an OpenAI registration');
  const data=await readCodexQuota(options);const at=checkedAt();return snapshot(reg,{ok:true,data,observedAt:at,checkedAt:at});
}
