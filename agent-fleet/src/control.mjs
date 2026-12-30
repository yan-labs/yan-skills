import { pendingFor } from './requests.mjs';
import { isCodexModel } from './model-family.mjs';
// status / say / stop 的控制面。只按 pid.json 里的 pid 操作,绝不 pkill/killall。

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { detachedState, listDetached, readState, reconcileDetached, resolveDetached, stopDetached } from './detach.mjs';
import { runsDir } from './progress.mjs';
import { isCodexQuotaLimited, queueRecord, readCodexQuotaSnapshot } from './queue.mjs';
import { appendInbox, deferMessage } from './inbox.mjs';
import { isLiveRecord, resolveSuccessor } from './manager-guard.mjs';
import { stopJobsForRun } from './yield.mjs';
import {
  assertSafeToSignal,
  finalizeDeadPidRecord,
  isRecordedProcessAlive,
  listAllPidRecords,
  patchPidRecord,
  readPidRecord,
  resolveRunId,
  sameCwd,
  prefetchProcessCommands,
  signalProcessTree,
  withProcessSnapshot,
} from './pid.mjs';

function formatDuration(startedAt, finishedAt) {
  const t = Date.parse(startedAt ?? '');
  if (!Number.isFinite(t)) return '?';
  const sec = Math.max(0, Math.floor(((Date.parse(finishedAt) || Date.now()) - t) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s}s`;
}

/** active 为真时只返回仍在跑/排队/停靠/等待/异常的行,不为已结束的任务读日志、不拼行(status --running 的快路径)。 */
export function collectStatus({ cwd, onDetached, active = false, reconcile = true } = {}) {
  return withProcessSnapshot(() => scanStatus({ cwd, onDetached, active, reconcile }));
}

export const CODEX_QUOTA_WAIT_HINT_MS = 30 * 60_000;

function formatLocalMinute(epochSeconds) {
  const n = Number(epochSeconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n * 1000);
  const pad = v => String(v).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOff = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`;
}

export function codexQuotaWaitHint(row, { quota = readCodexQuotaSnapshot(), queuedAt, now = Date.now() } = {}) {
  if (row?.state !== 'queued' || !/^gpt-/.test(String(row.model || ''))) return null;
  if (!isCodexQuotaLimited(quota, now)) return null;
  const since = Number.isFinite(Number(queuedAt)) ? Number(queuedAt)
    : Number.isFinite(Number(row.queuedAt)) ? Number(row.queuedAt)
    : Date.parse(row.startedAt ?? '');
  if (!Number.isFinite(since) || now - since < CODEX_QUOTA_WAIT_HINT_MS) return null;
  const until = formatLocalMinute(quota.resetsAt);
  return until ? `等 Codex 额度到 ${until}` : '等 Codex 额度重置';
}

function scanStatus({ cwd, onDetached, active, reconcile }) {
  const rows = [];
  let codexQuota;
  const getCodexQuota = () => (codexQuota === undefined ? (codexQuota = readCodexQuotaSnapshot()) : codexQuota);
  const filenames = existsSync(runsDir()) ? readdirSync(runsDir()) : [];
  const detached = listDetached({ indexed: true, active, filenames });
  onDetached?.(detached);
  const pidRecords = listAllPidRecords({ indexed: true, active, filenames });
  // 仍显示运行中的记录,一次 ps 取齐它们的 command,避免逐个 ps(几十次进程启动)。
  prefetchProcessCommands([...detached.filter(r => r.status === 'running').flatMap(r => [r.pid, r.childPid]), ...pidRecords.filter(r => !r.finished).map(r => r.pid)]);
  for (const listed of detached) {
    if (cwd && !sameCwd(listed.cwd, cwd)) continue;
    const rec = reconcile ? reconcileDetached(listed) : listed;
    const state = detachedState(rec);
    const live = ['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(state);
    if (!live && (active || Date.now() - Date.parse(rec.finishedAt) > 86_400_000)) continue;
    const qRow = state === 'queued' ? queueRecord(rec.runId) : null;
    const codexQuotaWait = state === 'queued'
      ? codexQuotaWaitHint({ state, model: rec.model, startedAt: rec.startedAt }, { quota: getCodexQuota(), queuedAt: qRow?.queuedAt ?? qRow?.createdAt })
      : null;
    rows.push({ ...rec, status: state, state, duration: formatDuration(rec.startedAt, rec.finishedAt), ...(codexQuotaWait ? { codexQuotaWait } : {}) });
  }
  const detachedIds = new Set(detached.map(d => d.runId));
  for (const listed of pidRecords) {
    let parent = listed.runId;
    while (!detachedIds.has(parent) && parent.includes('-task-')) parent = parent.slice(0, parent.lastIndexOf('-task-'));
    if (detachedIds.has(parent)) continue;
    if (cwd && !sameCwd(listed.cwd, cwd)) continue;
    let rec = listed;
    if (reconcile && !rec.finished && !isRecordedProcessAlive(rec.pid, rec.command)) {
      rec = { ...rec, ...finalizeDeadPidRecord(rec.runId, rec) };
    }
    if (rec.finished && (active || Date.now() - Date.parse(rec.finishedAt ?? rec.startedAt) > 86_400_000)) continue;
    let state = rec.slotRunId && queueRecord(rec.slotRunId)?.state === 'parked' ? 'parked'
      : rec.agyQueue?.waiting ? 'queued' : 'running';
    if (rec.finished) {
      const log = rec.logPath && existsSync(rec.logPath) ? readFileSync(rec.logPath, 'utf8') : '';
      state = rec.verdict ? rec.verdict === 'ok' ? 'done' : 'failed' : /^\[agent-fleet[^\]]*\] done error\b/m.test(log) ? 'failed' : 'done';
    }
    const slotRow = state === 'queued' && rec.slotRunId ? queueRecord(rec.slotRunId) : null;
    const codexQuotaWait = state === 'queued'
      ? codexQuotaWaitHint({ state, model: rec.model, startedAt: rec.startedAt }, { quota: getCodexQuota(), queuedAt: slotRow?.queuedAt ?? slotRow?.createdAt })
      : null;
    rows.push({
      runId: rec.runId,
      name: rec.name ?? null, reportPath: rec.reportPath ?? null, heartbeatAt: rec.heartbeatAt ?? null, status: state,
      model: rec.model ?? '?',
      pid: rec.pid,
      cwd: rec.cwd ?? '',
      startedAt: rec.startedAt ?? null,
      duration: formatDuration(rec.startedAt, rec.finishedAt),
      state,
      logPath: rec.logPath ?? null,
      activeMs: rec.activeMs, waitMs: rec.waitMs, pollCount: rec.pollCount,
      ...(rec.agyQueue ? { agyQueue: rec.agyQueue } : {}),
      ...(codexQuotaWait ? { codexQuotaWait } : {}),
      ...(isCodexModel(rec.model) ? { backend: rec.backend, threadId: rec.threadId, sessionId: rec.sessionId,
        steerCount: rec.steerCount, resumeCount: rec.resumeCount, fallbacks: rec.fallbacks,
        low: rec.low, high: rec.high, xhigh: rec.xhigh, max: rec.max, sol: rec.sol, terra: rec.terra, luna: rec.luna, astra: rec.astra, serviceTier: rec.serviceTier, review: rec.review, resumedFrom: rec.resumedFrom } : {}),
    });
  }
  rows.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
  return rows;
}

// 仅明确的定时和后台作业等待归组；复合条件及未知状态留在交付中。
export function statusGroup(row) {
  if (row.state !== 'parked') return '交付中';
  try {
    const y = JSON.parse(readFileSync(`${runsDir()}/${row.runId}.yield`, 'utf8'));
    return y.type === 'park' && !y.resolvedAt && /^(at|after|job):/.test(y.until || '') ? '定时/后台挂机' : '交付中';
  } catch { return '交付中'; }
}

const parkReasons = new Map(Object.entries({
  reply: '答复', review: '复核', at: '定时', after: '定时', job: '后台作业',
  run: '其他任务', 'compat-run': '其他任务', file: '文件', 'gh-run': 'GitHub 运行',
  'gh-pr': '合并请求检查', deploy: '部署', cmd: '命令', all: '全部条件', any: '任一条件',
  lock: '锁',
}));
export function parkSummary(y) {
  if (y?.type !== 'park' || y.resolvedAt || !Number.isFinite(y.at)) return null;
  const reason = parkReasons.get(String(y.until).split(':', 1)[0]) || '条件';
  return `本轮等待（${reason}）${formatDuration(new Date(y.at).toISOString())}`;
}

function formatElapsedMs(ms) {
  if (!Number.isFinite(ms)) return '?';
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s}s`;
}

export function formatOrphanJobsHuman(orphans) {
  if (!Array.isArray(orphans) || orphans.length === 0) return '';
  const lines = orphans.map((o) => {
    const age = Number.isFinite(o.ageMs) ? formatElapsedMs(o.ageMs) : '?';
    const parent = o.parentName ? `${o.parentName}(${o.parentRunId}, ${o.parentStatus})` : `${o.parentRunId}(${o.parentStatus})`;
    const cmd = o.command ? `  cmd=${o.command}` : '';
    return `${o.jobId}  pid=${o.pid ?? '?'}  父单=${parent}  运行=${age}${cmd}  log=${o.logPath ?? '(无)'}`;
  });
  return `【孤儿后台作业（父单已结束、作业仍在跑）】\n${lines.join('\n')}\n`;
}

export function formatStatusHuman(rows) {
  if (rows.length === 0) return '没有运行中的任务。\n';
  const lines = rows.map((r) => {
    const queueHint = r.state === 'queued' && r.agyQueue?.waiting
      ? `  排队=agy席位满(${r.agyQueue.limit}/${r.agyQueue.limit})`
      : r.state === 'queued' && r.codexQuotaWait
        ? `  排队=${r.codexQuotaWait}`
        : '';
    const elapsed = r.state === 'parked' ? `总计${r.duration}  ${r.parkSummary || '本轮等待时间未知'}` : r.duration;
    const line = `${r.runId}  ${r.name ?? '(无短名)'}  ${r.model}  ${r.state}  ${elapsed}  cwd=${r.cwd}  report=${r.reportPath ?? '(无)'}  最后心跳=${r.heartbeatAt ?? '(无)'}${queueHint}`;
    if (r.state !== 'abnormal' && !r.abnormalExit) return line;
    const interrupted = Date.parse(r.heartbeatAt) < Date.parse(r.startedAt) + 600_000;
    return `${line}  异常终止（可能被外部信号杀掉）${interrupted ? `；可能因机器重启/强制休眠中断，可用 fleet resume ${r.runId}` : ''}`;
  });
  return `${lines.join('\n')}\n`;
}

/** 沿续跑链（含同名 .asks 归属）收集信号归属者 ID。 */
export function collectAskOwners(runId) {
  const owners = [];
  const seenOwners = new Set();
  const addOwner = id => {
    if (!id || typeof id !== 'string' || !/^[\w.-]+$/.test(id) || id === '.' || id === '..' || seenOwners.has(id)) return;
    seenOwners.add(id);
    owners.push(id);
  };
  let cur = runId;
  const visited = new Set();
  for (let hops = 0; cur && hops < 16 && !visited.has(cur); hops++) {
    visited.add(cur);
    addOwner(cur);
    const meta = { ...readState(cur), ...readPidRecord(cur) };
    if (meta.name) addOwner(meta.name);
    cur = meta.resumedFrom || meta.autoFallbackFrom || null;
  }
  return owners;
}

/** 沿续跑链（含同名 .asks 归属）解析未答信号，支持完整 ID 与唯一前缀匹配（含 review 信号）。 */
function resolvePendingAsk(runId, askId) {
  if (askId === undefined || askId === null) return null;
  if (typeof askId !== 'string' || !askId.trim()) throw new Error('找不到该未答信号 ID。');
  const query = askId.trim();
  const owners = collectAskOwners(runId);
  const exact = [];
  const prefixed = [];
  for (const ownerId of owners) {
    for (const ask of pendingFor(ownerId)) {
      if (ask.id === query) exact.push({ ownerId, id: ask.id });
      else if (ask.id.startsWith(query)) prefixed.push({ ownerId, id: ask.id });
    }
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`未答信号 ID 匹配不唯一 ${query}。`);
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) throw new Error(`未答信号 ID 前缀不唯一 ${query}；请提供更长前缀或完整 ID。`);
  console.warn(`未找到未答信号 ${query}，按普通消息投递；不会关闭其他信号。`);
  return null;
}

function askMatchesReviewTarget(ask, { repo, head } = {}) {
  if (ask?.kind !== 'review') return { match: false, shaMatch: false };
  const askRepo = typeof ask.review?.repo === 'string' ? ask.review.repo.trim() : '';
  if (askRepo && repo && askRepo.toLowerCase() !== String(repo).trim().toLowerCase()) {
    return { match: false, shaMatch: false };
  }
  const normalizedHead = String(head || '').trim().toLowerCase();
  const ranges = Array.isArray(ask.review?.ranges) ? ask.review.ranges : [];
  const rangeHeads = ranges
    .map(range => String(range || '').split('..').at(-1)?.trim().toLowerCase())
    .filter(token => /^[0-9a-f]{7,40}$/.test(token || ''));
  const shaMatch = Boolean(
    normalizedHead &&
    rangeHeads.length > 0 &&
    rangeHeads.some(token => normalizedHead === token || normalizedHead.startsWith(token)),
  );
  return { match: true, shaMatch };
}

function activeParkReviewRequestId(runId) {
  try {
    const entry = JSON.parse(readFileSync(`${runsDir()}/${runId}.yield`, 'utf8'));
    if (entry?.type === 'park' && !entry.resolvedAt && typeof entry.reviewRequestId === 'string' && entry.reviewRequestId) {
      return entry.reviewRequestId;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 复核记录登记后，按 --for 命中的 maker 沿续跑链查找匹配的未答 review 信号并自动答复唤醒。
 * 仅在 maker 与仓库匹配时答复；无匹配未答 review 信号时返回 null，绝不误答其他任务或其他类型信号。
 */
export function replyMakerReviewAsks({
  runId,
  repo,
  pr,
  head,
  reviewRunId,
  verdict,
  reportConclusion,
  reportPath,
  reviewer,
  cwd,
} = {}) {
  if (!runId || typeof runId !== 'string') return null;
  const owners = collectAskOwners(runId);
  const seenIds = new Set();
  const candidates = [];
  for (const ownerId of owners) {
    for (const ask of pendingFor(ownerId)) {
      if (!ask?.id || seenIds.has(ask.id)) continue;
      const matched = askMatchesReviewTarget(ask, { repo, head });
      if (!matched.match) continue;
      seenIds.add(ask.id);
      candidates.push({ ownerId, id: ask.id, at: String(ask.at || ''), shaMatch: matched.shaMatch });
    }
  }
  if (!candidates.length) return null;
  const pinnedId = activeParkReviewRequestId(runId);
  let target = pinnedId ? candidates.find(c => c.id === pinnedId) : null;
  if (!target) {
    const shaMatches = candidates.filter(c => c.shaMatch);
    const pool = shaMatches.length ? shaMatches : candidates;
    pool.sort((a, b) => a.at.localeCompare(b.at));
    target = pool.at(-1);
  }
  const shortHead = typeof head === 'string' && head.length >= 8 ? head.slice(0, 8) : String(head || '');
  const parts = [
    `独立复核已登记：runId=${reviewRunId}`,
    repo && pr ? `PR ${repo}#${pr}${shortHead ? ` @ ${shortHead}` : ''}` : null,
    reviewer ? `复核者=${reviewer}` : null,
    verdict ? `verdict=${verdict}` : null,
    reportConclusion ? `结论：${reportConclusion}` : null,
    reportPath ? `报告：${reportPath}` : null,
  ].filter(Boolean);
  const text = parts.join('，');
  const result = deliverSay(runId, text, { cwd, askId: target.id });
  return {
    makerRunId: result.runId,
    askId: target.id,
    askOwnerId: target.ownerId,
    delivered: Boolean(result.delivered),
    deferred: Boolean(result.deferred),
    messageId: result.messageId || null,
    ...(result.redirectedFrom ? { redirectedFrom: result.redirectedFrom } : {}),
  };
}

