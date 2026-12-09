export const PROVIDERS={'openai':'OpenAI','github-copilot':'GitHub Copilot','claude-code':'Claude Code','antigravity':'Antigravity'};
export const STALE_MS=15*60*1000, OFFLINE_MS=30000;
// Mirror the ratified core v1 timestamp domain, rather than Date.parse's
// permissive calendar normalization. The bridge may never invent a reading.
const date = value => {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  return y >= 1970 && m >= 1 && m <= 12 && d >= 1 &&
    d <= new Date(Date.UTC(y, m, 0)).getUTCDate() &&
    Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60 &&
    Number.isFinite(Date.parse(value));
};
const text=x=>typeof x==='string'&&x.length>0&&x.length<=160;
const number=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0;
export function validWindow(w) {
  return !!w && text(w.id) && text(w.label) &&
    ['percent', 'requests', 'tokens', 'credits'].includes(w.unit) &&
    number(w.used) && number(w.limit) && w.limit > 0 &&
    (w.unit !== 'percent' || w.limit === 100 && w.used <= 100) &&
    (w.resetsAt === undefined || date(w.resetsAt));
}
export function validSnapshot(a) {
  return !!a && a.schemaVersion === 'rh.usage-quota/1' &&
    [a.connectorId, a.sourceProduct, a.provider, a.providerAccountId, a.label].every(text) &&
    date(a.observedAt) && ['reported', 'not-reported', 'unsupported', 'removed'].includes(a.status) &&
    Array.isArray(a.windows) && a.windows.length <= 16 && a.windows.every(validWindow) &&
    new Set(a.windows.map(w => w.id)).size === a.windows.length &&
    (a.status === 'reported') === (a.windows.length > 0) &&
    (a.checkedAt === undefined || date(a.checkedAt) && Date.parse(a.checkedAt) >= Date.parse(a.observedAt)) &&
    (a.errorCode === undefined || ['unavailable', 'auth-required', 'rate-limited', 'timeout'].includes(a.errorCode)) &&
    (a.stale === undefined || typeof a.stale === 'boolean');
}
export function acceptMessage(e,origin,parent){
  if(e.origin!==origin||e.source!==parent)return null;
  const d=e.data,b=d?.payload,q=b?.quotas;
  if(d?.type!=='relayhall-plugin-data'||d.version!==1||d.plugin!=='usage-limits'||b?.schemaVersion!=='rh.plugin.bridge/1'||!date(b.observedAt))return null;
  if(!q||q.schemaVersion!=='rh.usage-quota/1'||typeof q.truncated!=='boolean'||!Array.isArray(q.accounts)||q.accounts.length>200||!q.accounts.every(validSnapshot)||new Set(q.accounts.map(accountKey)).size!==q.accounts.length)return null;
  return b;
}
export const accountKey=a=>JSON.stringify([a.connectorId,a.sourceProduct,a.provider,a.providerAccountId]);
/**
 * One provider account quota pool. Runtimes that share one provider account
 * report through separate Connectors; the owner links them by registering the
 * same providerAccountId for the same provider. The bridge is already scoped to
 * the caller's own Account, so a pool can never span users.
 */
