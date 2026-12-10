import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'fleet-requests-'));
process.env.AGENT_FLEET_RUNS_DIR = root;
const { pendingFor, linkedReview, records, allPending } = await import('../src/requests.mjs');
const { deliverSay, replyMakerReviewAsks } = await import('../src/control.mjs');
const { deferMessage, deferredMessages, claimMail, acknowledgeMail } = await import('../src/inbox.mjs');
const { parkSdkTurn } = await import('../src/sdk-park.mjs');
const { localCondition, writeYield, parkDeadline, parkTimeoutResult, actionsTerminal, readWaitReceipt, resolveYield } = await import('../src/yield.mjs');
const put = (name, obj) => writeFileSync(join(root, name), JSON.stringify(obj));
const maker = {detach:true,runId:'maker',taskId:'maker-line',name:'work',status:'running'};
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


const old = {detach:true,runId:'old',taskId:'line',cwd:root,candidateSha:'a'.repeat(40),status:'done',successorRunId:'next'};
const next = {...old,runId:'next',status:'running'};
put('old.json',old);
put('next.json',next);
const durable = deferMessage({...old,askId:'decision',text:'read back receipt'});
const consume = (all, cb) => claimMail('next',cb,()=>all,r=>r.status==='running');
const unexpected = () => assert.fail('unsafe or duplicate delivery');
consume([old,{...next,candidateSha:'b'.repeat(40)}],unexpected);
consume([old,next,{...next,runId:'other'}],unexpected);
consume([old,{...next,scopeObject:{repo:'different'}}],unexpected);
consume([{...old,successorRunId:undefined},next],unexpected);
let messages = 0;
consume([old,next],entry=>{assert(entry.text.includes(durable.id)); messages++;});
assert.equal(messages,1);
consume([old,next],unexpected);
assert.equal(deferredMessages().find(r=>r.id===durable.id).state,'awaiting-receipt');
assert.throws(()=>acknowledgeMail(durable.id,'other'));
acknowledgeMail(durable.id,'next');
acknowledgeMail(durable.id,'next');
put('old.asks',{id:'decision',at:old.startedAt || new Date().toISOString(),kind:'decision'});
assert.equal(pendingFor('old').length,0);
assert.equal(deferredMessages().find(r=>r.id===durable.id).state,'acknowledged');
consume([old,next],unexpected);

const queued = deliverSay('old','verify exact remote state');
assert.equal(queued.deferred,true);
put('stale-target.json',{...old,runId:'stale-target',taskId:'other-line'});
const stale = deliverSay('stale-target','stale signal still arrives',{askId:'already-answered'});
assert.equal(stale.deferred,true);
assert.equal(deferredMessages().find(r => r.id === stale.messageId).text, 'stale signal still arrives');
put('next.json',{...next,pid:process.pid});
const crashingReader = spawnSync(process.execPath,['--input-type=module','-e',
  `import { watchInbox } from ${JSON.stringify(new URL('../src/inbox.mjs', import.meta.url).href)};
  watchInbox('next',entry=>{if(entry.text.includes('${queued.messageId}')) process.exit(23)});`],
  {env:process.env,timeout:5000});
