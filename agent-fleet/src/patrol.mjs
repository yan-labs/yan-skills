import { existsSync, readFileSync, statSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { redactEvidence } from './brief.mjs';
import { collectStatus } from './control.mjs';
import { readState, reconcileDetached } from './detach.mjs';
import { finalizeDeadPidRecord, readPidRecord } from './pid.mjs';
import { ensureTracking, isOrphan } from './waiters.mjs';
import { health } from './health.mjs';
import { duration, listOrphanJobs } from './yield.mjs';
import { expireAsks, allPending, pendingFor, repliedAskIds, isAskOverdue } from './requests.mjs';
import { boardStore } from './dispatch-board.mjs';
import { runsDir } from './progress.mjs';
import { queueAnomalies, formatAnomaly } from './queue-reroute.mjs';
const read = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const mtime = p => { try { return statSync(p).mtime.toISOString(); } catch { return null; } };
export function recentArtifacts(r) {
  const paths = new Set([...(r.artifacts || []), r.resultPath, r.reportPath].filter(p => typeof p === 'string'));
  const dirs = [r.artifactDir];
  if (r.name && /^[\w.-]+$/.test(r.name) && r.name !== '.' && r.name !== '..') dirs.push(join('/tmp', r.name));
  let truncated = false;
  for (const dir of dirs.filter(Boolean)) {
    try { const stream = opendirSync(dir); try { let count = 0, e; while ((e = stream.readSync())) { if (count++ >= 512) { truncated = true; break; } if (e.isFile()) paths.add(join(dir,e.name)); } } finally { stream.closeSync(); } } catch {}
  }
  const found = [...paths].flatMap(path => { try { const st = statSync(path); return st.isFile() ? [{path: redactEvidence(path), modifiedAt: st.mtime.toISOString()}] : []; } catch { return []; } });
  found.sort((a,b) => b.modifiedAt.localeCompare(a.modifiedAt));
  if (found.length > 20) truncated = true;
  return { items:found.slice(0,20), truncated };
}
const args = process.argv.slice(2);
if (args.includes('--expire-asks')) {
  const value = args[args.indexOf('--older-than') + 1];
  if (!args.includes('--older-than') || !value) throw new Error('--expire-asks 需要 --older-than <时长>');
  console.log(JSON.stringify({expired: expireAsks(duration(value)).map(a => a.id)}));
}
if (args.includes('--summary')) {
  const statuses = collectStatus({active:true, reconcile:false});
  for (const r of statuses) if (r.dispatchSession && !r.waiterTrackingStartedAt) ensureTracking(r.runId);
  const rows = await Promise.all(statuses.map(r => health(r)));
  for (const r of rows.filter(r => r.category === 'dead')) {
    const detached = readState(r.runId);
    if (detached) reconcileDetached(detached);
    else { const pid = readPidRecord(r.runId); if (pid && !pid.finished) finalizeDeadPidRecord(r.runId, pid); }
  }
  const now = Date.now(), replied = repliedAskIds(), liveStates = new Set(['running','queued','parked','waiting','abnormal']);
  const asks = allPending().map(a => {
    const run = read(join(runsDir(), `${a.runId}.json`));
    const awaiting = Boolean(replied.get(a.runId)?.has(a.id));
    return {...a, ageMs: now - Date.parse(a.at), orphan: isOrphan(run), overdue: !awaiting && isAskOverdue(a, now), active: Boolean(run && liveStates.has(run.status))};
  }).sort((a,b)=>Number(b.kind === 'challenge') - Number(a.kind === 'challenge') || b.ageMs-a.ageMs);
  const overdueActive = asks.filter(a => a.overdue && a.active);
  const freshOverdue = overdueActive.length
    ? new Set(boardStore('board-wait-cursor', { scope: 'patrol:overdue', since: 0, interval: 0, events: overdueActive.map(a => `ask-overdue:${a.runId}:${a.id}`) }))
    : new Set();
  const overdueAsks = overdueActive.filter(a => freshOverdue.has(`ask-overdue:${a.runId}:${a.id}`));
  const orphanJobs = listOrphanJobs();
  if (args.includes('--json')) console.log(JSON.stringify({jobs:rows, asks, overdueAsks, queue:queueAnomalies(), orphanJobs}, null, 2));
  else {
    for (const r of rows) {
      const base = ({active:'-', 'valid-wait':'等待', 'stale-wait':'检查等待', dead:'核对终态', 'no-progress':'检查进展', orphan:'核对创建方', 'queue-blocked':'排在不可用执行者上，核对改道', 'queue-stale':'排队超 15 分钟，查容量或改派'})[r.category];
      const hint = r.panelHints?.length ? `建议开评审团(${r.panelHints.join('、')})` : '';
      const advice = hint ? (base === '-' ? hint : `${base}；${hint}`) : base;
      console.log(`${r.name || r.runId}｜${r.category}｜${r.waiting || '-'}｜${Math.floor(r.lastProgressMs/1000)}s｜${r.pending.length}｜${advice}${r.parkWarning ? '，' + r.parkWarning : ''}`);
    }
    const queue = queueAnomalies();
    console.log('全机排队异常（零进展）:');
    for (const a of queue) console.log(formatAnomaly(a));
    console.log('未答 ask:');
    for (const a of asks) console.log(`${a.kind === 'challenge' ? '[CHALLENGE] ' : ''}${a.runId}｜${Math.floor(a.ageMs/1000)}s｜${a.orphan ? 'orphan｜' : ''}${a.urgent ? 'urgent｜' : ''}${a.overdue ? 'overdue｜' : ''}${a.id}`);
    if (overdueAsks.length) {
      console.log('超时未答 ask（首次提醒）:');
      for (const a of overdueAsks) console.log(`${a.urgent ? '[URGENT] ' : ''}${a.runId}｜${Math.floor(a.ageMs/60000)}m｜${a.kind}｜${a.id}`);
    }
    if (orphanJobs.length) {
      console.log('孤儿后台作业（父单已结束、作业仍在跑）:');
      for (const o of orphanJobs) {
        const age = Number.isFinite(o.ageMs) ? `${Math.floor(o.ageMs / 1000)}s` : '?';
        console.log(`${o.jobId}｜pid=${o.pid ?? '?'}｜父单=${o.parentName || o.parentRunId}(${o.parentStatus})｜运行=${age}｜${o.command || '-'}`);
      }
    }
  }
} else if (!args.includes('--expire-asks')) for (const r of collectStatus({ active: true }).filter(r => ['running','queued','parked','waiting','abnormal'].includes(r.state))) {
  const y = read(join(runsDir(), `${r.runId}.yield`));
  const pending = pendingFor(r.runId).map(a => ({...a, ageMs: Date.now() - Date.parse(a.at)}));
  const stages = read(join(runsDir(), `${r.runId}.stages.json`));
  const git = r.cwd ? spawnSync('git', ['-C', r.cwd, 'log', '-1', '--format=%cI %h'], {encoding:'utf8', timeout:3000}) : null;
  let logTail = ''; try { logTail = redactEvidence(readFileSync(r.logPath, 'utf8').split('\n').slice(-12).join('\n')); } catch {}
  const pid = read(join(runsDir(), `${r.runId}.pid.json`)) || {};
  const artifactRecord = { ...pid, ...r, artifacts: [...(pid.artifacts || []), ...(r.artifacts || [])], artifactDir: r.artifactDir || pid.artifactDir };
  console.log(JSON.stringify({runId:r.runId,name:r.name,state:r.state,logTail,plan:stages ? { current: stages.stage, stages: stages.stages } : y?.type === 'plan' ? y.text : y?.pendingPlan, latestCommit: git?.status === 0 ? git.stdout.trim() : null,artifacts:recentArtifacts(artifactRecord),park:y?.type === 'park' && !y.resolvedAt ? {...y, ageMs:Date.now()-y.at} : null,pending,reportModified:mtime(r.reportPath),logModified:mtime(r.logPath),cwd:r.cwd}));
}
