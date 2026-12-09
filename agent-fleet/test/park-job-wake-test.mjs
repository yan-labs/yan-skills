import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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
  currentHost,
  currentBootAt,
} = await import('../src/yield.mjs');
const { parkEvents, nextTimerAt } = await import('../src/park-events.mjs');
const { parkSdkTurn } = await import('../src/sdk-park.mjs');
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
  // Notifications are hints: an atomic replacement wakes a waiter before its
  // long fallback timer; localCondition must still verify the new receipt.
  {
    const id = 'event-park-run';
    const entry = { at: Date.now(), until: 'job:event-receipt' };
    const events = parkEvents(entry, id, root);
    try {
      const timer = setTimeout(() => {
        writeFileSync(join(runs, 'event-receipt.tmp'), JSON.stringify({status:'done', exitCode:0, finishedAt:Date.now()}));
        const published = join(runs,'event-receipt.job.json');
        // Atomic state writers replace the file, rather than modifying its inode.
        renameSync(join(runs,'event-receipt.tmp'), published);
      }, 100);
      const start = Date.now();
      await events.wait(5000);
      const ms = Date.now() - start - 100;
      clearTimeout(timer);
      assert(events.changed(), 'durable file event marks wait dirty');
      assert(ms < 1000, 'did not wait for fallback timer');
      assert.equal((await localCondition(entry.until, {id,entry,cwd:root})).status, 'done');
      console.log('PASS: event-driven job notification latency ~' + ms + 'ms');
    } finally { events.close(); }
    const timerEntry = writeYield(id, {type:'park', until:'any:["reply","after:3h"]',say:'check'});
    assert(timerEntry.deadlineAt >= timerEntry.at + 3 * 3600000);
    assert.equal(nextTimerAt(timerEntry, timerEntry.at), timerEntry.at + 3 * 3600000);
    const explicit = writeYield('short-timer', {type:'park',until:'after:3h',say:'check', timeout:'1s'});
    assert.equal(explicit.deadlineAt, explicit.at + 1000);
    console.log('PASS: default deadline covers scheduled timer; explicit deadline preserved');
  }
  // Each wait runs through registration, queue release, wake and receipt.
  {
    const id = 'job-deadline-run';
    for (const job of ['job-pending', 'job-pending-2'])
      writeFileSync(join(runs, `${job}.job.json`), JSON.stringify({ status: 'running', startedAt: Date.now() }));
    await registerQueue({ runId: id, name: id, model: 'codex' });
    await acquireSlot(id);
    const idle = async (ms, fn) => fn ? fn() : delay(ms);
    for (const until of ['job:job-pending', `all:${JSON.stringify(['job:job-pending', 'job:job-pending-2'])}`, `any:${JSON.stringify(['job:job-pending', 'job:job-pending-2'])}`]) {
      for (let i = 0; i < 2; i++) {
        const entry = writeYield(id, { type: 'park', until, say: 'check timeout', timeout: '200ms' });
        const start = Date.now();
        const result = await parkSdkTurn({ runId: id, entry, cwd: root, idle, pump() {}, messages: [], stopping: () => false });
        assert(Date.now() - start >= 180 && Date.now() - start < 4000);
        assert.match(result.prompt, /"reason":"timeout"/);
        const receipt = readWaitReceipt(id);
        assert.equal(receipt.status, 'timeout');
        assert.equal(receipt.reason, 'timeout');
        assert.match(result.prompt, /超时/);
      }
    }
    const missing = writeYield(id, { type: 'park', until: 'job:job-does-not-exist', say: 'check', timeout: '5s' });
    const start = Date.now();
    const result = await parkSdkTurn({ runId: id, entry: missing, cwd: root, idle, pump() {}, messages: [], stopping: () => false });
    assert(Date.now() - start < 1000);
    assert.match(result.prompt, /job-missing/);
    assert.equal(readWaitReceipt(id).reason, 'job-missing');
    console.log('PASS: SDK repeated single and compound deadlines, missing job');
  }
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
    const bg = startBackground([process.execPath, '-e', 'console.log("ready"); setTimeout(() => {}, 15000)'], root);
    const wrapperPid = readJob(bg.jobId).pid;
    assert(Number.isInteger(wrapperPid) && wrapperPid > 0);
    await waitUntil(() => existsSync(bg.logPath) && readFileSync(bg.logPath, 'utf8').includes('ready'), 'wrapper child started');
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
    const bg = startBackground([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], root);
    const wrapperPid = readJob(bg.jobId).pid;
    assert(Number.isInteger(wrapperPid) && wrapperPid > 0);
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
    if (process.env.TEST_REPEAT) {
      const counter = dir + '/repeat-count';
      const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter)) + 1 : 1;
      fs.writeFileSync(counter, String(n));
      fs.appendFileSync(dir + '/repeat-input', JSON.stringify(q.params) + '\\n');
      if (n <= Number(process.env.TEST_REPEAT)) {
        const cli = require('child_process').spawnSync(process.execPath, [process.env.TEST_CLI, 'park', '--until', process.env.TEST_UNTIL, '--timeout', '200ms', '--say', 'check'], {encoding:'utf8'});
        if (cli.status !== 0) throw new Error(cli.stderr);
      }
      send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
      return;
    }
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

    process.env.TEST_CLI = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
    for (const [until, repeats, reason] of [
      ['job:job-pending', 2, 'timeout'],
      [`all:${JSON.stringify(['job:job-pending','job:job-pending-2'])}`, 2, 'timeout'],
      ['job:job-never-existed', 1, 'job-missing'],
    ]) {
      rmSync(join(root, 'repeat-count'), {force:true});
      rmSync(join(root, 'repeat-input'), {force:true});
      rmSync(join(runs, 'park-job-parent.yield'), {force:true});
      process.env.TEST_UNTIL = until;
      process.env.TEST_REPEAT = String(repeats);
      writeFileSync(join(runs, 'park-job-parent.json'), JSON.stringify({runId:'park-job-parent', name:'e2e-worker', pid:process.pid, status:'running', detach:true, model:'gpt-6.1-sol'}));
      await registerQueue({ runId:'park-job-parent', name:'e2e-worker', model:'codex' });
      await acquireSlot('park-job-parent');
      const started = Date.now();
      await runCode({ prompt:'fixture', cwd:root, codexBin:mock, noContinue:true });
      const inputs = readFileSync(join(root, 'repeat-input'), 'utf8');
      assert.equal(Number(readFileSync(join(root, 'repeat-count'), 'utf8')), repeats + 1);
      assert.equal(inputs.split('\n').filter(line => line.includes(reason)).length, repeats);
      assert.equal(readWaitReceipt('park-job-parent').reason, reason);
      if (reason === 'job-missing') assert(Date.now() - started < 2000);
      await setSlotState('park-job-parent', 'done');
    }
    delete process.env.TEST_REPEAT;
    console.log('PASS: Codex repeated job timeouts and missing job wake');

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
    const myCmd = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
    const host = currentHost();
    const bootAt = currentBootAt();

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

    // 11b: Old run parked on dead wrapper job (status=running, same host/bootAt, pid dead).
    const rDead = '2026-12-06T00-00-02-000Z-detach-dead0002';
    writeFileSync(join(watchRuns, 'job-legacy-dead.job.json'), JSON.stringify({
      status: 'running', pid: 99999998, host, ...(bootAt ? { bootAt } : {}), startedAt: oldMs - 60_000, logPath: '/tmp/ld.log',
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

  // 12. fleet-watch.py --patrol also runs wake_legacy_job_parks idempotently.
  {
    const watchPy = fileURLToPath(new URL('../bin/fleet-watch.py', import.meta.url));
    const patrolRuns = join(root, 'patrol-runs');
    const patrolDb = join(root, 'patrol-db');
    mkdirSync(patrolRuns, { recursive: true });
    mkdirSync(patrolDb, { recursive: true });
    const patrolEnv = {
      ...process.env,
      AGENT_FLEET_RUNS_DIR: patrolRuns,
      FLEET_WATCH_DIR: patrolDb,
      FLEET_STUCK_JOB_GRACE_SECONDS: '60',
    };
    const oldMs = Date.now() - 180_000;
    const oldDate = new Date(oldMs);
    const nowIso = new Date().toISOString();
    const myCmd = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
    const runId = '2026-12-06T00-01-01-000Z-detach-patrol01';
    const jobFile = join(patrolRuns, 'job-patrol-null.job.json');
    writeFileSync(jobFile, JSON.stringify({ status: 'done', endedAt: null, exitCode: null, logPath: '/tmp/pn.log' }));
    utimesSync(jobFile, oldDate, oldDate);
    writeFileSync(join(patrolRuns, `${runId}.json`), JSON.stringify({
      runId, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: oldDate.toISOString(), heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(patrolRuns, `${runId}.yield`), JSON.stringify({
      type: 'park', until: 'job:job-patrol-null', say: 'resume via patrol', at: oldMs - 60_000, timeoutMs: 7200_000,
    }));

    const p1 = spawnSync('python3', [watchPy, '--patrol'], { env: patrolEnv, encoding: 'utf8' });
    assert.equal(p1.status, 0, p1.stderr);
    const facts = JSON.parse(p1.stdout);
    assert(Array.isArray(facts.rows));
    const backfilled = JSON.parse(readFileSync(jobFile, 'utf8'));
    assert.equal(backfilled.status, 'done');
    assert(Number.isFinite(backfilled.endedAt));
    assert.equal(backfilled.exitReason, 'missing-exit-code');
    const wake = JSON.parse(readFileSync(join(patrolRuns, `${runId}.wake.json`), 'utf8'));
    assert.equal(wake.source, 'watch-job-reconcile');
    assert.equal(readFileSync(join(patrolRuns, `${runId}.inbox`), 'utf8').trim().split('\n').length, 1);

    const p2 = spawnSync('python3', [watchPy, '--patrol'], { env: patrolEnv, encoding: 'utf8' });
    assert.equal(p2.status, 0, p2.stderr);
    assert.equal(readFileSync(join(patrolRuns, `${runId}.inbox`), 'utf8').trim().split('\n').length, 1);
    console.log('PASS 12: fleet-watch.py --patrol runs legacy job self-heal idempotently');
  }

  // 13. Resident fleet-watch.py cleanly exits with status 0 after finishing cycle when runtime/current switches.
  {
    const watchPySrc = fileURLToPath(new URL('../bin/fleet-watch.py', import.meta.url));
    const srcDir = fileURLToPath(new URL('../src', import.meta.url));
    const simHome = join(root, 'sim-home');
    const runtimeDir = join(simHome, '.agent-fleet', 'runtime');
    const relOld = join(runtimeDir, '111111111111', 'agent-fleet');
    const relNew = join(runtimeDir, '222222222222', 'agent-fleet');
    for (const rel of [relOld, relNew]) {
      mkdirSync(join(rel, 'bin'), { recursive: true });
      mkdirSync(join(rel, 'src'), { recursive: true });
      copyFileSync(watchPySrc, join(rel, 'bin', 'fleet-watch.py'));
      for (const py of readdirSync(srcDir).filter(name => name.endsWith('.py'))) {
        copyFileSync(join(srcDir, py), join(rel, 'src', py));
      }
    }
    const simRuns = join(simHome, 'runs');
    const simDb = join(simHome, 'db');
    mkdirSync(simRuns, { recursive: true });
    mkdirSync(simDb, { recursive: true });
    const currentLink = join(runtimeDir, 'current');
    symlinkSync('111111111111', currentLink);

    // Check runtime_switched() is False before switch and True after switch.
    const simWatchPy = join(relOld, 'bin', 'fleet-watch.py');
    const simEnv = {
      ...process.env,
      HOME: simHome,
      AGENT_FLEET_RUNS_DIR: simRuns,
      FLEET_WATCH_DIR: simDb,
      FLEET_STUCK_JOB_GRACE_SECONDS: '0',
    };
    const checkBefore = spawnSync('python3', ['-c', `import runpy, sys; w = runpy.run_path(sys.argv[1]); print(w['runtime_switched']())`, simWatchPy], { env: simEnv, encoding: 'utf8' });
    assert.equal(checkBefore.status, 0, checkBefore.stderr);
    assert.equal(checkBefore.stdout.trim(), 'False');

    // Switch current -> new release and verify resident watcher finishes its cycle then exits 0.
    unlinkSync(currentLink);
    symlinkSync('222222222222', currentLink);
    const checkAfter = spawnSync('python3', ['-c', `import runpy, sys; w = runpy.run_path(sys.argv[1]); print(w['runtime_switched']())`, simWatchPy], { env: simEnv, encoding: 'utf8' });
    assert.equal(checkAfter.status, 0, checkAfter.stderr);
    assert.equal(checkAfter.stdout.trim(), 'True');

    const oldMs = Date.now() - 180_000;
    const oldDate = new Date(oldMs);
    const nowIso = new Date().toISOString();
    const myCmd = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
    const rSwitch = '2026-12-06T00-02-01-000Z-detach-swit0001';
    writeFileSync(join(simRuns, 'job-switch-done.job.json'), JSON.stringify({ status: 'done', endedAt: oldMs, finishedAt: oldMs, code: 0, exitCode: 0 }));
    writeFileSync(join(simRuns, `${rSwitch}.json`), JSON.stringify({
      runId: rSwitch, detach: true, status: 'running', pid: process.pid, command: myCmd,
      startedAt: oldDate.toISOString(), heartbeatAt: nowIso, cwd: root,
    }));
    writeFileSync(join(simRuns, `${rSwitch}.yield`), JSON.stringify({
      type: 'park', until: 'job:job-switch-done', say: 'resume', at: oldMs - 10_000, timeoutMs: 7200_000,
    }));

    const resident = spawnSync('python3', [simWatchPy, '--dispatch'], { env: simEnv, encoding: 'utf8', timeout: 8000 });
    assert.equal(resident.status, 0, `resident should exit 0 after current switch, got status=${resident.status} signal=${resident.signal} stderr=${resident.stderr}`);
    assert(existsSync(join(simRuns, `${rSwitch}.wake.json`)), 'resident should finish its current cycle before exiting');
    console.log('PASS 13: resident fleet-watch.py exits cleanly (code 0) after runtime/current switch');
  }

  // Helper to invoke Python reconcile_job_record directly in isolated runs dir.
  const watchPyPath = fileURLToPath(new URL('../bin/fleet-watch.py', import.meta.url));
  const pyReconcile = (dir, jobId, extraEnv = {}) => {
    const code = `import json, runpy, sys, time
from pathlib import Path
w = runpy.run_path(sys.argv[1])
res = w['reconcile_job_record'](Path(sys.argv[2]), sys.argv[3], time.time())
print(json.dumps(res))
`;
    const r = spawnSync('python3', ['-c', code, watchPyPath, dir, jobId], {
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim());
  };

  // 14. Dead-wrapper host guard: foreign host or missing host MUST keep job untouched (Node & Python).
  {
    const hostGuardCases = [
      { id: 'job-foreign-host', rec: { status: 'running', pid: 99999991, host: 'other-machine.local', bootAt: 123456, startedAt: Date.now() - 60_000 } },
      { id: 'job-missing-host', rec: { status: 'running', pid: 99999992, startedAt: Date.now() - 60_000 } },
    ];
    for (const c of hostGuardCases) {
      const p = join(runs, `${c.id}.job.json`);
      const raw = JSON.stringify(c.rec);
      writeFileSync(p, raw);
      assert.equal(observeJob(c.id), null, `Node observeJob must not kill ${c.id}`);
      assert.equal(readFileSync(p, 'utf8'), raw, `Node must not rewrite ${c.id}`);
      assert.equal(pyReconcile(runs, c.id), null, `Python reconcile_job_record must not kill ${c.id}`);
      assert.equal(readFileSync(p, 'utf8'), raw, `Python must not rewrite ${c.id}`);
    }
    console.log('PASS 14: foreign/missing host keeps active job untouched in both Node & Python');
  }

  // 15. Same-host reboot detection via bootAt converges even without pid or with pid=1 (Node & Python).
  {
    const host = currentHost();
    const bootAt = currentBootAt();
    assert(typeof host === 'string' && host.length > 0, 'currentHost must be non-empty');
    assert(typeof bootAt === 'number' && Number.isFinite(bootAt) && bootAt > 0, 'currentBootAt must be positive number on darwin/linux');
    const staleBootAt = bootAt - 3600;
    const rebootVariants = [
      { label: 'no-pid', extra: {} },
      { label: 'pid-1', extra: { pid: 1 } },
      { label: 'live-pid', extra: { pid: process.pid } },
    ];
    for (const v of rebootVariants) {
      const nodeId = `job-reboot-node-${v.label}`;
      writeFileSync(join(runs, `${nodeId}.job.json`), JSON.stringify({
        status: 'running', host, bootAt: staleBootAt, startedAt: Date.now() - 60_000, ...v.extra,
      }));
      const nodeRes = observeJob(nodeId);
      assert(nodeRes, `Node reboot ${v.label} should converge`);
      assert.equal(nodeRes.status, 'failed');
      assert.equal(nodeRes.exitReason, 'host-rebooted');
      const nodeDisk = readJob(nodeId);
      assert.equal(nodeDisk.status, 'failed');
      assert.equal(nodeDisk.exitReason, 'host-rebooted');
      assert.equal(nodeDisk.exitCode, null);

      const pyId = `job-reboot-py-${v.label}`;
      writeFileSync(join(runs, `${pyId}.job.json`), JSON.stringify({
        status: 'running', host, bootAt: staleBootAt, startedAt: Date.now() - 60_000, ...v.extra,
      }));
      const pyRes = pyReconcile(runs, pyId);
      assert(pyRes, `Python reboot ${v.label} should converge`);
      assert.equal(pyRes.status, 'failed');
      assert.equal(pyRes.exitReason, 'host-rebooted');
      const pyDisk = readJob(pyId);
      assert.equal(pyDisk.status, 'failed');
      assert.equal(pyDisk.exitReason, 'host-rebooted');
      assert.equal(pyDisk.exitCode, null);
    }
    console.log('PASS 15: same-host reboot via bootAt converges in both Node & Python');
  }

  // 16. Same host + same bootAt: EPERM pid=1 AND reused pid containing jobId without --job both converge in Node & Python.
  {
    const host = currentHost();
    const bootAt = currentBootAt();

    // 16a: pid=1 (EPERM + ps -ww returns /sbin/launchd or init)
    for (const [tag, runner] of [['node', id => observeJob(id)], ['py', id => pyReconcile(runs, id)]]) {
      const id = `job-eperm-pid1-${tag}`;
      writeFileSync(join(runs, `${id}.job.json`), JSON.stringify({
        status: 'running', host, bootAt, pid: 1, startedAt: Date.now() - 60_000,
      }));
      const res = runner(id);
      assert(res, `${tag} pid=1 should converge to failed`);
      assert.equal(res.status, 'failed');
      assert.equal(res.exitReason, 'wrapper-exited');
      assert.equal(readJob(id).status, 'failed');
      assert.equal(readJob(id).exitReason, 'wrapper-exited');
    }

    // 16b: PID reused by another live process whose args include jobId WITHOUT --job
    const decoyJobId = 'job-decoy-reuse-check';
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', decoyJobId], { stdio: 'ignore' });
    try {
      assert(Number.isInteger(decoy.pid) && decoy.pid > 0);
      await delay(100);
      writeFileSync(join(runs, `${decoyJobId}.job.json`), JSON.stringify({
        status: 'running', host, bootAt, pid: decoy.pid, startedAt: Date.now() - 60_000,
      }));
      const nodeRes = observeJob(decoyJobId);
      assert(nodeRes, 'Node should reject reused PID missing --job');
      assert.equal(nodeRes.status, 'failed');
      assert.equal(nodeRes.exitReason, 'wrapper-exited');

      // Reset file and verify Python produces the exact same decision.
      writeFileSync(join(runs, `${decoyJobId}.job.json`), JSON.stringify({
        status: 'running', host, bootAt, pid: decoy.pid, startedAt: Date.now() - 60_000,
      }));
      const pyRes = pyReconcile(runs, decoyJobId);
      assert(pyRes, 'Python should reject reused PID missing --job');
      assert.equal(pyRes.status, 'failed');
      assert.equal(pyRes.exitReason, 'wrapper-exited');
    } finally {
      try { decoy.kill('SIGKILL'); } catch {}
    }
    console.log('PASS 16: EPERM pid=1 and PID reuse without --job converge consistently in Node & Python');
  }

  // 17. startBackground writes pid/host/bootAt before returning; COLUMNS=40 never falsely kills running job.
  {
    const host = currentHost();
    const bootAt = currentBootAt();
    const bg = startBackground([process.execPath, '-e', 'console.log("alive"); setTimeout(() => {}, 15000)'], root);
    const immediate = readJob(bg.jobId);
    const wrapperPid = immediate.pid;
    const prevColumns = process.env.COLUMNS;
    try {
      assert.equal(immediate.status, 'running');
      assert(Number.isInteger(immediate.pid) && immediate.pid > 0, 'startBackground must write pid before returning');
      assert.equal(immediate.host, host, 'startBackground must write host before returning');
      assert.equal(immediate.bootAt, bootAt, 'startBackground must write bootAt before returning');

      await waitUntil(() => existsSync(bg.logPath) && readFileSync(bg.logPath, 'utf8').includes('alive'), 'live bg job started');
      process.env.COLUMNS = '40';
      assert.equal(observeJob(bg.jobId), null, 'Node observeJob under COLUMNS=40 must keep live job running');
      assert.equal(pyReconcile(runs, bg.jobId, { COLUMNS: '40' }), null, 'Python reconcile under COLUMNS=40 must keep live job running');
      assert.equal(readJob(bg.jobId).status, 'running');
    } finally {
      if (prevColumns === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = prevColumns;
      if (Number.isInteger(wrapperPid) && wrapperPid > 0) {
        try { process.kill(wrapperPid, 'SIGTERM'); } catch {}
        await waitUntil(() => observeJob(bg.jobId), 'cleanup live bg job').catch(() => {});
      }
    }
    console.log('PASS 17: startBackground writes pid/host/bootAt immediately & COLUMNS=40 never falsely kills live job');
  }

  console.log('ALL PASS park-job-wake-test');
} finally {
  rmSync(root, { recursive: true, force: true });
}
