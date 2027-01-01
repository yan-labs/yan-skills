// Machine-local admission state. Supervisors wait here without starting a model.
import { closeSync, openSync, existsSync, linkSync, rmdirSync, statSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { homedir, hostname, loadavg } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { watchDir } from './standby.mjs';
import { runsDir } from './progress.mjs';
import { readPidRecord, isRecordedProcessAlive, isRunStateFile, processCommand, prefetchProcessCommands, withProcessSnapshot } from './pid.mjs';
import { currentQueueEnv } from './env.mjs';
import { fleetEvent } from './timeline.mjs';
import {
  DEFAULT_MAX_INFLIGHT,
  GEMINI_APP_MAX_PARALLEL,
  capKeyOfModel,
  capKeyOfRow,
  capLiveCounts,
  classifyTask,
  executorCap,
  executorCapBusy,
  executorMaxInflight,
  neonMaxParallel,
  neonMaxQueued,
  orderChannelOfModel,
  pickDisabledCandidate,
  pickOverflowCandidate,
  readOrderStates,
} from './executor-caps.mjs';

export { DEFAULT_MAX_INFLIGHT, GEMINI_APP_MAX_PARALLEL, executorCapBusy, executorMaxInflight, neonMaxParallel, neonMaxQueued };

const live = new Set(['queued', 'running', 'parked', 'waiting']);
const pathFor = id => join(runsDir(), `${id}.queue.json`);
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err instanceof SyntaxError) throw new Error(`槽位状态 JSON 损坏：${path}；请检查该记录后重试`, { cause: err });
    throw err;
  }
}
function write(row) {
  const path = pathFor(row.runId), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(row) + '\n'); renameSync(tmp, path);
}
export function queueRecord(id) { return read(pathFor(id)); }
export function canonicalPath(value) {
  let path = resolve(value), tail = [];
  while (!existsSync(path) && dirname(path) !== path) { tail.unshift(path.split('/').at(-1)); path = dirname(path); }
  return join(realpathSync(path), ...tail);
}
export function pathsOverlap(a, b) {
  return a.some(x => b.some(y => x === y || x.startsWith(y.replace(/\/$/, '') + '/') || y.startsWith(x.replace(/\/$/, '') + '/')));
}
export function taskObject(briefPath) {
  if (!briefPath) return null;
  const metaPath = briefPath.replace(/\.md$/, '.json');
  const meta = read(metaPath);
  const object = meta?.object;
  if (!object) return null; // Legacy/direct fleet briefs still share the machine slot limit.
  const report = meta.report && canonicalPath(meta.report);
  const reportRoots = [join(process.env.HOME, '.agent-fleet', 'reports'), join(process.env.HOME, '.agent-reports')].map(canonicalPath);
  const repo = meta.worktree?.repo && resolve(meta.worktree.repo);
  const worktree = meta.worktree?.path && canonicalPath(meta.worktree.path);
  // 可写任务的范围以 grants 为准（派单器已先映射到工作树再保存）；旧任务或只读任务沿用任务对象并在这里映射。
  const facts = meta.grants?.version === 1 && meta.grants.project_write && Array.isArray(meta.grants.writes) ? meta.grants : null;
  const scopeWrites = facts ? facts.writes : object.writes;
  const scopeRepo = facts?.repo || object.repo;
  const inWorktree = path => worktree && (path === worktree || path.startsWith(worktree + '/'));
  const writes = scopeWrites.map(path => resolve(path)).map(path => repo && worktree && !inWorktree(canonicalPath(path)) && (path === repo || path.startsWith(repo + '/'))
    ? canonicalPath(worktree + path.slice(repo.length)) : canonicalPath(path)).filter(path => !report ||
    !(path === report || path === report.replace(/\.md$/, '.checkpoint.md') ||
      reportRoots.some(root => (path === root || path.startsWith(root + '/')) && report.startsWith(path + '/'))));
  return { ...object, repo: scopeRepo ? canonicalPath(scopeRepo) : '', writes, after: meta.after || null };
}
export function taskIdentity(rec) {
  const meta = rec.briefPath ? read(rec.briefPath.replace(/\.md$/, '.json')) : null;
  const brief = rec.briefPath && existsSync(rec.briefPath) ? readFileSync(rec.briefPath, 'utf8') : '';
  // 派单器写下的结构化授权（grants）优先：正向动作与有效授权已一次算好，不再解析动作文本。
  const facts = meta?.grants?.version === 1 ? meta.grants : null;
  const actions = facts ? facts.actions : (meta?.actions || rec.actions || brief.match(/^动作[ \t]*[:：][ \t]*(.*)$/m)?.[1]);
  const list = Array.isArray(actions) ? actions : String(actions || '').split('/').map(s => s.trim()).filter(Boolean);
  const writing = list.some(a => a !== '只读' && a !== 'read' && a !== 'readonly');
  const auth = facts ? facts.auth : (meta?.auth ?? rec.auth ?? []);
  const grants = Array.isArray(auth) ? auth : String(auth).split(',');
  const isReview = Boolean(rec.review || meta?.review || (meta?.for && grants.includes('review')));
  const readonly = facts ? (!writing && grants.length > 0 && grants.every(a => a === 'review' || a === 'readonly-web')) : !writing && (list.length > 0 || isReview ||
    (grants.includes('review') && !grants.some(a => ['local', 'local-commit', 'deploy-test', 'deploy-prod', 'paid'].includes(a))));
  const explicitRoute = typeof meta?.explicit_route === 'boolean'
    ? meta.explicit_route
    : typeof rec.explicitRoute === 'boolean'
      ? rec.explicitRoute
      : undefined;
  return {
    ...(meta?.first_attempt_id && meta.first_attempt_id === meta.attemptId && meta.attemptId === process.env.FLEET_DISPATCH_ATTEMPT && meta.task_id === process.env.FLEET_DISPATCH_TASK ? { firstAttemptId: meta.first_attempt_id, firstRoute: Object.fromEntries(['task_id','attemptId','first_attempt_id','to','model','tier','review','type','stage','workspace','rework_of','adopt_runs','for','maker','scenes','skills','bulk','explicit_to','explicit_model','explicit_route','requested_route'].map(k => [k, meta[k]])) } : {}),
    ...(typeof explicitRoute === 'boolean' ? { explicitRoute } : {}),
    ...(meta?.requested_route || rec.requestedRoute ? { requestedRoute: meta?.requested_route || rec.requestedRoute } : {}),
    ...(meta?.reroute_reason || rec.rerouteReason ? { rerouteReason: meta?.reroute_reason || rec.rerouteReason } : {}),
    dispatchOwner: rec.dispatchOwner || meta?.dispatch_owner || process.env.FLEET_OWNER,
    userNamedReason: meta?.user_named_reason?.trim() || rec.userNamedReason,
    forceLoad: meta?.force_load === true || rec.forceLoad === true,
    priority: Boolean(rec.priority || meta?.urgent || /急|发版/.test(rec.name || meta?.name || '') ||
      /^# +.*(?:急|发版)/m.test(brief) || list.some(a => /发布|发版|部署/.test(a)) ||
      grants.some(a => a === 'deploy-prod' || a === 'deploy-test')),
    reviewRequestId: meta?.review_request_id || null,
    ...(meta?.triage_auto || rec.triageAuto ? { triageAuto: true } : {}),
    scopeObject: meta?.object || null,
    ...(meta?.worktree ? { worktree: meta.worktree, worktreeLocation: meta.worktree_location || 'local' } : {}),
    ...(meta?.task_id || rec.taskId ? { taskId: rec.taskId || meta.task_id } : {}),
    ...(meta?.for_task_id ? { forTaskId: meta.for_task_id } : {}),
    ...(meta?.candidate_sha ? { candidateSha: meta.candidate_sha } : {}),
    auth: grants,
    actions: list,
    review: isReview,
    readonly: Boolean(readonly),
  };
}
// Bound retry traffic even when dozens of supervisors contend for one filesystem lock.
export function slotRetryDelay(attempt) {
  return Math.min(4000, 250 * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * 250);
}
// The caller keeps this descriptor open across the callback. flock refers to
// the open file description shared with the helper, and survives its exit.
async function withFileLock(lock, fn) {
  const fd = openSync(lock, 'r');
  try {
    const helper = spawn('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],
      {stdio:['ignore','ignore','inherit',fd]});
    const [code, signal] = await once(helper, 'exit');
    if (code !== 0) throw new Error(`无法取得队列文件锁（${signal || code}）。`);
    return await fn();
  } finally { closeSync(fd); }
}

