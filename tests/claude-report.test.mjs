import test from 'node:test';import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {validSnapshot} from '../public/model.mjs';

const run=(args,env)=>new Promise(resolve=>execFile(process.execPath,['collectors/claude-report.mjs',...args],{env:{...process.env,...env}},(error,stdout,stderr)=>resolve({code:error?.code??0,stdout,stderr})));
const reg={registrationId:'pc-claude-a',provider:'claude-code',providerAccountId:'anthropic-opaque-a',sourceProduct:'claude-code',label:'Claude A',discoveredAt:'2026-10-20T22:00:00Z'};

test('the report CLI prints exactly one bridge-valid snapshot and logs nothing on success',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'ul-claude-'));
  try{
    await writeFile(join(dir,'reg.json'),JSON.stringify(reg));
    const r=await run([join(dir,'reg.json'),process.execPath,'tests/fixtures/claude-sdk.mjs'],{FIXTURE_MODE:'ok'});
    assert.equal(r.code,0);assert.equal(r.stderr,'');
    const lines=r.stdout.trim().split('\n');assert.equal(lines.length,1);
    const s=JSON.parse(lines[0]);
    assert.equal(s.status,'reported');assert.equal(s.provider,'claude-code');
    assert.ok(validSnapshot({...s,connectorId:'c'}));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('a refusing runtime or a bad registration prints no snapshot and no input value',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'ul-claude-'));
  try{
    await writeFile(join(dir,'reg.json'),JSON.stringify(reg));
    const turn=await run([join(dir,'reg.json'),process.execPath,'tests/fixtures/claude-sdk.mjs'],{FIXTURE_MODE:'turn'});
    assert.equal(turn.code,1);assert.equal(turn.stdout,'');assert.ok(!turn.stderr.includes('hello'));
    await writeFile(join(dir,'bad.json'),JSON.stringify({...reg,providerAccountId:'person@example.com'}));
    const bad=await run([join(dir,'bad.json'),process.execPath,'tests/fixtures/claude-sdk.mjs'],{FIXTURE_MODE:'ok'});
    assert.equal(bad.code,1);assert.equal(bad.stdout,'');assert.ok(!bad.stderr.includes('example.com'));
  }finally{await rm(dir,{recursive:true,force:true});}
});
