import { readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executorEnv } from './env.mjs';
import { runsDir } from './progress.mjs';
import { isRunStateFile } from './pid.mjs';
import { createPendingReader, records, repliedAskIds, requestLines } from './requests.mjs';
import { listArchiveDirs } from './runs-archive.mjs';
import { briefMetadata, json, runLine } from './run-line.mjs';
import { createEvidenceRedactor } from './redact-evidence.mjs';
import { channelInfoOfModel, formatModelWithChannel } from './executor-caps.mjs';

const automaticFailures = new Set(['abnormal', 'blocked', 'failed', 'stopped', 'unreachable']);
const openStates = new Set(['starting', 'running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable']);
export const urgentAsk = kind => ['challenge', 'decision', 'resource'].includes(kind);
export const STALE_MS = 30 * 60000;
export const ATTENTION_MS = 15 * 60000;
const WAKE_GRACE_MS = 10 * 60000;
export const LONG_MS = 3 * 3600000;
export const dispositionLabels = {
  'in-progress': '进行中', 'awaiting-reply': '待回复', 'awaiting-acceptance': '做完待验收', 'pending-claim': '待认领',
  accepted: '已验收结单', archived: '已手动归档', superseded: '已被取代',
};

export function ownerName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(value) ? value : undefined;
}

export function taskOwner() {
  return [process.env.FLEET_SLOT_RUN_ID, process.env.FLEET_DETACHED_RUN_ID, process.env.FLEET_OWNER,
    process.env.FLEET_DISPATCH_SESSION, process.env.CLAUDE_CODE_SESSION_ID, process.env.CODEX_THREAD_ID].map(ownerName).find(owner => owner && !['unknown', 'auto'].includes(owner)) || 'unknown';
}

