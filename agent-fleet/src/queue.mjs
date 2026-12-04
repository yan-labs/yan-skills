// Machine-local admission state. Supervisors wait here without starting a model.
import { existsSync, statSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runsDir } from './progress.mjs';
import { isRecordedProcessAlive, isRunStateFile, processCommand, prefetchProcessCommands, withProcessSnapshot } from './pid.mjs';
import { fleetEvent } from './timeline.mjs';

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
class QueueLockLost extends Error {
  constructor() { super('槽位锁在操作中丢失，重试未提交的操作。'); }
}
let held;
function write(row) {
  held.assert();
  // The commit source belongs to this lock generation, not runsDir. An old
  // recursive reaper must remove it before a successor mkdir can succeed.
  // Either rename wins first (the successor sees the committed row), or the
  // source disappears and rename cannot publish a stale row into runsDir.
  const path = pathFor(row.runId);
  const tmp = join(held.lock, `row-${held.token}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(row) + '\n', { flag: 'wx', mode: 0o600 });
    held.assert();
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    if (err.code === 'ENOENT' && !held.owns()) throw new QueueLockLost();
    throw err;
  }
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
  const writes = object.writes.map(path => resolve(path)).map(path => repo && worktree && (path === repo || path.startsWith(repo + '/'))
    ? canonicalPath(worktree + path.slice(repo.length)) : canonicalPath(path)).filter(path => !report ||
    !(path === report || path === report.replace(/\.md$/, '.checkpoint.md') ||
      reportRoots.some(root => (path === root || path.startsWith(root + '/')) && report.startsWith(path + '/'))));
  return { ...object, repo: object.repo ? canonicalPath(object.repo) : '', writes, after: meta.after || null };
}
export function taskIdentity(rec) {
  const meta = rec.briefPath ? read(rec.briefPath.replace(/\.md$/, '.json')) : null;
  const brief = rec.briefPath && existsSync(rec.briefPath) ? readFileSync(rec.briefPath, 'utf8') : '';
  const actions = meta?.actions || rec.actions || brief.match(/^动作[ \t]*[:：][ \t]*(.*)$/m)?.[1];
  const list = Array.isArray(actions) ? actions : String(actions || '').split('/').map(s => s.trim()).filter(Boolean);
  const writing = list.some(a => a !== '只读' && a !== 'read' && a !== 'readonly');
  const auth = meta?.auth ?? rec.auth ?? [];
  const grants = Array.isArray(auth) ? auth : String(auth).split(',');
  const readonly = !writing && (list.length > 0 || rec.review || meta?.review ||
    (grants.includes('review') && !grants.some(a => ['local', 'local-commit', 'deploy-prod', 'paid'].includes(a))));
  return { auth: grants, actions: list, review: Boolean(rec.review || meta?.review), readonly: Boolean(readonly) };
}
let ownCommand;
// Bound retry traffic even when dozens of supervisors contend for one filesystem lock.
export function slotRetryDelay(attempt) {
  return Math.min(4000, 250 * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * 250);
}
// Older supervisors share this directory/owner.json protocol. Publish a complete
// directory atomically, never inserting an owner into a competitor's empty mkdir.
async function locked(fn) {
  // Retry only a proven uncommitted transition. Earlier refreshedRows writes
  // are independent, idempotent repairs; every operation's decisive write
  // is last. A successful rename is never retried because of later lock loss.
  for (let attempt = 0;; attempt++) {
    try { return await lockedOnce(fn); }
    catch (err) {
      if (!(err instanceof QueueLockLost)) throw err;
      await new Promise(r => setTimeout(r, Math.min(500, 40 * 2 ** Math.min(attempt, 4)) + Math.random() * 50));
    }
  }
}
async function lockedOnce(fn) {
  mkdirSync(runsDir(), { recursive: true });
  const lock = join(runsDir(), '.queue-lock');
  const ownerPath = join(lock, 'owner.json');
  const command = ownCommand ??= processCommand(process.pid);
  const token = randomUUID();
  const temp = join(runsDir(), `.queue-owner-${process.pid}-${token}.tmp`);
  const identity = { pid: process.pid, command, token };
  let generation, staged = false;
  const sameGeneration = () => {
    try { return statSync(lock, { bigint: true }).ino === generation; } catch { return false; }
  };
  const owns = () => sameGeneration() && read(ownerPath)?.token === token;
  const retry = attempt => new Promise(r => setTimeout(r, Math.min(500, 40 * 2 ** Math.min(attempt, 4)) + Math.random() * 50));
  const helper = name => fileURLToPath(new URL(name, import.meta.url));
  try {
    for (let attempt = 0;; attempt++) {
      if (!existsSync(lock)) {
        if (!staged) {
          mkdirSync(temp, { mode: 0o700 });
          staged = true;
          writeFileSync(join(temp, 'owner.json'), JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
          generation = statSync(temp, { bigint: true }).ino;
        }
        const published = spawnSync('python3', [helper('./queue-lock-publish.py'), temp, lock],
          { encoding: 'utf8', timeout: 30_000 });
        // A timeout may follow a successful rename; verify the exact generation,
        // never retry a callback once it has begun.
        if (owns()) { staged = false; break; }
        if (!existsSync(temp)) staged = false; // published then removed by an old reaper
        if (published.error) throw published.error;
        if (published.status !== 0 && published.status !== 1)
          throw new Error(published.stderr?.trim() || '槽位锁排他发布失败。');
      }
      const owner = read(ownerPath);
      let age;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch (err) { if (err.code === 'ENOENT') { await retry(attempt); continue; } throw err; }
      if (!owner && age > 120000) throw new Error('槽位锁缺少持有者记录；请由协调者检查 .queue-lock 后重试。');
      // Reap only an aged, definitely dead owner. A per-owner inode flock
      // serializes new-runtime reapers; revalidate before unlinking.
      if (owner && age > 5000 && !isRecordedProcessAlive(owner.pid, owner.command)) {
        spawnSync('python3', [helper('./queue-reap.py'), lock],
          { input: JSON.stringify(owner), stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000 });
      }
      await retry(attempt);
    }
    // Every decisive write fences itself using the generation-local source.
    // A post-commit ownership test is not a reason to reject a committed row.
    held = { lock, token, owns, assert() { if (!owns()) throw new QueueLockLost(); } };
    try {
      held.assert();
      return fn();
    } finally { held = undefined; }
  } finally {
    if (owns()) {
      // Release by directory fd, not by the mutable owner pathname after the
      // generation check. The helper checks the unique expected owner again.
      const released = spawnSync('python3', [helper('./queue-reap.py'), lock, '--release'],
        { input: JSON.stringify(identity), stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000 });
      if (released.error) throw released.error;
      if (owns()) throw new Error('槽位锁释放失败，拒绝遗留活 owner。');
    }
    if (staged) {
      try { unlinkSync(join(temp, 'owner.json')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      try { rmdirSync(temp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
}
export function queueRows() {
  if (!existsSync(runsDir())) return [];
  return readdirSync(runsDir()).filter(n => n.endsWith('.queue.json')).map(n => read(join(runsDir(), n))).filter(Boolean);
}
function refreshedRows() {
  const rows = queueRows();
  prefetchProcessCommands(rows.filter(row => live.has(row.state)).flatMap(row => [row.pid, ...(row.waiters || []).map(w => w.pid)]));
  return rows.map(row => {
    if (!live.has(row.state)) return row;
    const rec = read(join(runsDir(), `${row.runId}.json`));
    if (rec?.status === 'parked' && rec.parkRelease) return row;
    if ((rec && ['done', 'failed', 'stopped', 'blocked'].includes(rec.status)) ||
        (!isRecordedProcessAlive(row.pid, row.command) && !isRecordedProcessAlive(rec?.childPid, rec?.childCommand))) {
      row.state = rec?.status && rec.status !== 'running' ? rec.status : 'failed';
      row.finishedAt = Date.now(); write(row);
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
function poolCapacity(pool) {
  return Number(process.env[pool === 'light' ? 'FLEET_LIGHT_CAPACITY' : 'FLEET_CODE_CAPACITY'] || (pool === 'light' ? 10 : 4));
}
export async function registerQueue(rec, warn = console.error) {
  const quote = s => "'" + String(s).replaceAll("'", "'\\''") + "'";
  let category = 'registration';
  try {
    return await locked(() => withProcessSnapshot(() => {
      const rows = refreshedRows();
      const object = taskObject(rec.briefPath);
      const identity = taskIdentity(rec);
      const row = { parkProtocol: 2, runId: rec.runId, name: rec.name, pid: process.pid, command: processCommand(process.pid),
        machine: hostname(), model: rec.model, briefPath: rec.briefPath, object, ...identity, after: object?.after,
        watchSeat: rec.watchSeat, parentRunId: rec.parentRunId,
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
        const sameName = row.name && row.name === other.name;
        const previousReport = outputs.length && (other.reportPath ?? read(join(runsDir(), other.runId + '.json'))?.reportPath);
        if (sameName || (outputs.length && artifacts(other.briefPath, previousReport).some(path => outputs.includes(path)))) {
          category = 'artifact-conflict';
          throw new Error(`任务名或报告与运行中任务冲突：${other.name || other.runId}。`);
        }
      }
      if (row.after && !dependency(rows, row.after)) {
        category = 'missing-predecessor';
        throw new Error(`--after 找不到前置单 ${row.after}。如已生成 brief，先运行：fleet-go relaunch ${quote(row.after)}`);
      }
      for (const other of rows) {
        if (!object || !other.object || other.runId === row.runId) continue;
        if (live.has(other.state) && pathsOverlap(object.writes, other.object.writes) && !follows(rows, row, other)) {
          const pairs = object.writes.flatMap(a => other.object.writes.filter(b => pathsOverlap([a], [b])).map(b => `${a} ↔ ${b}`));
          if (strict) category = 'write-overlap';
          if (strict) throw new Error(`可写路径重叠：${other.name || other.runId}\n${pairs.join('\n')}\nfleet-go relaunch ${quote(row.name)} --worktree\nfleet-go relaunch ${quote(row.name)} --after ${quote(other.name || other.runId)}`);
          warn(`提示：可写路径重叠：${other.name || other.runId}，${pairs.join('、')}。`);
        }
        if ((live.has(other.state) || Date.now() - (other.finishedAt || other.createdAt) < 86_400_000) &&
            object.question && object.repo === other.object.repo && object.environment === other.object.environment &&
            object.question.trim() === other.object.question?.trim() && (object.window ?? '') === (other.object.window ?? '') &&
            other.name !== row.name && !follows(rows, row, other)) {
          if (strict) category = 'duplicate-target';
          if (strict) throw new Error(`重复问题：${other.name || other.runId}。运行：fleet say ${quote(other.name || other.runId)} '请接续该目标'`);
          warn(`提示：重复问题：${other.name || other.runId}，可用独立名称区分。`);
        }
      }
      write(row);
      return row;
    }));
  } catch (error) {
    let attempt;
    try { attempt = rec.briefPath && read(rec.briefPath.replace(/\.md$/, '.json'))?.attemptId; } catch {}
    if (!process.env.AGENT_FLEET_RUNS_DIR || process.env.AGENT_FLEET_GATE_REJECTS) {
      spawnSync('python3', [fileURLToPath(new URL('./gate-reject.py', import.meta.url)), attempt || randomUUID(),
        'queue', category, rec.name || '',], { input: error.message, stdio: ['pipe', 'ignore', 'ignore'] });
    }
    error.dispatchRejected = true;
    throw error;
  }
}
export function saveCodexQuota(rateLimits) {
  mkdirSync(runsDir(), { recursive: true });
  const windows = [rateLimits?.primary, rateLimits?.secondary].filter(Boolean);
  const usedPercent = Math.max(0, ...windows.map(w => Number(w.usedPercent) || 0));
  const resetsAt = Math.max(0, ...windows.filter(w => Number(w.usedPercent) > 80).map(w => Number(w.resetsAt) || 0));
  const path = join(runsDir(), 'codex-quota.json'), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ usedPercent, resetsAt, updatedAt: Date.now() })); renameSync(tmp, path);
}
export function compatibleParkWriters() {
  const rows = queueRows();
  if (rows.some(row => live.has(row.state) && row.parkProtocol !== 2)) return false;
  const known = new Set(rows.filter(row => row.parkProtocol === 2).map(row => row.runId));
  for (const name of readdirSync(runsDir())) {
    if (!isRunStateFile(name) && !name.endsWith('.pid.json')) continue;
    if (known.has(name.replace(/(?:\.pid)?\.json$/, ''))) continue;
    const rec = read(join(runsDir(), name));
    if (!rec || known.has(rec.slotRunId)) continue;
    if (rec.detach && live.has(rec.status)) return false;
    if (name.endsWith('.pid.json') && !rec.finished && isRecordedProcessAlive(rec.pid, rec.command)) return false;
  }
  return true;
}
export function ownsWake(row, generation) {
  return row?.wakeGeneration === generation && row.pid === process.pid && row.command === processCommand(process.pid);
}
export async function acquireSlot(id, wakeGeneration) {
  return locked(() => withProcessSnapshot(() => {
    const rows = refreshedRows(), row = rows.find(r => r.runId === id);
    if (wakeGeneration !== undefined && !ownsWake(row, wakeGeneration)) return false;
    if (!row || row.state !== 'queued') return row?.state === 'running';
    const dep = row.after && dependency(rows, row.after);
    if (dep && live.has(dep.state)) return false;
    const quota = read(join(runsDir(), 'codex-quota.json'));
    const quotaLimit = process.env.FLEET_CODEX_QUOTA_LIMIT || (process.env.FLEET_STRICT === '1' ? '90' : '');
    const quotaLimited = quota && (!quota.resetsAt || quota.resetsAt * 1000 > Date.now()) &&
      (quota.usedPercent >= 100 || (quotaLimit && quota.usedPercent > Number(quotaLimit)));
    if (/^gpt-/.test(row.model) && quotaLimited) return false;
    if (row.readonly) { row.state = 'running'; row.startedAt ??= Date.now(); write(row); return true; }
    const pool = slotPool(row.model);
    const totalOverride = process.env.FLEET_SLOT_CAPACITY;
    const samePool = r => totalOverride || slotPool(r.model) === pool;
    const capacity = totalOverride ? Number(totalOverride) : poolCapacity(pool);
    const active = rows.filter(r => r.state === 'running' && !r.readonly && samePool(r)).length;
    if (active >= capacity) return false;
    // Older detached/foreground runs also occupy slots, without double-counting supervised children.
    const known = new Set(rows.map(r => r.runId));
    const legacy = new Set();
    const registeredPids = new Set(rows.filter(r => live.has(r.state)).map(r => r.pid));
    for (const name of readdirSync(runsDir()).filter(n => n.endsWith('.pid.json') || isRunStateFile(n))) {
      const fileId = name.replace(/(?:\.pid)?\.json$/, '');
      if (known.has(fileId)) continue;
      const rec = read(join(runsDir(), name));
      const runId = rec?.runId || name.replace(/\.pid\.json$/, '');
      if (!rec || known.has(runId) || known.has(rec?.slotRunId) || registeredPids.has(rec.pid) || (rec.detach ? rec.status !== 'running' : !name.endsWith('.pid.json') || rec.finished)) continue;
      if (!taskIdentity(rec).readonly && samePool(rec) && isRecordedProcessAlive(rec.pid, rec.command)) legacy.add(runId);
    }
    if (active + legacy.size >= capacity) return false;
    const earlier = rows.some(r => r.state === 'queued' && !r.readonly && slotPool(r.model) === pool &&
      (r.createdAt < row.createdAt || (r.createdAt === row.createdAt && r.runId < row.runId)) &&
      (!r.after || !live.has(dependency(rows, r.after)?.state)) &&
      !(/^gpt-/.test(r.model) && quotaLimited));
    if (earlier) return false;
    row.state = 'running'; row.startedAt = Date.now(); write(row); return true;
  }));
}
// Step 4 calls this only after parking the executor, and reacquires before waking it.
export async function setSlotState(id, state) {
  if (!['parked', 'queued', 'done', 'failed', 'stopped', 'blocked'].includes(state)) throw new Error('无效槽位状态。');
  return locked(() => {
    const row = queueRecord(id);
    if (!row) return;
    row.state = state;
    if (!live.has(state)) row.finishedAt = Date.now();
    write(row);
  });
}
// A parked generation has no live PID. Serialize its stop/wake ownership with admission.
export function claimReleasedPark(id, generation, transition) {
  return locked(() => {
    const rec = read(join(runsDir(), id + '.json'));
    if (rec?.status !== 'parked' || rec.parkRelease?.parkedAt !== generation) return null;
    const row = queueRecord(id);
    if (!row) throw new Error('等待记录缺少队列行');
    const owner = { pid: process.pid, command: processCommand(process.pid) };
    // The fenced rename is the claim. Detach state is its projection. After
    // a crash in this gap only a successor observing a dead owner may repair it.
    if (row.wakeGeneration === generation && isRecordedProcessAlive(row.pid, row.command)) return null;
    write({ ...row, ...owner, wakeGeneration: generation, state: 'queued' });
    return transition(rec, owner);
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
    row.waiters = [...(row.waiters || []), { token, pid: process.pid, command: processCommand(process.pid) }];
    row.state = 'waiting'; write(row); return true;
  });
  return async () => {
    if (!released) return;
    const resume = await locked(() => {
      const row = queueRecord(id);
      if (!row || row.state !== 'waiting') return false;
      row.waiters = row.waiters.filter(w => w.token !== token && isRecordedProcessAlive(w.pid, w.command));
      if (row.waiters.length) { write(row); return false; }
      row.state = 'queued'; write(row); return true;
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
