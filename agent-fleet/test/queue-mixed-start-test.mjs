// Run with --isolated and the agent-fleet directory exported from 2f3e5e3.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const self = fileURLToPath(import.meta.url);
const entry = process.argv[2];
const src = process.env.FLEET_TEST_SOURCE;
if (['launch', '__supervise', 'execute'].includes(entry)) {
  const runtime = name => import(pathToFileURL(join(src, name + '.mjs')));
  const { launchDetached, supervise } = await runtime('detach');
  if (entry === 'launch') {
    const id = await launchDetached(self, ['execute'], {
      name: process.argv[3], model: 'test', cwd: process.env.AGENT_FLEET_RUNS_DIR
    });
    console.log(id);
  } else if (entry === '__supervise') {
    // Bound a broken supervisor even if its launcher has already timed out.
    const watchdog = setTimeout(() => process.exit(1), 90000);
    try { await supervise(self); } finally { clearTimeout(watchdog); }
  } else {
    const { inboxPath, readInboxSince } = await runtime('inbox');
    const path = inboxPath(process.env.FLEET_DETACHED_RUN_ID);
    let say;
    const end = Date.now() + 60000;
    while (!(say = readInboxSince(path).entries.find(entry => entry.type === 'say'))) {
      assert(Date.now() < end, 'executor timed out waiting for say');
      await delay(50);
    }
    process.send({ brief: { ok: true, verdict: 'ok' }, resultText: say.text });
    process.disconnect();
  }
} else {
  assert(entry, 'pass the exported legacy agent-fleet directory');
  const legacy = resolve(entry, 'src');
  const current = fileURLToPath(new URL('../src/', import.meta.url));
  const runs = mkdtempSync(join(tmpdir(), 'fleet-mixed-'));
  process.env.AGENT_FLEET_RUNS_DIR = runs;
  process.env.FLEET_SLOT_CAPACITY = '20';
  const { readState, waitDetached } = await import('../src/detach.mjs');
  const { deliverSay } = await import('../src/control.mjs');
  const { isRecordedProcessAlive } = await import('../src/pid.mjs');
  const { queueRecord } = await import('../src/queue.mjs');
  async function launch(source, name) {
    const { stdout } = await promisify(execFile)(process.execPath, [self, 'launch', name], {
      env: { ...process.env, FLEET_TEST_SOURCE: source }, timeout: 30000
    });
    const id = stdout.trim();
    assert(readState(id).readyAt);
    const end = Date.now() + 30000;
    while (!readState(id).childPid) {
      assert(Date.now() < end, name);
      await delay(50);
    }
    return { id, name };
  }
  async function sayAndWait({ id, name }) {
    const message = 'reply to ' + name;
    deliverSay(id, message);
    assert.equal(await waitDetached(id, { quiet: true, timeout: 60 }), 0);
    const rec = readState(id);
    // The durable result precedes final queue bookkeeping in both runtimes.
    const end = Date.now() + 15000;
    while (isRecordedProcessAlive(rec.pid, rec.command)) {
      assert(Date.now() < end, 'supervisor still running: ' + name);
      await delay(100);
    }
    assert.equal(rec.name, name);
    assert.equal(rec.status, 'done');
    assert.equal(queueRecord(id).state, 'done');
    assert.equal(readFileSync(rec.resultPath, 'utf8'), message);
  }
  try {
    const crash = spawnSync(process.execPath, [fileURLToPath(new URL('queue-lock-test.mjs', import.meta.url)), 'dead-owner'], {
      env: { ...process.env, FLEET_TEST_LEGACY_QUEUE: join(legacy, 'queue.mjs') }, timeout: 5000
    });
    assert.equal(crash.signal, 'SIGKILL');
    assert.equal(JSON.parse(readFileSync(join(runs, '.queue-lock', 'owner.json'))).pid, crash.pid);
    await sayAndWait(await launch(current, 'first-after-crash'));
    const batch = await Promise.all(Array.from({length:20}, (_, i) =>
      launch(i % 2 ? current : legacy, 'mixed-' + i)));
    assert.equal(new Set(batch.map(run => run.id)).size, 20);
    const results = await Promise.allSettled(batch.map(sayAndWait));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    console.log('PASS solo launch after owner death, 10 old + 10 new launches, receipts, say and done');
  } finally {
    rmSync(runs, {recursive:true, force:true});
  }
}
