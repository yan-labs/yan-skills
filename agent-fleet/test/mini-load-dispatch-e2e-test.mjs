import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
if (process.argv[2] === '__supervise') {
  const { supervise } = await import('../src/detach.mjs');
  await supervise(self, { heartbeatMs: 100 });
} else if (process.argv[2] === 'execute') {
  writeFileSync(join(process.env.LOAD_TEST_ROOT, 'started'), 'yes');
  process.send({ brief: { ok: true, verdict: 'ok', pending: 'none' }, resultText: 'fake task completed' });
  process.disconnect();
} else {
  const root = mkdtempSync(join(tmpdir(), 'mini-load-e2e-'));
  const load = join(root, 'load');
  const preload = join(root, 'preload.mjs');
  writeFileSync(load, '61');
  writeFileSync(preload, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; import {readFileSync} from 'node:fs'; os.loadavg = () => [Number(readFileSync(${JSON.stringify(load)}, 'utf8')), 0, 0]; syncBuiltinESMExports();`);
  Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: join(root, 'runs'), FLEET_WATCH_DIR: join(root, 'watch'), LOAD_TEST_ROOT: root, FLEET_MACHINE: 'mini', FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_SLOT_CAPACITY: '20', NODE_OPTIONS: `--import=${preload}` });
  for (const key of ['FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DISPATCH_ATTEMPT', 'FLEET_DISPATCH_TASK']) delete process.env[key];
  const { launchDetached, waitDetached, readState } = await import('../src/detach.mjs');
  const { queueRecord } = await import('../src/queue.mjs');
  let id, done = false;
  try {
    id = await launchDetached(self, ['execute'], { name: 'load-fixture', model: 'fixture', cwd: root, noWait: true });
    assert.equal(queueRecord(id).state, 'queued');
    assert.equal(existsSync(join(root, 'started')), false);
    writeFileSync(load, '60');
    await waitDetached(id, { timeout: 30 });
    assert.equal(readState(id).status, 'done');
    assert.equal(readFileSync(join(root, 'started'), 'utf8'), 'yes');
    writeFileSync(load, '61');
    writeFileSync(join(root, 'started'), '');
    const brief = join(root, 'urgent.md');
    writeFileSync(brief, 'fake urgent task');
    writeFileSync(join(root, 'urgent.json'), JSON.stringify({ force_load: true }));
    id = await launchDetached(self, ['execute'], { name: 'urgent-fixture', model: 'fixture', cwd: root, briefPath: brief, noWait: true });
    await waitDetached(id, { timeout: 30 });
    assert.equal(readState(id).status, 'done');
    assert.equal(readFileSync(join(root, 'started'), 'utf8'), 'yes');
    done = true;
    console.log('PASS Mini high-load dispatch waits, resumes, and urgent task bypasses load');
  } finally {
    if (done) rmSync(root, { recursive: true, force: true });
    else console.error(`fixture retained: ${root}`);
  }
}
