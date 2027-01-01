import { deferredMessages } from './inbox.mjs';
import { mainCommand } from './standby.mjs';
import { notifySchedule } from './schedule.mjs';
import { splitShortArgs } from './shortcuts.mjs';
import { cleanupOwnedProcesses } from './owned-process.mjs';
import { cleanupDesktop, prepareDesktopSnapshot } from './gemini-app.mjs';
import { interruptionRetries } from './interruption.mjs';
import { pushReceiptCount } from './code-continue.mjs';
import { createRescue, rescueScope } from './rescue.mjs';
import { artifactFingerprint } from './external-supervision.mjs';
import { liveChildren } from './manager-guard.mjs';
import { heartbeatWaiter } from './waiters.mjs';
import { askOverdueMs, pendingFor, repliedAskIds } from './requests.mjs';
import { publishDispatchEvent } from './dispatch-notice.mjs';
import { boardStore, dispatchBoard, ownerName, recordedOwner, taskOwner } from './dispatch-board.mjs';
import { briefMetadata, lineName, runLine } from './run-line.mjs';
import { health } from './health.mjs';
import { indexedRecords } from './status-index.mjs';
import { finishCleanup, appendResidual } from './auto-clean.mjs';
import { readProgress, reportProgress, progressLimiter } from './live-progress.mjs';
import { isCodexModel } from './model-family.mjs';
import { dispatchSession, watchBinding, watchRequest, readYield, resolveYield, findJobsForRun, stopJobsForRun } from './yield.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, watch, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runsDir } from './progress.mjs';
import { findArchivedFile } from './runs-archive.mjs';
import { assertSafeToSignal, isPidAlive, isRecordedProcessAlive, isRunStateFile, sameCwd, signalProcessTree, processCommand, collectDescendantPids, readPidPpidTable, readPidRecord, writePidRecord, patchPidRecord, ownsRunState } from './pid.mjs';
import { buildBrief, formatBriefHuman, redactEvidence, snapshotGit, inspectGit, fillReport } from './brief.mjs';
import { recordRun } from './ledger.mjs';
import { registerAndAdmit, acquireSlot, queueRecord, setSlotState, queueEvent, taskIdentity, releaseParentSlot, slotRetryDelay } from './queue.mjs';
import { formatModelWithChannel, rewriteArgsForCandidate } from './executor-caps.mjs';
import { queueChildEnv } from './env.mjs';
import { confirmReroute, decideReroute, REROUTE_CHECK_MS } from './queue-reroute.mjs';
import { admitTask, startTask, stopTask } from './task-admission.mjs';
import { HANDOFF_PROMPT, INTERRUPTION_PROMPT, interruptedExit, hasRefusalOrAuthEvidence, classifyRunnerErrorChannel, isFailureSignal, makeFailureSignal } from './failure-signal.mjs';

const stopPath = (id) => join(runsDir(), `${id}.stop`);
export const statePath = (id) => join(runsDir(), `${id}.json`);
function backfillReport(rec) {
  if (!rec.dispatchRejected && !['running', 'queued', 'parked', 'waiting'].includes(rec.status) && fillReport(rec.reportPath, rec.resultPath)) {
    if (rec.brief && !Array.isArray(rec.brief)) rec.brief.reportBackfilled = true;
    if (rec.output !== undefined) {
      try { const value = JSON.parse(rec.output); value.reportBackfilled = true; rec.output = `${JSON.stringify(value)}\n`; }
      catch { rec.output += '\nREPORT 由 result 回填\n'; }
    }
  }
}
export function writeState(rec, { notice = true } = {}) {
  backfillReport(rec);
  const path = statePath(rec.runId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
  recordRun(rec); // 先完成终态记账，避免等待者读到新状态却找不到对应台账。
  renameSync(tmp, path);
  if (notice) publishDispatchEvent(rec, 'terminal');
}
export function readState(id, { includeArchive = false } = {}) {
  const path = statePath(id);
  try {
    const rec = JSON.parse(readFileSync(path, 'utf8'));
    return rec.detach ? rec : null;
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (!includeArchive) return null; // archive/move during directory scan
      const archived = findArchivedFile(`${id}.json`);
      if (!archived) return null;
      try {
        const rec = JSON.parse(readFileSync(archived, 'utf8'));
        if (!rec?.detach) return null;
        const archDir = dirname(archived);
        const logCandidate = join(archDir, `${id}.log`);
        const resCandidate = join(archDir, `${id}.result.md`);
        return {
          ...rec,
          archived: true,
          ...(rec.logPath && !existsSync(rec.logPath) && existsSync(logCandidate) ? { logPath: logCandidate } : {}),
          ...(rec.resultPath && !existsSync(rec.resultPath) && existsSync(resCandidate) ? { resultPath: resCandidate } : {}),
        };
      } catch {
        return null;
      }
    }
    throw err;
  }
}
export function detachedState(rec, { cmdCache = null, verifyTtlMs = 30_000 } = {}) {
  if (rec.status !== 'running') return rec.status;
  if (!isRecordedProcessAlive(rec.pid, rec.command, { cmdCache, verifyTtlMs }) || Date.now() - Date.parse(rec.heartbeatAt) >= 90_000) return 'abnormal';
  const queueState = queueRecord(rec.runId)?.state;
  if (['queued', 'parked', 'waiting'].includes(queueState)) return queueState;
  if (rec.agyQueue?.waiting) return 'queued';
  return 'running';
}
/**
 * 状态还写着 running,但监督进程和执行进程都已不在(含 pid 被别的进程复用):没人会再写终态了,
 * 由读到它的人补写,之后它按普通终态记录 24 小时后退出 status 列表。
 * 进程还活着只是心跳过期、或监督进程已死但执行进程还在跑,仍是 abnormal(要人处理),不动。
 * status 默认 failed;用户要求停止一个已死任务时传 'stopped'。返回最新记录。
 */
export function reconcileDetached(rec, { status = 'failed', reason, cmdCache = null, verifyTtlMs = 30_000 } = {}) {
  const eligible = r => r && (r.status === 'running' || (status === 'stopped' && ['blocked', 'parked'].includes(r.status)));
  if (!eligible(rec)) return rec;
  if (isRecordedProcessAlive(rec.pid, rec.command, { cmdCache, verifyTtlMs })) return rec;
  if (rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand, { cmdCache, verifyTtlMs })) return rec;
  const fresh = readState(rec.runId);
  if (!eligible(fresh) || isRecordedProcessAlive(fresh.pid, fresh.command) ||
      (fresh.childPid && isRecordedProcessAlive(fresh.childPid, fresh.childCommand))) return fresh ?? rec;
  const stopped = status === 'stopped';
  const error = reason ?? `监督进程与执行进程均已不存在，任务异常终止；最后心跳 ${fresh.heartbeatAt}`;
  const finishedAt = Number.isFinite(Date.parse(fresh.heartbeatAt ?? '')) ? fresh.heartbeatAt : new Date().toISOString();
  const snapshotPath = join(runsDir(), `${fresh.runId}.dead-snapshot.json`);
  try { writeFileSync(snapshotPath, JSON.stringify(fresh) + '\n', { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const failureSignal = makeFailureSignal({ code: stopped ? 'stopped' : 'zombie', raw: error, source: 'detach' });
  const next = { ...fresh, snapshotPath, status, verdict: stopped ? 'stopped' : 'fail', exitCode: 1, finishedAt, abnormalExit: true, error, failureSignal };
  next.brief = buildBrief({ model: next.model, tier: next.model, ok: false, stopped, error, failureSignal,
    resultPath: next.resultPath, logPath: next.logPath, durationMs: Date.parse(finishedAt) - Date.parse(next.startedAt) });
  try {
    if (next.resultPath && !existsSync(next.resultPath)) writeFileSync(next.resultPath, `${error}\n`);
    if (next.logPath && existsSync(next.logPath)) appendFileSync(next.logPath, `[agent-fleet] done error ${status} (reconciled)\n`);
  } catch { /* 结果/日志文件写不了不影响补写终态 */ }
  if (stopped) {
    const pending = readYield(fresh.runId);
    if (pending?.type === 'park' && !pending.resolvedAt)
      resolveYield(fresh.runId, pending, { status: 'stopped', reason: 'stop-dead', terminalStatus: 'stopped' });
  }
  writeState(next);
  return next;
}
export function listDetached({ indexed = false, active = false, filenames } = {}) {
  if (!existsSync(runsDir())) return [];
  // A run state file is <runId>.json and runIds contain no dot; <runId>.queue/stages/job/pid.json are companions.
  const names = (filenames ?? readdirSync(runsDir())).filter(isRunStateFile);
  const read = n => readState(n.slice(0, -5));
  return indexed ? indexedRecords(names, read, 'detached', { active }) : names.map(read).filter(Boolean);
}
export function resolveDetached(spec, cwd = process.cwd(), { includeArchive = false, taskIds = false } = {}) {
  if (spec !== 'latest') {
    if (/^[\w-]+$/.test(spec) && readState(spec, { includeArchive })?.runId === spec) return spec;
    const records = listDetached();
    if (records.some(r => r.runId === spec)) return spec;
    // An exact task may have several attempts. Never guess between live attempts.
    const task = taskIds ? records.filter(r => spec && r.taskId === spec) : [];
    if (task.length) {
      if (records.some(r => r.name === spec && r.taskId !== spec)) throw new Error('任务编号与其他任务名冲突，请用完整 runId。');
      const active = task.filter(r => ['running', 'queued', 'parked', 'waiting'].includes(r.status));
      if (active.length > 1) throw new Error('任务有多个活动记录，请用完整 runId。');
      return (active[0] ?? task.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]).runId;
    }
    const shortRun = taskIds && /^[0-9a-f]{8}$/i.test(spec);
    const matches = records.filter(r => (shortRun && r.runId.endsWith('-detach-' + spec)) || r.name === spec || r.runId.startsWith(spec) || (spec.startsWith('detach-') && r.runId.endsWith(spec)));
    if (matches.length === 1) return matches[0].runId;
    const hasResumeChain = matches.some(r => r.resumedFrom || r.autoFallbackPending) || (matches[0]?.taskId && matches.every(r => r.taskId === matches[0].taskId));
    if (matches.length > 1 && matches.every(r => r.name === spec && (r.model?.startsWith('grok-cli:') || isCodexModel(r.model) || hasResumeChain))) {
      const active = matches.filter(r => ['running', 'queued', 'parked', 'waiting'].includes(detachedState(r)));
      if (active.length === 1) return active[0].runId;
      if (!active.length) return matches.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0].runId;
    }
    if (matches.length > 1) throw new Error(`任务匹配不唯一 ${spec}；请用完整 runId。`);
    return spec;
  }
  const rec = listDetached().filter(r => sameCwd(r.cwd, cwd))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (!rec) throw new Error('当前目录没有 detach 任务。');
  return rec.runId;
}

