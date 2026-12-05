import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'fleet-requests-'));
process.env.AGENT_FLEET_RUNS_DIR = root;
const { pendingFor, linkedReview, records, allPending } = await import('../src/requests.mjs');
const { deliverSay } = await import('../src/control.mjs');
const { deferMessage, deferredMessages } = await import('../src/inbox.mjs');
const { localCondition, writeYield, parkDeadline, parkTimeoutResult, actionsTerminal, readWaitReceipt, resolveYield } = await import('../src/yield.mjs');
const put = (name, obj) => writeFileSync(join(root, name), JSON.stringify(obj));
const maker = {detach:true,runId:'maker',name:'work',status:'running'};
const mail = deferMessage({runId:'maker',taskId:'task-1',text:'fixture'});
assert.equal(deferMessage({runId:'maker',taskId:'task-1',text:'fixture'}).id,mail.id);
assert.equal(deferredMessages().length,1);
assert.equal(deferredMessages(Date.now()+900001)[0].overdue,true);
const interrupted = spawnSync(process.execPath,['--input-type=module','-e',
  `import { deferMessage } from ${JSON.stringify(new URL('../src/inbox.mjs', import.meta.url).href)}; deferMessage({runId:'crash',taskId:'task-1',text:'receipt'}); process.exit(19);`],{env:process.env});
assert.equal(interrupted.status,19);
const recoveredMail = deferMessage({runId:'crash',taskId:'task-1',text:'receipt'});
assert.equal(deferredMessages().filter(r=>r.id===recoveredMail.id).length,1,'persisted mailbox survives process exit and duplicate retry');
assert.equal(actionsTerminal({headSha:'a'.repeat(40),status:'completed',conclusion:'success'},'b'.repeat(40)),null,'different candidate is not passed');
assert.equal(actionsTerminal({headSha:'a'.repeat(40),status:'completed',conclusion:'failure'},'a'.repeat(40)).status,'failed','failed CI cannot pass');


put('maker.json',maker);
const parked = writeYield('maker', {type:'park',until:'reply',say:'检查依赖',timeout:'5s'});
assert.equal(parkDeadline(parked), parked.at + 5000);
assert.equal(parkDeadline({at:10,timeoutMs:5}),15);
assert.equal(parkTimeoutResult(parked).reason,'reply-not-received');
assert.equal(readWaitReceipt('maker').deadlineAt,parked.deadlineAt);
resolveYield('maker',parked,parkTimeoutResult(parked));
put('job-old.job.json',{status:'done',logPath:'fixture'});
const nextPark = writeYield('maker',{type:'park',until:'job:job-old',say:'核回执',timeout:'5s'});
assert.equal((await localCondition('job:job-old',{id:'new-baton',entry:nextPark,cwd:root})).status,'done');
resolveYield('maker',nextPark,{status:'done'});
assert.equal(readWaitReceipt('maker').condition,'job:job-old');


const ask = {id:'a',runId:'maker',kind:'resource',text:'资源',at:'2026-01-01T00:00:00.000Z'};
writeFileSync(join(root,'maker.asks'),JSON.stringify(ask)+'\n');
assert.equal(pendingFor('maker').length,1);
writeFileSync(join(root,'maker.inbox'),JSON.stringify({type:'say',at:'2026-01-01T00:00:01.000Z'})+'\n');
assert.equal(pendingFor('maker').length,1, '普通插话不能关闭信号');
appendFileSync(join(root,'maker.inbox'),JSON.stringify({type:'say',askId:'a',at:'2026-01-01T00:00:02.000Z'})+'\n');
assert.equal(pendingFor('maker').length,0, '只有关联 ID 答复才关闭');
appendFileSync(join(root,'maker.asks'),JSON.stringify({...ask,id:'c',kind:'challenge',at:'2026-01-01T00:00:03.000Z'})+'\n');
appendFileSync(join(root,'maker.asks'),JSON.stringify({...ask,id:'d',at:'2026-01-01T00:00:01.000Z'})+'\n');
assert.deepEqual(allPending().map(a => a.id), ['c','d'], 'challenge 优先于更早的普通信号');
appendFileSync(join(root,'maker.inbox'),['c','d'].map(askId => JSON.stringify({type:'say',askId})).join('\n')+'\n');
const review = {...ask,id:'b',kind:'review'};
appendFileSync(join(root,'maker.asks'),JSON.stringify(review)+'\n');
assert.equal(pendingFor('maker').length,1);
assert.equal(await localCondition('review',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
assert.equal(await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
put('review.brief.json',{review:true,for:'work'});
put('review.json',{detach:true,runId:'review',name:'later',briefPath:join(root,'review.brief.md'),startedAt:'2026-01-01T00:00:02.000Z',status:'running'});
assert.equal(linkedReview(review,maker).runId,'review');
assert.equal(linkedReview(review, {...maker, taskId:'different-task'}), null, 'modern line must not match another project by name');
assert.equal(linkedReview(review, {...maker, candidateSha:'a'.repeat(40)}), null, 'unbound review cannot satisfy a frozen candidate');


assert.equal(pendingFor('maker').length,0);
assert.equal(await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
put('review.json',{detach:true,runId:'review',name:'later',briefPath:join(root,'review.brief.md'),startedAt:'2026-01-01T00:00:02.000Z',status:'done'});
assert.equal((await localCondition('review',{id:'maker',entry:{at:Date.parse('2026-01-01T00:00:00Z')},cwd:root})).status,'done');
put('other.json',{detach:true,runId:'other',name:'later',status:'done'});
assert.equal((await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root})).status,'failed', 'ambiguous names remain rejected');
rmSync(join(root,'other.json'));
assert.equal((await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root})).status,'done', 'deletions invalidate cached records');
put('review.json',{detach:true,runId:'review',name:'later',status:'running'});
assert.equal(await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root}),null, 'updates invalidate cached records');
assert.equal(records().some(r=>r.runId==='other'),false);
put('terminal.json',{detach:true,runId:'terminal',name:'terminal',status:'done',taskId:'t-1',candidateSha:'b'.repeat(40)});
const deferred = deliverSay('terminal','fixture receipt');
assert.equal(deferred.delivered,false);
assert.equal(deferred.deferred,true);
assert.equal(deliverSay('terminal','fixture receipt').messageId,deferred.messageId);
assert.equal(deferredMessages().filter(r=>r.runId==='terminal').length,1);
assert.equal(deferredMessages().find(r=>r.runId==='terminal').candidateSha,'b'.repeat(40));

rmSync(root,{recursive:true,force:true});
console.log('requests tests passed');
