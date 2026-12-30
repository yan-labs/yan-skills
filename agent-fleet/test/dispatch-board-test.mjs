import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'fleet-board-'));
const runs = join(root, 'runs');
const watch = join(root, 'watch');
const home = join(root, 'home');
for (const directory of [runs, home]) mkdirSync(directory);
const env = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: runs, FLEET_WATCH_DIR: watch,
  FLEET_MACHINE: 'mini', FLEET_OWNER: 'operator', FLEET_SLOT_RUN_ID: '', FLEET_DETACHED_RUN_ID: '', FLEET_PARENT_RUN_ID: '' };
const fleet = fileURLToPath(new URL('../bin/fleet', import.meta.url));
const go = fileURLToPath(new URL('../bin/fleet-go', import.meta.url));
const store = fileURLToPath(new URL('../src/watch-store.py', import.meta.url));
const iso = (minutes = 0) => new Date(Date.now() - minutes * 60000).toISOString();

function put(id, data = {}) {
  writeFileSync(join(runs, id + '.json'), JSON.stringify({ runId: id, detach: true, status: 'running',
    name: id + ' fixture', startedAt: iso(60), model: 'fixture', reportPath: '/reports/fixture.md', ...data }));
}

function question(runId, id, minutes = 0) {
  const ask = { runId, id, at: iso(minutes), kind: 'resource', text: 'fixture question' };
  writeFileSync(join(runs, runId + '.asks'), JSON.stringify(ask) + '\n', { flag: 'a' });
  return ask;
}

function command(args, actor = 'operator', { binary = fleet, ...options } = {}) {
  return spawnSync(binary, args, { cwd: home, env: { ...env, FLEET_OWNER: actor }, encoding: 'utf8', timeout: 12000, ...options });
}

function json(args, actor) {
  const output = command(args, actor);
  assert.equal(output.status, 0, output.stderr || output.stdout);
  return JSON.parse(output.stdout);
}

function asyncCommand(args, actor = 'operator', onReady = () => {}, { binary = fleet, ...options } = {}) {
  const child = spawn(binary, args, { cwd: home, env: { ...env, FLEET_OWNER: actor }, ...options });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', part => { stdout += part; });
  child.stderr.on('data', part => { stderr += part; if (stderr.includes('正在监听')) onReady(); });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', status => resolve({status, stdout, stderr}));
  });
}

function attach(args, actor = 'operator') {
  let ready;
  const listening = new Promise(resolve => { ready = resolve; });
  const output = asyncCommand(['wait', ...args, '--timeout=5'], actor, ready);
  return { ready: Promise.race([listening, output.then(value => {
    throw new Error('listener exited before ready: ' + value.stderr);
  })]), output };
}