export const launchDetached = (cli, args, options) => mainCommand({ ...options, launch:true }, () => launchUnderLease(cli, args, options));
async function launchUnderLease(cli, args, { cwd, model, briefPath, name, reportPath, effort, review = false, auth, actions, noWait = false, resumedFrom = null, taskId = null, explicitRoute = undefined, requestedRoute = null, rerouteReason = null }) {
  const launcherParent = process.ppid;
  const claudeTool = Boolean(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
  mkdirSync(runsDir(), { recursive: true });
  const timerRun = process.env.FLEET_WATCH_TIMER_RUN;
  if (timerRun && !/^timer-[a-f0-9]{64}$/.test(timerRun)) throw new Error('无效的定时 runId');
  const runId = timerRun || `${new Date().toISOString().replace(/[:.]/g, '-')}-detach-${randomUUID().slice(0, 8)}`;
  const base = join(runsDir(), runId);
  const identity = taskIdentity({ briefPath, review, auth, actions, taskId, explicitRoute, requestedRoute, rerouteReason });
  if (process.env.FLEET_DISPATCH_TASK && identity.taskId !== process.env.FLEET_DISPATCH_TASK) throw new Error('派单 taskId 与 brief 元数据不一致');
  if (process.env.FLEET_DISPATCH_ATTEMPT && briefPath) {
    const meta = JSON.parse(readFileSync(briefPath.replace(/\.md$/, '.json'), 'utf8'));
    if (meta.attemptId !== process.env.FLEET_DISPATCH_ATTEMPT) throw new Error('派单 attemptId 已变更，拒绝过期启动');
  }
  const envExplicit = process.env.FLEET_EXPLICIT_ROUTE === '0' ? false : process.env.FLEET_EXPLICIT_ROUTE === '1' ? true : undefined;
  const resolvedExplicit = typeof explicitRoute === 'boolean'
    ? explicitRoute
    : (typeof identity.explicitRoute === 'boolean' ? identity.explicitRoute : (typeof envExplicit === 'boolean' ? envExplicit : true));
  const resolvedRequested = identity.requestedRoute || requestedRoute || process.env.FLEET_REQUESTED_ROUTE || null;
  const resolvedRerouteReason = identity.rerouteReason || rerouteReason || process.env.FLEET_REROUTE_REASON || null;
  const rec = { parentRunId: process.env.FLEET_SLOT_RUN_ID || process.env.FLEET_DETACHED_RUN_ID || process.env.FLEET_PARENT_RUN_ID || null, ...identity, explicitRoute: resolvedExplicit, ...(resolvedRequested ? { requestedRoute: resolvedRequested } : {}), ...(resolvedRerouteReason ? { rerouteReason: resolvedRerouteReason } : {}), dispatchAttempt: process.env.FLEET_DISPATCH_ATTEMPT || null, detach: true, runId, status: 'running', pid: null, childPid: null,
    startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), finishedAt: null,
    exitCode: null, verdict: null, briefPath: briefPath ?? null, cwd, model, route: model ?? null, name: name ?? null, reportPath: reportPath ?? null, fallbackWarning: process.env.FLEET_FALLBACK_WARNING || null,
    ...(resumedFrom ? { resumedFrom } : {}),
    ...(args.includes('--handoff') ? { handoffOnly: true } : {}),
    ...(args.includes('--resume-session') ? { sessionId: args[args.indexOf('--resume-session') + 1] } : {}),
    ...(effort ? { tier: effort, [effort]: true } : {}),
    resultPath: `${base}.result.md`, logPath: `${base}.log` };
  rec.dispatchSession = dispatchSession();
  rec.waiterTrackingStartedAt = Date.now();
  const meta = briefMetadata(rec);
  rec.line = lineName(process.env.FLEET_LINE) || runLine(rec, meta);
  rec.watchLine = rec.line === 'unknown' ? null : rec.line;
  const previous = resumedFrom && readState(resumedFrom, { includeArchive: true });
  rec.dispatchOwner = (previous && recordedOwner(previous)) ||
    (meta?.dispatch_owner !== 'unknown' ? ownerName(meta?.dispatch_owner) : undefined) ||
    (process.env.FLEET_OWNER === 'auto' ? 'auto' : taskOwner() !== 'unknown' ? taskOwner() : 'auto');
  rec.dispatchBoardTracked = true;

  rec.watchSeat = watchRequest('bind', { run: runId, ...watchBinding(rec) });
  // 任务参数只经 IPC 传递，避免把 prompt 或认证参数留在进程命令行/状态文件。
  const fd = openSync(rec.logPath, 'a');
  let child;
  try {
    const superviseEnv = queueChildEnv();
    delete superviseEnv.FLEET_LAUNCH_META_PATH;
    delete superviseEnv.FLEET_EPOCH;
    delete superviseEnv.FLEET_STANDBY_JOB;
    child = spawn(process.execPath, [cli, '__supervise', runId], {
      detached: true, stdio: ['ignore', fd, fd, 'ipc'], env: superviseEnv,
    });
  } finally { closeSync(fd); }
  try {
    await new Promise((resolve, reject) => {
      const configured = Number(process.env.FLEET_DETACH_START_TIMEOUT_MS);
      const timeout = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : 120_000;
      let timer, settled = false;
      const finish = (error, warnings = []) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('exit', exited);
        child.off('message', message);
        // Retain the error listener until the IPC channel is closed.
        if (error) reject(error);
        else {
          for (const warning of warnings) console.error(warning);
          child.unref();
          resolve();
        }
      };
      const accepted = () => {
        try {
          const saved = readState(runId);
          // An initial heartbeat is NOT an admission receipt: registration may reject.
          return saved?.pid === child.pid && Boolean(saved.readyAt);
        } catch { return false; }
      };
      const exited = code => accepted() ? finish() : finish(new Error(`detach 监督进程启动失败 (${code})，runId=${runId}，见 ${rec.logPath}`));
      const message = msg => msg.ready ? finish(null, msg.warnings ?? []) : finish(new Error(msg.error || 'detach 启动失败'));
      child.once('error', finish);
      child.once('exit', exited);
      child.once('message', message);
      timer = setTimeout(() => {
        if (accepted()) {
          console.error(`[agent-fleet] ready IPC 超时，已回读启动回执 runId=${runId}`);
          finish();
        } else {
          // A slow supervisor may still consume the IPC message. Never report a
          // definitive failed launch or retry it while that process is alive.
          console.error(`[agent-fleet] 启动握手尚未确认 runId=${runId}，继续等待监督器回执；请勿重复派单。`);
          const check = () => {
            if (accepted()) finish();
            else timer = setTimeout(check, 1000);
          };
          timer = setTimeout(check, 1000);
        }
      }, timeout);
      child.send({ rec, args }, err => { if (err) accepted() ? finish() : finish(err); });
    });
  } catch (err) {
    if (child.connected) child.disconnect();
    child.unref();
    throw err;
  }
  if (noWait || !claudeTool) { if (child.connected) child.disconnect(); }
  else {
    const guard = setTimeout(() => {
      if (process.ppid === 1 || process.ppid !== launcherParent) {
        const warning = detachedLaunchWarning(runId);
        process.stderr.write(`${warning}\n`);
        if (child.connected) child.send({ launchDetached: true }, () => {
          if (child.connected) child.disconnect();
        });
      } else if (child.connected) child.disconnect();
    }, 1500);
    guard.unref();
  }
  if (rec.dispatchOwner !== 'unknown') {
    try {
      const actor = taskOwner();
      if (actor === rec.dispatchOwner) boardStore('board-heartbeat', { owner: actor });
      if (actor !== 'unknown' && (meta?.rework_task_id || meta?.rework_brief)) {
        const old = dispatchBoard().find(row => row.id !== rec.taskId &&
          (meta.rework_task_id ? row.id === meta.rework_task_id : row.briefPath === meta.rework_brief));
        if (old && !old.endedAt && old.owner === actor) {
          boardStore('board-update', { actor, tasks: [old], mode: 'superseded', successor: rec.taskId || runId });
        }
      }
    } catch (error) {
      console.error(`[agent-fleet] 派单 ${runId} 已接收，处置记录更新失败：${redactEvidence(error.message)}`);
    }
  }
  if (noWait) {
    console.log(`runId: ${runId}\nstatus: ${statePath(runId)}\nresult: ${rec.resultPath}\nlog: ${rec.logPath}`);
    console.error(`重挂监听：${dispatchRehang(rec, runId)}`);
  }
  return runId;
}

function detachedLaunchWarning(runId) {
  return `[agent-fleet] runId: ${runId} 检测到脱离启动：命令里可能带了 &/nohup，完成不会通知、任务列表看不到；请另开一条 Bash 用 fleet wait ${runId} 且 run_in_background:true 挂上通知，不要杀掉重派。`;
}

