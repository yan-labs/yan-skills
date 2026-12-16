import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const dir = mkdtempSync(join(tmpdir(), 'fleet-any-'));
const env = {...process.env, AGENT_FLEET_RUNS_DIR:dir};
for (const id of ['one','two']) writeFileSync(join(dir,id+'.json'), JSON.stringify({detach:true,runId:id,name:id,status:'running'}));
const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs',import.meta.url));
const child = spawn(process.execPath,[cli,'wait','--any','one','two','--timeout','10'],{env});
let out='', err=''; child.stdout.on('data', x => out+=x); child.stderr.on('data',x=>err+=x);
setTimeout(() => writeFileSync(join(dir,'two.asks'), JSON.stringify({id:'a',runId:'two',kind:'resource',text:'资源',at:new Date().toISOString()})+'\n'), 1500);
const code = await new Promise(resolve => child.on('close',resolve));
assert.equal(code,0,err); const result=JSON.parse(out); assert.equal(result.runId,'two'); assert.equal(result.event,'pending'); assert.equal(result.signals[0].kind,'resource');
writeFileSync(join(dir,'one.json'), JSON.stringify({detach:true,runId:'one',name:'one',status:'done'}));
const next = spawnSync(process.execPath,[cli,'wait','--any','one','two','--timeout','5'],{env,encoding:'utf8'});
assert.equal(next.status,0,next.stderr); assert.equal(JSON.parse(next.stdout).runId,'one'); assert.equal(JSON.parse(next.stdout).event,'terminal');
writeFileSync(join(dir,'one.asks'),JSON.stringify({id:'new',runId:'one',kind:'decision',text:'新问题',at:new Date().toISOString()})+'\n');
const third = spawnSync(process.execPath,[cli,'wait','--any','one','two','--timeout','5'],{env,encoding:'utf8'});
assert.equal(third.status,0,third.stderr); assert.equal(JSON.parse(third.stdout).signals[0].id,'new');
rmSync(dir,{recursive:true,force:true});

// 已答复（deferred-mail 已投递）不再让 wait --any 立刻返回；另一条未答仍马上返回。
const repliedDir = mkdtempSync(join(tmpdir(), 'fleet-any-replied-'));
const repliedEnv = {...process.env, AGENT_FLEET_RUNS_DIR: repliedDir};
writeFileSync(join(repliedDir, 'held.json'), JSON.stringify({detach:true,runId:'held',name:'held',status:'running'}));
writeFileSync(join(repliedDir, 'held.asks'), JSON.stringify({id:'review-1',runId:'held',kind:'review',text:'请复核',at:new Date().toISOString()})+'\n');
const mailDir = join(repliedDir, 'deferred-mail');
const mailId = 'b'.repeat(64);
mkdirSync(mailDir);
writeFileSync(join(mailDir, mailId + '.json'), JSON.stringify({id:mailId,runId:'held',askId:'review-1',at:new Date().toISOString(),text:'已答复',auth:[],actions:[]}));
const started = Date.now();
const held = spawnSync(process.execPath,[cli,'wait','--any','held','--timeout','2'],{env:repliedEnv,encoding:'utf8'});
const heldMs = Date.now() - started;
assert.equal(held.status, 1, held.stdout + held.stderr);
assert.ok(heldMs >= 1500, `已答复不应在 ${heldMs}ms 内返回`);
assert.match(held.stderr, /已答复、等任务恢复/);
writeFileSync(join(repliedDir, 'held.asks'), JSON.stringify({id:'review-1',runId:'held',kind:'review',text:'请复核',at:new Date().toISOString()})+'\n'
  + JSON.stringify({id:'fresh',runId:'held',kind:'resource',text:'还没人答',at:new Date().toISOString()})+'\n');
const freshStarted = Date.now();
const fresh = spawnSync(process.execPath,[cli,'wait','--any','held','--timeout','5'],{env:repliedEnv,encoding:'utf8'});
const freshMs = Date.now() - freshStarted;
assert.equal(fresh.status, 0, fresh.stderr);
assert.equal(JSON.parse(fresh.stdout).signals[0].id, 'fresh');
assert.ok(freshMs < 5000, `未答应在 5 秒内返回，实际 ${freshMs}ms`);
writeFileSync(join(repliedDir, 'held.json'), JSON.stringify({detach:true,runId:'held',name:'held',status:'done',finishedAt:new Date().toISOString()}));
writeFileSync(join(repliedDir, 'held.asks'), JSON.stringify({id:'review-1',runId:'held',kind:'review',text:'请复核',at:new Date().toISOString()})+'\n');
const done = spawnSync(process.execPath,[cli,'wait','--any','held','--timeout','5'],{env:repliedEnv,encoding:'utf8'});
assert.equal(done.status, 0, done.stderr);
assert.equal(JSON.parse(done.stdout).event, 'terminal');
rmSync(repliedDir,{recursive:true,force:true});

