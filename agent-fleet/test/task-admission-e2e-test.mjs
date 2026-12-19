import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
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
  } else if(kind.startsWith('sol-')) {
    const fixture={
      'sol-model':{errorObject:{code:'model_not_found'},httpStatus:404},
      'sol-rate':{errorChannel:'unexpected status 429'},
      'sol-quota':{errorObject:{code:'insufficient_quota'},httpStatus:429},
      'sol-refusal':{errorObject:{code:'content_filter'},httpStatus:429},
      'sol-policy':{errorChannel:'HTTP 429: blocked by safety filter'},
    }[kind];
    const failureSignal=classifyRunnerErrorChannel({source:'code-runner',...fixture});
    process.send({codexMetadata:{family:'sol',failureSignal}});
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
  const model=process.env.TEST_PROVIDER_FAULT
    ? (kind.startsWith('sol-') ? 'gpt-6.2-sol' : 'gpt-6.3-astra')
    : 'apily-neon';
  const id=await launchDetached(import.meta.filename,['execute',kind],{cwd:process.env.TEST_ROOT,model,briefPath:brief,name:process.argv[5],noWait:true});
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
  const env={...process.env,AGENT_FLEET_RUNS_DIR:join(dir,'runs'),AGENT_FLEET_ORDER_FILE:orders,TEST_ROOT:dir,TEST_CLI:cli,TEST_NODE:process.execPath,...extra};
  const make=(name,attempt='first')=>{
    const brief=join(dir,name+'.brief.md');writeFileSync(brief,'fixture');
    writeFileSync(brief.replace(/\.md$/,'.json'),JSON.stringify({task_id:'task-'+dir.split('/').at(-1),attemptId:attempt,first_attempt_id:attempt,to:'gemini',model:'apily-neon'}));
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
  case " $* " in *" --model apily-neon "*) kind=402;; *" --sol "*) kind="$TEST_PROVIDER_FAULT";; esac
  exec "$TEST_NODE" "$TEST_CLI" wait "$2" "$kind" fixture;;
 *) exit 3;;
esac
`,{mode:0o755});
  const env={...s.env,HOME:home,PATH:bin+':'+process.env.PATH,FLEET_DEFAULT_ON:'local'};
  const p=spawn('python3',[join(src,'fleet-go.py'),'new','real-first','--to','gemini','--model','apily-neon','--type','copy','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint'],{env,stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
  const [code]=await once(p,'close');
  assert.equal(code,0,JSON.stringify({out,err}));
  assert.deepEqual(s.workers(),['402','ok']);
  const rows=s.states();
  assert.equal(rows.length,2);assert.equal(rows[0].taskId,rows[1].taskId);
  assert.equal(rows.filter(r=>r.autoFallbackFrom).length,1);
  console.log('PASS real fleet-go new -> genuine relaunch -> successor worker with same taskId, new attemptId');

  for (const fault of ['model', 'rate', 'quota', 'refusal', 'policy']) {
    const test = scenario('sol-' + fault, { TEST_PROVIDER_FAULT: 'sol-' + fault });
    const home = join(test.dir,'home');
    mkdirSync(join(home,'.agent-fleet','runs'),{recursive:true});
    const runFleetGo = async args => {
      const p = spawn('python3',[join(src,'fleet-go.py'),...args],
        {env:{...test.env,HOME:home,PATH:bin+':'+process.env.PATH,FLEET_DEFAULT_ON:'local'},stdio:['ignore','pipe','pipe']});
      let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);
      const [code]=await once(p,'close');
      return {code,out,err};
    };
    const result = await runFleetGo(['new','sol-first','--to','gpt','--goal','fixture','--on','local','--local-reason','fixture','--workspace','local','--no-lint']);
    assert.equal(result.code, 1, JSON.stringify(result));
    assert.deepEqual(test.workers(), ['sol-' + fault], JSON.stringify(result));
    const [source, ...successors] = test.states();
    assert.equal(source.family, 'sol');
    assert.equal(source.status, 'failed');
    assert.deepEqual(successors, []);
    console.log('PASS Sol', fault, 'preserves source failure');
  }
}