let ownCommand;
function currentProcessCommand() {
  return ownCommand || (ownCommand = processCommand(process.pid));
}
function ownerlessStaleMs() {
  const raw = Number(process.env.FLEET_QUEUE_LOCK_STALE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
}
function pidExistsOrPermitted(pid) {
  const n = Number(pid);
  if (!pid || !Number.isFinite(n)) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
function readOwner(ownerPath) {
  try {
    const data = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (data && typeof data === 'object' && Number.isFinite(Number(data.pid))) {
      return { status: 'ok', owner: data };
    }
    return { status: 'corrupt', owner: null };
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'missing', owner: null };
    if (err instanceof SyntaxError) return { status: 'corrupt', owner: null };
    throw err;
  }
}
function reapOwnerlessLock(lock, ownerPath, staleIno) {
  let current;
  try { current = statSync(lock, { bigint: true }); }
  catch (err) { if (err.code === 'ENOENT') return true; throw err; }
  if (current.isFile() || current.ino !== staleIno) return false;
  let ownerState;
  try { ownerState = readOwner(ownerPath); }
  catch (err) { if (err.code === 'ENOTDIR') return false; throw err; }
  if (ownerState.status === 'ok') return false;

  if (ownerState.status === 'missing') {
    try {
      // rmdir only succeeds on an empty directory, so it can never remove a live lock with owner.json.
      rmdirSync(lock);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      if (err.code === 'ENOTDIR') return false;
      if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err;
    }
    // Non-empty without owner.json: either owner.json just appeared, or a crashed legacy writer
    // left owner.json.tmp (or stray temp entry) inside this aged directory.
    try {
      const after = statSync(lock, { bigint: true });
      if (after.isFile() || after.ino !== staleIno) return false;
      if (readOwner(ownerPath).status === 'ok') return false;
      const entries = readdirSync(lock);
      if (entries.includes('owner.json')) return false;
      if (entries.includes('owner.json.tmp')) {
        const tmpState = readOwner(join(lock, 'owner.json.tmp'));
        if (tmpState.status === 'ok' && isRecordedProcessAlive(tmpState.owner.pid, tmpState.owner.command)) {
          return false;
        }
      }
      for (const entry of entries) {
        if (entry === 'owner.json') return false;
        const check = statSync(lock, { bigint: true });
        if (check.ino !== staleIno || existsSync(ownerPath)) return false;
        rmSync(join(lock, entry), { recursive: true, force: true });
      }
      rmdirSync(lock);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(err.code)) return false;
      throw err;
    }
  }

  // status === 'corrupt': aged directory with truncated/invalid owner.json.
  try {
    const check = statSync(lock, { bigint: true });
    if (check.isFile() || check.ino !== staleIno) return false;
    if (readOwner(ownerPath).status !== 'corrupt') return false;
    const trash = join(dirname(lock), `.queue-reap-${process.pid}-${randomUUID()}`);
    renameSync(lock, trash);
    rmSync(trash, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    if (err.code === 'ENOTDIR') return false;
    throw err;
  }
}
function reapDeadOwnerLock(lock, ownerPath, deadIno, expectedOwner) {
  try {
    const current = statSync(lock, { bigint: true });
    if (current.isFile() || current.ino !== deadIno) return false;
    const ownerState = readOwner(ownerPath);
    if (ownerState.status !== 'ok') return false;
    const cur = ownerState.owner;
    if (cur.pid !== expectedOwner.pid || cur.command !== expectedOwner.command || cur.token !== expectedOwner.token) {
      return false;
    }
    const trash = join(dirname(lock), `.queue-reap-${process.pid}-${randomUUID()}`);
    renameSync(lock, trash);
    rmSync(trash, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    if (err.code === 'ENOTDIR') return false;
    throw err;
  }
}
function releaseLock(lock, ownerPath, token) {
  try {
    const current = readOwner(ownerPath);
    if (current.status !== 'ok' || current.owner.token !== token) return;
    // Move the directory aside atomically so release never exposes a transient empty .queue-lock.
    const trash = join(dirname(lock), `.queue-release-${process.pid}-${token}`);
    try {
      renameSync(lock, trash);
      rmSync(trash, { recursive: true, force: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      if (readOwner(ownerPath).owner?.token === token) {
        rmSync(lock, { recursive: true, force: true });
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
}

async function locked(fn) {
  const dir = runsDir();
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, '.queue-lock');
  if (statSync(lock, { throwIfNoEntry: false })?.isFile()) return withFileLock(lock, fn);

  const ownerPath = join(lock, 'owner.json');
  const command = currentProcessCommand();
  const token = randomUUID();
  const stageOwner = join(dir, `.queue-owner-${process.pid}-${token}.tmp`);
  let staged = false;
  let acquired = false;
  const cleanupStage = () => {
    if (!staged) return;
    staged = false;
    try { unlinkSync(stageOwner); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  };

  try {
    let attempt = 0;
    let lastLockIno = null;
    let lastCheckedKey = '';
    let lastCheckedAt = 0;

    for (;;) {
      if (!staged) {
        writeFileSync(stageOwner, JSON.stringify({ pid: process.pid, command, token }), { mode: 0o600, flag: 'wx' });
        staged = true;
      }
      let created = false;
      try {
        mkdirSync(lock);
        created = true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }

      if (created) {
        try {
          // Single atomic hard-link of pre-written owner record: zero ps/write latency in the
          // empty-dir window, and EEXIST/ENOENT/ENOTDIR immediately detects if a stalled acquire lost the lock.
          linkSync(stageOwner, ownerPath);
          cleanupStage();
          acquired = true;
          break;
        } catch (err) {
          if (['ENOENT', 'EEXIST', 'ENOTDIR'].includes(err.code)) {
            attempt = 0;
            continue;
          }
          try { rmdirSync(lock); } catch {}
          throw err;
        }
      }

      let ownerState;
      try { ownerState = readOwner(ownerPath); }
      catch (err) {
        // Only the regular file installed after draining selects flock.
        if (err.code === 'ENOTDIR' && statSync(lock, { throwIfNoEntry: false })?.isFile()) {
          cleanupStage();
          return withFileLock(lock, fn);
        }
        throw err;
      }

      let st;
      try { st = statSync(lock, { bigint: true }); }
      catch (err) {
        if (err.code === 'ENOENT') { attempt = 0; continue; }
        throw err;
      }
      if (st.isFile()) {
        cleanupStage();
        return withFileLock(lock, fn);
      }
      if (st.ino !== lastLockIno) {
        lastLockIno = st.ino;
        attempt = 0;
      }

      const age = Date.now() - Number(st.mtimeMs);
      if (ownerState.status !== 'ok') {
        if (age > ownerlessStaleMs() && reapOwnerlessLock(lock, ownerPath, st.ino)) {
          attempt = 0;
          continue;
        }
      } else {
        const owner = ownerState.owner;
        const key = `${st.ino}:${owner.pid}:${owner.command || ''}`;
        const now = Date.now();
        let alive;
        if (!pidExistsOrPermitted(owner.pid)) {
          alive = false;
        } else if ((attempt === 0 && age < 500) || (key === lastCheckedKey && now - lastCheckedAt < 1000)) {
          alive = true;
        } else {
          alive = isRecordedProcessAlive(owner.pid, owner.command);
          if (alive) { lastCheckedKey = key; lastCheckedAt = now; }
        }
        if (!alive && reapDeadOwnerLock(lock, ownerPath, st.ino, owner)) {
          attempt = 0;
          continue;
        }
      }

      const waitMs = Math.min(200, 20 * 2 ** Math.min(attempt, 3)) + Math.floor(Math.random() * 25);
      await new Promise(r => setTimeout(r, waitMs));
      attempt++;
    }

    return await fn();
  } finally {
    cleanupStage();
    if (acquired) releaseLock(lock, ownerPath, token);
  }
}
// Keep immutable terminal records hot in each long-lived supervisor, but
// validate their identity on every admission. Legacy writers do not know
// this cache exists; atomic replacement, in-place writes and removal must
// all remain visible. Never cache mutable or unreadable queue records.
let queueCacheRoot;
const terminalQueueCache = new Map();
const terminalLegacyCache = new Map();
let queueDirCache = { root: null, sig: null, queueNames: [], legacyNames: [] };
function readRunsPartition(root) {
  let dirSig = null;
  try {
    const st = statSync(root, { bigint: true });
    dirSig = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch { /* fallback */ }
  if (dirSig && queueDirCache.root === root && queueDirCache.sig === dirSig) {
    return queueDirCache;
  }
  const all = readdirSync(root);
  const queueNames = [];
  const legacyNames = [];
  for (const n of all) {
    if (n.endsWith('.queue.json')) queueNames.push(n);
    else if (n.endsWith('.pid.json') || isRunStateFile(n)) legacyNames.push(n);
  }
  queueDirCache = { root, sig: dirSig, queueNames, legacyNames };
  return queueDirCache;
}
function fileSignature(path) {
  try {
    const st = statSync(path, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}
function scanQueueRows() {
  const root = runsDir();
  if (queueCacheRoot !== root) {
    terminalQueueCache.clear();
    terminalLegacyCache.clear();
    queueDirCache = { root: null, sig: null, queueNames: [], legacyNames: [] };
    queueCacheRoot = root;
  }
  if (!existsSync(root)) { terminalQueueCache.clear(); terminalLegacyCache.clear(); return []; }
  const names = readRunsPartition(root).queueNames;
  const present = new Set(names);
  for (const name of terminalQueueCache.keys()) {
    if (!present.has(name)) terminalQueueCache.delete(name);
  }
  return names.flatMap(name => {
    const path = join(root, name);
    const before = fileSignature(path);
    const cached = terminalQueueCache.get(name);
    if (before && cached?.signature === before) return [cached.row];
    terminalQueueCache.delete(name);
    const row = read(path);
    if (!row) return [];
    if (!live.has(row.state) && before && before === fileSignature(path)) {
      terminalQueueCache.set(name, { signature: before, row });
    }
    return [row];
  });
}
export function queueRows() {
  // Preserve the public API: callers may modify returned records without
  // altering the cache or another consumer's admission decision.
  return scanQueueRows().map(row => structuredClone(row));
}
function refreshedRows() {
  // Only live (uncached) records are modified by admission reconciliation.
  const rows = scanQueueRows();
  prefetchProcessCommands(rows.filter(row => live.has(row.state)).flatMap(row => [row.pid, ...(row.waiters || []).map(w => w.pid)]));
  return rows.map(row => {
    if (!live.has(row.state)) return row;
    const rec = read(join(runsDir(), `${row.runId}.json`));
    row.dispatchOwner ||= rec?.dispatchOwner;
    const supervisorAlive = isRecordedProcessAlive(row.pid, row.command);
    const childAlive = !supervisorAlive && isRecordedProcessAlive(rec?.childPid, rec?.childCommand);
    if ((rec && rec.desktopCleanup !== 'pending' && ['done', 'failed', 'stopped', 'blocked'].includes(rec.status)) ||
        (!supervisorAlive && !childAlive)) {
      row.state = rec?.status && !live.has(rec.status) ? rec.status : 'failed';
      row.finishedAt = Date.now(); write(row);
    }
    // The runner stays alive to wait for a wake event after the executor exits.
    if (row.state === 'parked') {
      const parkedAlive = [rec, readPidRecord(row.runId)].some(r => r && (
        isRecordedProcessAlive(r.codexPid, r.codexCommand) ||
        isRecordedProcessAlive(r.providerPid, r.providerCommand) ||
        isRecordedProcessAlive(r.wrapperPid, r.wrapperCommand)
      ));
      Object.defineProperty(row, 'parkedAlive', { value: parkedAlive });
    }
    if (row.state === 'waiting') {
      const before = row.waiters?.length ?? 0;
      row.waiters = (row.waiters || []).filter(w => isRecordedProcessAlive(w.pid, w.command));
      if (!row.waiters.length) row.state = 'running';
      if (row.state !== 'waiting' || row.waiters.length !== before) write(row);
    }
    return row;
  });
}
function dependency(rows, spec) {
  const matches = rows.filter(r => r.runId === spec || r.name === spec);
  const active = matches.filter(r => live.has(r.state));
  if (active.length > 1) throw new Error('--after 匹配多个未结束任务，请使用 runId。');
  return active[0] ?? matches.sort((a, b) => b.createdAt - a.createdAt)[0];
}
function follows(rows, row, predecessor, seen = new Set()) {
  if (!row.after || seen.has(row.runId)) return false;
  seen.add(row.runId);
  const dep = dependency(rows, row.after);
  return dep?.runId === predecessor.runId || (dep && follows(rows, dep, predecessor, seen));
}
export function slotPool(model) {
  return /(?:^|[-/:])(luna|gemini|copy|bulk|haiku|jev)(?:$|[-/:.0-9])/i.test(String(model || '')) ? 'light' : 'code';
}
function poolCapacity(pool, env) {
  return Number(env[pool === 'light' ? 'FLEET_LIGHT_CAPACITY' : 'FLEET_CODE_CAPACITY'] || (pool === 'light' ? 10 : 4));
}
function countLegacyPool(rows, samePool) {
  // Older detached/foreground runs also occupy slots, without double-counting supervised children.
  const known = new Set(rows.map(r => r.runId));
  const legacy = new Set();
  const registeredPids = new Set(rows.filter(r => live.has(r.state)).map(r => r.pid));
  const root = runsDir();
  const legacyNames = readRunsPartition(root).legacyNames;
  if (terminalLegacyCache.size > 4096) terminalLegacyCache.clear();
  for (const name of legacyNames) {
    const fileId = name.replace(/(?:\.pid)?\.json$/, '');
    if (known.has(fileId)) continue;
    const path = join(root, name);
    const before = fileSignature(path);
    if (!before) continue;
    if (terminalLegacyCache.get(name) === before) continue;
    const rec = read(path);
    const runId = rec?.slotRunId || rec?.runId || fileId;
    if (!rec || (rec.detach ? rec.status !== 'running' : !name.endsWith('.pid.json') || rec.finished)) {
      if (before === fileSignature(path)) terminalLegacyCache.set(name, before);
      continue;
    }
    if (known.has(runId) || known.has(rec?.slotRunId) || registeredPids.has(rec.pid)) continue;
    if (taskIdentity(rec).readonly || !samePool(rec)) continue;
    const state = rec.detach ? rec : read(join(root, `${runId}.json`));
    if (state?.detach) {
      if (state.status !== 'running' || state.finishedAt || state.agyQueue?.waiting ||
          state.externalWait?.waiting || state.desktopWaiting) continue;
      const parked = read(join(root, `${runId}.yield`));
      if (parked?.type === 'park' && !parked.resolvedAt) continue;
      if (isRecordedProcessAlive(state.childPid, state.childCommand)) legacy.add(runId);
    } else if (!/\b__supervise\b/.test(rec.command || '') && isRecordedProcessAlive(rec.pid, rec.command)) {
      legacy.add(runId);
    }
  }
  return legacy.size;
}
// Read only the latest transfers for live tasks, under the admission lock.
// Like fleet ls, key transfers by logical task across attempts. Never cache counts.
function currentOwners(rows) {
  const path = join(watchDir(), 'mailbox.sqlite3');
  if (!existsSync(path)) return {};
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    try {
      db.exec('BEGIN');
      const latest = db.prepare('SELECT owner FROM dispatch_owner_changes WHERE task=? ORDER BY seq DESC LIMIT 1');
      const owners = Object.create(null);
      for (const row of rows) {
        const id = row.taskId || row.runId;
        const change = latest.get(id);
        if (change) owners[id] = change.owner;
      }
      return owners;
    } finally {
      db.close();
    }
  } catch {
    // An unavailable transfer ledger must not invalidate the task's recorded owner.
    return {};
  }
}

// Match the transport's Mini identification, including runs launched directly on Mini.
function onMini() {
  if (process.env.FLEET_MACHINE) return process.env.FLEET_MACHINE === 'mini';
  let config = {};
  try { config = JSON.parse(readFileSync(join(homedir(), '.agent-fleet', 'mini.json'), 'utf8')); } catch {}
  const name = process.env.FLEET_MINI_HOSTNAME || config.hostname || '';
  if (name && hostname().toLowerCase().split('.')[0] === name.toLowerCase().split('.')[0]) return true;
  const remoteHome = process.env.FLEET_MINI_HOME || config.remote_home || '';
  const localHome = process.env.FLEET_LOCAL_HOME || config.local_home || homedir();
  if (!config.remote_home || !remoteHome || remoteHome !== localHome) return false;
  try { return realpathSync(homedir()) === realpathSync(remoteHome); } catch { return false; }
}
const OWNER_LIMIT = 6;
function canAdmitRow(row, rows, quota, env = currentQueueEnv()) {
  const busy = onMini() && loadavg()[0] > 60;
  const active = rows.filter(r => live.has(r.state) && r.runId !== row.runId);
  const changes = currentOwners([...active, row]);
  const owner = r => Object.hasOwn(changes, r.taskId || r.runId)
    ? changes[r.taskId || r.runId] : r.dispatchOwner;
  const counts = new Map();
  for (const r of active) {
    if (r.state === 'queued' || (r.state === 'parked' && !r.parkedAlive)) continue;
    counts.set(owner(r), (counts.get(owner(r)) || 0) + 1);
  }
  const quotaLimited = isCodexQuotaLimited(quota);
  const eligible = r => (!busy || r.forceLoad) && (!owner(r) || r.userNamedReason || (counts.get(owner(r)) || 0) < OWNER_LIMIT) &&
    (!r.after || !live.has(dependency(rows, r.after)?.state)) &&
    !(/^gpt-/.test(r.model) && quotaLimited) && !executorCapBusy(r, rows, env);
  if (!eligible(row)) return false;
  const total = env.FLEET_SLOT_CAPACITY;
  const room = new Map();
  function poolReady(candidate) {
    if (candidate.readonly) return true;
    const pool = total ? 'all' : slotPool(candidate.model);
    if (!room.has(pool)) {
      const same = r => total || slotPool(r.model) === pool;
      const used = active.filter(r => r.state === 'running' && !r.readonly && same(r)).length;
      const capacity = total ? Number(total) : poolCapacity(pool, env);
      room.set(pool, used < capacity && used + countLegacyPool(rows, same) < capacity);
    }
    return room.get(pool);
  }
  if (!poolReady(row)) return false;
  return !active.some(r => r.state === 'queued' &&
    ((owner(row) && owner(r) === owner(row) && !row.userNamedReason) ||
      (!row.readonly && !r.readonly && (total || slotPool(r.model) === slotPool(row.model)))) &&
    (Boolean(r.priority) !== Boolean(row.priority) ? r.priority :
      r.createdAt < row.createdAt || (r.createdAt === row.createdAt && r.runId < row.runId)) &&
    eligible(r) && poolReady(r));
}
function prepareQueueRow(rec, rows, warn) {
  const quote = s => "'" + String(s).replaceAll("'", "'\\''") + "'";
  const object = taskObject(rec.briefPath);
  const identity = taskIdentity(rec);
  if (rec.taskId) identity.taskId = rec.taskId;
  delete identity.firstAttemptId; delete identity.firstRoute;
  const row = { runId: rec.runId, name: rec.name, pid: process.pid, command: currentProcessCommand(),
    machine: hostname(), model: rec.model, route: rec.route ?? rec.model ?? null, briefPath: rec.briefPath, object, ...identity,
    explicitRoute: typeof identity.explicitRoute === 'boolean' ? identity.explicitRoute : (typeof rec.explicitRoute === 'boolean' ? rec.explicitRoute : true),
    after: object?.after,
    watchSeat: rec.watchSeat, parentRunId: rec.parentRunId,
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    createdAt: Date.now(), state: 'queued' };
  const strict = process.env.FLEET_STRICT === '1';
  const artifacts = (brief, report) => [
    ...(brief ? [brief, brief.replace(/\.md$/, '.json')] : []),
    ...(report ? [report, report.slice(0, report.length - extname(report).length) + '.checkpoint.md'] : []),
  ].map(canonicalPath);
  row.reportPath = rec.reportPath && canonicalPath(rec.reportPath);
  const outputs = artifacts(row.briefPath, rec.reportPath);
  for (const other of rows) {
    if (!live.has(other.state) || other.runId === row.runId) continue;
    // A handoff owns a separate task and report but must serialize on the same transcript.
    if (row.sessionId && row.sessionId === other.sessionId) {
      throw Object.assign(new Error('原会话仍在运行，不能并发续跑或交接。'), { queueCategory: 'artifact-conflict' });
    }
    const sameName = (row.taskId && row.taskId === other.taskId) || (row.name && row.name === other.name);
    const previousReport = outputs.length && (other.reportPath ?? read(join(runsDir(), other.runId + '.json'))?.reportPath);
    if (sameName || (outputs.length && artifacts(other.briefPath, previousReport).some(path => outputs.includes(path)))) {
      throw Object.assign(new Error(`任务名或报告与运行中任务冲突：${other.name || other.runId}。`), { queueCategory: 'artifact-conflict' });
    }
  }
  if (row.after && !dependency(rows, row.after)) {
    throw Object.assign(new Error(`--after 找不到前置单 ${row.after}。如已生成 brief，先运行：fleet-go relaunch ${quote(row.after)}`), { queueCategory: 'missing-predecessor' });
  }
  for (const other of rows) {
    if (!object || !other.object || other.runId === row.runId) continue;
    if (live.has(other.state) && pathsOverlap(object.writes, other.object.writes) && !follows(rows, row, other)) {
      const pairs = object.writes.flatMap(a => other.object.writes.filter(b => pathsOverlap([a], [b])).map(b => `${a} ↔ ${b}`));
      if (strict) throw Object.assign(new Error(`可写路径重叠：${other.name || other.runId}\n${pairs.join('\n')}\nfleet-go relaunch ${quote(row.name)} --worktree\nfleet-go relaunch ${quote(row.name)} --after ${quote(other.name || other.runId)}`), { queueCategory: 'write-overlap' });
      warn(`提示：可写路径重叠：${other.name || other.runId}，${pairs.join('、')}。`);
    }
    if ((live.has(other.state) || Date.now() - (other.finishedAt || other.createdAt) < 86_400_000) &&
        object.question && object.repo === other.object.repo && object.environment === other.object.environment &&
        object.question.trim() === other.object.question?.trim() && (object.window ?? '') === (other.object.window ?? '') &&
        other.name !== row.name && !follows(rows, row, other)) {
      if (strict) throw Object.assign(new Error(`重复问题：${other.name || other.runId}。运行：fleet say ${quote(other.name || other.runId)} '请接续该目标'`), { queueCategory: 'duplicate-target' });
      warn(`提示：重复问题：${other.name || other.runId}，可用独立名称区分。`);
    }
  }
  return row;
}
function reportQueueReject(rec, error) {
  let attempt;
  try { attempt = rec.briefPath && read(rec.briefPath.replace(/\.md$/, '.json'))?.attemptId; } catch {}
  if (!process.env.AGENT_FLEET_RUNS_DIR || process.env.AGENT_FLEET_GATE_REJECTS) {
    spawnSync('python3', [fileURLToPath(new URL('./gate-reject.py', import.meta.url)), attempt || randomUUID(),
      'queue', error.queueCategory || 'registration', rec.name || '',], { input: error.message, stdio: ['pipe', 'ignore', 'ignore'] });
  }
  error.dispatchRejected = true;
}
export async function registerQueue(rec, warn = console.error) {
  try {
    return await locked(() => withProcessSnapshot(() => {
      const rows = refreshedRows();
      const row = prepareQueueRow(rec, rows, warn);
      write(row);
      return row;
    }));
  } catch (error) {
    reportQueueReject(rec, error);
    throw error;
  }
}
// 原子登记 + 统一在途上限检查 + 按擅长/负载超限改派：在同一把 .queue-lock 内完成，确保任意时刻每家在跑+排队 ≤ 上限（全满排队不丢单）。
export async function registerAndAdmit(rec, { warn = console.error, allowOverflowReroute = false } = {}) {
  const quota = readCodexQuotaSnapshot();
  try {
    return await locked(() => withProcessSnapshot(() => {
      const rows = refreshedRows();
      const row = prepareQueueRow(rec, rows, warn);
      const briefMeta = rec.briefPath ? read(rec.briefPath.replace(/\.md$/, '.json')) : null;
      const taskInfo = classifyTask(briefMeta, {
        review: row.review,
        type: rec.type,
        stage: rec.stage,
        scene: rec.scene,
        scenes: rec.scenes,
        skill: rec.skill,
        skills: rec.skills,
        for: rec.for,
        maker: rec.maker,
        bulk: rec.bulk,
      });
      if (taskInfo.hintOnly && taskInfo.hint) {
        warn(`提示：${taskInfo.hint}。`);
      }

      const env = currentQueueEnv();
      let rerouted = null;
      const sourceChannel = orderChannelOfModel(row.model);
      const isExplicitRoute = typeof rec.explicitRoute === 'boolean'
        ? rec.explicitRoute
        : (typeof briefMeta?.explicit_route === 'boolean' ? briefMeta.explicit_route : true);
      const canAutoReroute = !isExplicitRoute && !row.triageAuto && allowOverflowReroute && !rec.resumedFrom && !rec.sessionId && !rec.autoFallbackFrom && !taskInfo.hintOnly && !briefMeta?.order_override && !briefMeta?.dispatch_rerouted;
      if (canAutoReroute && sourceChannel && sourceChannel !== 'gemini-app' && sourceChannel !== 'jev') {
        const orders = readOrderStates();
        const globalOrder = orders.get('全局');
        const channelOrder = orders.get(sourceChannel);
        if (!(globalOrder?.active && globalOrder.state === '停用') && channelOrder?.active && channelOrder.state === '停用') {
          const picked = pickDisabledCandidate(rows, {
            sourceChannel,
            env,
            taskInfo,
            quota,
            isCodexQuotaLimited,
            excludeRunId: row.runId,
          });
          if (picked.candidate) {
            const origModel = row.model;
            const reasonTag = picked.reasonTag || '负载';
            const ledgerNote = `${sourceChannel} 已停用，改派到 ${picked.candidate.label}（原因：${reasonTag}）`;
            row.model = picked.candidate.model;
            row.route = picked.candidate.model;
            row.overflowFrom = origModel;
            row.rerouteReason = ledgerNote;
            rerouted = {
              kind: 'disabled',
              fromChannel: sourceChannel,
              fromLabel: sourceChannel,
              fromModel: origModel,
              candidate: picked.candidate,
              reasonTag,
              taskKind: taskInfo.kind,
              reason: `${sourceChannel} 已停用`,
              ledgerNote,
              decisionMs: picked.decisionMs,
            };
          } else {
            warn(`提示：调遣令停用 ${sourceChannel}，其他能做执行者当前均不可用，继续按原通道派发。`);
          }
        }
      }
      const capKey = capKeyOfRow(row);
      const cap = capKey ? executorCap(capKey, env) : null;
      if (!rerouted && canAutoReroute && cap?.overflowReroute) {
        const counts = capLiveCounts(capKey, rows, row.runId);
        if (counts.inflight >= cap.maxInflight) {
          const picked = pickOverflowCandidate(rows, {
            sourceKey: capKey,
            env,
            taskInfo,
            quota,
            isCodexQuotaLimited,
            excludeRunId: row.runId,
          });
          if (picked.candidate && picked.candidate.capKey !== capKey) {
            const origModel = row.model;
            const reasonTag = picked.reasonTag || '负载';
            const ledgerNote = `${cap.label} 超限改派到 ${picked.candidate.label}（原因：${reasonTag}）`;
            row.model = picked.candidate.model;
            row.route = picked.candidate.model;
            row.overflowFrom = origModel;
            row.rerouteReason = ledgerNote;
            rerouted = {
              fromKey: capKey,
              fromLabel: cap.label,
              fromModel: origModel,
              candidate: picked.candidate,
              reasonTag,
              taskKind: taskInfo.kind,
              sourceRunning: counts.running,
              sourceQueued: counts.queued,
              sourceInflight: counts.inflight,
              maxInflight: cap.maxInflight,
              reason: `${cap.label} 超限（在途 ${counts.inflight}/${cap.maxInflight}：在跑 ${counts.running}、排队 ${counts.queued}）`,
              ledgerNote,
              decisionMs: picked.decisionMs,
            };
          } else if (!picked.candidate) {
            warn(`提示：${cap.label} 超限（在途 ${counts.inflight}/${cap.maxInflight}），其他执行者当前均不可用，继续在 ${cap.label} 排队。`);
          }
        }
      }
      if (canAdmitRow(row, rows, quota, env)) {
        row.state = 'running';
        row.startedAt = Date.now();
      }
      write(row);
      return { row, admitted: row.state === 'running', rerouted };
    }));
  } catch (error) {
    reportQueueReject(rec, error);
    throw error;
  }
}
const quotaScript = fileURLToPath(new URL('./codex_quota.py', import.meta.url));
export function readCodexQuotaSnapshot() {
  try { return read(join(runsDir(), 'codex-quota.json')); } catch { return null; }
}
// 积分开关：订阅额度快照满、账户里还有积分时让 Codex 单照常开跑。与 codex_quota.py 的 read_credits 同一套判定。
export function codexCreditsPath() {
  const override = process.env.AGENT_FLEET_CODEX_CREDITS_FILE;
  if (override) return override.startsWith('~/') ? join(homedir(), override.slice(2)) : override;
  // runs 目录被改写（测试、隔离环境）时，开关跟着走，绝不读到真实机器上的开关。
  return process.env.AGENT_FLEET_RUNS_DIR
    ? join(process.env.AGENT_FLEET_RUNS_DIR, '.codex-credits.json')
    : join(homedir(), '.agent-fleet', 'codex-credits.json');
}
export function readCodexCredits(now = Date.now()) {
  let data;
  try { data = JSON.parse(readFileSync(codexCreditsPath(), 'utf8')); } catch { return null; }
  if (!data || data.enabled !== true) return null;
  if (data.until !== null && data.until !== undefined && data.until !== '') {
    const end = Date.parse(data.until);
    if (Number.isNaN(end) || end <= now) return null;  // 写得解析不了当作没开，回到按额度排队的原逻辑
  }
  return data;
}
export function isCodexQuotaLimited(quota, now = Date.now()) {
  if (!quota) return false;
  if (readCodexCredits(now)) return false;
  if (quota.resetsAt && quota.resetsAt * 1000 <= now) return false;
  const quotaLimit = process.env.FLEET_CODEX_QUOTA_LIMIT || (process.env.FLEET_STRICT === '1' ? '90' : '');
  return quota.usedPercent >= 100 || Boolean(quotaLimit && quota.usedPercent > Number(quotaLimit));
}
function readCodexQuota() {
  const path = join(runsDir(), 'codex-quota.json');
  const cached = read(path);
  if (!cached || Date.now() - (cached.updatedAt ?? statSync(path).mtimeMs) <= 3600_000) return cached;
  const result = spawnSync('python3', [quotaScript, runsDir()], { encoding: 'utf8' });
  return result.status === 0 ? JSON.parse(result.stdout) : cached;
}

export function saveCodexQuota(rateLimits) {
  mkdirSync(runsDir(), { recursive: true });
  const windows = [rateLimits?.primary, rateLimits?.secondary].filter(Boolean);
  const usedPercent = Math.max(0, ...windows.map(w => Number(w.usedPercent) || 0));
  const resetsAt = Math.max(0, ...windows.filter(w => Number(w.usedPercent) > 80).map(w => Number(w.resetsAt) || 0));
  const result = spawnSync('python3', [quotaScript, runsDir(), '--store'], {
    input: JSON.stringify({ usedPercent, resetsAt, updatedAt: Date.now() }), encoding: 'utf8',
  });
  if (result.status !== 0) throw result.error || new Error('写入 Codex 额度快照失败');
}
export function desktopBusy(row, rows) {
  return row.model === 'gemini-app:carbon' && executorCapBusy(row, rows);
}
export async function acquireSlot(id, onWait) {
  const pending = queueRecord(id);
  const quota = pending?.state === 'queued' ? readCodexQuota() : null;
  return locked(() => withProcessSnapshot(() => {
    const rows = refreshedRows(), row = rows.find(r => r.runId === id);
    if (!row || row.state !== 'queued') return row?.state === 'running';
    if (!canAdmitRow(row, rows, quota)) {
      onWait?.(rows.filter(r => r.state === 'queued' && (r.createdAt < row.createdAt ||
        (r.createdAt === row.createdAt && r.runId < row.runId))).length);
      return false;
    }
    row.state = 'running'; row.startedAt = Date.now(); write(row); return true;
  }));
}
// Step 4 calls this only after parking the executor, and reacquires before waking it.
export async function setSlotState(id, state, canWrite = () => true) {
  if (!['parked', 'queued', 'done', 'failed', 'stopped', 'blocked'].includes(state)) throw new Error('无效槽位状态。');
  return locked(() => {
    const row = queueRecord(id);
    if (!row || !canWrite()) return;
    row.state = state;
    if (state === 'queued') row.queuedAt = Date.now();
    if (!live.has(state)) row.finishedAt = Date.now();
    write(row);
  });
}
export function queueEvent(event) { return fleetEvent(event) + '\n'; }

// A wait lease is owned by the waiting process, not the executor/supervisor.
// Dead waiters are reaped under the same queue lock on the next admission.
export async function releaseParentSlot(id = process.env.FLEET_SLOT_RUN_ID || process.env.FLEET_DETACHED_RUN_ID) {
  if (!id) return async () => {};
  const token = randomUUID();
  const released = await locked(() => {
    const row = queueRecord(id);
    if (!row || row.readonly || !['running', 'waiting'].includes(row.state)) return false;
    row.waiters = [...(row.waiters || []), { token, pid: process.pid, command: currentProcessCommand() }];
    row.state = 'waiting'; write(row); return true;
  });
  return async () => {
    if (!released) return;
    const resume = await locked(() => {
      const row = queueRecord(id);
      if (!row || row.state !== 'waiting') return false;
      row.waiters = row.waiters.filter(w => w.token !== token && isRecordedProcessAlive(w.pid, w.command));
      if (row.waiters.length) { write(row); return false; }
      row.state = 'queued'; row.queuedAt = Date.now(); write(row); return true;
    });
    if (resume) for (let attempt = 0; !(await acquireSlot(id)); attempt++) {
      if (queueRecord(id)?.state !== 'queued') break;
      await new Promise(r => setTimeout(r, slotRetryDelay(attempt)));
    }
  };
}

// Python transport uses the same lock/state transitions, with stdin as its lease.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && process.argv[2] === '--wait-parent') {
  const resume = await releaseParentSlot();
  process.stdout.write('ready\n');
  process.stdin.resume();
  await new Promise(r => process.stdin.once('end', r));
  await resume();
}