// 三张模拟单：未答 ask 出现后远小于 15 分钟巡检间隔就返回。
const batch = mkdtempSync(join(tmpdir(), 'fleet-any-batch-'));
const batchEnv = {...process.env, AGENT_FLEET_RUNS_DIR: batch};
for (const id of ['a','b','c']) writeFileSync(join(batch, id+'.json'), JSON.stringify({detach:true,runId:id,name:id,status:'running'}));
const batchChild = spawn(process.execPath,[cli,'wait','--any','a','b','c','--timeout','8'],{env:batchEnv});
let batchOut='', batchErr='';
batchChild.stdout.on('data', x => batchOut += x);
batchChild.stderr.on('data', x => batchErr += x);
const batchStarted = Date.now();
setTimeout(() => {
  for (const id of ['a','b','c']) writeFileSync(join(batch, id+'.asks'), JSON.stringify({id:'ask-'+id,runId:id,kind:'review',text:'复核 '+id,at:new Date().toISOString()})+'\n');
}, 300);
const batchCode = await new Promise(resolve => batchChild.on('close', resolve));
const batchMs = Date.now() - batchStarted;
assert.equal(batchCode, 0, batchErr);
assert.equal(JSON.parse(batchOut).event, 'pending');
assert.ok(batchMs < 60000, `三单唤醒 ${batchMs}ms，超过 1 分钟`);
rmSync(batch,{recursive:true,force:true});

// 单张派单的默认等待：ask 已经在，应马上返回，而不是干等到终态。
const solo = mkdtempSync(join(tmpdir(), 'fleet-wake-solo-'));
process.env.AGENT_FLEET_RUNS_DIR = solo;
writeFileSync(join(solo, 'solo.json'), JSON.stringify({detach:true,runId:'solo',name:'solo',status:'running'}));
writeFileSync(join(solo, 'solo.asks'), JSON.stringify({id:'ask-solo',runId:'solo',kind:'review',text:'请复核',at:new Date().toISOString()})+'\n');
const { waitUntilUnansweredOrTerminal, finishLaunchWait, wakesOnAsk } = await import('../src/detach.mjs');
const soloStarted = Date.now();
const soloHit = await waitUntilUnansweredOrTerminal('solo', { timeout: 5 });
const soloMs = Date.now() - soloStarted;
assert.equal(soloHit.event, 'pending');
assert.equal(soloHit.signals[0].id, 'ask-solo');
assert.ok(soloMs < 5000, `默认等待 ${soloMs}ms`);
const chunks = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, enc, cb) => {
  chunks.push(String(chunk));
  const done = typeof enc === 'function' ? enc : cb;
  if (typeof done === 'function') done();
  return true;
};
let cliCode;
try {
  cliCode = await finishLaunchWait('solo', { wakeOnAsk: true });
} finally {
  process.stdout.write = write;
}
assert.equal(cliCode, 0);
const cliText = chunks.join('');
assert.match(cliText, /fleet wait --any solo/);
assert.match(cliText, /askId=ask-solo/);
assert.doesNotMatch(cliText, /终态摘要/);
process.env.FLEET_NO_WAKE_ON_ASK = '1';
assert.equal(wakesOnAsk(true), false);
delete process.env.FLEET_NO_WAKE_ON_ASK;
assert.equal(wakesOnAsk(true), true);
assert.equal(wakesOnAsk(false), false);
const repliedSolo = mkdtempSync(join(tmpdir(), 'fleet-wake-replied-'));
process.env.AGENT_FLEET_RUNS_DIR = repliedSolo;
writeFileSync(join(repliedSolo, 'solo.json'), JSON.stringify({detach:true,runId:'solo',name:'solo',status:'running'}));
writeFileSync(join(repliedSolo, 'solo.asks'), JSON.stringify({id:'ask-solo',runId:'solo',kind:'review',text:'请复核',at:new Date().toISOString()})+'\n');
mkdirSync(join(repliedSolo, 'deferred-mail'));
const soloMail = 'd'.repeat(64);
writeFileSync(join(repliedSolo, 'deferred-mail', soloMail + '.json'), JSON.stringify({id:soloMail,runId:'solo',askId:'ask-solo',at:new Date().toISOString(),text:'答了',auth:[],actions:[]}));
const repliedHit = await waitUntilUnansweredOrTerminal('solo', { timeout: 1 });
assert.equal(repliedHit.event, 'timeout');
rmSync(solo,{recursive:true,force:true});
rmSync(repliedSolo,{recursive:true,force:true});
console.log(`wait any test passed; replied-held ${heldMs}ms; fresh-ask ${freshMs}ms; three-run wake ${batchMs}ms; solo wake ${soloMs}ms`);
