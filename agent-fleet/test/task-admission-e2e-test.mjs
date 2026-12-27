import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
const root = mkdtempSync(join(tmpdir(), 'task-admission-e2e-'));
const src = join(root,'src'); cpSync(resolve(import.meta.dirname,'../src'),src,{recursive:true});
const cli = join(root,'agent-fleet.mjs');
writeFileSync(cli, `
import {launchDetached,supervise,waitDetached,stopDetached,readState} from './src/detach.mjs';
import {writeFileSync} from 'node:fs';
import {classifyRunnerErrorChannel,makeFailureSignal} from './src/failure-signal.mjs';
import {awaitWorkerAdmission} from './src/task-admission.mjs';
await awaitWorkerAdmission();
const mode=process.argv[2];
if(mode==='__supervise') await supervise(import.meta.filename);
else if(mode==='execute') {
  const kind=process.argv[3];
  writeFileSync(process.env.TEST_ROOT+'/workers', kind+'\\n',{flag:'a'});
  if(kind==='402') {
    process.send({brief:{ok:false,verdict:'fail',firstRequest402:true,toolCalls:0,failureSignal:makeFailureSignal({code:'quota',source:'run-task',raw:'Payment Required',httpStatus:402})},resultText:'402'});
    process.disconnect();
  } else if(kind.startsWith('sol-') || kind.startsWith('terra-')) {
    if (process.env.TEST_DISABLE_CODEX_ON_FAILURE)
      writeFileSync(process.env.AGENT_FLEET_ORDER_FILE,'| codex | 停用 | 用户另说 | fixture |\\n',{flag:'a'});
    const fixture={
      'sol-model':{errorObject:{codexErrorInfo:'modelNotFound'}},
      'sol-rate':{errorObject:{codexErrorInfo:'rateLimitExceeded'}},
      'sol-overload':{errorObject:{codexErrorInfo:'serverOverloaded'}},
      'sol-quota':{errorObject:{codexErrorInfo:'usageLimitExceeded'},httpStatus:429},
      'sol-policy-clean':{errorObject:{codexErrorInfo:'cyberPolicy'}},
      'sol-refusal':{errorObject:{codexErrorInfo:'cyberPolicy'},httpStatus:429},
      'sol-policy-capacity':{errorObject:{codexErrorInfo:'policyCapacityUnavailable'},httpStatus:429},
      'sol-misalignment':{errorObject:{codexErrorInfo:'misalignmentPolicyViolation'}},
      'sol-policy':{errorChannel:'HTTP 429: blocked by safety filter',httpStatus:429},
      'sol-unknown':{errorObject:{codexErrorInfo:'futureProviderError'},httpStatus:429},
      'sol-unknown-policy':{errorObject:{codexErrorInfo:'futurePolicyError'},httpStatus:429},
      'sol-bare429':{httpStatus:429},
      'sol-auth':{errorObject:{codexErrorInfo:'modelNotFound'},httpStatus:403},
      'sol-policy-auth':{errorObject:{codexErrorInfo:'cyberPolicy'},httpStatus:401},
      'sol-business':{errorChannel:'test suite failed'},
      'sol-worked':{errorObject:{codexErrorInfo:'modelNotFound'}},
    }[kind.replace(/^terra-/, 'sol-')];
    const failureSignal=classifyRunnerErrorChannel({source:'code-runner',...fixture});
    process.send({codexMetadata:{family:kind.split('-')[0],failureSignal}});
    process.send({brief:{ok:false,verdict:'fail',toolCalls:kind==='sol-worked'?1:0,failureSignal},resultText:kind});
    process.disconnect();
  } else if(kind==='astra-refusal'||kind==='astra-bio-policy') {
    const astraCode=kind==='astra-bio-policy'?'bioPolicy':'cyberPolicy';
    const message='Server blocked the request';
    const failureSignal=classifyRunnerErrorChannel({source:'code-runner',errorChannel:message,
      errorObject:{message,codexErrorInfo:astraCode}});
    process.send({brief:{ok:false,verdict:'fail',toolCalls:0,failureSignal},resultText:kind});
    process.disconnect();
  } else if(kind==='hold') {
    setTimeout(()=>process.exit(88),20000);
  } else {process.send({brief:{ok:true,verdict:'ok',pending:'none'},resultText:'done'});process.disconnect();}
} else if(mode==='stop') {
  const result=await stopDetached(readState(process.argv[3]));
  console.log(JSON.stringify(result));
} else {
  const brief=process.argv[3];
  const kind=process.argv[4];
  const model=process.env.TEST_PROVIDER_MODEL || (process.env.TEST_PROVIDER_FAULT
    ? (kind.startsWith('sol-') ? 'gpt-6.2-sol' : 'gpt-6.3-astra')
    : 'apily-neon');
  const id=await launchDetached(import.meta.filename,['execute',kind],{cwd:process.env.TEST_ROOT,model,briefPath:brief,name:process.argv[5],noWait:true,resumedFrom:process.env.TEST_RESUMED_FROM||null,explicitRoute:process.env.TEST_EXPLICIT_ROUTE==='1'?true:process.env.TEST_EXPLICIT_ROUTE==='0'?false:undefined});
  if(mode==='wait') process.exitCode=await waitDetached(id,{quiet:true,timeout:25});
}`);
// Mock only the provider-specific relaunch invocation. The real Python selection,
// flock, supervisor, queue, and fleet stop run as separate OS processes.
writeFileSync(join(src,'fleet-go.py'), `
import os, sys, json, subprocess, time
from pathlib import Path
root=Path(os.environ['TEST_ROOT'])
brief=Path(sys.argv[2])
(root/'fallback-entered').write_text('yes')
if os.environ.get('DEFER_FALLBACK')=='1':
    deadline=time.monotonic()+15
    while not (root/'release-fallback').exists():
        if time.monotonic()>deadline: sys.exit(9)
        time.sleep(.025)
meta=json.loads(brief.with_suffix('.json').read_text())
meta.update(attemptId='second',to='gemini',model=None)
brief.with_suffix('.json').write_text(json.dumps(meta))
env=dict(os.environ,FLEET_DISPATCH_ATTEMPT='second',FLEET_DISPATCH_TASK=meta['task_id'])
sys.exit(subprocess.run([os.environ['TEST_NODE'],os.environ['TEST_CLI'],'wait',str(brief),os.environ.get('FALLBACK_WORKER','ok'),'fallback'],env=env).returncode)
`);
function scenario(name, extra={}) {
  const dir=join(root,name);mkdirSync(dir);mkdirSync(join(dir,'runs'));
  const orders=join(dir,'order.md');
  writeFileSync(orders,'| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n| gemini-sub | 正常 | 用户另说 | |\n| apily | 正常 | 用户另说 | |\n');
  const baseEnv={...process.env};
  for(const k of ['FLEET_SLOT_RUN_ID','FLEET_DETACHED_RUN_ID','FLEET_PARENT_RUN_ID','FLEET_OWNER','FLEET_DISPATCH_SESSION','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID']) delete baseEnv[k];
  const env={...baseEnv,AGENT_FLEET_RUNS_DIR:join(dir,'runs'),FLEET_WATCH_DIR:join(dir,'watch'),AGENT_FLEET_ORDER_FILE:orders,TEST_ROOT:dir,TEST_CLI:cli,TEST_NODE:process.execPath,...extra};
  const make=(name,attempt='first',extraMeta={})=>{
    const brief=join(dir,name+'.brief.md');writeFileSync(brief,'fixture');
    writeFileSync(brief.replace(/\.md$/,'.json'),JSON.stringify({task_id:'task-'+dir.split('/').at(-1),attemptId:attempt,first_attempt_id:attempt,to:'gemini',model:'apily-neon',explicit_route:false,explicit_model:false,...extraMeta}));
    return brief;
  };
  const launch=(brief,kind,name,mode='launch',attempt='first')=> run([mode,brief,kind,name],{...env,FLEET_DISPATCH_ATTEMPT:attempt,FLEET_DISPATCH_TASK:'task-'+dir.split('/').at(-1)});
  const states=()=>readdirSync(join(dir,'runs')).filter(n=>n.endsWith('.json')&&n.indexOf('.')===n.length-5).map(n=>JSON.parse(readFileSync(join(dir,'runs',n),'utf8'))).filter(r=>r.detach);
  const workers=()=>existsSync(join(dir,'workers'))?readFileSync(join(dir,'workers'),'utf8').trim().split('\n'):[];
  return {dir,env,make,launch,states,workers,orders,stop:id=>run(['stop',id],env)};
}
function run(args,env){
  const p=spawn(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
  return once(p,'close').then(([code])=>({code,out,err}));
}
async function until(fn){
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,25));}
  throw new Error('fixture timeout');
}
{
  const s=scenario('same-id');
  const results=await Promise.all([s.launch(s.make('a'),'hold','a'),s.launch(s.make('b'),'hold','b')]);
  assert.equal(results.filter(x=>x.code===0).length,1,JSON.stringify(results));
  assert.equal(s.states().length,1);
  const pending=s.states()[0];await until(()=>s.workers().length);
  assert.equal(s.workers().length,1);
  const stopped=await s.stop(pending.runId);assert.equal(stopped.code,0,JSON.stringify(stopped));
  await until(()=>s.states()[0].status==='stopped');
  console.log('PASS 2 concurrent independent launchers, same taskId, distinct names/briefs: exactly 1 worker');
}
{
  const s=scenario('success');
  const result=await s.launch(s.make('source'),'402','source','wait');
  assert.equal(result.code,0,JSON.stringify(result));
  assert.deepEqual(s.workers(),['402','ok']);
  assert.equal(s.states().filter(r=>r.autoFallbackFrom).length,1);
  console.log('PASS real supervisor -> Python 402 selection -> real successor supervisor, wait follows terminal');
}
{
  const s=scenario('stop-before',{DEFER_FALLBACK:'1'});
  const original=s.launch(s.make('source'),'402','source','wait');
  await until(()=>existsSync(join(s.dir,'fallback-entered')));
  const source=s.states().find(r=>r.status==='failed');
  assert.equal((await s.stop(source.runId)).code,0);
  writeFileSync(join(s.dir,'release-fallback'),'go');
  assert.equal((await original).code,1);
  assert.deepEqual(s.workers(),['402']);
  assert.equal(s.states().length,1);
  console.log('PASS stop after fallback selected but before admission: 0 successor workers');
}
{
  const s=scenario('stop-after',{FALLBACK_WORKER:'hold'});
  const original=s.launch(s.make('source'),'402','source','wait');
  await until(()=>s.workers().includes('hold'));
  const source=s.states().find(r=>r.status==='failed');
  assert.equal((await s.stop(source.runId)).code,0);
  assert.equal((await original).code,1);
  assert.equal(s.states().find(r=>r.autoFallbackFrom).status,'stopped');
  console.log('PASS stop original after successor actually started: successor stopped');
}
{
  const s=scenario('order-change',{DEFER_FALLBACK:'1'});
  const original=s.launch(s.make('source'),'402','source','wait');
  await until(()=>existsSync(join(s.dir,'fallback-entered')));
  writeFileSync(s.orders,readFileSync(s.orders,'utf8').replace('gemini-sub | 正常','gemini-sub | 停用'));
  writeFileSync(join(s.dir,'release-fallback'),'go');
  assert.equal((await original).code,1);
  assert.deepEqual(s.workers(),['402']);
  console.log('PASS channel disabled during handoff: 0 successor workers');
}
{
  const s=scenario('stop-race',{DEFER_FALLBACK:'1',FALLBACK_WORKER:'hold'});
  const original=s.launch(s.make('source'),'402','source','wait');
  await until(()=>existsSync(join(s.dir,'fallback-entered')));
  const source=s.states().find(r=>r.status==='failed');
  // Release the real fallback process and launch a separate stop process
  // without ordering sleep. Both contend for the same task's flock.
  writeFileSync(join(s.dir,'release-fallback'),'go');
  const stopped=await s.stop(source.runId);
  assert.equal(stopped.code,0,JSON.stringify(stopped));
  assert.equal((await original).code,1);
  assert(s.states().every(r=>r.status==='failed'||r.status==='stopped'));
  assert(s.workers().length<=2);
  console.log('PASS simultaneous stop and automatic admission: no live successor after stop');
}
{
  const s=scenario('manual-race',{DEFER_FALLBACK:'1',FALLBACK_WORKER:'hold'});
  const original=s.launch(s.make('source'),'402','source','wait');
  await until(()=>existsSync(join(s.dir,'fallback-entered')));
  const manual=s.launch(s.make('manual','manual'),'hold','manual','launch','manual');
  writeFileSync(join(s.dir,'release-fallback'),'go');
  await manual;
  await until(()=>s.workers().length>=2);
  const source=s.states().find(r=>r.status==='failed');
  await s.stop(source.runId);
  assert.equal((await original).code,1);
  assert.equal(s.workers().length,2);
  assert(s.states().every(r=>r.status==='failed'||r.status==='stopped'));
  console.log('PASS simultaneous manual launch and automatic handoff, exactly 1 successor worker');
}
{
  // Exercise the real fleet-go new/relaunch machinery too (including its
  // environment provenance and brief/attempt persistence), without a provider.
  const s=scenario('actual-relaunch');
  const home=join(s.dir,'home'), bin=join(s.dir,'bin');
  mkdirSync(join(home,'.agent-fleet','runs'),{recursive:true});mkdirSync(bin);
  cpSync(resolve(import.meta.dirname,'../skill'),join(root,'skill'),{recursive:true});
  cpSync(resolve(import.meta.dirname,'../src/fleet-go.py'),join(src,'fleet-go.py'));
  writeFileSync(join(bin,'fleet'),`#!/bin/sh
case "$1" in
 status) printf '[]\\n';;
 copy|code)
  kind=ok
  unset TEST_PROVIDER_MODEL
  case " $* " in
    *" --model apily-neon "*) kind=402;;
    *" --terra "*) kind="$TEST_TERRA_FAULT"; export TEST_PROVIDER_MODEL=gpt-6.1-terra;;
    *" --sol "*) kind="$TEST_PROVIDER_FAULT"; export TEST_PROVIDER_MODEL=gpt-6.2-sol;;
  esac
  if [ "$kind" = ok ] && [ -n "$TEST_ASTRA_REFUSAL" ] && [ "$TEST_ASTRA_REFUSAL" != 0 ]; then kind="$TEST_ASTRA_REFUSAL"; fi
  exec "$TEST_NODE" "$TEST_CLI" wait "$2" "$kind" fixture;;
 *) exit 3;;
esac
`,{mode:0o755});
  const env={...s.env,HOME:home,PATH:bin+':'+process.env.PATH,FLEET_DEFAULT_ON:'local'};
  // 未点名模型/执行者（默认选 apily-neon）首请求 402 时自动落到 agy
  const p=spawn('python3',[join(src,'fleet-go.py'),'new','real-first', '--write', home,'--type','copy','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint'],{env,stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
  const [code]=await once(p,'close');
  assert.equal(code,0,JSON.stringify({out,err}));
  assert.deepEqual(s.workers(),['402','ok']);
  const rows=s.states();
  assert.equal(rows.length,2);assert.equal(rows[0].taskId,rows[1].taskId);
  assert.equal(rows.filter(r=>r.autoFallbackFrom).length,1);
  console.log('PASS real fleet-go new (auto) -> genuine relaunch -> successor worker with same taskId, new attemptId');

  // 点名 --to gemini --model apily-neon 首请求 402 时绝不自动落到 agy
  const sExp=scenario('explicit-402-no-fallback');
  const expHome=join(sExp.dir,'home');
  mkdirSync(join(expHome,'.agent-fleet','runs'),{recursive:true});
  const pExp=spawn('python3',[join(src,'fleet-go.py'),'new','explicit-first', '--write', expHome,'--to','gemini','--model','apily-neon','--type','copy','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint'],{env:{...sExp.env,HOME:expHome,PATH:bin+':'+process.env.PATH,FLEET_DEFAULT_ON:'local'},stdio:['ignore','pipe','pipe']});
  let eo='',ee='';pExp.stdout.on('data',b=>eo+=b);pExp.stderr.on('data',b=>ee+=b);
  const [eCode]=await once(pExp,'close');
  assert.equal(eCode,1,JSON.stringify({eo,ee}));
  assert.deepEqual(sExp.workers(),['402']);
  assert.equal(sExp.states().length,1);
  console.log('PASS explicit --model apily-neon 402 does NOT auto-fallback to agy');

  // Codex Terra 点名首请求失败绝不自动改派到 Sol，安全拦截仍正常上报 dispatch-mail
  const terraCases = [
    { name: 'model', fault: 'terra-model', failureCode: 'channel-unavailable' },
    { name: 'quota', fault: 'terra-quota', failureCode: 'quota' },
    { name: 'rate', fault: 'terra-rate', failureCode: 'capacity' },
    { name: 'refusal', fault: 'terra-refusal', failureCode: 'refusal', refusalCode: 'cyberPolicy' },
    { name: 'codex-disabled', fault: 'terra-model', failureCode: 'channel-unavailable', disabled: true },
  ];
  await Promise.all(terraCases.map(async ({ name, fault, failureCode, refusalCode, disabled }) => {
    const test = scenario('terra-' + name, {
      TEST_TERRA_FAULT: fault,
      FLEET_DISPATCH_SESSION: 'e2e-owner',
      ...(disabled ? { TEST_DISABLE_CODEX_ON_FAILURE: '1' } : {}),
    });
    const home = join(test.dir, 'home');
    mkdirSync(join(home, '.agent-fleet', 'runs'), { recursive: true });
    const p = spawn('python3', [join(src, 'fleet-go.py'), 'new', 'terra-first', '--write', home, '--to', 'gpt', '--goal', 'fixture',
      '--on', 'local', '--local-reason', 'fixture', '--workspace', 'local', '--no-lint'],
    { env: { ...test.env, HOME: home, PATH: bin + ':' + process.env.PATH, FLEET_DEFAULT_ON: 'local' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', data => out += data);
    p.stderr.on('data', data => err += data);
    const [code] = await once(p, 'close');
    assert.equal(code, 1, JSON.stringify({ out, err }));
    assert.deepEqual(test.workers(), [fault]);
    const rows = test.states();
    assert.equal(rows.length, 1);
    const source = rows.find(row => row.family === 'terra');
    assert.equal(source.status, 'failed');
    assert.equal(source.model, 'gpt-6.1-terra');
    assert.equal(source.failureSignal.code, failureCode);
    assert.equal(existsSync(join(test.dir, 'runs', source.runId + '.auto-fallback')), false);
    if (refusalCode) {
      await until(() => {
        const mail = spawnSync('python3', [join(src, 'watch-store.py'), 'dispatch-mail', '--owner', 'e2e-owner', '--once'],
          { env: { ...test.env, HOME: home }, encoding: 'utf8' });
        assert.equal(mail.status, 0, mail.stdout + mail.stderr);
        const notices = mail.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        return notices.some(row => row.summary.includes(`Codex 拒绝（${refusalCode}）`) &&
          row.summary.includes(`运行编号 ${source.runId}`));
      });
    }
    console.log('PASS Terra', name, '(no auto-fallback; refusal reporting intact)');
  }));

  // Codex Sol 点名首请求失败（含安全拦截/容量/模型不可用）绝不自动改派到 Astra，安全拦截原样上报 dispatch-mail
  const cases = [
    ['model', 'modelNotFound', null], ['rate', 'rateLimitExceeded', null],
    ['quota', 'usageLimitExceeded', null], ['overload', 'serverOverloaded', null],
    ['policy-clean', 'cyberPolicy', 'cyberPolicy'],
    ['refusal', 'cyberPolicy', 'cyberPolicy'],
    ['policy-capacity', 'policyCapacityUnavailable', 'policyCapacityUnavailable'],
    ['misalignment', 'misalignmentPolicyViolation', 'misalignmentPolicyViolation'],
    ['policy', null, null], ['unknown', null, null], ['unknown-policy', null, null],
    ['bare429', null, null], ['auth', null, null], ['policy-auth', null, null],
    ['business', null, null], ['worked', null, null],
  ];
  await Promise.all(cases.map(async ([fault, expectedCode, expectedRefusalNotice]) => {
    const test = scenario('sol-' + fault, {
      TEST_PROVIDER_FAULT: 'sol-' + fault,
      FLEET_DISPATCH_SESSION: 'e2e-owner',
    });
    const home = join(test.dir,'home');
    mkdirSync(join(home,'.agent-fleet','runs'),{recursive:true});
    const p = spawn('python3',[join(src,'fleet-go.py'),'new','sol-first', '--write', home,'--to','gpt','--sol','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint'],
      {env:{...test.env,HOME:home,PATH:bin+':'+process.env.PATH,FLEET_DEFAULT_ON:'local'},stdio:['ignore','pipe','pipe']});
    let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
    const [code]=await once(p,'close');
    assert.equal(code, 1, JSON.stringify({out,err}));
    assert.deepEqual(test.workers(), ['sol-' + fault]);
    const rows=test.states();
    assert.equal(rows.length, 1);
    if (expectedCode) assert.equal(rows[0].failureSignal.codexErrorCode, expectedCode);
    if (['policy-clean','refusal','policy-capacity','misalignment','policy','unknown-policy','policy-auth'].includes(fault)) {
      assert.equal(rows[0].failureSignal.code, 'refusal');
    }
    assert.equal(existsSync(join(test.dir, 'runs', rows[0].runId + '.auto-fallback')), false);
    if (expectedRefusalNotice) {
      await until(() => {
        const mail = spawnSync('python3', [join(src,'watch-store.py'), 'dispatch-mail', '--owner', 'e2e-owner', '--once'],
          { env: { ...test.env, HOME: home }, encoding: 'utf8' });
        assert.equal(mail.status, 0, mail.stdout + mail.stderr);
        const notices = mail.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        return notices.some(row => row.summary.includes(`Codex 拒绝（${expectedRefusalNotice}）`) &&
          row.summary.includes(`运行编号 ${rows[0].runId}`));
      });
    }
    console.log('PASS Sol', fault, 'preserves source failure without auto-fallback');
  }));

  // Resumed Sol session hitting policy must never trigger automatic fallback.
  {
    const test = scenario('sol-resumed-policy', {
      TEST_PROVIDER_FAULT: 'sol-refusal',
      TEST_RESUMED_FROM: 'prior-sol-run',
    });
    const home = join(test.dir, 'home');
    mkdirSync(join(home, '.agent-fleet', 'runs'), { recursive: true });
    const p = spawn('python3', [join(src,'fleet-go.py'),'new','sol-resumed', '--write', home,'--to','gpt','--sol','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint'],
      { env: { ...test.env, HOME: home, PATH: bin + ':' + process.env.PATH, FLEET_DEFAULT_ON: 'local' }, stdio: ['ignore','pipe','pipe'] });
    let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
    const [code] = await once(p, 'close');
    assert.equal(code, 1, JSON.stringify({ out, err }));
    assert.deepEqual(test.workers(), ['sol-refusal']);
    assert.equal(test.states().length, 1);
    console.log('PASS resumed Sol policy block does not trigger fallback');
  }
}
