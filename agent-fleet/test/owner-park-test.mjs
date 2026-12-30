import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const cwd = mkdtempSync(join(tmpdir(), 'owner-park-'));
const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const mock = join(cwd, 'app-server.cjs');
const env = { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH, FLEET_OWNER: 'group',
  AGENT_FLEET_RUNS_DIR: join(cwd, 'runs'), FLEET_WATCH_DIR: join(cwd, 'watch'),
  AGENT_FLEET_LEDGER: join(cwd, 'ledger'), FLEET_CODEX_BIN: mock,
  FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_SLOT_CAPACITY: '12' };
Object.assign(process.env, env);
const { registerAndAdmit, queueRecord, setSlotState, acquireSlot } = await import('../src/queue.mjs');
const { readPidRecord, isRecordedProcessAlive } = await import('../src/pid.mjs');
const { readState, launchDetached, waitDetached } = await import('../src/detach.mjs');
const call = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 15000 });
const submit = runId => registerAndAdmit({ runId, name: runId, dispatchOwner: 'group', model: 'fixture' });
// Only the app server is simulated. The CLI, supervisor, runner and park request are real.
writeFileSync(mock, `#!/usr/bin/env node
const send = x => console.log(JSON.stringify(x));
process.on('SIGINT', () => process.exit(0));
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'thread/start' || q.method === 'thread/resume')
    return send({id:q.id, result:{thread:{id:'thread'}}});
  if (q.method === 'turn/start') {
    send({id:q.id, result:{turn:{id:'turn'}}});
    send({method:'turn/started', params:{turn:{id:'turn'}}});
    require('child_process').execFileSync(process.execPath, [${JSON.stringify(cli)}, 'park', '--until', 'reply', '--say', 'resume']);
    send({method:'turn/completed', params:{turn:{id:'turn',status:'completed'}}});
  } else if (q.id !== undefined) send({id:q.id, result:{}});
});`, { mode: 0o755 });
const runner = join(cwd, 'agent-fleet-runner.mjs');
const src = name => JSON.stringify(new URL('../src/' + name + '.mjs', import.meta.url).href);
writeFileSync(runner, `import { supervise } from ${src('detach')};
import { parkSdkTurn } from ${src('sdk-park')};
import { writeYield } from ${src('yield')};
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === '__supervise') await supervise(import.meta.filename);
else {
  const runId = process.env.FLEET_DETACHED_RUN_ID;
  if (process.argv[2] === 'hold') {
    const provider = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    process.send({ providerPid: provider.pid });
    const entry = writeYield(runId, { type: 'park', until: 'file:wake', say: 'resume', timeout: '20s' });
    try {
      await parkSdkTurn({ runId, entry, cwd: process.env.HOME, messages: [], stopping: () => false,
        pump: () => { if (existsSync(process.env.HOME + '/exit')) provider.stdin.end(); }, idle: (ms, fn) => fn ? fn() : delay(ms) });
    } finally { provider.stdin.end(); }
  }
  process.send({ brief: { ok: true, verdict: 'ok' } });
  process.disconnect();
}`);
let id, held, queued;
try {
  for (let n = 1; n <= 5; n++) assert((await submit(String(n))).admitted);
  id = call('code', 'park fixture', '--sol', '--cwd', cwd, '--no-continue', '--no-wait').match(/^runId: ([\w-]+)$/m)?.[1];
  assert(id);
  for (let i = 0; i < 400 && queueRecord(id)?.state !== 'parked'; i++) await delay(25);
  assert.equal(queueRecord(id)?.state, 'parked');
  assert.equal(queueRecord(id).dispatchOwner, 'group');
  const rec = readState(id);
  assert(isRecordedProcessAlive(rec.childPid, rec.childCommand));
  assert.equal(readPidRecord(id).codexPid, null);
  assert((await submit('six')).admitted, 'parked runner must release the sixth slot');
  assert(!(await submit('seven')).admitted);
  await setSlotState('seven', 'done');
  await setSlotState('six', 'done');

  const start = name => launchDetached(runner, [name], { cwd, name, model: 'fixture', noWait: true });
  held = await start('hold');
  for (let i = 0; i < 400 && queueRecord(held)?.state !== 'parked'; i++) await delay(25);
  assert.equal(queueRecord(held).state, 'parked');
  const live = readState(held);
  assert(isRecordedProcessAlive(live.providerPid, live.providerCommand));
  queued = await start('queued');
  assert.equal(queueRecord(queued).state, 'queued');
  assert(!await acquireSlot(queued));

  // Break only the fixture's transfer ledger while the supervisor retries.
  renameSync(env.FLEET_WATCH_DIR, join(cwd, 'original-watch'));
  mkdirSync(env.FLEET_WATCH_DIR);
  writeFileSync(join(env.FLEET_WATCH_DIR, 'mailbox.sqlite3'), 'broken');
  writeFileSync(join(cwd, 'exit'), 'ready');
  for (let i = 0; i < 400 && queueRecord(queued).state === 'queued'; i++) await delay(25);
  assert(['running', 'done'].includes(queueRecord(queued).state), 'supervisor refills the slot despite corrupt ledger');
  renameSync(env.FLEET_WATCH_DIR, join(cwd, 'broken-watch'));
  renameSync(join(cwd, 'original-watch'), env.FLEET_WATCH_DIR);
  assert.equal(queueRecord(held).state, 'parked');
  assert(!isRecordedProcessAlive(live.providerPid, live.providerCommand));
  writeFileSync(join(cwd, 'wake'), 'ready');
  await waitDetached(queued, { quiet: true, timeout: 10000 });
  await waitDetached(held, { quiet: true, timeout: 10000 });
  assert.equal(queueRecord(queued).state, 'done');
  assert.equal(queueRecord(held).state, 'done');
} finally {
  for (const run of [queued, held, id]) if (run && readState(run)?.status === 'running') call('stop', run);
  rmSync(cwd, { recursive: true, force: true });
}
