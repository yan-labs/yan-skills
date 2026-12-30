import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodeModule from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detachParts } from './suites.mjs';

const part = process.argv[2];
if (part && !detachParts.includes(part)) throw new Error('Unknown detach scenario: ' + part);
const includes = name => !part || part === name;

function launchTimeout(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2000;
}
const launchTimeoutMs = launchTimeout(process.env.FLEET_TEST_LAUNCH_TIMEOUT_MS);

if (includes('launch')) {
for (const value of [undefined, '', 'abc', '0', '-1', 'Infinity']) assert.equal(launchTimeout(value), 2000);
assert.equal(launchTimeout('10000'), 10000);
execFileSync(process.execPath, [resolve('test/assert-helper.mjs'), '--isolated', process.execPath, resolve('test/detach-ipc-test.mjs')], {stdio:'inherit'});
execFileSync(process.execPath, [resolve('test/assert-helper.mjs'), '--isolated', process.execPath, resolve('test/detach-start-test.mjs')], {stdio:'inherit'});
const { killGroup } = await import('../src/detach.mjs');
const realKill = process.kill;
try { process.kill = () => { throw Object.assign(new Error('denied'), {code:'EPERM'}); }; assert.doesNotThrow(() => killGroup(99999999, 'SIGTERM')); } finally { process.kill = realKill; }
}

const scratch = mkdtempSync(join(tmpdir(), 'fleet-detach-'));
const cli = resolve('bin/agent-fleet.mjs');
const runs = join(scratch, 'runs');
mkdirSync(runs);
const stub = join(scratch, 'runner');
writeFileSync(stub, `#!/bin/sh
out=
if [ "$1" = 'app-server' ]; then
  exec node -e 'require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const request = JSON.parse(line);
    if (request.id !== undefined) console.log(JSON.stringify({id:request.id,result:{}}));
  });'
fi
if [ -n "$FLEET_TEST_ARGS" ]; then printf '%s\\n' "$@" > "$FLEET_TEST_ARGS"; fi
if [ -n "$FLEET_TEST_SESSION" ]; then printf '{"type":"thread.started","thread_id":"%s"}\\n' "$FLEET_TEST_SESSION"; fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then shift; out=$1; fi
  shift
done
if [ -z "$out" ]; then
  out="$FLEET_TEST_RESULT"
elif [ -n "$FLEET_TEST_PROMPTS" ]; then
  cat >> "$FLEET_TEST_PROMPTS"
  printf '\\n' >> "$FLEET_TEST_PROMPTS"
else
  cat >/dev/null
fi
if [ -n "$FLEET_TEST_RELEASE" ]; then
  # Keep the orphan alive through the running-state assertions, then release it
  # immediately. A failed test must not leave a waiting stub behind.
  node -e '
    const fs = require("node:fs"), file = process.env.FLEET_TEST_RELEASE;
    const ready = () => { if (fs.existsSync(file)) process.exit(0); };
    fs.watch(require("node:path").dirname(file), ready);
    setTimeout(() => process.exit(1), 30000);
    ready();
  ' || exit 1
else
sleep "$FLEET_TEST_SLEEP" &
kid=$!
printf '%s %s\\n' "$$" "$kid" > "$FLEET_TEST_PIDS"
wait "$kid"
fi
printf 'stub completed\\n' > "$out"
printf 'stub log\\n'
exit "$FLEET_TEST_EXIT"
`, { mode: 0o755 });
const mock = join(scratch, 'sdk.mjs');
writeFileSync(mock, `import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
export function query({prompt, options}) {
  let child;
  const resultPath=process.env.FLEET_TEST_RESULT+'-'+randomUUID();
  return {
    interrupt: async () => child?.kill('SIGTERM'),
    async *[Symbol.asyncIterator]() {
      yield {type:'system', session_id:'stub-session'};
      // 使用真正的子进程桩，避免任何模型/网关访问。
      child = spawn(process.env.FLEET_CODEX_BIN, [], {stdio:['ignore','inherit','inherit'],env:{...process.env,FLEET_TEST_RESULT:resultPath}});
      const code = await new Promise(r => child.once('close', r));
      yield {type:'result', subtype:'success', session_id:'stub-session', is_error:code !== 0,
        result: readFileSync(resultPath,'utf8'), num_turns:1, total_cost_usd:0};
    }
  };
}`);
const loader = join(scratch, 'loader.mjs');
// Synchronous hooks keep the SDK stub in-process instead of starting a loader
// thread for every CLI, supervisor and executor. Older Node keeps the loader.
const loaderFlag = nodeModule.registerHooks ? '--import' : '--experimental-loader';
writeFileSync(loader, `import * as nodeModule from 'node:module';
export function resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk') return {url:${JSON.stringify(pathToFileURL(mock).href)},shortCircuit:true};
  return next(specifier,context);
}
nodeModule.registerHooks?.({resolve});`);
const cfg = join(scratch, 'models.json');
writeFileSync(cfg, JSON.stringify(Object.fromEntries(['stub', 'apily-neon'].map(k => [k, { model: 'stub-gemini', baseURL:'http://127.0.0.1:1', apiKeyEnv:'FLEET_TEST_KEY' }]))));
const env = { ...process.env, FLEET_STRICT:'1', FLEET_TEST_SLEEP:'1', FLEET_TEST_EXIT:'0', AGENT_FLEET_RUNS_DIR:runs, FLEET_CODEX_BIN:stub, FLEET_CODEX_BACKEND:'exec', FLEET_NO_ARCHIVE_SWEEP:'1',
  FLEET_TEST_PIDS:join(scratch,'pids'), FLEET_TEST_RESULT:join(scratch,'gateway-result'),
  FLEET_TEST_KEY:'fake-test-key', NODE_OPTIONS:`--no-warnings ${loaderFlag}=${pathToFileURL(loader).href}` };
// 测试启动器不能继承宿主 fleet 的执行器身份。
delete env.FLEET_DETACHED_RUN_ID;
delete env.FLEET_DETACHED_BATCH;
const sleep = ms => new Promise(r=>setTimeout(r,ms));
function cliRun(args, extra={}) {
  return new Promise((r,reject)=>{
    const p=spawn(process.execPath,[cli,...args,...(args[0] === 'status' ? ['--fresh'] : [])],{env:{...env,...extra},cwd:scratch});
    let stdout='', stderr='';
    p.stdout.on('data',d=>stdout+=d);p.stderr.on('data',d=>stderr+=d);
    p.once('error',reject);p.once('close',code=>r({code,stdout,stderr}));
  });
}
const state = (id, dir = runs) => JSON.parse(readFileSync(join(dir,`${id}.json`),'utf8'));
// Terminal-result checks must not race the supervisor's slot release.
// Live wait/timeout and stopped-process scenarios still call the CLI directly.
async function awaitRelease(id, dir = runs) {
  const deadline = Date.now() + 30_000;
  while (!state(id, dir).admissionReleased) {
    assert(Date.now() < deadline, 'supervisor did not release ' + id);
    await sleep(30);
  }
}
async function launch(command='code', extra={}, prefix=[]) {
  const hasCodexTier = prefix.some(a => ['--terra','--sol','--luna','--astra'].includes(a));
  const args=command==='code' ? ['code','stub brief',...(hasCodexTier ? [] : ['--sol']),'--cwd',scratch] : ['run','--model','stub','--prompt','stub brief','--models-config',cfg,'--cwd',scratch];
  // Report and resume fixtures only need a completed stub. Cases testing
  // live behaviour (steer, heartbeat, stop) supply their own duration.
  const start=Date.now();const out=await cliRun([...args,...prefix,'--detach','--no-wait'],
    { FLEET_TEST_SLEEP: '0.1', ...extra });
  assert.equal(out.code,0,out.stderr);assert(Date.now()-start < launchTimeoutMs, 'launcher within configured time limit');
  const id=out.stdout.match(/runId: (.+)/)[1];
  assert(out.stdout.includes(`status: ${join(runs,`${id}.json`)}`));
  console.log(`launch ${command}: ${Date.now()-start}ms ${id}`);
  return id;
}
async function runnerReady(path = env.FLEET_TEST_PIDS) { for(let i=0;i<100;i++){ if(existsSync(path)) return readFileSync(path,'utf8').trim().split(' ').map(Number);await sleep(50); } throw Error('runner not ready'); }
function psReceipt(pids) {
  let output;
  try { output=execFileSync('ps',['-o','pid=,ppid=,pgid=,command=','-p',pids.join(',')],{encoding:'utf8',stdio:['ignore','pipe','ignore']}); }
  catch(err) { output=err.stdout || ''; }
  assert.equal(output.trim(),'','ps finds no stopped descendants');
  return `ps -o pid=,ppid=,pgid=,command= -p ${pids.join(',')}: (empty)`;
}
function alive(pid) { try {process.kill(pid,0);return true;}catch{return false;} }

