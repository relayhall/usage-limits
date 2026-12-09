import {spawn} from 'node:child_process';
import {snapshot,registrations} from './adapters.mjs';
// The installed Claude Code process alone owns its login and refresh. It is asked one question, the SDK
// control request get_usage with skip_behaviors (its own plan rate-limit read, the data /usage shows), and
// never a prompt, so no turn runs and nothing is generated. No auth file is read and no credential is passed:
// the child keeps only the configuration directory that names whose login it uses.
export const CLAUDE_USAGE_ARGS=['-p','--input-format','stream-json','--output-format','stream-json','--verbose',
  '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--no-session-persistence','--disable-slash-commands','--setting-sources','user','--settings','{"disableAllHooks":true}'];
const INHERITED=/^(CLAUDE|ANTHROPIC|USE_LOCAL_OAUTH$|USE_STAGING_OAUTH$)/;
export function claudeEnvironment(env=process.env){
  const out={};for(const [k,v] of Object.entries(env))if(!INHERITED.test(k)||k==='CLAUDE_CONFIG_DIR')out[k]=v;return out;
}
export function readClaudeUsage({command='claude',args=CLAUDE_USAGE_ARGS,env=claudeEnvironment(),cwd,timeoutMs=30000,spawnProcess=spawn}={}){
  if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000)throw Error('Invalid timeout');
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{stdio:['pipe','pipe','ignore'],windowsHide:true,env,...(cwd?{cwd}:{})});
    let buffer='',size=0,done=false,initialized=false;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);child.stdin.end();child.kill();error?reject(Error('Claude quota unavailable')):resolve(value);};
    const timer=setTimeout(()=>finish(true),timeoutMs);
    const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
    child.stdin.on('error',()=>finish(true));
    child.on('error',()=>finish(true));child.on('close',()=>{if(!done)finish(true);});
    child.stdout.on('data',chunk=>{
      size+=chunk.length;if(size>1048576){finish(true);return;}
      buffer+=chunk.toString();let line;
      while((line=buffer.indexOf('\n'))>=0){
        const raw=buffer.slice(0,line);buffer=buffer.slice(line+1);if(!raw.trim())continue;
        let m;try{m=JSON.parse(raw);}catch{finish(true);return;}
        // Anything but a control response (an assistant message, a result) means a turn ran: refuse it.
        if(m?.type!=='control_response'){finish(true);return;}
        const r=m.response;
        if(r?.request_id==='rh-init'&&!initialized){
          if(r.subtype!=='success'){finish(true);return;}
          initialized=true;send({type:'control_request',request_id:'rh-usage',request:{subtype:'get_usage',skip_behaviors:true}});
        }else if(r?.request_id==='rh-usage'&&initialized){
          finish(r.subtype!=='success'||!r.response||typeof r.response!=='object',r.response);
        }else{finish(true);return;}
      }
    });
    send({type:'control_request',request_id:'rh-init',request:{subtype:'initialize'}});
  });
}
export async function collectClaudeRegistration(reg,options){
  registrations({schemaVersion:'rh.quota-registrations/1',accounts:[reg]});
  if(reg.provider!=='claude-code')throw Error('Claude reporter requires a Claude Code registration');
  const data=await readClaudeUsage(options);const at=new Date().toISOString();
  return snapshot(reg,{ok:true,data,observedAt:at,checkedAt:at});
}
