import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'fleet-health-')); process.env.AGENT_FLEET_RUNS_DIR = dir;
const { writeYield, localCondition } = await import('../src/yield.mjs');
const { health } = await import('../src/health.mjs');
const { expireAsks, pendingFor } = await import('../src/requests.mjs');
const put = (p,v) => writeFileSync(join(dir,p),JSON.stringify(v));
const at=Date.now();
put('maker.json',{detach:true,runId:'maker',name:'maker',status:'running',pid:process.pid});
put('one.json',{detach:true,runId:'one',name:'child',status:'running',startedAt:new Date(at-2000).toISOString()});
put('two.json',{detach:true,runId:'two',name:'child-2',status:'running',startedAt:new Date(at-1000).toISOString()});
assert.throws(()=>writeYield('maker',{type:'park',until:'run:missing',say:'next'}),/找不到/);
assert.throws(()=>writeYield('maker',{type:'park',until:'any:'+JSON.stringify(['run:missing','after:1s']),say:'next'}),/找不到/);
const y=writeYield('maker',{type:'park',until:'run:child',say:'next'}); assert.equal(y.until,'run:two');
put('two.json',{detach:true,runId:'two',name:'child-2',status:'done',reportPath:'/report'});
assert.equal((await localCondition(y.until,{id:'maker',entry:y,cwd:dir})).reportPath,'/report');
put('review.brief.json',{for:'maker'});
put('review.json',{detach:true,runId:'review',name:'review',status:'done',startedAt:new Date(at+1000).toISOString(),briefPath:join(dir,'review.brief.md'),reportPath:'/review'});
assert.equal(await localCondition('review',{id:'maker',entry:{at},cwd:dir}),null,'unbound legacy review waits for reconciliation');
const a={id:'a',runId:'maker',kind:'help',text:'help',at:new Date(at-10000).toISOString()}; writeFileSync(join(dir,'maker.asks'),JSON.stringify(a)+'\n');
assert.equal((await health({runId:'maker',status:'running',pid:process.pid,startedAt:new Date(at).toISOString()},{now:at,overdueMs:1})).overdue,true);
assert.equal(expireAsks(1,at).length,0); put('maker.json',{detach:true,runId:'maker',status:'done'}); assert.equal(expireAsks(1,at).length,1); assert.equal(pendingFor('maker').length,0);
assert.equal((await health({runId:'external',status:'running',pid:process.pid,startedAt:new Date(at).toISOString(),genericSupervision:{hits:['stalled'],progressAt:at-3600000}},{now:at})).category,'no-progress');
put('maker.pid.json',{runId:'maker',pid:process.pid,supervision:{hits:['repeat'],progressAt:at-1000}});
assert.equal((await health({runId:'maker',status:'running',pid:process.pid,startedAt:new Date(at).toISOString()},{now:at})).category,'no-progress');
assert.equal((await health({runId:'maker',state:'parked',status:'running',pid:process.pid,startedAt:new Date(at-3600000).toISOString()},{now:at+3600000})).category,'stale-wait');
assert.equal((await health({runId:'missing',status:'running',pid:99999999,startedAt:new Date(at).toISOString()},{now:at})).category,'dead');
const { heartbeatWaiter, isOrphan } = await import('../src/waiters.mjs');
const watched={runId:'child2',status:'running',pid:process.pid,dispatchSession:'dispatch',waiterTrackingStartedAt:at-1800001,startedAt:new Date(at-1800001).toISOString()};
assert.equal((await health(watched,{now:at})).category,'orphan');
heartbeatWaiter('child2','dispatch',at); assert.equal(isOrphan(watched,at+1799999),false); assert.equal(isOrphan(watched,at+1800000),true);
assert.equal(isOrphan({...watched,dispatchSession:null},at+2000000),false);
put('child2.json',{...watched,dispatchSession:'dispatch'}); writeFileSync(join(dir,'child2.asks'),JSON.stringify({id:'b',runId:'child2',kind:'help',text:'pending',at:new Date(at-10000).toISOString()})+'\n');
assert.equal(expireAsks(1,at+1799999).length,0); assert.equal(expireAsks(1,at+1800000)[0].id,'b');
// after: 长等待与 at: 未来时间在未到点前应判 valid-wait，不误报 stale-wait
const longParkBase = Date.now() - 45 * 60_000; // 已挂起 45 分钟（超过普通 30 分钟阈值）
put('wait-after.yield', { type: 'park', until: 'after:2h', at: longParkBase, timeoutMs: 7200_000, say: '到点再查' });
assert.equal((await health({ runId: 'wait-after', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 45 * 60_000 })).category, 'valid-wait');
assert.equal((await health({ runId: 'wait-after', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 122 * 60_000 })).category, 'valid-wait', '到点后 5 分钟内留给唤醒器');
assert.equal((await health({ runId: 'wait-after', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 130 * 60_000 })).category, 'stale-wait');
const futureAt = new Date(longParkBase + 3 * 3600_000).toISOString();
put('wait-at.yield', { type: 'park', until: `at:${futureAt}`, at: longParkBase, timeoutMs: 4 * 3600_000, say: '未来时刻醒来' });
assert.equal((await health({ runId: 'wait-at', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 45 * 60_000 })).category, 'valid-wait');
assert.equal((await health({ runId: 'wait-at', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 3.1 * 3600_000 })).category, 'stale-wait');
put('wait-all.yield', { type: 'park', until: 'all:' + JSON.stringify(['after:2h', 'file:nonexistent']), at: longParkBase, timeoutMs: 7200_000, say: '组合等待' });
assert.equal((await health({ runId: 'wait-all', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 45 * 60_000 })).category, 'valid-wait');
put('wait-all-past.yield', { type: 'park', until: 'all:' + JSON.stringify(['after:10m', 'file:nonexistent']), at: longParkBase, timeoutMs: 7200_000, say: '组合等待' });
assert.equal((await health({ runId: 'wait-all-past', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(longParkBase).toISOString() }, { now: longParkBase + 20 * 60_000 })).category, 'valid-wait', '组合等待过了时间点仍按普通 30 分钟规则');
// Mixed reply/timer waits have a real observation window; an alternative
// that already completed or an expired explicit deadline must not be hidden.
const mixedBase = Date.now() - 45 * 60_000;
const mixedRec = {runId:'wait-mixed',state:'parked',status:'running',pid:process.pid,startedAt:new Date(mixedBase).toISOString(),cwd:dir};
const mixed = {type:'park',until:'any:'+JSON.stringify(['reply','after:2h']),at:mixedBase,timeoutMs:3*3600_000,say:'reply or timer'};
put('wait-mixed.yield',mixed);
assert.equal((await health(mixedRec)).category,'valid-wait');
put('wait-mixed.yield',{...mixed,deadlineAt:mixedBase+10*60_000});
assert.equal((await health(mixedRec)).category,'stale-wait','explicit expired deadline takes priority');
put('complete.job.json',{status:'done'});
put('wait-mixed.yield',{...mixed,until:'any:'+JSON.stringify(['job:complete','after:2h'])});
assert.equal((await health(mixedRec)).category,'stale-wait','completed alternative must not be hidden by future timer');
// 评审团触发提示：活跃 >=3h、累计 challenge >=2、no-progress >=1h 提示，valid-wait/dead/purge 豁免
const panelNow = at + 4 * 3600_000;
const slow = await health({ runId: 'slow-task', name: 'search-prod', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 3.5 * 3600_000).toISOString() }, { now: panelNow });
assert.deepEqual(slow.panelHints, ['活跃3.5h']);
const waited = await health({ runId: 'waited-task', name: 'search-prod', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 3.5 * 3600_000).toISOString(), waitMs: 2 * 3600_000 }, { now: panelNow });
assert.deepEqual(waited.panelHints, []);
const exempt = await health({ runId: 'purge-task', name: 'bin-prod-purge', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 5 * 3600_000).toISOString() }, { now: panelNow });
assert.deepEqual(exempt.panelHints, []);
const deadSlow = await health({ runId: 'dead-slow', name: 'search-prod', status: 'running', pid: 99999999, startedAt: new Date(panelNow - 5 * 3600_000).toISOString() }, { now: panelNow });
assert.deepEqual(deadSlow.panelHints, []);
put('wait-long.yield', { type: 'park', until: 'after:5h', at: panelNow - 4 * 3600_000, timeoutMs: 5 * 3600_000, say: '到点再查' });
const validLong = await health({ runId: 'wait-long', name: 'search-prod', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 4 * 3600_000).toISOString() }, { now: panelNow });
assert.equal(validLong.category, 'valid-wait');
assert.deepEqual(validLong.panelHints, []);
// 已到期等待样本：等待到期超宽限且扣除挂起后活跃满 3 小时，应标 stale-wait 并提示活跃时长。
put('wait-expired.yield', { type: 'park', until: 'after:30m', at: panelNow - 45 * 60_000, timeoutMs: 30 * 60_000, say: '到点再查' });
const expiredLong = await health({ runId: 'wait-expired', name: 'search-prod', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 4 * 3600_000).toISOString() }, { now: panelNow });
assert.equal(expiredLong.category, 'stale-wait');
assert.deepEqual(expiredLong.panelHints, ['活跃3.3h']);
// TOCTOU 回归：快照仍为 running、探活时进程刚写完 done 退出，health 不得误判 dead。
put('clean-done.json', { detach: true, runId: 'clean-done', status: 'done', verdict: 'ok', exitCode: 0, finishedAt: new Date(panelNow).toISOString() });
const cleanDone = await health({ runId: 'clean-done', status: 'running', pid: 99999999, startedAt: new Date(panelNow - 5000).toISOString() }, { now: panelNow });
assert.notEqual(cleanDone.category, 'dead');
writeFileSync(join(dir, 'chal-task.asks'),
  JSON.stringify({ id: 'c1', runId: 'chal-task', kind: 'challenge', text: '方向疑点1', at: new Date(panelNow - 1200_000).toISOString() }) + '\n' +
  JSON.stringify({ id: 'c2', runId: 'chal-task', kind: 'challenge', text: '方向疑点2', at: new Date(panelNow - 600_000).toISOString() }) + '\n');
