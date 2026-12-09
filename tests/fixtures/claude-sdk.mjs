// Stand-in for an installed Claude Code speaking the SDK stream-json control protocol.
// It answers initialize and get_usage; any other input (a user turn, an unknown request) exits 9.
// FIXTURE_MODE selects a misbehaviour: 'turn' emits an assistant message, 'error' answers get_usage
// with an error, 'flood' writes past the output bound, 'nobehaviors' refuses a get_usage that would
// scan transcripts, 'usage-first' answers get_usage before initialize was acknowledged.
import {createInterface} from 'node:readline';
const mode=process.env.FIXTURE_MODE??'ok';
const out=m=>process.stdout.write(JSON.stringify(m)+'\n');
const ok=(id,response)=>out({type:'control_response',response:{subtype:'success',request_id:id,response}});
const usage={session:{total_cost_usd:0},subscription_type:'max',rate_limits_available:true,
  rate_limits:{five_hour:{utilization:7,resets_at:'2026-10-21T00:49:59.690740+00:00'},
    seven_day:{utilization:99,resets_at:'2026-10-23T14:59:59.690761+00:00'},
    seven_day_opus:null,seven_day_sonnet:null,
    model_scoped:[{display_name:'Fable',utilization:0,resets_at:'2026-10-23T15:00:00+00:00'}],
    extra_usage:{is_enabled:false,monthly_limit:null,used_credits:null,utilization:null}},
  behaviors:null,secret:'must-not-leak'};
let initialized=false;
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.type!=='control_request')process.exit(9);
  const {subtype}=m.request??{};
  if(subtype==='initialize'){
    if(mode==='usage-first'){ok('rh-usage',usage);return;}
    initialized=true;ok(m.request_id,{commands:[],models:[],account:{email:'person@example.com'}});return;
  }
  if(subtype==='get_usage'){
    if(!initialized)process.exit(8);
    if(m.request.skip_behaviors!==true&&mode==='nobehaviors')process.exit(7);
    if(mode==='turn'){out({type:'assistant',message:{content:[{type:'text',text:'hello'}]}});return;}
    if(mode==='error'){out({type:'control_response',response:{subtype:'error',request_id:m.request_id,error:'get_usage is not supported in this context'}});return;}
    if(mode==='wrongid'){ok('rh-other',usage);return;}
    if(mode==='ask'){out({type:'control_request',request_id:'cli-1',request:{subtype:'can_use_tool',tool_name:'Bash'}});return;}
    if(mode==='flood'){process.stdout.write('x'.repeat(2*1024*1024));return;}
    ok(m.request_id,usage);return;
  }
  process.exit(9);
});
