import test from 'node:test';import assert from 'node:assert/strict';
import {claudeWindows,snapshot} from '../collectors/adapters.mjs';
import {validWindow} from '../public/model.mjs';

// Shape of Claude Code's SDK control response get_usage (plan rate limits from its own usage read).
const usage={subscription_type:'max',rate_limits_available:true,rate_limits:{
  five_hour:{utilization:7,resets_at:'2026-10-21T00:49:59.690740+00:00'},
  seven_day:{utilization:99,resets_at:'2026-10-23T14:59:59.690761+00:00'},
  seven_day_opus:null,seven_day_sonnet:{utilization:12.5,resets_at:null},
  seven_day_oauth_apps:null,
  model_scoped:[{display_name:'Fable',utilization:0,resets_at:'2026-10-23T15:00:00+00:00'},{display_name:'Ghost',utilization:null,resets_at:null}],
  extra_usage:{is_enabled:true,monthly_limit:50,used_credits:10,utilization:20}}};

test('get_usage windows: utilization becomes percent used, zero stays zero, null windows are absent',()=>{
  const w=claudeWindows(usage);
  assert.deepEqual(w.map(x=>[x.id,x.label,x.used]),[
    ['five_hour','5 hours',7],['seven_day','Weekly',99],['seven_day_sonnet','Weekly · Sonnet',12.5],[w[3].id,'Weekly · Fable',0]]);
  assert.match(w[3].id,/^model-[0-9a-f]{12}$/);
  assert.ok(w.every(x=>x.unit==='percent'&&x.limit===100));
  assert.ok(!w.some(x=>/extra|spend|Ghost/i.test(x.id+x.label)),'extra usage credits are not a quota window');
});

test('get_usage reset times are normalised to the millisecond ISO form core accepts',()=>{
  const w=claudeWindows(usage);
  assert.equal(w[0].resetsAt,'2026-10-21T00:49:59.690Z');
  assert.equal(w[1].resetsAt,'2026-10-23T14:59:59.690Z');
  assert.equal(w[2].resetsAt,undefined);
  assert.ok(w.every(validWindow));
});

test('utilization past 100 (overage) shows as fully used, never as an invalid window; negatives and junk are dropped',()=>{
  const w=claudeWindows({rate_limits:{five_hour:{utilization:130,resets_at:'2026-10-21T00:00:00Z'},seven_day:{utilization:-1},seven_day_opus:{utilization:'50'}}});
  assert.deepEqual(w.map(x=>[x.id,x.used]),[['five_hour',100]]);
  assert.ok(w.every(validWindow));
});

test('the same window id from the statusline and from get_usage, so two sources of one account compare',()=>{
  const statusline=claudeWindows({rate_limits:{five_hour:{used_percentage:7,resets_at:1792457399},seven_day:{used_percentage:99,resets_at:1792681199}}});
  assert.deepEqual(statusline.map(x=>x.id),['five_hour','seven_day']);
  assert.deepEqual(statusline.map(x=>x.label),['5 hours','Weekly']);
});

test('plan limits unavailable (API key or no profile scope) is not-reported with no invented window',()=>{
  const reg={registrationId:'r',provider:'claude-code',providerAccountId:'anthropic-x',sourceProduct:'claude-code',label:'Claude',discoveredAt:'2026-10-20T22:00:00Z'};
  const at='2026-10-20T22:05:00.000Z';
  const s=snapshot(reg,{ok:true,observedAt:at,checkedAt:at,data:{rate_limits_available:false,rate_limits:null}});
  assert.equal(s.status,'not-reported');assert.deepEqual(s.windows,[]);
  assert.equal(snapshot(reg,{ok:true,observedAt:at,checkedAt:at,data:usage}).windows.length,4);
});
