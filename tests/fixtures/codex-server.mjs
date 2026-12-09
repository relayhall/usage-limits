import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')console.log(JSON.stringify({id:1,result:{}}));else if(m.method==='account/rateLimits/read')console.log(JSON.stringify({id:2,result:{rateLimits:{primary:{usedPercent:12,windowDurationMins:300}}}}));else if(m.method!=='initialized')process.exit(9);});
