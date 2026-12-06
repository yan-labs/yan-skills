import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'fleet-park-job-wake-'));
const runs = join(root, 'runs');
const watchDir = join(root, 'watch');
const watchCache = join(root, 'cache');
mkdirSync(runs, { recursive: true });
mkdirSync(watchDir, { recursive: true });
mkdirSync(watchCache, { recursive: true });

Object.assign(process.env, {
  HOME: root,
  AGENT_FLEET_RUNS_DIR: runs,
  AGENT_FLEET_LEDGER: join(root, 'ledger'),
  FLEET_WATCH_DIR: watchDir,
  FLEET_WATCH_CACHE: watchCache,
  FLEET_NO_ARCHIVE_SWEEP: '1',
  FLEET_SLOT_CAPACITY: '4',
  FLEET_DETACHED_RUN_ID: 'park-job-parent',
  FLEET_SLOT_RUN_ID: 'park-job-parent',
  TEST_DIR: root,
});
for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_CODEX_BACKEND']) delete process.env[key];

const {
  startBackground,
  localCondition,
  observeJob,
  finalizeJobRecord,
  writeYield,
  readWaitReceipt,
  resolveYield,
} = await import('../src/yield.mjs');
const { health } = await import('../src/health.mjs');
const { runCode } = await import('../src/code-runner.mjs');
const { registerQueue, acquireSlot, queueRecord, setSlotState } = await import('../src/queue.mjs');

const readJob = jobId => JSON.parse(readFileSync(join(runs, `${jobId}.job.json`), 'utf8'));
const waitUntil = async (fn, label, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`timed out waiting for ${label}`);
};

