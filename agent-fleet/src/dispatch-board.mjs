import { readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runsDir } from './progress.mjs';
import { isRunStateFile } from './pid.mjs';
import { createPendingReader, records, repliedAskIds, requestLines } from './requests.mjs';
import { listArchiveDirs } from './runs-archive.mjs';
import { briefMetadata, json, runLine } from './run-line.mjs';
import { createEvidenceRedactor } from './redact-evidence.mjs';

const openStates = new Set(['starting', 'running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable']);
export const STALE_MS = 30 * 60000;
export const ATTENTION_MS = 15 * 60000;
export const LONG_MS = 3 * 3600000;
export const dispositionLabels = {
  'in-progress': '进行中', 'awaiting-reply': '待回复', 'awaiting-acceptance': '做完待验收',
  accepted: '已验收结单', archived: '已手动归档', superseded: '已被取代',
};

export function ownerName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(value) ? value : undefined;
}

export function taskOwner() {
  return [process.env.FLEET_SLOT_RUN_ID, process.env.FLEET_DETACHED_RUN_ID, process.env.FLEET_OWNER,
    process.env.FLEET_DISPATCH_SESSION, process.env.CLAUDE_CODE_SESSION_ID, process.env.CODEX_THREAD_ID].map(ownerName).find(owner => owner && owner !== 'unknown') || 'unknown';
}

export function boardStore(action, data = {}) {
  const script = fileURLToPath(new URL('./watch-store.py', import.meta.url));
  const result = spawnSync('python3', [script, '--serve'], {
    input: JSON.stringify([action, data]), encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  let reply;
  try { reply = JSON.parse(result.stdout); } catch { throw new Error('无法读取派单处置记录。'); }
  if (result.status !== 0) throw new Error(reply.error || '无法更新派单处置记录。');
  return reply;
}

function allRuns(archives) {
  const root = runsDir();
  const rows = new Map(records().map(run => [run.runId, { run, root }]));
  if (archives) {
    for (const dir of listArchiveDirs(root)) {
      let files;
      try { files = readdirSync(dir); } catch { continue; }
      for (const name of files) {
        if (!isRunStateFile(name) || rows.has(name.slice(0, -5))) continue;
        const run = json(join(dir, name));
        if (run?.detach && run.runId === name.slice(0, -5)) rows.set(run.runId, { run, root: dir });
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
    const asks = requestLines(join(root, run.runId + '.asks')).filter(ask => ask?.id && stamp(ask.at) !== null);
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

export function dispatchBoard({ owner, line, disposition, archives = true, now = Date.now(), trackOwner } = {}) {
  const book = boardStore('board-read', { actor: trackOwner });
  const grouped = new Map();
  for (const entry of allRuns(archives)) {
    const id = entry.run.taskId || entry.run.runId;
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(entry);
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
    const initialOwner = recordedOwner(first) || recordedOwner(run) || 'unknown';
    const assigned = ownership?.owner || initialOwner;
    if (owner !== undefined && assigned !== owner) continue;
    const close = Object.hasOwn(book.closed, id) ? book.closed[id] : null;
    const queue = openStates.has(run.status) ? json(join(root, run.runId + '.queue.json')) : null;
    let executionStatus = run.status === 'running' && openStates.has(queue?.state) ? queue.state : run.status;
    if (executionStatus === 'running' && stamp(run.heartbeatAt) !== null && now - stamp(run.heartbeatAt) >= 90000) executionStatus = 'abnormal';
    if (run.autoFallbackPending && run.autoFallback?.state !== 'finished' && run.autoFallback?.active) executionStatus = 'waiting';
    const executionFinished = Boolean(executionStatus && !openStates.has(executionStatus));
    const asks = askSnapshot(attempts, pending, replied);
    const last = asks[0];
    const remaining = asks.filter(ask => ask.runId === run.runId && ask.open && !ask.replied);
    const created = stamp(first.startedAt);
    const ended = close ? stamp(close.at) : null;
    const activity = latestActivity(run, root, queue, asks.map(item => item.ask));
    const state = close?.disposition || (executionFinished ? 'awaiting-acceptance' :
      remaining.length ? 'awaiting-reply' : 'in-progress');
    if (disposition !== undefined && state !== disposition) continue;
    const phase = close ? ended : executionFinished ? stamp(run.finishedAt) ?? activity :
      remaining.length ? stamp(remaining.at(-1).ask.at) : stamp(run.startedAt);
    const phaseMs = elapsed(ended ?? now, phase);
    const durationMs = elapsed(ended ?? now, created);
    const needsAction = state === 'awaiting-reply' || state === 'awaiting-acceptance';
    rows.push({
      id, runId: run.runId, briefPath: run.briefPath || null, name: clean(run.name || basename(run.briefPath || id, '.brief.md')),
      executor: clean(run.resolvedModel || run.model || 'unknown'), line: taskLine, owner: assigned, initialOwner, ownership, close,
      executionStatus: executionStatus || 'unknown', executionFinished, disposition: state,
      createdAt: iso(created), endedAt: iso(ended), durationMs, phaseAt: iso(phase), phaseMs,
      lastActivityAt: iso(activity), lastAsk: last ? { id: last.ask.id, runId: last.runId, at: last.ask.at, replied: last.replied, closed: last.closed } : null,
      unanswered: state === 'awaiting-reply' ? remaining.map(item => ({ ...item.open, ageMs: elapsed(now, stamp(item.ask.at)) })) : [],
      asks: asks.filter(item => !item.expired).map(item => ({ ...item.ask, runId: item.runId, text: clean(item.ask.text || ''), replied: item.replied })),
      recentAsk: last ? { ...last.ask, runId: last.runId, text: clean(last.ask.text || '') } : null,
      reportPath: run.reportPath || run.resultPath || null, ownerLastSeenAt: iso(stamp(book.presence[assigned]?.at)),
      ownerEnded: Boolean(book.presence[assigned]?.ended),
      overdue: needsAction && phaseMs >= ATTENTION_MS, stale: needsAction && phaseMs >= STALE_MS,
      long: durationMs !== null && durationMs >= LONG_MS, watchSeat: run.watchSeat || first.watchSeat || null,
    });
  }
  return rows;
}
