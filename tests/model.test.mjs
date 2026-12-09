import test from 'node:test';import assert from 'node:assert/strict';import {acceptMessage,presentAccounts,connect,accountKey} from '../public/model.mjs';
const now=Date.now(),at=new Date(now).toISOString();const a={connectorId:'c',sourceProduct:'openai-codex',schemaVersion:'rh.usage-quota/1',provider:'openai',providerAccountId:'one',label:'Same name',observedAt:at,status:'reported',windows:[{id:'weekly',label:'Weekly',unit:'percent',used:35,limit:100,resetsAt:at}]};const frame={schemaVersion:'rh.plugin.bridge/1',observedAt:at,quotas:{schemaVersion:'rh.usage-quota/1',truncated:false,accounts:[a]}};
test('parent, origin, plugin and schema are required',()=>{const parent={},event={origin:'https://host',source:parent,data:{type:'relayhall-plugin-data',version:1,plugin:'usage-limits',payload:frame}};assert.ok(acceptMessage(event,event.origin,parent));for(const e of [{...event,source:{}},{...event,origin:'http://localhost:3000'},{...event,data:{...event.data,version:2}},{...event,data:{...event.data,plugin:'orb'}}])assert.equal(acceptMessage(e,'https://host',parent),null);assert.equal(acceptMessage({...event,data:{...event.data,payload:{...frame,quotas:{...frame.quotas,accounts:[{...a,windows:[{...a.windows[0],limit:0}]}]}}}},'https://host',parent),null)});
test('accounts never collapse by label; one provider account across Connectors is one entry; tombstones vanish',()=>{const rows=presentAccounts({...frame,quotas:{...frame.quotas,accounts:[a,{...a,providerAccountId:'two'},{...a,connectorId:'other'},{...a,providerAccountId:'removed',status:'removed',windows:[]}]}});assert.equal(rows.length,2);assert.equal(new Set(rows.map(r=>r.key)).size,2);assert.deepEqual(rows.map(r=>r.sources.length).sort(),[1,2]);assert.equal(new Set(rows.flatMap(r=>r.sources.map(s=>s.key))).size,3);assert.ok(rows.flatMap(r=>r.sources).every(s=>s.key===accountKey(s)))});
test('stale success age survives new checkedAt; reset is absolute',()=>{const rows=presentAccounts({...frame,quotas:{...frame.quotas,accounts:[{...a,observedAt:new Date(now-3600000).toISOString(),checkedAt:at,errorCode:'unavailable'}]}},now);assert.equal(rows[0].stale,true);assert.equal(rows[0].windows[0].remaining,65);assert.equal(rows[0].windows[0].resetDue,true)});
test('multiple units retained; unknown windows never become zero',()=>{const rows=presentAccounts({...frame,quotas:{...frame.quotas,accounts:[{...a,windows:[a.windows[0],{id:'credits',label:'Credits',unit:'credits',used:7,limit:20}]},{...a,providerAccountId:'unknown',status:'unsupported',windows:[]}]}});assert.equal(rows[0].windows[1].unit,'credits');assert.equal(rows[1].windows.length,0)});
test('replacement snapshot removes revoked accounts; cleanup stops timer/listener',()=>{let handler,tick,cleared=false,removed=false,t=now,updates=[];const parent={postMessage(){}};const target={location:{origin:'https://host'},parent,addEventListener:(n,h)=>handler=h,removeEventListener:(n,h)=>removed=h===handler};const stop=connect(target,(b,o)=>updates.push([b,o]),{setInterval:f=>(tick=f,1),clearInterval:()=>cleared=true,now:()=>t});const send=b=>handler({origin:'https://host',source:parent,data:{type:'relayhall-plugin-data',version:1,plugin:'usage-limits',payload:b}});send(frame);send({...frame,observedAt:new Date(now-1).toISOString(),quotas:{...frame.quotas,accounts:[]}});assert.equal(updates.at(-1)[0].quotas.accounts.length,1);send({...frame,quotas:{...frame.quotas,accounts:[]}});assert.equal(updates.at(-1)[0].quotas.accounts.length,0);t+=31000;tick();assert.equal(updates.at(-1)[1],true);stop();assert.ok(cleared&&removed);assert.equal(updates.at(-1)[0],null)});