export function killGroup(pid, signal) {
  if (!pid) return;
  // 子孙可能自行建组；先按精确 PID 树收集，再杀执行进程组，不按名字清理。
  if (isPidAlive(pid)) signalProcessTree(pid, signal);
  try { process.kill(-pid, signal); } catch (err) { if (err.code === 'EPERM') console.error(`[agent-fleet] killGroup EPERM ${pid} ${signal}`); else if (err.code !== 'ESRCH') throw err; }
}
// The supervisor owns the slot across worker restarts. Never overlap a
// surviving provider or tool, even if the worker that spawned it was killed.
function workerGone(pid) {
  try { process.kill(-pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export async function supervise(cli, { heartbeatMs = 10_000, now = Date.now } = {}) {
  process.on('SIGHUP', () => {});
  process.on('error', err => {
    if (err.code === 'EPIPE' || err.code === 'ERR_IPC_CHANNEL_CLOSED') console.error(`[agent-fleet] 父 IPC 已断开: ${err.code}`);
    else throw err;
  });
  // Launcher IPC only carries the dispatch and receipt. The supervisor owns the queue.
  process.on('disconnect', () => console.error('[agent-fleet] 父 IPC 已断开'));
  let stopping = false;
  let child;
  let rec;
  let timer;
  let killTimer;
  let summary;
  let output;
  let stoppedDescendants = [];
  const forceStop = () => {
    for (const { pid, command } of stoppedDescendants) {
      if (command && processCommand(pid) === command) {
        try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      }
    }
    killGroup(child?.pid, 'SIGKILL');
  };
  const stop = () => {
    stopping = true;
    if (!child) return;
    if (!stoppedDescendants.length) stoppedDescendants = collectDescendantPids(child.pid, readPidPpidTable())
      .map(pid => ({ pid, command: processCommand(pid) }));
    killGroup(child.pid, 'SIGTERM');
    killTimer ??= setTimeout(forceStop, 1000);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    if (existsSync(stopPath(process.argv[3]))) stop();
    else console.error(`[agent-fleet] 忽略外部信号 ${signal}`);
  });
  const payload = await new Promise(resolve => {
    const disconnected = () => resolve(null);
    process.once('disconnect', disconnected);
    process.once('message', message => {
      process.off('disconnect', disconnected);
      resolve(message);
    });
  });
  if (!payload) return;
  if (process.env.FLEET_WATCH_TIMER_RUN) {
    const claimed = watchRequest('claim', { run: payload.rec.runId });
    delete process.env.FLEET_WATCH_TIMER_RUN;
    if (!claimed) {
      process.send?.({ ready: true });
      return;
    }
  }
  rec = { ...payload.rec, pid: process.pid, command: processCommand(process.pid) };
  process.env.FLEET_SLOT_RUN_ID = rec.runId;
  let stateWritten = false;
  let terminalWrittenAt = null;
  let retired = false;
  const stillOwnsRun = () => {
    if (retired) return false;
    if (!stateWritten) return true;
    if (ownsRunState(rec.runId, { pid: rec.pid }, terminalWrittenAt)) return true;
    retired = true;
    return false;
  };
  const beat = () => {
    if (!stillOwnsRun()) return false;
    rec.heartbeatAt = new Date().toISOString();
    writeState(rec, { notice: false });
    stateWritten = true;
    terminalWrittenAt = rec.finishedAt || null;
    return true;
  };
  try {
    await admitTask(rec, () => beat(), { autoSource: process.env.FLEET_AUTO_FALLBACK_SOURCE });
  } catch (err) {
    if (process.connected) process.send({ ready: false, error: '[fleet-queue-rejected] ' + redactEvidence(err.message) });
    return;
  }
  delete process.env.FLEET_AUTO_FALLBACK_SOURCE;
  delete process.env.FLEET_DISPATCH_TASK;
  delete process.env.FLEET_DISPATCH_ATTEMPT;
  delete process.env.FLEET_LAUNCH_META_PATH;
  process.on('message', msg => {
    if (!msg.launchDetached || rec.launchDetached || !stillOwnsRun()) return;
    rec.launchDetached = true;
    // 执行器输出由监督器串行写入，前插警告不会覆盖并发追加的日志。
    writeFileSync(rec.logPath, `${detachedLaunchWarning(rec.runId)}\n${readFileSync(rec.logPath, 'utf8')}`);
    beat();
  });
  if (existsSync('/usr/bin/caffeinate')) {
    const caffeine = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeine.on('error', err => console.error(`caffeinate: ${err.message}`));
    caffeine.unref();
  }
  const interruptions = interruptionRetries({ cwd: rec.cwd, reportPath: rec.reportPath, supervisor: true });
  let unsafeToResume = false, pendingRestart, rescue, originalArgs, note, fingerprint;
  let removeDesktopSnapshot, wrapperPid, providerPid;
  let idleTree, idleExit;
  const launchScope = rescueScope(rec);
  const rescuePaused = () => {
    const pending = readYield(rec.runId);
    return ['parked', 'queued', 'waiting'].includes(queueRecord(rec.runId)?.state) ||
      !!(rec.agyQueue?.waiting || rec.externalWait?.waiting || rec.desktopWaiting ||
         (pending && !pending.resolvedAt));
  };
  const artifacts = (includeResult = true) => {
    // Codex and Grok truncate the result file before starting a turn.
    const paths = [rec.reportPath, ...(readPidRecord(rec.runId)?.artifacts || [])];
    if (includeResult && statSync(rec.resultPath, { throwIfNoEntry:false })?.size) paths.push(rec.resultPath);
    return artifactFingerprint(paths);
  };
  const alert = reason => {
    const state = rescue.state;
    const tried = state.attempts.map(a => ({ retry:'重新启动', resume:'续跑', fresh:'换会话' })[a]);
    state.alert ??= state.reason + '，最后一步为' + state.step + '。已尝试' +
      (tried.join('、') || '检查进程和执行记录') + '。' + reason + '，请核对现场和写入回执后接手。';
  };
  const unsafeEvidence = () => {
    const pid = readPidRecord(rec.runId);
    return pid?.resumeBlocked || pid?.stopRequested || pid?.stopSignal || rec.continueStop ||
      hasRefusalOrAuthEvidence(rec.stderr) ||
      (rec.failureSignal && !['unknown','stopped'].includes(rec.failureSignal.code) &&
        !(idleExit && rec.failureSignal.code === 'timeout'));
  };
  const saveCheckpoint = action => {
    const path = join(runsDir(), rec.runId + '.supervision-checkpoint.json');
    const handoff = rec.reportPath && rec.reportPath.replace(/\.md$/, '') + '.checkpoint.md';
    const checkpoint = { ...rec.rescue, logPath:rec.logPath, reportPath:rec.reportPath,
      pushReceipts:pushReceiptCount(runsDir(), rec.runId),
      handoff:rec.reportPath && existsSync(handoff) ? handoff : undefined, action };
    writeFileSync(path, JSON.stringify(checkpoint) + '\n', { mode:0o600 });
    return path;
  };
  const permitted = () => !stopping && stillOwnsRun() && !existsSync(stopPath(rec.runId)) &&
    !unsafeToResume && !rescuePaused() && !unsafeEvidence() && !liveChildren(rec.runId).length &&
    !findJobsForRun(rec.runId).some(({rec:job}) => !job.finishedAt || job.status === 'running') &&
    launchScope && rescueScope(rec) === launchScope;
  const descendants = pid => collectDescendantPids(pid, readPidPpidTable());
  // Keep watching after worker exit. A provider can still be draining its pipes.
  const drain = async (pid, tree) => {
    const gone = () => workerGone(pid) && !tree.some(p => isPidAlive(p.pid));
    for (let i = 0; i < 90; i++) {
      if (gone()) return true;
      if (i === 70 && permitted()) {
        for (const p of tree) {
          if (p.command && processCommand(p.pid) === p.command && !descendants(p.pid).length && permitted())
            try { process.kill(p.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    alert('无法确认旧进程退出');
    beat();
    return false;
  };
  const sampleExternal = () => {
    if (!rescue || stopping || pendingRestart || summary || rec.finishedAt || child.exitCode !== null || child.signalCode) return;
    const at = now(), paused = rescuePaused();
    const updated = artifacts();
    if (fingerprint !== updated && !paused) rescue.observe({ kind:'产物更新' }, at);
    fingerprint = updated;
    const session = rec.threadId || rec.sessionId;
    const action = rescue.check(at, { paused, codex:isCodexModel(rec.model), session });
    rec.genericSupervision = { progressAt:rec.rescue.progressAt, hits:rec.rescue.alert ? ['stalled'] : [] };
    if (!action || !isRecordedProcessAlive(child.pid, rec.childCommand)) return;
    // Let agy's own idle timer hand off after shutdown, without racing it.
    if (wrapperPid && rec.briefPath && rec.rescue.reason === '20分钟无进展') return;
    if (unsafeToResume) {
      const { tool, activeMs, toolAt } = rec.rescue;
      return alert(tool ? tool + ' 已运行约' + Math.floor((activeMs-toolAt)/60000) + '分钟' : '执行状态不明');
    }
    if (action === 'alert' || !permitted() || (action === 'retry' && (rec.toolCalls || rec.stderr || readPidRecord(rec.runId)?.toolCalls)))
      return alert('无法安全重启或已用完自救次数');
    const pid = child.pid, ids = descendants(pid);
    if (ids.some(id => id !== wrapperPid && id !== providerPid)) return alert('仍有工具或未知子进程');
    const tree = [...ids, pid].map(pid => ({ pid, command:processCommand(pid) }));
    const checkpoint = saveCheckpoint(action);
    if (!beat()) return;
    const work = artifacts(false);
    if (!tree.every(p => p.command && processCommand(p.pid) === p.command) || !permitted() ||
        descendants(pid).some(id => !ids.includes(id))) return alert('执行现场已变化');
    process.kill(-pid, 'SIGTERM');
    pendingRestart = { action, session, checkpoint, work };
    pendingRestart.drained = drain(pid, tree).catch(() => { alert('无法核实旧进程'); return false; });
  };
  timer = setInterval(() => {
    if (!stillOwnsRun()) { stop(); return; }
    if (rec.finishedAt) return;
    try { sampleExternal(); }
    catch (error) { console.error(`[监督] ${error.message}`); }
    beat();
  }, heartbeatMs);
  try {
    writePidRecord(rec.runId, { pid: rec.pid, command: rec.command, model: rec.model, route: rec.route ?? rec.model ?? null, cwd: rec.cwd,
      startedAt: rec.startedAt, logPath: rec.logPath, finished: false });
    const warnings = [];
    const rewritableCommands = new Set(['code', 'copy', 'bulk', 'sonnet', 'opus', 'haiku', 'fable', 'grok-cli', 'openai']);
    const { admitted, rerouted } = await registerAndAdmit(rec, {
      warn: warning => warnings.push(redactEvidence(warning)),
      allowOverflowReroute: !rec.resumedFrom && !rec.autoFallbackFrom && !payload.args.includes('--resume-session') && rewritableCommands.has(payload.args[0]),
    });
    if (rerouted) {
      const rewritten = rewriteArgsForCandidate(payload.args, rerouted.candidate);
      payload.args = rewritten.args;
      rec.model = rewritten.model;
      rec.route = rewritten.route ?? rewritten.model;
      rec.overflowFrom = rerouted.fromModel;
      rec.rerouteReason = rerouted.ledgerNote;
      if (rewritten.tier) rec.tier = rewritten.tier;
      else delete rec.tier;
      try { patchPidRecord(rec.runId, { model: rec.model, route: rec.route }); } catch { /* ignore */ }
      const notice = rerouted.kind === 'disabled'
        ? `提示：${rerouted.fromChannel} 已停用，改派到 ${rerouted.candidate.label}（原因：${rerouted.reasonTag}，brief/授权/报告不变，判断耗时 ${rerouted.decisionMs.toFixed(1)}ms）。`
        : `提示：${rerouted.reason}，已自动改派到 ${rerouted.candidate.label}（原因：${rerouted.reasonTag}，brief/授权/报告不变，判断耗时 ${rerouted.decisionMs.toFixed(1)}ms）。`;
      warnings.push(notice);
      appendFileSync(rec.logPath, `[agent-fleet] ${rerouted.ledgerNote}（${rerouted.reason}，判断耗时 ${rerouted.decisionMs.toFixed(1)}ms）\n`);
      beat();
    }
    const acknowledge = () => {
      const actualLabel = formatModelWithChannel(rec.route || rec.model || '未知', rec.resolvedModel);
      const routeSummary = rec.requestedRoute ? `点名 ${rec.requestedRoute}，实际 ${actualLabel}` : actualLabel;
      appendFileSync(rec.logPath, `[agent-fleet] ${child ? '路由' : '排队路由'}：${routeSummary}\n`);
      rec.readyAt = new Date().toISOString();
      beat();
      if (process.connected) process.send({ ready: true, warnings });
    };
    if (!admitted) {
      appendFileSync(rec.logPath, queueEvent('queued'));
      acknowledge();
      // 仅对未点名（自动选人）的排队单检查改道；点名执行者或模型的单留在原队列等待，绝不改派。
      // Back off only while the queue stalls. Otherwise each FIFO handoff can cost another four seconds.
      let attempt = 0, ahead;
      const onWait = count => {
        if (count < ahead) attempt = 0;
        ahead = count;
      };
      for (let nextCheck = 0; !stopping;) {
        if (rec.explicitRoute === false && !rec.triageAuto && !rec.resumedFrom && !rec.autoFallbackFrom && !rec.overflowFrom && !payload.args.includes('--resume-session') && Date.now() >= nextCheck) {
          nextCheck = Date.now() + REROUTE_CHECK_MS;
          const decision = decideReroute(rec.runId);
          if (decision && !existsSync(stopPath(rec.runId))) {
            rec.queueBlocked = { source: decision.source, reason: decision.reason, candidate: decision.candidate?.label || null, skipped: decision.skipped, checkedAt: new Date().toISOString() };
            if (decision.candidate && confirmReroute(rec.runId, decision.candidate) && stillOwnsRun()) {
              rec.reroute = decision;
              stopping = true;
              appendFileSync(rec.logPath, `[agent-fleet] 排队改道：${decision.source} 不可用（${decision.reason}），改派 ${decision.candidate.label}\n`);
            }
            beat();
            if (stopping) break;
          } else if (rec.queueBlocked) { delete rec.queueBlocked; beat(); }
        }
        await new Promise(r => setTimeout(r, slotRetryDelay(attempt++)));
        if (!stillOwnsRun()) break;
        if (!stopping && await acquireSlot(rec.runId, onWait)) break;
      }
    }
    if (!stillOwnsRun()) return;
    if (!stopping && rec.model === 'gemini-app:carbon') {
      removeDesktopSnapshot = prepareDesktopSnapshot(splitShortArgs(payload.args).flags);
    }
    let outcome;
    const startWorker = () => {
      if (existsSync(stopPath(rec.runId))) stopping = true;
      if (stopping || !stillOwnsRun()) throw new Error('排队任务已停止。');
      if (!admitted) appendFileSync(rec.logPath, queueEvent('wake'));
      appendFileSync(rec.logPath, `[agent-fleet] 执行者：${rec.route || rec.model || '未知'}\n`);
      if (!rescue) {
        originalArgs = [...payload.args];
        rescue = createRescue(now());
        rec.rescue = rescue.state;
        fingerprint = artifacts();
      }
      child = spawn(process.execPath, [cli, ...payload.args], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...queueChildEnv(), FLEET_MANAGED_IDLE: rec.briefPath ? '1' : '0', FLEET_RESCUE_NOTE: note || '', ...(rec.triageAuto ? { FLEET_TRIAGE_DISPATCH: '1', FLEET_REROUTE: '0' } : {}), FLEET_INTERRUPTIONS: interruptions.workerEnv(), FLEET_DETACHED_RUN_ID: rec.runId, FLEET_SLOT_RUN_ID: rec.runId, FLEET_PARENT_RUN_ID: rec.parentRunId || '', FLEET_DETACHED_BATCH: payload.args[0] === 'run-many' ? '1' : '', FLEET_EXECUTION_ADMISSION: rec.taskId ? '1' : '' },
      });
      child.stdout.on('data', chunk => { if (!pendingRestart) rescue.observe({kind:'执行者输出'}, now()); appendFileSync(rec.logPath, chunk); });
      rec.stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { const text = redactEvidence(chunk.toString()); rec.stderr += text; appendFileSync(rec.logPath, text); });
      const worker = child;
      child.on('message', msg => {
        if (child !== worker || rec.finishedAt || !stillOwnsRun()) return;
        if (msg.interruptions) interruptions.update(msg.interruptions);
        if (msg.idleTree) idleTree = msg.idleTree;
        if (msg.idleExit) idleExit = true;
        if (msg.providerPid) {
          providerPid = rec.providerPid = msg.providerPid;
          rec.providerCommand = processCommand(providerPid);
        }
        if (msg.wrapperPid) {
          wrapperPid = rec.wrapperPid = msg.wrapperPid;
          rec.wrapperCommand = processCommand(wrapperPid);
        }
        if (msg.providerPid || msg.wrapperPid) beat();
        if (typeof msg.unsafeToResume === 'boolean') unsafeToResume = msg.unsafeToResume;
        if (msg.executionReady && rec.taskId && child.connected) {
          if (stopping || existsSync(stopPath(rec.runId))) stop();
          else child.send({ executionAdmitted: true });
        }
        if (msg.brief) {
          summary = msg.brief;
          if (!Array.isArray(summary)) {
            rec.model = summary.model ?? rec.model;
            if (summary.route) rec.route = summary.route;
            if (Number.isFinite(summary.toolCalls)) rec.toolCalls = summary.toolCalls;
            if (summary.externalWait) rec.externalWait = summary.externalWait;
            if (summary.promptTemplate) rec.promptTemplate = summary.promptTemplate;
            if (summary.reroute) rec.reroute = summary.reroute;
            if (summary.acceptanceCounts) rec.acceptance = { verdict: summary.verdict, pending: summary.pending, counts: summary.acceptanceCounts };
            if (isFailureSignal(summary.failureSignal) && (!isFailureSignal(rec.failureSignal) || rec.failureSignal.code === 'unknown')) {
              rec.failureSignal = summary.failureSignal;
            }
          }
        }
        if (msg.rescueStep?.kind === '工具开始') unsafeToResume = true;
        if (msg.rescueStep) rescue.observe(msg.rescueStep, now());
        if (msg.externalObservation) rescue.observe({ kind:'命令完成', pair:msg.externalObservation.command + msg.externalObservation.output }, now());
        if (msg.opencodeMetadata || msg.grokMetadata || msg.codexMetadata || msg.agyMetadata || msg.sdkMetadata) {
          const meta = msg.opencodeMetadata ?? msg.grokMetadata ?? msg.codexMetadata ?? msg.agyMetadata ?? msg.sdkMetadata;
          const session = meta.threadId || meta.sessionId;
          if (session && rec.sessionId && session !== rec.sessionId) rescue.restart(now(), true);
          const prevSig = rec.failureSignal;
          Object.assign(rec, meta);
          if (meta.externalWait || meta.agyQueue) rescue.advance(now(), rescuePaused());
          if (meta.failureSignal === undefined && prevSig) rec.failureSignal = prevSig;
          beat();
        }
        if (rec.model === 'gemini-app:carbon' && typeof msg.desktopWaiting === 'boolean') {
          rec.desktopWaiting = msg.desktopWaiting;
          rescue.advance(now(), rescuePaused());
          beat();
        }
        if (rec.model === 'gemini-app:carbon' && msg.desktopReceipt) {
          rec.desktopReceipt = msg.desktopReceipt;
          rec.sessionId = msg.desktopReceipt.cid;
          rec.resumeBlocked = true;
          beat();
        }
        if (msg.output !== undefined) output = msg.output;
        if (msg.resultText !== undefined) writeFileSync(rec.resultPath, msg.resultText);
      });
      outcome = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      rec.childPid = child.pid;
      rec.childCommand = processCommand(child.pid);
      beat();
      if (admitted && !rec.readyAt) acknowledge();
      if (stopping) stop();
      return true;
    };
    const workerExit = async () => {
      const ended = await outcome;
      if (!idleExit || pendingRestart || rec.rescue.attempts.length || rec.rescue.alert ||
          rec.failureSignal?.code !== 'timeout' || !workerGone(child.pid) ||
          !idleTree?.includes(wrapperPid) || !idleTree.includes(providerPid) ||
          idleTree.some(isPidAlive)) return ended;
      // No live provider or tool remains. An unmatched tool-start event from
      // the dead worker is no longer evidence of a running command.
      unsafeToResume = false;
      if (permitted()) {
        rec.rescue.reason = '执行者静默超时退出';
        pendingRestart = { action:'fresh', checkpoint:saveCheckpoint('fresh'), drained:true };
      }
      return ended;
    };
    await startTask(rec, startWorker);
    let ended = await workerExit();
    while (!stopping && !existsSync(stopPath(rec.runId)) &&
           (pendingRestart || summary?.externalSignal || (!summary && interruptedExit(ended)))) {
      if (pendingRestart) {
        const { action, session, checkpoint, drained } = pendingRestart;
        const gone = await drained;
        if (!stillOwnsRun()) return;
        if (summary?.ok || summary?.verdict === 'ok') break;
        const old = readPidRecord(rec.runId);
        // A runner writes its own SIGTERM diagnostic into the result file on shutdown.
        const changed = rec.failureSignal?.code === 'stopped'
          ? artifacts(false) !== pendingRestart.work : artifacts() !== fingerprint;
        if (!gone || !permitted() || isRecordedProcessAlive(old?.codexPid, old?.codexCommand) ||
            (action === 'retry' && (rec.rescue.step !== '等待首次输出' || rec.toolCalls || changed))) {
          alert('退出时无法确认安全停点');
          break;
        }
        if (action !== 'retry') {
          payload.args = [...originalArgs];
          for (const key of ['--resume-session','--resumed-from']) {
            const i = payload.args.indexOf(key);
            if (i >= 0) payload.args.splice(i, 2);
          }
          if (action === 'resume') {
            payload.args.push('--resume-session', session);
          } else {
            delete rec.threadId;
            delete rec.sessionId;
          }
          note = '从检查点 ' + checkpoint + ' 接手，先读交接单和日志，核对已有产物与回执。推送或开 PR 前先查远端分支和该分支已有的 PR，已完成就跳过，无法核实就停下。只做原授权内剩余步骤，禁止重复写入。';
        }
        if (rec.rescue.reason !== '满60分钟') rec.rescue.attempts.push(action);
        appendFileSync(rec.logPath, '[agent-fleet] ' + rec.rescue.reason + ' ' + action + '\n');
        fingerprint = artifacts();
        rescue.restart(now(), action === 'fresh');
        summary = output = wrapperPid = providerPid = idleTree = idleExit = undefined;
        delete rec.providerPid;
        delete rec.providerCommand;
        delete rec.wrapperPid;
        delete rec.wrapperCommand;
        delete rec.agyError;
        unsafeToResume = false;
        delete rec.failureSignal;
        const launched = await startTask(rec, () => permitted() && startWorker());
        if (!launched) { alert('重启前授权或现场已变化'); break; }
        pendingRestart = undefined;
        ended = await workerExit();
        continue;
      }
      const pid = readPidRecord(rec.runId);
      const session = rec.threadId || rec.sessionId || pid?.threadId || pid?.sessionId;
      const pending = readYield(rec.runId);
      if (unsafeToResume || rec.continueStop || !session || rec.resumeBlocked || pid?.resumeBlocked || pid?.stopRequested || pid?.stopSignal ||
          (pending && !pending.resolvedAt) || rec.model?.startsWith('grok-cli:') ||
          (rec.failureSignal && !['unknown', 'stopped'].includes(rec.failureSignal.code)) ||
          hasRefusalOrAuthEvidence(rec.stderr) ||
          classifyRunnerErrorChannel({source:'detach', errorChannel:rec.stderr}).code !== 'unknown') break;
      await new Promise(resolve => setTimeout(resolve, interruptions.next()));
      if (stopping || existsSync(stopPath(rec.runId))) break;
      if (!workerGone(child.pid) || isRecordedProcessAlive(pid?.codexPid, pid?.codexCommand)) {
        rec.resumeBlocked = true;
        break;
      }
      const args = payload.args;
      const prompt = args.includes('--handoff') ? HANDOFF_PROMPT : INTERRUPTION_PROMPT;
      // 'code --resume-session' selects Codex. Other routes already carry
      // the pinned --model selected at dispatch. Go directly to that runner.
      if (args[0] === 'code' && !rec.triageAuto && !isCodexModel(rec.model)) {
        if (!args.includes('--model')) break;
        args[0] = 'run';
        if (rec.agyAgent) args.push('--agent-mode');
      }
      // Preserve the exact route, model, cwd, review flags and report. Replace
      // both a positional brief and --prompt via the CLI's explicit prompt.
      for (const [key, value] of [['--prompt', prompt], ['--resume-session', session]]) {
        const index = args.indexOf(key);
        if (index < 0) args.push(key, value);
        else args[index + 1] = value;
      }
      if (rec.reportPath && !args.includes('--report')) args.push('--report', rec.reportPath);
      appendFileSync(rec.logPath, '[agent-fleet] ' + prompt + '\n');
      summary = output = undefined;
      delete rec.failureSignal;
      rescue.restart(now(), false);
      await startTask(rec, startWorker);
      ended = await workerExit();
    }
    if (!stillOwnsRun()) return;
    const { code, signal } = ended;
    const fallbackSig = isFailureSignal(rec.failureSignal)
      ? rec.failureSignal
      : makeFailureSignal({ code: stopping ? 'stopped' : 'unknown', raw: stopping ? '任务被停止' : `执行进程退出 ${code ?? signal}`, source: 'detach' });
    rec.brief = summary ?? buildBrief({ ...failureFacts(rec), ok: false, stopped: stopping, failureSignal: fallbackSig, progress: { phase: '执行进程结束', exitCode: code, signal }, error: `执行进程退出 ${code ?? signal}`,
      durationMs: Date.now() - Date.parse(rec.startedAt), resultPath: rec.resultPath, logPath: rec.logPath });
    rec.output = output;
    if (stopping) {
      rec.failureSignal = makeFailureSignal({ code: 'stopped', raw: '任务被停止', source: 'detach' });
      rec.brief = { ...rec.brief, ok: false, verdict: 'stopped', stopped: true, failureSignal: rec.failureSignal };
    } else if (!Array.isArray(rec.brief) && isFailureSignal(rec.brief?.failureSignal)) {
      if (!isFailureSignal(rec.failureSignal) || (rec.failureSignal.code === 'unknown' && rec.brief.failureSignal.code !== 'unknown')) {
        rec.failureSignal = rec.brief.failureSignal;
      }
    } else if (!summary && !isFailureSignal(rec.failureSignal)) {
      rec.failureSignal = fallbackSig;
    }
    rec.verdict = Array.isArray(rec.brief) ? rec.brief.every(b => b.verdict === 'ok') ? 'ok' : 'fail' : rec.brief.verdict;
    rec.pending = Array.isArray(rec.brief) ? undefined : rec.brief?.pending;
    if (rec.verdict === 'ok' && (!rec.pending || rec.pending === 'none') && !rec.externalWait?.waiting) {
      rec.failureSignal = null;
    }
    rec.exitCode = rec.verdict === 'ok' ? 0 : 1;
    const blocked = !!(pendingRestart && rec.rescue.alert) || rec.yield?.type === 'blocked' || rec.brief?.continueStop?.startsWith('受阻：');
    rec.status = stopping ? 'stopped' : blocked ? 'blocked' : rec.verdict === 'ok' ? 'done' : 'failed';
    if (stopping || (!blocked && rec.verdict === 'ok' && rec.pending === 'none')) forceStop();
  } catch (err) {
    if (existsSync(stopPath(rec.runId))) stopping = true;
    if (child?.pid) forceStop();
    rec.status = stopping ? 'stopped' : 'failed';
    rec.verdict = stopping ? 'stopped' : 'fail';
    rec.exitCode = 1;
    rec.dispatchRejected = Boolean(err.dispatchRejected);
    rec.error = redactEvidence(rec.reroute ? `排队改道：改派 ${rec.reroute.candidate.label}（${rec.reroute.reason}）` : err.message);
    const errCode = stopping ? 'stopped'
      : rec.dispatchRejected ? 'env-tool'
      : (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) ? 'program-bug'
      : 'unknown';
    rec.failureSignal = isFailureSignal(err?.failureSignal)
      ? err.failureSignal
      : makeFailureSignal({ code: errCode, raw: rec.error, source: 'detach' });
    if (process.connected) process.send({ ready: false, error: (rec.dispatchRejected ? '[fleet-queue-rejected] ' : '') + rec.error });
    rec.brief = buildBrief({ ...failureFacts(rec), ok: false, stopped: stopping, error: rec.error, failureSignal: rec.failureSignal, progress: { phase: '监督进程' }, resultPath: rec.resultPath, logPath: rec.logPath });
    console.error(rec.error);
  } finally {
    clearInterval(timer);
    clearTimeout(killTimer);
    const detachIfRetired = () => {
      if (stillOwnsRun()) return false;
      if (child?.pid) forceStop();
      if (process.connected) process.disconnect();
      return true;
    };
    if (detachIfRetired()) return;
    rec.finishedAt = new Date().toISOString();
    try {
      const pending = readYield(rec.runId);
      if (pending?.type === 'park' && !pending.resolvedAt) {
        resolveYield(rec.runId, pending, { status: 'stopped', reason: 'supervisor-terminal', terminalStatus: rec.status });
      }
    } catch (error) {
      console.error('[agent-fleet] 终态 park 收口失败：' + redactEvidence(error.message));
    }
    try {
      const stoppedJobs = pendingRestart ? [] : await stopJobsForRun(rec.runId, { reason: `parent-${rec.status}` });
      if (stoppedJobs.length) {
        const okIds = stoppedJobs.filter(j => j.exited).map(j => j.jobId);
        const stuckIds = stoppedJobs.filter(j => !j.exited).map(j => j.jobId);
        if (okIds.length) appendFileSync(rec.logPath, `[agent-fleet] 已随父单结束终止后台作业：${okIds.join('、')}\n`);
        if (stuckIds.length) {
          const note = `后台作业未能确认退出：${stuckIds.join('、')}`;
          appendFileSync(rec.logPath, `[agent-fleet] ${note}\n`);
          appendResidual(rec, [note]);
        }
      }
    } catch (error) {
      appendFileSync(rec.logPath, `[agent-fleet] 终止本单后台作业失败：${redactEvidence(error.message)}\n`);
    }
    if (detachIfRetired()) return;
    const rerouting = Boolean(rec.reroute && rec.status === 'stopped' && !existsSync(stopPath(rec.runId)));
    const firstGatewayFailure = rec.firstTaskAdmission && rec.firstAttemptId &&
      rec.firstRoute?.explicit_model === false &&
      (rec.brief?.firstRequest402 === true || (rec.firstRoute?.explicit_route === false && rec.brief?.channelUnavailable === true));
    // 点名执行者/模型（含全部 Codex 任务）绝不触发自动换线，安全拦截与失败原样上报。
    rec.autoFallbackPending = !rec.triageAuto && process.env.FLEET_TRIAGE_DISPATCH !== '1' &&
      (rerouting || Boolean(rec.status === 'failed' && !rec.autoFallbackFrom &&
        firstGatewayFailure && !stopping && !existsSync(stopPath(rec.runId))));
    if (!existsSync(rec.resultPath)) writeFileSync(rec.resultPath, rec.error ?? '任务被停止，未生成结果。\n');
    if (!summary && rec.brief?.failureReport && !rerouting) writeFileSync(rec.resultPath, `${redactEvidence(readFileSync(rec.resultPath, 'utf8'))}\n\n## 失败事实\n${JSON.stringify(rec.brief.failureReport, null, 2)}\n`);
    if (rec.fallbackWarning) appendFileSync(rec.resultPath, `\n${rec.fallbackWarning}\n`);
    if (rec.desktopReceipt) rec.desktopCleanup = 'pending';
    // 先回填报告供清理追加，等队列释放后再一次发布终态。
    backfillReport(rec);
    try {
      const notes = await cleanupOwnedProcesses(rec.runId);
      if (notes.length) {
        appendFileSync(rec.logPath, `[agent-fleet] 登记进程残留：${notes.join('；')}\n`);
        appendResidual(rec, notes);
      }
    } catch (error) {
      const note = '登记进程清理失败：' + redactEvidence(error.message);
      appendFileSync(rec.logPath, `[agent-fleet] ${note}\n`);
      appendResidual(rec, [note]);
    }
    if (rec.desktopReceipt) {
      try {
        const removed = await cleanupDesktop(rec);
        rec.desktopCleanup = 'verified';
        appendFileSync(rec.logPath, '[gemini-app] 已删除并回读侧栏 ' + removed + '\n');
      } catch (err) {
        rec.desktopCleanup = 'failed';
        const note = 'Gemini 对话清理未确认：' + redactEvidence(err.message);
        appendFileSync(rec.logPath, note + '\n');
        appendResidual(rec, [note]);
      }
      if (detachIfRetired()) return;
    }
    if (removeDesktopSnapshot) {
      try {
        removeDesktopSnapshot();
        appendFileSync(rec.logPath, '[gemini-app] 已回收只读工作树\n');
      } catch {
        const note = '只读工作树未能安全回收，已保留 ' + rec.cwd;
        appendFileSync(rec.logPath, note + '\n');
        appendResidual(rec, [note]);
      }
    }
    try {
      const notes = finishCleanup(rec, listDetached());
      if (rec.status === 'done' && rec.verdict === 'ok' && rec.pending === 'none') {
        appendFileSync(rec.logPath, `[agent-fleet] 自动收尾：${notes.join('；') || '无残留'}\n`);
        if (notes.some(n => n.startsWith('跳过'))) appendResidual(rec, notes.filter(n => n.startsWith('跳过')));
      }
    } catch (err) { appendFileSync(rec.logPath, `[agent-fleet] 自动收尾失败：${err.message}\n`); appendResidual(rec, [`清理失败：${err.message}`]); }
    await setSlotState(rec.runId, rec.status, stillOwnsRun);
    if (detachIfRetired()) return;
    if (readPidRecord(rec.runId)) patchPidRecord(rec.runId, { finished: true });
    rec.admissionReleased = true;
    beat();
    if (rec.autoFallbackPending) {
      const fallbackLog = openSync(rec.logPath, 'a');
      try {
        const handoff = spawn('python3', [fileURLToPath(new URL(rerouting ? './reroute.py' : './auto-fallback.py', import.meta.url)), ...(rerouting ? ['handoff'] : []), rec.runId],
          { detached: true, stdio: ['ignore', fallbackLog, fallbackLog] });
        rec.autoFallbackPid = handoff.pid;
        beat();
        handoff.on('error', error => appendFileSync(rec.logPath, `[agent-fleet] 自动换线启动失败: ${redactEvidence(error.message)}\n`));
        handoff.unref();
      } finally { closeSync(fallbackLog); }
    }
    publishDispatchEvent(rec, 'terminal');
    appendFileSync(rec.logPath, `[agent-fleet] done ${rec.status === 'done' ? 'ok' : 'error'}\n`);
    if (process.connected) process.disconnect();
  }
}

function failureFacts(rec) {
  return { model: rec.model, tier: rec.brief?.failureReport?.tier ?? rec.model, stderr: rec.stderr,
    resultPath: rec.resultPath, logPath: rec.logPath,
    ...inspectGit(rec.cwd, snapshotGit(rec.cwd)) };
}

function fileStatSignature(path) {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return null;
  }
}

function createFileWakeSet() {
  let dirty = false;
  let wake = null;
  let closed = false;
  const watchers = new Map(); // path -> FSWatcher
  const signal = () => {
    dirty = true;
    const fn = wake;
    wake = null;
    fn?.();
  };
  const watchOne = (filePath, relevant) => {
    if (closed || !filePath || watchers.has(filePath) || !existsSync(filePath)) return;
    try {
      const w = watch(filePath, (eventType, name) => {
        if (name && relevant && !relevant(name)) return;
        signal();
        if (eventType === 'rename' && !closed && (!relevant || !existsSync(filePath))) {
          try { w.close(); } catch {}
          watchers.delete(filePath);
          if (existsSync(filePath)) watchOne(filePath, relevant);
        }
      });
      w.on('error', () => {
        try { w.close(); } catch {}
        watchers.delete(filePath);
        signal();
      });
      w.unref?.();
      watchers.set(filePath, w);
    } catch { /* polling fallback */ }
  };
  return {
    watchOne,
    wait(ms) {
      if (dirty) { dirty = false; return Promise.resolve(true); }
      const delayMs = Math.max(10, Math.min(ms, 2_147_483_647));
      return new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          if (wake === done) wake = null;
          const changed = dirty;
          dirty = false;
          resolve(changed);
        };
        const timer = setTimeout(done, delayMs);
        wake = done;
      });
    },
    close() {
      closed = true;
      const fn = wake;
      wake = null;
      fn?.();
      for (const w of watchers.values()) {
        try { w.close(); } catch {}
      }
      watchers.clear();
    },
  };
}

