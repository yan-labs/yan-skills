import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'fleet-gapcheck-'));
const home = join(root, 'home');
const runs = join(root, 'runs');
const watch = join(root, 'watch');
mkdirSync(home, { recursive: true });
mkdirSync(runs, { recursive: true });
mkdirSync(watch, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));

const envBase = {
  ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: runs, FLEET_WATCH_DIR: watch,
  FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_ASK_OVERDUE_MS: '', FLEET_ASK_URGENT_OVERDUE_MS: '',
  FLEET_SLOT_RUN_ID: '', FLEET_DETACHED_RUN_ID: '', FLEET_DISPATCH_SESSION: '', FLEET_PARENT_RUN_ID: '',
};
const fleetRoot = fileURLToPath(new URL('..', import.meta.url));
const runNode = (script, args, extra = {}) =>
  spawnSync(process.execPath, [join(fleetRoot, script), ...args], { env: { ...envBase, ...extra }, encoding: 'utf8', timeout: 15000 });
const runPy = (script, args, extra = {}) =>
  spawnSync('python3', [join(fleetRoot, script), ...args], { env: { ...envBase, ...extra }, encoding: 'utf8', timeout: 15000 });
const putRun = (id, overrides = {}) => writeFileSync(join(runs, id + '.json'), JSON.stringify({
  detach: true, runId: id, taskId: id, name: id, status: 'running', pid: process.pid,
  dispatchOwner: 'grp-a', model: 'codex', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), ...overrides,
}));
const putAsk = (runId, ask) => writeFileSync(join(runs, runId + '.asks'), JSON.stringify({
  type: 'ask', runId, kind: 'decision', text: '需要拍板', ...ask,
}) + '\n', { flag: 'a' });

test('ordinary 10m and urgent 3m overdue thresholds in requests and health', async () => {
  Object.assign(process.env, envBase);
  const { isAskOverdue } = await import('../src/requests.mjs');
  const now = Date.now();
  assert.equal(isAskOverdue({ at: new Date(now - 9 * 60_000 - 59_000).toISOString() }, now), false);
  assert.equal(isAskOverdue({ at: new Date(now - 10 * 60_000).toISOString() }, now), true);
  assert.equal(isAskOverdue({ at: new Date(now - 2 * 60_000 - 59_000).toISOString(), urgent: true }, now), false);
  assert.equal(isAskOverdue({ at: new Date(now - 3 * 60_000).toISOString(), urgent: true }, now), true);
});

test('fleet wait reports already-overdue ordinary (10m) and urgent (3m) asks once and never repeats', () => {
  putRun('ord-old', { dispatchOwner: 'mgr-once' });
  putAsk('ord-old', { id: 'ask-ord-1', at: new Date(Date.now() - 11 * 60_000).toISOString() });
  putRun('urg-old', { dispatchOwner: 'mgr-once' });
  putAsk('urg-old', { id: 'ask-urg-1', urgent: true, at: new Date(Date.now() - 4 * 60_000).toISOString() });

  const wait = () => runNode('bin/agent-fleet.mjs',
    ['wait', '--owner', 'mgr-once', '--follow', '--batch-asks', '--local', '--timeout', '1s'],
    { FLEET_OWNER: 'mgr-once' });

  const r1 = wait();
  assert.equal(r1.status, 0, r1.stderr);
  const ev1 = JSON.parse(r1.stdout);
  const sigs = ev1.events.flatMap(e => e.signals || []);
  assert.deepEqual(sigs.map(s => s.id).sort(), ['ask-ord-1', 'ask-urg-1']);
  assert.ok(sigs.every(s => s.overdue === true), 'both already-overdue asks flagged');
  assert.match(r1.stderr, /【提问超时 11m】/);
  assert.match(r1.stderr, /【提问超时 4m urgent】/);

  const r2 = wait();
  assert.equal(r2.status, 1, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).event, 'timeout');
});

