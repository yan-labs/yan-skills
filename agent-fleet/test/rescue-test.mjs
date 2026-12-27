import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { launchDetached, readState, supervise, waitDetached } from '../src/detach.mjs';
import { createRescue, safeScope, observeStep } from '../src/rescue.mjs';
import { startBackground } from '../src/yield.mjs';

const self = fileURLToPath(import.meta.url), dir = process.env.AGENT_FLEET_RUNS_DIR;
assert.ok(dir && dirname(dir) === dirname(process.env.TMPDIR) && dir.endsWith('/runs'), 'use --isolated');
const minute = 60000, name = process.env.RESCUE_CASE;
const clock = join(dir,'clock'), marker = join(dir,'starts'), briefPath = join(dir,'task.md');
const grants = {version:1, auth:['review'], actions:['只读']};
const amend = data => writeFileSync(join(dir,'task.json'), JSON.stringify({grants:data}));
const [scenario] = process.argv.slice(2);
const actions = {silent:'retry', stall:'resume',  slow250:'retry', slow5000:'retry', agy:'retry'};
if (scenario === '__supervise') {
  const cli = /^(agy|grok)/.test(name) ? fileURLToPath(new URL('../bin/agent-fleet.mjs',import.meta.url)) : self;
  let at = 0;
  setInterval(() => {
    const target = Number(readFileSync(clock));
    at = name.startsWith('jump') ? target : Math.min(at+minute,target);
  },100).unref();
  await supervise(cli, {heartbeatMs:30, now:() => at});
} else if (scenario) {
  const id = process.env.FLEET_DETACHED_RUN_ID;
  const finish = () => { process.send({brief:{ok:true, verdict:'ok'}, resultText:'completed'}); process.disconnect(); };
  if (existsSync(marker)) {
    assert.equal(process.argv.includes('--resume-session'), name === 'stall');
    if (actions[name] !== 'retry') assert.match(process.env.FLEET_RESCUE_NOTE, /检查点/);
    if (name.startsWith('slow')) assert.ok(existsSync(marker+'.gone'));
    finish();
  } else {
    writeFileSync(marker,'1');
    if (name === 'crash') process.exit(1);
    if (name.startsWith('slow') || name === 'child') {
      const child = spawn(process.execPath, ['-e', `
        process.on('SIGTERM',()=>setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(marker+'.gone')},'1');process.exit()},${Number(name.slice(4))||0}));
        process.stdout.write('ready'); setTimeout(()=>process.exit(),12000);
      `], {stdio:['ignore','pipe','ignore']});
      await new Promise(resolve => child.stdout.once('data',resolve));
      child.stdout.destroy();
      if (name !== 'child') process.send({providerPid:child.pid});
      else child.unref();
    }
    if (name === 'stall') { observeStep('工具开始','git diff HEAD'); observeStep('工具完成'); process.send({unsafeToResume:false}); process.send({sdkMetadata:{sessionId:'test-session'}}); }
    if (name === 'amend') amend({...grants,auth:['deploy-prod']});
    if (name === 'bg') startBackground([process.execPath,'-e','setTimeout(()=>{},10000)'],dir);
    if (name === 'edit') execFileSync('git',['init','-q',dir]);
    if (['loop','edit'].includes(name)) for (let i=0;i<3;i++) {
      if (name === 'edit') { writeFileSync(marker+'.edit',String(i)); observeStep('工具开始','Edit'); execFileSync('git',['-C',dir,'status']); }
      observeStep('工具完成','git status','clean');
    }
    const target = ({hour:60,stall:21,loop:1,edit:2,jump25:25,jump60:60})[name] || 5;
    if (name === 'hour') observeStep('执行者输出');
    writeFileSync(clock,String(target*minute));
    const timer = setInterval(()=>{
      const {rescue:r} = readState(id);
      if (name === 'hour' && r.activeMs < 59*minute) observeStep('执行者输出');
      if (actions[name] || (!r.alert && r.activeMs < target*minute && !name.startsWith('jump'))) return;
      if (name.startsWith('jump') && r.progressAt !== target*minute) return;
      if (!r.alert && !['edit','jump25','jump60'].includes(name)) return;
      clearInterval(timer);
      finish();
    },70);
    setTimeout(()=>process.exit(2),15000).unref();
  }
} else if (!name) {
  const cases = [...Object.keys(actions),'hour','agy-idle','agy-twice','agy-deploy','agy-tool','agy-push','crash','loop','edit','jump25','jump60','amend','bg','child','grok-output','grok-quiet','grok-release'];
  const paused = createRescue(0);
  paused.check(80*minute,{paused:true});
  assert.equal(paused.check(81*minute,{}),undefined);
  assert.equal(paused.state.activeMs,0);
  const r = createRescue(0);
  for (let i=1;i<=60;i++) { r.observe({kind:'输出'},i*minute); assert.equal(r.check(i*minute,{codex:true}),undefined); }
  r.state.attempts.push('resume','fresh');
  for (let i=61;i<=80;i++) assert.equal(r.check(i*minute,{codex:true}),i===80?'alert':undefined);
  for (let i=0;i<cases.length;i+=3) await Promise.all(cases.slice(i,i+3).map(test => new Promise((resolve,reject)=>{
    const proc = spawn(process.execPath,['test/assert-helper.mjs','--isolated','node',self],
      {env:{...process.env,RESCUE_CASE:test},stdio:'inherit'});
    proc.on('exit',code=>code===0 ? resolve() : reject(new Error(test)));
  })));
} else {
  writeFileSync(clock,'0');
  writeFileSync(briefPath,'动作: 只读\n## 目标\n核对本地文件\n');
  amend({...grants,actions:[]});
  assert.ok(safeScope({...grants,actions:[],briefPath}));
  amend(grants);
  assert.ok(safeScope({...grants,briefPath}) && !safeScope({...grants,briefPath,auth:[]}));
  const grok = name.startsWith('grok'), agy = name.startsWith('agy');
  const idle = name.startsWith('agy-');
  if (idle) process.env.FLEET_AGY_IDLE_TIMEOUT_S='2';
  if (name==='agy-deploy') amend({...grants,actions:['部署'],auth:['deploy-prod'],deploy_prod:true});
  if (name==='agy-push') {
    writeFileSync(briefPath,'动作: 推送功能分支并开 PR\n## 目标\n推送并开 PR');
    writeFileSync(join(dir,'task.json'),JSON.stringify({
      grants:{version:1,auth:['local-commit'],actions:['推送'],push:true,repo:dir},
      worktree:{branch:'fleet/fixture',path:dir}
    }));
  }
  const bin = join(dir,'mock');
  process.env.AGENT_FLEET_ORDER_FILE=join(dir,'order.md');
  writeFileSync(process.env.AGENT_FLEET_ORDER_FILE,'| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n| grok | 正常 | 用户另说 | 测试 |\n');
  process.env.FLEET_AGY_BIN = process.env.FLEET_GROK_BIN = bin;
  writeFileSync(bin,`#!/usr/bin/env node
const fs=require('fs'), clock=${JSON.stringify(clock)}, marker=${JSON.stringify(marker)};
if(process.argv[2]==='conversations') process.exit(0);
if(process.argv[2]==='models'){console.log('Default model: grok-fixture'); process.exit(0);}
fs.appendFileSync(marker,'1');
const emit = e=>console.log(JSON.stringify(e));
if(${agy}) {
  if (${idle}) {
    const first = fs.readFileSync(marker,'utf8')==='1';
    const prompt = process.argv[process.argv.indexOf('-p')+1];
    if (!first) {
      if (!prompt.includes('从检查点')) process.exit(3);
      const cp=require('child_process'), runs=require('path').dirname(marker);
      cp.execFileSync('python3',[${JSON.stringify(fileURLToPath(new URL('../bin/fleet-watch.py',import.meta.url)))},'--once'],
        {env:{...process.env,HOME:runs,AGENT_FLEET_RUNS_DIR:runs,FLEET_WATCH_DIR:runs+'/watch',PYTHONDONTWRITEBYTECODE:'1'}});
      const count=cp.execFileSync('sqlite3',[runs+'/watch/mailbox.sqlite3','select count(*) from events']);
      fs.writeFileSync(marker+'.events',count);
    }
    if (${name==='agy-push'} && (first || !prompt.includes('已有的 PR') || !fs.existsSync(marker+'.pr')))
      fs.appendFileSync(marker+'.pr','1');
    if (${name==='agy-tool'}) {
      emit({event:'step_update',step_update:{step_index:3,step_type:'tool',state:'ACTIVE'}});
      require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},2600)']).on('exit',()=>{
        emit({event:'step_update',step_update:{step_index:3,step_type:'tool',state:'DONE'}});
        emit({event:'result',result:{status:'SUCCESS',response:'已完成模拟验收'}});
      });
    } else if (first || ${name==='agy-twice'}) {
      emit({event:'init',conversation_id:'11111111-1111-1111-1111-111111111111'});
      emit({event:'step_update',step_update:{step_index:3,step_type:'tool',state:'ACTIVE'}});
      setTimeout(()=>process.exit(2),6000);
    } else emit({event:'result',result:{status:'SUCCESS',response:'已完成模拟验收'}});
  } else if(+fs.readFileSync(clock)===0){fs.writeFileSync(clock,'300000'); setTimeout(()=>process.exit(2),9000);}
  else emit({event:'result',result:{status:'SUCCESS',response:'已完成模拟验收'}});
} else {
  emit({type:'tool_call',toolCallId:'one',rawInput:{command:'${name==='grok-quiet'?'git status':'make test'}'}});
  const tool = require('child_process').spawn(process.execPath,['-e',"${name!=='grok-quiet'?'setInterval(()=>console.log(1),1000);':''}setTimeout(()=>process.exit(),8500)"]);
  tool.stdout.on('data',()=>emit({type:'tool_call_update',toolCallId:'one',status:'running',data:'output'}));
  fs.writeFileSync(clock,String(${name==='grok-release'?61:40}*60000));
  tool.on('exit',()=>{
    emit({type:'tool_call_update',toolCallId:'one',status:'completed'});
    emit({type:'text',data:'结论：完成。'});
    emit({type:'end',stopReason:'end_turn',num_turns:1});
  });
}`,{mode:0o755});
  if (name==='grok-release') amend({...grants,actions:['发布'],auth:['deploy-prod']});
  const args = grok ? ['grok-cli','fixture','--cwd',dir,'--attach','--json'] :
    agy ? ['copy','--prompt','fixture','--agent-mode','--cwd',dir] : [name];
  const id = await launchDetached(self,args,{model:grok?'grok-cli:fixture':agy?'agy':'mock',cwd:dir,briefPath,noWait:true});
  await waitDetached(id,{timeout:30,quiet:true});
  const rec=readState(id), r=rec.rescue;
  assert.equal(rec.status,['crash','agy-twice','agy-deploy'].includes(name)?'failed':'done',JSON.stringify([r,rec.error,rec.stderr]));
  if (idle) {
    const once = ['agy-deploy','agy-tool'].includes(name);
    assert.equal(readFileSync(marker,'utf8'),once?'1':'11');
    assert.deepEqual(r.attempts,once?[]:['fresh']);
    if (!once) assert.equal(readFileSync(marker+'.events','utf8').trim(),'0');
    if (name==='agy-push') assert.equal(readFileSync(marker+'.pr','utf8'),'1');
    const env = {...process.env,FLEET_WATCH_DIR:join(dir,'watch'),PYTHONDONTWRITEBYTECODE:'1'};
    for (let i=0;i<2;i++) execFileSync('python3',['bin/fleet-watch.py','--once'],{env});
    const events = execFileSync('sqlite3',[join(env.FLEET_WATCH_DIR,'mailbox.sqlite3'),
      "select kind from events where run='"+id+"'"],{encoding:'utf8'}).trim();
    assert.equal(events,'terminal');
    assert.ok(!r.alert);
  } else if (actions[name]) assert.equal(JSON.parse(readFileSync(join(dir,id+'.supervision-checkpoint.json'))).action,actions[name]);
  else {
    assert.deepEqual(r.attempts,[]);
    assert.equal(readFileSync(marker,'utf8'),'1');
    if (['hour','amend','bg','child','loop','grok-quiet','grok-release'].includes(name)) assert.ok(r.alert,JSON.stringify(r));
    else assert.ok(!r.alert);
    if (grok) assert.ok(r.activeMs >= (name==='grok-release'?60:40)*minute,JSON.stringify(r));
    if (name==='grok-release') assert.equal(r.reason,'满60分钟');
    if (name.startsWith('jump')) assert.equal(r.activeMs,0);
  }
  console.log('PASS',name,r.reason,actions[name] || r.attempts[0] || r.alert || 'untouched');
}