async function waitForResult(id, spec = id) {
  await awaitRelease(id);
  return cliRun(['wait', spec]);
}

if (includes('launch')) {
const fallbackPath = join(scratch, 'fallback-report.md');
const fallbackId = await launch('code', {}, ['--review', '--report', fallbackPath]);
const fallbackWait = await waitForResult(fallbackId);
assert.equal(fallbackWait.code, 0);
assert.match(readFileSync(fallbackPath, 'utf8'), /stub completed/);
assert.match(fallbackWait.stdout, /REPORT 由 result 回填/);
writeFileSync(fallbackPath, 'existing report');
const existingId = await launch('code', {}, ['--review', '--report', fallbackPath]);
assert.equal((await waitForResult(existingId)).code, 0);
assert.match(readFileSync(fallbackPath, 'utf8'), /^existing report[\s\S]*残留清单：/);
const attachedPath = join(scratch, 'attached-report.md');
const attachedResult = await cliRun(['code', 'test', '--sol', '--cwd', scratch, '--attach', '--review', '--report', attachedPath]);
assert.equal(attachedResult.code, 0, attachedResult.stderr);
assert.match(readFileSync(attachedPath, 'utf8'), /stub completed/);
assert.match(attachedResult.stdout, /REPORT 由 result 回填/);
const code = await launch();
assert.equal((await waitForResult(code)).code,0);
assert.equal(state(code).status,'done');assert.equal(state(code).brief.verdict,'ok');
assert.match((await cliRun(['tail','--follow'])).stdout,/stub log/);
assert.match((await cliRun(['status'])).stdout,/done/);
const warning=await launch('code',{FLEET_FALLBACK_WARNING:'警告：Mini 不可达，已在 派单机 执行'});
assert.equal((await waitForResult(warning)).code,0);
assert.match(readFileSync(state(warning).resultPath,'utf8'), /警告：Mini 不可达/);
const fail=await launch('code',{FLEET_TEST_EXIT:'1'});
assert.equal((await waitForResult(fail)).code,1);assert.equal(state(fail).status,'failed');
const suspect=await launch('code',{},['--expect-changes']);
assert.equal((await waitForResult(suspect)).code,1);assert.equal(state(suspect).verdict,'suspect');
const gateway=await launch('run');assert.equal((await waitForResult(gateway, 'latest')).code,0);
assert.equal(state(gateway).status,'done');
const speaking=await launch('run',{FLEET_TEST_SLEEP:'3'});await sleep(500);
assert.equal((await cliRun(['say',speaking,'hello gateway'])).code,0);
assert.equal((await waitForResult(speaking)).code,0);assert.match(readFileSync(state(speaking).logPath,'utf8'),/收到插话.*hello gateway/);
assert.equal((await cliRun(['resume',gateway,'continue','--models-config',cfg])).code,0);
assert.match((await cliRun(['resume',code])).stderr,/Codex.*没有/);
}

