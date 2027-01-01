import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'owned-process-'));
process.env.AGENT_FLEET_RUNS_DIR = dir;
const { registerOwnedProcess, cleanupOwnedProcesses } = await import('../src/owned-process.mjs');
const { processCommand } = await import('../src/pid.mjs');
const run = 'fake-run';
writeFileSync(join(dir, run + '.json'), JSON.stringify({ runId: run, detach: true, childPid: process.pid, childCommand: processCommand(process.pid) }));
const first = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
const second = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
const firstExit = once(first, 'exit');
const secondExit = once(second, 'exit');
try {
  assert.throws(() => registerOwnedProcess(run, process.pid), /不属于/);
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url)), 'resource', 'process', String(first.pid)], { env: { ...process.env, FLEET_SLOT_RUN_ID: run }, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).pid, first.pid);
  registerOwnedProcess(run, second.pid);
  const resourceCli = (type, value) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url)), 'resource', type, value], { env: { ...process.env, FLEET_SLOT_RUN_ID: run }, encoding: 'utf8' });
  assert.equal(resourceCli('browser', 'fake-browser').status, 0);
  assert.equal(resourceCli('simulator', '00000000-0000-0000-0000-000000000001').status, 0);
  assert.notEqual(resourceCli('browser', '../foreign').status, 0);
  const secondRecord = join(dir, `${run}.owned-processes`, `${second.pid}.json`);
  const stale = JSON.parse(readFileSync(secondRecord, 'utf8'));
  stale.identity += ' changed';
  writeFileSync(secondRecord, JSON.stringify(stale));
  const notes = await cleanupOwnedProcesses(run);
  await firstExit;
  assert.equal(first.signalCode, 'SIGTERM');
  assert.equal(second.exitCode, null);
  assert(notes.some(note => note.includes('身份已变化')));
  assert(notes.includes('浏览器会话 fake-browser：仅登记，未关闭'));
  assert(notes.includes('模拟器 00000000-0000-0000-0000-000000000001：仅登记，未关闭'));
} finally {
  if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
  if (second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
  await Promise.allSettled([firstExit, secondExit]);
  rmSync(dir, { recursive: true, force: true });
}
console.log('PASS registered process ownership');
