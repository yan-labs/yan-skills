import { parkAlert } from './park-alert.mjs';
import { isOrphan } from './waiters.mjs';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './progress.mjs';
import { readJSON, localCondition, duration } from './yield.mjs';
import { isAskOverdue, pendingFor, records, repliedAskIds } from './requests.mjs';
import { isRecordedProcessAlive, readPidRecord } from './pid.mjs';
import { queueRecord } from './queue.mjs';

// 排队超过这么久或排在不可用执行者上，巡检列入零进展表（fallback-chains.md「排队单自动改道」）。
export const QUEUE_STALE_MS = 15 * 60_000;

export const PANEL_ACTIVE_MS = 3 * 3600_000;
export const PANEL_CHALLENGE_COUNT = 2;
const PANEL_EXEMPT_NAME = /(?:^|[-_])(?:purge|cleanup|delete)(?:$|[-_])/i;

function challengeCountFor(runId) {
  try {
    let count = 0;
    for (const line of readFileSync(join(runsDir(), `${runId}.asks`), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { if (JSON.parse(line)?.kind === 'challenge') count++; } catch {}
    }
    return count;
  } catch { return 0; }
}

/**
 * 若 park 条件包含明确的未来时间点（after:/at: 或包含它们的 all:/any:），
 * 返回最早可唤醒或必须等到的目标时间戳；尚未到点时不算 stale-wait。
 */
export function scheduledWaitTarget(until, entryAt) {
  const raw = String(until || '').trim();
  if (!raw) return null;
  const idx = raw.indexOf(':');
  if (idx < 1) return null;
  const kind = raw.slice(0, idx), value = raw.slice(idx + 1);
  if (kind === 'after') {
    try { return (typeof entryAt === 'string' && !Number.isFinite(Number(entryAt)) ? Date.parse(entryAt) : Number(entryAt)) + duration(value); } catch { return null; }
  }
  if (kind === 'at') {
    const ts = Date.parse(value);
    return Number.isFinite(ts) ? ts : null;
  }
  if (kind === 'all' || kind === 'any') {
    try {
      const children = JSON.parse(value);
      if (!Array.isArray(children) || !children.length) return null;
      const targets = children.map(c => scheduledWaitTarget(c, entryAt));
      if (kind === 'all') {
        const finite = targets.filter(Number.isFinite);
        return finite.length ? Math.max(...finite) : null;
      }
      // Non-time branches (e.g. reply) can resolve sooner, but do not
      // invalidate a scheduled observation window.
      const finite = targets.filter(Number.isFinite);
      return finite.length ? Math.min(...finite) : null;
    } catch { return null; }
  }
  return null;
}

export async function health(rec, { now = Date.now(), overdueMs, urgentOverdueMs, readOnly = false, reviewRecords = records } = {}) {
  const pid = readPidRecord(rec.runId) || {};
  const y = readJSON(join(runsDir(), `${rec.runId}.yield`));
  const overdueOpts = { ...(overdueMs !== undefined && { ordinaryMs: overdueMs }), ...(urgentOverdueMs !== undefined && { urgentMs: urgentOverdueMs }) };
  const pending = pendingFor(rec.runId, readOnly ? reviewRecords : undefined).map(a => ({ ...a, ageMs: now - Date.parse(a.at), overdue: isAskOverdue(a, now, overdueOpts) }));
  const answered = repliedAskIds().get(rec.runId);
  const unanswered = answered ? pending.filter(a => !answered.has(a.id)) : pending;
  const active = ['running','queued','parked','waiting','abnormal'].includes(rec.state || rec.status);
  const orphan = isOrphan(rec, now);
  let last = Date.parse(rec.startedAt) || now;
  for (const path of [rec.reportPath, rec.resultPath, ...(pid.artifacts || [])].filter(Boolean)) {
    try { last = Math.max(last, statSync(path).mtimeMs); } catch {}
  }
  last = Math.max(last, pid.supervision?.progressAt || rec.genericSupervision?.progressAt || 0);
  let category = 'active', conditionResult = null, parkWarning = null;
  const parked = y?.type === 'park' && !y.resolvedAt && (rec.state === 'parked' || rec.status === 'parked');
  const processDead = active && rec.pid && !isRecordedProcessAlive(rec.pid, rec.command) && !(rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand));
  // 进程可能在我们读取旧快照与探活之间已正常写终态退出；复读一次磁盘状态避免把正常完工误判成 dead。
  const freshState = processDead ? readJSON(join(runsDir(), `${rec.runId}.json`)) : null;
  const cleanlyFinished = Boolean(freshState?.detach && !['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(freshState.status) && !freshState.abnormalExit);
  if (processDead && !cleanlyFinished) category = 'dead';
  else if (orphan && active) category = 'orphan';
  else if (parked) {
    parkWarning = await parkAlert({...rec, state:'parked'}, y, {now, readOnly});
    if (/^(run|compat-run|job|after|at|file|all|any):/.test(y.until) || y.until === 'review') {
      conditionResult = await localCondition(y.until, {id: y.sourceId || rec.runId, entry:y, cwd:rec.cwd || process.cwd(), readOnly});
    }
    // 定时等待（after:/at:）到点前一律算有效等待；到点后给唤醒器留 5 分钟余量再判 stale。
    const graceMs = 300000;
    const targetAt = scheduledWaitTarget(y.until, y.at);
    const direct = /^(?:after|at):/.test(String(y.until || ''));
    // An explicit timeout or an already-resolved alternative takes
    // precedence over a future timer; otherwise mixed any: waits would
    // hide a genuinely stuck wakeup until the timer fires.
    const composite = /^(?:all|any):/.test(String(y.until || ''));
    const deadline = Number.isFinite(y.deadlineAt) ? y.deadlineAt : y.at + y.timeoutMs;
    if (parkWarning || (Number.isFinite(deadline) && now >= deadline + graceMs)) category = 'stale-wait';
    else if (composite && conditionResult?.status && Number.isFinite(targetAt) && now < targetAt) category = 'stale-wait';
    else if (Number.isFinite(targetAt) && now < targetAt) category = 'valid-wait';
    else if (direct && Number.isFinite(targetAt)) category = now >= targetAt + graceMs ? 'stale-wait' : 'valid-wait';
    else if (/^job:/.test(y.until)) category = conditionResult?.status ? 'stale-wait' : 'valid-wait';
    else if (/^(?:file|gh-run):/.test(y.until)) category = 'valid-wait';
    else if (conditionResult?.status) category = 'stale-wait';
    else category = now - Math.max(y.at, last) >= 1800000 ? 'stale-wait' : 'valid-wait';
  } else if (active && (pid.supervision || rec.genericSupervision)?.hits?.some(hit => ['repeat','stalled'].includes(hit))) category = 'no-progress';
  let queuedMs = null;
  const queueRow = active && category === 'active' ? queueRecord(rec.runId) : null;
  if (queueRow?.state === 'queued') {
    queuedMs = Math.max(0, now - (Number(queueRow.createdAt) || Date.parse(rec.startedAt) || now));
    if (rec.queueBlocked) category = 'queue-blocked';
    else if (queuedMs >= QUEUE_STALE_MS) category = 'queue-stale';
  }
  const startedMs = Date.parse(rec.startedAt ?? '');
  const waitMs = Number(rec.waitMs ?? pid.waitMs ?? 0) || 0;
  const currentParkMs = parked && Number.isFinite(Number(y?.at)) ? Math.max(0, now - Number(y.at)) : 0;
  const activeElapsedMs = Number.isFinite(startedMs) ? Math.max(0, (now - startedMs) - waitMs - currentParkMs) : null;
  const panelHints = [];
  if (active && !['valid-wait', 'dead'].includes(category) && !PANEL_EXEMPT_NAME.test(String(rec.name || ''))) {
    if (Number.isFinite(activeElapsedMs) && activeElapsedMs >= PANEL_ACTIVE_MS) {
      panelHints.push(`活跃${(activeElapsedMs / 3600_000).toFixed(1)}h`);
    }
    const challenges = challengeCountFor(rec.runId);
    if (challenges >= PANEL_CHALLENGE_COUNT) panelHints.push(`challenge×${challenges}`);
    if (category === 'no-progress' && Number.isFinite(activeElapsedMs) && activeElapsedMs >= 3600_000) {
      panelHints.push('持续无进展');
    }
  }
  return {runId:rec.runId, name:rec.name, category, queuedMs, queueBlocked:rec.queueBlocked || null, waiting:parked ? y.until : null, lastProgressMs:Math.max(0,now-last), pending, orphan, conditionResult, parkWarning, overdue:unanswered.some(a=>a.overdue), panelHints};
}
