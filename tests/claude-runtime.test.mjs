import test from 'node:test';import assert from 'node:assert/strict';
import {readClaudeUsage,collectClaudeRegistration,CLAUDE_USAGE_ARGS,claudeEnvironment} from '../collectors/claude-runtime.mjs';
import {validSnapshot} from '../public/model.mjs';

const fixture=(mode='ok')=>({command:process.execPath,args:['tests/fixtures/claude-sdk.mjs'],env:{...claudeEnvironment(process.env),FIXTURE_MODE:mode}});
const reg={registrationId:'pc-claude-a',provider:'claude-code',providerAccountId:'anthropic-opaque-a',sourceProduct:'claude-code',label:'Claude A',discoveredAt:'2026-10-20T22:00:00Z'};

test('real bounded subprocess exchanges only initialize and get_usage(skip_behaviors) control requests',async()=>{
  const usage=await readClaudeUsage(fixture('nobehaviors'));
  assert.equal(usage.rate_limits.five_hour.utilization,7);
  assert.equal(usage.subscription_type,'max');
});

test('a runtime that starts a turn is refused, not read',async()=>{
  await assert.rejects(readClaudeUsage(fixture('turn')),/Claude quota unavailable/);
});

test('an error answer, an early answer and an over-long answer are all refused',async()=>{
  await assert.rejects(readClaudeUsage(fixture('error')),/Claude quota unavailable/);
  await assert.rejects(readClaudeUsage(fixture('usage-first')),/Claude quota unavailable/);
  await assert.rejects(readClaudeUsage(fixture('flood')),/Claude quota unavailable/);
  await assert.rejects(readClaudeUsage(fixture('wrongid')),/Claude quota unavailable/);
  await assert.rejects(readClaudeUsage(fixture('ask')),/Claude quota unavailable/,'a request from the runtime (a permission prompt) is refused, never answered');
});

test('unresponsive runtime is bounded and raw output is not an error leak',async()=>{
  await assert.rejects(readClaudeUsage({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],timeoutMs:150}),/^Error: Claude quota unavailable$/);
  assert.throws(()=>readClaudeUsage({timeoutMs:50}),/Invalid timeout/);
});

test('the runtime never starts a session: print mode, stream-json, no MCP servers, no persistence, no slash commands',()=>{
  for(const flag of ['-p','--input-format','--output-format','--strict-mcp-config','--no-session-persistence','--disable-slash-commands'])assert.ok(CLAUDE_USAGE_ARGS.includes(flag),flag);
  assert.equal(CLAUDE_USAGE_ARGS[CLAUDE_USAGE_ARGS.indexOf('--mcp-config')+1],'{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(CLAUDE_USAGE_ARGS[CLAUDE_USAGE_ARGS.indexOf('--settings')+1]),{disableAllHooks:true},'no user hook runs at startup');
});

test('the child gets no inherited Claude or Anthropic session variables except its own config directory',()=>{
  const env=claudeEnvironment({PATH:'p',CLAUDE_CODE_OAUTH_TOKEN:'x',CLAUDE_CODE_ACCOUNT_UUID:'y',ANTHROPIC_BASE_URL:'z',ANTHROPIC_API_KEY:'k',CLAUDECODE:'1',CLAUDE_CONFIG_DIR:'/private/claude-b',USE_LOCAL_OAUTH:'1'});
  assert.deepEqual(env,{PATH:'p',CLAUDE_CONFIG_DIR:'/private/claude-b'});
});

test('a claude-code registration yields a reported snapshot the bridge accepts, with nothing extra forwarded',async()=>{
  const s=await collectClaudeRegistration(reg,fixture());
  assert.equal(s.status,'reported');
  assert.deepEqual(s.windows.map(w=>w.id),['five_hour','seven_day',s.windows[2].id]);
  assert.equal(s.windows[0].resetsAt,'2026-10-21T00:49:59.690Z');
  assert.ok(validSnapshot({...s,connectorId:'aadffca5-0000-4000-8000-000000000000'}));
  assert.ok(!JSON.stringify(s).includes('must-not-leak'));
  assert.ok(!JSON.stringify(s).includes('example.com'));
  await assert.rejects(collectClaudeRegistration({...reg,provider:'openai'},fixture()),/requires a Claude Code registration/);
});
