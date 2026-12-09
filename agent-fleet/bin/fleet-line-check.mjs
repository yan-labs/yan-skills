#!/usr/bin/env node
// Read-only line reconciliation. No status reconciliation, ask expiration or ledger.
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { records, pendingFor } from '../src/requests.mjs';
import { scheduledWaitTarget } from '../src/health.mjs';
import { runsDir } from '../src/progress.mjs';
import { isRecordedProcessAlive, readPidRecord } from '../src/pid.mjs';
import { isOrphan } from '../src/waiters.mjs';
import { parkAlert } from '../src/park-alert.mjs';
import { detachedState } from '../src/detach.mjs';
import { redactEvidence } from '../src/brief.mjs';

const args = process.argv.slice(2);
const opt = key => args[args.indexOf(key) + 1];
if (!args.includes('--line') || !args.includes('--anchor') || !opt('--line') || !opt('--anchor')) {
  console.error('用法: fleet-line-check.mjs --line <线名> --anchor <状态文件>'); process.exit(2);
}
const line = opt('--line');
const source = readFileSync(opt('--anchor'), 'utf8');
// Stop at the next heading, not at an individual line ending.
const block = source.split(/^## 方向锚[^\n]*\n/m)[1]?.split(/^## |^> /m)[0];
if (!block) throw Error('状态文件缺方向锚');
const names = text => (text || '').split(/[、,，]/).map(s => s.trim()).filter(s => /^[\w.-]+$/.test(s));
const anchors = block.split('\n').filter(s => /^- [ACE]\w*\s/.test(s)).map(raw => {
  const [main, ...fields] = raw.split('｜');
  return {raw, id: main.match(/^- (\S+)/)[1], tasks: names(main.split(' — ')[1]),
    due: fields.find(s => s.startsWith('下次必动时间='))?.split('=')[1],
    closed: fields.some(s => /^(已交付|已移交|用户取消|已落实|已作废)/.test(s)),
    replaced: names(fields.find(s => s.startsWith('已接替='))?.split('=')[1]),
    handled: names(fields.find(s => s.startsWith('已处置='))?.split('=')[1])};
});
const all = records();
const legacy = args.includes('--legacy-names') ? readFileSync(opt('--legacy-names'),'utf8').split(/\r?\n/).filter(n=>/^[\w.-]+$/.test(n)) : [];
const explicit = new Set([...anchors.flatMap(a => [...a.tasks, ...a.replaced, ...a.handled]), ...legacy]);
const selected = r => r.watchLine === line || (!r.watchLine && explicit.has(r.name));
const ids = new Set(all.filter(selected).map(r => r.taskId).filter(Boolean));
const scoped = all.filter(r => selected(r) || (!r.watchLine && r.taskId && ids.has(r.taskId)))
  .sort((a,b) => String(a.startedAt).localeCompare(String(b.startedAt)));
const replaced = new Set(anchors.flatMap(a => a.replaced));
const handled = new Set(anchors.flatMap(a => [...a.handled, ...(a.closed ? a.tasks : [])]));
const terminal = new Set(['done','failed','stopped','cancelled','canceled','timeout']);
const live = [], todo = [], issues = [], unhealthy = new Set();
const read = path => {try {return JSON.parse(readFileSync(path,'utf8'));} catch {return null;}};
const now = Date.now();
// Do not invoke fleet status/patrol/health: those may reconcile dead runs,
// build persistent indexes or refresh park observations. Use their raw inputs,
// the existing scheduled-target/park-alert rules, and stored GH observations.
async function readonlyHealth(r,state) {
  const pid = readPidRecord(r.runId) || {};
  const y = read(join(runsDir(),r.runId+'.yield'));
  const pending = pendingFor(r.runId,()=>all).map(a=>({...a,overdue:now-Date.parse(a.at)>=900000}));
  let last = Date.parse(r.startedAt)||now;
  for (const path of [r.reportPath,r.resultPath,...(pid.artifacts||[])].filter(Boolean)) {
    try { last=Math.max(last,statSync(path).mtimeMs); } catch {}
  }
  last=Math.max(last,pid.supervision?.progressAt||r.genericSupervision?.progressAt||0);
  let category='active';
  const condition = y?.until || '';
  const target = scheduledWaitTarget(condition,y?.at);
  const terminalCondition = c => {
    if (/^(after|at):/.test(c)) return now>=scheduledWaitTarget(c,y.at);
    if (c.startsWith('file:')) return existsSync(resolve(r.cwd||process.cwd(),c.slice(5)));
    if (c.startsWith('job:')) {
      const job=read(join(runsDir(),c.slice(4)+'.job.json'));
      return !job || terminal.has(job.status);
    }
    if (/^(run|compat-run):/.test(c)) {
      const key=c.slice(c.indexOf(':')+1);
      const matches=all.filter(x=>x.runId===key||x.name===key||x.runId.startsWith(key));
      return matches.length>1 || (matches.length===1&&terminal.has(matches[0].status));
    }
    if (/^(all|any):/.test(c)) {
      try { const a=JSON.parse(c.slice(c.indexOf(':')+1)); return c.startsWith('all:')?a.every(terminalCondition):a.some(terminalCondition); } catch { return false; }
    }
    return false;
  };
  if (r.pid&&!isRecordedProcessAlive(r.pid,r.command)&&!(r.childPid&&isRecordedProcessAlive(r.childPid,r.childCommand))) category='dead';
  else if (isOrphan(r,now)) category='orphan';
  else if (state==='parked'&&y?.type==='park'&&!y.resolvedAt) {
    const direct=/^(after|at):/.test(condition);
    let warning=false;
    if (/^(file|job):/.test(condition)) warning=Boolean(await parkAlert({...r,state},y,{now}));
    if (condition.startsWith('gh-run:')) {
      const key=createHash('sha256').update(condition).digest('hex');
      const observation=read(join(runsDir(),r.runId+'.park-observation-'+key+'.json'));
      if (observation?.start===y.at && now-observation.observedAt<=30*60000) {
        warning=now-observation.changedAt >= (observation.state.startsWith('completed:')?300000:90*60000);
      }
    }
    if (Number.isFinite(target)&&now<target) category='valid-wait';
    else if (direct&&Number.isFinite(target)) category=now>=target+300000?'stale-wait':'valid-wait';
    else if (/^(file|gh-run):/.test(condition)) category=warning?'stale-wait':'valid-wait';
    else category=warning||terminalCondition(condition)||( !condition.startsWith('job:')&&now-Math.max(y.at,last)>=1800000 )?'stale-wait':'valid-wait';
  } else if ((pid.supervision||r.genericSupervision)?.hits?.some(hit=>['repeat','stalled'].includes(hit))) category='no-progress';
  return {category,pending,lastProgressMs:Math.max(0,now-last)};
}
for (let i=0; i<scoped.length; i++) {
  const r = scoped[i], state = detachedState(r);
  const label = `${r.name}｜${r.runId}｜${state}`;
  if (terminal.has(state)) {
    if (handled.has(r.name)) continue;
    if (['failed','stopped'].includes(state) && (replaced.has(r.name) ||
        scoped.slice(i+1).some(n => n.name === r.name || (r.taskId && n.taskId === r.taskId)))) continue;
    if (state === 'done' && r.review && !pendingFor(r.runId, () => all).length) continue;
    todo.push(`${label}｜结论去向未登记`); continue; // never enumerate terminal asks
  }
  const h = await readonlyHealth(r,state);
  const asks = h.pending;
  if (['dead','no-progress','orphan','stale-wait'].includes(h.category) || (h.category !== 'valid-wait' && h.lastProgressMs >= 3600000)) unhealthy.add(r.name);
  live.push(`${label}｜${h.category}｜未答 ${asks.length}｜距进展 ${Math.floor(h.lastProgressMs/60000)}m`);
  if (state === 'blocked' || ['stale-wait','dead','orphan','no-progress'].includes(h.category) || asks.length) {
    todo.push(`${label}｜${h.category}｜未答 ${asks.length}`);
    if (asks.length) todo.push('  ' + asks.map(a => `${a.kind}:${a.id}${a.overdue ? '(逾期)' : ''}`).join(' '));
  }
}
for (const a of anchors) {
  if (a.closed) continue;
  const hits = scoped.filter(r => a.tasks.includes(r.name));
  const flags = [];
  if (!hits.length && !/→ [ACE]\d/.test(a.raw)) flags.push('未派/零进展');
  if (!a.due || !Number.isFinite(Date.parse(a.due))) flags.push('缺下次必动时间');
  else if (Date.parse(a.due) <= Date.now()) flags.push('逾期');
  if (hits.length && hits.every(r => unhealthy.has(r.name))) flags.push('零进展/异常');
  if (hits.length && hits.every(r => terminal.has(detachedState(r)))) flags.push('无在途，核去向');
  if (flags.length) issues.push(`🔴 ${a.id}｜${flags.join('、')}｜${a.due || '-'}`);
}
for (const [title, rows] of [['在途单', live], ['待处置单（含未答 ask）', todo], ['锚项零进展或逾期', issues]]) {
  console.log(`## ${title}\n${rows.length ? rows.map(redactEvidence).join('\n') : '无'}`);
}
if (scoped.some(r => !r.watchLine)) console.error('旧 run 未标 watchLine：按锚/历史回放明确单名及 taskId 兜底；未列名旧单须交班回溯补齐。');