function db(sql) {
  const result = spawnSync('python3', ['-c', 'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.executescript(sys.argv[2]); db.commit()',
    join(watch, 'mailbox.sqlite3'), sql], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

try {
  put('legacy', { watchLine: 'nextspace-main', dispatchSession: 'operator' });
  put('unknown');
  put('terminal', { status: 'done', line: 'nextspace-main', dispatchOwner: 'elsewhere', finishedAt: iso(42) });
  put('untouched', { status: 'failed', dispatchOwner: 'elsewhere', finishedAt: iso(35) });
  question('legacy', 'question-1', 20);
  question('terminal', 'question-2', 45);
  question('terminal', 'question-delivered', 44);
  mkdirSync(join(runs, 'deferred-mail'));
  const mailId = 'a'.repeat(64);
  writeFileSync(join(runs, 'deferred-mail', mailId + '.json'), JSON.stringify({
    id: mailId, runId: 'terminal', askId: 'question-delivered', at: iso(10), text: 'answered', auth: [], actions: [],
  }));
  json(['asks', '--backfill-lines']);
  assert.equal(JSON.parse(readFileSync(join(runs, 'legacy.line.json'))).line, 'nextspace-main');
  const archive = join(root, 'runs-archive-2026-12-10');
  mkdirSync(archive);
  for (const [id, owner] of [['archive-unowned', undefined], ['archive-owned', 'elsewhere']]) {
    writeFileSync(join(archive, id + '.json'), JSON.stringify({ runId: id, detach: true, status: 'done',
      dispatchOwner: owner, name: id, startedAt: iso(120), finishedAt: iso(100) }));
  }
  const all = json(['ls', '--json']);
  const archived = json(['ls', '--all', '--json']).filter(row => row.historical);
  assert.deepEqual(archived.map(row => row.id).sort(), ['archive-owned', 'archive-unowned']);
  assert.ok(archived.every(row => row.disposition === 'archived' && row.endedAt && !row.overdue && !row.stale));
  assert.ok(!command(['wake', '--dry-run']).stdout.includes('archive-owned'));
  assert.notEqual(command(['claim', 'archive-unowned']).status, 0);

  assert.equal(all.length, 4);
  assert.equal(all[0].id, 'terminal');
  assert.equal(all[0].endedAt, null);
  assert.equal(all[0].disposition, 'awaiting-acceptance');
  assert.ok(all[0].durationMs > 59 * 60000);
  assert.equal(all[0].lastAsk.replied, true);
  assert.equal(json(['ls', '--owner', 'operator', '--disposition', 'awaiting-reply', '--json'])[0].id, 'legacy');
  assert.deepEqual(json(['asks', '--pending', '--line=nextspace-main', '--older-than=15m', '--json']).map(ask => ask.id), ['question-1']);
  assert.deepEqual(json(['asks', '--pending', '--json']).map(ask => ask.id), ['question-1']);
  assert.notEqual(command(['close', 'terminal', '--accepted']).status, 0);
  assert.notEqual(command(['asks', 'close', 'terminal', 'question-2', '--reason', 'wrong actor']).status, 0);
  assert.equal(json(['asks', 'close', 'terminal', 'question-2', '--reason', 'resolved externally'], 'elsewhere').reason, 'resolved externally');
  assert.match(readFileSync(join(runs, 'terminal.asks'), 'utf8'), /question-2/);
  json(['close', 'terminal', '--accepted'], 'elsewhere');
  const ended = json(['ls', '--disposition', 'accepted', '--json'])[0];
  assert.ok(ended.endedAt);
  assert.equal(json(['ls', '--disposition', 'accepted', '--json'])[0].durationMs, ended.durationMs);
  assert.notEqual(command(['archive-runs', '--run', 'term', '--dry-run']).status, 0);
  json(['archive-runs', '--run', 'terminal', '--json']);
  assert.ok(!existsSync(join(runs, 'terminal.json')) && existsSync(join(runs, 'untouched.json')));
  assert.equal(json(['ls', '--disposition', 'accepted', '--json'])[0].id, 'terminal');
  assert.deepEqual(json(['claim', '--unknown']).updated, ['unknown']);

  const wake = json(['wake', '--owner', 'elsewhere']);
  assert.equal(wake.queued, true);
  assert.notEqual(command(['claim', 'untouched', '--takeover', 'handoff']).status, 0);
  db("UPDATE dispatch_notices SET at=at-660000; UPDATE dispatch_presence SET at=at-2400000 WHERE owner='elsewhere';");
  json(['heartbeat'], 'elsewhere');
  assert.notEqual(command(['claim', 'untouched', '--takeover', 'handoff']).status, 0);
  db("UPDATE dispatch_presence SET at=at-2400000 WHERE owner='elsewhere';");
  const passiveMonitor = command(['watch', 'dispatch-mail', '--owner', 'elsewhere', '--once'], 'elsewhere');
  assert.equal(passiveMonitor.status, 0, passiveMonitor.stderr);
  assert.match(passiveMonitor.stdout, /dispatch-reminder/);
  assert.deepEqual(json(['ls', '--disposition', 'pending-claim', '--json']).map(row => row.id), ['untouched']);
  const race = await Promise.all(['worker-a', 'worker-b'].map(actor => asyncCommand(['claim', 'untouched', '--reason', 'handoff'], actor)));
  assert.deepEqual(race.map(result => result.status).sort(), [0, 1]);
  const acquired = json(['ls', '--json']).find(row => row.id === 'untouched');
  assert.match(acquired.owner, /^worker-[ab]$/);
  assert.equal(acquired.ownership.original, 'elsewhere');
  assert.equal(acquired.ownership.reason, 'handoff');

  const realId = '2026-12-16T13-34-17-554Z-detach-abcdef12';
  put(realId, { status: 'done', finishedAt: iso(120), dispatchOwner: 'operator', dispatchBoardTracked: true });
  json(['archive-runs', '--job-hours', '999', '--run-hours', '1', '--json']);
  assert.ok(existsSync(join(runs, realId + '.json')), 'periodic archival must keep an unaccepted tracked run');
  assert.notEqual(command(['archive-runs', '--run', realId, '--dry-run']).status, 0);
  json(['close', realId, '--accepted']);
  const precise = spawnSync('/bin/sh', ['-c', `"${fleet}" archive-runs --run=${realId} --json; exit $?`], {
    cwd: home, env, encoding: 'utf8', timeout: 12000,
  });
  assert.equal(precise.status, 0, precise.stderr);
  assert.equal(JSON.parse(precise.stdout).moved.runs, 1);
  assert.ok(!existsSync(join(runs, realId + '.json')));
  assert.ok(json(['ls', '--disposition', 'accepted', '--json']).some(row => row.id === realId));

  put('resuming', { line: 'nextspace-main', dispatchOwner: 'operator' });
  question('resuming', 'pending-receipt', 45);
  question('resuming', 'expired-receipt', 50);
  question('legacy', 'older-unanswered', 44);
  const mailBase = join(runs, 'deferred-mail', 'b'.repeat(64));
  for (const [base, askId] of [[mailBase, 'pending-receipt'], [join(runs, 'deferred-mail', 'c'.repeat(64)), 'expired-receipt']]) {
    writeFileSync(base + '.json', JSON.stringify({ id: base.slice(-64), runId: 'resuming', askId, at: iso(10), text: 'reply', auth: [], actions: [] }));
  }
  writeFileSync(join(runs, 'resuming.asks-expired'), JSON.stringify({ id: 'expired-receipt', status: 'expired' }) + '\n');
  assert.deepEqual(json(['asks', '--pending', '--json']).filter(row => row.runId === 'resuming').map(row => [row.id, row.status]),
    [['pending-receipt', 'awaiting-resume']]);
  put('resuming', { line: 'resume-only', dispatchOwner: 'operator' });
  assert.equal(JSON.parse(command(['wait', '--line', 'resume-only', '--timeout=200ms']).stdout).event, 'timeout');
  for (const args of [[], ['--line', 'nextspace-main'], ['--line', 'unknown'], ['--line', 'other-line']]) {
    // status reconciles orphaned fixture processes after printing the alert.
    put('legacy', { watchLine: 'nextspace-main', dispatchSession: 'operator' });
    put('resuming', { line: 'nextspace-main', dispatchOwner: 'operator' });
    const out = spawnSync(go, ['status', ...args], { cwd: home, encoding: 'utf8', timeout: 12000, env: { ...env, FLEET_LINE: '' } });
    assert.equal(out.status, 0, out.stderr);
    const top = out.stdout.split('\n')[0];
    assert.match(top, !args.length || args[1] === 'nextspace-main'
      ? /⚠ 超过 30 分钟｜(?:全部业务线|业务线 nextspace-main)｜未答提问 2 条/
      : /业务线 (?:unknown|other-line)｜未答提问 0 条/);
  }
  put('resuming', { line: 'nextspace-main', dispatchOwner: 'operator' });
  symlinkSync('resuming', mailBase + '.claim');
  symlinkSync('resuming', mailBase + '.ack');
  assert.ok(!json(['asks', '--pending', '--json']).some(row => row.runId === 'resuming'), 'an acknowledgment clears the pending reply even before an inbox scan');
  writeFileSync(join(runs, 'resuming.inbox'), JSON.stringify({ type: 'say', askId: 'pending-receipt' }) + '\n');
  assert.ok(!json(['asks', '--pending', '--json']).some(row => row.runId === 'resuming'));

  const alertSource = join(home, '.agent-fleet', 'alerts');
  mkdirSync(alertSource, { recursive: true });
  writeFileSync(join(alertSource, 'triage-state.json'), JSON.stringify({ dispatches: [
    { kind: 'task', runId: 'legacy-triage' }, { kind: 'forward', runId: 'untouched' },
  ] }));
  put('legacy-triage', { status: 'failed', finishedAt: iso(1), line: 'alerts' });
  put('auto-blocked', { status: 'blocked', dispatchOwner: 'auto', finishedAt: iso(1) });
  put('auto-ask', { dispatchOwner: 'auto', line: 'nextspace-main' });
  put('auto-recent', { dispatchOwner: 'auto' });
  question('auto-ask', 'auto-overdue', 31);
  question('auto-recent', 'auto-fresh', 5);
  const free = json(['ls', '--disposition', 'pending-claim', '--json']);
  assert.deepEqual(free.map(row => row.id).sort(), ['auto-ask', 'auto-blocked', 'legacy-triage']);
  assert.ok(free.every(row => row.owner === 'auto' && !row.endedAt && row.overdue));
  assert.ok(json(['ls', '--json']).slice(0, 3).every(row => row.disposition === 'pending-claim'));
  assert.notEqual(command(['claim', 'auto-recent']).status, 0);
  assert.ok(json(['asks', '--pending', '--line', 'nextspace-main', '--json']).some(row => row.id === 'auto-overdue'));
  const autoRace = await Promise.all(['worker-a', 'worker-b'].map(actor => asyncCommand(['claim', 'legacy-triage'], actor)));
  assert.deepEqual(autoRace.map(result => result.status).sort(), [0, 1]);
  const triaged = json(['ls', '--json']).find(row => row.id === 'legacy-triage');
  assert.equal(triaged.ownership.original, 'auto');
  assert.ok(triaged.ownership.at && triaged.ownership.reason && !triaged.endedAt);
  assert.equal(triaged.disposition, 'awaiting-acceptance');
  json(['close', triaged.id, '--accepted'], triaged.owner);
  assert.ok(json(['ls', '--disposition', 'accepted', '--json']).some(row => row.id === triaged.id && row.endedAt));

  // Break the reader while a batch larger than the pipe buffer is being written.
  // Neither the terminal record nor the ask may be consumed by the failed writer.
  const retryArgs = ['wait', '--owner', 'retry-owner', '--follow', '--timeout', '8s'];
  put('retry-end', { dispatchOwner: 'retry-owner', status: 'done', finishedAt: iso() });
  put('retry-ask', { dispatchOwner: 'retry-owner' });
  writeFileSync(join(runs, 'retry-ask.asks'), JSON.stringify({
    runId: 'retry-ask', id: 'retry-question', at: iso(), kind: 'resource', text: 'x'.repeat(1024 * 1024),
  }) + '\n');
  const broken = spawn(fleet, retryArgs, { cwd: home, env: { ...env, FLEET_OWNER: 'retry-owner' } });
  broken.stderr.resume();
  broken.stdout.once('data', () => broken.stdout.destroy());
  assert.notEqual(await new Promise(resolve => broken.on('close', resolve)), 0);
  const retry = await asyncCommand(retryArgs, 'retry-owner');
  assert.equal(retry.status, 0, retry.stderr.slice(0, 200));
  assert.deepEqual(JSON.parse(retry.stdout).events.map(e => e.runId), ['retry-ask', 'retry-end']);

  const idleArgs = ['wait', '--owner', 'idle-owner', '--follow', '--timeout', '45s'];
  const idle = spawn(fleet, idleArgs, { cwd: home, env: { ...env, FLEET_OWNER: 'idle-owner' } });
  let diagnostic = '';
  const idleClosed = new Promise(resolve => idle.once('close', resolve));
  const readerGone = new Promise(resolve => idle.stdout.once('close', resolve));
  idle.stderr.on('data', chunk => {
    diagnostic += chunk;
    if (diagnostic.includes('正在监听')) idle.stdout.destroy();
  });
  await readerGone;
  const live = attach(['--owner', 'idle-owner', '--follow'], 'idle-owner');
  await live.ready;
  put('live-end', { dispatchOwner: 'idle-owner', status: 'done', finishedAt: iso() });
  assert.equal(JSON.parse((await live.output).stdout).runId, 'live-end');
  assert.notEqual(await idleClosed, 0);
  assert.match(diagnostic, /监听输出已断开|EPIPE/);

  const twins = [1, 2].map(() => attach(['--owner', 'twins', '--follow'], 'twins'));
  await Promise.all(twins.map(listener => listener.ready));
  put('shared-end', { dispatchOwner: 'twins', status: 'done', finishedAt: iso() });
  for (const listener of twins) assert.equal(JSON.parse((await listener.output).stdout).runId, 'shared-end');
  const afterTwins = await asyncCommand(['wait', '--owner', 'twins', '--follow', '--interval=0', '--timeout=200ms'], 'twins');
  assert.equal(JSON.parse(afterTwins.stdout).event, 'timeout');

  const first = attach(['--owner=observer', '--follow'], 'observer');
  await first.ready;
  put('first', { dispatchOwner: 'observer', status: 'done', finishedAt: iso() });
  const firstResult = await first.output;
  assert.equal(firstResult.status, 0, firstResult.stderr);
  const firstEvent = JSON.parse(firstResult.stdout);
  assert.deepEqual(firstEvent.events.map(event => event.runId), ['first']);
  assert.match(firstEvent.rehang, /--owner observer --follow/);
  const second = attach(['--owner', 'observer', '--follow'], 'observer');
  await second.ready;
  put('second', { dispatchOwner: 'observer', status: 'done', finishedAt: iso() });
  put('third', { dispatchOwner: 'observer', status: 'failed', finishedAt: iso() });
  const secondResult = await second.output;
  assert.equal(secondResult.status, 0, secondResult.stderr);
  assert.deepEqual(JSON.parse(secondResult.stdout).events.map(event => event.runId).sort(), ['second', 'third']);

  const lane = attach(['--line', 'later-line']);
  await lane.ready;
  put('new-lane', { line: 'later-line', dispatchOwner: 'elsewhere' });
  question('new-lane', 'new-ask');
  const laneResult = await lane.output;
  assert.equal(laneResult.status, 0, laneResult.stderr);
  assert.equal(JSON.parse(laneResult.stdout).events[0].signals[0].id, 'new-ask');

  put('notify', { line: 'later-line', status: 'done', finishedAt: iso() });
  db("UPDATE dispatch_wakes SET at=at-540000 WHERE scope LIKE '%later-line%'");
  const timed = await asyncCommand(['wait', '--line', 'later-line', '--timeout', '200ms']);
  assert.equal(JSON.parse(timed.stdout).event, 'timeout');
  db("UPDATE dispatch_wakes SET at=at-61000 WHERE scope LIKE '%later-line%'");
  assert.equal(json(['wait', '--line', 'later-line', '--timeout', '2s']).runId, 'notify');
  put('terminal-with-ask', { line: 'later-line', status: 'done', finishedAt: iso() });
  for (let i = 0; i < 5; i++) question('new-lane', 'burst-' + i);
  question('terminal-with-ask', 'terminal-question');
  const burst = await asyncCommand(['wait', '--line', 'later-line', '--timeout', '3s']);
  const burstEvents = JSON.parse(burst.stdout).events;
  assert.deepEqual(burstEvents.map(e => e.event), ['pending', 'terminal']);
  assert.equal(burstEvents[1].signals[0].id, 'terminal-question');
  assert.deepEqual(burstEvents[0].signals.map(s => s.id).sort(), Array.from({length: 5}, (_, i) => 'burst-' + i));
  for (const id of ['prod-web', 'api-deploy', 'rollback-db', 'broken']) {
    put(id, { line: 'later-line', status: id === 'broken' ? 'crashed' : 'done', finishedAt: iso() });
    assert.equal(json(['wait', '--line', 'later-line', '--timeout', '3s']).runId, id);
  }
  const replay = await asyncCommand(['wait', '--line', 'later-line', '--interval', '0', '--timeout', '200ms']);
  assert.deepEqual(JSON.parse(replay.stdout).events, []);

  process.env.FLEET_WATCH_DIR = watch;
  process.env.AGENT_FLEET_RUNS_DIR = runs;
  const { publishDispatchEvent } = await import('../src/dispatch-notice.mjs');
  const eventRun = { runId: 'notice-only', status: 'done', dispatchOwner: 'hook-owner', finishedAt: iso() };
  publishDispatchEvent(eventRun, 'ask', { id: 'mail-ask', kind: 'resource', text: 'fixture question' });
  publishDispatchEvent(eventRun, 'terminal');
  publishDispatchEvent(eventRun, 'terminal'); // same event is durable once
  publishDispatchEvent({ ...eventRun, runId: 'astra-refusal', status: 'failed',
    failureSignal: { code: 'refusal', codexErrorCode: 'cyberPolicy' } }, 'terminal');
  const mailbox = command(['watch', 'dispatch-mail', '--owner', 'hook-owner', '--once']);
  assert.equal(mailbox.status, 0, mailbox.stdout + mailbox.stderr);
  const notices = mailbox.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(notices.length, 3);
  assert.ok(notices.some(row => row.summary.includes('mail-ask')));
  assert.ok(notices.some(row => row.summary.includes('做完待验收')));
  assert.ok(notices.some(row => row.summary.includes('Codex 拒绝（cyberPolicy）') &&
    row.summary.includes('运行编号 astra-refusal')));
  const ack = spawnSync('python3', [store, '--serve'], { env, encoding: 'utf8',
    input: JSON.stringify(['ack', { event_id: notices[0].id, session: 'hook-owner', seat: null }]) });
  assert.equal(ack.status, 0, ack.stdout + ack.stderr);
  assert.equal(command(['watch', 'dispatch-mail', '--owner', 'hook-owner', '--once']).stdout.trim().split('\n').length, 2);

  const claudeEnv = join(root, 'claude-env');
  const startup = command(['watch', 'dispatch-hook'], 'hook-owner', {
    env: { ...env, CLAUDE_ENV_FILE: claudeEnv },
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'hook-owner' }),
  });
  assert.equal(startup.status, 0, startup.stderr);
  assert.match(readFileSync(claudeEnv, 'utf8'), /export FLEET_DISPATCH_SESSION=hook-owner/);
  const appMail = command(['watch', 'dispatch-mail', '--once'], 'hook-owner', {
    env: { ...env, FLEET_OWNER: '', FLEET_DISPATCH_SESSION: '', CLAUDE_CODE_SESSION_ID: 'hook-owner' },
  });
  assert.equal(appMail.status, 0, appMail.stderr || appMail.stdout);
  assert.match(appMail.stdout, /dispatch-event/);

  put('hook-live', { dispatchOwner: 'hook-owner' });
  const hook = command(['watch', 'dispatch-hook'], 'hook-owner', { input: JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: 'hook-owner', tool_name: 'Bash', tool_input: { command: 'fleet-go new example --no-wait' },
  }) });
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /fleet wait --owner hook-owner --follow/);
  const stop = (actor, extra = {}) => command(['watch', 'dispatch-hook'], actor, { input: JSON.stringify({
    hook_event_name: 'Stop', session_id: actor, ...extra,
  }) });
  assert.equal(JSON.parse(stop('hook-owner').stdout).decision, 'block');
  assert.equal(stop('hook-owner', { background_tasks: [{ command: 'fleet-go new example' }] }).stdout, '');
  assert.equal(JSON.parse(stop('hook-owner', { background_tasks: [{ command: 'fleet-go new example --no-wait' }] }).stdout).decision, 'block');
  put('blocking-new', { dispatchOwner: 'blocking-owner' });
  const detach = new URL('../src/detach.mjs', import.meta.url).href;
  const blocking = spawn(process.execPath, ['--input-type=module', '-e',
    `import { finishLaunchWait } from ${JSON.stringify(detach)}; process.exitCode = await finishLaunchWait('blocking-new', { wakeOnAsk: true });`],
  { cwd: home, env: { ...env, FLEET_OWNER: 'blocking-owner' }, stdio: 'ignore' });
  const released = new Promise(resolve => blocking.once('close', resolve));
  try {
    let listening = false;
    for (let i = 0; i < 20 && !listening; i++) {
      listening = json(['listening', '--owner', 'blocking-owner']).listening;
      if (!listening) await delay(50);
    }
    assert.equal(listening, true);
    assert.equal(stop('blocking-owner').stdout, '');
    question('blocking-new', 'release-default-launch');
    assert.equal(await released, 0);
    assert.equal(json(['listening', '--owner', 'blocking-owner']).listening, false);
    put('blocking-new', { dispatchOwner: 'blocking-owner', status: 'done', finishedAt: iso() });
    assert.equal(stop('blocking-owner').stdout, '', 'the hook must allow sessions to finish an acceptance-only turn');
  } finally {
    if (blocking.exitCode === null) blocking.kill();
  }
  const hooked = attach(['--owner', 'hook-owner', '--follow'], 'hook-owner');
  await hooked.ready;
  const skip = command(['watch', 'dispatch-hook'], 'hook-owner', { input: JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: 'hook-owner', tool_name: 'Bash', tool_input: { command: 'fleet say hook-live hi' },
  }) });
  assert.equal(skip.stdout, '');
  question('hook-live', 'release-hook');
  assert.equal((await hooked.output).status, 0);
  const mockBin = join(root, 'bin');
  mkdirSync(mockBin);
  const mockFleet = join(mockBin, 'fleet');
  writeFileSync(mockFleet, `#!${process.execPath}
const { writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'status') { console.log('[]'); process.exit(0); }
if (args[0] !== 'code') process.exit(0);
const name = args[args.indexOf('--name') + 1];
const runId = name + '-fixture';
const folder = process.env.AGENT_FLEET_RUNS_DIR;
const start = new Date().toISOString();
const record = {runId, detach:true, name, dispatchOwner:process.env.FLEET_OWNER, line:process.env.FLEET_LINE, startedAt:start, status:'running'};
const done = () => writeFileSync(join(folder, runId + '.json'), JSON.stringify({...record, status:'done', finishedAt:new Date().toISOString()}));
if (name === 'batch-second') {
  const prior = require(join(folder, 'batch-first-fixture.json'));
  if (prior.status !== 'done') process.exit(23);
  done();
} else {
  writeFileSync(join(folder, runId + '.json'), JSON.stringify(record));
  writeFileSync(join(folder, runId + '.asks'), JSON.stringify({runId, id:'batch-ask', kind:'resource', text:'fixture', at:start}) + '\\n');
  let attempts = 0;
  const timer = setInterval(() => {
    if (existsSync(join(folder, 'release-batch')) || ++attempts >= 160) { clearInterval(timer); done(); }
  }, 50);
}
`);
  chmodSync(mockFleet, 0o755);
  const body = join(root, 'body.md');
  const manifest = join(root, 'batch.json');
  writeFileSync(body, '只读测试夹具。\n');
  const options = ['--on', 'local', '--local-reason', 'fixture', '--auth', 'review',
    '--action', '只读', '--to', 'gpt', '--goal', 'test fixture', '--body', body, '--line', 'dispatch-batch', '--no-lint'];
  writeFileSync(manifest, JSON.stringify([['batch-first', ...options], ['batch-second', ...options, '--after', 'batch-first']]));
  const batch = spawn(go, ['new', '--batch', manifest], { cwd: home,
    env: { ...env, FLEET_OWNER: 'batch-owner', FLEET_GO_NO_EXEC: '1', PATH: mockBin + ':' + env.PATH } });
  let output = '';
  let errors = '';
  batch.stdout.on('data', part => { output += part; });
  batch.stderr.on('data', part => { errors += part; });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { batch.kill(); reject(new Error('batch runtime timed out: ' + errors)); }, 18000);
    batch.on('error', reject);
    batch.on('close', code => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exit, 0, output + errors);
  assert.match(output, /"event":"pending"/);
  assert.ok(!existsSync(join(runs, 'batch-second-fixture.json')), 'an ask must not release batch dependencies');
  writeFileSync(join(runs, 'release-batch'), '');
  const batchDone = await asyncCommand(['wait', '--owner', 'batch-owner', '--follow', '--interval', '1s', '--timeout', '8s'], 'batch-owner');
  assert.equal(batchDone.status, 0, batchDone.stderr);
  assert.equal(JSON.parse(batchDone.stdout).event, 'terminal');
  for (let i = 0; i < 80 && !existsSync(join(runs, 'batch-second-fixture.json')); i++) await delay(50);
  assert.ok(existsSync(join(runs, 'batch-second-fixture.json')), 'the next batch task starts after execution finishes');
  await delay(50);
  const machineHomes = [join(root, 'laptop'), join(root, 'mini')];
  const sha = '1'.repeat(40);
  const installed = machineHomes.map(machineHome => {
    const state = join(machineHome, '.agent-fleet');
    mkdirSync(join(state, 'runs'), { recursive: true });
    const release = join(state, 'runtime', sha.slice(0, 12));
    const pkg = join(release, 'agent-fleet');
    for (const directory of ['bin', 'src', 'hooks', 'shims']) {
      cpSync(fileURLToPath(new URL('../' + directory, import.meta.url)), join(pkg, directory),
        { recursive: true, verbatimSymlinks: true });
    }
    for (const file of ['package.json', 'models.config.json']) {
      cpSync(fileURLToPath(new URL('../' + file, import.meta.url)), join(pkg, file));
    }
    writeFileSync(join(release, '.fleet-release'), sha + '\n');
    return join(pkg, 'bin', 'fleet');
  });
  const fakeMM = join(root, 'with-mini');
  writeFileSync(fakeMM, '#!/bin/sh\nexport HOME="$FIXTURE_MINI_HOME"\nexec /bin/sh -c "$1"\n', { mode: 0o700 });
  const crossEnv = { ...env, HOME: machineHomes[0], FLEET_MACHINE: 'laptop', FLEET_OWNER: 'two-machines',
    AGENT_FLEET_RUNS_DIR: '', FLEET_WATCH_DIR: '', FLEET_MINI_BIN: installed[1], FLEET_MINI_MM: fakeMM,
    FLEET_MINI_SSH_MUX: '0', FIXTURE_MINI_HOME: machineHomes[1] };
  const cross = (args, options = {}) => command(args, 'two-machines', { binary: installed[0], env: crossEnv, ...options });
  const pairState = (machine, status) => {
    const id = machine ? 'remote-fixture' : 'local-fixture';
    writeFileSync(join(machineHomes[machine], '.agent-fleet', 'runs', id + '.json'), JSON.stringify({
      runId: id, name: id, detach: true, line: 'cross-fleet', dispatchOwner: 'two-machines',
      status, startedAt: iso(), ...(status === 'done' ? { finishedAt: iso() } : {}),
    }));
  };
  pairState(0, 'running');
  pairState(1, 'running');
  const pairList = cross(['ls', '--line', 'cross-fleet', '--json']);
  assert.equal(pairList.status, 0, pairList.stderr);
  assert.deepEqual(JSON.parse(pairList.stdout).map(row => row.id).sort(), ['local-fixture', 'remote-fixture']);
  crossEnv.FLEET_LOCAL_HOME = machineHomes[0];
  crossEnv.FLEET_MINI_HOME = machineHomes[1];
  writeFileSync(join(machineHomes[1], 'handoff.md'), `## 排期表
|事项|还缺什么|谁在补|排到几点|因为什么|什么情况作废|占哪台机器|
|网页|审查|remote-fixture|||||
`);
  const pairWait = spawn(installed[0], ['wait', '--owner', 'two-machines', '--follow', '--anchor', join(machineHomes[0], 'handoff.md'), '--timeout=6s'], {
    cwd: home, env: crossEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let pairOut = '';
  let pairErr = '';
  pairWait.stdout.on('data', part => { pairOut += part; });
  pairWait.stderr.on('data', part => {
    if (!pairErr.includes('正在监听') && (pairErr + part).includes('正在监听')) {
      pairState(0, 'done');
      pairState(1, 'done');
    }
    pairErr += part;
  });
  const pairExit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pairWait.kill(); reject(new Error('cross-device listener timed out')); }, 12000);
    pairWait.once('error', reject);
    pairWait.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(pairExit, 0, pairErr);
  assert.deepEqual(JSON.parse(pairOut).events.map(event => event.runId).sort(), ['local-fixture', 'remote-fixture']);
  assert.match(pairErr, /等这张单的事：网页/);
  const dry = cross(['archive-runs', '--run=local-fixture', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).moved.runs, 1);
  for (const id of ['local-fixture', 'remote-fixture']) {
    const closed = cross(['close', id, '--accepted']);
    assert.equal(closed.status, 0, closed.stderr);
  }
  assert.equal(JSON.parse(cross(['ls', '--disposition', 'accepted', '--json']).stdout).length, 2);
  const expired = cross(['wait', '--line', 'empty-line', '--timeout=200ms']);
  assert.equal(expired.status, 1, expired.stderr);
  assert.equal(JSON.parse(expired.stdout).event, 'timeout');
  const transport = join(root, 'transport');
  writeFileSync(transport, '#!/bin/sh\nexec /bin/sleep 14\n', { mode: 0o700 });
  const transportEnv = { ...crossEnv, FLEET_MINI_MM: transport };
  const crossWait = (args, fixtureEnv = transportEnv, onReady) => asyncCommand(
    ['wait', ...args], 'two-machines', onReady, { binary: installed[0], env: fixtureEnv });
  const pairRun = (machine, id, line, status) => writeFileSync(join(machineHomes[machine], '.agent-fleet', 'runs', id + '.json'), JSON.stringify({
    runId: id, name: id, detach: true, dispatchOwner: 'two-machines', line, status, startedAt: iso(),
    ...(status === 'done' ? { finishedAt: iso() } : {}),
  }));
  const follow = ['--owner', 'two-machines', '--follow', '--timeout=1s'];
  pairRun(0, 'ordinary', 'cross-fleet', 'done');
  assert.equal(JSON.parse((await crossWait(follow, crossEnv)).stdout).event, 'timeout');
  pairRun(1, 'deploy-site', 'cross-fleet', 'done');
  const urgent = await crossWait(follow, crossEnv);
  assert.deepEqual(JSON.parse(urgent.stdout).events.map(e => e.runId).sort(), ['deploy-site', 'ordinary']);
  assert.equal(JSON.parse((await crossWait(follow, crossEnv)).stdout).event, 'timeout');
  pairRun(0, 'local-timeout', 'timeout-line', 'done');
  const partial = await crossWait(['--line', 'timeout-line', '--timeout=20s']);
  assert.equal(partial.status, 0, partial.stderr);
  assert.deepEqual(JSON.parse(partial.stdout).events.map(row => row.runId), ['local-timeout']);
  assert.match(JSON.parse(partial.stdout).errors[0], /Mini.*超时/);
  const repeat = await crossWait(['--line', 'timeout-line', '--timeout=200ms'], crossEnv);
  assert.equal(JSON.parse(repeat.stdout).event, 'timeout');

  const marker = join(root, 'dropped-once');
  writeFileSync(transport, `#!/bin/sh
export HOME="$FIXTURE_MINI_HOME"
if [ ! -e "$FIXTURE_MARKER" ]; then
  touch "$FIXTURE_MARKER"
  /bin/sh -c "$1" > /dev/null 2>&1
  exit 255
fi
exec /bin/sh -c "$1"
`);
  pairRun(1, 'remote-retry', 'retry-line', 'done');
  const recovered = await crossWait(['--line', 'retry-line', '--timeout=10s'], { ...transportEnv, FIXTURE_MARKER: marker });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout).events.map(row => row.runId), ['remote-retry']);
  assert.match(recovered.stderr, /跨设备监听有设备异常/);
  const disconnect = await crossWait(['--line', 'retry-line', '--timeout=500ms'], { ...crossEnv, FLEET_MINI_MM: '/usr/bin/false' });
  assert.equal(disconnect.status, 1);
  assert.equal(JSON.parse(disconnect.stdout).event, 'error');

  writeFileSync(transport, '#!/bin/sh\nsleep 0.4\nexport HOME="$FIXTURE_MINI_HOME"\nexec /bin/sh -c "$1"\n');
  let ready;
  let timeoutAt = null;
  let closed = false;
  const readyPair = new Promise(resolve => { ready = resolve; });
  const gapStarted = performance.now();
  const gapWait = spawn(installed[0], ['wait', '--owner', 'gap-owner', '--follow', '--timeout=8s'], {
    cwd: home, env: { ...transportEnv, FLEET_OWNER: 'gap-owner' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let gapOut = '';
  let gapErr = '';
  gapWait.stdout.on('data', part => {
    gapOut += part;
    if (timeoutAt === null && gapOut.trim()) timeoutAt = performance.now();
  });
  gapWait.stderr.on('data', part => {
    gapErr += part;
    if (gapErr.includes('正在监听')) ready();
  });
  const during = new Promise((resolve, reject) => {
    gapWait.once('error', reject);
    gapWait.once('close', status => {
      closed = true;
      resolve({ status, stdout: gapOut, stderr: gapErr });
    });
  });
  try {
    await Promise.race([readyPair, during.then(value => {
      throw new Error('listener exited before ready: ' + value.stderr);
    })]);
    const deadline = gapStarted + 8000;
    let rounds = 0;
    while (performance.now() < deadline && timeoutAt === null && !closed) {
      const state = await asyncCommand(['listening', '--owner', 'gap-owner', '--local'], 'two-machines', undefined, { binary: installed[0], env: transportEnv, timeout: 12000 });
      assert.equal(state.status, 0, state.stderr);
      const listening = JSON.parse(state.stdout).listening;
      if (!listening) {
        if (timeoutAt === null && performance.now() >= deadline) await delay(0);
        assert.ok(timeoutAt !== null && timeoutAt >= deadline, `missing lease during round ${rounds + 1}`);
        break;
      }
      rounds++;
      const remaining = deadline - performance.now();
      if (remaining > 0 && timeoutAt === null && !closed) await delay(Math.min(250, remaining));
    }
    assert.ok(rounds > 0, 'expected at least one lease check before listener timeout');
    const endPair = await during;
    assert.ok(timeoutAt !== null && timeoutAt >= deadline, 'listener timed out before its 8s window');
    assert.equal(JSON.parse(endPair.stdout).event, 'timeout');
    assert.equal(JSON.parse(cross(['listening', '--owner', 'gap-owner', '--local'], { env: transportEnv }).stdout).listening, false);
  } finally {
    if (gapWait.exitCode === null) gapWait.kill();
  }
  const offline = cross(['ls', '--json'], { env: { ...crossEnv, FLEET_MINI_MM: '/usr/bin/false' } });
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /派单总表不可用/);
  // Replay the 21:31:36 challenge between the 21:24:46 and 21:36:57 waits.
  put('release', { dispatchOwner: 'desktop' });
  json(['heartbeat'], 'desktop');
  const gap = Date.parse('2026-12-27T13:31:36.564Z') - Date.parse('2026-12-27T13:24:46.995Z');
  db(`INSERT INTO dispatch_listeners VALUES ('desktop',1,${Date.now() - gap + 35000}),('other',2,9999999999999);`);
  const releaseQuestionArgs = ['signal', '--run', 'release', '--kind', 'challenge', 'release question'];
  const firstQuestion = json(releaseQuestionArgs);
  assert.match(firstQuestion.warning, /主对话.*监听.*10 分钟/);
  const release = () => json(['ls', '--json', '--owner', 'desktop']).find(row => row.runId === 'release');
  const quietFor = ms => db(`UPDATE dispatch_presence SET at=${Date.now() - ms} WHERE owner='desktop'`);
  quietFor(120000);
  assert.ok(!release().listenerMissing);
  quietFor(180000);
  assert.equal(release().listenerMissing, true);
  db("INSERT INTO dispatch_listeners VALUES ('desktop',3,9999999999999)");
  const secondQuestion = json(releaseQuestionArgs);
  assert.equal(secondQuestion.warning, undefined);
  assert.ok(!release().listenerMissing);
  db("DELETE FROM dispatch_listeners WHERE owner='desktop'");
  assert.equal(release().listenerMissing, true);
  writeFileSync(join(runs, 'release.inbox'), [firstQuestion, secondQuestion]
    .map(q => JSON.stringify({ type: 'say', askId: q.id }) + '\n').join(''));
  assert.ok(!release().listenerMissing);
  assert.equal(json(['signal', '--run', 'release', '--kind', 'progress', 'note']).warning, undefined);

  console.log('Dispatch board, exact disposition, alerts, atomic takeover, listener and cross-device routing passed.');

} finally {
  rmSync(root, { recursive: true, force: true });
}
