// Archive settled runs, jobs, and acknowledged/stale deferred-mail out of the
// hot runs/ directory without deleting anything. Every move is recorded in a
// JSONL manifest that can be restored atomically.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runsDir } from './progress.mjs';

const isRunStateFile = name => name.endsWith('.json') && name.indexOf('.') === name.length - 5;

const CORRUPT = Symbol('corrupt');
const LIVE_STATUSES = new Set(['running', 'queued', 'parked', 'waiting', 'abnormal']);
const JOB_ACTIVE_STATUSES = new Set(['running', 'queued', 'parked', 'waiting', 'starting', 'pending']);
const KEEP_ROOT_NAMES = new Set(['deferred-mail', 'codex-quota.json', 'land']);

export const DEFAULT_ARCHIVE_OPTIONS = Object.freeze({
  jobMaxAgeMs: 24 * 3600_000,
  runMaxAgeMs: 48 * 3600_000,
  staleMailMaxAgeMs: 24 * 3600_000,
  recentGraceMs: 5 * 60_000,
  minTerminalAgeMs: 3600_000, // Even under high watermark, never archive runs finished < 1h ago
  maxRunsEntries: 2000,       // Target <= 2000 (well under 3000 ceiling)
  maxDeferredMailEntries: 400, // Target <= 400 (well under 500 ceiling)
});

function readJsonSafe(path) {
  try {
    const val = JSON.parse(readFileSync(path, 'utf8'));
    return val && typeof val === 'object' ? val : CORRUPT;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return CORRUPT; // corrupt/unreadable: callers treat cautiously
  }
}