assert.equal(crashingReader.status,23);
const { watchInbox } = await import('../src/inbox.mjs');
// A reply to a modern predecessor notifies the live same-scope successor
// immediately, while remaining pending until acknowledged by the recipient.
put('old.asks',{id:'notify-ask',at:new Date().toISOString(),kind:'decision'});
const noticed = [];
const watcher = watchInbox('next',entry=>noticed.push(entry.text),{pollMs:10000});
try {
  const sent = deliverSay('old','notify successor now',{askId:'notify-ask'});
  assert.equal(sent.deferred,true);
  const until = Date.now()+2000;
  while (!noticed.some(text=>text.includes(sent.messageId)) && Date.now()<until)
    await new Promise(resolve=>setTimeout(resolve,20));
  assert(noticed.some(text=>text.includes(sent.messageId)), 'mail notification did not wait for polling');
  assert.equal(pendingFor('old').length,1,'notification does not fake acknowledgment');
  acknowledgeMail(sent.messageId,'next');
  assert.equal(pendingFor('old').length,0);
} finally { watcher.stop(); }
const live = {detach:true,runId:'ordinary',taskId:'ordinary-line',cwd:root,status:'running',pid:process.pid,heartbeatAt:new Date().toISOString(),auth:['test'],actions:['code']};
put('ordinary.json',live);
put('ordinary.queue.json',{state:'parked',object:{repo:root,writes:[root]}});
put('ordinary.asks',{id:'prior-ask',kind:'resource',at:new Date().toISOString()});
const unrelated = deliverSay('ordinary','unrelated old instruction');
const ordinary = deliverSay('ordinary','ordinary durable message',{askId:'prior-ask'});
assert.equal(ordinary.delivered,true);
assert.match(ordinary.messageId,/^[a-f0-9]{64}$/);
let deliveries = [];
const preParkWatch = watchInbox('ordinary',entry=>deliveries.push(entry.text));
assert.equal(deliveries.length,2);
assert(deliveries.some(text=>text.includes(ordinary.messageId)));
deliveries = [];
preParkWatch.recheckUnacknowledged();
assert.equal(deliveries.length,2,'reply park rechecks messages delivered before entering the wait');
preParkWatch.stop();
deliveries = [];
watchInbox('ordinary',entry=>deliveries.push(entry.text)).stop();
assert.equal(deliveries.length,2,'restart replays unacknowledged ordinary messages');
acknowledgeMail(unrelated.messageId,'ordinary');
acknowledgeMail(ordinary.messageId,'ordinary');
watchInbox('ordinary',unexpected).stop();
assert.equal(await localCondition('reply',{id:'ordinary',entry:{},cwd:root}),null,'acknowledged ordinary messages are not replayed by a generic wait');
assert.throws(() => writeYield('ordinary',{type:'park',until:'reply',askId:'unknown',say:'invalid',timeout:'5s'}), /完整信号 ID/);
const priorWait = writeYield('ordinary',{type:'park',until:'reply',askId:'prior-ask',say:'read prior reply',timeout:'5s'});
assert.equal(await localCondition('reply',{id:'ordinary',entry:priorWait,cwd:root}),null,'acknowledged ask reply must never be replayed');
resolveYield('ordinary',priorWait,{status:'timeout'});
const relay = deliverSay('ordinary','message for successor');
put('ordinary.json',{...live,status:'done',successorRunId:'ordinary-next'});
put('ordinary-next.json',{...live,runId:'ordinary-next',auth:['other']});
put('ordinary-next.queue.json',{state:'parked',object:{repo:root,writes:[root]}});
watchInbox('ordinary-next',unexpected).stop();
put('ordinary-next.json',{...live,runId:'ordinary-next'});
let transferred = [];
watchInbox('ordinary-next',entry=>transferred.push(entry.text)).stop();
assert.equal(transferred.length,1);
assert(transferred[0].includes(relay.messageId));
acknowledgeMail(relay.messageId,'ordinary-next');
watchInbox('ordinary-next',unexpected).stop();
let redelivered = 0;
watchInbox('next',entry => { if (entry.text.includes(queued.messageId)) redelivered++; }).stop();
assert.equal(redelivered,1,'a restarted recipient recovers an unacknowledged claim');
assert.equal(deferredMessages().find(r=>r.id===queued.messageId).state,'awaiting-receipt');
const ack = spawnSync(process.execPath,[new URL('../bin/agent-fleet.mjs',import.meta.url).pathname,
  'mailbox','ack',queued.messageId],{env:{...process.env,FLEET_SLOT_RUN_ID:'next'}});
assert.equal(ack.status,0);
watchInbox('next',unexpected).stop();