if (includes('resume')) {
const sessionId = await launch('code', { FLEET_TEST_SESSION:'detached-thread' }, ['--low','--review','--name','codex-continued','--report',join(scratch,'report.md')]);
const sessionWait=await waitForResult(sessionId);
assert.equal(sessionWait.code,0);
assert.match(sessionWait.stdout,/Codex：steer 0 次，resume 0 次/);
assert.equal(state(sessionId).threadId,'detached-thread');
assert.equal(state(sessionId).brief.backend,'codex-exec');
assert.equal(state(sessionId).brief.steerCount,0);
const resumeArgsPath=join(scratch,'resume-args');
const continued=await cliRun(['resume',sessionId,'追加要求','--no-wait'],{FLEET_TEST_SESSION:'detached-thread',FLEET_TEST_ARGS:resumeArgsPath});
assert.equal(continued.code,0,continued.stderr);
const continuedId=continued.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(continuedId)).code,0);
const continuedState=state(continuedId);
assert.equal(continuedState.threadId,'detached-thread');
assert.equal(continuedState.resumedFrom,sessionId);
assert.equal(continuedState.name,'codex-continued');
assert.equal(continuedState.reportPath,join(scratch,'report.md'));
assert.equal(continuedState.review,true);
assert.equal(continuedState.low,true);
const resumedArgs=readFileSync(resumeArgsPath,'utf8').trim().split('\n');
assert(resumedArgs.includes('resume') && resumedArgs.includes('detached-thread'));
assert(resumedArgs.includes('danger-full-access') && resumedArgs.includes('model_reasoning_effort=low'));
console.log('Codex CLI resume: preserved thread, low/review/name/report and metadata');
const solFastId = await launch('code', { FLEET_TEST_SESSION:'sol-fast-thread' }, ['--sol','--fast','--low','--name','sol-fast-continued']);
assert.equal((await waitForResult(solFastId)).code,0);
assert.match(state(solFastId).model, /^gpt-[\d.]+-sol$/);
const solFastArgsPath=join(scratch,'sol-fast-resume-args');
const solFastContinued=await cliRun(['resume',solFastId,'继续','--no-wait'], {FLEET_TEST_SESSION:'sol-fast-thread',FLEET_TEST_ARGS:solFastArgsPath});
assert.equal(solFastContinued.code,0,solFastContinued.stderr);
const solFastContinuedId=solFastContinued.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(solFastContinuedId)).code,0);
assert.match(state(solFastContinuedId).model, /^gpt-[\d.]+-sol$/);
assert.equal(state(solFastContinuedId).sol,true);
assert.equal(state(solFastContinuedId).serviceTier,'priority');
const solFastArgs=readFileSync(solFastArgsPath,'utf8').trim().split('\n');
assert(solFastArgs.some(arg => /^gpt-[\d.]+-sol$/.test(arg)) && solFastArgs.includes('service_tier="priority"') && solFastArgs.includes('model_reasoning_effort=low'));
assert.equal((await cliRun(['code','x','--astra','--sol'])).code,1);
assert.equal((await cliRun(['code','x','--fast','--no-fast'])).code,1);
for (const command of ['code', 'copy']) assert.match((await cliRun([command, 'x', '--simple'])).stderr, /未知参数: --simple/);
assert.match((await cliRun(['copy', 'x', '--terra'])).stderr, /--terra 仅用于 Codex/);
for (const tier of ['--sol', '--astra']) assert.match((await cliRun(['code', 'x', tier, '--terra'])).stderr, /不能同用/);
const terraId = await launch('code', { FLEET_TEST_SESSION: 'terra-thread' }, ['--terra']);
assert.equal((await waitForResult(terraId)).code, 0);
assert.match(state(terraId).model, /^gpt-[\d.]+-terra$/);
for (const tier of [[], ['--terra']]) {
  const continuation = await cliRun(['resume', terraId, '继续', '--no-wait', ...tier], { FLEET_TEST_SESSION: 'terra-thread' });
  assert.equal(continuation.code, 0, continuation.stderr);
  const id = continuation.stdout.match(/runId: (.+)/)[1];
  assert.equal((await waitForResult(id)).code, 0);
  assert.match(state(id).model, /^gpt-[\d.]+-terra$/);
}
assert.match((await cliRun(['copy','x','--no-fast'])).stderr,/--no-fast.*fleet code/);
// 旧未知 GPT 档位续跑回退为 Sol，旧 Luna 自动升为 Sol（并清除已停派的 Luna max 档位）
const legacyGptId = 'legacy-gpt-run';
writeFileSync(join(runs, legacyGptId + '.pid.json'), JSON.stringify({ runId: legacyGptId, model: 'gpt-6.1-legacy', serviceTier: null, pid: 999999, finished: true, threadId: 'legacy-gpt-thread', cwd: scratch }));
const legacyGptArgsPath = join(scratch, 'legacy-gpt-resume-args');
const legacyGptResumed = await cliRun(['resume', legacyGptId, '继续', '--no-wait'], { FLEET_TEST_SESSION: 'legacy-gpt-thread', FLEET_TEST_ARGS: legacyGptArgsPath });
assert.equal(legacyGptResumed.code, 0, legacyGptResumed.stderr);
const legacyGptResumedId = legacyGptResumed.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(legacyGptResumedId)).code, 0);
assert.match(state(legacyGptResumedId).model, /^gpt-[\d.]+-sol$/);
assert.equal(state(legacyGptResumedId).serviceTier, null);
const legacyLunaId = 'legacy-luna-run';
writeFileSync(join(runs, legacyLunaId + '.pid.json'), JSON.stringify({ runId: legacyLunaId, model: 'gpt-6-luna', luna: true, max: true, tier: 'max', serviceTier: null, pid: 999999, finished: true, threadId: 'legacy-luna-thread', cwd: scratch }));
const lunaArgsPath = join(scratch, 'luna-resume-args');
const lunaContinued = await cliRun(['resume', legacyLunaId, '继续', '--no-wait'], { FLEET_TEST_SESSION: 'legacy-luna-thread', FLEET_TEST_ARGS: lunaArgsPath });
assert.equal(lunaContinued.code, 0, lunaContinued.stderr);
assert.match(lunaContinued.stderr, /已停派.*改用 Sol/);
const lunaContinuedId = lunaContinued.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(lunaContinuedId)).code, 0);
assert.match(state(lunaContinuedId).model, /^gpt-[\d.]+-sol$/);
assert.equal(state(lunaContinuedId).luna, false);
assert.equal(state(lunaContinuedId).sol, true);
assert.equal(state(lunaContinuedId).serviceTier, null);
const lunaArgs = readFileSync(lunaArgsPath, 'utf8').trim().split('\n');
assert(lunaArgs.some(arg => /^gpt-[\d.]+-sol$/.test(arg)) && !lunaArgs.includes('service_tier="priority"') && !lunaArgs.includes('model_reasoning_effort=max'));
assert(lunaArgs.includes('model_reasoning_effort=medium'), 'Sol（含退场 Luna 映射）默认使用 medium 思考力度');
assert.equal(state(lunaContinuedId).tier, 'medium');
// 验证默认思考力度：Sol 与 Astra 默认 medium；支持 --low/--high/--xhigh 与 FLEET_CODEX_EFFORT 覆盖
const solDefaultArgs = join(scratch, 'sol-default-args');
const solDefaultId = await launch('code', { FLEET_TEST_ARGS: solDefaultArgs }, ['--sol', '--no-continue']);
assert.equal((await waitForResult(solDefaultId)).code, 0);
assert.equal(state(solDefaultId).tier, 'medium');
assert(readFileSync(solDefaultArgs, 'utf8').includes('model_reasoning_effort=medium'));
const solLowArgs = join(scratch, 'sol-low-args');
const solLowId = await launch('code', { FLEET_TEST_ARGS: solLowArgs }, ['--sol', '--low', '--no-continue']);
assert.equal((await waitForResult(solLowId)).code, 0);
assert.equal(state(solLowId).tier, 'low');
assert(readFileSync(solLowArgs, 'utf8').includes('model_reasoning_effort=low'));
const solXhighArgs = join(scratch, 'sol-xhigh-args');
const solXhighId = await launch('code', { FLEET_TEST_ARGS: solXhighArgs }, ['--sol', '--xhigh', '--no-continue']);
assert.equal((await waitForResult(solXhighId)).code, 0);
assert.equal(state(solXhighId).tier, 'xhigh');
assert(readFileSync(solXhighArgs, 'utf8').includes('model_reasoning_effort=xhigh'));
const solEnvArgs = join(scratch, 'sol-env-args');
const solEnvId = await launch('code', { FLEET_TEST_ARGS: solEnvArgs, FLEET_CODEX_EFFORT: 'medium' }, ['--sol', '--no-continue']);
assert.equal((await waitForResult(solEnvId)).code, 0);
assert.equal(state(solEnvId).tier, 'medium');
assert(readFileSync(solEnvArgs, 'utf8').includes('model_reasoning_effort=medium'));
const gptDefaultArgs = join(scratch, 'gpt-default-args');
const previewGpt = await cliRun(['gpt', 'stub brief', '--cwd', scratch, '--no-continue', '--no-wait'], { FLEET_TEST_ARGS: gptDefaultArgs });
assert.equal(previewGpt.code, 0, previewGpt.stderr);
const gptDefaultId = previewGpt.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(gptDefaultId)).code, 0);
assert.equal(state(gptDefaultId).tier, 'high');
assert.match(state(gptDefaultId).model, /^gpt-[\d.]+-terra$/);
assert.equal(state(gptDefaultId).terra, true);
assert(readFileSync(gptDefaultArgs, 'utf8').includes('model_reasoning_effort=high'));
assert.equal((await cliRun(['code', 'x', '--luna', '--max'])).code, 1);
assert.equal((await cliRun(['code', 'x', '--luna', '--astra'])).code, 1);
const noFastId = await launch('code', { FLEET_TEST_SESSION:'no-fast-thread' }, ['--sol','--no-fast']);
assert.equal((await waitForResult(noFastId)).code,0);
const noFastArgsPath=join(scratch,'no-fast-resume-args');
const noFastContinued=await cliRun(['resume',noFastId,'继续','--no-wait'], {FLEET_TEST_SESSION:'no-fast-thread',FLEET_TEST_ARGS:noFastArgsPath});
assert.equal(noFastContinued.code,0,noFastContinued.stderr);
const noFastContinuedId=noFastContinued.stdout.match(/runId: (.+)/)[1];
assert.equal((await waitForResult(noFastContinuedId)).code,0);
assert.match(state(noFastContinuedId).model, /^gpt-[\d.]+-sol$/);
assert.equal(state(noFastContinuedId).serviceTier,null);
assert(!readFileSync(noFastArgsPath,'utf8').includes('service_tier='));
console.log('Codex resume preserves Sol and maps retired Luna to Sol');
const leftoverId='codex-executor-alive';
writeFileSync(join(runs,leftoverId+'.pid.json'),JSON.stringify({runId:leftoverId,model:'gpt-6.1-sol',pid:0,codexPid:process.pid,threadId:'detached-thread',cwd:scratch}));
const refused=await cliRun(['resume',leftoverId,'继续','--no-wait']);
assert.equal(refused.code,1);
assert.match(refused.stderr,/执行器仍在运行.*未启动重复续跑/);
assert.equal(existsSync(join(runs,leftoverId+'.inbox')),false);


// exec 尚无 threadId 仍能排队；首轮自然结束后新开会话投递，不能杀掉首轮。
const queuedPids=join(scratch,'queued-say-pids');
const queuedPrompts=join(scratch,'queued-say-prompts');
const queued=await launch('code',{FLEET_TEST_SLEEP:'3',FLEET_TEST_PIDS:queuedPids,FLEET_TEST_PROMPTS:queuedPrompts},['--no-continue']);
await runnerReady(queuedPids);
const queuedSay=await cliRun(['say',queued,'hello deferred exec']);
assert.equal(queuedSay.code,0,queuedSay.stderr);
assert.match(queuedSay.stdout,/已排队，当前轮结束后续会话/);
assert.equal((await waitForResult(queued)).code,0);
assert.equal(state(queued).verdict,'ok');
assert.equal(state(queued).brief.numTurns,2);
assert.equal(readFileSync(queuedPrompts,'utf8').match(/hello deferred exec/g)?.length,1);
assert.doesNotMatch(readFileSync(state(queued).logPath,'utf8'),/Codex 退出码 SIGINT/);
}

