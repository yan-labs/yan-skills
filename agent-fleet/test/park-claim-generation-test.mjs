// Force a legacy recursive reaper into the queue-commit / detach-write gap.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimReleasedPark, acquireSlot, queueRecord } from '../src/queue.mjs';

const id = 'offline-claim';
if (process.argv[2] === 'competitor') {
  const claim = await claimReleasedPark(id, 1, () => true);
  const admitted = await acquireSlot(id, 1);
  process.exitCode = claim || admitted ? 1 : 0;
} else {
  const root = mkdtempSync(join(tmpdir(), 'fleet-generation-'));
  process.env.AGENT_FLEET_RUNS_DIR = root;
  try {
    const write = (suffix, value) => writeFileSync(join(root, id + suffix), JSON.stringify(value));
    write('.json', { status: 'parked', parkRelease: { parkedAt: 1 } });
    write('.queue.json', { runId: id, state: 'parked', readonly: true });
    await claimReleasedPark(id, 1, () => {
      rmSync(join(root, '.queue-lock'), { recursive: true });
      const rival = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'competitor'], { stdio: 'inherit' });
      assert.equal(rival.status, 0, 'another worker claimed or admitted');
      return true;
    });
    assert.equal(queueRecord(id).pid, process.pid);
    assert.equal(await acquireSlot(id, 1), true);
    // A crashed claimant before detach publication leaves a recoverable projection.
    write('.queue.json', { ...queueRecord(id), pid: 0 });
    assert.ok(await claimReleasedPark(id, 1, () => true));
    assert.equal(await claimReleasedPark(id, 2, () => true), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
