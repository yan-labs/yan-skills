import assert from 'node:assert/strict';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = mkdtempSync(join(os.tmpdir(), 'fleet-mini-load-'));
Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: root, FLEET_MACHINE: 'mini', FLEET_SLOT_CAPACITY: '20' });
let load = 61;
const original = os.loadavg;
os.loadavg = () => [load, 0, 0];
syncBuiltinESMExports();
try {
  const { registerAndAdmit, acquireSlot, queueRecord, setSlotState, slotRetryDelay } = await import('../src/queue.mjs');
  const submit = (id, extra = {}) => registerAndAdmit({ runId: id, name: id, taskId: id, model: 'fixture', ...extra });
  assert.equal((await submit('waiting')).admitted, false);
  assert.equal(queueRecord('waiting').state, 'queued');
  assert.equal(await acquireSlot('waiting'), false);
  const briefPath = join(root, 'urgent.md');
  writeFileSync(briefPath, '急单');
  writeFileSync(join(root, 'urgent.json'), JSON.stringify({ force_load: true }));
  assert.equal((await submit('urgent', { briefPath })).admitted, true);
  await setSlotState('urgent', 'done');
  const waiter = (async () => { for (let n = 0; !(await acquireSlot('waiting')); n++) await new Promise(resolve => setTimeout(resolve, slotRetryDelay(n))); return true; })();
  setTimeout(() => { load = 60; }, 50);
  assert.equal(await waiter, true);
  await setSlotState('waiting', 'done');
  load = 61;
  process.env.FLEET_MACHINE = 'local';
  assert.equal((await submit('local')).admitted, true);
} finally {
  os.loadavg = original;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
}
console.log('PASS mini load admission');