if (includes('heartbeat')) {
// 等完整 30 秒心跳；顺带验证 SIGHUP 和 wait 超时。
const beat=await launch('code',{FLEET_TEST_SLEEP:'34'});
await sleep(500);const before=state(beat).heartbeatAt;process.kill(state(beat).pid,'SIGHUP');
assert.equal((await cliRun(['wait',beat,'--timeout','0'])).code,1);
await sleep(30_500);assert(state(beat).heartbeatAt>before,'30s heartbeat');
console.log(`heartbeat: ${before} -> ${state(beat).heartbeatAt}; SIGHUP survived`);
assert.equal((await cliRun(['wait',beat])).code,0);
const immediate=await launch('code',{FLEET_TEST_SLEEP:'60'},['--name','stop-by-name']);
process.kill(state(immediate).pid,'SIGTERM'); await sleep(300);
assert.equal(state(immediate).status,'running'); assert.match(readFileSync(state(immediate).logPath,'utf8'),/忽略外部信号 SIGTERM/);
assert.equal((await cliRun(['stop','stop-by-name'])).code,0);assert.equal(state(immediate).status,'stopped');
const stubborn = join(scratch,'stubborn-runner');
writeFileSync(stubborn, `#!${process.execPath}
const {spawn}=require('node:child_process');const {writeFileSync}=require('node:fs');
const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{detached:true,stdio:'ignore'});
child.unref();process.stdin.resume();setTimeout(()=>writeFileSync(process.env.FLEET_TEST_PIDS,process.pid+' '+child.pid),300);setInterval(()=>{},1000);
`,{mode:0o755});
const stubbornPids = join(scratch,'stubborn-pids');
const stubbornId=await launch('code',{FLEET_CODEX_BIN:stubborn,FLEET_TEST_PIDS:stubbornPids});
for(let i=0;i<100&&!existsSync(stubbornPids);i++)await sleep(50);
const stubbornIds=readFileSync(stubbornPids,'utf8').trim().split(' ').map(Number);
const stale=state(stubbornId);stale.heartbeatAt='2000-01-01T00:00:00.000Z';writeFileSync(join(runs,stubbornId+'.json'),JSON.stringify(stale));
assert.match((await cliRun(['status'])).stdout,/最后心跳=2000/);
assert.equal((await cliRun(['stop',stubbornId.slice(stubbornId.indexOf('detach-'))])).code,0);
for(let i=0;i<100&&stubbornIds.some(alive);i++) await sleep(50);
assert(stubbornIds.every(pid=>!alive(pid)),'stale heartbeat and detached TERM-ignoring descendant stopped');
console.log('new-group stop: '+psReceipt([state(stubbornId).pid,state(stubbornId).childPid,...stubbornIds]));
const stopped=await launch('code',{FLEET_TEST_SLEEP:'60',FLEET_TEST_PIDS:join(scratch,'stop-pids')});
for(let i=0;i<100&&!existsSync(join(scratch,'stop-pids'));i++)await sleep(50);
const pids=readFileSync(join(scratch,'stop-pids'),'utf8').trim().split(' ').map(Number);
assert.equal((await cliRun(['stop','latest'])).code,0);
assert.equal(state(stopped).status,'stopped');assert.equal((await cliRun(['wait',stopped])).code,1);
await sleep(200);assert(pids.every(p=>!alive(p)),'stop leaves no runner descendants');
console.log('stop: '+psReceipt([state(stopped).pid,state(stopped).childPid,...pids]));
const abnormalPids = join(scratch, 'abnormal-pids');
const abnormal=await launch('code',{FLEET_TEST_SLEEP:'60',FLEET_TEST_PIDS:abnormalPids});
await runnerReady(abnormalPids);const abnormalRec=state(abnormal);process.kill(abnormalRec.pid,'SIGKILL');await sleep(200);
const status=await cliRun(['status']);assert.match(status.stdout,/最后心跳=.*异常终止/);
const orphanWait=await cliRun(['wait',abnormal,'--timeout','0']);
assert.equal(orphanWait.code,1);assert.match(orphanWait.stdout,/心跳异常/);assert.match(orphanWait.stderr,/超时.*任务继续运行/);
// 仅清理本测试主动杀监督器后留下的测试执行组。
assert.equal((await cliRun(['stop',abnormal])).code,0);
assert.equal(state(abnormal).status,'stopped');assert(!alive(abnormalRec.childPid));
const front=await cliRun(['code','stub brief','--sol','--cwd',scratch,'--json','--attach']);assert.equal(front.code,0);assert.equal(JSON.parse(front.stdout).verdict,'ok');
}

if (includes('blocking')) {
// 默认 launcher 阻塞，保持 JSON/全文简报，并覆盖快捷别名与批量路径。
const briefFile=join(scratch,'default-brief.md');
writeFileSync(briefFile,'归类：(a) 默认桩任务\nREPORT: '+join(scratch,'report.md')+'\n完成桩任务');
const started=Date.now();
const defaultRun=await cliRun(['code',briefFile,'--sol','--cwd',scratch,'--json','--no-continue'],{FLEET_TEST_SLEEP:'2'});
assert.equal(defaultRun.code,0,defaultRun.stderr);assert(Date.now()-started>=2000);
assert.equal(JSON.parse(defaultRun.stdout).verdict,'ok');
const defaultId=JSON.parse(defaultRun.stdout).logPath.split('/').pop().slice(0,-4);
assert.equal(state(defaultId).status,'done');assert.equal(state(defaultId).name,'归类：(a) 默认桩任务');
assert.equal(state(defaultId).reportPath,join(scratch,'report.md'));
assert.notEqual(state(defaultId).pid,state(defaultId).childPid);
let instant=Date.now();assert.equal((await cliRun(['wait',defaultId.slice(0,-3)])).code,0);assert(Date.now()-instant<2000);
assert.match((await cliRun(['tail',state(defaultId).name])).stdout,/stub log/);
for (const command of ['copy','grok','bulk','gpt']) {
  const out=await cliRun([command,briefFile,'--model','apily-neon','--models-config',cfg,'--cwd',scratch,'--name',command,'--json']);
  assert.equal(out.code,0,out.stderr);assert.equal(JSON.parse(out.stdout).verdict,'ok');
  assert.equal(state(JSON.parse(out.stdout).logPath.split('/').pop().slice(0,-4)).name,command);
}
const batch=join(scratch,'batch.json');writeFileSync(batch,JSON.stringify([{model:'stub',prompt:'one'},{model:'stub',prompt:'two'}]));
const batchOut=await cliRun(['run-many','--config',batch,'--models-config',cfg,'--cwd',scratch,'--json']);
assert.equal(batchOut.code,0,batchOut.stderr);assert.equal(JSON.parse(batchOut.stdout).length,2);
const batchId=JSON.parse(batchOut.stdout)[0].logPath.split('/').pop().split('-task-')[0];
assert.equal(state(batchId).status,'done');assert.equal(state(batchId).brief.length,2);
assert.notEqual(state(batchId).brief[0].resultPath,state(batchId).brief[1].resultPath);
assert.equal((await cliRun(['wait',batchId])).code,0);
// 显式 no-wait 无需 detach；默认失败返回 verdict 对应非零。
instant=Date.now();
const noWait=await cliRun(['code','stub brief','--sol','--cwd',scratch,'--name','no-wait-only','--no-wait'],{FLEET_TEST_SLEEP:'3'});
assert.equal(noWait.code,0);assert(Date.now()-instant<launchTimeoutMs);
assert.equal(state(noWait.stdout.match(/runId: (.+)/)[1]).status,'running');
await awaitRelease(noWait.stdout.match(/runId: (.+)/)[1]);
assert.equal((await cliRun(['wait','no-wait-only'])).code,0);
const defaultFail=await cliRun(['code','stub brief','--sol','--cwd',scratch,'--expect-changes']);
assert.equal(defaultFail.code,1);assert.match(defaultFail.stdout,/verdict: suspect/);
// attach 仍在派发者进程组，无监督状态，杀整组会结束桩及子孙。
const attachPids=join(scratch,'attach-pids');
const attached=spawn(process.execPath,[cli,'code','stub brief','--sol','--cwd',scratch,'--attach'],{detached:true,stdio:'ignore',env:{...env,FLEET_TEST_SLEEP:'60',FLEET_TEST_PIDS:attachPids}});
for(let i=0;i<100&&!existsSync(attachPids);i++)await sleep(50);
const attachIds=readFileSync(attachPids,'utf8').trim().split(' ').map(Number);
const attachPgids=execFileSync('ps',['-o','pgid=','-p',[attached.pid,...attachIds].join(',')],{encoding:'utf8'}).trim().split(/\s+/).map(Number);
assert(attachPgids.every(id=>id===attached.pid));
const attachClosed=new Promise(r=>attached.once('close',r));process.kill(-attached.pid,'SIGKILL');await attachClosed;await sleep(200);
assert(attachIds.every(pid=>!alive(pid)));console.log('attach group killed: '+psReceipt([attached.pid,...attachIds]));
// 监督器stopped必须覆盖收尾竞争中残留的成功output。
const stoppedOutput={...state(defaultId),runId:'stopped-output-check',status:'stopped',exitCode:1,
  brief:{...state(defaultId).brief,ok:false,verdict:'stopped'},output:'ok: true verdict: ok\n'};
writeFileSync(join(runs,stoppedOutput.runId+'.json'),JSON.stringify(stoppedOutput));
const waitModule=pathToFileURL(resolve('src/detach.mjs')).href;
const stoppedReceipt=await new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,['--input-type=module','-e',`const {waitDetached}=await import(${JSON.stringify(waitModule)});process.exitCode=await waitDetached('stopped-output-check',{originalOutput:true});`],{env,cwd:scratch});
  let stdout='';p.stdout.on('data',d=>stdout+=d);p.once('error',reject);p.once('close',code=>resolve({code,stdout}));
});
assert.equal(stoppedReceipt.code,1);assert.match(stoppedReceipt.stdout,/verdict: stopped/);
// 24小时窗口、running筛选及早期心跳的中断提示。
const archived=state(defaultId);archived.finishedAt='2000-01-01T00:00:00Z';writeFileSync(join(runs,defaultId+'.json'),JSON.stringify(archived));
assert(!JSON.parse((await cliRun(['status','--json'])).stdout).some(r=>r.runId===defaultId));
const synthetic={...archived,runId:'synthetic-abnormal',status:'running',finishedAt:null,pid:process.pid,command:execFileSync('ps',['-o','command=','-p',String(process.pid)],{encoding:'utf8'}).trim(),heartbeatAt:'2000-01-01T00:00:00Z'};
writeFileSync(join(runs,synthetic.runId+'.json'),JSON.stringify(synthetic));
const abnormalRows=JSON.parse((await cliRun(['status','--running','--json'])).stdout);
assert(abnormalRows.every(r=>['running','abnormal'].includes(r.status ?? r.state)));
assert(abnormalRows.some(r=>r.runId===synthetic.runId && r.status==='abnormal'));
assert.match((await cliRun(['status','--running'])).stdout,/可能因机器重启\/强制休眠中断，可用 fleet resume synthetic-abnormal/);
console.log('PASS default blocking / no-wait / attach / aliases / batch / metadata / status filtering / finished wait');
}

