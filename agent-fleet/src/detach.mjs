import { createExternalSupervision, artifactFingerprint } from './external-supervision.mjs';
import { appendInbox, inboxPath, readInboxSince } from './inbox.mjs';
import { heartbeatWaiter } from './waiters.mjs';
import { health } from './health.mjs';
import { indexedRecords } from './status-index.mjs';
import { finishCleanup, appendResidual } from './auto-clean.mjs';
import { readProgress, reportProgress, progressLimiter } from './live-progress.mjs';
import { isCodexModel } from './model-family.mjs';
import { localCondition, readYield, dispatchSession, watchBinding, watchRequest } from './yield.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { runsDir } from './progress.mjs';
import { assertSafeToSignal, isPidAlive, isRecordedProcessAlive, isRunStateFile, sameCwd, signalProcessTree, processCommand, collectDescendantPids, readPidPpidTable, readPidRecord, writePidRecord } from './pid.mjs';
import { buildBrief, formatBriefHuman, redactEvidence, snapshotGit, inspectGit, fillReport } from './brief.mjs';
import { recordRun } from './ledger.mjs';
import { compatibleParkWriters, ownsWake, claimReleasedPark, registerQueue, acquireSlot, queueRecord, setSlotState, queueEvent, taskIdentity, releaseParentSlot, slotRetryDelay } from './queue.mjs';
import { isFailureSignal, makeFailureSignal } from './failure-signal.mjs';

