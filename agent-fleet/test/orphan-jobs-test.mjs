import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'fleet-orphan-jobs-test-'));
const runs = join(root, 'runs');
const watchDir = join(root, 'watch');
const watchCache = join(root, 'cache');
mkdirSync(runs, { recursive: true });
mkdirSync(watchDir, { recursive: true });
mkdirSync(watchCache, { recursive: true });

const cliPath = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const fleetBin = fileURLToPath(new URL('../bin/fleet', import.meta.url));
const fleetGoBin = fileURLToPath(new URL('../bin/fleet-go', import.meta.url));
const watchPy = fileURLToPath(new URL('../bin/fleet-watch.py', import.meta.url));
const lineCheckBin = fileURLToPath(new URL('../bin/fleet-line-check.mjs', import.meta.url));

const baseEnv = {
  ...process.env,
  HOME: root,
  AGENT_FLEET_RUNS_DIR: runs,
  AGENT_FLEET_LEDGER: join(root, 'ledger'),
  FLEET_WATCH_DIR: watchDir,
  FLEET_WATCH_CACHE: watchCache,
  FLEET_NO_ARCHIVE_SWEEP: '1',
  FLEET_NO_RUNS_ARCHIVE: '1',
  FLEET_SLOT_CAPACITY: '8',
  FLEET_CODEX_BACKEND: 'exec',
  FLEET_NO_CONTINUE: '1',
};
for (const key of [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'FLEET_SLOT_RUN_ID',
  'FLEET_DETACHED_RUN_ID',
  'FLEET_PARENT_RUN_ID',
  'FLEET_DETACHED_BATCH',
  'FLEET_DISPATCH_ATTEMPT',
  'FLEET_DISPATCH_TASK',
  'FLEET_LAUNCH_META_PATH',
]) {
  delete baseEnv[key];
  delete process.env[key];
}
Object.assign(process.env, baseEnv);

const {
  startBackground,
  listOrphanJobs,
  stopJobsForRun,
  isJobProcessAlive,
  currentHost,
  currentBootAt,
} = await import('../src/yield.mjs');
const { isPidAlive } = await import('../src/pid.mjs');

const cleanupPids = new Set();
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const readJob = (id) => readJson(join(runs, `${id}.job.json`));
const readRun = (id) => readJson(join(runs, `${id}.json`));

async function waitUntil(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(40);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function isRealPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    const out = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return Boolean(out) && !out.startsWith('Z');
  } catch {
    return false;
  }
}

function makeWorkerStub(scriptPath, body) {
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return scriptPath;
}

