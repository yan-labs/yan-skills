import { isOrphan } from './waiters.mjs';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './progress.mjs';
import { readJSON, localCondition } from './yield.mjs';
import { pendingFor } from './requests.mjs';
import { isRecordedProcessAlive, readPidRecord } from './pid.mjs';

export async function health(rec, { now = Date.now(), overdueMs = 900000 } = {}) {
  const pid = readPidRecord(rec.runId) || {};
  const y = readJSON(join(runsDir(), `${rec.runId}.yield`));
  const pending = pendingFor(rec.runId).map(a => ({ ...a, ageMs: now - Date.parse(a.at), overdue: now - Date.parse(a.at) >= overdueMs }));
  const active = ['running','queued','parked','waiting','abnormal'].includes(rec.state || rec.status);
  const orphan = isOrphan(rec, now);
  let last = Date.parse(rec.startedAt) || now;
  for (const path of [rec.reportPath, rec.resultPath, ...(pid.artifacts || [])].filter(Boolean)) {
    try { last = Math.max(last, statSync(path).mtimeMs); } catch {}
  }
  last = Math.max(last, pid.supervision?.progressAt || rec.genericSupervision?.progressAt || 0);
  let category = 'active', conditionResult = null;
  const parked = y?.type === 'park' && !y.resolvedAt && (rec.state === 'parked' || rec.status === 'parked');
  if (active && rec.pid && !isRecordedProcessAlive(rec.pid, rec.command) && !(rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand))) category = 'dead';
  else if (orphan && active) category = 'orphan';
  else if (parked) {
    if (/^(run|compat-run|job|after|at|file):/.test(y.until) || y.until === 'review') conditionResult = await localCondition(y.until, {id: y.sourceId || rec.runId, entry:y, cwd:rec.cwd || process.cwd()});
    category = now - Math.max(y.at, last) >= 1800000 || conditionResult?.status === 'done' ? 'stale-wait' : 'valid-wait';
  } else if (active && (pid.supervision || rec.genericSupervision)?.hits?.some(hit => ['repeat','stalled'].includes(hit))) category = 'no-progress';
  return {runId:rec.runId, name:rec.name, category, waiting:parked ? y.until : null, lastProgressMs:Math.max(0,now-last), pending, orphan, conditionResult, overdue:pending.some(a=>a.overdue)};
}