// The directory watch catches asks and runs created after attachment. Scan
// again on a timer for filesystems that coalesce events or drop the watch.
const DEFAULT_WAIT_INTERVAL = 600000;
export async function waitDispatches({ line, owner, timeout, interval = DEFAULT_WAIT_INTERVAL, batchAsks = false, local = false, quiet = false }) {
  const root = runsDir();
  mkdirSync(root, { recursive: true });
  const wakeSet = createFileWakeSet();
  const started = Date.now();
  const deadline = timeout === undefined ? Infinity : started + timeout;
  const scope = line ? `--line ${line}` : `--owner ${owner} --follow`;
  const cursorScope = JSON.stringify([taskOwner(), scope]);
  const rehang = `fleet wait ${scope}${local ? ' --local' : ''}${interval === DEFAULT_WAIT_INTERVAL ? '' : ' --interval ' + interval + 'ms'}${batchAsks ? ' --batch-asks' : ''}`;
  const waiter = taskOwner();
  const delegated = process.env.FLEET_WAIT_PROBE === '1';
  const listener = owner && owner === waiter ? Number(process.env.FLEET_WAIT_LEASE) || process.pid : null;
  const nextHeartbeat = new Map();
  const requestedStart = Number(process.env.FLEET_WAIT_SINCE);
  const { since, seenThrough: initial } = boardStore('board-wait-cursor', {
    scope: cursorScope, attach: true, since: requestedStart > 0 ? requestedStart : started - 60000 });
  const seenThrough = delegated && process.env.FLEET_WAIT_SEEN ? Number(process.env.FLEET_WAIT_SEEN) : initial;
  const resume = await releaseParentSlot();
  let first = true;
  // Heartbeats replace the same state file every ten seconds. Only new runs
  // and terminal transitions need the full board (including its SQLite query).
  const active = new Set();
  function relevant(name) {
    if (!isRunStateFile(name)) return /\.(asks|asks-expired|inbox)$/.test(name) || name === '.dispatch-changed';
    if (!active.has(name)) return true;
    try {
      const run = JSON.parse(readFileSync(join(root, name), 'utf8'));
      return !!run.finishedAt || !['running', 'queued', 'waiting', 'parked'].includes(run.status);
    } catch { return true; }
  }
  const fleetHome = join(homedir(), '.agent-fleet');
  const sources = [join(process.env.ALERT_TRIAGE_STATE_DIR || join(fleetHome, 'alerts'), 'triage-state.json'),
    join(fleetHome, 'flow', 'plans.json')];
  const signature = () => sources.map(fileStatSignature).join('|');
  let readyToReturn = false;
  try {
    wakeSet.watchOne(root, relevant);
    while (true) {
      for (const path of sources) wakeSet.watchOne(dirname(path), name => join(dirname(path), name) === path);
      const before = signature();
      // Lease lasts 35 seconds. Renew during the board read, even on an idle line.
      let scanIn = 15000;
      const candidates = new Map();
      const askMeta = {};
      active.clear();
      const rows = dispatchBoard({ line, owner, archives: false, alerts: candidates, listener, activeFiles: active });
      const overdueMail = (!delegated || process.env.FLEET_WAIT_SAY === '1') ? deferredMessages(Date.now(), { unackedOnly: true }).filter(mail => mail.echoWatch && mail.ageMs >= (Number(process.env.FLEET_SAY_WARNING_MS) || 270000)) : [];
      for (const row of rows) {
        if (!row.endedAt && !row.executionFinished && !['parked', 'queued'].includes(row.executionStatus)) for (const mail of overdueMail.filter(mail => mail.runId === row.runId)) {
          candidates.set(`alert:say:${mail.id}`, { id: row.id, runId: row.runId, name: row.name, messageId: mail.id, event: 'say-warning', summary: `可能没收到：${row.name}，${mail.text.split('\n')[0].slice(0, 30)}` });
        }
        if (!row.endedAt && !row.executionFinished && Date.now() >= (nextHeartbeat.get(row.runId) || 0)) {
          heartbeatWaiter(row.runId, dispatchSession());
          nextHeartbeat.set(row.runId, Date.now() + 60000);
        }
        const common = { id: row.id, runId: row.runId, line: row.line, owner: row.owner, name: row.name, reportPath: row.reportPath };
        for (const ask of row.unanswered) {
          const key = `ask:${row.runId}:${ask.id}`;
          candidates.set(key, { ...common, event: 'pending', signals: [ask] });
          const at = Date.parse(ask.at);
          if (Number.isFinite(at)) askMeta[key] = { at, threshold: askOverdueMs(ask), urgent: Boolean(ask.urgent) };
        }
        if (!row.endedAt && !row.historical && row.executionFinished && Date.parse(row.finishedAt) >= since) {
          for (const ask of row.asks) {
            if (ask.runId === row.runId && !ask.replied && Date.parse(ask.at) >= since)
              candidates.set(`ask:${row.runId}:${ask.id}`, { ...common, event: 'terminal-ask', signals: [ask] });
          }
          candidates.set(`terminal:${row.runId}`, { ...common, event: 'terminal', status: row.executionStatus,
            disposition: row.disposition, lastAsk: row.lastAsk });
        }
      }
      const expired = Date.now() >= deadline;
      if (candidates.size) {
        const urgent = [];
        for (const [key, item] of candidates) {
          const release = /prod|deploy|rollback/i.test(item.name);
          if (item.event === 'terminal' ? item.status !== 'done' || release
            : item.signals && (release || item.signals.some(signal => signal.urgent))) urgent.push(key);
        }
        const result = boardStore('board-wait-cursor', { scope: cursorScope, since, interval, urgent, batchAsks,
          events: [...candidates.keys()], preview: true, seenThrough, askMeta });
        // At probe expiry the coordinator can flush this side with a wake on the other machine.
        const held = delegated && result.waitMs && expired;
        const keys = Array.isArray(result) ? result : (held ? result.held : []);
        if (result.waitMs) scanIn = Math.min(scanIn, result.waitMs);
        if (keys.length && !readyToReturn && !held) {
          // A short collection window gathers near-simultaneous writes.
          await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))));
          readyToReturn = true;
          continue;
        }
        if (keys.length) {
          const overdueKeys = new Set(keys.filter(k => k.startsWith('ask-overdue:')).map(k => 'ask:' + k.slice(12)));
          const grouped = new Map();
          for (const key of keys) {
            if (overdueKeys.has(key)) continue;
            const raw = key.startsWith("ask-overdue:") ? candidates.get("ask:" + key.slice(12)) : candidates.get(key);
            if (!raw) continue;
            const item = key.startsWith("ask-overdue:") ? { ...raw, signals: raw.signals.map(s => ({ ...s, overdue: true })) } : raw;
            const id = ["alert", "say-warning"].includes(item.event) ? key : item.runId;
            const prior = grouped.get(id);
            if (prior?.signals && item.signals) prior.signals.push(...item.signals);
            else grouped.set(id, { ...prior, ...item });
          }
          const events = [...grouped.values()].sort((a, b) => Number(b.event === 'pending') - Number(a.event === 'pending'));
          const receipt = { scope: cursorScope, since, events: keys, seenThrough };
          return { ...events[0], events, rehang, receipt, held: held || undefined };
        }
      }
      readyToReturn = false;
      if (first && !quiet) process.stderr.write(`[agent-fleet] 正在监听 ${scope}，包含之后新派的单。\n`);
      first = false;
      const remaining = deadline - Date.now();
      if (remaining <= 0 && delegated && !expired) continue;
      if (remaining <= 0) return { line, owner, event: 'timeout', events: [], rehang, cursor: delegated ? { scope: cursorScope, since, seenThrough } : undefined };
      const next = Math.min(deadline, Date.now() + scanIn);
      // A producer directory may not yet exist when the listener attaches.
      do {
        if (await wakeSet.wait(Math.min(2000, next - Date.now()))) break;
      } while (Date.now() < next && signature() === before);
    }
  } finally {
    wakeSet.close();
    try {
      if (listener && !delegated) boardStore('board-listening', { owner, pid: listener, stop: true });
    } finally { await resume(); }
  }
}