function lstatSafe(path) {
  try { return lstatSync(path); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

/** Snapshot live processes once: Map<pid, command>, active yield --job IDs, and referenced run IDs. */
export function snapshotLiveProcesses() {
  const commands = new Map();
  const liveJobIds = new Set();
  const liveRunRefs = new Set();
  let out = '';
  try {
    out = execFileSync('ps', ['-axww', '-o', 'pid=,command='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    out = typeof err.stdout === 'string' ? err.stdout : '';
  }
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*?)\s*$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    const cmd = m[2];
    commands.set(pid, cmd);
    if (cmd.includes('yield.mjs') && cmd.includes('--job')) {
      const jm = cmd.match(/--job\s+([\w.-]+)/);
      if (jm) liveJobIds.add(jm[1]);
    }
    if (cmd.includes('agent-fleet') && !cmd.includes('/fleet-runs-archive.mjs')) {
      for (const rm of cmd.matchAll(/\b(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-detach-[a-f0-9]+|timer-[a-f0-9]{64}|attach-[\w-]+)\b/g)) {
        // A parent shell can include the entire archive command in its argv.
        // Treat its target as an archive argument, while preserving other live references.
        const before = cmd.slice(0, rm.index);
        if (/\barchive-runs\b[^;&|]*\s--run(?:=|\s+)["']?$/.test(before)) continue;
        liveRunRefs.add(rm[1]);
      }
    }
  }
  return { commands, liveJobIds, liveRunRefs };
}

function isProcessAliveFromSnapshot(pid, expectedCommand, procSnapshot) {
  const n = Number(pid);
  if (!pid || !Number.isInteger(n) || n <= 0) return false;
  const cur = procSnapshot.commands.get(n);
  if (!cur) return false;
  if (!expectedCommand) return cur.includes('agent-fleet');
  return cur === expectedCommand;
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim()) {
    const ts = Date.parse(value);
    if (Number.isFinite(ts)) return ts;
  }
  return null;
}

function dateStamp(now = Date.now()) {
  const d = new Date(now);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function archiveParentDir(root = runsDir()) {
  return dirname(resolve(root));
}

export function defaultArchiveDir(root = runsDir(), now = Date.now()) {
  return join(archiveParentDir(root), `runs-archive-${dateStamp(now)}`);
}

// Lightweight cache for archive directory listings during read-through lookups.
let cachedArchiveList = { parent: null, at: 0, dirs: [] };

export function invalidateArchiveCache() {
  cachedArchiveList = { parent: null, at: 0, dirs: [] };
}

export function listArchiveDirs(root = runsDir(), { fresh = false } = {}) {
  const parent = archiveParentDir(root);
  const now = Date.now();
  if (!fresh && cachedArchiveList.parent === parent && now - cachedArchiveList.at < 5000) {
    return cachedArchiveList.dirs;
  }
  let dirs = [];
  try {
    dirs = readdirSync(parent, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.startsWith('runs-archive-'))
      .map(d => join(parent, d.name))
      .sort()
      .reverse(); // Newest date first
  } catch { dirs = []; }
  cachedArchiveList = { parent, at: now, dirs };
  return dirs;
}

/** Find a relative path (e.g. '<runId>.json' or 'deferred-mail/<id>.ack') in runs-archive-*. */
export function findArchivedFile(relPath, root = runsDir()) {
  if (!relPath || relPath.includes('..')) return null;
  for (const dir of listArchiveDirs(root)) {
    const candidate = join(dir, relPath);
    if (lstatSafe(candidate)) return candidate;
  }
  return null;
}

/** Read and parse an archived JSON file by relative path, or null if absent/invalid. */
export function readArchivedJson(relPath, root = runsDir()) {
  const found = findArchivedFile(relPath, root);
  if (!found) return null;
  try {
    const val = JSON.parse(readFileSync(found, 'utf8'));
    return val && typeof val === 'object' ? val : null;
  } catch {
    return null;
  }
}

function uniqueDestPath(dst) {
  if (!lstatSafe(dst)) return dst;
  return `${dst}.dup-${process.pid}-${randomUUID().slice(0, 8)}`;
}

function moveEntry(srcPath, dstPath, { dryRun, renameImpl = renameSync }) {
  const finalDst = uniqueDestPath(dstPath);
  if (!dryRun) {
    mkdirSync(dirname(finalDst), { recursive: true, mode: 0o700 });
    renameImpl(srcPath, finalDst);
  }
  return finalDst;
}

function extractRunBase(name) {
  if (name.endsWith('.job.json') || name.endsWith('.job.log')) return null;
  const dot = name.indexOf('.');
  if (dot <= 0) return null;
  return name.slice(0, dot);
}

/**
 * Move a single acknowledged deferred-mail item out of hot runs/deferred-mail/
 * into runs-archive-YYYY-MM-DD/deferred-mail/ and append to a restorable manifest.
 */
export function archiveDeferredMailItem(id, { root = runsDir(), archiveDir = null, now = Date.now(), reason = 'acknowledged-immediate' } = {}) {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const runsRoot = resolve(root);
  const deferredDir = join(runsRoot, 'deferred-mail');
  const exts = ['json', 'claim', 'ack', 'wait'].filter(ext => lstatSafe(join(deferredDir, `${id}.${ext}`)));
  if (!exts.length) return null;
  const targetArchiveDir = resolve(archiveDir || defaultArchiveDir(runsRoot, now));
  const manifestPath = join(targetArchiveDir, `manifest-ack-${dateStamp(now)}.jsonl`);
  mkdirSync(join(targetArchiveDir, 'deferred-mail'), { recursive: true, mode: 0o700 });
  const lines = [];
  for (const ext of exts) {
    const rel = join('deferred-mail', `${id}.${ext}`);
    const src = join(runsRoot, rel);
    if (!lstatSafe(src)) continue;
    try {
      const dst = moveEntry(src, join(targetArchiveDir, rel), { dryRun: false });
      lines.push(JSON.stringify({
        type: 'move', kind: 'deferred-mail', id, reason,
        src: rel, dst: dst.slice(targetArchiveDir.length + 1), at: new Date(now).toISOString(),
      }));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  if (!lines.length) return null;
  if (!lstatSafe(manifestPath)) {
    const header = JSON.stringify({
      type: 'header', version: 1, runsDir: runsRoot, archiveDir: targetArchiveDir,
      createdAt: new Date(now).toISOString(), streaming: true,
    });
    try { writeFileSync(manifestPath, `${header}\n`, { mode: 0o600, flag: 'wx' }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  appendFileSync(manifestPath, `${lines.join('\n')}\n`, { mode: 0o600 });
  invalidateArchiveCache();
  return { id, moved: lines.length, archiveDir: targetArchiveDir, manifestPath };
}

/**
 * Archive old terminal runs, old terminal jobs, and acknowledged/stale deferred-mail.
 * Never deletes source files; records every move in a JSONL manifest for restore.
 */
export function archiveRuns({
  root = runsDir(),
  archiveDir = null,
  runId = null,
  now = Date.now(),
  dryRun = false,
  procSnapshot = null,
  readDispatchBook = null,
  jobMaxAgeMs = DEFAULT_ARCHIVE_OPTIONS.jobMaxAgeMs,
  runMaxAgeMs = DEFAULT_ARCHIVE_OPTIONS.runMaxAgeMs,
  staleMailMaxAgeMs = DEFAULT_ARCHIVE_OPTIONS.staleMailMaxAgeMs,
  recentGraceMs = DEFAULT_ARCHIVE_OPTIONS.recentGraceMs,
  minTerminalAgeMs = DEFAULT_ARCHIVE_OPTIONS.minTerminalAgeMs,
  maxRunsEntries = DEFAULT_ARCHIVE_OPTIONS.maxRunsEntries,
  maxDeferredMailEntries = DEFAULT_ARCHIVE_OPTIONS.maxDeferredMailEntries,
  renameImpl = renameSync,
} = {}) {
  const runsRoot = resolve(root);
  if (runId !== null && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)) throw new Error('需要完整 runId');
  if (runId && !existsSync(runsRoot)) throw new Error('找不到该 runId');
  if (!existsSync(runsRoot)) {
    return {
      runsDir: runsRoot, archiveDir: null, manifestPath: null, dryRun,
      before: { runsEntries: 0, deferredMailEntries: 0 },
      after: { runsEntries: 0, deferredMailEntries: 0 },
      moved: { runs: 0, runFiles: 0, jobs: 0, jobFiles: 0, deferredMail: 0, deferredMailFiles: 0, orphans: 0, totalEntries: 0 },
      protected: { liveRuns: 0, referencedRuns: 0, protectedJobs: 0, retainedAckedAsks: 0 },
    };
  }

  const targetArchiveDir = resolve(archiveDir || defaultArchiveDir(runsRoot, now));
  const procs = procSnapshot || snapshotLiveProcesses();
  const liveRunRefs = procs.liveRunRefs || new Set();
  const topNames = readdirSync(runsRoot);
  const deferredDir = join(runsRoot, 'deferred-mail');
  const deferredNames = existsSync(deferredDir) ? readdirSync(deferredDir) : [];

  const beforeRunsCount = topNames.length;
  const beforeDeferredCount = deferredNames.length;

  // 1. Group top-level files by runId or jobId, and collect active/protected sets.
  const runFiles = new Map(); // runId -> string[]
  const jobFiles = new Map(); // jobId -> string[]
  const stateByRun = new Map(); // runId -> parsed .json | null | CORRUPT
  const queueByRun = new Map(); // runId -> parsed .queue.json | null | CORRUPT
  const pidByRun = new Map();   // runId -> parsed .pid.json | null | CORRUPT
  const runsByName = new Map(); // name -> Set<runId>
  const runsByTaskId = new Map(); // taskId -> Set<runId>
  const otherFiles = [];        // non-run, non-job top-level names

  const indexName = (name, rid) => {
    if (typeof name !== 'string' || !name) return;
    if (!runsByName.has(name)) runsByName.set(name, new Set());
    runsByName.get(name).add(rid);
  };
  const indexTask = (tid, rid) => {
    if (typeof tid !== 'string' || !tid) return;
    if (!runsByTaskId.has(tid)) runsByTaskId.set(tid, new Set());
    runsByTaskId.get(tid).add(rid);
  };

  for (const name of topNames) {
    if (name.startsWith('.') || KEEP_ROOT_NAMES.has(name)) continue;
    if (name.endsWith('.job.json')) {
      const jid = name.slice(0, -'.job.json'.length);
      if (!jobFiles.has(jid)) jobFiles.set(jid, []);
      jobFiles.get(jid).push(name);
      continue;
    }
    if (name.endsWith('.job.log')) {
      const jid = name.slice(0, -'.job.log'.length);
      if (!jobFiles.has(jid)) jobFiles.set(jid, []);
      jobFiles.get(jid).push(name);
      continue;
    }
    const base = extractRunBase(name);
    if (base) {
      if (!runFiles.has(base)) runFiles.set(base, []);
      runFiles.get(base).push(name);
      if (isRunStateFile(name)) {
        const parsed = readJsonSafe(join(runsRoot, name));
        stateByRun.set(base, parsed);
        if (parsed && parsed !== CORRUPT) {
          indexName(parsed.name, base);
          indexTask(parsed.taskId, base);
        }
      } else if (name === `${base}.queue.json`) {
        const parsed = readJsonSafe(join(runsRoot, name));
        queueByRun.set(base, parsed);
        if (parsed && parsed !== CORRUPT) {
          indexName(parsed.name, base);
          indexTask(parsed.taskId, base);
        }
      } else if (name === `${base}.pid.json`) {
        const parsed = readJsonSafe(join(runsRoot, name));
        pidByRun.set(base, parsed);
        if (parsed && parsed !== CORRUPT) {
          indexName(parsed.name, base);
          indexTask(parsed.taskId, base);
        }
      }
    } else {
      otherFiles.push(name);
    }
  }

  // 2. Identify live runs, live taskIds, and transitively referenced runs/jobs.
  const liveRunIds = new Set();
  const liveTaskIds = new Set();
  const protectedRunIds = new Set();
  const protectedJobIds = new Set(procs.liveJobIds || []);

  for (const [rid, files] of runFiles) {
    const st = stateByRun.get(rid) ?? null;
    const q = queueByRun.get(rid) ?? null;
    const p = pidByRun.get(rid) ?? null;

    // Corrupt/unreadable metadata: conservatively protect (and still scan live refs if known).
    const hasCorrupt = st === CORRUPT || q === CORRUPT || p === CORRUPT;
    if (hasCorrupt) protectedRunIds.add(rid);

    const stObj = st && st !== CORRUPT ? st : null;
    const qObj = q && q !== CORRUPT ? q : null;
    const pObj = p && p !== CORRUPT ? p : null;

    let isLive = liveRunRefs.has(rid);
    if (stObj) {
      if (LIVE_STATUSES.has(stObj.status)) isLive = true;
      if (isProcessAliveFromSnapshot(stObj.pid, stObj.command, procs)) isLive = true;
      if (isProcessAliveFromSnapshot(stObj.childPid, stObj.childCommand, procs)) isLive = true;
      if (stObj.autoFallbackPending && isProcessAliveFromSnapshot(stObj.autoFallbackPid, null, procs)) isLive = true;
    }
    if (qObj) {
      if (LIVE_STATUSES.has(qObj.state) && isProcessAliveFromSnapshot(qObj.pid, qObj.command, procs)) isLive = true;
      if (!stObj && LIVE_STATUSES.has(qObj.state)) {
        const qStat = lstatSafe(join(runsRoot, `${rid}.queue.json`));
        if (qStat && now - qStat.mtimeMs < Math.max(recentGraceMs, minTerminalAgeMs)) isLive = true;
      }
    }
    if (pObj && !pObj.finished && isProcessAliveFromSnapshot(pObj.pid, pObj.command, procs)) {
      isLive = true;
    }

    if (isLive) {
      liveRunIds.add(rid);
      protectedRunIds.add(rid);
      if (stObj?.taskId) liveTaskIds.add(stObj.taskId);
      if (qObj?.taskId) liveTaskIds.add(qObj.taskId);
      if (pObj?.taskId) liveTaskIds.add(pObj.taskId);
    }

    // Protect any run whose files were touched within recentGraceMs.
    if (!protectedRunIds.has(rid) && rid !== runId) {
      for (const f of files) {
        const fsStat = lstatSafe(join(runsRoot, f));
        if (fsStat && now - fsStat.mtimeMs < recentGraceMs) {
          protectedRunIds.add(rid);
          break;
        }
      }
    }
  }

  // Transitive reference discovery from live runs (.yield, .adopted.json, resumedFrom,
  // parentRunId, successorRunId, autoFallbackFrom, childRunId, forTaskId, queue after).
  const refQueue = [...liveRunIds];
  const expanded = new Set();
  const enqueueSpec = (spec) => {
    if (typeof spec !== 'string' || !spec) return;
    if (runFiles.has(spec) && !expanded.has(spec)) refQueue.push(spec);
    const byName = runsByName.get(spec);
    if (byName) {
      for (const candidate of byName) {
        if (!expanded.has(candidate)) refQueue.push(candidate);
      }
    }
  };
  while (refQueue.length) {
    const rid = refQueue.pop();
    if (!rid || expanded.has(rid)) continue;
    expanded.add(rid);
    protectedRunIds.add(rid);

    const st = stateByRun.get(rid);
    if (st && st !== CORRUPT) {
      for (const rel of [st.resumedFrom, st.parentRunId, st.successorRunId, st.autoFallbackFrom, st.childRunId]) {
        if (typeof rel === 'string' && rel && !expanded.has(rel)) refQueue.push(rel);
      }
      if (st.forTaskId) {
        for (const candidate of runsByTaskId.get(st.forTaskId) || []) {
          if (!expanded.has(candidate)) refQueue.push(candidate);
        }
      }
    }
    const q = queueByRun.get(rid);
    if (q && q !== CORRUPT && q.after) {
      enqueueSpec(q.after);
    }
    const yieldPath = join(runsRoot, `${rid}.yield`);
    if (lstatSafe(yieldPath)) {
      try {
        const text = readFileSync(yieldPath, 'utf8');
        for (const m of text.matchAll(/job:([\w.-]+)/g)) protectedJobIds.add(m[1]);
        for (const m of text.matchAll(/(?:compat-)?run:([\w.-]+)/g)) enqueueSpec(m[1]);
      } catch { /* ignore */ }
    }
    const adoptedPath = join(runsRoot, `${rid}.adopted.json`);
    if (lstatSafe(adoptedPath)) {
      const adopted = readJsonSafe(adoptedPath);
      if (adopted && adopted !== CORRUPT && Array.isArray(adopted.runs)) {
        for (const oldId of adopted.runs) {
          if (typeof oldId === 'string' && oldId && !expanded.has(oldId)) refQueue.push(oldId);
        }
      }
    }
  }

  // Also protect jobs whose wrapper process is alive or status is still active & recent.
  const jobCandidates = []; // { jid, files, newestMtime, terminal }
  for (const [jid, files] of jobFiles) {
    if (runId) break;
    if (protectedJobIds.has(jid)) continue;
    let newestMtime = 0;
    for (const f of files) {
      const st = lstatSafe(join(runsRoot, f));
      if (st && st.mtimeMs > newestMtime) newestMtime = st.mtimeMs;
    }
    if (now - newestMtime < recentGraceMs) {
      protectedJobIds.add(jid);
      continue;
    }
    const jobJsonPath = join(runsRoot, `${jid}.job.json`);
    const rec = lstatSafe(jobJsonPath) ? readJsonSafe(jobJsonPath) : null;
    if (rec === CORRUPT) {
      protectedJobIds.add(jid);
      continue;
    }
    if (rec) {
      const rawStatus = String(rec.status ?? rec.state ?? '').trim().toLowerCase();
      const pidAlive = Number.isInteger(rec.pid) && rec.pid > 0 && procs.commands.has(rec.pid) &&
        String(procs.commands.get(rec.pid)).includes('--job') &&
        String(procs.commands.get(rec.pid)).includes(jid);
      if (pidAlive) {
        protectedJobIds.add(jid);
        continue;
      }
      const isActiveStatus = JOB_ACTIVE_STATUSES.has(rawStatus);
      // An active-status job without a live wrapper still shouldn't be archived until older than jobMaxAgeMs.
      if (isActiveStatus && now - newestMtime < jobMaxAgeMs) {
        protectedJobIds.add(jid);
        continue;
      }
      jobCandidates.push({ jid, files, newestMtime, terminal: !isActiveStatus });
    } else {
      // Orphan .job.log without .job.json
      jobCandidates.push({ jid, files, newestMtime, terminal: true });
    }
  }

  // 3. Classify terminal runs eligible for archiving.
  const runCandidates = []; // { rid, files, finishedMs, newestMtime, hasStateJson }
  let dispatchBook;
  for (const [rid, files] of runFiles) {
    if ((runId && rid !== runId) || protectedRunIds.has(rid)) continue;
    const st = stateByRun.get(rid);
    const q = queueByRun.get(rid);
    const p = pidByRun.get(rid);
    const stObj = st && st !== CORRUPT ? st : null;
    const qObj = q && q !== CORRUPT ? q : null;
    const pObj = p && p !== CORRUPT ? p : null;
    if (runId && (stObj?.runId !== runId || !['done', 'failed', 'stopped', 'blocked'].includes(stObj.status) ||
        (stObj.autoFallbackPending && stObj.autoFallback?.state !== 'finished' && stObj.autoFallback?.active))) continue;
    if (stObj?.detach) {
      dispatchBook ??= readDispatchBook?.() ?? { closed: {}, ownership: {} };
      const task = stObj.taskId || rid;
      if (!Object.hasOwn(dispatchBook.closed, task) &&
          (stObj.dispatchBoardTracked || Object.hasOwn(dispatchBook.ownership, task))) {
        if (runId) throw new Error('派单仍待处置。请先用 fleet close 登记结单，再归档运行文件。');
        continue;
      }
    }
    let newestMtime = 0;
    for (const f of files) {
      const fsStat = lstatSafe(join(runsRoot, f));
      if (fsStat && fsStat.mtimeMs > newestMtime) newestMtime = fsStat.mtimeMs;
    }
    const finishedMs = parseTimestamp(stObj?.finishedAt) ?? parseTimestamp(qObj?.finishedAt) ?? parseTimestamp(pObj?.finishedAt) ?? newestMtime;
    runCandidates.push({ rid, files, finishedMs, newestMtime, hasStateJson: Boolean(stObj) });
  }

  if (runId && !runCandidates.length) {
    if (findArchivedFile(runId + '.json', runsRoot) && !runFiles.has(runId)) {
      return { runId, alreadyArchived: true, dryRun };
    }
    throw new Error('找不到该 runId，或运行仍活跃、被引用或尚未确认终态。');
  }

  // Sort oldest first so watermark pressure always archives oldest settled items first.
  jobCandidates.sort((a, b) => a.newestMtime - b.newestMtime);
  runCandidates.sort((a, b) => a.finishedMs - b.finishedMs);

  const selectedJobs = new Set();
  const selectedRuns = new Set();
  const selectedOrphans = [];
  let projectedRunsCount = beforeRunsCount;

  // Pass A: age-based defaults (jobs >= jobMaxAgeMs, runs >= runMaxAgeMs, orphans >= runMaxAgeMs).
  for (const job of jobCandidates) {
    if (now - job.newestMtime >= jobMaxAgeMs) {
      selectedJobs.add(job);
      projectedRunsCount -= job.files.length;
    }
  }
  for (const run of runCandidates) {
    if (runId || now - run.finishedMs >= runMaxAgeMs) {
      selectedRuns.add(run);
      projectedRunsCount -= run.files.length;
    }
  }
  for (const name of (runId ? [] : otherFiles)) {
    const fsStat = lstatSafe(join(runsRoot, name));
    if (!fsStat || fsStat.isDirectory()) continue;
    if (now - fsStat.mtimeMs >= runMaxAgeMs) {
      selectedOrphans.push(name);
      projectedRunsCount -= 1;
    }
  }

  // Pass B: high-watermark relief if top-level runs/ still exceeds maxRunsEntries.
  // First archive remaining settled jobs older than minTerminalAgeMs (oldest first),
  // then remaining settled runs older than minTerminalAgeMs (oldest first).
  if (projectedRunsCount > maxRunsEntries) {
    for (const job of jobCandidates) {
      if (projectedRunsCount <= maxRunsEntries) break;
      if (selectedJobs.has(job)) continue;
      if (job.terminal && now - job.newestMtime >= minTerminalAgeMs) {
        selectedJobs.add(job);
        projectedRunsCount -= job.files.length;
      }
    }
  }
  if (projectedRunsCount > maxRunsEntries) {
    for (const run of runCandidates) {
      if (projectedRunsCount <= maxRunsEntries) break;
      if (selectedRuns.has(run)) continue;
      if (now - run.finishedMs >= minTerminalAgeMs && now - run.newestMtime >= minTerminalAgeMs) {
        selectedRuns.add(run);
        projectedRunsCount -= run.files.length;
      }
    }
  }

  // Determine which runs will STILL have an unarchived .asks file in runs/ after run archiving,
  // so legacy versions checking pendingFor() don't lose ack receipts for those runs.
  const archivedRunSet = new Set([...selectedRuns].map(r => r.rid));
  const remainingAskRunIds = new Set();
  for (const [rid, files] of runFiles) {
    if (archivedRunSet.has(rid)) continue;
    if (files.includes(`${rid}.asks`)) remainingAskRunIds.add(rid);
  }

  // 4. Plan deferred-mail archiving.
  const mailById = new Map();
  for (const name of (runId ? [] : deferredNames)) {
    if (name.startsWith('.')) continue;
    const m = name.match(/^([a-f0-9]{64})\.(json|claim|ack|wait)$/);
    if (!m) continue;
    const [, id, ext] = m;
    if (!mailById.has(id)) mailById.set(id, []);
    mailById.get(id).push(ext);
  }

  const selectedMail = []; // { id, exts, reason, mtime }
  const extraMailCandidates = []; // non-live recent unacked, only if watermark needs relief
  let retainedAckedAsks = 0;

  for (const [id, exts] of mailById) {
    const jsonPath = join(deferredDir, `${id}.json`);
    const hasJson = exts.includes('json');
    const hasAck = exts.includes('ack');
    let newestMtime = -1;
    for (const ext of exts) {
      const extStat = lstatSafe(join(deferredDir, `${id}.${ext}`));
      if (extStat && extStat.mtimeMs > newestMtime) newestMtime = extStat.mtimeMs;
    }
    if (newestMtime < 0) continue;
    if (now - newestMtime < recentGraceMs) continue;

    if (!hasJson) {
      // Orphan .claim/.ack/.wait without .json older than recentGraceMs
      selectedMail.push({ id, exts, reason: 'orphan-mail-marker', mtime: newestMtime });
      continue;
    }

    const row = readJsonSafe(jsonPath);
    if (row === CORRUPT || row === null) continue; // corrupt: keep for operator inspection

    const rid = row.runId;
    const ownerId = row.askOwnerId || rid;
    const tid = row.taskId;
    const isLiveRef = liveRunIds.has(rid) || liveRunIds.has(ownerId) ||
      (tid && liveTaskIds.has(tid)) || protectedRunIds.has(rid) || protectedRunIds.has(ownerId);

    if (hasAck) {
      // If this ack closes an ask whose .asks file remains in hot runs/, keep it for legacy readers.
      if (row.askId && (remainingAskRunIds.has(rid) || remainingAskRunIds.has(ownerId))) {
        retainedAckedAsks++;
        continue;
      }
      selectedMail.push({ id, exts, reason: 'acknowledged', mtime: newestMtime });
      continue;
    }

    if (isLiveRef) continue; // Never archive unacknowledged mail belonging to a live/protected run or task

    if (now - newestMtime >= staleMailMaxAgeMs) {
      selectedMail.push({ id, exts, reason: 'stale-nonlive-unacked', mtime: newestMtime });
    } else if (now - newestMtime >= minTerminalAgeMs) {
      extraMailCandidates.push({ id, exts, reason: 'watermark-nonlive-unacked', mtime: newestMtime });
    }
  }

  let projectedDeferredCount = beforeDeferredCount - selectedMail.reduce((s, m) => s + m.exts.length, 0);
  if (projectedDeferredCount > maxDeferredMailEntries) {
    extraMailCandidates.sort((a, b) => a.mtime - b.mtime);
    for (const item of extraMailCandidates) {
      if (projectedDeferredCount <= maxDeferredMailEntries) break;
      selectedMail.push(item);
      projectedDeferredCount -= item.exts.length;
    }
  }

  // 5. Execute moves and write restore manifest.
  const manifestLines = [];
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const manifestPath = join(targetArchiveDir, `manifest-${stamp}-${randomUUID().slice(0, 8)}.jsonl`);
  const moved = {
    runs: 0, runFiles: 0,
    jobs: 0, jobFiles: 0,
    deferredMail: 0, deferredMailFiles: 0,
    orphans: 0, totalEntries: 0,
  };

  const recordMove = (entry) => {
    manifestLines.push(JSON.stringify(entry));
    moved.totalEntries++;
  };

  const tryMoveEntry = (src, dst) => {
    try {
      return moveEntry(src, dst, { dryRun, renameImpl });
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  };

  let writtenManifest = null;
  try {
    // Move deferred-mail first (instant relief for all running legacy runners).
    for (const item of selectedMail) {
      // Move .json first so concurrent scanners won't see half-removed markers.
      const ordered = [...item.exts].sort((a, b) => (a === 'json' ? -1 : b === 'json' ? 1 : a.localeCompare(b)));
      let anyMoved = false;
      for (const ext of ordered) {
        const rel = join('deferred-mail', `${item.id}.${ext}`);
        const src = join(runsRoot, rel);
        if (!lstatSafe(src)) continue;
        const dst = tryMoveEntry(src, join(targetArchiveDir, rel));
        if (!dst) continue;
        recordMove({
          type: 'move', kind: 'deferred-mail', id: item.id, reason: item.reason,
          src: rel, dst: dst.slice(targetArchiveDir.length + 1), at: new Date(now).toISOString(),
        });
        moved.deferredMailFiles++;
        anyMoved = true;
      }
      if (anyMoved) moved.deferredMail++;
    }

    // Move settled jobs.
    for (const job of selectedJobs) {
      const ordered = [...job.files].sort((a, b) => (a.endsWith('.job.json') ? -1 : b.endsWith('.job.json') ? 1 : a.localeCompare(b)));
      let anyMoved = false;
      for (const name of ordered) {
        const src = join(runsRoot, name);
        if (!lstatSafe(src)) continue;
        const dst = tryMoveEntry(src, join(targetArchiveDir, name));
        if (!dst) continue;
        recordMove({
          type: 'move', kind: 'job', id: job.jid, reason: now - job.newestMtime >= jobMaxAgeMs ? 'job-age' : 'runs-watermark',
          src: name, dst: dst.slice(targetArchiveDir.length + 1), at: new Date(now).toISOString(),
        });
        moved.jobFiles++;
        anyMoved = true;
      }
      if (anyMoved) moved.jobs++;
    }

    // Move settled runs (whole-run bundle; state files first so concurrent readers cleanly skip).
    const statePriority = (n, rid) => (n === `${rid}.json` ? 0 : n === `${rid}.queue.json` ? 1 : n === `${rid}.pid.json` ? 2 : 3);
    for (const run of selectedRuns) {
      const ordered = [...run.files].sort((a, b) => statePriority(a, run.rid) - statePriority(b, run.rid) || a.localeCompare(b));
      let anyMoved = false;
      for (const name of ordered) {
        const src = join(runsRoot, name);
        if (!lstatSafe(src)) continue;
        const dst = tryMoveEntry(src, join(targetArchiveDir, name));
        if (!dst) continue;
        recordMove({
          type: 'move', kind: 'run', runId: run.rid, reason: runId ? 'explicit-run' : now - run.finishedMs >= runMaxAgeMs ? 'run-age' : 'runs-watermark',
          src: name, dst: dst.slice(targetArchiveDir.length + 1), at: new Date(now).toISOString(),
        });
        moved.runFiles++;
        anyMoved = true;
      }
      if (anyMoved) moved.runs++;
    }

    // Move old orphan files.
    for (const name of selectedOrphans) {
      const src = join(runsRoot, name);
      if (!lstatSafe(src)) continue;
      const dst = tryMoveEntry(src, join(targetArchiveDir, name));
      if (!dst) continue;
      recordMove({
        type: 'move', kind: 'orphan', reason: 'orphan-age',
        src: name, dst: dst.slice(targetArchiveDir.length + 1), at: new Date(now).toISOString(),
      });
      moved.orphans++;
    }
  } finally {
    if (!dryRun && manifestLines.length > 0) {
      mkdirSync(targetArchiveDir, { recursive: true, mode: 0o700 });
      const header = JSON.stringify({
        type: 'header', version: 1, runsDir: runsRoot, archiveDir: targetArchiveDir,
        createdAt: new Date(now).toISOString(), count: manifestLines.length,
      });
      writeFileSync(manifestPath, `${header}\n${manifestLines.join('\n')}\n`, { mode: 0o600 });
      writtenManifest = manifestPath;
      invalidateArchiveCache();
    }
  }

  const afterRunsCount = dryRun ? projectedRunsCount : (existsSync(runsRoot) ? readdirSync(runsRoot).length : 0);
  const afterDeferredCount = dryRun ? projectedDeferredCount : (existsSync(deferredDir) ? readdirSync(deferredDir).length : 0);

  return {
    runsDir: runsRoot,
    archiveDir: targetArchiveDir,
    manifestPath: writtenManifest,
    dryRun,
    before: { runsEntries: beforeRunsCount, deferredMailEntries: beforeDeferredCount },
    after: { runsEntries: afterRunsCount, deferredMailEntries: afterDeferredCount },
    moved,
    protected: {
      liveRuns: liveRunIds.size,
      referencedRuns: Math.max(0, protectedRunIds.size - liveRunIds.size),
      protectedJobs: protectedJobIds.size,
      retainedAckedAsks,
    },
  };
}

/** Restore files moved by a previous archiveRuns() manifest. Never overwrites existing files. */
export function restoreArchiveManifest(manifestPath, { dryRun = false } = {}) {
  const fullManifest = resolve(manifestPath);
  const rawLines = readFileSync(fullManifest, 'utf8').split('\n').filter(Boolean);
  if (!rawLines.length) throw new Error('归档清单为空');
  const header = JSON.parse(rawLines[0]);
  if (header.type !== 'header' || !header.runsDir || !header.archiveDir) {
    throw new Error('无效归档清单头');
  }
  const runsRoot = resolve(header.runsDir);
  const archiveRoot = resolve(header.archiveDir);
  const result = { manifestPath: fullManifest, runsDir: runsRoot, archiveDir: archiveRoot, dryRun, restored: 0, skipped: 0, conflicts: [] };

  // Restore in reverse order so companion files reappear before state .json files.
  const moves = rawLines.slice(1).map(l => JSON.parse(l)).filter(e => e.type === 'move').reverse();
  for (const entry of moves) {
    const src = resolve(runsRoot, entry.src);
    const dst = resolve(archiveRoot, entry.dst);
    if (!src.startsWith(runsRoot + '/') || !dst.startsWith(archiveRoot + '/')) {
      throw new Error(`清单路径越界：${entry.src} -> ${entry.dst}`);
    }
    if (!lstatSafe(dst)) {
      result.skipped++;
      continue;
    }
    if (lstatSafe(src)) {
      result.conflicts.push({ src: entry.src, dst: entry.dst, reason: 'target-exists' });
      continue;
    }
    if (!dryRun) {
      mkdirSync(dirname(src), { recursive: true, mode: 0o700 });
      renameSync(dst, src);
    }
    result.restored++;
  }
  if (!dryRun && result.restored > 0) {
    appendFileSync(fullManifest, `${JSON.stringify({ type: 'restore', restored: result.restored, at: new Date().toISOString() })}\n`);
    invalidateArchiveCache();
  }
  return result;
}
