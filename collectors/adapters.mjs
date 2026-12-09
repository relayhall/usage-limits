import {createHash} from 'node:crypto';
const finite=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0;
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x));
const epoch=x=>finite(x)&&x>0&&x<8640000000000?new Date(x*1000).toISOString():undefined;
const safeId=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(x);
// Antigravity (1.8.0): owner ruling E978 item 1, TQ1 = unsupported. Its quota is
// never read (no local daemon, no token, no private endpoint), so every snapshot
// is status unsupported with no window and no errorCode: not an error, not zero.
const ANTIGRAVITY='antigravity';
const unsupportedAntigravity=(reg,observedAt,checkedAt)=>({schemaVersion:'rh.usage-quota/1',sourceProduct:reg.sourceProduct,provider:reg.provider,providerAccountId:reg.providerAccountId,label:reg.label,observedAt,...(checkedAt&&Date.parse(checkedAt)>=Date.parse(observedAt)?{checkedAt}:{}),status:'unsupported',windows:[]});
export function registrations(config){
  if(config?.schemaVersion!=='rh.quota-registrations/1'||!Array.isArray(config.accounts)||config.accounts.length>200)throw Error('Invalid registration configuration');
  const seen=new Set();return config.accounts.map(a=>{
    if(!a||!['openai','github-copilot','claude-code',ANTIGRAVITY].includes(a.provider)||!safeId(a.registrationId)||!safeId(a.providerAccountId)||!safeId(a.sourceProduct)||typeof a.label!=='string'||a.label.length<1||a.label.length>80||!iso(a.discoveredAt)||seen.has(a.registrationId))throw Error('Invalid or duplicate registration');
    seen.add(a.registrationId);return {registrationId:a.registrationId,provider:a.provider,providerAccountId:a.providerAccountId,sourceProduct:a.sourceProduct,label:a.label,discoveredAt:new Date(a.discoveredAt).toISOString()};
  });
}
function percent(id,label,used,reset){if(!finite(used))return null;return {id,label,unit:'percent',used,limit:100,...(epoch(reset)?{resetsAt:epoch(reset)}:{})};}
export function codexWindows(raw){
  const buckets=raw?.rateLimitsByLimitId??(raw?.rateLimits?{[raw.rateLimits.limitId??'codex']:raw.rateLimits}:{});
  if(!buckets||typeof buckets!=='object'||Array.isArray(buckets))return [];
  const result=[];
  for(const bucket of Object.keys(buckets))if(!safeId(bucket))throw Error('Invalid quota bucket');
  for(const [bucket,b] of Object.entries(buckets))for(const slot of ['primary','secondary']){
    const w=b?.[slot];if(!w||!finite(w.windowDurationMins)||w.windowDurationMins<=0)continue;
    const id=createHash('sha256').update(bucket).digest('hex').slice(0,20)+'-'+slot;
    const window=percent(id,`${bucket.slice(0,50)} · ${w.windowDurationMins===10080?'Weekly':`${w.windowDurationMins} minutes`}`,w.usedPercent,w.resetsAt);if(window)result.push(window);
  }
  if(result.length>16)throw Error('Too many quota windows');return result;
}
// Claude Code reports plan quota in two shapes with the same window ids: the statusline's rate_limits
// (used_percentage, epoch-second resets_at) and the SDK control response get_usage (utilization,
// ISO resets_at with microseconds). Percent is used; past 100 (overage) it shows as fully used rather
// than an invalid window. A null, absent or non-numeric window is not reported, never zero.
const claudeReset=x=>typeof x==='number'?epoch(x):iso(x)?new Date(x).toISOString():undefined;
function claudeWindow(id,label,w){
  const used=w?.used_percentage??w?.utilization;
  if(!finite(used))return null;
  const resetsAt=claudeReset(w.resets_at);
  return {id,label,unit:'percent',used:Math.min(used,100),limit:100,...(resetsAt?{resetsAt}:{})};
}
const CLAUDE_WINDOWS=[['five_hour','5 hours'],['seven_day','Weekly'],['seven_day_opus','Weekly · Opus'],['seven_day_sonnet','Weekly · Sonnet'],['spend_limit','Gateway spend limit']];
export function claudeWindows(raw){
  const limits=raw?.rate_limits;if(!limits||typeof limits!=='object')return [];
  const result=CLAUDE_WINDOWS.map(([id,label])=>claudeWindow(id,label,limits[id])).filter(Boolean);
  // Per-model weekly windows: the id hashes the server's bucket name, so it stays a valid stable slug.
  for(const m of Array.isArray(limits.model_scoped)?limits.model_scoped:[]){
    const name=typeof m?.display_name==='string'?m.display_name.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,60):'';
    if(!name)continue;
    const w=claudeWindow('model-'+createHash('sha256').update(name).digest('hex').slice(0,12),'Weekly · '+name,m);
    if(w&&!result.some(x=>x.id===w.id))result.push(w);
  }
  if(result.length>16)throw Error('Too many quota windows');return result;
}
function retained(reg,p){
  if(!p||reg.provider===ANTIGRAVITY)return null;
  if(p.provider!==reg.provider||p.providerAccountId!==reg.providerAccountId||p.sourceProduct!==reg.sourceProduct||!iso(p.observedAt)||!Array.isArray(p.windows)||p.windows.length>16||!['reported','not-reported','unsupported','removed'].includes(p.status))throw Error('Invalid previous receipt');
  const windows=p.windows.map(w=>{if(!w||!safeId(w.id)||typeof w.label!=='string'||w.label.length>160||!['percent','requests','tokens','credits'].includes(w.unit)||!finite(w.used)||!finite(w.limit)||w.limit<=0||(w.resetsAt!==undefined&&!iso(w.resetsAt)))throw Error('Invalid previous window');return {id:w.id,label:w.label,unit:w.unit,used:w.used,limit:w.limit,...(w.resetsAt?{resetsAt:w.resetsAt}:{})};});
  if(p.status!=='reported'&&windows.length)throw Error('Invalid unknown receipt');
  return {schemaVersion:'rh.usage-quota/1',sourceProduct:reg.sourceProduct,provider:reg.provider,providerAccountId:reg.providerAccountId,label:reg.label,observedAt:p.observedAt,checkedAt:iso(p.checkedAt)?p.checkedAt:p.observedAt,status:p.status,windows,...(p.errorCode?{errorCode:'unavailable'}:{})};
}
function discoverySnapshot(reg,checkedAt){
  if(!iso(reg.discoveredAt))throw Error('Registration requires discoveredAt');
  if(reg.provider===ANTIGRAVITY)return unsupportedAntigravity(reg,new Date(reg.discoveredAt).toISOString(),checkedAt);
  return {schemaVersion:'rh.usage-quota/1',sourceProduct:reg.sourceProduct,provider:reg.provider,providerAccountId:reg.providerAccountId,label:reg.label,observedAt:new Date(reg.discoveredAt).toISOString(),...(checkedAt?{checkedAt,errorCode:'unavailable'}:{}),status:reg.provider==='github-copilot'?'unsupported':'not-reported',windows:[]};
}
export function snapshot(reg,observation,previous){
  previous=retained(reg,previous);
  if(!iso(observation?.checkedAt))throw Error('Successful or failed attempt requires checkedAt');
  // Nothing an Antigravity observation carries is read, whatever it holds.
  if(reg.provider===ANTIGRAVITY)return discoverySnapshot(reg,new Date(observation.checkedAt).toISOString());
  const base={schemaVersion:'rh.usage-quota/1',sourceProduct:reg.sourceProduct,provider:reg.provider,providerAccountId:reg.providerAccountId,label:reg.label};
  if(observation.ok!==true){
    if(previous&&previous.provider===reg.provider&&previous.providerAccountId===reg.providerAccountId&&previous.sourceProduct===reg.sourceProduct)return {...previous,checkedAt:observation.checkedAt,errorCode:'unavailable'};
    // Registration discovery is a real observation of account identity/support,
    // while checkedAt records the failed quota refresh independently.
    return discoverySnapshot(reg,observation.checkedAt);
  }
  if(!iso(observation.observedAt)||Date.parse(observation.observedAt)>Date.parse(observation.checkedAt))throw Error('Invalid successful observation time');
  if(previous&&Date.parse(observation.observedAt)<Date.parse(previous.observedAt))return previous;
  const windows=reg.provider==='openai'?codexWindows(observation.data):reg.provider==='claude-code'?claudeWindows(observation.data):[];
  return {...base,observedAt:observation.observedAt,checkedAt:observation.checkedAt,status:reg.provider==='github-copilot'?'unsupported':windows.length?'reported':'not-reported',windows};
}
export function collect(config,observations,previous=[]){
  if(!Array.isArray(observations)||observations.length>200)throw Error('Invalid observations');
  const regs=registrations(config);const allowed=new Set(regs.map(r=>r.registrationId));const seen=new Set();
  for(const o of observations){if(!allowed.has(o?.registrationId)||seen.has(o.registrationId))throw Error('Observation has unknown or duplicate registration');seen.add(o.registrationId);}
  return regs.map(reg=>{const observation=observations.find(o=>o.registrationId===reg.registrationId);const old=previous.find(p=>p.registrationId===reg.registrationId)?.snapshot;
    return {registrationId:reg.registrationId,snapshot:observation?snapshot(reg,observation,old):retained(reg,old)??discoverySnapshot(reg),status:observation?'attempted':'not-reported'};});
}
