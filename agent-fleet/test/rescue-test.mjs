import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { launchDetached, readState, supervise, waitDetached } from '../src/detach.mjs';
import { createRescue, safeScope, observeStep } from '../src/rescue.mjs';

const self = fileURLToPath(import.meta.url);
const dir = process.env.AGENT_FLEET_RUNS_DIR;
assert.ok(dir && dirname(dir) === dirname(process.env.TMPDIR) && dir.endsWith('/runs'),
  'run through test/assert-helper.mjs --isolated');
const minute = 60000;
const clock = join(dir, 'clock');
const [scenario] = process.argv.slice(2);
if (scenario === '__supervise') {
  const worker = process.env.RESCUE_TEST_AGY ? fileURLToPath(new URL('../bin/agent-fleet.mjs',import.meta.url)) : self;
  await supervise(worker, { heartbeatMs:50, now:() => Number(readFileSync(clock)) });
} else if (scenario) {
  const marker = join(dir, scenario);
  if (existsSync(marker)) {
    assert.equal(process.argv.includes('--resume-session'), scenario === 'stall');
    if (!['silent','crash'].includes(scenario)) assert.match(process.env.FLEET_RESCUE_NOTE, /检查点/);
    process.send({brief:{ok:true, verdict:'ok'}, resultText:'completed'});
    process.disconnect();
  } else {
    writeFileSync(marker, 'started');
    if (scenario === 'silent') writeFileSync(join(dir,process.env.FLEET_DETACHED_RUN_ID + '.result.md'),'');
    if (scenario === 'crash') process.exit(1);
    if (scenario === 'release') {
      writeFileSync(clock, String(5*minute));
      const check = setInterval(() => {
        const rec = readState(process.env.FLEET_DETACHED_RUN_ID);
        if (!rec.rescue?.alert) return;
        clearInterval(check);
        process.send({brief:{ok:true, verdict:'ok'}, resultText:'safe finish'});
        process.disconnect();
      }, 50);
      setTimeout(() => process.exit(2), 8000).unref();
    } else if (scenario === 'stall') {
      observeStep('工具完成');
      process.send({sdkMetadata:{sessionId:'test-session'}});
    }
    if (scenario === 'loop') for (let i=0;i<3;i++) observeStep('工具完成', 'pwd', 'same');
    if (scenario === 'hour') observeStep('执行者输出');
    if (scenario === 'busy') {
      observeStep('工具开始', 'pwd');
      process.send({ unsafeToResume:true, activeTool:true });
    }
    // Advance only after the supervisor has persisted the IPC observations.
    if (scenario !== 'release') {
      const timer = setInterval(() => {
        const state = readState(process.env.FLEET_DETACHED_RUN_ID);
        if (scenario !== 'silent' && state?.rescue?.step === '等待首次输出') return;
        if (scenario === 'busy' && state.rescue.activeMs < 19*minute) {
          writeFileSync(clock,String(19*minute));
          return;
        }
        clearInterval(timer);
        writeFileSync(clock, String(({silent:5,stall:20,busy:20,loop:1,hour:60})[scenario]*minute));
      }, 60);
      setTimeout(() => process.exit(2), 12000);
    }
  }
} else {
  for (const [name, action] of Object.entries({silent:'retry',crash:'retry',stall:'resume',busy:'fresh',loop:'fresh',hour:'fresh'})) {
    writeFileSync(clock,'0');
    const id = await launchDetached(self, [name], {model:'mock', cwd:dir, actions:['只读'], noWait:true});
    await waitDetached(id, {quiet:true});
    const rec = readState(id);
    assert.equal(rec.status,'done', JSON.stringify(rec.rescue));
    assert.equal(JSON.parse(readFileSync(join(dir,id+'.supervision-checkpoint.json'))).action, action);
    console.log('PASS', name, rec.rescue.reason, action);
  }
  writeFileSync(clock,'0');
  const release = await launchDetached(self,['release'],{model:'mock',cwd:dir,actions:['发布'],noWait:true});
  await waitDetached(release,{quiet:true});
  const releaseState = readState(release);
  assert.equal(releaseState.status,'done');
  assert.match(releaseState.rescue.alert,/无法安全重启/);
  assert.deepEqual(releaseState.rescue.attempts,[]);
  console.log('PASS release alerted and finished on original worker');
  await realAgyRunner();
  const safe = {safe:true};
  for (const type of ['queued','parked','after']) {
    const r = createRescue(0);
    assert.equal(r.check(80*minute,{...safe,paused:true}),undefined);
    assert.equal(r.check(81*minute,safe),undefined);
    assert.equal(r.state.activeMs,0);
  }
  const r=createRescue(0);
  for (let i=1;i<=40;i++) {
    r.observe({kind:'长命令输出'},i*minute);
    assert.equal(r.check(i*minute,{...safe,busy:true}),undefined);
  }
  assert.equal(r.check(45*minute,safe),'wrap');
  assert.equal(r.check(46*minute,safe),undefined);
  assert.equal(r.check(60*minute,safe),'fresh');
  for (const action of ['发布','删除','付款','线上写入']) {
    assert.equal(safeScope({actions:[action]}),false);
    assert.equal(createRescue(0).check(5*minute,{safe:false}),'alert');
  }
  const limit=createRescue(0);
  limit.state.attempts.push('retry');
  assert.equal(limit.check(5*minute,safe),'alert');
  limit.state.attempts.push('resume');
  limit.observe({kind:'工具完成'},6*minute);
  assert.equal(limit.check(26*minute,safe),'alert');
  console.log('PASS waits, long command, wrap, risky actions, retry limits');
}

// Real CLI and agy runner with a local provider stub. SIGTERM writes a diagnostic result.
async function realAgyRunner() {
  process.env.RESCUE_TEST_AGY = '1';
  writeFileSync(clock,'0');
  process.env.FLEET_AGY_BIN=join(dir,'fake-agy');
  process.env.AGENT_FLEET_ORDER_FILE=join(dir,'order.md');
  writeFileSync(process.env.AGENT_FLEET_ORDER_FILE,'| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
  writeFileSync(process.env.FLEET_AGY_BIN,`#!/usr/bin/env node
const fs=require('node:fs');
if(process.argv[2]==='conversations') process.exit(0);
const clock=${JSON.stringify(clock)};
if(+fs.readFileSync(clock)===0){
  fs.writeFileSync(clock,'300000');
  setTimeout(()=>process.exit(2),8000);
}else console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'已完成模拟验收'}}));
`,{mode:0o755});
  const id=await launchDetached(self,['copy','--prompt','fixture','--agent-mode','--cwd',dir],{model:'agy',actions:['只读'],cwd:dir,noWait:true});
  await waitDetached(id,{timeout:20,quiet:true});
  const rec = readState(id);
  assert.equal(rec.status, 'done');
  assert.deepEqual(rec.rescue.attempts, ['retry']);
  console.log('PASS agy startup after diagnostic SIGTERM result');
}