writeFileSync(join(dir, 'chal-task.inbox'), JSON.stringify({ type: 'say', askId: 'c1', text: 'reply' }) + '\n');
const challenged = await health({ runId: 'chal-task', name: 'search-prod', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 1800_000).toISOString() }, { now: panelNow });
assert.deepEqual(challenged.panelHints, ['challenge×2']);
const stalledLong = await health({ runId: 'stalled-long', name: 'search-prod', status: 'running', pid: process.pid, startedAt: new Date(panelNow - 1.5 * 3600_000).toISOString(), genericSupervision: { hits: ['stalled'], progressAt: panelNow - 3600_000 } }, { now: panelNow });
assert.deepEqual(stalledLong.panelHints, ['持续无进展']);
// 排队超 15 分钟或排在不可用执行者上：巡检列入零进展表
put('q1.queue.json',{runId:'q1',state:'queued',createdAt:at-20*60_000});
assert.equal((await health({runId:'q1',state:'queued',status:'running',pid:process.pid,startedAt:new Date(at-20*60_000).toISOString()},{now:at})).category,'queue-stale');
put('q2.queue.json',{runId:'q2',state:'queued',createdAt:at-60_000});
assert.equal((await health({runId:'q2',state:'queued',status:'running',pid:process.pid,startedAt:new Date(at).toISOString()},{now:at})).category,'active');
assert.equal((await health({runId:'q2',state:'queued',status:'running',pid:process.pid,startedAt:new Date(at).toISOString(),queueBlocked:{source:'codex',reason:'调遣令停用 codex'}},{now:at})).category,'queue-blocked');
rmSync(dir,{recursive:true,force:true}); console.log('PASS queue health');
