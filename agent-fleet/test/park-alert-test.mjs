import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const dir = mkdtempSync(join(tmpdir(), 'park-alert-'));
process.env.AGENT_FLEET_RUNS_DIR = dir;
const { parkAlert } = await import('../src/park-alert.mjs');
const at = 1000000, sha = 'a'.repeat(40);
const y = {type:'park', at, until:`gh-run:https://github.com/team/repo/actions/runs/42@${sha}`};
const rec = {runId:'test', state:'parked', cwd:dir};
let run = {status:'queued', conclusion:null, head_sha:sha};
const check = now => parkAlert(rec, y, {now, fetchRun:async () => run});
assert.equal(await check(at), null);
await check(at + 30*60000); await check(at + 60*60000);
assert.match(await check(at + 90*60000), /90 分钟/);
run = {...run, status:'in_progress'};
assert.equal(await check(at + 91*60000), null);
assert.equal(await parkAlert(rec,y,{now:at+200*60000,fetchRun:async()=>{throw Error('network')}}), null);
run = {...run, status:'completed', conclusion:'success'};
assert.equal(await check(at + 201*60000), null);
assert.match(await check(at + 207*60000), /已终态/);
const before=Object.fromEntries(readdirSync(dir).map(n=>[n,readFileSync(join(dir,n)).toString('hex')]));
assert.match(await parkAlert(rec,y,{now:at+208*60000,readOnly:true,fetchRun:async()=>{throw Error('must not query')}}),/已终态/);
assert.deepEqual(Object.fromEntries(readdirSync(dir).map(n=>[n,readFileSync(join(dir,n)).toString('hex')])),before);
run = {...run, conclusion:'cancelled'};
assert.equal(await check(at + 220*60000), null);
const file = {...y, until:'file:result'};
assert.match(await parkAlert(rec,file,{now:at+90*60000}),/90 分钟/);
writeFileSync(join(dir,'result'),'ok');
assert.equal(await parkAlert(rec,file,{now:Date.now()}), null);
assert.equal(await parkAlert(rec,{...file, until:'job:long'},{now:at+999*60000}),null);
writeFileSync(join(dir,'long.job.json'), JSON.stringify({status:'done', endedAt:at+1000}));
assert.match(await parkAlert(rec,{...file, until:'job:long'},{now:at+400000}),/已终态/);

// A completed Actions observation can belong to a previous wait on the same run.
const { parkEvents } = await import('../src/park-events.mjs');
const { health } = await import('../src/health.mjs');
const { parkSummary, formatStatusHuman } = await import('../src/control.mjs');
const current = { ...y, at:Date.now(), yieldId:'current' };
assert.equal(await parkAlert(rec,current,{readOnly:true}), null);
assert.equal(parkSummary({...current,resolvedAt:Date.now()}), null);
const summary = parkSummary({...current,until:'reply'});
assert.match(formatStatusHuman([{...rec,duration:'300m0s',parkSummary:summary}]), /总计300m0s +本轮等待（答复）\d+s/);
assert.doesNotMatch(parkSummary({...current,until:'cmd:private-command'}), /private-command/);

for (const [until, interval] of [['reply',30000], ['job:pending',5000], ['at:2099-01-01T00:00:00Z',30000], [y.until,30000]]) {
  const entry = {...current, until, yieldId:until.split(':')[0]};
  const events = parkEvents(entry, rec.runId, dir);
  try {
    const now = Date.now();
    assert.equal(events.interval,interval);
    const checkAt = (time, row=entry) => parkAlert(rec,row,{now:time,readOnly:true});
    assert.equal(await checkAt(now + interval), null);
    const late = now + interval + 1200;
    assert.match(await checkAt(late), /等待检查.*未更新/);
    assert.equal(await checkAt(late, {...entry, yieldId:'next'}), null);
    assert.equal(await checkAt(late, {...entry, at:entry.at+1}), null);
    assert.equal(await checkAt(late, {...entry, resolvedAt:now}), null);
    if (until.startsWith('at:')) {
      writeFileSync(join(dir,'test.yield'),JSON.stringify(entry));
      assert.equal((await health(rec,{now:late,readOnly:true})).category,'stale-wait');
    }
    const realNow = Date.now;
    try {
      Date.now = () => late;
      events.changed();
      assert.equal(await checkAt(late), null, 'worker progressed, alert clears');
    } finally { Date.now = realNow; }
  } finally { events.close(); }
}
rmSync(dir,{recursive:true,force:true});
console.log('PASS park alerts');