export const poolKey=a=>JSON.stringify([a.provider,a.providerAccountId]);
const sameReading=(x,y)=>x.used===y.used&&x.limit===y.limit&&x.unit===y.unit;
const byIdentity=(x,y)=>x.key<y.key?-1:x.key>y.key?1:0;
const newestFirst=(x,y)=>Date.parse(y.observedAt)-Date.parse(x.observedAt)||byIdentity(x,y);
function pool(key,members){
  /*
   * Ordinals follow source IDENTITY, never observation time, so "openai-codex 2"
   * names the same Connector from one frame to the next.
   */
  const ordered=[...members].sort(byIdentity),counts=new Map(),labels=new Map();
  const sources=ordered.map(m=>{
    const ordinal=(counts.get(m.sourceProduct)??0)+1;counts.set(m.sourceProduct,ordinal);
    const sourceLabel=m.sourceProduct+' '+ordinal;labels.set(m.key,sourceLabel);
    return {key:m.key,connectorId:m.connectorId,sourceProduct:m.sourceProduct,provider:m.provider,providerAccountId:m.providerAccountId,
      ordinal,sourceLabel,status:m.status,stale:m.stale,observedAt:m.observedAt,checkedAt:m.checkedAt,errorCode:m.errorCode};
  });
  /*
   * The newest observation is primary. A status-only snapshot carries no quota
   * observation, so it is primary only when no source has reported one.
   */
  const reported=members.filter(m=>m.status==='reported');
  const primary=[...(reported.length?reported:members)].sort(newestFirst)[0];
  for(const s of sources)s.primary=s.key===primary.key;
  /*
   * Fresh, current readings of one window from different sources either agree
   * or are shown side by side. They are never summed, averaged or reconciled:
   * which runtime is right is not something this page can know.
   */
  const current=ordered.filter(m=>m.status==='reported'&&!m.stale);
  const windows=primary.windows.map(w=>{
    const readings=current.flatMap(m=>{const r=m.windows.find(x=>x.id===w.id);
      return r&&!r.resetDue?[{source:labels.get(m.key),connectorId:m.connectorId,observedAt:m.observedAt,used:r.used,limit:r.limit,unit:r.unit}]:[];});
    return {...w,conflict:readings.some(r=>!sameReading(r,readings[0]))?readings:null};
  });
  return {...primary,key,label:ordered[0].label,sourceKey:primary.key,primarySource:labels.get(primary.key),sources,windows};
}
export function presentAccounts(bridge,now=Date.now()){
  const rows = (bridge?.quotas?.accounts??[]).filter(a=>a.status!=='removed').map(a=>{
    const stale=a.stale===true||now-Date.parse(a.observedAt)>STALE_MS||Date.parse(a.observedAt)>now+5000;
    return {...a,key:accountKey(a),stale,windows:a.windows.map(w=>({...w,percent:Math.min(100,100*w.used/w.limit),remaining:Math.max(0,w.limit-w.used),resetDue:w.resetsAt?Date.parse(w.resetsAt)<=now:false}))};
  });
  // Group by exact (provider, providerAccountId): a label is never identity,
  // and the same opaque id under a different provider is a different account.
  const pools=new Map();
  for(const row of rows){const k=poolKey(row);if(!pools.has(k))pools.set(k,[]);pools.get(k).push(row);}
  const accounts=[...pools].map(([k,members])=>pool(k,members))
    .sort((a,b)=>a.provider.localeCompare(b.provider)||a.label.localeCompare(b.label)||a.key.localeCompare(b.key));
  // Same-provider names are display labels, never account identity. Add
  // bounded-list ordinals before duplicate names so narrow rows stay distinct.
  const groups = new Map();
  for (const account of accounts) {
    const key = JSON.stringify([account.provider, account.label]);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const occupied = new Map();
  for (const account of accounts) {
    if (!occupied.has(account.provider)) occupied.set(account.provider, new Set());
    if (groups.get(JSON.stringify([account.provider, account.label])) === 1) {
      occupied.get(account.provider).add(account.label);
    }
  }
  for (const account of accounts) {
    account.displayLabel = account.label;
    if (groups.get(JSON.stringify([account.provider, account.label])) > 1) {
      let ordinal = 1;
      const names = occupied.get(account.provider);
      while (names.has(ordinal + ' · ' + account.label)) ordinal++;
      account.displayLabel = ordinal + ' · ' + account.label;
      names.add(account.displayLabel);
    }
  }
  return accounts;
}
export function connect(target,update,{setInterval:set=setInterval,clearInterval:clear=clearInterval,now=Date.now,monotonic=()=>target.performance?.now?.()??now()}={}){
  let frame=null,received=0,newest=-Infinity;
  // Transport silence is elapsed time; wall-clock corrections must not invent
  // an outage or keep a silent bridge connected. Source timestamps stay absolute.
  const publish=()=>update(frame,frame===null||monotonic()-received>OFFLINE_MS);
  const handler=e=>{const b=acceptMessage(e,target.location.origin,target.parent);if(!b)return;const at=Date.parse(b.observedAt);if(at<newest||at>now()+5000)return;newest=at;received=monotonic();frame=b;publish();};
  target.addEventListener('message',handler);
  if(target.parent!==target)target.parent.postMessage({type:'relayhall-plugin-ready',version:1},target.location.origin);
  const timer=set(publish,1000);publish();
  return ()=>{target.removeEventListener('message',handler);clear(timer);frame=null;update(null,true);};
}