function launchStubRun(stubPath, name, extraEnv = {}) {
  const res = spawnSync(
    process.execPath,
    [cliPath, 'code', 'test brief', '--sol', '--no-continue', '--no-ambition', '--no-wait', '--cwd', root, '--name', name],
    {
      env: { ...baseEnv, FLEET_CODEX_BIN: stubPath, ...extraEnv },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, `launch ${name} failed: ${res.stderr}\n${res.stdout}`);
  const match = res.stdout.match(/^runId:\s*(\S+)/m);
  assert(match, `missing runId in stdout: ${res.stdout}`);
  return match[1];
}

try {
  // 1. Regression: real detached parent launches fleet bg (with grandchild); fleet stop kills wrapper + child + grandchild within bounded time.
  {
    const infoFile = join(root, 's1-info.json');
    const grandPidFile = join(root, 's1-grand.pid');
    const childScript = join(root, 's1-child.cjs');
    writeFileSync(
      childScript,
      `const fs = require('fs'), { spawn } = require('child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid));
console.log('child-ready');
setInterval(() => {}, 1000);
`,
    );
    const stub = makeWorkerStub(
      join(root, 's1-codex.cjs'),
      `const fs = require('fs'), { execFileSync } = require('child_process');
const out = execFileSync(process.execPath, [${JSON.stringify(cliPath)}, 'bg', '--', process.execPath, ${JSON.stringify(childScript)}], { encoding: 'utf8' });
fs.writeFileSync(${JSON.stringify(infoFile)}, out);
setInterval(() => {}, 1000);
`,
    );
    const runId = launchStubRun(stub, 'stop-kills-bg');
    await waitUntil(() => existsSync(infoFile) && existsSync(grandPidFile), 's1 bg + grandchild started');
    const bg = readJson(infoFile);
    const grandPid = Number(readFileSync(grandPidFile, 'utf8').trim());
    cleanupPids.add(grandPid);
    const jobBefore = await waitUntil(() => {
      const rec = readJob(bg.jobId);
      return rec.childPid ? rec : null;
    }, 's1 job childPid recorded');
    cleanupPids.add(jobBefore.pid);
    cleanupPids.add(jobBefore.childPid);
    assert.equal(jobBefore.parentRunId, runId, 'job.json must record parentRunId');
    assert.equal(bg.parentRunId, runId, 'fleet bg output includes parentRunId');
    assert(isRealPidAlive(jobBefore.pid), 'wrapper alive before stop');
    assert(isRealPidAlive(jobBefore.childPid), 'child alive before stop');
    assert(isRealPidAlive(grandPid), 'grandchild alive before stop');

    const startedStop = Date.now();
    const stopRes = spawnSync(process.execPath, [cliPath, 'stop', runId], { env: baseEnv, encoding: 'utf8' });
    assert.equal(stopRes.status, 0, stopRes.stderr);
    const elapsedMs = Date.now() - startedStop;
    assert(elapsedMs < 6000, `stop took too long: ${elapsedMs}ms`);

    await waitUntil(
      () => !isRealPidAlive(jobBefore.pid) && !isRealPidAlive(jobBefore.childPid) && !isRealPidAlive(grandPid),
      's1 wrapper + child + grandchild exited',
      3000,
    );
    const runAfter = readRun(runId);
    assert.equal(runAfter.status, 'stopped');
    const jobAfter = readJob(bg.jobId);
    assert.equal(jobAfter.status, 'stopped');
    assert.equal(jobAfter.exitReason, 'parent-stopped');
    assert.equal(isJobProcessAlive(bg.jobId, jobAfter), false);
    console.log(`PASS 1: fleet stop terminated parent + bg wrapper + child + grandchild in ${elapsedMs}ms`);
  }

  // 2. Parent ends naturally with done (regular bg job + --ready-fd service) AND failed -> all owned jobs exit cleanly.
  {
    const infoFile = join(root, 's2-done-info.json');
    const svcScript = join(root, 's2-svc.cjs');
    writeFileSync(
      svcScript,
      `const fs = require('fs');
fs.writeSync(3, 'READY\\n');
setInterval(() => {}, 1000);
`,
    );
    const doneStub = makeWorkerStub(
      join(root, 's2-done-codex.cjs'),
      `const fs = require('fs'), { execFileSync } = require('child_process');
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const j1 = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(cliPath)}, 'bg', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'], { encoding: 'utf8' }));
const j2 = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(cliPath)}, 'bg', '--ready-fd', '--', process.execPath, ${JSON.stringify(svcScript)}], { encoding: 'utf8' }));
fs.writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify({ j1, j2 }));
const deadline = Date.now() + 4000;
while (Date.now() < deadline) {
  try {
    const rec = JSON.parse(fs.readFileSync(${JSON.stringify(runs)} + '/' + j2.jobId + '.job.json', 'utf8'));
    if (rec.status === 'done' && rec.exitReason === 'ready-signal') break;
  } catch {}
}
if (outPath) fs.writeFileSync(outPath, 'all done\\n');
process.exit(0);
`,
    );
    const doneRunId = launchStubRun(doneStub, 'done-kills-bg');
    await waitUntil(() => {
      try { return readRun(doneRunId).status === 'done'; } catch { return false; }
    }, 's2 done run finished', 10000);
    const { j1, j2 } = readJson(infoFile);
    const rec1 = readJob(j1.jobId);
    const rec2 = readJob(j2.jobId);
    cleanupPids.add(rec1.pid);
    cleanupPids.add(rec2.pid);
    assert.equal(isRealPidAlive(rec1.pid), false, 'regular bg wrapper exited when parent done');
    assert.equal(rec1.status, 'stopped');
    assert.equal(rec1.exitReason, 'parent-done');
    assert.equal(isRealPidAlive(rec2.pid), false, 'ready-fd service wrapper exited when parent done');
    if (rec2.childPid) assert.equal(isRealPidAlive(rec2.childPid), false, 'ready-fd service child exited when parent done');
    assert.equal(rec2.status, 'done', 'ready-fd preserves readiness status');
    assert.equal(rec2.exitReason, 'ready-signal');
    assert.equal(rec2.stopReason, 'parent-done');
    assert(Number.isFinite(rec2.terminatedAt));

    // 2b: Parent exits with failed
    const failInfoFile = join(root, 's2-fail-info.json');
    const failStub = makeWorkerStub(
      join(root, 's2-fail-codex.cjs'),
      `const fs = require('fs'), { execFileSync } = require('child_process');
const out = execFileSync(process.execPath, [${JSON.stringify(cliPath)}, 'bg', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'], { encoding: 'utf8' });
fs.writeFileSync(${JSON.stringify(failInfoFile)}, out);
process.exit(1);
`,
    );
    const failRunId = launchStubRun(failStub, 'fail-kills-bg');
    await waitUntil(() => {
      try { return readRun(failRunId).status === 'failed'; } catch { return false; }
    }, 's2 failed run finished', 10000);
    const failJob = readJson(failInfoFile);
    const failRec = readJob(failJob.jobId);
    cleanupPids.add(failRec.pid);
    assert.equal(isRealPidAlive(failRec.pid), false, 'bg wrapper exited when parent failed');
    assert.equal(failRec.status, 'stopped');
    assert.equal(failRec.exitReason, 'parent-failed');
    console.log('PASS 2: parent done (regular + ready-fd) and parent failed both terminate owned bg jobs');
  }

  // 3. Stubborn child ignoring SIGTERM escalates to SIGKILL and exits within bounded time.
  {
    const infoFile = join(root, 's3-info.json');
    const stubbornScript = join(root, 's3-stubborn.cjs');
    const readyFile = join(root, 's3-ready');
    writeFileSync(
      stubbornScript,
      `const fs = require('fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const stub = makeWorkerStub(
      join(root, 's3-codex.cjs'),
      `const fs = require('fs'), { execFileSync } = require('child_process');
const out = execFileSync(process.execPath, [${JSON.stringify(cliPath)}, 'bg', '--', process.execPath, ${JSON.stringify(stubbornScript)}], { encoding: 'utf8' });
fs.writeFileSync(${JSON.stringify(infoFile)}, out);
setInterval(() => {}, 1000);
`,
    );
    const runId = launchStubRun(stub, 'stop-stubborn-bg');
    await waitUntil(() => existsSync(infoFile) && existsSync(readyFile), 's3 stubborn child armed');
    const bg = readJson(infoFile);
    const stubbornPid = Number(readFileSync(readyFile, 'utf8').trim());
    const jobBefore = readJob(bg.jobId);
    cleanupPids.add(jobBefore.pid);
    cleanupPids.add(stubbornPid);

    const startedStop = Date.now();
    const stopRes = spawnSync(process.execPath, [cliPath, 'stop', runId], { env: baseEnv, encoding: 'utf8' });
    assert.equal(stopRes.status, 0, stopRes.stderr);
    const elapsedMs = Date.now() - startedStop;
    assert(elapsedMs < 7000, `stubborn stop took too long: ${elapsedMs}ms`);
    await waitUntil(() => !isRealPidAlive(jobBefore.pid) && !isRealPidAlive(stubbornPid), 'stubborn child killed', 3000);
    assert.equal(readJob(bg.jobId).status, 'stopped');
    console.log(`PASS 3: SIGTERM-ignoring child escalated to SIGKILL and exited in ${elapsedMs}ms`);
  }

  // 4 & 5. Visibility in status / patrol / fleet-watch --patrol / fleet-line-check + automatic orphan cleanup via fleet-watch --dispatch & fleet stop.
  {
    const nowIso = new Date().toISOString();
    const oldFinishedIso = new Date(Date.now() - 60_000).toISOString();
    const myCmd = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();

    // Terminal parent (stopped)
    const stoppedParent = '2026-12-13T10-00-00-000Z-detach-dead0001';
    writeFileSync(
      join(runs, `${stoppedParent}.json`),
      JSON.stringify({
        runId: stoppedParent,
        name: 'fu-apily-latency-sim',
        detach: true,
        status: 'stopped',
        verdict: 'stopped',
        pid: 99999991,
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        heartbeatAt: oldFinishedIso,
        finishedAt: oldFinishedIso,
        cwd: root,
        model: 'gpt-6.3-astra',
      }),
    );

    // Live parent
    const liveParent = '2026-12-13T10-01-00-000Z-detach-live0002';
    writeFileSync(
      join(runs, `${liveParent}.json`),
      JSON.stringify({
        runId: liveParent,
        name: 'active-parent-sim',
        detach: true,
        status: 'running',
        pid: process.pid,
        command: myCmd,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        cwd: root,
        model: 'agy',
      }),
    );

    // Terminal parent whose job is actively awaited by liveParent (should NOT be treated as orphan!)
    const handedOffParent = '2026-12-13T10-02-00-000Z-detach-hand0003';
    writeFileSync(
      join(runs, `${handedOffParent}.json`),
      JSON.stringify({
        runId: handedOffParent,
        name: 'handed-off-parent',
        detach: true,
        status: 'done',
        verdict: 'ok',
        pid: 99999992,
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        heartbeatAt: oldFinishedIso,
        finishedAt: oldFinishedIso,
        cwd: root,
        model: 'agy',
      }),
    );

    // Archived terminal parent
    const archDir = join(root, 'runs-archive-2026-12-13');
    mkdirSync(archDir, { recursive: true });
    const archivedParent = '2026-12-13T09-00-00-000Z-detach-arch0004';
    writeFileSync(
      join(archDir, `${archivedParent}.json`),
      JSON.stringify({
        runId: archivedParent,
        name: 'archived-stopped-parent',
        detach: true,
        status: 'stopped',
        verdict: 'stopped',
        pid: 99999993,
        startedAt: new Date(Date.now() - 3600_000).toISOString(),
        finishedAt: oldFinishedIso,
        cwd: root,
        model: 'agy',
      }),
    );

    // Job A: explicit parentRunId -> stoppedParent (ORPHAN)
    const jobA = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: stoppedParent });
    // Job B: legacy job WITHOUT parentRunId, referenced only via stoppedParent.yield (ORPHAN)
    const jobB = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: null });
    writeFileSync(
      join(runs, `${stoppedParent}.yield`),
      JSON.stringify({
        type: 'park',
        until: `job:${jobB.jobId}`,
        say: 'check',
        at: Date.now() - 90_000,
        timeoutMs: 3600_000,
        resolvedAt: Date.now() - 60_000,
        result: { status: 'stopped', reason: 'supervisor-terminal', terminalStatus: 'stopped' },
      }),
    );
    // Job C: standalone job without parentRunId or yield ref (NOT orphan — e.g. persistent daemon / interactive bg)
    const jobC = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: null });
    // Job D: owned by liveParent (NOT orphan)
    const jobD = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: liveParent });
    // Job E: owned by handedOffParent, BUT liveParent is actively parked on jobE (NOT orphan)
    const jobE = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: handedOffParent });
    writeFileSync(
      join(runs, `${liveParent}.yield`),
      JSON.stringify({ type: 'park', until: `job:${jobE.jobId}`, say: 'check', at: Date.now() - 5000, timeoutMs: 3600_000 }),
    );
    // Job F: owned by archivedParent (ORPHAN — parent archived!)
    const jobF = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: archivedParent });

    // Safety guard: decoy live process with fake job.json pointing to its PID (no --job) + foreign host job
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    cleanupPids.add(decoy.pid);
    writeFileSync(
      join(runs, 'job-decoy-pid.job.json'),
      JSON.stringify({
        status: 'running',
        pid: decoy.pid,
        parentRunId: stoppedParent,
        host: currentHost(),
        bootAt: currentBootAt(),
        startedAt: Date.now() - 30_000,
      }),
    );
    writeFileSync(
      join(runs, 'job-foreign-host.job.json'),
      JSON.stringify({
        status: 'running',
        pid: decoy.pid,
        parentRunId: stoppedParent,
        host: 'other-host.local',
        bootAt: 12345,
        startedAt: Date.now() - 30_000,
      }),
    );

    for (const j of [jobA, jobB, jobC, jobD, jobE, jobF]) {
      const r = await waitUntil(() => {
        const rec = readJob(j.jobId);
        return rec.childPid ? rec : null;
      }, `${j.jobId} started`);
      cleanupPids.add(r.pid);
      cleanupPids.add(r.childPid);
    }

    const expectedOrphans = [jobA.jobId, jobB.jobId, jobF.jobId].sort();
    const listed = listOrphanJobs();
    assert.deepEqual(listed.map((o) => o.jobId).sort(), expectedOrphans, 'listOrphanJobs matches exact orphan set');
    assert.equal(listed.find((o) => o.jobId === jobA.jobId).ownership, 'explicit');
    assert.equal(listed.find((o) => o.jobId === jobB.jobId).ownership, 'yield-ref');

    // fleet status (human)
    const statusHuman = spawnSync(fleetBin, ['status', '--fresh'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(statusHuman.status, 0, statusHuman.stderr);
    assert.match(statusHuman.stdout, /【孤儿后台作业（父单已结束、作业仍在跑）】/);
    for (const id of expectedOrphans) assert(statusHuman.stdout.includes(id), `status missing ${id}: ${statusHuman.stdout}`);
    for (const id of [jobC.jobId, jobD.jobId, jobE.jobId]) assert(!statusHuman.stdout.includes(id), `status falsely listed ${id}`);

    // fleet status --orphans --json
    const statusOrphans = spawnSync(fleetBin, ['status', '--orphans', '--json'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(statusOrphans.status, 0, statusOrphans.stderr);
    assert.deepEqual(JSON.parse(statusOrphans.stdout).map((o) => o.jobId).sort(), expectedOrphans);

    // fleet status --json remains an array and annotates parent row
    const statusJson = spawnSync(fleetBin, ['status', '--fresh', '--json'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(statusJson.status, 0, statusJson.stderr);
    const parsedRows = JSON.parse(statusJson.stdout);
    assert(Array.isArray(parsedRows));
    const parentRow = parsedRows.find((r) => r.runId === stoppedParent);
    assert(parentRow, 'stopped parent row present');
    assert.deepEqual(parentRow.orphanJobs.map((o) => o.jobId).sort(), [jobA.jobId, jobB.jobId].sort());

    // fleet-go patrol --summary (--json and text)
    const patrolJson = spawnSync(fleetGoBin, ['patrol', '--summary', '--json'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(patrolJson.status, 0, patrolJson.stderr);
    assert.deepEqual(JSON.parse(patrolJson.stdout).orphanJobs.map((o) => o.jobId).sort(), expectedOrphans);

    const patrolText = spawnSync(fleetGoBin, ['patrol', '--summary'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(patrolText.status, 0, patrolText.stderr);
    assert.match(patrolText.stdout, /孤儿后台作业（父单已结束、作业仍在跑）:/);
    for (const id of expectedOrphans) assert(patrolText.stdout.includes(id), `patrol missing ${id}`);

    // fleet-watch.py --patrol reports orphanJobs WITHOUT killing them
    const watchPatrol = spawnSync('python3', [watchPy, '--patrol'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(watchPatrol.status, 0, watchPatrol.stderr);
    const watchFacts = JSON.parse(watchPatrol.stdout);
    assert.deepEqual(watchFacts.orphanJobs.map((o) => o.jobId).sort(), expectedOrphans);
    assert(isJobProcessAlive(jobA.jobId, readJob(jobA.jobId)), '--patrol must stay read-only for orphan jobs');

    // fleet-line-check.mjs surfaces orphan jobs
    const anchorFile = join(root, 'anchor.md');
    writeFileSync(anchorFile, '## 方向锚\n- A1 测试项 — active-parent-sim｜在途｜下次必动时间=2027-01-01T00:00:00+08:00\n');
    const lineCheck = spawnSync(process.execPath, [lineCheckBin, '--line', 'test-line', '--anchor', anchorFile], { env: baseEnv, encoding: 'utf8' });
    assert.equal(lineCheck.status, 0, lineCheck.stderr);
    assert.match(lineCheck.stdout, /🔴 孤儿后台作业/);
    assert(lineCheck.stdout.includes(jobA.jobId));

    // fleet-go status surfaces orphan jobs
    const fleetGoStatus = spawnSync(fleetGoBin, ['status'], {
      env: { ...baseEnv, PATH: `${resolve(fleetBin, '..')}:${baseEnv.PATH}` },
      encoding: 'utf8',
    });
    assert.equal(fleetGoStatus.status, 0, fleetGoStatus.stderr);
    assert.match(fleetGoStatus.stdout, /孤儿后台作业/);
    assert(fleetGoStatus.stdout.includes(jobA.jobId));
    console.log('PASS 4: status, patrol --summary, fleet-watch --patrol, fleet-line-check, fleet-go status all list orphans accurately');

    // 5a: fleet stop on already-stopped parent cleans up its own orphans (Job A & Job B) without touching Job C/D/E/F/decoy!
    const stopAlready = spawnSync(process.execPath, [cliPath, 'stop', stoppedParent], { env: baseEnv, encoding: 'utf8' });
    assert.equal(stopAlready.status, 0, stopAlready.stderr);
    assert.equal(isJobProcessAlive(jobA.jobId, readJob(jobA.jobId)), false, 'jobA stopped by fleet stop on terminal parent');
    assert.equal(isJobProcessAlive(jobB.jobId, readJob(jobB.jobId)), false, 'legacy jobB stopped by fleet stop on terminal parent');
    assert.equal(readJob(jobA.jobId).status, 'stopped');
    assert.equal(readJob(jobB.jobId).status, 'stopped');
    assert(isJobProcessAlive(jobF.jobId, readJob(jobF.jobId)), 'unrelated archived-parent jobF still alive before watch reap');
    assert(isRealPidAlive(decoy.pid), 'decoy PID untouched');

    // 5b: fleet-watch.py --once --dispatch automatically reaps remaining orphan (Job F, even with archived parent!)
    //     and leaves Job C (standalone), Job D (live parent), Job E (awaited by live parent), and decoy alive!
    const reapTick = spawnSync('python3', [watchPy, '--once', '--dispatch'], {
      env: { ...baseEnv, FLEET_ORPHAN_JOB_GRACE_SECONDS: '0' },
      encoding: 'utf8',
    });
    assert.equal(reapTick.status, 0, reapTick.stderr);
    assert.equal(isJobProcessAlive(jobF.jobId, readJob(jobF.jobId)), false, 'jobF reaped by fleet-watch --dispatch');
    assert.equal(readJob(jobF.jobId).status, 'stopped');
    assert.equal(readJob(jobF.jobId).exitReason, 'orphan-parent-stopped');
    assert.equal(listOrphanJobs().length, 0, 'zero orphans left after watch reap');

    // Protected jobs & decoy MUST still be alive!
    assert(isJobProcessAlive(jobC.jobId, readJob(jobC.jobId)), 'standalone unowned jobC untouched');
    assert(isJobProcessAlive(jobD.jobId, readJob(jobD.jobId)), 'live-parent jobD untouched');
    assert(isJobProcessAlive(jobE.jobId, readJob(jobE.jobId)), 'live-awaited jobE untouched');
    assert(isRealPidAlive(decoy.pid), 'decoy process untouched');

    // Clean up test processes C, D, E, decoy cleanly
    await stopJobsForRun(liveParent, { reason: 'test-cleanup' });
    for (const j of [jobC, jobD, jobE]) {
      const rec = readJob(j.jobId);
      if (rec.pid && isRealPidAlive(rec.pid)) {
        try { process.kill(rec.pid, 'SIGTERM'); } catch {}
      }
    }
    try { decoy.kill('SIGKILL'); } catch {}
    await waitUntil(
      () => !isRealPidAlive(readJob(jobC.jobId).pid) && !isRealPidAlive(readJob(jobD.jobId).pid) && !isRealPidAlive(readJob(jobE.jobId).pid),
      'test jobs C/D/E cleaned',
      3000,
    );
    console.log('PASS 5: fleet stop on terminal parent and fleet-watch --dispatch auto-reap orphans while protecting live/unowned/decoy processes');
  }

  // 6. Crashed parent (supervisor killed with SIGKILL while status still says "running") -> orphan detected (parentStatus=dead) & auto-reaped by fleet-watch --dispatch.
  {
    const deadParent = '2026-12-13T10-05-00-000Z-detach-crash005';
    writeFileSync(
      join(runs, `${deadParent}.json`),
      JSON.stringify({
        runId: deadParent,
        name: 'crashed-parent-sim',
        detach: true,
        status: 'running',
        pid: 99999994,
        command: 'node bin/agent-fleet.mjs __supervise ' + deadParent,
        childPid: 99999995,
        childCommand: 'node bin/agent-fleet.mjs code ...',
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 100_000).toISOString(),
        cwd: root,
        model: 'agy',
      }),
    );
    const crashJob = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root, { parentRunId: deadParent });
    const jobRec = await waitUntil(() => {
      const r = readJob(crashJob.jobId);
      return r.childPid ? r : null;
    }, 's6 crash job started');
    cleanupPids.add(jobRec.pid);
    cleanupPids.add(jobRec.childPid);

    const found = listOrphanJobs();
    assert.equal(found.length, 1);
    assert.equal(found[0].jobId, crashJob.jobId);
    assert.equal(found[0].parentStatus, 'dead');

    const reap = spawnSync('python3', [watchPy, '--once', '--dispatch'], {
      env: { ...baseEnv, FLEET_ORPHAN_JOB_GRACE_SECONDS: '0' },
      encoding: 'utf8',
    });
    assert.equal(reap.status, 0, reap.stderr);
    assert.equal(isJobProcessAlive(crashJob.jobId, readJob(crashJob.jobId)), false, 'crashed-parent job reaped');
    assert.equal(readJob(crashJob.jobId).status, 'stopped');
    assert.equal(readJob(crashJob.jobId).exitReason, 'orphan-parent-dead');
    assert.equal(listOrphanJobs().length, 0);
    console.log('PASS 6: crashed parent (status=running, dead pids) orphan detected and auto-reaped');
  }

  console.log('ALL PASS orphan-jobs-test');
} finally {
  for (const pid of cleanupPids) {
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  rmSync(root, { recursive: true, force: true });
}