test('fleet wait --batch-asks does not fight ordinary overdue threshold, then alerts once after delivery', async () => {
  const owner = 'mgr-batch';
  putRun('first-job', { dispatchOwner: owner });
  putAsk('first-job', { id: 'ask-seed', at: new Date().toISOString() });
  const env = { FLEET_OWNER: owner, FLEET_ASK_OVERDUE_MS: '1200', FLEET_ASK_URGENT_OVERDUE_MS: '400' };
  const wait = (timeout = '2500ms') => runNode('bin/agent-fleet.mjs',
    ['wait', '--owner', owner, '--follow', '--batch-asks', '--interval', '1200ms', '--local', '--timeout', timeout], env);

  // First wake consumes ask-seed and starts the 1200ms batch window.
  const seed = wait('3s');
  assert.equal(seed.status, 0, seed.stderr);
  // Answer ask-seed so it never becomes overdue.
  writeFileSync(join(runs, 'first-job.inbox'), JSON.stringify({ type: 'say', askId: 'ask-seed', text: 'ok' }) + '\n');

  // New ordinary ask arrives inside the batch window.
  putRun('batched-job', { dispatchOwner: owner });
  putAsk('batched-job', { id: 'ask-b1', at: new Date().toISOString() });

  // Wait past batch window: delivered as normal pending (NOT overdue yet!).
  const delivered = wait('3s');
  assert.equal(delivered.status, 0, delivered.stderr);
  const sigDelivered = JSON.parse(delivered.stdout).events.flatMap(e => e.signals || []);
  assert.deepEqual(sigDelivered.map(s => s.id), ['ask-b1']);
  assert.ok(!sigDelivered[0].overdue, 'first delivery after --batch-asks must not immediately fire overdue');

  // Immediately after delivery (<1200ms since seen_at): must NOT fire overdue yet.
  const tooEarly = wait('150ms');
  assert.equal(tooEarly.status, 1, tooEarly.stderr);

  // After overdue threshold elapses since delivery: fires overdue ONCE!
  const overdue = wait('3s');
  assert.equal(overdue.status, 0, overdue.stderr);
  const sigOverdue = JSON.parse(overdue.stdout).events.flatMap(e => e.signals || []);
  assert.deepEqual(sigOverdue.map(s => s.id), ['ask-b1']);
  assert.equal(sigOverdue[0].overdue, true);
  assert.match(overdue.stderr, /【提问超时/);

  // Subsequent wait must NOT repeat the overdue alert.
  const after = wait('250ms');
  assert.equal(after.status, 1, after.stderr);
  assert.equal(JSON.parse(after.stdout).event, 'timeout');
});

test('patrol.mjs and fleet-watch.py --patrol each report active overdue asks once and skip answered/done', () => {
  putRun('p-live', { dispatchOwner: 'mgr-p' });
  putAsk('p-live', { id: 'p-ask-urg', urgent: true, at: new Date(Date.now() - 4 * 60_000).toISOString() });
  putAsk('p-live', { id: 'p-ask-fresh', at: new Date().toISOString() });
  putRun('p-done', { dispatchOwner: 'mgr-p', status: 'done' });
  putAsk('p-done', { id: 'p-ask-done', at: new Date(Date.now() - 30 * 60_000).toISOString() });

  // patrol.mjs --summary --json reports once
  const p1 = runNode('src/patrol.mjs', ['--summary', '--json']);
  assert.equal(p1.status, 0, p1.stderr);
  const j1 = JSON.parse(p1.stdout);
  assert.ok(j1.overdueAsks.some(a => a.id === 'p-ask-urg'));
  assert.ok(!j1.overdueAsks.some(a => a.id === 'p-ask-fresh'));
  assert.ok(!j1.overdueAsks.some(a => a.id === 'p-ask-done'));

  const p2 = runNode('src/patrol.mjs', ['--summary', '--json']);
  assert.equal(p2.status, 0, p2.stderr);
  assert.deepEqual(JSON.parse(p2.stdout).overdueAsks, []);

  // fleet-watch.py --patrol reports once
  const w1 = runPy('bin/fleet-watch.py', ['--patrol']);
  assert.equal(w1.status, 0, w1.stderr);
  const wj1 = JSON.parse(w1.stdout);
  assert.ok(wj1.overdueAsks.some(a => a.id === 'p-ask-urg'));
  assert.ok(!wj1.overdueAsks.some(a => a.id === 'p-ask-fresh'));
  assert.ok(!wj1.overdueAsks.some(a => a.id === 'p-ask-done'));

  const w2 = runPy('bin/fleet-watch.py', ['--patrol']);
  assert.equal(w2.status, 0, w2.stderr);
  assert.deepEqual(JSON.parse(w2.stdout).overdueAsks, []);
});

