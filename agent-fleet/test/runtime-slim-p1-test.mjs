import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
const { readState, resolveDetached, waitDetached, launchDetached } = await import('../src/detach.mjs');
const { adopt } = await import('../src/manager-guard.mjs');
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
        ask_run = 'run-ask-1'
        (runs_dir / (ask_run + '.json')).write_text(json.dumps({
            'detach': True, 'runId': ask_run, 'status': 'running', 'model': 'agy',
            'resultPath': str(runs_dir / (ask_run + '.result.md')),
        }))
        (runs_dir / (ask_run + '.asks')).write_text(json.dumps({'id':'need','runId':ask_run,'kind':'review','text':'请复核','at':'2026-12-16T00:00:00Z'}) + '\\n')
        res_ask = mini.wait_poll({'id': ask_run, 'report': ''}, 0, quiet=True)
        assert [a['id'] for a in res_ask['unanswered']] == ['need'], res_ask
        mail = runs_dir / 'deferred-mail'
        mail.mkdir()
        mail_id = 'c' * 64
        (mail / (mail_id + '.json')).write_text(json.dumps({'id': mail_id, 'runId': ask_run, 'askId': 'need', 'text': 'ok', 'auth': [], 'actions': []}))
        res_held = mini.wait_poll({'id': ask_run, 'report': ''}, 0, quiet=True)
        assert res_held['unanswered'] == [] and res_held['awaitingResume'] is True, res_held

    # 5c. fleet-go _should_exec_fleet & --no-wait flag
    spec = importlib.util.spec_from_file_location('fleet_go_mod', ${JSON.stringify(join(fleetRoot, 'src/fleet-go.py'))})
    fg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fg)
    assert fg._should_exec_fleet([${JSON.stringify(join(fleetRoot, 'bin/fleet'))}]) is True
    mock_fleet = tmp / 'mock-fleet'
    mock_fleet.write_text('#!/bin/sh\\nexit 0\\n'); mock_fleet.chmod(0o755)
    assert fg._should_exec_fleet([str(mock_fleet)]) is False
    cmd = fg.command({'to': 'gemini', 'name': 'x', 'brief': '/tmp/b', 'report': '/tmp/r', 'no_wait': True})
    assert '--no-wait' in cmd and '--wake-on-ask' not in cmd, cmd
    cmd_wait = fg.command({'to': 'gemini', 'name': 'x', 'brief': '/tmp/b', 'report': '/tmp/r', 'no_wait': False})
    assert cmd_wait[-1] == '--wake-on-ask' and '--no-wait' not in cmd_wait, cmd_wait
    with patch.dict(os.environ, {'FLEET_NO_WAKE_ON_ASK': '1'}):
        cmd_closed = fg.command({'to': 'gemini', 'name': 'x', 'brief': '/tmp/b', 'report': '/tmp/r', 'no_wait': False})
        assert '--wake-on-ask' not in cmd_closed and '--no-wait' not in cmd_closed, cmd_closed
        assert fg.wake_on_ask({'no_wait': False}) is False
    assert fg.wake_on_ask({'no_wait': False}) is True
