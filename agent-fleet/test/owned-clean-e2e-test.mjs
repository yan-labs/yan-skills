import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const self = fileURLToPath(import.meta.url);
const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
if (process.argv[2] === '__supervise') {
  const { supervise } = await import('../src/detach.mjs');
  await supervise(self, { heartbeatMs: 100 });
} else if (process.argv[2] === 'execute') {
  const unregistered = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  unregistered.unref();
  writeFileSync(join(process.env.OWNED_TEST_ROOT, 'unregistered.pid'), String(unregistered.pid));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  writeFileSync(join(process.env.OWNED_TEST_ROOT, 'child.pid'), String(child.pid));
  for (const args of [['process', String(child.pid)], ['browser', 'fake-browser'], ['simulator', '00000000-0000-0000-0000-000000000001']]) {
    const result = spawnSync(process.execPath, [cli, 'resource', ...args], { encoding: 'utf8', env: process.env });
    if (result.status !== 0) throw new Error('resource registration failed: ' + result.stderr);
  }
  process.send({ brief: { ok: true, verdict: 'ok', pending: 'none' }, resultText: 'fake task completed' });
  process.disconnect();
} else {
  const root = mkdtempSync(join(tmpdir(), 'owned-e2e-'));
  const runs = join(root, 'runs');
  Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: runs, FLEET_WATCH_DIR: join(root, 'watch'), OWNED_TEST_ROOT: root, FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_SLOT_CAPACITY: '20' });
  for (const key of ['FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DISPATCH_ATTEMPT', 'FLEET_DISPATCH_TASK']) delete process.env[key];
  const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  const outsiderExit = once(outsider, 'exit');
  let childPid, unregisteredPid, runId;
  try {
    const { launchDetached, waitDetached, readState } = await import('../src/detach.mjs');
    const report = join(root, 'report.md');
    writeFileSync(report, 'fake report');
    runId = await launchDetached(self, ['execute'], { name: 'owned-fixture', model: 'fixture', cwd: root, reportPath: report, noWait: true });
    await waitDetached(runId, { timeout: 30 });
    const state = readState(runId);
    assert.equal(state.status, 'done');
    childPid = Number(readFileSync(join(root, 'child.pid'), 'utf8'));
    unregisteredPid = Number(readFileSync(join(root, 'unregistered.pid'), 'utf8'));
    assert.throws(() => process.kill(childPid, 0), error => error.code === 'ESRCH');
    assert.doesNotThrow(() => process.kill(unregisteredPid, 0), 'unregistered process in same group must survive');
    assert.equal(outsider.exitCode, null);
    const text = readFileSync(report, 'utf8');
    assert.match(text, /浏览器会话 fake-browser：仅登记，未关闭/);
    assert.match(text, /模拟器 00000000-0000-0000-0000-000000000001：仅登记，未关闭/);
    console.log('PASS detached task cleans registered process and lists resources without touching sibling');
  } finally {
    if (!unregisteredPid && existsSync(join(root, 'unregistered.pid'))) unregisteredPid = Number(readFileSync(join(root, 'unregistered.pid'), 'utf8'));
    if (unregisteredPid) { try { process.kill(unregisteredPid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; } }
    if (runId) {
      const { cleanupOwnedProcesses } = await import('../src/owned-process.mjs');
      await cleanupOwnedProcesses(runId);
    }
    if (outsider.exitCode === null && outsider.signalCode === null) outsider.kill('SIGTERM');
    await outsiderExit;
    if (childPid) { try { process.kill(childPid, 0); } catch { childPid = null; } }
    if (childPid) throw new Error(`fixture child ${childPid} survived; retained for investigation`);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
}