try {
  // 1. Writer side: normal exit 0 writes complete finishedAt/endedAt/code/exitCode/pid.
  {
    const bg = startBackground([process.execPath, '-e', 'console.log("ok-job")'], root);
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'bg exit 0');
    assert.equal(res.status, 'done');
    assert.equal(res.exitCode, 0);
    assert(Number.isFinite(res.endedAt));
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'done');
    assert.equal(rec.code, 0);
    assert.equal(rec.exitCode, 0);
    assert.equal(rec.signal, null);
    assert(Number.isFinite(rec.finishedAt));
    assert.equal(rec.endedAt, rec.finishedAt);
    assert(Number.isInteger(rec.pid) && rec.pid > 0);
    assert.equal(rec.exitReason, undefined);
    console.log('PASS 1: writer normal exit 0');
  }

  // 2. Writer side: non-zero exit (timeout 124) writes exitCode/code/endedAt/finishedAt.
  {
    const bg = startBackground([process.execPath, '-e', 'process.exit(124)'], root);
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'bg exit 124');
    assert.equal(res.status, 'failed');
    assert.equal(res.exitCode, 124);
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.code, 124);
    assert.equal(rec.exitCode, 124);
    assert(Number.isFinite(rec.endedAt));
    assert.equal(rec.endedAt, rec.finishedAt);
    console.log('PASS 2: writer non-zero exit 124');
  }

  // 3. Writer side: child killed by SIGKILL writes exitCode=null, signal=SIGKILL, exitReason.
  {
    const bg = startBackground([process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")'], root);
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'bg SIGKILL');
    assert.equal(res.status, 'failed');
    assert.equal(res.signal, 'SIGKILL');
    assert.equal(res.exitReason, 'signal:SIGKILL');
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.code, null);
    assert.equal(rec.exitCode, null);
    assert.equal(rec.signal, 'SIGKILL');
    assert.equal(rec.exitReason, 'signal:SIGKILL');
    assert(Number.isFinite(rec.endedAt));
    assert.equal(rec.endedAt, rec.finishedAt);
    console.log('PASS 3: writer child SIGKILL');
  }

  // 4. Writer side: spawn error ENOENT writes exitCode=null, error, exitReason=spawn-error, endedAt.
  {
    const bg = startBackground(['/nonexistent-binary-for-park-job-wake-test'], root);
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'bg ENOENT');
    assert.equal(res.status, 'failed');
    assert.equal(res.exitReason, 'spawn-error');
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.code, null);
    assert.equal(rec.exitCode, null);
    assert.equal(rec.exitReason, 'spawn-error');
    assert(typeof rec.error === 'string' && rec.error.length > 0);
    assert(Number.isFinite(rec.endedAt));
    console.log('PASS 4: writer spawn error');
  }

  // 5. Writer side: wrapper receives SIGTERM -> writes terminal job.json with wrapper-signal:SIGTERM.
  {
    const bg = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root);
    const wrapperPid = await waitUntil(() => {
      const rec = readJob(bg.jobId);
      return Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    }, 'wrapper pid written');
    process.kill(wrapperPid, 'SIGTERM');
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'wrapper SIGTERM');
    assert.equal(res.status, 'failed');
    assert.equal(res.signal, 'SIGTERM');
    assert.equal(res.exitReason, 'wrapper-signal:SIGTERM');
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.exitCode, null);
    assert.equal(rec.exitReason, 'wrapper-signal:SIGTERM');
    assert(Number.isFinite(rec.endedAt));
    console.log('PASS 5: wrapper SIGTERM finalized cleanly');
  }

  // 6. Evaluator side: dead wrapper (SIGKILL/OOM) with status=running is reconciled to failed and wakes!
  {
    const bg = startBackground([process.execPath, '-e', 'setInterval(() => {}, 1000)'], root);
    const wrapperPid = await waitUntil(() => {
      const rec = readJob(bg.jobId);
      return Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    }, 'wrapper pid for SIGKILL');
    // Kill wrapper with SIGKILL (bypassing JS signal handlers) and verify observeJob reconciles it.
    process.kill(wrapperPid, 'SIGKILL');
    const res = await waitUntil(() => localCondition(bg.until, { id: 'p', entry: { at: Date.now() }, cwd: root }), 'dead wrapper reconciled');
    assert.equal(res.status, 'failed');
    assert.equal(res.exitReason, 'wrapper-exited');
    const rec = readJob(bg.jobId);
    assert.equal(rec.status, 'failed');
    assert.equal(rec.exitCode, null);
    assert.equal(rec.exitReason, 'wrapper-exited');
    assert(Number.isFinite(rec.endedAt));
    console.log('PASS 6: dead wrapper reconciled on probe');
  }

  // 7. Evaluator side: both record shapes (null endedAt/exitCode AND complete) + all terminal statuses wake!
  {
    const cases = [
      { id: 'job-null-done', rec: { status: 'done', endedAt: null, exitCode: null, logPath: '/tmp/a.log' }, expected: 'done' },
      { id: 'job-full-done', rec: { status: 'done', startedAt: 100, finishedAt: 200, endedAt: 200, code: 0, exitCode: 0, signal: null, logPath: '/tmp/b.log' }, expected: 'done' },
      { id: 'job-legacy-done', rec: { status: 'done', startedAt: 100, finishedAt: 200, code: 0, signal: null, logPath: '/tmp/c.log' }, expected: 'done' },
      { id: 'job-null-failed', rec: { status: 'failed', endedAt: null, exitCode: null }, expected: 'failed' },
      { id: 'job-timeout', rec: { status: 'timeout', endedAt: null, exitCode: null }, expected: 'failed', jobStatus: 'timeout' },
      { id: 'job-killed', rec: { status: 'killed', endedAt: null, exitCode: null }, expected: 'failed', jobStatus: 'killed' },
      { id: 'job-disconnected', rec: { status: 'disconnected', endedAt: null, exitCode: null }, expected: 'failed', jobStatus: 'disconnected' },
    ];
    for (const c of cases) {
      writeFileSync(join(runs, `${c.id}.job.json`), JSON.stringify(c.rec));
      const res = observeJob(c.id);
      assert(res, `${c.id} should evaluate terminal`);
      assert.equal(res.status, c.expected, `${c.id} status`);
      if (c.jobStatus) assert.equal(res.jobStatus, c.jobStatus, `${c.id} jobStatus`);
    }
    const stillRunning = 'job-still-running';
    writeFileSync(join(runs, `${stillRunning}.job.json`), JSON.stringify({ status: 'running', startedAt: Date.now() }));
    assert.equal(observeJob(stillRunning), null, 'running job without dead pid stays pending');
    // finalizeJobRecord sanity
    const finalized = finalizeJobRecord({ startedAt: 1 }, { code: null, signal: null });
    assert.equal(finalized.status, 'failed');
    assert.equal(finalized.exitCode, null);
    assert.equal(finalized.exitReason, 'unknown-exit');
    assert(Number.isFinite(finalized.endedAt));
    console.log('PASS 7: all terminal shapes & statuses wake without blocking on null fields');
  }

  // 8. waitReceipt tracks compound all:[job:..., gh-run:...] instead of staying frozen on previous job.
  {
    const runId = 'receipt-test';
    writeFileSync(join(runs, 'job-r1.job.json'), JSON.stringify({ status: 'done', endedAt: 1, exitCode: 0 }));
    writeFileSync(join(runs, 'job-r2.job.json'), JSON.stringify({ status: 'running', startedAt: Date.now() }));
    const y1 = writeYield(runId, { type: 'park', until: 'job:job-r1', say: 'check r1', timeout: '5m' });
    resolveYield(runId, y1, { status: 'done' });
    assert.equal(readWaitReceipt(runId).condition, 'job:job-r1');
    assert.equal(readWaitReceipt(runId).status, 'done');
    const sha = 'a'.repeat(40);
    const compound = `all:${JSON.stringify(['job:job-r2', `gh-run:https://github.com/org/repo/actions/runs/999@${sha}`])}`;
    const y2 = writeYield(runId, { type: 'park', until: compound, say: 'check all', timeout: '5m' });
    assert.equal(readWaitReceipt(runId).condition, compound);
    assert.equal(readWaitReceipt(runId).status, 'pending');
    resolveYield(runId, y2, { status: 'done' });
    assert.equal(readWaitReceipt(runId).status, 'done');
    console.log('PASS 8: waitReceipt updates for exact all:/any: compound waits');
  }

  // 9. health.mjs flags parked runs on BOTH done AND failed jobs as stale-wait.
  {
    for (const [id, status] of [['h-done', 'done'], ['h-fail', 'failed'], ['h-timeout', 'timeout']]) {
      const jobId = `job-${id}`;
      writeFileSync(join(runs, `${jobId}.job.json`), JSON.stringify({ status, endedAt: null, exitCode: null }));
      writeFileSync(join(runs, `${id}.yield`), JSON.stringify({ type: 'park', until: `job:${jobId}`, say: 'wake', at: Date.now() - 5000, timeoutMs: 300000 }));
      const report = await health({
        runId: id,
        name: id,
        state: 'parked',
        status: 'parked',
        pid: process.pid,
        startedAt: new Date(Date.now() - 10000).toISOString(),
        cwd: root,
      });
      assert.equal(report.category, 'stale-wait', `${id} (${status}) should be stale-wait`);
    }
    console.log('PASS 9: health() flags done/failed/timeout job waits as stale-wait');
  }

  // 10. End-to-end runCode park -> wake for both record shapes (null endedAt/exitCode AND complete) + failed + all:[job,job].
  {
    const mock = join(root, 'mock-codex.cjs');
    writeFileSync(mock, `#!/usr/bin/env node
const fs = require('fs'), dir = process.env.TEST_DIR, send = x => process.stdout.write(JSON.stringify(x) + '\\n');
process.on('SIGINT', () => process.exit(0));
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'thread/start' || q.method === 'thread/resume') return send({ id: q.id, result: { thread: { id: 'thread' } } });
  if (q.method === 'turn/start') {
    send({ id: q.id, result: { turn: { id: 'turn' } } });
    send({ method: 'turn/started', params: { turn: { id: 'turn' } } });
    if (!fs.existsSync(dir + '/parked-once')) {
      fs.writeFileSync(dir + '/parked-once', 'yes');
      fs.writeFileSync(dir + '/runs/park-job-parent.yield', JSON.stringify({
        type: 'park',
        until: process.env.TEST_UNTIL,
        say: '醒来核对作业终态',
        at: Date.now(),
        timeoutMs: 15000,
        timeouts: 0,
      }));
    }
    send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
    return;
  }
  if (q.method === 'turn/interrupt') {
    send({ id: q.id, result: {} });
    send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'interrupted' } } });
    return;
  }
  if (q.id !== undefined) send({ id: q.id, result: {} });
});
`, { mode: 0o755 });
    process.env.FLEET_CODEX_BIN = mock;

    const e2eScenarios = [
      {
        name: 'null-endedAt-exitCode-done',
        setup: () => {
          writeFileSync(join(runs, 'job-e2e-null.job.json'), JSON.stringify({ status: 'running', startedAt: Date.now() }));
          return 'job:job-e2e-null';
        },
        finish: () => {
          writeFileSync(join(runs, 'job-e2e-null.job.json'), JSON.stringify({ status: 'done', endedAt: null, exitCode: null, logPath: '/tmp/null.log' }));
        },
        expectedStatus: 'done',
      },
      {
        name: 'complete-record-done',
        setup: () => {
          writeFileSync(join(runs, 'job-e2e-full.job.json'), JSON.stringify({ status: 'running', startedAt: Date.now() }));
          return 'job:job-e2e-full';
        },
        finish: () => {
          const now = Date.now();
          writeFileSync(join(runs, 'job-e2e-full.job.json'), JSON.stringify({
            status: 'done', startedAt: now - 500, finishedAt: now, endedAt: now, code: 0, exitCode: 0, signal: null, logPath: '/tmp/full.log',
          }));
        },
        expectedStatus: 'done',
      },
      {
        name: 'timeout-terminal',
        setup: () => {
          writeFileSync(join(runs, 'job-e2e-to.job.json'), JSON.stringify({ status: 'running', startedAt: Date.now() }));
          return 'job:job-e2e-to';
        },
        finish: () => {
          writeFileSync(join(runs, 'job-e2e-to.job.json'), JSON.stringify({ status: 'timeout', endedAt: null, exitCode: null }));
        },
        expectedStatus: 'failed',
      },
      {
        name: 'compound-all-jobs-fast-wake',
        setup: () => {
          writeFileSync(join(runs, 'job-e2e-a.job.json'), JSON.stringify({ status: 'done', finishedAt: Date.now(), endedAt: Date.now(), code: 0, exitCode: 0 }));
          writeFileSync(join(runs, 'job-e2e-b.job.json'), JSON.stringify({ status: 'running', startedAt: Date.now() }));
          return `all:${JSON.stringify(['job:job-e2e-a', 'job:job-e2e-b'])}`;
        },
        finish: () => {
          writeFileSync(join(runs, 'job-e2e-b.job.json'), JSON.stringify({ status: 'done', endedAt: null, exitCode: null }));
        },
        expectedStatus: 'done',
      },
    ];

    for (const sc of e2eScenarios) {
      rmSync(join(root, 'parked-once'), { force: true });
      rmSync(join(runs, 'park-job-parent.yield'), { force: true });
      process.env.TEST_UNTIL = sc.setup();
      writeFileSync(join(runs, 'park-job-parent.json'), JSON.stringify({
        runId: 'park-job-parent', name: 'e2e-worker', pid: process.pid, childPid: process.pid,
        status: 'running', detach: true, heartbeatAt: new Date().toISOString(), model: 'gpt-6.1-sol', backend: 'codex-app-server',
      }));
      await registerQueue({ runId: 'park-job-parent', name: 'e2e-worker', model: 'codex' });
      await acquireSlot('park-job-parent');
      const running = runCode({ prompt: 'fixture', cwd: root, codexBin: mock, noContinue: true });
      await waitUntil(() => queueRecord('park-job-parent')?.state === 'parked', `${sc.name} parked`);
      const finishedAt = Date.now();
      sc.finish();
      await running;
      const wakeLatencyMs = Date.now() - finishedAt;
      const resolved = JSON.parse(readFileSync(join(runs, 'park-job-parent.yield'), 'utf8'));
      assert.equal(resolved.result.status, sc.expectedStatus, `${sc.name} wake status`);
      assert(wakeLatencyMs < 5000, `${sc.name} woke in ${wakeLatencyMs}ms (expected < 5000ms without manual say)`);
      assert.notEqual(resolved.result.reason, 'say', `${sc.name} woke via job condition, not manual say`);
      const inboxContent = existsSync(join(runs, 'park-job-parent.inbox')) ? readFileSync(join(runs, 'park-job-parent.inbox'), 'utf8').trim() : '';
      assert.equal(inboxContent, '', `${sc.name} needed zero manual say`);
      await setSlotState('park-job-parent', 'done');
      console.log(`PASS 10 (${sc.name}): woke automatically in ${wakeLatencyMs}ms`);
    }
  }

  // 11. Legacy stuck parked runs self-heal on next fleet-watch.py --once --dispatch tick!
  {
    const watchPy = fileURLToPath(new URL('../bin/fleet-watch.py', import.meta.url));
    const watchRuns = join(root, 'watch-runs');
    const watchDb = join(root, 'watch-db');
    mkdirSync(watchRuns, { recursive: true });
    mkdirSync(watchDb, { recursive: true });
    const watchEnv = {
      ...process.env,
      AGENT_FLEET_RUNS_DIR: watchRuns,
      FLEET_WATCH_DIR: watchDb,
      FLEET_STUCK_JOB_GRACE_SECONDS: '60',
    };
    const nowSec = Date.now() / 1000;
    const oldMs = Date.now() - 180_000;
    const oldDate = new Date(oldMs);
    const nowIso = new Date().toISOString();
    const myCmd = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();

    // 11a: Old run parked on job with status=done, endedAt=null, exitCode=null (aged 3m > 60s grace).
    const rNull = '2026-12-06T00-00-01-000Z-detach-null0001';
    const jNull = join(watchRuns, 'job-legacy-null.job.json');
    writeFileSync(jNull, JSON.stringify({ status: 'done', endedAt: null, exitCode: null, logPath: '/tmp/ln.log' }));
    utimesSync(jNull, oldDate, oldDate);
    writeFileSync(join(watchRuns, `${rNull}.json`), JSON.stringify({
      runId: rNull, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: oldDate.toISOString(), heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(watchRuns, `${rNull}.yield`), JSON.stringify({
      type: 'park', until: 'job:job-legacy-null', say: 'resume', at: oldMs - 60_000, timeoutMs: 7200_000,
    }));

    // 11b: Old run parked on dead wrapper job (status=running, pid dead).
    const rDead = '2026-12-06T00-00-02-000Z-detach-dead0002';
    writeFileSync(join(watchRuns, 'job-legacy-dead.job.json'), JSON.stringify({
      status: 'running', pid: 99999998, startedAt: oldMs - 60_000, logPath: '/tmp/ld.log',
    }));
    writeFileSync(join(watchRuns, `${rDead}.json`), JSON.stringify({
      runId: rDead, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: oldDate.toISOString(), heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(watchRuns, `${rDead}.yield`), JSON.stringify({
      type: 'park', until: 'job:job-legacy-dead', say: 'resume', at: oldMs - 60_000, timeoutMs: 7200_000,
    }));

    // 11c: Healthy run parked on all:[job:done, gh-run:pending] MUST NOT be prematurely woken!
    const rCompound = '2026-12-06T00-00-03-000Z-detach-comp0003';
    const sha = 'b'.repeat(40);
    writeFileSync(join(watchRuns, `${rCompound}.json`), JSON.stringify({
      runId: rCompound, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: oldDate.toISOString(), heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(watchRuns, `${rCompound}.yield`), JSON.stringify({
      type: 'park',
      until: `all:${JSON.stringify(['job:job-legacy-null', `gh-run:https://github.com/org/repo/actions/runs/123@${sha}`])}`,
      say: 'wait both',
      at: oldMs - 60_000,
      timeoutMs: 7200_000,
    }));

    // 11d: Freshly finished job (< 60s grace) MUST NOT get premature inbox say!
    const rFresh = '2026-12-06T00-00-04-000Z-detach-frsh0004';
    writeFileSync(join(watchRuns, 'job-fresh-done.job.json'), JSON.stringify({
      status: 'done', finishedAt: Date.now() - 2000, endedAt: Date.now() - 2000, code: 0, exitCode: 0,
    }));
    writeFileSync(join(watchRuns, `${rFresh}.json`), JSON.stringify({
      runId: rFresh, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: nowIso, heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(watchRuns, `${rFresh}.yield`), JSON.stringify({
      type: 'park', until: 'job:job-fresh-done', say: 'resume fresh', at: Date.now() - 5000, timeoutMs: 7200_000,
    }));

    const tick1 = spawnSync('python3', [watchPy, '--once', '--dispatch'], { env: watchEnv, encoding: 'utf8' });
    assert.equal(tick1.status, 0, tick1.stderr);

    // Check 11a: backfilled job.json + wake.json + 1 inbox wake line.
    const healedNullJob = JSON.parse(readFileSync(jNull, 'utf8'));
    assert.equal(healedNullJob.status, 'done');
    assert(Number.isFinite(healedNullJob.endedAt));
    assert.equal(healedNullJob.endedAt, healedNullJob.finishedAt);
    assert.equal(healedNullJob.exitCode, null);
    assert.equal(healedNullJob.exitReason, 'missing-exit-code');
    const wakeNull = JSON.parse(readFileSync(join(watchRuns, `${rNull}.wake.json`), 'utf8'));
    assert.equal(wakeNull.status, 'done');
    assert.equal(wakeNull.source, 'watch-job-reconcile');
    const inboxLines1 = readFileSync(join(watchRuns, `${rNull}.inbox`), 'utf8').trim().split('\n');
    assert.equal(inboxLines1.length, 1);
    assert.match(JSON.parse(inboxLines1[0]).text, /job:job-legacy-null/);

    // Check 11b: dead wrapper reconciled on disk immediately (so live runner wakes in 1s).
    const healedDeadJob = JSON.parse(readFileSync(join(watchRuns, 'job-legacy-dead.job.json'), 'utf8'));
    assert.equal(healedDeadJob.status, 'failed');
    assert.equal(healedDeadJob.exitCode, null);
    assert.equal(healedDeadJob.exitReason, 'wrapper-exited');
    assert(Number.isFinite(healedDeadJob.endedAt));

    // Check 11c: compound all:[job:done, gh-run:pending] NOT woken prematurely.
    assert.equal(existsSync(join(watchRuns, `${rCompound}.inbox`)), false);
    assert.equal(existsSync(join(watchRuns, `${rCompound}.wake.json`)), false);

    // Check 11d: freshly finished job (< grace) NOT nudged prematurely.
    assert.equal(existsSync(join(watchRuns, `${rFresh}.inbox`)), false);

    // Second tick: 11a must NOT duplicate inbox wake message!
    const tick2 = spawnSync('python3', [watchPy, '--once', '--dispatch'], { env: watchEnv, encoding: 'utf8' });
    assert.equal(tick2.status, 0, tick2.stderr);
    const inboxLines2 = readFileSync(join(watchRuns, `${rNull}.inbox`), 'utf8').trim().split('\n');
    assert.equal(inboxLines2.length, 1, 'watch self-heal must be idempotent per park');

    // If 11b stays stuck past grace (simulate grace=0), watch also sends fallback inbox wake.
    const tick3 = spawnSync('python3', [watchPy, '--once', '--dispatch'], {
      env: { ...watchEnv, FLEET_STUCK_JOB_GRACE_SECONDS: '0' },
      encoding: 'utf8',
    });
    assert.equal(tick3.status, 0, tick3.stderr);
    const deadInbox = readFileSync(join(watchRuns, `${rDead}.inbox`), 'utf8').trim().split('\n');
    assert.equal(deadInbox.length, 1);
    assert.match(JSON.parse(deadInbox[0]).text, /wrapper-exited/);
    assert(nowSec > 0);
    console.log('PASS 11: legacy stuck runs self-heal idempotently via fleet-watch.py');
  }

  console.log('ALL PASS park-job-wake-test');
} finally {
  rmSync(root, { recursive: true, force: true });
}