test('dispatch_wait_seen keeps 2-column schema compatible with old runtime writes', () => {
  const check = spawnSync('python3', ['-c', `
import runpy, sqlite3, sys
sys.path.insert(0, ${JSON.stringify(join(fleetRoot, 'src'))})
s = runpy.run_path(${JSON.stringify(join(fleetRoot, 'src/watch-store.py'))})
db = sqlite3.connect(':memory:')
db.row_factory = sqlite3.Row
db.executescript(s['SCHEMA'])
cols = [r['name'] for r in db.execute('PRAGMA table_info(dispatch_wait_seen)')]
assert cols == ['scope', 'event'], cols
db.execute('INSERT INTO dispatch_wait_seen VALUES (?,?)', ('sc', 'ask:r1:a1'))
s['dispatch_wait_cursor'].__globals__['millis'] = lambda: 700000
out = s['dispatch_wait_cursor'](db, 'sc', 0, ['ask:r1:a1'], preview=True, askMeta={'ask:r1:a1': {'at': 0, 'threshold': 600000, 'urgent': False}})
assert out == ['ask-overdue:r1:a1'], out
`], { env: envBase, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('fleet-handoff-check.mjs --stale flags missing paths/links and closed tasks with zero false positives', () => {
  // Seed one closed task (accepted), one archived task, and one still-open task.
  putRun('task-20261230-done-task-11111111', { taskId: 'task-20261230-done-task-11111111', name: 'done-task', status: 'done' });
  putRun('task-20261230-arch-task-22222222', { taskId: 'task-20261230-arch-task-22222222', name: 'arch-task', status: 'stopped' });
  putRun('task-20261230-live-task-33333333', { taskId: 'task-20261230-live-task-33333333', name: 'live-task', status: 'running' });
  for (const [task, flag] of [['task-20261230-done-task-11111111', ['--accepted']], ['task-20261230-arch-task-22222222', ['--archived', 'paused']]]) {
    const res = runNode('bin/agent-fleet.mjs', ['close', task, ...flag, '--local'], { FLEET_OWNER: 'grp-a' });
    assert.equal(res.status, 0, res.stderr);
  }

  const docs = join(root, 'docs');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'real.md'), '# ok\n');
  mkdirSync(join(home, 'real-dir'), { recursive: true });
  const existTmp = join(root, 'exist-file');
  writeFileSync(existTmp, 'ok');

  const dirty = join(docs, 'dirty.md');
  writeFileSync(dirty, [
    '# 目录',
    '- 有效链接 [real](real.md) 和外链 [web](https://example.com)',
    '- 失效链接 [gone](missing.md)',
    '- 有效波浪 `~/real-dir` 和远端 ubuntu `~/ops/remote.sh`',
    '- 失效波浪 `~/no-such-file-xyz`',
    `- 有效绝对 \`${existTmp}\`、通配 \`/tmp/no-match-*\`、远端 \`/opt/remote/bin\``,
    '- 失效绝对 `/tmp/gapcheck-definitely-missing-9999`',
    '- 在跑：done-task、live-task',
    '- 误报防护：done-task.md、工作树 done-task、独审 done-task 已签、已签（done-task）',
    '- **待续**：arch-task',
    '- **停下**：done-task',
  ].join('\n'));

  const resDirty = runNode('bin/fleet-handoff-check.mjs', ['--stale', dirty]);
  assert.equal(resDirty.status, 1, resDirty.stdout + resDirty.stderr);
  const lines = resDirty.stdout.trim().split('\n');
  assert.equal(lines.length, 4, 'exact 4 true findings, 0 false positives:\n' + resDirty.stdout);
  assert.match(resDirty.stdout, /相对链接不存在｜missing\.md/);
  assert.match(resDirty.stdout, /路径不存在｜~\/no-such-file-xyz/);
  assert.match(resDirty.stdout, /路径不存在｜\/tmp\/gapcheck-definitely-missing-9999/);
  assert.match(resDirty.stdout, /单已结单\(accepted\)｜done-task/);

  const clean = join(docs, 'clean.md');
  writeFileSync(clean, '- [ok](real.md) `~/real-dir` live-task\n**待续**：arch-task\n');
  const resClean = runNode('bin/fleet-handoff-check.mjs', ['--stale', clean]);
  assert.equal(resClean.status, 0, resClean.stdout + resClean.stderr);
  assert.match(resClean.stdout, /无过期指向/);
});
