// Host-local task identity admission. A durable, stable-inode flock serializes
// initial registration and stop intent, independently of the provider slots.
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runsDir } from './progress.mjs';
import { isRecordedProcessAlive, isRunStateFile } from './pid.mjs';

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function paths(id) {
  const dir = join(runsDir(), '.task-admission');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(id).digest('hex');
  return [join(dir, key + '.lock'), join(dir, key + '.json')];
}
async function locked(id, fn) {
  const [lock, path] = paths(id);
  const fd = openSync(lock, 'a+', 0o600);
  try {
    const helper = spawn('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    const [code] = await once(helper, 'exit');
    if (code !== 0) throw new Error('无法取得任务启动锁');
    const state = read(path) || {};
    const save = () => {
      const tmp = path + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, path);
    };
    return await fn(state, save);
  } finally { closeSync(fd); }
}
const live = new Set(['queued', 'running', 'parked', 'waiting', 'abnormal']);
function records(id) {
  const dir = runsDir();
  const rows = [];
  for (const n of readdirSync(dir)) {
    if (!isRunStateFile(n) && !n.endsWith('.queue.json')) continue;
    let raw;
    try { raw = readFileSync(join(dir, n), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    // Fast substring prefilter skips JSON.parse for 99%+ unrelated run records.
    if (!raw.includes(id)) continue;
    const row = JSON.parse(raw);
    if (row?.taskId === id) rows.push(row);
  }
  // Prefer the supervisor state, including its worker identity, over queue metadata.
  const unique = new Map();
  for (const row of rows) if (!unique.has(row.runId) || row.detach) unique.set(row.runId, row);
  return [...unique.values()];
}
function active(r) {
  return ((live.has(r.status || r.state) || (r.detach && !r.admissionReleased)) &&
    isRecordedProcessAlive(r.pid, r.command)) || isRecordedProcessAlive(r.childPid, r.childCommand);
}
export async function admitTask(rec, register, { autoSource } = {}) {
  if (!rec.taskId) {
    if (autoSource) throw new Error('自动换线缺少任务 ID');
    return register();
  }
  return locked(rec.taskId, async (state, save) => {
    if (rec.dispatchAttempt && rec.briefPath) {
      const meta = read(rec.briefPath.replace(/\.md$/, '.json'));
      if (meta?.attemptId !== rec.dispatchAttempt || meta?.task_id !== rec.taskId) throw new Error('派单元数据已经变化');
      if (meta.to === 'gpt' && ['terra', 'sol'].includes(meta.tier) && !rec.resumedFrom) {
        rec[meta.tier + 'Dispatch'] = true;
      }
      if (autoSource && meta.reroute_reason) rec.rerouteReason = meta.reroute_reason;
    }
    const rows = records(rec.taskId);
    if (rows.some(active)) throw new Error('同 taskId 已有活 run，拒绝重复启动');
    if (state.lastRun && state.lastRun !== rec.runId && !rows.some(r => r.runId === state.lastRun)) {
      // Archived terminal history is fine for a manual launch, but a missing
      // active reservation is not affirmative proof that its owner died.
      if (isRecordedProcessAlive(state.pid, state.command)) throw new Error('同 taskId 启动预约仍活跃');
    }
    if (autoSource) {
      const source = rows.find(r => r.runId === autoSource);
      // Earlier releases only allowed the first run to hand off. A later
      // fresh Codex dispatch can hand off too, with one durable use per task.
      if (state.stopped || state.lastRun !== autoSource || state.autoFallbackRun ||
          rows.some(r => r.autoFallbackFrom) || (!(source?.terraDispatch || source?.solDispatch) && state.count !== 1))
        throw new Error('自动换线已停止或历史不唯一');
      const check = spawnSync('python3', [fileURLToPath(new URL('./auto-fallback.py', import.meta.url)), '--check', autoSource, rec.briefPath],
        { stdio: ['ignore', 'ignore', 'ignore'] });
      if (check.status !== 0) throw new Error('自动换线来源或当前调遣令不再满足');
    }
    // Persist the reservation before publishing running state. A failed
    // registration invalidates first-run eligibility rather than guessing.
    if (autoSource) {
      rec.autoFallbackFrom = autoSource;
      state.autoFallbackRun = rec.runId;
      state.autoFallbackSource = autoSource;
    }
    rec.firstTaskAdmission = !state.lastRun && rows.length === 0;
    if (!rec.firstTaskAdmission) { delete rec.firstAttemptId; delete rec.firstRoute; }
    state.lastRun = rec.runId;
    state.count = (state.count || 0) + 1;
    state.pid = rec.pid;
    state.command = rec.command;
    save();
    return register();
  });
}
// A queued automatic handoff must still be allowed when it actually starts.
export async function startTask(rec, start) {
  if (!rec.taskId) return start();
  return locked(rec.taskId, (state) => {
    if (state.lastRun !== rec.runId) throw new Error('任务启动预约已失效');
    if (rec.dispatchAttempt && rec.briefPath) {
      const meta = read(rec.briefPath.replace(/\.md$/, '.json'));
      if (meta?.attemptId !== rec.dispatchAttempt || meta?.task_id !== rec.taskId) throw new Error('任务启动前派单元数据已经变化');
    }
    if (rec.autoFallbackFrom) {
      if (state.stopped) throw new Error('自动换线已停止');
      const check = spawnSync('python3', [fileURLToPath(new URL('./auto-fallback.py', import.meta.url)), '--check', rec.autoFallbackFrom, rec.briefPath, rec.runId],
        { stdio: ['ignore', 'ignore', 'ignore'] });
      if (check.status !== 0) throw new Error('自动换线启动前调遣令或历史已变化');
    }
    return start();
  });
}
export async function stopTask(rec, stopRun) {
  if (!rec.taskId) return stopRun(rec);
  const targets = await locked(rec.taskId, (state, save) => {
    state.stopped = true; save(); // durable even if the original run is terminal
    const rows = records(rec.taskId).filter(r => r.runId === rec.runId || active(r));
    if (!rows.some(r => r.runId === rec.runId)) rows.push(rec);
    for (const r of rows) writeFileSync(join(runsDir(), r.runId + '.stop'), 'stop');
    return rows;
  });
  const results = await Promise.all(targets.map(stopRun));
  const stoppedJobs = results.flatMap(r => Array.isArray(r.stoppedJobs) ? r.stoppedJobs : []);
  return {
    runId: rec.runId,
    signaled: results.some(r => r.signaled),
    exited: results.every(r => r.exited),
    ...(stoppedJobs.length ? { stoppedJobs } : {}),
  };
}

// The worker must not execute if its supervisor died between spawn() and
// recording childPid. IPC disconnect before the admission receipt is fatal.
export async function awaitWorkerAdmission() {
  if (process.env.FLEET_EXECUTION_ADMISSION !== '1') return;
  delete process.env.FLEET_EXECUTION_ADMISSION;
  if (!process.connected) throw new Error('监督器未确认任务启动');
  await new Promise((resolve, reject) => {
    const cleanup = () => { process.off('message', message); process.off('disconnect', disconnected); };
    const disconnected = () => { cleanup(); reject(new Error('监督器在任务启动确认前退出')); };
    const message = msg => { if (msg?.executionAdmitted !== true) return; cleanup(); resolve(); };
    process.on('message', message);
    process.once('disconnect', disconnected);
    process.send({ executionReady: true });
  });
}