print('PYTHON_SLIM_OK')
`], { encoding: 'utf8' });
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.match(pyCheck.stdout, /PYTHON_SLIM_OK/);
    console.log('PASS 5: mini.py ControlMaster + combined wait_poll + fleet-go exec & --no-wait');
  }

  // 6. Fix 1 regression: FLEET_LAUNCH_META_PATH isolation, strict attemptId match, pre-admission failure, supervise strip, assert-helper scrub.
  {
    const cli = join(fleetRoot, 'bin/agent-fleet.mjs');
    const fleetBin = join(fleetRoot, 'bin/fleet');
    const parentMetaPath = join(base, 'parent.brief.json');
    writeFileSync(parentMetaPath, JSON.stringify({ execution: 'local', attemptId: 'parent-attempt-1', name: 'parent-task' }) + '\n');

    // 6a. Parent env leaks FLEET_LAUNCH_META_PATH without FLEET_DISPATCH_ATTEMPT -> child fleet failure MUST NOT overwrite parent brief.json.
    const leakedEnv = { ...process.env, FLEET_LAUNCH_META_PATH: parentMetaPath };
    delete leakedEnv.FLEET_DISPATCH_ATTEMPT;
    delete leakedEnv.FLEET_DISPATCH_TASK;
    delete leakedEnv.FLEET_DETACHED_RUN_ID;
    const leakedChild = spawnSync(process.execPath, [cli, 'copy', '--fast', '--no-fast', 'x'], { env: leakedEnv, encoding: 'utf8' });
    assert.notEqual(leakedChild.status, 0);
    assert.equal(JSON.parse(readFileSync(parentMetaPath, 'utf8')).execution, 'local', 'missing FLEET_DISPATCH_ATTEMPT must never overwrite parent brief.json');

    // Mismatched attemptId must also NOT overwrite parent brief.json.
    const mismatchChild = spawnSync(process.execPath, [cli, 'copy', '--fast', '--no-fast', 'x'], {
      env: { ...leakedEnv, FLEET_DISPATCH_ATTEMPT: 'other-attempt-2' },
      encoding: 'utf8',
    });
    assert.notEqual(mismatchChild.status, 0);
    assert.equal(JSON.parse(readFileSync(parentMetaPath, 'utf8')).execution, 'local', 'mismatched attemptId must never overwrite parent brief.json');

    // 6b. Matching FLEET_LAUNCH_META_PATH + FLEET_DISPATCH_ATTEMPT failing BEFORE launchDetached() MUST mark brief.json execution=failed.
    const ownMetaPath = join(base, 'own-pre-fail.brief.json');
    writeFileSync(ownMetaPath, JSON.stringify({ execution: 'local', attemptId: 'own-attempt-1', name: 'own-fail' }) + '\n');
    const preFail = spawnSync(process.execPath, [cli, 'copy', '--fast', '--no-fast', 'x'], {
      env: { ...leakedEnv, FLEET_LAUNCH_META_PATH: ownMetaPath, FLEET_DISPATCH_ATTEMPT: 'own-attempt-1' },
      encoding: 'utf8',
    });
    assert.notEqual(preFail.status, 0);
    const ownMetaAfter = JSON.parse(readFileSync(ownMetaPath, 'utf8'));
    assert.equal(ownMetaAfter.execution, 'failed', 'pre-admission failure must mark own brief.json execution=failed');
    assert.equal(ownMetaAfter.launch_exit, 1);

    // Also verify fleet-go launch() via real os.execvpe flushes stdout and marks brief.json failed on pre-admission error.
    const execCheck = spawnSync('python3', ['-c', `