/** say 以 detach 的监督状态判断存活，收件箱始终绑定精确 runId。 */
export function deliverSay(spec, text, { cwd, askId, urgent = false, inheritedAsk, guard, resolved } = {}) {
  if (!text) throw new Error('缺少消息。用法: agent-fleet say <run-id|latest> "<消息>"');
  const selected = spec === 'latest' ? collectStatus({ cwd: cwd ?? process.cwd() }).find(row => ['running', 'parked', 'waiting'].includes(row.state))?.runId : spec;
  const runId = resolved || resolveRunId(selected && selected !== 'latest' ? resolveDetached(selected, cwd) : spec, cwd);
  if (guard) return guard(readState(runId) || readPidRecord(runId), () => deliverSay(runId, text, { cwd, askId, urgent, inheritedAsk, resolved:runId }), askId);
  let rec = readPidRecord(runId);
  const detached = readState(runId);
  // 已结束的旧棒被新棒接管后，答复与插话改投新棒；带信号 ID 时同时在原信号归属记一笔，关闭旧信号。
  const successor = detached && !detached.taskId && !isLiveRecord(detached) ? resolveSuccessor(runId) : runId;
  if (successor !== runId) {
    const target = readState(successor);
    // New records have a stable task identity. Legacy explicit adoption retains
    // its prior routing, but a known identity mismatch must never be forwarded.
    const scope = rec => JSON.stringify([...(rec?.auth || [])].sort()) + ':' + JSON.stringify([...(rec?.actions || [])].sort());
    const scopeMismatch = Boolean(detached.taskId && target?.taskId && scope(detached) !== scope(target));
    if (scopeMismatch || ((detached.taskId || target?.taskId) && (!detached.taskId || detached.taskId !== target?.taskId)) ||
        ((detached.candidateSha || target?.candidateSha) && (!detached.candidateSha || detached.candidateSha !== target?.candidateSha))) {
      const resolvedAsk = resolvePendingAsk(runId, askId);
      const mail = deferMessage({ runId, taskId: detached.taskId, candidateSha: detached.candidateSha, auth: detached.auth, actions: detached.actions, askId: resolvedAsk?.id, askOwnerId: resolvedAsk?.ownerId, text });
      return { runId, delivered: false, deferred: true, messageId: mail.id };
    }
    const resolvedAsk = resolvePendingAsk(runId, askId);
    const forwarded = `（原发给已结束的旧棒 ${runId}${resolvedAsk ? `，答复其信号 ${resolvedAsk.id}` : ''}）\n${text}`;
    const result = deliverSay(successor, forwarded, { cwd, urgent, inheritedAsk: resolvedAsk });
    if (resolvedAsk && result.delivered && !result.messageId) appendInbox(resolvedAsk.ownerId, { type: 'say', text, askId: resolvedAsk.id, auditOnly:true });
    return { ...result, redirectedFrom: runId };
  }
  // 没有在跑的接收者时消息落盘保存，同一任务的下一棒启动时认领，不因监督器退出而丢失。
  function keep(source) {
    const resolvedAsk = resolvePendingAsk(runId, askId);
    const mail = deferMessage({ runId, taskId: source?.taskId, candidateSha: source?.candidateSha, auth: source?.auth, actions: source?.actions, baton: source?.baton, askId: resolvedAsk?.id, askOwnerId: resolvedAsk?.ownerId, text });
    return { runId, delivered: false, deferred: true, messageId: mail.id };
  }
  let state;
  function enqueue() {
    const resolvedAsk = inheritedAsk || resolvePendingAsk(runId, askId);
    const canonicalAskId = resolvedAsk?.id;
    const rec = appendInbox(runId, { type: 'say', text, state, askId: canonicalAskId, askOwnerId: resolvedAsk?.ownerId, ...(urgent ? { urgent: true } : {}) });
    if (!rec.messageId && resolvedAsk && resolvedAsk.ownerId !== runId) {
      appendInbox(resolvedAsk.ownerId, { type: 'say', text, askId: canonicalAskId, auditOnly:true });
    }
    return rec.messageId;
  }
  if (detached && (detached.taskId || detached.status !== 'running') && !isLiveRecord(detached)) {
    const resolvedAsk = resolvePendingAsk(runId, askId);
    // No verified live successor: persist the request, but do not claim delivery
    // or close the source ask. An operator can reconcile the target and SHA.
    const mail = deferMessage({ runId, taskId: detached.taskId, candidateSha: detached.candidateSha, auth: detached.auth, actions: detached.actions, baton: detached.baton,
      askId: resolvedAsk?.id, askOwnerId: resolvedAsk?.ownerId, text });
    // Keep original ownership and explicit claim/ack semantics. Notify only
    // the verified successor of a scoped task; the inbox consumer performs
    // the full predecessor chain and scope check again before delivery.
    if (detached.taskId && detached.successorRunId) {
      const recipient = resolveSuccessor(runId);
      const target = recipient !== runId && readState(recipient);
      const equalGrants = key => JSON.stringify([...(detached[key] || [])].sort()) === JSON.stringify([...(target?.[key] || [])].sort());
      if (target && target.taskId === detached.taskId && target.cwd === detached.cwd &&
          Boolean(target.review) === Boolean(detached.review) &&
          (target.candidateSha || null) === (detached.candidateSha || null) &&
          (target.forTaskId || null) === (detached.forTaskId || null) &&
          (target.reviewRequestId || null) === (detached.reviewRequestId || null) &&
          equalGrants('auth') && equalGrants('actions') &&
          JSON.stringify(target.scopeObject ?? null) === JSON.stringify(detached.scopeObject ?? null)) {
        appendInbox(recipient, { type:'mail', text:'' });
      }
    }
    return { runId, delivered: false, deferred: true, messageId: mail.id };
  }
  if (detached?.status === 'running') {
    state = detachedState(detached);
    if (state === 'queued' && detached.agyQueue?.waiting && isRecordedProcessAlive(detached.childPid, detached.childCommand)) {
      const messageId = enqueue();
      return { runId, delivered: true, ...(messageId ? { messageId } : {}) };
    }
    if (!['running', 'parked', 'waiting'].includes(state)) return keep(detached);
    if (state === 'parked') {
      const messageId = enqueue();
      return { runId, delivered: true, ...(messageId ? { messageId } : {}) };
    }
    if (!isRecordedProcessAlive(detached.childPid, detached.childCommand)) {
      if (['running', 'queued', 'waiting'].includes(queueRecord(runId)?.state)) return keep(detached);
      throw new Error(`任务 ${runId} 的监督器仍在运行，但执行器尚未就绪或已退出，无法投递插话。`);
    }
    // 嵌套 fleet 的历史记录可能覆盖 finished/pid；真正监听此收件箱的是监督器的执行子进程。
    rec = { ...rec, ...detached, pid: detached.childPid, command: detached.childCommand, finished: false };
  }
  if (!rec) throw new Error(`找不到任务 ${runId} 的 pid.json`);
  if (rec.model?.startsWith('grok-cli:') && !rec.sessionId) throw new Error('Grok CLI 尚未提供 sessionId，暂不支持 fleet say；当前任务继续运行。');
  const codex = isCodexModel(rec.model);
  if (codex && !['codex-app-server', 'codex-exec'].includes(rec.backend) && !rec.threadId && !rec.sessionId) {
    throw new Error('Codex 任务不支持 fleet say（当前没有可续跑的会话）；改方向请用 fleet-go amend --restart。');
  }
  if (rec.finished || !isRecordedProcessAlive(rec.pid, rec.command)) {
    return keep(detached || rec);
  }
  const messageId = enqueue();
  return { runId, delivered: true, ...(messageId ? { messageId } : {}), mode: codex ? rec.backend === 'codex-app-server' && !rec.resumeBlocked ? 'steer' : 'resume' : undefined };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 先投递 stop 到收件箱;宽限期后若仍在,校验 pid 再 SIGTERM,再 5 秒 SIGKILL。
 * 共享同一个 pid 的其它未结束任务存在时不发信号(run-many 同进程),只靠 inbox + interrupt。
 */
export async function requestStop(spec, { grace = 60, sleepFn = sleep, cwd, guard, resolved } = {}) {
  const runId = resolved || resolveRunId(spec !== 'latest' ? resolveDetached(spec, cwd, { taskIds: true }) : spec, cwd);
  const detached = readState(runId);
  if (guard) return guard(detached || readPidRecord(runId), () => requestStop(runId, { grace, sleepFn, cwd, resolved:runId }));
  if (detached) return stopDetached(detached);
  const rec = readPidRecord(runId);
  if (!rec) throw new Error(`找不到任务 ${runId} 的 pid.json`);
  const graceSec = Number.isFinite(Number(grace)) ? Math.max(0, Number(grace)) : 60;

  appendInbox(runId, { type: 'stop', text: '', grace: graceSec });
  patchPidRecord(runId, { stopRequested: true });

  const deadline = Date.now() + graceSec * 1000;
  while (Date.now() < deadline) {
    const latest = readPidRecord(runId);
    if (!latest || latest.finished || !isRecordedProcessAlive(latest.pid, latest.command)) {
      const stoppedJobs = await stopJobsForRun(runId, { reason: 'parent-stopped' });
      return {
        runId,
        delivered: true,
        signaled: stoppedJobs.some(j => j.signaled),
        exited: stoppedJobs.every(j => j.exited),
        ...(stoppedJobs.length ? { stoppedJobs } : {}),
      };
    }
    await sleepFn(200);
  }

  const latest = readPidRecord(runId);
  if (!latest || latest.finished || !isRecordedProcessAlive(latest.pid, latest.command)) {
    const stoppedJobs = await stopJobsForRun(runId, { reason: 'parent-stopped' });
    return {
      runId,
      delivered: true,
      signaled: stoppedJobs.some(j => j.signaled),
      exited: stoppedJobs.every(j => j.exited),
      ...(stoppedJobs.length ? { stoppedJobs } : {}),
    };
  }

  const others = listAllPidRecords().filter(
    (r) => r.runId !== runId && !r.finished && r.pid === latest.pid && isRecordedProcessAlive(r.pid, r.command),
  );
  if (others.length > 0) {
    const stoppedJobs = await stopJobsForRun(runId, { reason: 'parent-stopped' });
    return {
      runId,
      delivered: true,
      signaled: stoppedJobs.some(j => j.signaled),
      exited: false,
      skippedSignal: `pid ${latest.pid} 还被其它任务占用(${others.map((r) => r.runId).join(', ')}),不发 SIGTERM`,
      ...(stoppedJobs.length ? { stoppedJobs } : {}),
    };
  }

  const check = assertSafeToSignal(latest);
  if (!check.ok) {
    const stoppedJobs = await stopJobsForRun(runId, { reason: 'parent-stopped' });
    return {
      runId,
      delivered: true,
      signaled: stoppedJobs.some(j => j.signaled),
      exited: false,
      skippedSignal: check.reason,
      ...(stoppedJobs.length ? { stoppedJobs } : {}),
    };
  }

  patchPidRecord(runId, { stopSignal: true });
  signalProcessTree(latest.pid, 'SIGTERM');
  await sleepFn(5000);
  if (isRecordedProcessAlive(latest.pid, latest.command)) {
    const again = assertSafeToSignal(readPidRecord(runId) ?? latest);
    if (again.ok) signalProcessTree(latest.pid, 'SIGKILL');
  }
  const stoppedJobs = await stopJobsForRun(runId, { reason: 'parent-stopped' });
  return {
    runId,
    delivered: true,
    signaled: true,
    exited: !isRecordedProcessAlive(latest.pid, latest.command) && stoppedJobs.every(j => j.exited),
    ...(stoppedJobs.length ? { stoppedJobs } : {}),
  };
}