export function boardStore(action, data = {}) {
  const script = fileURLToPath(new URL('./watch-store.py', import.meta.url));
  const result = spawnSync('python3', [script, '--serve'], {
    stdio: data.checkOutput ? ['pipe', 'pipe', 'pipe', 1] : undefined,
    env: executorEnv(), input: JSON.stringify([action, data]), encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  let reply;
  try { reply = JSON.parse(result.stdout); } catch { throw new Error('无法读取派单处置记录。'); }
  if (result.status !== 0) throw new Error(reply.error || '无法更新派单处置记录。');
  return reply;
}

function allRuns(archives, closedTasks) {
  const root = runsDir();
  const rows = new Map(records().map(run => [run.runId, { run, root, archived: false }]));
  if (archives || closedTasks.size) {
    for (const dir of listArchiveDirs(root)) {
      let files;
      try { files = readdirSync(dir); } catch { continue; }
      for (const name of files) {
        if (!isRunStateFile(name) || rows.has(name.slice(0, -5))) continue;
        const run = json(join(dir, name));
        if (run?.detach && run.runId === name.slice(0, -5) &&
            (archives || closedTasks.has(run.taskId || run.runId))) rows.set(run.runId, { run, root: dir, archived: true });
      }
    }
  }
  return [...rows.values()].filter(({ run }) => !run.dispatchRejected);
}

export function recordedOwner(run) {
  const known = [run.dispatchOwner, run.dispatchSession].map(ownerName).find(owner => owner && owner !== 'unknown');
  if (known) return known;
  const meta = briefMetadata(run);
  const command = run.dispatchCommand ?? meta?.dispatchCommand ?? meta?.dispatch_command;
  const fromCommand = typeof command === 'string'
    ? command.match(/(?:^|\s)FLEET_DISPATCH_SESSION=["']?([\w.@-]+)(?=['"\s]|$)/)?.[1] : undefined;
  return [meta?.dispatch_owner, meta?.dispatch_session, fromCommand]
    .map(ownerName).find(owner => owner && owner !== 'unknown');
}

function stamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const iso = value => value === null ? null : new Date(value).toISOString();
const elapsed = (now, since) => since === null ? null : Math.max(0, now - since);

function latestActivity(run, root, queue, asks) {
  let log = null;
  if (run.logPath) {
    try { log = statSync(join(root, basename(run.logPath))).mtimeMs; } catch { /* Archived without the log. */ }
  }
  const times = [run.lastActivityAt, run.heartbeatAt, run.finishedAt, run.startedAt, queue?.updatedAt, log, ...asks.map(ask => ask.at)]
    .map(stamp).filter(value => value !== null);
  return times.length ? Math.max(...times) : stamp(run.heartbeatAt);
}

function askSnapshot(attempts, pending, replied) {
  const rows = [];
  for (const { run, root } of attempts) {
    const asks = requestLines(join(root, run.runId + '.asks'))
      .concat(requestLines(join(root, run.runId + '.progress')))
      .filter(ask => ask?.id && stamp(ask.at) !== null);
    if (!asks.length) continue;
    const inbox = requestLines(join(root, run.runId + '.inbox'));
    const answered = new Set(inbox.filter(row => row.type === 'say').map(row => row.askId));
    const expired = new Map(requestLines(join(root, run.runId + '.asks-expired')).map(row => [row.id, row]));
    for (const id of replied.get(run.runId) || []) answered.add(id);
    const outstanding = new Map(pending(run.runId, root).map(ask => [ask.id, ask]));
    for (const ask of asks) rows.push({ ask, runId: run.runId, open: outstanding.get(ask.id), replied: answered.has(ask.id), expired: expired.has(ask.id), closed: expired.get(ask.id)?.status === 'closed' ? expired.get(ask.id) : null });
  }
  rows.sort((a, b) => stamp(b.ask.at) - stamp(a.ask.at));
  return rows;
}

export function dispatchBoard({ owner, line, disposition, archives = false, now = Date.now(), trackOwner, alerts, listener, activeFiles, includeListeners, withProject } = {}) {
  const mainWait = alerts && !process.env.FLEET_SLOT_RUN_ID && !process.env.FLEET_DETACHED_RUN_ID && !process.env.FLEET_PARENT_RUN_ID;
  const book = boardStore('board-read', { checkOutput: alerts ? true : undefined, actor: trackOwner, includeListeners, listening: listener ? { owner, pid: listener } : undefined, lookback: mainWait ? { owner, line } : undefined });
  for (const item of book.lookbacks || []) {
    alerts.set('alert:' + item.id, { event: 'alert', id: item.id, runId: item.id, name: item.run, summary: item.summary });
  }
  const triage = json(join(process.env.ALERT_TRIAGE_STATE_DIR || join(homedir(), '.agent-fleet', 'alerts'), 'triage-state.json'));
  const automatedRuns = new Set((Array.isArray(triage?.dispatches) ? triage.dispatches : [])
    .filter(item => item?.kind === 'task').map(item => item.runId));
  const projects = mainWait && triage?.project_notices?.length ? new Set() : null;
  const grouped = new Map();
  const lastDispatch = new Map();
  const finishedRuns = new Set();
  const closedTasks = new Set(Object.entries(book.closed)
    .filter(([, close]) => close.disposition === disposition).map(([id]) => id));
  for (const entry of allRuns(archives, closedTasks)) {
    if (activeFiles && openStates.has(entry.run.status)) activeFiles.add(entry.run.runId + '.json');
    const id = entry.run.taskId || entry.run.runId;
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(entry);
    entry.owner = recordedOwner(entry.run) || (automatedRuns.has(entry.run.runId) ? 'auto' : undefined);
    if (!entry.archived) {
      const created = stamp(entry.run.startedAt);
      if (created !== null) lastDispatch.set(entry.owner, Math.max(lastDispatch.get(entry.owner) ?? 0, created));
      if (entry.run.status && !openStates.has(entry.run.status) && !entry.run.autoFallbackPending) finishedRuns.add(entry.run.runId);
    }
  }
  const pending = createPendingReader();
  const replied = repliedAskIds();
  const clean = createEvidenceRedactor();
  const rows = [];
  for (const [id, attempts] of grouped) {
    attempts.sort((a, b) => (stamp(a.run.startedAt) ?? 0) - (stamp(b.run.startedAt) ?? 0) ||
      a.run.runId.localeCompare(b.run.runId));
    const first = attempts[0].run;
    const { run, root } = attempts.at(-1);
    const originalLine = runLine(first);
    const taskLine = originalLine === 'unknown' && first !== run ? runLine(run) : originalLine;
    if (line !== undefined && taskLine !== line) continue;
    const ownership = Object.hasOwn(book.ownership, id) ? book.ownership[id] : null;
    const initialOwner = attempts[0].owner || attempts.at(-1).owner || 'unknown';
    const assigned = ownership?.owner || initialOwner;
    if (owner !== undefined && assigned !== owner) continue;
    if (projects) {
      const path = dispatchProject(first) || dispatchProject(run);
      if (typeof path === 'string' && path.startsWith('/')) projects.add(path);
    }
    const close = Object.hasOwn(book.closed, id) ? book.closed[id] : null;
    const historical = !close && attempts.every(entry => entry.archived);
    if (disposition !== undefined && (close || historical) && (close?.disposition || 'archived') !== disposition) continue;
    const queue = openStates.has(run.status) ? json(join(root, run.runId + '.queue.json')) : null;
    let executionStatus = run.status === 'running' && openStates.has(queue?.state) ? queue.state : run.status;
    if (executionStatus === 'running' && stamp(run.heartbeatAt) !== null && now - stamp(run.heartbeatAt) >= 90000) executionStatus = 'abnormal';
    if (run.autoFallbackPending && run.autoFallback?.state !== 'finished' && run.autoFallback?.active) executionStatus = 'waiting';
    const executionFinished = Boolean(executionStatus && !openStates.has(executionStatus));
    const asks = askSnapshot(attempts, pending, replied);
    const last = asks.find(item => item.ask.kind !== 'progress');
    const progress = asks.find(item => item.ask.kind === 'progress')?.ask;
    const open = asks.filter(ask => ask.runId === run.runId && ask.open);
    const remaining = open.filter(ask => !ask.replied);
    const formatAsk = item => ({ ...item.open, ageMs: elapsed(now, stamp(item.ask.at)) });
    const created = stamp(first.startedAt);
    const activity = latestActivity(run, root, queue, asks.map(item => item.ask));
    const ended = close ? stamp(close.at) : historical ? (stamp(run.finishedAt) ?? activity ?? created) : null;
    const phaseState = close?.disposition || (historical ? 'archived' : executionFinished ? 'awaiting-acceptance' :
      remaining.length ? 'awaiting-reply' : 'in-progress');
    const phase = close || historical ? ended : executionFinished ? stamp(run.finishedAt) ?? activity :
      remaining.length ? stamp(remaining.at(-1).ask.at) : stamp(run.startedAt);
    const phaseMs = elapsed(ended ?? now, phase);
    const durationMs = elapsed(ended ?? now, created);
    const presence = Object.hasOwn(book.presence, assigned) ? book.presence[assigned] : null;
    const ownerRunFinished = finishedRuns.has(assigned);
    const ownerEnded = Boolean(presence?.ended) || ownerRunFinished;
    const lastSeen = Math.max(presence?.at ?? 0, lastDispatch.get(assigned) ?? 0);
    const needsAction = !close && !historical && (phaseState !== 'in-progress' || ownerEnded);
    const stale = needsAction && (phaseMs >= STALE_MS || ownerEnded);
    // A reminder is tied to the particular ask or execution result, so a
    // receipt from an earlier phase cannot make a different phase claimable.
    const attention = [phaseState, run.runId, iso(phase)].join(':');
    const notices = Object.hasOwn(book.notices, id) ? book.notices[id] : [];
    const notice = notices.find(item => item.owner === assigned && item.phase === attention);
    let claimableSince = null;
    let claimReason = null;
    if (!close && !historical && assigned === 'auto') {
      if (automaticFailures.has(executionStatus)) {
        claimableSince = stamp(run.finishedAt) ?? activity ?? created;
        claimReason = '自动派单执行受阻或失败';
      } else if (stale) {
        claimableSince = phase + STALE_MS;
        claimReason = '自动派单需要会话处理';
      }
    } else if (stale && notice && now - notice.at >= WAKE_GRACE_MS &&
        (ownerEnded || (!notice.acked_by && lastSeen < notice.at && now - lastSeen >= STALE_MS))) {
      claimableSince = Math.max(notice.at + WAKE_GRACE_MS, ownerEnded ? 0 : lastSeen + STALE_MS);
      claimReason = '原归属会话失联';
    }
    const state = claimReason ? 'pending-claim' : phaseState;
    if (disposition !== undefined && state !== disposition) continue;
    const phaseAt = claimReason ? claimableSince ?? phase : phase;
    const ch = channelInfoOfModel(run.route || run.model, run.resolvedModel);
    const executorDisplay = ch.channel
      ? formatModelWithChannel(clean(run.route || run.model || run.resolvedModel || 'unknown'), clean(run.resolvedModel || ''))
      : clean(run.resolvedModel || run.model || 'unknown');
    rows.push({
      ...(withProject && { project: dispatchProject(first) || dispatchProject(run) }),
      id, runId: run.runId, briefPath: run.briefPath || null, name: clean(run.name || basename(run.briefPath || id, '.brief.md')),
      executor: executorDisplay, channel: ch.channel, channelLabel: ch.channelLabel, line: taskLine, owner: assigned, initialOwner, ownership, close, claimReason, attention,
      executionStatus: executionStatus || 'unknown', executionFinished, disposition: state, historical,
      createdAt: iso(created), finishedAt: executionFinished ? iso(stamp(run.finishedAt) ?? activity) : null, endedAt: iso(ended), durationMs, phaseAt: iso(phaseAt), phaseMs: elapsed(ended ?? now, phaseAt),
      lastActivityAt: iso(activity), lastAsk: last ? { id: last.ask.id, runId: last.runId, at: last.ask.at, replied: last.replied, closed: last.closed } : null,
      ...(progress && { lastProgress: { at: progress.at, text: clean(progress.text || '') } }),
      ...(book.listeners && !['auto', 'unknown'].includes(assigned) && !book.listeners.includes(assigned) &&
        now - lastSeen >= 180000 && phaseState === 'awaiting-reply' && remaining.some(item => urgentAsk(item.ask.kind)) &&
        { listenerMissing: true }),
      unanswered: phaseState === 'awaiting-reply' ? remaining.map(formatAsk) : [],
      asks: asks.filter(item => !item.expired && item.ask.kind !== 'progress').map(item => ({ ...item.ask, runId: item.runId, text: clean(item.ask.text || ''), replied: item.replied })),
      awaitingResume: !close && !historical && !executionFinished ? open.filter(item => item.replied).map(formatAsk) : [],
      reportPath: run.reportPath || run.resultPath || null, ownerLastSeenAt: lastSeen ? iso(lastSeen) : null, ownerEnded, ownerRunFinished, lastDispatchAt: lastDispatch.get(assigned) || 0,
      overdue: Boolean(claimReason) || (needsAction && phaseMs >= ATTENTION_MS), stale,
      long: durationMs !== null && durationMs >= LONG_MS, watchSeat: run.watchSeat || first.watchSeat || null,
    });
  }
  if (alerts && owner) {
    const plans = json(join(homedir(), '.agent-fleet', 'flow', 'plans.json'));
    for (const group of Object.values(plans?.lines || {})) {
      if (group.owner !== owner) continue;
      for (const task of Object.values(group.tasks)) {
        for (const [id, summary] of Object.entries(task.notices || {})) {
          alerts.set('flow:' + id, { event: 'flow', id, runId: id, owner, line: task.line, name: task.plan.name, summary: clean(summary) });
        }
      }
    }
  }
  if (projects?.size) addProjectAlerts(alerts, projects, triage.project_notices);
  return rows;
}

// records() retains unchanged run objects across scans. Read each brief only once.
const projectByRun = new WeakMap();
function dispatchProject(run) {
  if (!projectByRun.has(run)) projectByRun.set(run, run.project || briefMetadata(run)?.project);
  return projectByRun.get(run);
}

function addProjectAlerts(candidates, projects, notices) {
  if (!Array.isArray(notices)) return;
  const paths = [...projects].filter(path => {
    const products = json(join(path, '.agent-fleet/project.json'))?.alerts?.products;
    return Array.isArray(products) && notices.some(item => products.includes(item?.product));
  });
  if (!paths.length) return;
  try {
    for (const item of boardStore('project-candidates', { paths, notices })) {
      candidates.set('alert:' + item.id, { event: 'alert', id: item.id, runId: item.id, name: item.run, summary: item.summary });
    }
  } catch (error) {
    process.stderr.write('项目告警通知不可用：' + error.message + '\n');
  }
}