import importlib.util, json, os, pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(fleetRoot, 'src'))})
spec = importlib.util.spec_from_file_location('fleet_go_mod', ${JSON.stringify(join(fleetRoot, 'src/fleet-go.py'))})
fg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fg)
brief = pathlib.Path(${JSON.stringify(join(base, 'exec-pre-fail.brief.md'))})
brief.write_text('hello\\n')
meta = {
    'on': 'local', 'to': 'gemini', 'name': 'exec-pre-fail',
    'brief': str(brief), 'report': str(brief.with_suffix('.md')),
    'attemptId': 'exec-attempt-99', 'task_id': 'task-exec-99',
    'fast': True, 'no-fast': True,
}
fg.command = lambda m: [${JSON.stringify(fleetBin)}, 'copy', m['brief'], '--fast', '--no-fast']
print('BUFFERED_STDOUT_MARKER')
fg.launch(meta)
`], {
      env: { ...leakedEnv, FLEET_GO_EXEC: '1' },
      encoding: 'utf8',
    });
    assert.notEqual(execCheck.status, 0);
    assert.match(execCheck.stdout, /BUFFERED_STDOUT_MARKER/, `fleet-go must flush stdout before os.execvpe (stderr: ${execCheck.stderr})`);
    const execMetaAfter = JSON.parse(readFileSync(join(base, 'exec-pre-fail.brief.json'), 'utf8'));
    assert.equal(execMetaAfter.execution, 'failed', 'fleet-go execvpe pre-admission failure must mark brief.json execution=failed');

    // 6c. Real supervise child MUST NOT inherit FLEET_LAUNCH_META_PATH.
    const envDumpFile = join(base, 'supervised-child-env.txt');
    const agyEnvProbe = join(base, 'agy-env-probe');
    writeFileSync(agyEnvProbe, `#!/bin/sh\nprintf '%s' "\${FLEET_LAUNCH_META_PATH:-__UNSET__}" > "${envDumpFile}"\nprintf 'probe-ok\\n'\n`);
    chmodSync(agyEnvProbe, 0o755);
    const probeOrder = join(base, 'probe-order.md');
    writeFileSync(probeOrder, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| gemini-sub | 正常 | 用户另说 | 测试 |\n| 全局 | 正常 | 用户另说 | 测试 |\n');
    const postAdmitMetaPath = join(base, 'post-admit.brief.json');
    const postAdmitBriefPath = join(base, 'post-admit.brief.md');
    writeFileSync(postAdmitBriefPath, 'probe supervise env\n');
    writeFileSync(postAdmitMetaPath, JSON.stringify({ execution: 'local', attemptId: 'sup-attempt-1', task_id: 'task-sup-1', name: 'sup-probe' }) + '\n');
    const supRun = spawnSync(process.execPath, [cli, 'copy', postAdmitBriefPath, '--no-voice', '--cwd', base], {
      env: {
        ...leakedEnv,
        FLEET_LAUNCH_META_PATH: postAdmitMetaPath,
        FLEET_DISPATCH_ATTEMPT: 'sup-attempt-1',
        FLEET_DISPATCH_TASK: 'task-sup-1',
        FLEET_AGY_BIN: agyEnvProbe,
        AGENT_FLEET_ORDER_FILE: probeOrder,
      },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(supRun.status, 0, supRun.stderr || supRun.stdout);
    assert.equal(readFileSync(envDumpFile, 'utf8'), '__UNSET__', 'supervised child must not inherit FLEET_LAUNCH_META_PATH');
    assert.equal(JSON.parse(readFileSync(postAdmitMetaPath, 'utf8')).execution, 'local');

    // 6d. assert-helper.mjs --isolated scrubs FLEET_LAUNCH_META_PATH / FLEET_DISPATCH_ATTEMPT / FLEET_DISPATCH_TASK.
    const isoCheck = spawnSync(process.execPath, [
      join(fleetRoot, 'test/assert-helper.mjs'), '--isolated', process.execPath, '-e',
      'console.log(JSON.stringify([process.env.FLEET_LAUNCH_META_PATH ?? null, process.env.FLEET_DISPATCH_ATTEMPT ?? null, process.env.FLEET_DISPATCH_TASK ?? null]))',
    ], {
      env: { ...process.env, FLEET_LAUNCH_META_PATH: parentMetaPath, FLEET_DISPATCH_ATTEMPT: 'x', FLEET_DISPATCH_TASK: 'y' },
      encoding: 'utf8',
    });
    assert.equal(isoCheck.status, 0, isoCheck.stderr || isoCheck.stdout);
    assert.match(isoCheck.stdout, /\[null,null,null\]/, 'assert-helper --isolated must scrub dispatch/meta env vars');
    console.log('PASS 6: FLEET_LAUNCH_META_PATH isolation, strict attemptId, pre-admission failure & supervise strip');
  }

  // 7. Fix 2 regression: watchInbox before adopt() must NOT permanently miss delayed mail for adopted predecessor.
  {
    const selfCmd = processCommand(process.pid);
    const makePair = (tag) => {
      const oldId = `2026-12-10T10-00-00-000Z-detach-old${tag}`;
      const newId = `2026-12-10T10-05-00-000Z-detach-new${tag}`;
      const taskId = `task-adopt-${tag}`;
      writeFileSync(join(runs, `${oldId}.json`), JSON.stringify({
        detach: true, runId: oldId, taskId, cwd: base, status: 'failed', auth: ['local'], actions: ['改代码'],
        startedAt: '2026-12-10T10:00:00Z', finishedAt: '2026-12-10T10:04:00Z',
      }));
      writeFileSync(join(runs, `${newId}.json`), JSON.stringify({
        detach: true, runId: newId, taskId, cwd: base, status: 'running', pid: process.pid, command: selfCmd,
        auth: ['local'], actions: ['改代码'], startedAt: '2026-12-10T10:05:00Z', heartbeatAt: new Date().toISOString(),
      }));
      const mail = deferMessage({ runId: oldId, taskId, auth: ['local'], actions: ['改代码'], text: `delayed-for-${tag}` });
      return { oldId, newId, taskId, mail };
    };

    // 7a. watchInbox(newId) first -> adopt(newId, [oldId]) -> pump({ forceMail: true }) delivers immediately with no duplicates.
    {
      const { oldId, newId, mail } = makePair('a001');
      const got = [];
      const w = watchInbox(newId, e => got.push(e), { pollMs: 60_000 });
      try {
        assert.equal(got.length, 0, 'before adopt(), old baton mail is not yet claimable');
        adopt(newId, [oldId]);
        w.pump({ forceMail: true });
        w.pump({ forceMail: true });
        const matches = got.filter(e => e.text.includes(mail.id) && e.text.includes('delayed-for-a001'));
        assert.equal(matches.length, 1, `expected exactly 1 delivery via forceMail after adopt(), got ${matches.length}`);
      } finally {
        w.stop();
      }
    }

    // 7b. watchInbox(newId) in parked mode -> adopt(newId, [oldId]) wakes via .inbox {type:'mail'} without forceMail.
    {
      const { oldId, newId, mail } = makePair('b002');
      const got = [];
      const w = watchInbox(newId, e => got.push(e), { pollMs: 60_000 });
      try {
        w.setParked(true);
        assert.equal(got.length, 0);
        adopt(newId, [oldId]);
        const deadline = Date.now() + 2500;
        while (!got.some(e => e.text.includes(mail.id)) && Date.now() < deadline) await delay(25);
        assert.ok(got.some(e => e.text.includes(mail.id) && e.text.includes('delayed-for-b002')),
          'adopt() must notify .inbox so parked watchInbox immediately delivers predecessor deferred mail');
      } finally {
        w.setParked(false);
        w.stop();
      }
    }

    // 7c. Direct successorRunId link (no .inbox write, no deferred-mail/ dir change): skippedPending prevents stale lastMailDirSig cache.
    {
      const { oldId, newId, mail } = makePair('c003');
      const got = [];
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      const w = watchInbox(newId, e => got.push(e), { pollMs: 60_000 });
      try {
        assert.equal(got.length, 0);
        // Link successorRunId directly without touching deferred-mail/ or .inbox.
        const oldRec = JSON.parse(readFileSync(join(runs, `${oldId}.json`), 'utf8'));
        oldRec.successorRunId = newId;
        writeFileSync(join(runs, `${oldId}.json`), JSON.stringify(oldRec));
        // Advance clock past 15s throttle and call ordinary pump() (no forceMail).
        fakeNow += 20_000;
        w.pump();
        assert.ok(got.some(e => e.text.includes(mail.id) && e.text.includes('delayed-for-c003')),
          'ordinary pump() after 15s must still deliver when prior claimMail had skippedPending=true');
      } finally {
        Date.now = realNow;
        w.stop();
      }
    }
    console.log('PASS 7: watchInbox + adopt() deferred mail delivery (forceMail, .inbox wake, and skippedPending cache bypass)');
  }

  // 8. Fix 4 regression: mini.py wait_poll() zombie reconciliation + normal-exit TOCTOU race.
  {
    const pyFix4 = spawnSync('python3', ['-c', `
import base64, json, os, pathlib, subprocess, sys, tempfile
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(join(fleetRoot, 'src'))})
import mini

with tempfile.TemporaryDirectory() as td:
    tmp = pathlib.Path(td)
    home = tmp / 'remote-home'
    runs_dir = home / '.agent-fleet/runs'
    runs_dir.mkdir(parents=True)

    # 8a. Zombie crash: dead pid + dead childPid + stale heartbeat -> wait_poll reconciles on disk!
    z_id = '2026-12-10T10-00-00-000Z-detach-zomb0001'
    z_log = runs_dir / (z_id + '.log')
    z_res = runs_dir / (z_id + '.result.md')
    z_log.write_text('[agent-fleet 0s] started\\n')
    (runs_dir / (z_id + '.json')).write_text(json.dumps({
        'detach': True, 'runId': z_id, 'status': 'running',
        'pid': 99999991, 'command': 'dead-sup', 'childPid': 99999992, 'childCommand': 'dead-child',
        'model': 'agy', 'cwd': str(tmp), 'logPath': str(z_log), 'resultPath': str(z_res),
        'startedAt': '2026-12-10T10:00:00Z', 'heartbeatAt': '2026-12-10T10:00:05Z',
    }))

    def local_call(script, payload, timeout=30, kill_group=False, extra_env=None):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        env = {**os.environ, 'HOME': str(home), 'AGENT_FLEET_RUNS_DIR': str(runs_dir), 'FLEET_WATCH_DIR': str(home / '.agent-fleet/watch'), 'FLEET_NO_ARCHIVE_SWEEP': '1'}
        if extra_env: env.update(extra_env)
        return subprocess.run([sys.executable, '-c', script, data], env=env, capture_output=True, text=True)

    with patch.object(mini, 'call', local_call), patch.object(mini, 'REMOTE_BIN', ${JSON.stringify(join(fleetRoot, 'bin/fleet'))}), patch.object(mini, 'LOCAL_HOME', str(home)), patch.object(mini, 'REMOTE_HOME', str(home)):
        z_polled = mini.wait_poll({'id': z_id, 'report': ''}, 0, quiet=False)
        assert z_polled['row']['status'] == 'failed', z_polled
        assert z_polled['row']['verdict'] == 'fail', z_polled
        disk_z = json.loads((runs_dir / (z_id + '.json')).read_text())
        assert disk_z['status'] == 'failed', disk_z
        assert (disk_z.get('failureSignal') or {}).get('code') == 'zombie', disk_z
        assert z_res.is_file() and z_res.read_text().strip(), 'reconciled zombie must create result.md with failure reason'
        assert (runs_dir / (z_id + '.dead-snapshot.json')).is_file(), 'reconciled zombie must write dead-snapshot.json'

    # 8b. Normal-exit TOCTOU race: first read sees running + stale heartbeat + pid alive; during alive() ps check,
    #     state atomically transitions to done/ok and ps reports reused cmd -> wait_poll re-reads and returns done/ok!
    r_id = '2026-12-10T10-00-00-000Z-detach-race0001'
    r_json = runs_dir / (r_id + '.json')
    r_log = runs_dir / (r_id + '.log')
    r_res = runs_dir / (r_id + '.result.md')
    r_log.write_text('[agent-fleet 0s] started\\n')
    r_res.write_text('normal completion\\n')
    r_json.write_text(json.dumps({
        'detach': True, 'runId': r_id, 'status': 'running',
        'pid': os.getpid(), 'command': 'expected-old-supervisor-cmd',
        'childPid': None, 'childCommand': None,
        'model': 'agy', 'cwd': str(tmp), 'logPath': str(r_log), 'resultPath': str(r_res),
        'startedAt': '2026-12-10T10:00:00Z', 'heartbeatAt': '2026-12-10T10:00:05Z',
    }))
    fake_bin = tmp / 'fake-bin'
    fake_bin.mkdir()
    done_payload = json.dumps({
        'detach': True, 'runId': r_id, 'status': 'done', 'verdict': 'ok', 'exitCode': 0,
        'pid': 99999993, 'command': 'expected-old-supervisor-cmd',
        'model': 'agy', 'cwd': str(tmp), 'logPath': str(r_log), 'resultPath': str(r_res),
        'startedAt': '2026-12-10T10:00:00Z', 'finishedAt': '2026-12-10T10:01:00Z',
    })
    done_src = tmp / 'done-state.json'
    done_src.write_text(done_payload)
    fake_ps = fake_bin / 'ps'
    fake_ps.write_text(f"""#!/bin/sh
cp {json.dumps(str(done_src))} {json.dumps(str(r_json) + '.tmp')}
mv {json.dumps(str(r_json) + '.tmp')} {json.dumps(str(r_json))}
printf 'unrelated-reused-process\\n'
""")
    fake_ps.chmod(0o755)

    def race_call(script, payload, timeout=30, kill_group=False):
        return local_call(script, payload, timeout=timeout, kill_group=kill_group, extra_env={'PATH': str(fake_bin) + os.pathsep + os.environ.get('PATH', '')})

    with patch.object(mini, 'call', race_call), patch.object(mini, 'REMOTE_BIN', ${JSON.stringify(join(fleetRoot, 'bin/fleet'))}), patch.object(mini, 'LOCAL_HOME', str(home)), patch.object(mini, 'REMOTE_HOME', str(home)):
        r_polled = mini.wait_poll({'id': r_id, 'report': ''}, 0, quiet=False)
        assert r_polled['row']['status'] == 'done', f'TOCTOU race must return done, not failed: {r_polled}'
        assert r_polled['row']['verdict'] == 'ok', r_polled
        assert r_polled['row']['exitCode'] == 0, r_polled
print('FIX4_OK')
`], { encoding: 'utf8' });
    assert.equal(pyFix4.status, 0, pyFix4.stderr || pyFix4.stdout);
    assert.match(pyFix4.stdout, /FIX4_OK/);
    console.log('PASS 8: mini.py wait_poll zombie reconcileDetached + normal-exit TOCTOU race');
  }

  console.log('ALL PASS runtime-slim-p1-test');
} finally {
  rmSync(base, { recursive: true, force: true });
}