const stopPath = (id) => join(runsDir(), `${id}.stop`);
export const statePath = (id) => join(runsDir(), `${id}.json`);
export function writeState(rec) {
  if (!rec.dispatchRejected && !['running', 'queued', 'parked', 'waiting'].includes(rec.status) && fillReport(rec.reportPath, rec.resultPath)) {
    if (rec.brief && !Array.isArray(rec.brief)) rec.brief.reportBackfilled = true;
    if (rec.output !== undefined) {
      try { const value = JSON.parse(rec.output); value.reportBackfilled = true; rec.output = `${JSON.stringify(value)}\n`; }
      catch { rec.output += '\nREPORT 由 result 回填\n'; }
    }
  }
  const path = statePath(rec.runId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
  renameSync(tmp, path);
  recordRun(rec); // 到终态才会写账本一行;内部吞掉所有错误,不影响任务
}
export function readState(id) {
  const path = statePath(id);
  try {
    const rec = JSON.parse(readFileSync(path, 'utf8'));
    return rec.detach ? rec : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null; // archive/move during directory scan
    throw err;
  }
}
export function detachedState(rec) {
  if (rec.status !== 'running') return rec.status;
  const queueState = queueRecord(rec.runId)?.state;
  return isRecordedProcessAlive(rec.pid, rec.command) && Date.now() - Date.parse(rec.heartbeatAt) < 90_000 ? (['queued', 'parked', 'waiting'].includes(queueState) ? queueState : 'running') : 'abnormal';
}
/**
 * 状态还写着 running,但监督进程和执行进程都已不在(含 pid 被别的进程复用):没人会再写终态了,
 * 由读到它的人补写,之后它按普通终态记录 24 小时后退出 status 列表。
 * 进程还活着只是心跳过期、或监督进程已死但执行进程还在跑,仍是 abnormal(要人处理),不动。
 * status 默认 failed;用户要求停止一个已死任务时传 'stopped'。返回最新记录。
 */
export function reconcileDetached(rec, { status = 'failed', reason } = {}) {
  if (!rec || rec.status !== 'running') return rec;
  if (isRecordedProcessAlive(rec.pid, rec.command)) return rec;
  if (rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand)) return rec;
  const fresh = readState(rec.runId);
  if (!fresh || fresh.status !== 'running') return fresh ?? rec;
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
export function resolveDetached(spec, cwd = process.cwd()) {
  if (spec !== 'latest') {
    if (/^[\w-]+$/.test(spec) && readState(spec)?.runId === spec) return spec;
    const records = listDetached();
    if (records.some(r => r.runId === spec)) return spec;
    const matches = records.filter(r => r.name === spec || r.runId.startsWith(spec) || (spec.startsWith('detach-') && r.runId.endsWith(spec)));
    if (matches.length === 1) return matches[0].runId;
    if (matches.length > 1 && matches.every(r => r.name === spec && (r.model?.startsWith('grok-cli:') || isCodexModel(r.model)))) {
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

export async function launchDetached(cli, args, { cwd, model, briefPath, name, reportPath, effort, review = false, auth, actions, noWait = false }) {
  const launcherParent = process.ppid;
  const claudeTool = Boolean(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
  mkdirSync(runsDir(), { recursive: true });
  const timerRun = process.env.FLEET_WATCH_TIMER_RUN;
  if (timerRun && !/^timer-[a-f0-9]{64}$/.test(timerRun)) throw new Error('无效的定时 runId');
  const runId = timerRun || `${new Date().toISOString().replace(/[:.]/g, '-')}-detach-${randomUUID().slice(0, 8)}`;
  const base = join(runsDir(), runId);
  const identity = taskIdentity({ briefPath, review, auth, actions });
  const rec = { parentRunId: process.env.FLEET_SLOT_RUN_ID || process.env.FLEET_DETACHED_RUN_ID || process.env.FLEET_PARENT_RUN_ID || null, ...identity, detach: true, runId, status: 'running', pid: null, childPid: null,
    startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), finishedAt: null,
    exitCode: null, verdict: null, briefPath: briefPath ?? null, cwd, model, name: name ?? null, reportPath: reportPath ?? null, fallbackWarning: process.env.FLEET_FALLBACK_WARNING || null,
    ...(effort ? { tier: effort, [effort]: true } : {}),
    resultPath: `${base}.result.md`, logPath: `${base}.log` };
  rec.dispatchSession = dispatchSession();
  rec.waiterTrackingStartedAt = Date.now();
  rec.watchLine = process.env.FLEET_LINE || null;
  rec.watchSeat = watchRequest('bind', { run: runId, ...watchBinding(rec) });
  // 任务参数只经 IPC 传递，避免把 prompt 或认证参数留在进程命令行/状态文件。
  const fd = openSync(rec.logPath, 'a');
  let child;
  try {
    const inline = ['code', 'gpt'].includes(args[0]) && !args.includes('gcp') && dispatcherReady();
    child = spawn(process.execPath, [cli, inline ? '__code_worker' : '__supervise', runId], {
      detached: true, stdio: ['ignore', fd, fd, 'ipc'],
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
  if (noWait) console.log(`runId: ${runId}\nstatus: ${statePath(runId)}\nresult: ${rec.resultPath}\nlog: ${rec.logPath}`);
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
// Only an equivalent daemon context may take over a local Codex session. Persist
// a fingerprint, never the launcher's environment or authentication material.
export function parkProfile(env = process.env) {
  const keys = Object.keys(env).filter(key =>
    /^(HOME|CODEX_HOME|FLEET_CODEX_(BIN|BACKEND|EFFORT)|FLEET_(NO_CONTINUE|MANAGER_GUARD|SUPERVISION_RESTART|HANDOFF_(ACTIVE_MS|REMIND_MS|TOKENS))|AWS_PROFILE|GOOGLE_CLOUD_PROJECT)$/.test(key) ||
    /(?:TOKEN|API_KEY|PASSWORD|SECRET|CREDENTIAL|BASE_URL|ENDPOINT)$/.test(key)).sort();
  const executable = spawnSync('/usr/bin/which', [env.FLEET_CODEX_BIN || 'codex'], { env, encoding: 'utf8' });
  return createHash('sha256').update(JSON.stringify(['fleet-park-v1',
    executable.stdout?.trim(), keys.map(key => [key, env[key]])])).digest('hex');
}
const efforts = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const executionFlags = new Set(['--low', '--high', '--xhigh', '--max', '--simple', '--terra', '--sol', '--luna', '--astra', '--fast', '--no-fast', '--review']);
export function recoveryEnv(cp) {
  const env = { ...process.env };
  if (cp.execution?.effort === null) delete env.FLEET_CODEX_EFFORT;
  else if (efforts.has(cp.execution?.effort)) env.FLEET_CODEX_EFFORT = cp.execution.effort;
  return env;
}
function dispatcherReady(checkWriters = false) {
  if (process.env.FLEET_PARK_RELEASE === '0') return false;
  if (!existsSync(join(runsDir(), '.park-release-enabled'))) return false;
  const marker = join(runsDir(), '.park-dispatch-v2');
  try {
    // Released generations rely on #79's stable flock inode across wake and stop.
    return statSync(join(runsDir(), '.queue-lock')).isFile() &&
      Date.now() - statSync(marker).mtimeMs < 60_000 &&
      readFileSync(marker, 'utf8') === parkProfile() && (!checkWriters || compatibleParkWriters());
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[park] 无法核验接管条件，本单保留等待进程');
    return false;
  }
}
export async function parkResult(rec) {
  const cp = rec.parkRelease;
  if (existsSync(stopPath(rec.runId))) return { status: 'stopped' };
  const { entries } = readInboxSince(inboxPath(rec.runId), cp.cursor);
  if (entries.some(entry => entry.type === 'ask')) return { status: 'ask' };
  if (entries.length) return { status: 'done', reason: 'say' };
  const entry = readYield(rec.runId);
  if (!entry || entry.at !== cp.entryAt || entry.resolvedAt) throw new Error('等待记录已变更');
  const result = await localCondition(entry.until, { id: entry.sourceId || rec.runId, entry, cwd: rec.cwd });
  return result || (Date.now() >= cp.deadline ? { status: 'timeout' } : null);
}
export async function supervise(cli, wakeId, executeCode) {
  process.on('SIGHUP', () => {});
  process.on('error', err => {
    if (err.code === 'EPIPE' || err.code === 'ERR_IPC_CHANNEL_CLOSED') console.error(`[agent-fleet] 父 IPC 已断开: ${err.code}`);
    else throw err;
  });
  process.on('disconnect', () => console.error('[agent-fleet] 父 IPC 已断开'));
  let stopping = false;
  let child;
  let rec;
  let timer;
  let killTimer;
  let release;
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
    if (!child) {
      if (executeCode && rec) appendInbox(rec.runId, { type: 'stop' });
      return;
    }
    if (!stoppedDescendants.length) stoppedDescendants = collectDescendantPids(child.pid, readPidPpidTable())
      .map(pid => ({ pid, command: processCommand(pid) }));
    killGroup(child.pid, 'SIGTERM');
    killTimer ??= setTimeout(forceStop, 1000);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    if (existsSync(stopPath(process.argv[3]))) stop();
    else console.error(`[agent-fleet] 忽略外部信号 ${signal}`);
  });
  let payload;
  if (wakeId) {
    if (!/^[\w-]+$/.test(wakeId)) throw new Error('无效的等待任务 ID');
    const parked = readState(wakeId);
    if (parked?.status !== 'parked' || String(parked.parkRelease?.parkedAt) !== process.argv[4]) return;
    const cp = parked.parkRelease;
    const matchingProfile = cp.profile === parkProfile();
    const result = matchingProfile ? await parkResult(parked) : { status: 'profile-mismatch' };
    if (!result) return;
    const owned = await claimReleasedPark(wakeId, cp.parkedAt, (current, owner) => {
      const next = { ...current, ...owner, childPid: null, status: 'running', heartbeatAt: new Date().toISOString(),
        parkRelease: { ...cp, result } };
      writeState(next);
      return next;
    });
    if (!owned) return;
    stopping = existsSync(stopPath(wakeId));
    const args = ['code', owned.briefPath, '--cwd', owned.cwd];
    if (owned.reportPath) args.push('--report', owned.reportPath);
    if (cp.execution) args.push(...cp.execution.flags.filter(flag => executionFlags.has(flag)));
    else {
      args.push(owned.astra ? '--astra' : '--sol');
      if (owned.tier === 'high' || owned.tier === 'low') args.push('--' + owned.tier);
      if (owned.review) args.push('--review');
      if (owned.serviceTier === 'priority') args.push('--fast');
    }
    if (cp.noContinue) args.push('--no-continue');
    args.push(...(cp.outputFlags || []));
    for (const [key, value] of Object.entries({ FLEET_SEAT: owned.watchSeat, FLEET_LINE: owned.watchLine,
      FLEET_DISPATCH_SESSION: owned.dispatchSession })) {
      if (value) process.env[key] = value;
    }
    payload = { rec: owned, args };
  } else {
    payload = await new Promise(resolve => process.once('message', resolve));
  }
  if (process.env.FLEET_WATCH_TIMER_RUN) {
    const claimed = watchRequest('claim', { run: payload.rec.runId });
    delete process.env.FLEET_WATCH_TIMER_RUN;
    if (!claimed) {
      process.send?.({ ready: true });
      return;
    }
  }
  rec = { ...payload.rec, sharedWatch: Boolean(executeCode), pid: process.pid, command: processCommand(process.pid) };
  process.env.FLEET_SLOT_RUN_ID = rec.runId;
  const beat = () => { rec.heartbeatAt = new Date().toISOString(); writeState(rec); };
  beat();
  process.on('message', msg => {
    if (!msg.launchDetached || rec.launchDetached) return;
    rec.launchDetached = true;
    // 执行器输出由监督器串行写入，前插警告不会覆盖并发追加的日志。
    writeFileSync(rec.logPath, `${detachedLaunchWarning(rec.runId)}\n${readFileSync(rec.logPath, 'utf8')}`);
    beat();
  });
  if (!executeCode && existsSync('/usr/bin/caffeinate')) {
    const caffeine = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeine.on('error', err => console.error(`caffeinate: ${err.message}`));
    caffeine.unref();
  }
  let genericWatch, genericOffset = 0, genericFragment = '';
  if (!isCodexModel(rec.model)) {
    genericWatch = createExternalSupervision(Date.now());
  }
  const sampleExternal = () => {
    if (!genericWatch || rec.status !== 'running') return;
    const at = Date.now(), state = queueRecord(rec.runId)?.state;
    if (['parked', 'queued', 'waiting'].includes(state)) { genericWatch.pause(at); return; }
    try {
      const fd = openSync(rec.logPath, 'r');
      try {
        const size = fstatSync(fd).size; if (size < genericOffset) genericOffset = 0;
        const len = Math.min(size - genericOffset, 262144);
        if (len > 0) {
          const b = Buffer.alloc(len), n = readSync(fd, b, 0, len, genericOffset); genericOffset += n;
          const lines = (genericFragment + b.subarray(0,n).toString('utf8')).split('\n'); genericFragment = lines.pop() || '';
          for (const line of lines) {
            const text = line.replace(/^\d\d:\d\d:\d\d\s*/, '').trim();
            if (!text || /still waiting|^\[agent-fleet\]|^\[grok-cli\]|^\[agy\]|^收到插话：|^tool=|^\{"(?:type|method)":/.test(text)) continue;
            genericWatch.output(text, at);
          }
        }
      } finally { closeSync(fd); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let gitSig = '';
    if (rec.cwd) {
      const snap = snapshotGit(rec.cwd);
      if (snap.isRepo) {
        const porcelain = spawnSync('git', ['-C', rec.cwd, 'status', '--porcelain'], { encoding: 'utf8', timeout: 2000 });
        gitSig = `|git:${snap.head || ''}:${porcelain.status === 0 ? porcelain.stdout.trim() : ''}`;
      }
    }
    const fingerprint = artifactFingerprint([rec.reportPath, rec.resultPath, ...(readPidRecord(rec.runId)?.artifacts || [])]) + gitSig;
    genericWatch.artifact(fingerprint, at);
    let view = genericWatch.check(at);
    if (view.correction) {
      appendInbox(rec.runId, {type:'say', text:`监督发现${view.correction === 'repeat' ? '相同命令重复且输出相同' : '60 分钟无新输出或产物'}，请核对进展并给出下一步；持续无进展将在 30 分钟后停止并保留交接。`});
      genericWatch.warned(at); view = genericWatch.check(at);
    } else if (view.escalation) {
      const auth = rec.auth || [], actions = rec.actions || [];
      const safe = !auth.includes('deploy-prod') && !auth.includes('paid') && (rec.readonly || (actions.length && actions.every(a => /^(只读|read|readonly|改代码|本地提交)$/.test(a))));
      if (safe) {
        const checkpoint = {runId:rec.runId, progressAt:view.progressAt, reason:view.escalation, logPath:rec.logPath, reportPath:rec.reportPath, next:'核对最后有效进展并接续'};
        writeFileSync(join(runsDir(), `${rec.runId}.supervision-checkpoint.json`), JSON.stringify(checkpoint)+'\n', {mode:0o600});
        view.decision = '停止并保留交接'; stop();
      } else view.decision = '交主会话：无法确认安全中断';
    }
    rec.genericSupervision = view;
  };
  timer = setInterval(() => { try { sampleExternal(); } catch (error) { console.error(`[监督] ${error.message}`); } beat(); }, 30_000);
  try {
    writePidRecord(rec.runId, { pid: rec.pid, command: rec.command, model: rec.model, cwd: rec.cwd,
      startedAt: rec.startedAt, logPath: rec.logPath, finished: false });
    if (wakeId && rec.parkRelease.result.status === 'profile-mismatch')
      throw new Error('等待恢复失败：watch 执行环境指纹已变化。保留原等待记录和线程，交回派单方核验运行环境。');
    const warnings = [];
    if (!wakeId) await registerQueue(rec, warning => warnings.push(redactEvidence(warning)));
    const acknowledge = () => {
      rec.readyAt = new Date().toISOString();
      beat();
      if (process.connected) process.send({ ready: true, warnings });
    };
    const admitted = await acquireSlot(rec.runId, wakeId ? rec.parkRelease.parkedAt : undefined);
    if (!admitted) {
      appendFileSync(rec.logPath, queueEvent('queued'));
      acknowledge();
      for (let attempt = 0; !stopping; attempt++) {
        await new Promise(r => setTimeout(r, slotRetryDelay(attempt)));
        if (!stopping && await acquireSlot(rec.runId, wakeId ? rec.parkRelease.parkedAt : undefined)) break;
      }
    }
    if (stopping) throw new Error('排队任务已停止。');
    if (!admitted) appendFileSync(rec.logPath, queueEvent('wake'));
    const receive = msg => {
      if (msg.parkRelease) release = msg.parkRelease;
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
      if (msg.externalObservation && genericWatch) {
        genericWatch.command(msg.externalObservation.command, msg.externalObservation.output, Date.now());
      }
      if (msg.grokMetadata || msg.codexMetadata || msg.agyMetadata) {
        const meta = msg.grokMetadata ?? msg.codexMetadata ?? msg.agyMetadata;
        const prevSig = rec.failureSignal;
        Object.assign(rec, meta);
        if (meta.failureSignal === undefined && prevSig) rec.failureSignal = prevSig;
        beat();
      }
      if (msg.output !== undefined) output = msg.output;
      if (msg.resultText !== undefined) writeFileSync(rec.resultPath, msg.resultText);
    };
    let code, signal;
    if (executeCode) {
      rec.childPid = rec.pid;
      rec.childCommand = rec.command;
      Object.assign(process.env, { FLEET_DETACHED_RUN_ID: rec.runId, FLEET_SLOT_RUN_ID: rec.runId,
        FLEET_PARENT_RUN_ID: rec.parentRunId || '',
        FLEET_WAKE_GENERATION: wakeId ? String(rec.parkRelease.parkedAt) : '' });
      beat();
      if (admitted) acknowledge();
      const canRelease = () => Boolean(rec.briefPath) && !payload.args.includes('--brief-lines') &&
        !rec.parentRunId && !payload.args.includes('--resumed-from') &&
        (!process.env.FLEET_CODEX_EFFORT || efforts.has(process.env.FLEET_CODEX_EFFORT)) &&
        dispatcherReady(true);
      if (wakeId && !ownsWake(queueRecord(rec.runId), rec.parkRelease.parkedAt)) throw new Error('等待代际执行权已失效');
      await executeCode(payload.args.slice(1), receive, canRelease);
      code = process.exitCode || 0;
    } else {
      child = spawn(process.execPath, [cli, ...payload.args], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env,
          FLEET_WAKE_GENERATION: '', FLEET_DETACHED_RUN_ID: rec.runId, FLEET_SLOT_RUN_ID: rec.runId, FLEET_PARENT_RUN_ID: rec.parentRunId || '', FLEET_DETACHED_BATCH: payload.args[0] === 'run-many' ? '1' : '' },
      });
      child.stdout.on('data', chunk => appendFileSync(rec.logPath, chunk));
      rec.stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { const text = redactEvidence(chunk.toString()); rec.stderr += text; appendFileSync(rec.logPath, text); });
      child.on('message', receive);
      const outcome = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      rec.childPid = child.pid;
      rec.childCommand = processCommand(child.pid);
      beat();
      if (admitted) acknowledge();
      if (stopping) stop();
      ({ code, signal } = await outcome);
    }
    stopping ||= existsSync(stopPath(rec.runId));
    if (release && code === 0 && !stopping) {
      rec.status = 'parked';
      rec.parkRelease = { ...release, profile: parkProfile(),
        execution: { effort: process.env.FLEET_CODEX_EFFORT ?? null, flags: payload.args.filter(arg => executionFlags.has(arg)) },
        outputFlags: payload.args.filter(arg =>
        ['--json', '--full', '--expect-changes', '--judge', '--quiet', '--verbose'].includes(arg)) };
      rec.pid = rec.childPid = rec.codexPid = null;
      rec.command = rec.childCommand = rec.codexCommand = null;
      beat();
      return;
    }
    delete rec.parkRelease;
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
    const blocked = rec.yield?.type === 'blocked' || rec.brief?.continueStop?.startsWith('受阻：');
    rec.status = stopping ? 'stopped' : blocked ? 'blocked' : rec.verdict === 'ok' ? 'done' : 'failed';
    if (stopping || (!blocked && rec.verdict === 'ok' && rec.pending === 'none')) forceStop();
  } catch (err) {
    if (stopping && child?.pid) forceStop();
    rec.status = stopping ? 'stopped' : 'failed';
    rec.verdict = stopping ? 'stopped' : 'fail';
    rec.exitCode = 1;
    rec.dispatchRejected = Boolean(err.dispatchRejected);
    rec.error = redactEvidence(err.message);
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
    if (rec.status !== 'parked') {
      rec.finishedAt = new Date().toISOString();
      if (!existsSync(rec.resultPath)) writeFileSync(rec.resultPath, rec.error ?? '任务被停止，未生成结果。\n');
      if (!summary && rec.brief?.failureReport) writeFileSync(rec.resultPath, `${redactEvidence(readFileSync(rec.resultPath, 'utf8'))}\n\n## 失败事实\n${JSON.stringify(rec.brief.failureReport, null, 2)}\n`);
      if (rec.fallbackWarning) appendFileSync(rec.resultPath, `\n${rec.fallbackWarning}\n`);
      beat();
      try {
        const notes = finishCleanup(rec, listDetached());
        if (rec.status === 'done' && rec.verdict === 'ok' && rec.pending === 'none') {
          appendFileSync(rec.logPath, `[agent-fleet] 自动收尾：${notes.join('；') || '无残留'}\n`);
          if (notes.some(n => n.startsWith('跳过'))) appendResidual(rec, notes.filter(n => n.startsWith('跳过')));
        }
      } catch (err) { appendFileSync(rec.logPath, `[agent-fleet] 自动收尾失败：${err.message}\n`); appendResidual(rec, [`清理失败：${err.message}`]); }
      await setSlotState(rec.runId, rec.status);
      appendFileSync(rec.logPath, `[agent-fleet] done ${rec.status === 'done' ? 'ok' : 'error'}\n`);
    }
    if (process.connected) process.disconnect();
  }
}

function failureFacts(rec) {
  return { model: rec.model, tier: rec.brief?.failureReport?.tier ?? rec.model, stderr: rec.stderr,
    resultPath: rec.resultPath, logPath: rec.logPath,
    ...inspectGit(rec.cwd, snapshotGit(rec.cwd)) };
}

export async function waitDetached(spec, { cwd, timeout, originalOutput = false, quiet = false, alertOnHealth = false } = {}) {
  const resume = await releaseParentSlot();
  try {
  const id = resolveDetached(spec, cwd);
  const started = Date.now();
  let warnedAbnormal = false, warnedMailbox = false, nextMailbox = 0, nextHeartbeat = 0, offset = 0;
  const reports = new Set();
  const progress = progressLimiter(line => process.stdout.write(line + '\n'));
  for (;;) {
    if (alertOnHealth && Date.now() >= nextHeartbeat) { heartbeatWaiter(id, dispatchSession()); nextHeartbeat = Date.now() + 60000; }
    const before = readState(id);
    const rec = reconcileDetached(before);
    if (alertOnHealth && before?.status === 'running' && rec?.abnormalExit && rec.status !== 'running') {
      process.stdout.write(`[agent-fleet] 异常 ${id}: dead\n`);
      return 3;
    }
    if (!rec) throw new Error(`找不到 detach 任务 ${id}`);
    const state = detachedState(rec);
    const assessment = alertOnHealth ? await health({ ...rec, state }, { overdueMs: Number(process.env.FLEET_ASK_OVERDUE_MS) || 900000 }) : null;
    if (assessment && ['running','queued','parked','waiting','abnormal'].includes(state) && (assessment.overdue || ['stale-wait','dead','no-progress','orphan'].includes(assessment.category))) {
      if (assessment.overdue || assessment.category !== 'stale-wait' || assessment.conditionResult?.status !== 'done') {
        process.stdout.write(`[agent-fleet] 异常 ${id}: ${assessment.overdue ? 'ask overdue' : assessment.category}\n`);
        return 3;
      }
    }
    if (!quiet) { const chunk = readProgress(rec.logPath, offset, rec.model); offset = chunk.offset; for (const line of chunk.lines) progress.add(line); for (const line of reportProgress(rec.reportPath)) { const key = line.slice(9); if (!reports.has(key)) { reports.add(key); progress.add(line); } } }
    const terminal = !['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(state);
    if (!quiet && (terminal || Date.now() >= nextMailbox)) {
      nextMailbox = Date.now() + 5000;
      try {
        for (const summary of watchRequest('wait-events', { run: id, terminal })) {
          process.stdout.write(`[agent-fleet] 【待答复 ask】runId=${id} ${summary}\n用 fleet say ${id} "<答复>" 回复；wait 继续等待任务终态。\n`);
        }
      } catch {
        if (!warnedMailbox) process.stderr.write('[agent-fleet] Mini 信箱暂不可读，未读仍留在信箱。\n');
        warnedMailbox = true;
      }
    }
    if (!quiet && state === 'abnormal' && !warnedAbnormal) {
      process.stdout.write(`[agent-fleet] 【心跳异常】${id} 仍有存活进程；wait 继续等待终态，可用 fleet status / fleet stop 检查处理。\n`);
      warnedAbnormal = true;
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
      return (Array.isArray(brief) ? brief.every(b => b.verdict === 'ok') : brief.verdict === 'ok') ? 0 : rec.exitCode || 1;
    }
    if (timeout !== undefined && Date.now() - started >= Number(timeout) * 1000) throw new Error(`等待 ${id} 超时；任务继续运行。`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  } finally { await resume(); }
}

export async function stopDetached(rec) {
  if (rec.status === 'parked' && rec.parkRelease) {
    writeFileSync(stopPath(rec.runId), 'stop');
    const stopped = await claimReleasedPark(rec.runId, rec.parkRelease.parkedAt, current => {
      const next = { ...current, status: 'stopped', exitCode: 1, verdict: 'stopped', finishedAt: new Date().toISOString() };
      delete next.parkRelease;
      writeState(next);
      return next;
    });
    if (!stopped) {
      const latest = readState(rec.runId);
      if (latest?.status === 'parked') return { runId: rec.runId, signaled: false, exited: false };
      return stopDetached(latest);
    }
    await setSlotState(rec.runId, 'stopped');
    return { runId: rec.runId, signaled: false, exited: true };
  }
  if (!isRecordedProcessAlive(rec.pid, rec.command)) {
    const latest = readState(rec.runId);
    if (latest?.status === 'parked' && latest.parkRelease) return stopDetached(latest);
    if (rec.status !== 'running' || !isRecordedProcessAlive(rec.childPid, rec.childCommand)) {
      reconcileDetached(rec, { status: 'stopped', reason: '收到停止请求时监督进程与执行进程均已不存在；按停止结束记录' });
      return { runId: rec.runId, signaled: false, exited: true };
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
    rec.status = 'stopped'; rec.verdict = 'stopped'; rec.exitCode = 1;
    rec.finishedAt = new Date().toISOString();
    rec.failureSignal = makeFailureSignal({ code: 'stopped', raw: '监督进程异常退出后停止执行器', source: 'detach' });
    rec.brief = buildBrief({ ...failureFacts(rec), ok: false, stopped: true, error: '监督进程异常退出后停止执行器', failureSignal: rec.failureSignal,
      resultPath: rec.resultPath, logPath: rec.logPath, durationMs: Date.now() - Date.parse(rec.startedAt) });
    const body = existsSync(rec.resultPath) ? readFileSync(rec.resultPath, 'utf8') : '监督进程异常退出后停止任务，未生成结果。\n';
    writeFileSync(rec.resultPath, `${redactEvidence(body)}\n\n## 失败事实\n${JSON.stringify(rec.brief.failureReport, null, 2)}\n`);
    writeState(rec);
    appendFileSync(rec.logPath, '[agent-fleet] done error stopped\n');
    return { runId: rec.runId, signaled: true, exited: !isPidAlive(rec.childPid) };
  }
  if (rec.status !== 'running') return { runId: rec.runId, signaled: false, exited: !isPidAlive(rec.pid) };
  const check = assertSafeToSignal(rec);
  if (!check.ok) throw new Error(check.reason);
  writeFileSync(stopPath(rec.runId), 'stop');
  process.kill(rec.pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(rec.pid)) await new Promise(resolve => setTimeout(resolve, 100));
  if (isPidAlive(rec.pid)) {
    const again = assertSafeToSignal(rec);
    if (!again.ok) throw new Error(again.reason);
    if (!rec.sharedWatch) killGroup(rec.childPid, 'SIGKILL');
    process.kill(-rec.pid, 'SIGKILL');
  }
  return { runId: rec.runId, signaled: true, exited: !isPidAlive(rec.pid) };
}