test('malformed quota frames cannot create plausible current bars or attempt times', () => {
  const parent = {}, origin = 'https://host';
  const send = account => acceptMessage({ origin, source: parent, data: {
    type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits',
    payload: { ...frame, quotas: { ...frame.quotas, accounts: [account] } },
  } }, origin, parent);
  for (const invalid of [
    { ...a, windows: [] },
    { ...a, windows: [{ ...a.windows[0], limit: 50 }] },
    { ...a, windows: [{ ...a.windows[0], used: 101 }] },
    { ...a, observedAt: '2026-02-31T12:00:00Z' },
    { ...a, windows: [{ ...a.windows[0], resetsAt: '2026-02-31T12:00:00Z' }] },
    { ...a, checkedAt: new Date(now - 1000).toISOString() },
    { ...a, errorCode: 'invented' },
    { ...a, stale: 'false' },
    { ...a, status: 'unlimited', windows: [] },
  ]) assert.equal(send(invalid), null);
  assert.ok(send({ ...a, checkedAt: at, errorCode: 'unavailable' }));
  assert.ok(send({ ...a, windows: [{ ...a.windows[0], unit: 'requests', used: 120, limit: 100 }] }));
  assert.ok(send({ ...a, status: 'not-reported', windows: [] }));
  assert.ok(send({ ...a, status: 'unsupported', windows: [] }));
  assert.ok(send({ ...a, status: 'removed', windows: [] }));
});

test('duplicate visible labels stay distinct, stable across input order, and cannot collide with real labels', () => {
  const input = [a, { ...a, providerAccountId: 'two' }, { ...a, providerAccountId: 'third', label: '1 · Same name' }];
  const present = accounts => presentAccounts({ ...frame, quotas: { ...frame.quotas, accounts } }, now);
  const rows = present(input);
  assert.equal(new Set(rows.map(r => r.displayLabel)).size, 3);
  assert.deepEqual(rows.filter(r => r.label === 'Same name').map(r => r.displayLabel), ['2 · Same name', '3 · Same name']);
  assert.deepEqual(present(input.reverse()).map(r => [r.key, r.displayLabel]), rows.map(r => [r.key, r.displayLabel]));
  assert.equal(rows[0].providerAccountId, 'third');
  assert.equal(rows[1].label, 'Same name');
});
test('one provider account identity cannot be duplicated in a bridge frame', () => {
  const parent = {}, origin = 'https://host';
  assert.equal(acceptMessage({ origin, source: parent, data: {
    type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits',
    payload: { ...frame, quotas: { ...frame.quotas, accounts: [a, { ...a }] } },
  } }, origin, parent), null);
});

for (const direction of [-1, 1]) {
  test(`bridge silence uses elapsed time when wall clock moves ${direction < 0 ? 'backward' : 'forward'}`, () => {
    let wall = now, elapsed = 1000, handler, tick;
    const updates = [], parent = { postMessage() {} };
    const target = {
      location: { origin: 'https://host' }, parent,
      performance: { now: () => elapsed },
      addEventListener: (_type, callback) => { handler = callback; },
      removeEventListener() {},
    };
    const stop = connect(target, (snapshot, offline) => updates.push({ snapshot, offline }), {
      now: () => wall, setInterval: callback => { tick = callback; return 1; }, clearInterval() {},
    });
    handler({ origin: 'https://host', source: parent,
      data: { type: 'relayhall-plugin-data', version: 1, plugin: 'usage-limits', payload: frame } });
    assert.equal(updates.at(-1).offline, false);
    wall += direction * 10 * 60 * 1000;
    elapsed += 1000;
    tick();
    assert.equal(updates.at(-1).offline, false, 'one second of silence must not become a transport outage');
    elapsed += 30000;
    tick();
    assert.equal(updates.at(-1).offline, true, 'clock rollback must not prolong the connection');
    assert.equal(updates.at(-1).snapshot.observedAt, at, 'an elapsed-clock tick must not fabricate an observation');
    stop();
  });
}