const transfer = deferMessage({...old,text:'recover after baton crash'});
consume([old,next],entry => assert(entry.text.includes(transfer.id)));
const last = {...next,runId:'last'};
put('last.json',last);
const deadNext = {...next,status:'done',successorRunId:'last'};
const seenLast = new Set();
claimMail('last',unexpected,()=>[old,deadNext,{...last,auth:['different']}],r=>r.status==='running',seenLast);
let recovered = 0;
claimMail('last',entry=>{assert(entry.text.includes(transfer.id)); recovered++;},()=>[old,deadNext,last],r=>r.status==='running',seenLast);
claimMail('last',unexpected,()=>[old,deadNext,last],r=>r.status==='running',seenLast);
assert.equal(recovered,1,'dead predecessor claim transfers once to same-scope successor');
acknowledgeMail(transfer.id,'last');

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
const review = {...ask,id:'b',kind:'review',review:{ranges:['base..'+'b'.repeat(40)]}};
appendFileSync(join(root,'maker.asks'),JSON.stringify(review)+'\n');
assert.equal(pendingFor('maker').length,1);
assert.equal(await localCondition('review',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
assert.equal(await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
const boundWait = writeYield('maker',{type:'park',until:'review',say:'读取本次报告',timeout:'5s'});
assert.equal(boundWait.reviewRequestId,review.id);
put('previous.json',{detach:true,runId:'previous',name:'later',review:true,forTaskId:'maker-line',
  candidateSha:'b'.repeat(40),reviewRequestId:'previous-request',startedAt:review.at,status:'done'});
assert.equal(await localCondition('review',{id:'maker',entry:boundWait,cwd:root}),null);
rmSync(join(root,'previous.json'));
put('review.brief.json',{review:true,for:'work',for_task_id:'maker-line',candidate_sha:'b'.repeat(40),review_request_id:'b'});
put('review.json',{detach:true,runId:'review',review:true,forTaskId:'maker-line',candidateSha:'b'.repeat(40),reviewRequestId:'b',name:'later',briefPath:join(root,'review.brief.md'),startedAt:'2026-01-01T00:00:02.000Z',status:'running'});
assert.equal(linkedReview({...review,id:'another'},maker),null);
assert.equal(linkedReview(review, {...maker, taskId: null}, () => assert.fail('unbound ask must not scan reviews')), null);
assert.equal(linkedReview({...review,review:{ranges:['base..'+'a'.repeat(40)]}},maker),null);
assert.equal(linkedReview(review,maker).runId,'review');
assert.equal(linkedReview(review, {...maker, taskId:'different-task'}), null, 'modern line must not match another project by name');
assert.equal(linkedReview(review, {...maker, candidateSha:'a'.repeat(40)}), null, 'unbound review cannot satisfy a frozen candidate');


assert.equal(pendingFor('maker').length,0);
assert.equal(await localCondition('run:later',{id:'maker',entry:{at:Date.now()},cwd:root}),null);
put('review.json',{detach:true,runId:'review',review:true,forTaskId:'maker-line',candidateSha:'b'.repeat(40),reviewRequestId:'b',name:'later',briefPath:join(root,'review.brief.md'),startedAt:'2026-01-01T00:00:02.000Z',status:'done'});
assert.equal((await localCondition('review',{id:'maker',entry:boundWait,cwd:root})).status,'done');
resolveYield('maker',boundWait,{status:'done'});
const nested = 'all:'+JSON.stringify(['any:'+JSON.stringify(['review'])]);
const nestedWait = writeYield('maker',{type:'park',until:nested,say:'核实复核',timeout:'5s'});
assert.equal(nestedWait.reviewRequestId,review.id);
appendFileSync(join(root,'maker.asks'),JSON.stringify({...review,id:'newer-request'})+'\n');
for (const entry of [boundWait,nestedWait]) {
  assert.equal((await localCondition(entry.until,{id:'maker',entry,cwd:root})).status,'done');
}
resolveYield('maker',nestedWait,{status:'done'});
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

for (const until of ['job:pending','gh-run:https://github.com/org/repo/actions/runs/123@'+'b'.repeat(40)]) {
  const receipt = (await import('../src/yield.mjs')).waitReceipt({type:'park',until,at:1,timeoutMs:5},{status:'done',reason:'say'});
  assert.equal(receipt?.status,'interrupted');
  assert.equal(receipt.reason,'say');
}
const broken = 'e'.repeat(64);
writeFileSync(join(root,'deferred-mail',broken+'.json'),'{');
assert.equal(deferredMessages().find(r=>r.id===broken).state,'corrupt');
const legacy = {...old,taskId:null,runId:'legacy',briefPath:join(root,'fixture.md'),successorRunId:'next'};
const modern = {...next,briefPath:join(root,'replacement.md'),pid:process.pid};
put('legacy.json',legacy);
for (const id of ['legacy','next']) put(id+'.queue.json',{object:{repo:root,writes:[root]}});
put('next.json',modern);
put('legacy.asks',{id:'upgrade',at:new Date().toISOString(),kind:'decision'});
const reply = deliverSay('legacy','upgrade receipt',{askId:'upgrade'});
put('next.queue.json',{object:{repo:root,writes:['unrelated']}});
watchInbox('next',unexpected).stop();
assert.equal(pendingFor('legacy').length,1);
put('next.queue.json',{object:{repo:root,writes:[root]}});
put('legacy.json',{...legacy,successorRunId:'middle'});
const middle = {...modern,runId:'middle',pid:null,status:'done',successorRunId:'next'};
put('middle.json',middle);
put('middle.queue.json',{object:{repo:root,writes:['different']}});
watchInbox('next',unexpected).stop();
put('middle.queue.json',{object:{repo:root,writes:[root]}});
put('middle.json',{...middle,successorRunId:'legacy'});
watchInbox('next',unexpected).stop();
put('middle.json',middle);
watchInbox('next',unexpected).stop();
assert.equal(deferredMessages().find(r=>r.id===reply.messageId).state,'unclaimed', 'legacy message stays available for review');
assert.equal(pendingFor('legacy').length,1);
const rvSource = {...old,review:true,reviewRequestId:'A',forTaskId:'makerA'};
deferMessage({...rvSource,text:'bound review'});
consume([rvSource,{...next,review:true,reviewRequestId:'A',forTaskId:'makerB'}],unexpected);
consume([{...rvSource,candidateSha:'c'.repeat(40)},{...next,review:true,reviewRequestId:'A',forTaskId:'makerA'}],unexpected);
consume([rvSource,{...next,review:true,reviewRequestId:'B',forTaskId:'makerA'}],unexpected);
consume([{...rvSource,reviewRequestId:null},{...next,review:true,forTaskId:'makerA'}],unexpected);
let reviewDeliveries = 0;
consume([rvSource,{...next,review:true,reviewRequestId:'A',forTaskId:'makerA'}],()=>reviewDeliveries++);
assert.equal(reviewDeliveries,1);

// Aggregated pending reads must retain delivery/owner matching and only
// suppress acknowledged (not merely claimed) deferred replies.
const aggregateAsk = {id:'aggregate',at:new Date().toISOString(),kind:'decision'};
for (const id of ['aggregate-owner','aggregate-delivery','aggregate-unrelated']) {
  put(id+'.asks', {...aggregateAsk,runId:id});
}
const aggregateMail = deferMessage({runId:'aggregate-delivery',askOwnerId:'aggregate-owner',askId:aggregateAsk.id,text:'aggregate receipt'});
const aggregateIds = () => allPending().filter(a=>a.id===aggregateAsk.id).map(a=>a.runId).sort();
assert.deepEqual(aggregateIds(), ['aggregate-delivery','aggregate-owner','aggregate-unrelated']);
const { symlinkSync } = await import('node:fs');
symlinkSync('aggregate-delivery',join(root,'deferred-mail',aggregateMail.id+'.claim'));
assert.deepEqual(aggregateIds(), ['aggregate-delivery','aggregate-owner','aggregate-unrelated']);
acknowledgeMail(aggregateMail.id,'aggregate-delivery');
assert.deepEqual(aggregateIds(), ['aggregate-unrelated']);
// Guard the actual root cause: a batch with many asks must read the
// deferred mailbox directory once, not once per pending request.
const fs = (await import('node:fs')).default;
const { syncBuiltinESMExports } = await import('node:module');
const originalReaddir = fs.readdirSync;
let mailboxScans = 0;
fs.readdirSync = (path,...args) => {
  if (String(path) === join(root,'deferred-mail')) mailboxScans++;
  return originalReaddir(path,...args);
};
syncBuiltinESMExports();
try {
  assert.deepEqual(aggregateIds(), ['aggregate-unrelated']);
  assert.equal(mailboxScans,1);
} finally {
  fs.readdirSync = originalReaddir;
  syncBuiltinESMExports();
}

// The short shell entry must apply the same home configuration and redaction
// as the full command graph; compare actual rows rather than timing guesses.
const envHome = join(root, 'query-home');
const { mkdirSync } = await import('node:fs');
mkdirSync(join(envHome, '.agent-fleet'), { recursive: true });
const fixtureSecret = 'fake-secret-only-in-test-dotenv';
writeFileSync(join(envHome, '.agent-fleet', '.env'), `FLEET_FIXTURE_TOKEN=${fixtureSecret}\n`);
put('redaction-fixture.asks', {id:'redaction-fixture', runId:'redaction-fixture', kind:'decision', at:new Date().toISOString(), text:`example ${fixtureSecret}`});
const queryEnv = {...process.env, HOME:envHome};
const shell = spawnSync(new URL('../bin/fleet', import.meta.url).pathname, ['asks','--pending'], {env:queryEnv,encoding:'utf8'});
const direct = spawnSync(process.execPath, [new URL('../bin/agent-fleet.mjs', import.meta.url).pathname,'asks','--pending'], {env:queryEnv,encoding:'utf8'});
assert.equal(shell.status,0,shell.stderr);
assert.equal(direct.status,0,direct.stderr);
assert.ok(!shell.stdout.includes(fixtureSecret), 'fast path must redact configured credentials');
const stripAge = text => JSON.parse(text).map(({ageMs, ...row}) => row);
assert.deepEqual(stripAge(shell.stdout),stripAge(direct.stdout));

// Manual `fleet say --ask` and `replyMakerReviewAsks` must both answer `kind=review`
// asks, wake parked `until=review` runs, and close pending asks without false matches.
{
  const { registerQueue, acquireSlot } = await import('../src/queue.mjs');
  const { setTimeout: delay } = await import('node:timers/promises');
  const revMakerId = '2026-12-10T17-09-59-756Z-detach-35616ffe';
  const revAskId = '28da4c81-458a-4874-8ea2-6e03c7d1af12';
  const otherMakerId = '2026-12-10T17-10-00-000Z-detach-99999999';
  const otherAskId = '99999999-458a-4874-8ea2-6e03c7d1af12';
  const nowIso = new Date().toISOString();
  put(`${revMakerId}.json`, {
    detach: true, runId: revMakerId, taskId: 'task-s3-behind-cf', name: 's3-behind-cf',
    status: 'running', pid: process.pid, childPid: process.pid, cwd: root,
    heartbeatAt: nowIso, startedAt: nowIso, auth: ['deploy-prod'], actions: ['修复'], review: false,
  });
  await registerQueue({ runId: revMakerId, name: 's3-behind-cf', model: 'agy', object: { repo: root, writes: [root] } });
  await acquireSlot(revMakerId);
  writeFileSync(join(root, `${revMakerId}.asks`), JSON.stringify({
    type: 'ask', id: revAskId, runId: revMakerId, kind: 'review', text: 'PR #502 独立复核',
    review: { repo: 'next-space/nextspace', ranges: ['91102c4c..6b096f22'], focus: 'PR #502' },
    at: nowIso,
  }) + '\n');
  put(`${otherMakerId}.json`, {
    detach: true, runId: otherMakerId, taskId: 'task-other-maker', name: 'other-maker',
    status: 'running', pid: process.pid, childPid: process.pid, cwd: root,
    heartbeatAt: nowIso, startedAt: nowIso, auth: ['local-commit'], actions: ['修复'], review: false,
  });
  writeFileSync(join(root, `${otherMakerId}.asks`), JSON.stringify({
    type: 'ask', id: otherAskId, runId: otherMakerId, kind: 'review', text: 'other review',
    review: { repo: 'next-space/nextspace', ranges: ['11111111..22222222'], focus: 'other' },
    at: nowIso,
  }) + '\n');

  // 1) 手动 `fleet say <runId> ... --ask <prefix>` 应命中 review 信号、唤醒停靠中的 maker、且不报未找到未答信号。
  const parkedEntry = writeYield(revMakerId, { type: 'park', until: 'review', say: '读完复核继续', timeout: '5m' });
  assert.equal(parkedEntry.reviewRequestId, revAskId);
  const parkedMessages = [];
  let wakeIdle = null;
  const idle = async (ms, probe) => {
    const controller = probe && new AbortController();
    let timer;
    const woken = new Promise(resolveIdle => {
      wakeIdle = () => resolveIdle(null);
      timer = setTimeout(wakeIdle, Math.min(ms, 2147483647));
    });
    try { return await (probe ? Promise.race([woken, probe(controller.signal)]) : woken); }
    finally { clearTimeout(timer); wakeIdle = null; controller?.abort(); }
  };
  const inboxWatcher = watchInbox(revMakerId, entry => {
    if (entry.type === 'say') {
      parkedMessages.push({ type: 'say', text: entry.text });
      wakeIdle?.();
    }
  });
  try {
    const parkPromise = parkSdkTurn({
      runId: revMakerId, entry: parkedEntry, cwd: root, idle,
      pump: () => inboxWatcher.pump(), messages: parkedMessages,
      stopping: () => false, inbox: inboxWatcher,
    });
    await delay(80);
    const cliSay = spawnSync(
      process.execPath,
      [new URL('../bin/agent-fleet.mjs', import.meta.url).pathname, 'say', revMakerId, '复核可放行，runId=review-manual-1', '--ask', revAskId.slice(0, 8)],
      { env: { ...process.env, AGENT_FLEET_RUNS_DIR: root }, encoding: 'utf8' },
    );
    assert.equal(cliSay.status, 0, cliSay.stderr);
    assert.ok(!cliSay.stderr.includes('未找到未答信号'), `manual --ask must match review ask, got stderr: ${cliSay.stderr}`);
    const wake = await parkPromise;
    assert.ok(wake.prompt.includes('review-manual-1'), 'parked maker must wake with manual review reply');
    const mail = deferredMessages().find(m => m.runId === revMakerId && m.askId === revAskId);
    assert.ok(mail, 'deferred mail must carry canonical review askId');
    acknowledgeMail(mail.id, revMakerId);
    assert.equal(pendingFor(revMakerId).length, 0, 'acked manual review reply closes review ask');
    assert.equal(pendingFor(otherMakerId).length, 1, 'other maker review ask stays untouched');
  } finally {
    inboxWatcher.stop();
  }

  // 2) `replyMakerReviewAsks` 自动唤醒停靠中的 maker；仓库不匹配时不误答。
  const revAskId2 = '55555555-458a-4874-8ea2-6e03c7d1af12';
  appendFileSync(join(root, `${revMakerId}.asks`), JSON.stringify({
    type: 'ask', id: revAskId2, runId: revMakerId, kind: 'review', text: 'PR #502 第二轮复核',
    review: { repo: 'next-space/nextspace', ranges: ['91102c4c..660d5b06'], focus: 'PR #502 round 2' },
    at: new Date().toISOString(),
  }) + '\n');
  assert.equal(
    replyMakerReviewAsks({
      runId: revMakerId, repo: 'other-org/other-repo', pr: 502, head: '660d5b06' + '0'.repeat(32),
      reviewRunId: 'review-mismatch', verdict: 'ok', reportConclusion: '可放行', reportPath: '/tmp/r.md', reviewer: 'sonnet-subagent',
    }),
    null,
    'mismatched repo must not auto-reply',
  );
  assert.equal(pendingFor(revMakerId).map(a => a.id).includes(revAskId2), true);

  const parkedEntry2 = writeYield(revMakerId, { type: 'park', until: 'review', say: '继续放量', timeout: '5m' });
  assert.equal(parkedEntry2.reviewRequestId, revAskId2);
  const parkedMessages2 = [];
  let wakeIdle2 = null;
  const idle2 = async (ms, probe) => {
    const controller = probe && new AbortController();
    let timer;
    const woken = new Promise(resolveIdle => {
      wakeIdle2 = () => resolveIdle(null);
      timer = setTimeout(wakeIdle2, Math.min(ms, 2147483647));
    });
    try { return await (probe ? Promise.race([woken, probe(controller.signal)]) : woken); }
    finally { clearTimeout(timer); wakeIdle2 = null; controller?.abort(); }
  };
  const inboxWatcher2 = watchInbox(revMakerId, entry => {
    if (entry.type === 'say') {
      parkedMessages2.push({ type: 'say', text: entry.text });
      wakeIdle2?.();
    }
  });
  try {
    const parkPromise2 = parkSdkTurn({
      runId: revMakerId, entry: parkedEntry2, cwd: root, idle: idle2,
      pump: () => inboxWatcher2.pump(), messages: parkedMessages2,
      stopping: () => false, inbox: inboxWatcher2,
    });
    await delay(80);
    const autoRes = replyMakerReviewAsks({
      runId: revMakerId, repo: 'next-space/nextspace', pr: 502, head: '660d5b06' + 'a'.repeat(32),
      reviewRunId: 'review-auto-502', verdict: 'ok', reportConclusion: '可放行，必修 0 项', reportPath: '/tmp/rv-502.md', reviewer: 'sonnet-subagent',
    });
    assert.equal(autoRes?.delivered, true);
    assert.equal(autoRes?.askId, revAskId2);
    const wake2 = await parkPromise2;
    assert.ok(wake2.prompt.includes('review-auto-502'), 'auto-reply must wake parked maker with review runId');
    assert.ok(wake2.prompt.includes('可放行，必修 0 项'), 'auto-reply must wake parked maker with conclusion');
    acknowledgeMail(autoRes.messageId, revMakerId);
    assert.equal(pendingFor(revMakerId).length, 0, 'acked auto-reply closes review ask');
    assert.equal(pendingFor(otherMakerId).length, 1, 'unrelated maker review ask remains pending');
  } finally {
    inboxWatcher2.stop();
  }
}

rmSync(root,{recursive:true,force:true});
console.log('requests tests passed');