if (includes('guard')) {
// 仅用已有执行器桩：短命 shell 退出，真实模拟 launcher 孤儿化。
for (const [label, marker, warned] of [
  ['claudecode', {CLAUDECODE:'1', CLAUDE_CODE_ENTRYPOINT:''}, true],
  ['entrypoint', {CLAUDECODE:'', CLAUDE_CODE_ENTRYPOINT:'cli'}, true],
  ['terminal', {CLAUDECODE:'', CLAUDE_CODE_ENTRYPOINT:''}, false],
]) {
  const outPath=join(scratch,`orphan-${label}.out`), errPath=join(scratch,`orphan-${label}.err`);
  const orphanEnv={...env,...marker,FLEET_NODE:process.execPath,FLEET_CLI:cli,FLEET_CWD:scratch,
    FLEET_OUT:outPath,FLEET_ERR:errPath,FLEET_NAME:`orphan-${label}`,FLEET_TEST_RELEASE:join(scratch, label + '.release')};
  const shell=spawn('/bin/sh',['-c','"$FLEET_NODE" "$FLEET_CLI" code fixture --sol --cwd "$FLEET_CWD" --name "$FLEET_NAME" > "$FLEET_OUT" 2> "$FLEET_ERR" &'],{env:orphanEnv,stdio:'ignore'});
  await new Promise((resolve,reject)=>{shell.once('error',reject);shell.once('close',resolve);});
  await sleep(2200);
  let row;
  for (let i=0; i<40; i++) {
    const rows=JSON.parse((await cliRun(['status','--running','--json'])).stdout);
    row=rows.find(r=>r.name===orphanEnv.FLEET_NAME);
    if (row && (!warned || row.launchDetached)) break;
    await sleep(100);
  }
  assert(row, 'orphan fixture still running');
  const stderr=readFileSync(errPath,'utf8');
  const log=readFileSync(row.logPath,'utf8');
  if(warned) {
    assert.equal(row.launchDetached,true);
    assert.match(stderr,/检测到脱离启动/);assert(stderr.includes(row.runId));
    assert(log.startsWith(stderr.trim()),'warning at log head');
    assert.match((await cliRun(['status','--running'])).stdout,/⚠ detached-launch/);
  } else {
    assert.equal(stderr,'');assert(!Object.hasOwn(row,'launchDetached'));assert(!log.includes('检测到脱离启动'));
  }
  writeFileSync(orphanEnv.FLEET_TEST_RELEASE, 'ready');
  await awaitRelease(row.runId);
  assert.equal((await cliRun(['wait',row.runId])).code,0,'execution exit unchanged');
  const finalRow=JSON.parse((await cliRun(['status','--json'])).stdout).find(r=>r.runId===row.runId);
  assert.equal(Boolean(finalRow.launchDetached),warned,'terminal metadata keeps guard result');
  assert.match(readFileSync(row.logPath,'utf8'),/stub log/,'log output preserved');
  for (let i=0; i<100 && !/verdict: ok/.test(readFileSync(outPath,'utf8')); i++) await sleep(50);
  assert.match(readFileSync(outPath,'utf8'),/verdict: ok/,'launcher still prints original summary');
}
const normalGuard=await cliRun(['code','fixture','--sol','--cwd',scratch,'--name','normal-guard'],{CLAUDECODE:'1',FLEET_TEST_SLEEP:'3'});
assert.equal(normalGuard.code,0);assert.equal(normalGuard.stderr,'','normal parent has no added output');
const normalRow=JSON.parse((await cliRun(['status','--json'])).stdout).find(r=>r.name==='normal-guard');
assert(!Object.hasOwn(normalRow,'launchDetached'));assert(!readFileSync(normalRow.logPath,'utf8').includes('检测到脱离启动'));
console.log('PASS launch guard: CLAUDECODE / ENTRYPOINT orphan warnings, log head, running and terminal status; terminal orphan and normal parent silent');
}

if (includes('survival')) {
// 默认启动独立子shell：launcher仍在等待时杀整组，新shell按短名发现和等待。
const demoOut=join(scratch,'demo-launch.txt');const demoErr=join(scratch,'demo-launch.err');
const demoCommand='"$FLEET_NODE" "$FLEET_CLI" run --model stub --prompt demo --models-config "$FLEET_CFG" --cwd "$FLEET_CWD" --name survival-demo --report "$FLEET_REPORT" > "$FLEET_DEMO_OUT" 2> "$FLEET_DEMO_ERR"';
const demoEnv={...env,FLEET_NODE:process.execPath,FLEET_CLI:cli,FLEET_CFG:cfg,FLEET_CWD:scratch,FLEET_REPORT:join(scratch,'demo-report.md'),FLEET_DEMO_OUT:demoOut,FLEET_DEMO_ERR:demoErr,FLEET_TEST_SLEEP:'25'};
const dispatcher=spawn('/bin/sh',['-c',demoCommand],{detached:true,stdio:'ignore',env:demoEnv});
let demoId;
for(let i=0;i<100;i++){
  demoId=readdirSync(runs).filter(n=>n.endsWith('.json')&&!n.endsWith('.pid.json')).map(n=>JSON.parse(readFileSync(join(runs,n),'utf8'))).find(r=>r.name==='survival-demo' && r.childPid)?.runId;
  if(demoId)break;await sleep(50);
}
assert(demoId,'supervisor ready state found');
assert(alive(dispatcher.pid));assert.equal(readFileSync(demoOut,'utf8'),'','launcher blocks before summary');
const pgids=execFileSync('ps',['-o','pid=,ppid=,pgid=','-p',[dispatcher.pid,state(demoId).pid,state(demoId).childPid].join(',')],{encoding:'utf8'});
const closed=new Promise(r=>dispatcher.once('close',r));process.kill(-dispatcher.pid,'SIGKILL');await closed;
assert(alive(state(demoId).pid));
function newShell(command) {
  return new Promise((resolve,reject)=>{
    const p=spawn('/bin/sh',['-c',command],{env:demoEnv,cwd:scratch});let stdout='',stderr='';
    p.stdout.on('data',d=>stdout+=d);p.stderr.on('data',d=>stderr+=d);p.once('error',reject);p.once('close',code=>resolve({code,stdout,stderr}));
  });
}
const discovery=await newShell('"$FLEET_NODE" "$FLEET_CLI" status --running --json');
const discovered=JSON.parse(discovery.stdout).find(r=>r.runId===demoId);
assert.equal(discovered.name,'survival-demo');assert.equal(discovered.reportPath,demoEnv.FLEET_REPORT);assert.equal(discovered.status,'running');
const demo=await newShell('"$FLEET_NODE" "$FLEET_CLI" wait survival-demo');assert.equal(demo.code,0);assert.equal(state(demoId).status,'done');
const instant=Date.now();assert.equal((await newShell('"$FLEET_NODE" "$FLEET_CLI" wait survival-demo')).code,0);assert(Date.now()-instant<2000);
console.log(`DEMO default launcher group ${dispatcher.pid} SIGKILL; supervisor ${state(demoId).pid} survived; new shell status name=${discovered.name} report=${discovered.reportPath}; wait exit=${demo.code}\n${pgids}${demo.stdout}`);
writeFileSync(join(scratch,'demo-evidence.json'),JSON.stringify({demoCommand,dispatcherPid:dispatcher.pid,runId:demoId,pgids,discovered,state:state(demoId),wait:demo},null,2));
console.log(`PASS detach integration; artifacts: ${scratch}`);
}

