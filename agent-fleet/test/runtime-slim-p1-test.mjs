import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = mkdtempSync(join(tmpdir(), 'fleet-slim-p1-test-'));
const runs = join(base, 'runs');
const watchDir = join(base, 'watch');
mkdirSync(runs, { recursive: true });
mkdirSync(watchDir, { recursive: true });

process.env.AGENT_FLEET_RUNS_DIR = runs;
process.env.FLEET_WATCH_DIR = watchDir;
process.env.FLEET_NO_ARCHIVE_SWEEP = '1';

const { deferMessage, deferredMessages, claimMail, acknowledgeMail, watchInbox, appendInbox } = await import('../src/inbox.mjs');
const { parkEvents } = await import('../src/park-events.mjs');
const { isRecordedProcessAlive, readPidRecord, writePidRecord, processCommand } = await import('../src/pid.mjs');
const { readState, resolveDetached, waitDetached } = await import('../src/detach.mjs');
const { tailLatestLog } = await import('../src/tail-log.mjs');
const { archiveRuns, restoreArchiveManifest } = await import('../src/runs-archive.mjs');

const fleetRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

try {
  // 1. Inbox immediate post-ack archive (non-ask) + idempotent re-ack + unackedOnly skip.
  {
    const runId = '2026-12-10T10-00-00-000Z-detach-mail0001';
    const rec = { detach: true, runId, taskId: 'task-mail', cwd: base, status: 'running', pid: process.pid, heartbeatAt: new Date().toISOString() };
    writeFileSync(join(runs, `${runId}.json`), JSON.stringify(rec));

    const plain = deferMessage({ runId, taskId: 'task-mail', text: 'plain msg' });
    const withAsk = deferMessage({ runId, taskId: 'task-mail', askId: 'ask-1', text: 'ask reply' });

    const seen = [];
    claimMail(runId, e => seen.push(e.text), () => [rec], () => true);
    assert.equal(seen.length, 2);

    // Ack non-ask mail -> archived out of hot deferred-mail/ immediately, and re-ack is idempotent.
    acknowledgeMail(plain.id, runId);
    assert.equal(existsSync(join(runs, 'deferred-mail', `${plain.id}.json`)), false, 'non-ask acked mail moved out of hot deferred-mail/');
    acknowledgeMail(plain.id, runId); // must not throw

    // Ack ask-bearing mail -> stays in deferred-mail/ for legacy pendingFor(), skipped by unackedOnly.
    acknowledgeMail(withAsk.id, runId);
    assert.equal(existsSync(join(runs, 'deferred-mail', `${withAsk.id}.json`)), true, 'ask-bearing acked mail retained until run archived');
    assert.equal(deferredMessages(Date.now(), { unackedOnly: true }).some(m => m.id === withAsk.id), false, 'unackedOnly skips acked mail');
    assert.equal(deferredMessages(Date.now(), { acknowledgedOnly: true }).some(m => m.id === withAsk.id), true);

    // Individual-file watchInbox delivers quickly without watching runsDir().
    const got = [];
    const w = watchInbox(runId, e => got.push(e), { pollMs: 60_000 });
    try {
      w.setParked(true);
      appendInbox(runId, { type: 'say', text: 'fast-event', auditOnly: true });
      const deadline = Date.now() + 2000;
      while (!got.some(e => e.text === 'fast-event') && Date.now() < deadline) await delay(20);
      assert.ok(got.some(e => e.text === 'fast-event'), 'watchInbox delivered via file watch even with 60s pollMs');
    } finally {
      w.setParked(false);
      w.stop();
    }
    console.log('PASS 1: inbox immediate archive, unackedOnly, file-level watchInbox');
  }

  // 2. parkEvents watches existing job file individually (no cross-task noise from other.log).
  {
    const id = 'park-noise-run';
    writeFileSync(join(runs, `${id}.inbox`), '');
    writeFileSync(join(runs, 'job-target.job.json'), JSON.stringify({ status: 'running' }));
    writeFileSync(join(runs, 'unrelated.log'), 'line 0\n');
    const events = parkEvents({ at: Date.now(), until: 'job:job-target' }, id, base);
    try {
      await delay(50);
      events.changed(); // clear any initial event
      writeFileSync(join(runs, 'unrelated.log'), 'line 1\nline 2\n');
      await delay(120);
      assert.equal(events.changed(), false, 'unrelated file writes in runsDir() must not wake parked runner');

      // Atomic replacement of target job file wakes promptly.
      const t0 = Date.now();
      setTimeout(() => {
        writeFileSync(join(runs, 'job-target.job.json.tmp'), JSON.stringify({ status: 'done', exitCode: 0 }));
        renameSync(join(runs, 'job-target.job.json.tmp'), join(runs, 'job-target.job.json'));
      }, 60);
      await events.wait(4000);
      assert.equal(events.changed(), true, 'atomic rename of target job file must wake parked runner');
      assert.ok(Date.now() - t0 < 1500, 'target wake did not wait for fallback timer');
    } finally {
      events.close();
    }
    console.log('PASS 2: parkEvents zero cross-task noise + instant atomic rename wake');
  }

  // 3. PID cmdCache + archive read-through lookup (readState, readPidRecord, resolveDetached, tailLatestLog).
  {
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      await delay(100);
      const cmd = processCommand(sleeper.pid);
      const cache = new Map();
      assert.equal(isRecordedProcessAlive(sleeper.pid, cmd, { cmdCache: cache, verifyTtlMs: 30_000 }), true);
      assert.equal(cache.has(sleeper.pid), true, 'verified pid cached');
      assert.equal(isRecordedProcessAlive(sleeper.pid, cmd, { cmdCache: cache, verifyTtlMs: 30_000 }), true);
      sleeper.kill('SIGKILL');
      await new Promise(r => sleeper.once('close', r));
      assert.equal(isRecordedProcessAlive(sleeper.pid, cmd, { cmdCache: cache, verifyTtlMs: 30_000 }), false, 'dead pid detected immediately despite cache');
      assert.equal(cache.has(sleeper.pid), false, 'dead pid evicted from cache');
    } finally {
      try { sleeper.kill('SIGKILL'); } catch {}
    }

    const oldId = '2026-12-01T10-00-00-000Z-detach-arch0001';
    const finishedAt = new Date(Date.now() - 72 * 3600_000).toISOString();
    const oldLog = join(runs, `${oldId}.log`);
    const oldRes = join(runs, `${oldId}.result.md`);
    writeFileSync(oldLog, '[agent-fleet 1s] archived log line\n[agent-fleet 2s] done ok\n');
    writeFileSync(oldRes, 'archived result\n');
    writeFileSync(join(runs, `${oldId}.json`), JSON.stringify({
      detach: true, runId: oldId, status: 'done', verdict: 'ok', finishedAt, startedAt: finishedAt,
      logPath: oldLog, resultPath: oldRes, cwd: base, model: 'agy',
    }));
    writePidRecord(oldId, { pid: 999999, finished: true, finishedAt, sessionId: 'sess-arch-1', model: 'agy', cwd: base, logPath: oldLog });
    const oldDate = new Date(Date.now() - 72 * 3600_000);
    for (const f of [`${oldId}.json`, `${oldId}.pid.json`, `${oldId}.log`, `${oldId}.result.md`]) {
      execFileSync('touch', ['-t', '202612011000', join(runs, f)]);
    }
    const archived = archiveRuns({ root: runs, procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() } });
    assert.equal(existsSync(join(runs, `${oldId}.json`)), false);
    assert.equal(readState(oldId), null);
    const foundState = readState(oldId, { includeArchive: true });
    assert.equal(foundState?.runId, oldId);
    assert.equal(foundState?.archived, true);
    assert.ok(existsSync(foundState.logPath));
    assert.equal(readPidRecord(oldId, { includeArchive: true })?.sessionId, 'sess-arch-1');
    assert.equal(resolveDetached(oldId, base, { includeArchive: true }), oldId);
    let tailOut = '';
    const tailed = await tailLatestLog({ spec: oldId, cwd: base, out: s => { tailOut += s; } });
    assert.equal(tailed.ok, true);
    assert.match(tailOut, /archived log line/);
    assert.ok(archived.manifestPath);
    const restored = restoreArchiveManifest(archived.manifestPath);
    assert.ok(restored.restored >= 4);
    console.log('PASS 3: PID cmdCache + archive read-through lookup');
  }

  // 4. waitDetached wakes fast via fs.watch on atomic state rename without waiting 2s fallback.
  {
    const id = '2026-12-10T11-00-00-000Z-detach-wait0001';
    const cmd = processCommand(process.pid);
    const logPath = join(runs, `${id}.log`);
    const resultPath = join(runs, `${id}.result.md`);
    writeFileSync(logPath, '[agent-fleet 0s] started\n');
    writeFileSync(resultPath, 'done output\n');
    const stateFile = join(runs, `${id}.json`);
    const runningRec = {
      detach: true, runId: id, status: 'running', pid: process.pid, command: cmd,
      startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
      model: 'agy', cwd: base, logPath, resultPath,
    };
    writeFileSync(stateFile, JSON.stringify(runningRec));
    const t0 = Date.now();
    setTimeout(() => {
      const doneRec = {
        ...runningRec, status: 'done', verdict: 'ok', exitCode: 0, finishedAt: new Date().toISOString(),
        brief: { model: 'agy', verdict: 'ok', ok: true, resultPath, logPath, preview: ['done output'] },
      };
      writeFileSync(`${stateFile}.tmp`, JSON.stringify(doneRec));
      renameSync(`${stateFile}.tmp`, stateFile);
    }, 120);
    const code = await waitDetached(id, { quiet: true, timeout: 5 });
    const elapsed = Date.now() - t0;
    assert.equal(code, 0);
    assert.ok(elapsed < 1200, `waitDetached should wake via fs.watch in <1.2s, got ${elapsed}ms`);
    console.log(`PASS 4: waitDetached woke via fs.watch in ${elapsed}ms`);
  }

  // 5. mini.py ControlMaster mux args + combined single-SSH wait_poll + fleet-go --no-wait & exec check.
  {
    const pyCheck = spawnSync('python3', ['-c', `
import base64, json, os, pathlib, subprocess, sys, tempfile
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(join(fleetRoot, 'src'))})
import mini, importlib.util

with tempfile.TemporaryDirectory() as td:
    tmp = pathlib.Path(td)
    # 5a. ControlMaster mux command construction
    fake_mm = tmp / 'mm'
    fake_mm.write_text('#!/bin/sh\\nif [ "$1" = "--ssh-args" ]; then printf "%s\\\\n" "-i" "/tmp/k" "yan@192.168.1.2"; exit 0; fi\\nexit 0\\n')
    fake_mm.chmod(0o755)
    with patch.object(mini, 'MM', str(fake_mm)), patch.dict(os.environ, {'HOME': str(tmp), 'FLEET_MINI_SSH_MUX': '1'}):
        mini.invalidate_ssh_mux()
        argv = mini._ssh_mux_cmd('python3 -c pass')
        assert argv is not None and argv[0] == 'ssh', argv
        assert 'ControlMaster=auto' in argv and 'ControlPersist=10m' in argv, argv
        assert argv[-2:] == ['yan@192.168.1.2', 'python3 -c pass'], argv
    with patch.object(mini, 'MM', str(fake_mm)), patch.dict(os.environ, {'HOME': str(tmp), 'FLEET_MINI_SSH_MUX': '0'}):
        mini.invalidate_ssh_mux()
        assert mini._ssh_mux_cmd('python3 -c pass') is None

    # 5b. Combined single-SSH wait_poll (status + incremental log + report + archived fallback)
    home = tmp / 'remote-home'
    runs_dir = home / '.agent-fleet/runs'
    runs_dir.mkdir(parents=True)
    log_file = runs_dir / 'run-poll-1.log'
    log_file.write_text(json.dumps({'method': 'fleet/park', 'detail': '等待测试'}) + '\\n')
    rep_file = home / 'report.md'
    rep_file.write_text('V1 | 已过 | ok\\n')
    (runs_dir / 'run-poll-1.json').write_text(json.dumps({
        'detach': True, 'runId': 'run-poll-1', 'status': 'done', 'verdict': 'ok', 'exitCode': 0,
        'model': 'agy', 'resultPath': str(runs_dir / 'run-poll-1.result.md'),
        'startedAt': '2026-12-10T10:00:00Z', 'finishedAt': '2026-12-10T10:01:00Z',
    }))
    def local_call(script, payload, timeout=30, kill_group=False):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        return subprocess.run([sys.executable, '-c', script, data],
                              env={**os.environ, 'HOME': str(home), 'AGENT_FLEET_RUNS_DIR': str(runs_dir), 'FLEET_WATCH_DIR': str(home / '.agent-fleet/watch')},
                              capture_output=True, text=True)
    with patch.object(mini, 'call', local_call), patch.object(mini, 'REMOTE_BIN', ${JSON.stringify(join(fleetRoot, 'bin/fleet'))}), patch.object(mini, 'LOCAL_HOME', str(home)), patch.object(mini, 'REMOTE_HOME', str(home)):
        res = mini.wait_poll({'id': 'run-poll-1', 'report': str(rep_file)}, 0, quiet=False)
        assert res['row']['status'] == 'done' and res['row']['verdict'] == 'ok', res
        assert res['chunk']['offset'] > 0 and any('等待测试' in l for l in res['chunk']['lines']), res['chunk']
        assert any('V1 | 已过' in l for l in res['chunk']['reports']), res['chunk']

    # 5c. fleet-go _should_exec_fleet & --no-wait flag
    spec = importlib.util.spec_from_file_location('fleet_go_mod', ${JSON.stringify(join(fleetRoot, 'src/fleet-go.py'))})
    fg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fg)
    assert fg._should_exec_fleet([${JSON.stringify(join(fleetRoot, 'bin/fleet'))}]) is True
    mock_fleet = tmp / 'mock-fleet'
    mock_fleet.write_text('#!/bin/sh\\nexit 0\\n'); mock_fleet.chmod(0o755)
    assert fg._should_exec_fleet([str(mock_fleet)]) is False
    cmd = fg.command({'to': 'gemini', 'name': 'x', 'brief': '/tmp/b', 'report': '/tmp/r', 'no_wait': True})
    assert '--no-wait' in cmd, cmd
print('PYTHON_SLIM_OK')
`], { encoding: 'utf8' });
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.match(pyCheck.stdout, /PYTHON_SLIM_OK/);
    console.log('PASS 5: mini.py ControlMaster + combined wait_poll + fleet-go exec & --no-wait');
  }

  console.log('ALL PASS runtime-slim-p1-test');
} finally {
  rmSync(base, { recursive: true, force: true });
}
