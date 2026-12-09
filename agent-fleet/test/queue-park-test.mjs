import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { openSync, closeSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir=mkdtempSync(join(tmpdir(),'fleet-park-integration-')), runs=join(dir,'runs'); mkdirSync(runs);
const lock = join(runs,'.queue-lock');
writeFileSync(lock,'',{flag:'wx'});
Object.assign(process.env,{HOME:dir,AGENT_FLEET_RUNS_DIR:runs,AGENT_FLEET_LEDGER:join(dir,'ledger'),FLEET_NO_ARCHIVE_SWEEP:'1',FLEET_SLOT_CAPACITY:'4',FLEET_DETACHED_RUN_ID:'parent',FLEET_SLOT_RUN_ID:'parent',TEST_DIR:dir});
for(const key of ['CLAUDECODE','CLAUDE_CODE_ENTRYPOINT','FLEET_CODEX_BACKEND']) delete process.env[key];
const mock=join(dir,'mock.cjs'); writeFileSync(mock, `#!/usr/bin/env node
const fs=require('fs'), dir=process.env.TEST_DIR, send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
process.on('SIGINT',()=>process.exit(0));
require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);
if(q.method==='thread/start'||q.method==='thread/resume')return send({id:q.id,result:{thread:{id:'thread'}}});
if(q.method==='turn/start'){send({id:q.id,result:{turn:{id:'turn'}}});send({method:'turn/started',params:{turn:{id:'turn'}}});
if(!fs.existsSync(dir+'/started')){fs.writeFileSync(dir+'/started','yes');fs.writeFileSync(dir+'/runs/parent.yield',JSON.stringify({type:'park',until:process.env.TEST_CONDITION,reviewRequestId:'request-1',say:'resume',at:Date.now(),timeoutMs:15000,timeouts:0}));}
send({method:'turn/completed',params:{turn:{id:'turn',status:'completed'}}});return;}
if(q.method==='turn/interrupt'){send({id:q.id,result:{}});send({method:'turn/completed',params:{turn:{id:'turn',status:'interrupted'}}});return;}if(q.id!==undefined)send({id:q.id,result:{}});});`,{mode:0o755});
process.env.FLEET_CODEX_BIN=mock;
const {runCode}=await import('../src/code-runner.mjs');
const {registerQueue, acquireSlot, queueRecord, setSlotState}=await import('../src/queue.mjs');
const {deliverSay}=await import('../src/control.mjs');
for (const condition of ['run:child','review','say','reply-mail','reply-ask','after:2s','file:ready','cmd:sleep 1']) {
  rmSync(join(runs,'parent.inbox'),{force:true});
  process.env.TEST_CONDITION=condition === 'say' ? 'run:child' : condition.startsWith('reply-') ? 'reply' : condition; try {rmSync(join(dir,'started'));}catch{};
  writeFileSync(join(runs,'parent.json'),JSON.stringify({runId:'parent',taskId:condition==='review'?'maker-line':(condition==='say'||condition.startsWith('reply-'))?condition+'-line':null,cwd:dir,name:'maker',pid:process.pid,childPid:process.pid,status:'running',detach:true,heartbeatAt:new Date().toISOString(),model:'gpt-6.1-sol',backend:'codex-app-server'}));
  writeFileSync(join(dir,'review.brief.json'),JSON.stringify({for:'maker'}));
  writeFileSync(join(runs,'parent.asks'), JSON.stringify({id:'request-1',kind:'review',at:new Date(Date.now()-2000).toISOString(),review:{ranges:['base..'+'b'.repeat(40)]}}));
  const child={review:true,forTaskId:'maker-line',candidateSha:'b'.repeat(40),reviewRequestId:'request-1',runId:'child',name:'checker',status:'running',detach:true,startedAt:new Date(Date.now()-1000).toISOString(),briefPath:join(dir,'review.brief.md'),reportPath:'/review'};
  writeFileSync(join(runs,'child.json'),JSON.stringify(child));
  await registerQueue({runId:'parent',name:'maker',model:'codex'}); await acquireSlot('parent');
  const pending=runCode({prompt:'fixture',cwd:dir,codexBin:mock,noContinue:true});
  for(let i=0;i<200&&!existsSync(join(dir,'started'));i++)await delay(25);
  assert(existsSync(join(dir,'started')));
  for(let i=0;i<200 && queueRecord('parent')?.state!=='parked';i++) await delay(25);
  assert.equal(queueRecord('parent')?.state,'parked');
  const notifiedAt=Date.now();
  if(condition==='say') {
    const path=join(runs,'parent.json'), parked=JSON.parse(readFileSync(path,'utf8'));
    writeFileSync(path,JSON.stringify({...parked,pid:null,childPid:null}));
    // 监督器已退出：消息不丢，落盘等同一任务的下一棒领取。
    const stale=deliverSay('parent','stale'); assert.equal(stale.delivered,false); assert.equal(stale.deferred,true);
    writeFileSync(path,JSON.stringify({...parked,childPid:null}));
    const fd = openSync(lock,'r');
    const original = childProcess.spawn;
    let contended = false;
    try {
      assert.equal(spawnSync('python3',['-c','import fcntl; fcntl.flock(3,fcntl.LOCK_EX)'],
        {stdio:['ignore','ignore','inherit',fd]}).status,0);
      childProcess.spawn = (cmd,args,opts) => {
        const result = original(cmd,args,opts);
        if (cmd === 'python3' && opts?.stdio?.[3] !== undefined) contended = true;
        return result;
      };
      syncBuiltinESMExports();
      deliverSay('parent','continue now',{askId:'expired-signal'});
      for (let i=0; i<200 && !contended; i++) await delay(25);
      assert(contended,'wake must contend for the held lock');
      assert.equal(queueRecord('parent')?.state,'parked');
    } finally {
      closeSync(fd);
      childProcess.spawn = original;
      syncBuiltinESMExports();
    }
  }
  else if (condition.startsWith('reply-')) {
    if (condition === 'reply-ask') writeFileSync(join(runs,'parent.asks'), JSON.stringify({id:'request-1',kind:'decision',at:new Date().toISOString()})+'\n');
    const sent = deliverSay('parent','arrived while parked', condition === 'reply-ask' ? {askId:'request-1'} : {});
    assert(sent.delivered && sent.messageId);
  }
  else if (condition === 'file:ready') writeFileSync(join(dir,'ready'),'ready');
  else if (condition === 'run:child' || condition === 'review') writeFileSync(join(runs,'child.json'),JSON.stringify({...child,status:'done',finishedAt:new Date().toISOString()}));
  await pending;
  const result=JSON.parse(readFileSync(join(runs,'parent.yield'),'utf8')).result;
  assert.equal(result.status,condition==='say'?'interrupted':'done',condition);
  if(condition==='say') { assert.match(result.text,/continue now/); assert(Date.now()-notifiedAt<4000); }
  if(condition.startsWith('reply-')) { assert.match(result.text,/arrived while parked/); assert.equal(result.status,'done'); assert(Date.now()-notifiedAt<4000); }
  else if (condition === 'run:child' || condition === 'review') assert.equal(result.reportPath,'/review');
  assert.equal(queueRecord('parent')?.state,'running');
  await setSlotState('parent','done');
  rmSync(join(runs,'parent.yield'),{force:true});
}
rmSync(dir,{recursive:true,force:true});console.log('PASS run/review/say/time/file/cmd parked wake');