// Step 3: real supervisors and isolated state, but no model/backend process.
if (includes('queue')) {
  const queueRuns = join(scratch, 'queue-runs');
  mkdirSync(queueRuns);
  const oldRuns = process.env.AGENT_FLEET_RUNS_DIR;
  const oldStrict = process.env.FLEET_STRICT;
  const oldQuotaLimit = process.env.FLEET_CODEX_QUOTA_LIMIT;
  process.env.FLEET_CODEX_QUOTA_LIMIT = '80';
  process.env.FLEET_STRICT = '1';
  process.env.AGENT_FLEET_RUNS_DIR = queueRuns;
  const { launchDetached, waitDetached, detachedState } = await import('../src/detach.mjs');
  const { queueRecord, setSlotState, saveCodexQuota, pathsOverlap, canonicalPath, slotPool, registerQueue, taskIdentity, releaseParentSlot, acquireSlot } = await import('../src/queue.mjs');
  // 模拟旧 PID writer 截断文件时槽位扫描的可读错误。
  const broken = join(queueRuns, 'truncated.pid.json');
  await registerQueue({runId:'json-check', model:'claude-haiku'});
  writeFileSync(broken, '');
  await assert.rejects(acquireSlot('json-check'), /槽位状态 JSON 损坏：.*truncated.pid.json/);
  (await import('node:fs')).unlinkSync(broken);
  await setSlotState('json-check', 'done');
  const command = execFileSync('ps', ['-o', 'command=', '-p', String(process.pid)], {encoding:'utf8'}).trim();
  assert.equal(detachedState({runId:'json-check', status:'running', pid:process.pid, command, heartbeatAt:new Date().toISOString()}), 'running');
  const { writePidRecord } = await import('../src/pid.mjs');
  writePidRecord('atomic-check', {pid:0, finished:true});
  assert.equal(JSON.parse(readFileSync(join(queueRuns, 'atomic-check.pid.json'))).finished, true);
  assert(!readdirSync(queueRuns).some(n => n.endsWith('.tmp')));

  const { collectStatus } = await import('../src/control.mjs');
  const fake = join(scratch, 'fake-supervisor.mjs');
  writeFileSync(fake, `import {supervise} from ${JSON.stringify(pathToFileURL(resolve('src/detach.mjs')).href)};
import {writeFileSync,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
if(process.argv[2]==='__supervise') await supervise(import.meta.filename);
else {
 const id=process.env.FLEET_DETACHED_RUN_ID;
 writeFileSync(process.env.AGENT_FLEET_RUNS_DIR+'/'+id+'.started','yes');
 while(!existsSync(process.env.AGENT_FLEET_RUNS_DIR+'/'+id+'.release')) await new Promise(r=>setTimeout(r,30));
 if(process.argv[2]==='parent') {
   const child=spawn(process.execPath,[${JSON.stringify(cli)},'code','child fixture','--sol','--cwd',${JSON.stringify(scratch)},'--no-continue',...(process.argv.includes('attach')?['--attach']:[])],{env:{...process.env,...${JSON.stringify({FLEET_CODEX_BIN:stub,FLEET_CODEX_BACKEND:'exec',FLEET_NO_ARCHIVE_SWEEP:'1',FLEET_TEST_PIDS:join(scratch,'parent-child-pids'),FLEET_TEST_RESULT:join(scratch,'parent-child-result'),FLEET_TEST_SLEEP:'0.1',FLEET_TEST_EXIT:'0'})},AGENT_FLEET_RUNS_DIR:process.env.AGENT_FLEET_RUNS_DIR,FLEET_SLOT_CAPACITY:'1',FLEET_DETACHED_RUN_ID:id,FLEET_SLOT_RUN_ID:id}});
   let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
   const code=await new Promise(r=>child.once('close',r));
   writeFileSync(process.env.AGENT_FLEET_RUNS_DIR+'/'+id+'.child-result',JSON.stringify({code,output}));
 }
 process.send?.({brief:{ok:true,verdict:'ok'},resultText:'fake completed'});
 process.disconnect();
}
`);
  const launched = [];
  const until = async (fn, label) => { for(let i=0;i<160;i++) { if(fn()) return; await sleep(50); } throw Error(label); };
  async function start(name, writes=[], after=null, machine='mini', model='mock', question=name, capacity=machine==='local'?6:5, identity={}, command=['execute']) {
    const briefPath=join(queueRuns,name+'.brief.md');
    writeFileSync(briefPath,'fake brief');
    writeFileSync(briefPath.replace(/\.md$/,'.json'), JSON.stringify({...identity,object:{repo:scratch,writes,environment:'test',question},after}));
    const oldMachine=process.env.FLEET_MACHINE;
    process.env.FLEET_MACHINE=machine;
    const oldCapacity=process.env.FLEET_SLOT_CAPACITY;
    process.env.FLEET_SLOT_CAPACITY=String(capacity);
    try {
      const id=await launchDetached(fake,command,{cwd:scratch,model,briefPath,name,noWait:true,...identity});
      launched.push(id);return id;
    } finally { if(oldCapacity===undefined) delete process.env.FLEET_SLOT_CAPACITY; else process.env.FLEET_SLOT_CAPACITY=oldCapacity; if(oldMachine===undefined) delete process.env.FLEET_MACHINE; else process.env.FLEET_MACHINE=oldMachine; }
  }
  const release = id => writeFileSync(join(queueRuns,id+'.release'),'yes');
  const began = id => existsSync(join(queueRuns,id+'.started'));
  try {
    const five=[];
    for(let i=0;i<5;i++) five.push(await start('slot-'+i));
    for(const id of five) await until(()=>began(id),'first five start');
    // Local and remote labels on the same physical machine must share all five slots.
    const sixth=await start('slot-6',[],null,'local','mock','slot-6',5);
    assert.equal(queueRecord(sixth).machine,queueRecord(five[0]).machine);
    assert.equal(queueRecord(sixth).state,'queued');assert(!began(sixth));
    process.kill(JSON.parse(readFileSync(join(queueRuns,sixth+'.json'),'utf8')).pid,'SIGTERM'); await sleep(350);
    assert.equal(queueRecord(sixth).state,'queued'); assert.match(readFileSync(join(queueRuns,sixth+'.log'),'utf8'),/忽略外部信号 SIGTERM/);
    assert.equal(collectStatus().find(r=>r.runId===sixth).state,'queued');
    release(five[0]);
    await until(()=>began(sixth),'completion releases slot');
    const seventh=await start('slot-7');assert.equal(queueRecord(seventh).state,'queued');
    await setSlotState(five[1],'parked');
    await until(()=>began(seventh),'park releases slot');
    for(const id of launched) release(id);
    for(const id of launched) await waitDetached(id);
    assert.match(readFileSync(join(queueRuns,sixth+'.log'),'utf8'),/fleet\/queued/);
    assert.match(readFileSync(join(queueRuns,sixth+'.log'),'utf8'),/fleet\/wake/);

    for (const model of ['gpt-6-luna', 'gemini-3.8-flash', 'copy', 'bulk', 'claude-haiku', 'jev']) assert.equal(slotPool(model), 'light');
    for (const model of ['gpt-6.2-sol', 'gpt-6.1-sol', 'claude-sonnet', 'claude-opus', 'grok-cli:default', undefined]) assert.equal(slotPool(model), 'code');
    const poolIds = [];
    const addPool = async (id, model) => { await registerQueue({runId:id, name:id, model}); poolIds.push(id); return acquireSlot(id); };
    for (let i=0; i<4; i++) assert.equal(await addPool(`code-pool-${i}`, 'gpt-6.2-sol'), true);
    assert.equal(await addPool('code-pool-wait', 'gpt-6.2-astra'), false);
    // Sol/Astra 和 Luna 共用 6 个 Codex 名额，轻量池其余名额可由其他执行者使用。
    for (let i=0; i<2; i++) assert.equal(await addPool(`light-pool-${i}`, 'gpt-6-luna'), true);
    assert.equal(await addPool('luna-wait', 'gpt-6-luna'), false);
    for (let i=2; i<10; i++) assert.equal(await addPool(`light-pool-${i}`, 'jev'), true);
    assert.equal(await addPool('light-pool-wait', 'claude-haiku'), false);
    await setSlotState('code-pool-0', 'done');
    assert.equal(await addPool('code-pool-later', 'gpt-6.1-sol'), false);
    assert.equal(await acquireSlot('code-pool-wait'), true);
    assert.equal(await acquireSlot('luna-wait'), false);
    await setSlotState('light-pool-0', 'done');
    assert.equal(await acquireSlot('luna-wait'), true);
    for (const id of poolIds) await setSlotState(id, 'done');
    process.env.FLEET_LIGHT_CAPACITY='1'; process.env.FLEET_CODE_CAPACITY='1';
    assert.equal(await addPool('light-override-1', 'jev'), true);
    assert.equal(await addPool('light-override-2', 'jev'), false);
    assert.equal(await addPool('code-override-1', 'grok'), true);
    assert.equal(await addPool('code-override-2', 'grok'), false);
    for (const id of poolIds) await setSlotState(id, 'done');
    delete process.env.FLEET_LIGHT_CAPACITY; delete process.env.FLEET_CODE_CAPACITY;
    const six=[];
    for(let i=0;i<6;i++)six.push(await start('book-'+i,[],null,'local'));
    for(const id of six)await until(()=>began(id),'派单机 six start');
    const book7=await start('book-7',[],null,'local');assert(!began(book7));
    for(const id of [...six,book7])release(id);
    for(const id of [...six,book7])await waitDetached(id);

    // With spare machine capacity, only the owner limit can hold this seventh run.
    const group = [];
    for (let i=0;i<7;i++) group.push(await start('group-'+i,[],null,'mini','mock','group-'+i,10,{dispatch_owner:'group'}));
    for (const id of group.slice(0,6)) await until(()=>began(id),'six owner slots start');
    assert.equal(queueRecord(group[6]).state,'queued');
    release(group[0]);
    await until(()=>began(group[6]),'owner slot automatically refilled by supervisor');
    for (const id of group.slice(1)) release(id);
    for (const id of group) await waitDetached(id);

    const full=[];
    for(let i=0;i<5;i++)full.push(await start('priority-full-'+i));
    for(const id of full)await until(()=>began(id),'priority full');
    const writingPatrol=await start('patrol-writing',[],null,'mini','mock','patrol-writing',5,{actions:['只读','改代码'],auth:['review']});
    assert.equal(queueRecord(writingPatrol).state,'queued');
    const readers=[];
    for(const [name,identity] of [['review-auth',{auth:['review']}],['patrol-check',{actions:['只读']}],['prodwatch-check',{actions:['只读']}],['explicit-read',{actions:['只读']}],['flag-review',{review:true}]]) {
      const id=await start(name,[],null,'mini','mock',name,5,{...identity,dispatch_owner:'readers'});readers.push(id);
      await until(()=>began(id),'readonly starts despite FIFO/full slots');assert.equal(queueRecord(id).readonly,true);
    }
    const frontRead=await cliRun(['code','read fixture','--sol','--review','--attach','--json','--cwd',scratch],{AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_CAPACITY:'5',FLEET_TEST_SESSION:'priority-thread'});
    assert.equal(frontRead.code,0,frontRead.stderr);
    const readId=JSON.parse(frontRead.stdout).logPath.split('/').pop().slice(0,-4);
    for(const mode of ['--attach','--no-wait']) {
      const resumed=await cliRun(['resume',readId,'continue',mode],{AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_CAPACITY:'5',FLEET_TEST_SESSION:'priority-thread'});
      assert.equal(resumed.code,0,resumed.stderr);
      if (mode === '--no-wait') {
        const resumedId = resumed.stdout.match(/runId: (.+)/)[1];
        await awaitRelease(resumedId, queueRuns);
        const waited = await cliRun(['wait', resumedId], { AGENT_FLEET_RUNS_DIR: queueRuns });
        assert.equal(waited.code, 0, waited.stderr);
      }
    }
    release(full[0]);await until(()=>began(writingPatrol),'readonly does not block coding replacement');
    for(const id of [...full,...readers,writingPatrol])release(id);
    for(const id of [...full,...readers,writingPatrol])await waitDetached(id);
    assert.equal(taskIdentity({name:'prodwatch-write'}).readonly,false);
    assert.equal(taskIdentity({review:true,actions:['部署']}).readonly,false);

    for(const mode of ['detach','attach']) {
      const parent=await start('parent-'+mode,[],null,'mini','mock','parent-'+mode,1,{},['parent',mode]);
      await until(()=>began(parent),'parent occupies only slot');release(parent);
      await until(()=>existsSync(join(queueRuns,parent+'.child-result')),'child progresses under full parent slot');
      const result=JSON.parse(readFileSync(join(queueRuns,parent+'.child-result'),'utf8'));
      assert.equal(result.code,0,result.output);await waitDetached(parent);
    }
    const parent=await start('wait-failure',[],null,'mini','mock','wait-failure',1);
    await until(()=>began(parent),'wait parent');
    const missing=await cliRun(['wait','missing-child','--timeout','0'],{AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_RUN_ID:parent,FLEET_SLOT_CAPACITY:'1'});
    assert.equal(missing.code,1);assert.equal(queueRecord(parent).state,'running','failure restores parent');
    const resume=await releaseParentSlot(parent);
    assert.equal(queueRecord(parent).state,'waiting');
    const resumeNested=await releaseParentSlot(parent);await resumeNested();
    assert.equal(queueRecord(parent).state,'waiting','nested waiter retains lease');
    await resume();assert.equal(queueRecord(parent).state,'running');
    const lease=spawn('python3',['-c',`import sys;sys.path.insert(0,${JSON.stringify(resolve('src'))});import mini
with mini.parent_slot_released():
 print('ready',flush=True)
 sys.stdin.read()
`],{env:{...env,AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_RUN_ID:parent,FLEET_SLOT_CAPACITY:'1'}});
    let receipt='';lease.stdout.on('data',d=>receipt+=d);
    let leaseError='';lease.stderr.on('data',d=>leaseError+=d);
    const leaseClosed=new Promise(r=>lease.once('close',r));
    await until(()=>receipt.includes('ready'),'Python transport releases parent');
    assert.equal(queueRecord(parent).state,'waiting');lease.stdin.end();
    assert.equal(await leaseClosed,0,leaseError);assert.equal(queueRecord(parent).state,'running');
    const deadLease=spawn(process.execPath,[resolve('src/queue.mjs'),'--wait-parent'],{env:{...env,AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_RUN_ID:parent,FLEET_SLOT_CAPACITY:'1'}});
    let deadReady='';deadLease.stdout.on('data',d=>deadReady+=d);
    const deadClosed=new Promise(r=>deadLease.once('close',r));
    await until(()=>deadReady.includes('ready'),'dead lease fixture ready');
    deadLease.kill('SIGKILL');await deadClosed;
    assert.equal(await acquireSlot(parent),true);assert.equal(queueRecord(parent).state,'running','dead waiter restores accounting');
    release(parent);await waitDetached(parent);

    mkdirSync(join(scratch,'repo'), {recursive:true});
    const writer=await start('writer',[join(scratch,'repo')]);
    await until(()=>began(writer),'writer starts');
    await assert.rejects(start('collision',[join(scratch,'repo','src')]), err => { assert.match(err.message,/可写路径重叠/); assert.ok(err.message.includes(join(scratch,'repo','src'))); assert.ok(err.message.includes(join(scratch,'repo'))); assert.match(err.message,/fleet-go relaunch 'collision' --worktree[\s\S]*--after 'writer'/); assert.doesNotMatch(err.message,/fleet say/); return true; });
    process.env.FLEET_STRICT = '';
    try {
      const existing = queueRecord(writer);
      await assert.rejects(registerQueue({...existing, runId:'same-live-name'}), /任务名或报告与运行中任务冲突/);
      const briefPath = join(scratch, 'relaxed-overlap.brief.md');
      writeFileSync(briefPath, 'fixture');
      writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({object:existing.object}));
      const messages = [];
      await registerQueue({runId:'relaxed-overlap', name:'relaxed-overlap', briefPath, model:'mock'},
        message => messages.push(message));
      assert(messages.some(message => message.includes('可写路径重叠')));
      await setSlotState('relaxed-overlap','done');
    } finally {
      process.env.FLEET_STRICT = '1';
    }
    mkdirSync(join(scratch,'repo-wt','linked'), {recursive:true});
    symlinkSync(join(scratch,'repo'), join(scratch,'repo-wt','linked','link'));
    await assert.rejects(start('wt-link',[join(scratch,'repo-wt','linked','link')],null,'mini','mock','wt-link',5,{worktree:{repo:join(scratch,'repo'),path:join(scratch,'repo-wt','linked')}}), /可写路径重叠/);
    await assert.rejects(start('wt-link-original',[join(scratch,'repo','link')],null,'mini','mock','wt-link-original',5,{worktree:{repo:join(scratch,'repo'),path:join(scratch,'repo-wt','linked')}}), /可写路径重叠/);
    const wt1 = {worktree:{repo:join(scratch,'repo'),path:join(scratch,'repo-wt','one')}};
    const wt2 = {worktree:{repo:join(scratch,'repo'),path:join(scratch,'repo-wt','two')}};
    const first = await start('wt-one',[join(scratch,'repo')],null,'mini','mock','wt-one',5,wt1);
    const second = await start('wt-two',[join(scratch,'repo')],null,'mini','mock','wt-two',5,wt2);
    assert.deepEqual(queueRecord(first).object.writes,[canonicalPath(wt1.worktree.path)]);
    assert.deepEqual(queueRecord(second).object.writes,[canonicalPath(wt2.worktree.path)]);
    await assert.rejects(start('wt-same',[join(scratch,'repo','src')],null,'mini','mock','wt-same',5,wt1), /可写路径重叠/);
    release(first); release(second); await waitDetached(first); await waitDetached(second);
    const separate=await start('separate',[join(scratch,'repo-wt','separate')]);
    await until(()=>began(separate),'independent worktree starts');release(separate);await waitDetached(separate);
    const frontCollision=await cliRun(['code',join(queueRuns,'writer.brief.md'),'--sol','--cwd',scratch,'--attach'],{AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_CAPACITY:'5'});
    assert.equal(frontCollision.code,1);assert.match(frontCollision.stderr,/任务名或报告与运行中任务冲突/);
    const after=await start('after',[join(scratch,'repo','src')],'writer');
    assert.equal(queueRecord(after).state,'queued');assert(!began(after));
    await setSlotState(writer,'parked');await sleep(350);assert(!began(after),'park retains dependency/path ownership');
    release(writer);await until(()=>began(after),'after waits for terminal state');release(after);await waitDetached(after);
    const attachBrief=join(queueRuns,'attached.brief.md');
    writeFileSync(attachBrief,'foreground fixture');
    writeFileSync(attachBrief.replace(/\.md$/,'.json'),JSON.stringify({object:{repo:scratch,writes:[join(scratch,'attached-path')]}}));
    const occupied=[];
    for(let i=0;i<5;i++) occupied.push(await start('attach-slot-'+i));
    for(const id of occupied) await until(()=>began(id),'attach slots occupied');
    const attachPids=join(scratch,'queued-attach-pids');
    const attachedResult=cliRun(['code',attachBrief,'--sol','--cwd',scratch,'--attach','--no-continue','--json'],{
      AGENT_FLEET_RUNS_DIR:queueRuns,FLEET_SLOT_CAPACITY:'5',FLEET_TEST_PIDS:attachPids,FLEET_TEST_SLEEP:'2'});
    let attachedId;
    await until(()=>{
      attachedId=readdirSync(queueRuns).filter(n=>n.endsWith('.queue.json')).map(n=>JSON.parse(readFileSync(join(queueRuns,n),'utf8'))).find(r=>r.runId.startsWith('attach-')&&r.state==='queued')?.runId;
      return attachedId;
    },'attach registered while full');
    assert(!existsSync(attachPids),'queued foreground does not start executor');
    await assert.rejects(start('attach-collision',[join(scratch,'attached-path','child')]),/可写路径重叠/);
    release(occupied[0]);
    await until(()=>existsSync(attachPids),'foreground starts on released slot');
    assert.equal(queueRecord(attachedId).state,'running');
    const attachResult=await attachedResult;assert.equal(attachResult.code,0,attachResult.stderr);
    assert.equal(queueRecord(attachedId).state,'done');
    for(const id of occupied) release(id);
    for(const id of occupied) await waitDetached(id);
    const original=await start('same-question');release(original);await waitDetached(original);
    await assert.rejects(start('same-question-copy',[],null,'mini','mock','same-question'),/重复问题[\s\S]*fleet say/);
    const local=[];
    for(let i=0;i<3;i++) local.push(await start('local-'+i,[],null,'local','mock','local-'+i,3));
    for(const id of local) await until(()=>began(id),'local three start');
    const fourth=await start('local-4',[],null,'local','mock','local-4',3);assert(!began(fourth));
    release(local[0]);await until(()=>began(fourth),'local limit three');
    for(const id of [...local,fourth]) release(id);
    for(const id of [...local,fourth]) await waitDetached(id);
    saveCodexQuota({primary:{usedPercent:81,resetsAt:Math.floor(Date.now()/1000)+3600}});
    // This fixture must wait on the original model's quota. Rerouting has its own suite.
    const oldReroute = process.env.FLEET_REROUTE;
    let quota;
    try {
      process.env.FLEET_REROUTE = '0';
      quota = await start('quota', [], null, 'mini', 'gpt-6.1-sol');
    } finally {
      if (oldReroute === undefined) delete process.env.FLEET_REROUTE;
      else process.env.FLEET_REROUTE = oldReroute;
    }
    assert(!began(quota));
    saveCodexQuota({primary:{usedPercent:80}});
    await until(()=>began(quota),'quota clears at 80 percent');release(quota);await waitDetached(quota);
    const codexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(scratch, 'quota-codex');
    try {
      const sessions = join(process.env.CODEX_HOME, 'sessions');
      mkdirSync(sessions, { recursive: true });
      const quotaFile = join(queueRuns, 'codex-quota.json');
      writeFileSync(quotaFile, JSON.stringify({ usedPercent: 100, resetsAt: Date.now() / 1000 + 3600, updatedAt: Date.now() - 3600_001 }));
      writeFileSync(join(sessions, 'session.jsonl'), JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
        payload: { type: 'token_count', rate_limits: { primary: { used_percent: 12, resets_at: 0 } } } }));
      await registerQueue({ runId: 'quota-session', model: 'gpt-6.3-astra' });
      assert.equal(await acquireSlot('quota-session'), true);
      assert.equal(JSON.parse(readFileSync(quotaFile, 'utf8')).usedPercent, 12);
      await setSlotState('quota-session', 'done');
    } finally {
      if (codexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = codexHome;
    }
    assert(pathsOverlap(['/'],[canonicalPath(scratch)]));
    assert(!pathsOverlap(['/tmp/a'],['/tmp/ab']));
  } finally {
    for(const id of launched) release(id);
    for(const id of launched) await waitDetached(id);
    if(oldQuotaLimit===undefined) delete process.env.FLEET_CODEX_QUOTA_LIMIT; else process.env.FLEET_CODEX_QUOTA_LIMIT=oldQuotaLimit;
    if(oldStrict===undefined) delete process.env.FLEET_STRICT; else process.env.FLEET_STRICT=oldStrict;
    if(oldRuns===undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR=oldRuns;
  }
  console.log('queue: fifth/sixth, automatic completion/park admission, overlap, --after and duplicate question passed');
}