export function formatDispatchWake(runId, signals, rehang = `fleet wait --any ${runId}`) {
  const lines = [];
  for (const ask of signals) {
    const kind = ask.kind || 'ask';
    const text = String(ask.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const tag = ask.overdue ? `【提问超时 ${Math.floor((ask.ageMs || 0) / 60000)}m${ask.urgent ? ' urgent' : ''}】` : '';
    lines.push(`[agent-fleet] ${tag}未答 ${kind} runId=${runId} askId=${ask.id}${text ? ' ' + text : ''}`);
    lines.push(`回复：fleet say ${runId} "<答复>" --ask ${ask.id}`);
  }
  lines.push('答复后重挂监听（run_in_background:true）：');
  lines.push(rehang);
  return `${lines.join('\n')}\n`;
}

function dispatchRehang(rec, runId) {
  const owner = ownerName(rec?.dispatchOwner);
  if (owner && !['unknown', 'auto'].includes(owner)) return `fleet wait --owner ${owner} --follow`;
  const line = runLine(rec);
  return line === 'unknown' ? `fleet wait --any ${runId}` : `fleet wait --line ${line}`;
}

export function formatDispatchDone(runId) {
  const state = readState(runId, { includeArchive: true });
  return `执行已结束，待验收。runId=${runId}，报告 ${state?.reportPath || state?.resultPath || '未登记'}\n重挂监听：${dispatchRehang(state, runId)}\n`;
}

/** 自动换线和排队改道设 FLEET_NO_WAKE_ON_ASK=1，避免未答信号被写成新单终态。 */
export function wakesOnAsk(explicit = false) {
  if (process.env.FLEET_NO_WAKE_ON_ASK === '1') return false;
  return Boolean(explicit);
}

/** 派单命令的返回路径：未答信号打印重挂命令并退出 0；否则等到终态。 */
export async function finishLaunchWait(runId, { quiet = false, wakeOnAsk = false } = {}) {
  if (!wakeOnAsk) return waitDetached(runId, { originalOutput: true, quiet });
  const hit = await waitUntilUnansweredOrTerminal(runId);
  if (hit.event === 'pending') {
    process.stdout.write(formatDispatchWake(runId, hit.signals, dispatchRehang(readState(runId, { includeArchive: true }), runId)));
    return 0;
  }
  const code = await waitDetached(runId, { originalOutput: true, quiet });
  process.stdout.write(formatDispatchDone(runId));
  return code;
}

/** 派单默认监听：终态或未答 ask 即返回。已答复、等任务恢复的信号不返回。 */
export async function waitUntilUnansweredOrTerminal(spec, { cwd, timeout } = {}) {
  const wakeSet = createFileWakeSet();
  const actor = taskOwner();
  let listener = false;
  let renewAt = 0;
  try {
    const id = resolveDetached(spec, cwd, { includeArchive: true });
    const started = Date.now();
    const cmdCache = new Map();
    const asksPath = join(runsDir(), `${id}.asks`);
    let notedResume = false;
    wakeSet.watchOne(statePath(id));
    for (;;) {
      const initial = readState(id, { includeArchive: true });
      if (!initial) throw new Error(`找不到 detach 任务 ${id}`);
      wakeSet.watchOne(statePath(id));
      if (existsSync(asksPath)) wakeSet.watchOne(asksPath);
      const verifyTtlMs = initial.heartbeatAt && (Date.now() - Date.parse(initial.heartbeatAt)) < 45_000 ? 60_000 : 30_000;
      const rec = initial.pid ? reconcileDetached(initial, { cmdCache, verifyTtlMs }) : initial;
      const state = detachedState(rec, { cmdCache, verifyTtlMs });
      if (!['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(state)) return { event: 'terminal', runId: id, status: state };
      if (actor !== 'unknown' && Date.now() >= renewAt) {
        const task = rec.taskId || id;
        const board = boardStore('board-read');
        const owner = (Object.hasOwn(board.ownership, task) && board.ownership[task]?.owner) || recordedOwner(rec);
        if (owner === actor) {
          boardStore('board-listening', { owner: actor, pid: process.pid });
          listener = true;
        } else if (listener) {
          boardStore('board-listening', { owner: actor, pid: process.pid, stop: true });
          listener = false;
        }
        renewAt = Date.now() + 5000;
      }
      const replied = repliedAskIds().get(id);
      const pending = pendingFor(id);
      const unanswered = pending.filter(a => !replied?.has(a.id));
      if (unanswered.length) return { event: 'pending', runId: id, signals: unanswered };
      if (!notedResume && pending.some(a => replied?.has(a.id))) {
        notedResume = true;
        process.stderr.write(`[agent-fleet] ${id} 有已答复、等任务恢复的信号，继续等到终态或新的未答信号。\n`);
      }
      if (timeout !== undefined && Date.now() - started >= Number(timeout) * 1000) return { event: 'timeout', runId: id };
      let waitMs = 500;
      if (timeout !== undefined) {
        const rem = Number(timeout) * 1000 - (Date.now() - started);
        if (rem <= 0) return { event: 'timeout', runId: id };
        waitMs = Math.min(waitMs, Math.max(10, rem));
      }
      await wakeSet.wait(waitMs);
    }
  } finally {
    wakeSet.close();
    if (listener) boardStore('board-listening', { owner: actor, pid: process.pid, stop: true });
  }
}

export async function waitDetached(spec, { cwd, timeout, originalOutput = false, quiet = false, alertOnHealth = false, anchor } = {}) {
  const resume = await releaseParentSlot();
  const wakeSet = createFileWakeSet();
  try {
  const id = resolveDetached(spec, cwd, { includeArchive: true });
  const started = Date.now();
  const cmdCache = new Map();
  const asksPath = join(runsDir(), `${id}.asks`);
  const overdueMs = askOverdueMs();
  let warnedAbnormal = false, warnedMailbox = false, nextHeartbeat = 0, offset = 0;
  let lastCheckedAsksSig = undefined; // undefined = not checked yet
  const reports = new Set();
  const progress = progressLimiter(line => process.stdout.write(line + '\n'));
  wakeSet.watchOne(statePath(id));
  for (;;) {
    if (alertOnHealth && Date.now() >= nextHeartbeat) { heartbeatWaiter(id, dispatchSession()); nextHeartbeat = Date.now() + 60000; }
    const before = readState(id, { includeArchive: true });
    const heartbeatFresh = before?.heartbeatAt && (Date.now() - Date.parse(before.heartbeatAt)) < 45_000;
    const verifyTtlMs = heartbeatFresh ? 60_000 : 30_000;
    const rec = reconcileDetached(before, { cmdCache, verifyTtlMs });
    if (alertOnHealth && before?.status === 'running' && rec?.abnormalExit && rec.status !== 'running') {
      process.stdout.write(`[agent-fleet] 异常 ${id}: dead\n`);
      return 3;
    }
    if (!rec) throw new Error(`找不到 detach 任务 ${id}`);
    wakeSet.watchOne(statePath(id));
    if (!quiet && rec.logPath) wakeSet.watchOne(rec.logPath);
    const state = detachedState(rec, { cmdCache, verifyTtlMs });
    if (state === 'abnormal') {
      const latest = readState(id, { includeArchive: true });
      if (latest && latest.status !== 'running' && !latest.abnormalExit) continue;
    }
    const assessment = alertOnHealth ? await health({ ...rec, state }, { overdueMs }) : null;
    if (assessment && ['running','queued','parked','waiting','abnormal'].includes(state) && (assessment.overdue || ['stale-wait','dead','no-progress','orphan'].includes(assessment.category))) {
      if (assessment.category === 'dead') {
        const latest = readState(id, { includeArchive: true });
        if (latest && latest.status !== 'running' && !latest.abnormalExit) continue;
      }
      if (assessment.overdue || assessment.parkWarning || assessment.category !== 'stale-wait' || assessment.conditionResult?.status !== 'done') {
        process.stdout.write(`[agent-fleet] 异常 ${id}: ${assessment.overdue ? 'ask overdue' : assessment.category}\n`);
        return 3;
      }
    }
    if (!quiet) { const chunk = readProgress(rec.logPath, offset, rec.model); offset = chunk.offset; for (const line of chunk.lines) progress.add(line); for (const line of reportProgress(rec.reportPath)) { const key = line.slice(9); if (!reports.has(key)) { reports.add(key); progress.add(line); } } }
    const terminal = !['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(state);
    const asksSig = fileStatSignature(asksPath);
    if (asksSig !== null) wakeSet.watchOne(asksPath);
    const shouldCheckMailbox = !quiet && (terminal || (asksSig !== null && asksSig !== lastCheckedAsksSig));
    if (shouldCheckMailbox) {
      try {
        for (const summary of watchRequest('wait-events', { run: id, terminal })) {
          process.stdout.write(`[agent-fleet] 【待答复 ask】runId=${id} ${summary}\n用 fleet say ${id} "<答复>" 回复；wait 继续等待任务终态。\n`);
        }
        lastCheckedAsksSig = asksSig;
      } catch {
        if (!warnedMailbox) process.stderr.write('[agent-fleet] Mini 信箱暂不可读，未读仍留在信箱。\n');
        warnedMailbox = true;
      }
    }
    if (!quiet && state === 'abnormal' && !warnedAbnormal) {
      process.stdout.write(`[agent-fleet] 【心跳异常】${id} 仍有存活进程；wait 继续等待终态，可用 fleet status / fleet stop 检查处理。\n`);
      warnedAbnormal = true;
    }
    if (terminal && rec.desktopCleanup === 'pending' && isRecordedProcessAlive(rec.pid, rec.command)) {
      if (timeout !== undefined && Date.now() - started >= Number(timeout) * 1000) throw new Error('等待 Gemini 对话清理超时。');
      await wakeSet.wait(500);
      continue;
    }
    if (terminal && rec.desktopCleanup && rec.desktopCleanup !== 'verified') {
      process.stderr.write('Gemini 对话清理未确认，执行报告已保留。\n');
      return 1;
    }
    if (terminal && rec.autoFallbackPending) {
      const path = join(runsDir(), `${id}.auto-fallback`);
      let handoff;
      try { handoff = JSON.parse(readFileSync(path, 'utf8')); } catch { /* writer may still be starting */ }
      if ((!handoff && (isRecordedProcessAlive(rec.pid, rec.command, { cmdCache, verifyTtlMs }) || isPidAlive(rec.autoFallbackPid))) ||
          (handoff?.state === 'starting' && isPidAlive(handoff.pid))) {
        if (timeout !== undefined && Date.now() - started >= Number(timeout) * 1000) throw new Error(`等待 ${id} 超时；自动换线继续运行。`);
        await wakeSet.wait(500);
        continue;
      }
      if (handoff?.state === 'finished') {
        if (!quiet) progress.finish();
        const target = handoff.targetTerminal;
        const details = handoff.target
          ? redactEvidence(` runId=${handoff.target}` +
              (target?.status ? ` status=${target.status}` : '') +
              (target?.failureCode ? ` failure=${target.failureCode}` : '') +
              (target?.codexErrorCode ? ` codexErrorCode=${target.codexErrorCode}` : ''))
          : '';
        process.stdout.write(`[agent-fleet] 自动换线 ${handoff.candidate} 终态 exit=${handoff.exitCode}${details}\n`);
        return handoff.exitCode === 0 ? 0 : 1;
      }
    }
    if (terminal) {
      if (!quiet) progress.finish();
      const brief = state === 'abnormal' ? buildBrief({ ...failureFacts(rec), ok: false,
        error: `异常终止；最后心跳 ${rec.heartbeatAt}`, resultPath: rec.resultPath, logPath: rec.logPath })
        : rec.brief ?? buildBrief({ ...failureFacts(rec), ok: false, stopped: state === 'stopped', error: rec.error,
          resultPath: rec.resultPath, logPath: rec.logPath });
      if (originalOutput && rec.stderr) process.stderr.write(rec.stderr);
      process.stdout.write(originalOutput && rec.output !== undefined && !['abnormal', 'stopped'].includes(state) ? rec.output : Array.isArray(brief) ? brief.map((b, i) => `--- task ${i + 1} ${b.model ?? ''} ---\n${formatBriefHuman(b)}`).join('\n') : formatBriefHuman(brief));
      if ((!originalOutput || rec.output === undefined || ['abnormal', 'stopped'].includes(state)) && brief.costSource) process.stdout.write(`费用来源：${brief.costSource}\n`);
      if ((!originalOutput || rec.output === undefined || ['abnormal', 'stopped'].includes(state)) && isCodexModel(rec.model)) {
        process.stdout.write(`Codex：steer ${brief.steerCount ?? rec.steerCount ?? 0} 次，resume ${brief.resumeCount ?? rec.resumeCount ?? 0} 次，降级 ${(brief.fallbacks ?? rec.fallbacks)?.length ?? 0} 次\n`);
      }
      if (!(originalOutput && rec.output !== undefined && /^\s*[\[{]/.test(rec.output))) {
        const entries = Array.isArray(brief) ? brief : [brief];
        process.stdout.write(`终态摘要：${entries.map(b => `${b.model || rec.model || 'fleet'} ${b.verdict}`).join('；')}\n`);
      }
      if (alertOnHealth) notifySchedule([rec], anchor);
      return (Array.isArray(brief) ? brief.every(b => b.verdict === 'ok') : brief.verdict === 'ok') ? 0 : rec.exitCode || 1;
    }
    if (timeout !== undefined && Date.now() - started >= Number(timeout) * 1000) throw new Error(`等待 ${id} 超时；任务继续运行。`);
    let pollMs = (state === 'parked' || state === 'queued') ? 5000 : 2000;
    if (alertOnHealth && overdueMs < pollMs) pollMs = Math.max(50, overdueMs);
    if (timeout !== undefined) {
      const remaining = Number(timeout) * 1000 - (Date.now() - started);
      if (remaining <= 0) throw new Error(`等待 ${id} 超时；任务继续运行。`);
      pollMs = Math.min(pollMs, remaining);
    }
    await wakeSet.wait(pollMs);
  }
  } finally {
    wakeSet.close();
    await resume();
  }
}

export async function stopDetached(rec) {
  return stopTask(rec, r => r.detach ? stopSingleDetached(r) : stopAttachedReservation(r));
}
async function stopAttachedReservation(rec) {
  let signaled = false;
  let exited = true;
  if (isRecordedProcessAlive(rec.pid, rec.command)) {
    const check = assertSafeToSignal(rec);
    if (!check.ok) throw new Error(check.reason);
    signalProcessTree(rec.pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isRecordedProcessAlive(rec.pid, rec.command)) await new Promise(resolve => setTimeout(resolve, 100));
    if (isRecordedProcessAlive(rec.pid, rec.command) && assertSafeToSignal(rec).ok) signalProcessTree(rec.pid, 'SIGKILL');
    signaled = true;
    exited = !isRecordedProcessAlive(rec.pid, rec.command);
  }
  const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
  return {
    runId: rec.runId,
    signaled: signaled || stoppedJobs.some(j => j.signaled),
    exited: exited && stoppedJobs.every(j => j.exited),
    ...(stoppedJobs.length ? { stoppedJobs } : {}),
  };
}
async function stopSingleDetached(rec) {
  rec = readState(rec.runId) ?? rec;
  writeFileSync(stopPath(rec.runId), 'stop');
  if (!isRecordedProcessAlive(rec.pid, rec.command)) {
    if (!isRecordedProcessAlive(rec.childPid, rec.childCommand)) {
      const latest = reconcileDetached(rec, { status: 'stopped', reason: '收到停止请求时监督进程与执行进程均已不存在；按停止结束记录' });
      const alive = latest && (isRecordedProcessAlive(latest.pid, latest.command) || isRecordedProcessAlive(latest.childPid, latest.childCommand));
      const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
      return {
        runId: rec.runId,
        signaled: stoppedJobs.some(j => j.signaled),
        exited: !alive && stoppedJobs.every(j => j.exited),
        ...(stoppedJobs.length ? { stoppedJobs } : {}),
      };
    }
    if (rec.status !== 'running') {
      const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
      return {
        runId: rec.runId,
        signaled: stoppedJobs.some(j => j.signaled),
        exited: false,
        ...(stoppedJobs.length ? { stoppedJobs } : {}),
      };
    }
    const worker = readPidRecord(rec.runId);
    const record = worker?.pid === rec.childPid ? worker : { pid: rec.childPid, command: rec.childCommand };
    if (!record.command) throw new Error('监督进程已死，缺少执行器身份记录，拒绝误杀。');
    const check = assertSafeToSignal(record);
    if (!check.ok) throw new Error(check.reason);
    const descendants = collectDescendantPids(rec.childPid, readPidPpidTable()).map(pid => ({ pid, command: processCommand(pid) }));
    killGroup(rec.childPid, 'SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 1000));
    for (const { pid, command } of descendants) {
      if (command && processCommand(pid) === command) {
        try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      }
    }
    if (isPidAlive(rec.childPid) && !assertSafeToSignal(record).ok) throw new Error('执行器身份已变化，拒绝误杀。');
    killGroup(rec.childPid, 'SIGKILL');
    const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
    rec.status = 'stopped'; rec.verdict = 'stopped'; rec.exitCode = 1;
    rec.finishedAt = new Date().toISOString();
    rec.failureSignal = makeFailureSignal({ code: 'stopped', raw: '监督进程异常退出后停止执行器', source: 'detach' });
    rec.brief = buildBrief({ ...failureFacts(rec), ok: false, stopped: true, error: '监督进程异常退出后停止执行器', failureSignal: rec.failureSignal,
      resultPath: rec.resultPath, logPath: rec.logPath, durationMs: Date.now() - Date.parse(rec.startedAt) });
    const body = existsSync(rec.resultPath) ? readFileSync(rec.resultPath, 'utf8') : '监督进程异常退出后停止任务，未生成结果。\n';
    writeFileSync(rec.resultPath, `${redactEvidence(body)}\n\n## 失败事实\n${JSON.stringify(rec.brief.failureReport, null, 2)}\n`);
    writeState(rec);
    appendFileSync(rec.logPath, '[agent-fleet] done error stopped\n');
    return {
      runId: rec.runId,
      signaled: true,
      exited: !isPidAlive(rec.childPid) && stoppedJobs.every(j => j.exited),
      ...(stoppedJobs.length ? { stoppedJobs } : {}),
    };
  }
  if (rec.status !== 'running') {
    const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
    return {
      runId: rec.runId,
      signaled: stoppedJobs.some(j => j.signaled),
      exited: !isPidAlive(rec.pid) && stoppedJobs.every(j => j.exited),
      ...(stoppedJobs.length ? { stoppedJobs } : {}),
    };
  }
  const check = assertSafeToSignal(rec);
  if (!check.ok) throw new Error(check.reason);
  writeFileSync(stopPath(rec.runId), 'stop');
  process.kill(rec.pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(rec.pid)) await new Promise(resolve => setTimeout(resolve, 100));
  if (isPidAlive(rec.pid)) {
    const again = assertSafeToSignal(rec);
    if (!again.ok) throw new Error(again.reason);
    killGroup(rec.childPid, 'SIGKILL');
    process.kill(-rec.pid, 'SIGKILL');
  }
  const stoppedJobs = await stopJobsForRun(rec.runId, { reason: 'parent-stopped' });
  return {
    runId: rec.runId,
    signaled: true,
    exited: !isPidAlive(rec.pid) && stoppedJobs.every(j => j.exited),
    ...(stoppedJobs.length ? { stoppedJobs } : {}),
  };
}
