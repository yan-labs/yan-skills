import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const root = mkdtempSync(join(tmpdir(),'drift-guard-test-'));
try {
  const runs=join(root,'runs'); mkdirSync(runs);
  const row=(name,status,seq,extra={})=>{
    const runId=`2026-12-09T01-00-0${seq}-000Z-detach-0000000${seq}`;
    const r={name,runId,detach:true,status,startedAt:`2026-12-09T01:00:0${seq}.000Z`,watchLine:'a',...extra};
    writeFileSync(join(runs,runId+'.json'),JSON.stringify(r)); return r;
  };
  const ask=r=>writeFileSync(join(runs,r.runId+'.asks'),JSON.stringify({id:'ask-'+r.name,runId:r.runId,kind:'decision',at:'2026-12-09T01:00:00Z',text:'test'})+'\n');
  ask(row('old','failed',1,{taskId:'x'})); row('new','blocked',2,{taskId:'x'});
  row('same','stopped',3); row('same','done',4);
  row('review','done',5,{review:true}); ask(row('foreign','blocked',6,{watchLine:'b'}));
  ask(row('unhandled','failed',7)); ask(row('blocked','blocked',8));
  const answered = row('answered','blocked',11); ask(answered);
  const mailDir=join(runs,'deferred-mail'); mkdirSync(mailDir);
  const mailId='a'.repeat(64);
  writeFileSync(join(mailDir,mailId+'.json'),JSON.stringify({id:mailId,runId:answered.runId,askId:'ask-answered',at:new Date().toISOString(),text:'reply',auth:[],actions:[]}));
  const future=row('parked-future','parked',9);
  writeFileSync(join(runs,future.runId+'.yield'),JSON.stringify({type:'park',until:'at:2099-01-01T00:00:00Z',at:Date.now()}));
  const past=row('parked-past','parked',0);
  writeFileSync(join(runs,past.runId+'.yield'),JSON.stringify({type:'park',until:'at:2000-01-01T00:00:00Z',at:Date.now()-3600000}));
  const anchor=join(root,'anchor.md'); writeFileSync(anchor,'## 方向锚\n- A1 test — new｜在途｜下次必动时间=2000-01-01T00:00:00Z\n- E1 future｜未派｜下次必动时间=2099-01-01T00:00:00Z\n');
  const snapshot=()=>Object.fromEntries(readdirSync(runs).filter(n=>statSync(join(runs,n)).isFile()).map(n=>[n,readFileSync(join(runs,n)).toString('hex')]));
  const before=snapshot();
  const out=execFileSync(process.execPath,[new URL('../bin/fleet-line-check.mjs',import.meta.url).pathname,'--line','a','--anchor',anchor],{env:{...process.env,AGENT_FLEET_RUNS_DIR:runs,AGENT_FLEET_HOME:root},encoding:'utf8'});
  assert.match(out,/blocked.*blocked/); assert.match(out,/ask-blocked/); assert.match(out,/unhandled.*failed/); assert.doesNotMatch(out,/ask-unhandled|old｜|same.*stopped|review｜|foreign/);
  assert.match(out,/answered.*未答 0/); assert.doesNotMatch(out,/ask-answered/);
  assert.match(out,/parked-future.*valid-wait/); assert.match(out,/parked-past.*stale-wait/);
  assert.match(out,/A1｜逾期/); assert.match(out,/E1｜未派/); assert.deepEqual(snapshot(),before);
  const transcript=join(root,'session.jsonl');
  writeFileSync(transcript,[
    {type:'user',message:{role:'user',content:'test'}},
    {type:'user',isMeta:true,message:{role:'user',content:'skill'}},
    {type:'user',message:{role:'user',content:'【15 分钟巡检】run'}},
    {type:'user',message:{role:'user',content:[{type:'tool_result',content:'not user'}]}},
    {type:'user',message:{role:'user',content:'new goal'}},
    {type:'assistant',message:{role:'assistant',content:[{type:'tool_use',input:{command:'fleet-go new new; fleet-go relaunch unseen'}}]}}
  ].map(x=>JSON.stringify(x)).join('\n'));
  const handoff=execFileSync(process.execPath,[new URL('../bin/fleet-handoff-check.mjs',import.meta.url).pathname,transcript,anchor],{encoding:'utf8'});
  assert.match(handoff,/用户原话 2 条；派单名 2 个/); assert.match(handoff,/5｜原话未逐字命中/); assert.match(handoff,/unseen/); assert.doesNotMatch(handoff,/not user|skill/);
  mkdirSync(join(root,'groups'));
  const page=join(root,'groups','ui.md'), org=join(root,'org.md');
  const size=(...files)=>{ try { return [0,execFileSync(process.execPath,[new URL('../bin/fleet-handoff-check.mjs',import.meta.url).pathname,'--size',...files],{encoding:'utf8'})]; } catch(e) { return [e.status,e.stdout]; } };
  writeFileSync(page,'字'.repeat(1500)+'\n'); writeFileSync(org,'字'.repeat(3000));
  assert.equal(size(page,org)[0],0);
  writeFileSync(page,'字'.repeat(1501));
  assert.equal(size(page,org)[0],1); assert.match(size(page,org)[1],/超限｜1501\/1500/);
  console.log('drift guard fixture PASS');
} finally { rmSync(root,{recursive:true,force:true}); }
