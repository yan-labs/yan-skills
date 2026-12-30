import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'fleet-owner-'));
const watch = join(root, '.watch');
mkdirSync(watch);
Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: root, FLEET_WATCH_DIR: watch, FLEET_SLOT_CAPACITY: '20' });
const { registerAndAdmit, acquireSlot, setSlotState, queueRecord } = await import('../src/queue.mjs');
const save = (id, data) => writeFileSync(join(root, id + '.json'), JSON.stringify(data));
const submit = (runId, dispatchOwner = 'one', extra = {}) =>
  registerAndAdmit({ runId, name: runId, taskId: 'task-' + runId, dispatchOwner, model: 'fixture', ...extra });
try {
  for (let n = 1; n <= 5; n++) assert((await submit(String(n))).admitted);
  const pair = await Promise.all([submit('6'), submit('7')]);
  assert.equal(pair.filter(r => r.admitted).length, 1);
  const seventh = pair.find(r => !r.admitted).row.runId;
  assert.equal(queueRecord(seventh).state, 'queued');
  assert((await submit('other', 'two')).admitted);
  await setSlotState('1', 'done');
  assert(await acquireSlot(seventh));
  assert(!(await submit('ordinary', 'one', { actions: ['只读'], explicitRoute: true })).admitted);
  assert(!(await submit('release', 'one', { auth: ['deploy-prod'] })).admitted);
  await setSlotState('2', 'parked');
  save('2', { detach: true, childPid: process.pid, status: 'running' });
  assert(!await acquireSlot('release'));
  save('2', { detach: true, childPid: null, status: 'running' });
  assert(!await acquireSlot('ordinary'));
  assert(await acquireSlot('release'));
  const briefPath = join(root, 'named.md');
  save('named', { user_named_reason: '用户指定立即执行' });
  assert((await submit('named', 'one', { briefPath })).admitted);
  await setSlotState('named', 'done');
  assert(!await acquireSlot('ordinary'));
  execFileSync('python3', ['-c', `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('CREATE TABLE dispatch_owner_changes(seq INTEGER PRIMARY KEY,task TEXT,owner TEXT)')
    db.execute("INSERT INTO dispatch_owner_changes(task,owner) VALUES ('task-3','two')")
`, join(watch, 'mailbox.sqlite3')]);
  assert(await acquireSlot('ordinary'));
  assert(!(await submit('急单')).admitted);
  save('4.queue', { ...queueRecord('4'), pid: 2147483647 });
  assert(await acquireSlot('急单'));
  assert.equal(queueRecord('4').state, 'failed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
