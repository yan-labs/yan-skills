import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { writeYield, readYield, resolveYield, readWaitReceipt } from '../src/yield.mjs';
const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'fleet-handoff-park-'));
process.env.AGENT_FLEET_RUNS_DIR = root;
const handoff = {type:'handoff',text:'五项交接',next:'先核对作业'};
try {
  const original = writeYield('legacy', {type:'park',until:'job:job-old',say:'查作业',timeout:'5m'});
  assert.throws(() => writeYield('legacy',handoff), /已有未处理/);
  assert.deepEqual(readYield('legacy'), JSON.parse(JSON.stringify(original)), '旧版监督器的等待不能改变');
  writeFileSync(join(root,'finished.pid.json'), JSON.stringify({yieldHandoffProtocol:1,finished:true}));
  assert.throws(() => writeYield('finished',handoff), /监督器已结束/);
  writeFileSync(join(root,'next.pid.json'), JSON.stringify({yieldHandoffProtocol:1}));
  const park = writeYield('next', {type:'park',until:'job:job-next',say:'查作业',timeout:'5m'});
  const pending = writeYield('next', handoff);
  assert.equal(pending.type,'park'); assert.equal(pending.until,park.until); assert.equal(pending.deadlineAt,park.deadlineAt);
  assert.throws(() => writeYield('next',handoff), /已有未处理/);
  resolveYield('next',park,{status:'done'});
  const promoted = readYield('next');
  assert.equal(promoted.type,'handoff'); assert.equal(promoted.next,handoff.next);
  assert.equal(readWaitReceipt('next').condition,park.until); assert.equal(readWaitReceipt('next').status,'done');
  resolveYield('next',park,{status:'done'});
  assert.equal(readYield('next').type,'handoff', '旧的 resolve 不得覆盖已接管交接');
  writeFileSync(join(root,'blocked.pid.json'), JSON.stringify({yieldHandoffProtocol:1}));
  const blockedPark=writeYield('blocked',{type:'park',until:'reply',say:'等输入',timeout:'5m'});
  writeYield('blocked',handoff);
  resolveYield('blocked',blockedPark,{status:'stopped'});
  assert.equal(readYield('blocked').type,'park'); assert.ok(readYield('blocked').pendingHandoff);
  assert.throws(() => writeYield('blocked',handoff), /已有未处理|阻断/);
  writeFileSync(join(root,'timeout.pid.json'), JSON.stringify({yieldHandoffProtocol:1}));
  const timed=writeYield('timeout',{type:'park',until:'reply',say:'等输入',timeout:'5m'});
  resolveYield('timeout',timed,{status:'timeout'});
  const timedAgain=writeYield('timeout',{type:'park',until:'reply',say:'等输入',timeout:'5m'});
  writeYield('timeout',handoff);
  resolveYield('timeout',timedAgain,{status:'timeout'});
  assert.equal(readYield('timeout').type,'park'); assert.ok(readYield('timeout').pendingHandoff);
  assert.throws(() => writeYield('timeout',handoff), /已有未处理|阻断/);
  const blocked=writeYield('timeout',{type:'blocked',need:'input',what:'超时',tried:'两次',who:'主会话'});
  assert.ok(blocked.pendingHandoff, '二次超时继续阻断并保留交接');
  const moduleUrl=new URL('../src/yield.mjs', import.meta.url).href;
  const run = code => new Promise((done, reject) => {
    const child=spawn(process.execPath,['--input-type=module','-e',code],{env:process.env,stdio:['ignore','ignore','pipe']});
    let error=''; child.stderr.on('data',chunk=>error+=chunk);
    child.on('exit',status=>status===0?done():reject(Error(error)));
  });
  for (let i=0;i<12;i++) {
    const id='race-'+i;
    writeFileSync(join(root,id+'.pid.json'), JSON.stringify({yieldHandoffProtocol:1}));
    const observed=writeYield(id,{type:'park',until:'job:job-'+i,say:'查作业',timeout:'5m'});
    await Promise.all([
      run(`import {writeYield} from ${JSON.stringify(moduleUrl)}; writeYield(${JSON.stringify(id)},${JSON.stringify(handoff)});`),
      run(`import {resolveYield} from ${JSON.stringify(moduleUrl)}; resolveYield(${JSON.stringify(id)},${JSON.stringify(observed)},{status:'done'});`),
    ]);
    assert.equal(readYield(id).type,'handoff',id);
    assert.equal(readYield(id).completedWait.until, observed.until, id + ' retains complete wait');
    assert.equal(readWaitReceipt(id).condition,observed.until,id);
    assert.equal(readWaitReceipt(id).status,'done',id);
  }
  for (let i=0;i<12;i++) {
    const id='close-race-'+i, writer=join(root,id+'.writer'), closer=join(root,id+'.closer');
    writeFileSync(join(root,id+'.pid.json'), JSON.stringify({yieldHandoffProtocol:1}));
    await Promise.all([
      run(`import {writeYield} from ${JSON.stringify(moduleUrl)}; import {writeFileSync} from 'node:fs'; try {writeYield(${JSON.stringify(id)},${JSON.stringify(handoff)});writeFileSync(${JSON.stringify(writer)},'accepted')} catch {writeFileSync(${JSON.stringify(writer)},'rejected')}`),
      run(`import {closeYieldHandoff} from ${JSON.stringify(moduleUrl)}; import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(closer)},String(closeYieldHandoff(${JSON.stringify(id)})))`),
    ]);
    const accepted=readFileSync(writer,'utf8')==='accepted', closed=readFileSync(closer,'utf8')==='true';
    assert.notEqual(accepted,closed,id+' accepted handoff must prevent closing');
    if (accepted) assert.equal(readYield(id).type,'handoff');
  }
  console.log('PASS - 12 process races atomically arbitrate handoff and supervisor close');
  console.log('PASS - 12 process races preserve handoff and exact wait receipt');
  console.log('PASS - pending handoff preserves wait, stale resolve and legacy boundary');
} finally { rmSync(root,{recursive:true,force:true}); }
