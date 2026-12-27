// Run only the decision functions. No processes, prompts or real clocks are replayed.
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isCodexModel} from './model-family.mjs';

const [, , root, source, endText, days] = process.argv;
const {createRescue, safeScope} = await import(pathToFileURL(source));
const end = Date.parse(endText);
const dirs = readdirSync(root).filter(d => /^runs(?:-archive-.*)?$/.test(d));
const counts = {total:0, short:0, missing:0, unknown:0, tested:0, alerts:0, restart:0, successRestart:0, timeouts:0, missed:0};
const rows = new Map();
for (const line of readFileSync(join(root,'ledger.jsonl'),'utf8').split('\n').slice(0,-1)) {
  const r = JSON.parse(line), at = Date.parse(r.startedAt);
  if (at >= end-days*86400000 && at < end && /^[\w-]+$/.test(r.runId)) rows.set(r.runId,r);
}
for (const [id,r] of rows) {
  counts.total++;
  if (!(r.durationSec >= 300)) { counts.short++; continue; }
  const dir = dirs.find(d => existsSync(join(root,d,id+'.log')));
  if (!dir) { counts.missing++; continue; }
  const base = join(root,dir,id), start = Date.parse(r.startedAt);
  const rec = existsSync(base+'.json') ? JSON.parse(readFileSync(base+'.json','utf8')) : {};
  const times = new Set(), pauses = [];
  let since, queued = false;
  const data = readFileSync(base+'.log');
  for (let i=0, j; i<data.length; i=j+1) {
    j = data.indexOf(10,i);
    if (j < 0) j = data.length;
    const head = data.toString('utf8',i,Math.min(i+100,j));
    const m = head.match(/^\[agent-fleet (\d+)s\] (?!still waiting|done |warning)/);
    if (m) times.add(Number(m[1]));
    const method = head.match(/^\{"method":"(fleet|item|turn)\/([^"]+)"/);
    if (!method) continue;
    const at = Number(data.toString('utf8',Math.max(i,j-120),j).match(/"emittedAtMs":(\d{13})/)?.[1])-start;
    if (method[2]==='queued') queued = true;
    if (!Number.isFinite(at)) continue;
    if (method[1]!=='fleet') times.add(Math.floor(at/1000));
    else if (['park','queued'].includes(method[2])) since = at;
    else if (method[2]==='wake' && since!=null) { pauses.push([since,at]); since=undefined; }
  }
  const wait = (r.queuedMs||0)+(r.parkedMs||0)+(r.waitMs||0);
  if (since!=null) pauses.push([since,Infinity]);
  const delta = Math.abs(wait-pauses.reduce((n,[a,b])=>n+b-a,0));
  let timeline = [...times].filter(x=>x>=0 && x<=r.durationSec).sort((a,b)=>a-b);
  if (!(wait || queued || rec.waitMs)) pauses.length=0;
  if (pauses.length && delta>=2000 && !(!wait && pauses.length===1 && since!=null)) pauses.length=0;
  if (!pauses.length && (wait || queued || !timeline.length)) { counts.unknown++; continue; }
  const codex = isCodexModel(r.model);
  if (queued && !codex && pauses.length && timeline.at(-1)+pauses[0][1]/1000<=r.durationSec+3)
    timeline=timeline.map(t=>t+Math.floor(pauses[0][1]/1000));
  counts.tested++;
  const engine=createRescue(0);
  let n=0, action;
  for (let t=10;t<r.durationSec;t+=10) {
    while(timeline[n]<=t) engine.observe({kind:'执行者输出'},1000*timeline[n++]);
    action=engine.check(t*1000,{paused:pauses.some(([a,b])=>a<=1000*t && b>=1000*t),codex,session:rec.sessionId});
    if (action) break;
  }
  const restart = action && action!=='alert' && safeScope(rec);
  if (restart) { counts.restart++; if (r.status==='done') counts.successRestart++; }
  else if (action) counts.alerts++;
  if (r.failureEvidence==='agy 超时 1200 秒') { counts.timeouts++; if (!action) counts.missed++; }
}
console.log(JSON.stringify({counts}));
