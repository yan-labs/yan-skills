import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { isMissingAgyConversation } from '../src/agy-runner.mjs';
import { registerAndAdmit, setSlotState } from '../src/queue.mjs';

const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const call = promisify(execFile);

function createFixture(t, scriptBody, { capacity = '1', idle = '1200', extraEnv = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-park-'));
  const runs = join(cwd, 'runs');
  const home = join(cwd, 'home');
  const fakeAgy = join(cwd, 'fake-agy');
  const traceFile = join(cwd, 'agy-trace.jsonl');
  const orderFile = join(cwd, 'dispatch-order.md');
  mkdirSync(home, { recursive: true });
  writeFileSync(orderFile, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'conversations' && args[1] === 'list') {
  const convFile = ${JSON.stringify(join(cwd, 'convs.txt'))};
  if (fs.existsSync(convFile)) process.stdout.write(fs.readFileSync(convFile, 'utf8'));
  process.exit(0);
}
const convIdx = args.indexOf('--conversation');
const conv = convIdx >= 0 ? args[convIdx + 1] : null;
const promptIdx = args.indexOf('-p');
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : '';
const counterFile = ${JSON.stringify(join(cwd, 'turn-counter'))};
const step = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0) + 1;
fs.writeFileSync(counterFile, String(step));
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ step, conv, prompt, args, at: Date.now() }) + '\\n');
const fleet = (...fleetArgs) => {
  const r = cp.spawnSync(process.execPath, [${JSON.stringify(cli)}, ...fleetArgs], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('fleet failed: ' + r.stderr + ' ' + r.stdout);
  return r.stdout.trim();
};
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const cwd = ${JSON.stringify(cwd)};
${scriptBody}
`);
  chmodSync(fakeAgy, 0o755);

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: cwd,
    AGENT_FLEET_RUNS_DIR: runs,
    AGENT_FLEET_ORDER_FILE: orderFile,
    FLEET_WATCH_DIR: join(cwd, 'watch'),
    AGENT_FLEET_LEDGER: join(cwd, 'ledger'),
    FLEET_SLOT_CAPACITY: capacity,
    FLEET_NO_ARCHIVE_SWEEP: '1',
    FLEET_AGY_BIN: fakeAgy, FLEET_AGY_IDLE_TIMEOUT_S: idle,
    FLEET_AGY_MAX_PARALLEL: '4',
    ...extraEnv,
  };
  const ids = [];
  const cliRun = (args, options = {}) => call(process.execPath, [cli, ...args], { cwd, env, timeout: 25000, ...options });
  const read = (id, ext) => {
    const p = join(runs, `${id}.${ext}`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
  };
  const trace = () => existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
  const until = async (fn, label, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = fn();
      if (value) return value;
      await delay(40);
    }
    assert.fail(`timed out waiting for ${label}; trace=${trace().length}; states=${ids.map(id => `${id}:${read(id, 'json')?.status}/${read(id, 'queue.json')?.state}`)}`);
  };
  const start = async (prompt, extra = []) => {
    const { stdout } = await cliRun(['copy', '--prompt', prompt, '--agent-mode', '--no-wait', ...extra]);
    const id = stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(id, stdout);
    ids.push(id);
    return id;
  };
  const attach = (prompt, extra = []) => cliRun(['copy', '--prompt', prompt, '--agent-mode', '--attach', ...extra]);
  const parked = id => until(() => read(id, 'queue.json')?.state === 'parked', 'parked');
  const terminal = (id, expected) => until(() => {
    const state = read(id, 'json');
    const slot = read(id, 'queue.json')?.state;
    if (slot === expected && state?.status === expected && state.admissionReleased) {
      const log = join(runs, `${id}.log`);
      if (existsSync(log) && readFileSync(log, 'utf8').includes('[agent-fleet] done ')) return state;
    }
    if (state?.status === 'failed' && expected !== 'failed') {
      const log = existsSync(join(runs, `${id}.log`)) ? readFileSync(join(runs, `${id}.log`), 'utf8') : '';
      assert.fail(`expected ${expected}, got failed; trace=${trace().length}; log tail:\n${log.slice(-1000)}`);
    }
    return undefined;
  }, expected);

  t.after(async () => {
    for (const id of ids) {
      if (read(id, 'json')?.status === 'running') await cliRun(['stop', id]).catch(() => {});
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  return { cwd, runs, env, read, trace, start, attach, parked, terminal, cliRun, until };
}

test('isMissingAgyConversation distinguishes missing conversation from provider/network errors', () => {
  const sid = '11111111-1111-1111-1111-111111111111';
  assert.equal(isMissingAgyConversation(`error: conversation "${sid}" not found`, sid), true);
  assert.equal(isMissingAgyConversation('{"error":"conversation \\"abc\\" not found"}', 'abc'), true);
  assert.equal(isMissingAgyConversation('error: failed to load conversation state', sid), true);
  assert.equal(isMissingAgyConversation('error: RESOURCE_EXHAUSTED (code 429): quota exhausted', sid), false);
  assert.equal(isMissingAgyConversation('error: UNAUTHENTICATED (code 401): authentication required', sid), false);
  assert.equal(isMissingAgyConversation('error: FAILED_PRECONDITION (code 400): User location is not supported', sid), false);
  assert.equal(isMissingAgyConversation('AGY_ERROR: {"status":"UNKNOWN","short_error":"Post EOF","retryable":true}', sid), false);
  assert.equal(isMissingAgyConversation('error: INVALID_ARGUMENT (code 400): invalid request payload', sid), false);
});

test('agy park waits on real bg job, wakes same session, can park again on reply, and writes output', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = '11111111-1111-1111-1111-111111111111';
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 1, step_type: 'tool', state: 'DONE' } });
  const bg = JSON.parse(fleet('bg', '--', process.execPath, '-e', 'setTimeout(() => console.log("job-ok"), 700)'));
  fleet('park', '--until', bg.until, '--timeout', '30s', '--say', 'WAKE_AFTER_JOB');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '已挂起等待后台作业' } });
  process.exit(0);
}
if (step === 2) {
  if (conv !== sid) throw new Error('expected same session ' + sid + ', got ' + conv);
  if (!/WAKE_AFTER_JOB[\\s\\S]*"status":"done"/.test(prompt)) throw new Error('bad wake prompt: ' + prompt);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 2, step_type: 'tool', state: 'DONE' } });
  fleet('park', '--until', 'reply', '--timeout', '30s', '--say', 'WAKE_AFTER_REPLY');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '等待第二轮答复' } });
  process.exit(0);
}
if (step === 3) {
  if (conv !== sid) throw new Error('expected same session ' + sid + ', got ' + conv);
  if (!/WAKE_AFTER_REPLY[\\s\\S]*REPLY_PAYLOAD/.test(prompt)) throw new Error('bad reply prompt: ' + prompt);
  fs.writeFileSync(path.join(cwd, 'final-artifact.txt'), 'woken-and-written\\n');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '全部完成，产物已写出' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const id = await f.start('测试 agy 停靠与唤醒');
  await f.parked(id);
  assert.equal(f.read(id, 'json').status, 'running');
  assert.equal(f.read(id, 'pid.json').sessionId, '11111111-1111-1111-1111-111111111111');
  assert.equal(f.read(id, 'yield').resolvedAt, undefined);

  await f.until(() => f.read(id, 'yield')?.until === 'reply' && f.read(id, 'queue.json')?.state === 'parked', 'second park on reply');
  await f.cliRun(['say', id, 'REPLY_PAYLOAD']);
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 2);
  assert.equal(state.externalWait.waiting, false);
  assert.equal(f.read(id, 'pid.json').sessionId, '11111111-1111-1111-1111-111111111111');
  assert.equal(readFileSync(join(f.cwd, 'final-artifact.txt'), 'utf8'), 'woken-and-written\n');
  assert.match(readFileSync(join(f.runs, `${id}.result.md`), 'utf8'), /全部完成，产物已写出/);
  const log = readFileSync(join(f.runs, `${id}.log`), 'utf8');
  assert.match(log, /"method":"fleet\/park"/);
  assert.match(log, /"method":"fleet\/wake"/);
  assert.equal(f.trace().length, 3);
});

test('agy park timeout wakes once, then repeated non-job timeout marks run blocked', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = '22222222-2222-2222-2222-222222222222';
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fleet('park', '--until', 'reply', '--timeout', '300ms', '--say', 'FIRST_TIMEOUT');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '第一次等待' } });
  process.exit(0);
}
if (step === 2) {
  if (!/FIRST_TIMEOUT[\\s\\S]*"status":"timeout"/.test(prompt)) throw new Error('expected timeout wake: ' + prompt);
  fleet('park', '--until', 'reply', '--timeout', '300ms', '--say', 'SECOND_TIMEOUT');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '第二次等待' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const id = await f.start('测试超时阻断');
  const state = await f.terminal(id, 'blocked');
  assert.equal(state.wakeCount, 1);
  assert.equal(state.externalWait.reason, 'park-timeout');
  assert.equal(state.failureSignal.code, 'external-wait');
  assert.equal(f.read(id, 'yield').type, 'blocked');
  assert.equal(f.trace().length, 2);
});

test('agy unrecoverable conversation on wake falls back to fresh checkpoint continuation instead of done', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const oldSid = '33333333-3333-3333-3333-333333333333';
const newSid = '44444444-4444-4444-4444-444444444444';
if (step === 1) {
  emit({ event: 'init', conversation_id: oldSid });
  fs.writeFileSync(path.join(cwd, 'report.checkpoint.md'), 'CHECKPOINT_FACT: step1 verified, do not repeat');
  fleet('park', '--until', 'file:ready.flag', '--timeout', '30s', '--say', 'CHECKPOINT_WAKE');
  emit({ event: 'result', result: { conversation_id: oldSid, status: 'SUCCESS', response: 'PRE_PARK_SUMMARY' } });
  process.exit(0);
}
if (step === 2) {
  if (conv !== oldSid) throw new Error('step 2 must try resuming old session');
  process.stderr.write('error: conversation "' + oldSid + '" not found\\n');
  emit({ event: 'result', result: { conversation_id: oldSid, status: 'ERROR', response: '', error: 'conversation "' + oldSid + '" not found' } });
  process.exit(1);
}
if (step === 3) {
  if (conv !== null) throw new Error('step 3 must open fresh session without --conversation, got ' + conv);
  if (!/ORIGINAL_AUTH_LINE/.test(prompt)) throw new Error('missing original prompt');
  if (!/PRE_PARK_SUMMARY/.test(prompt)) throw new Error('missing pre-park summary');
  if (!/CHECKPOINT_FACT/.test(prompt)) throw new Error('missing updated checkpoint');
  if (/STALE_INITIAL_REPORT/.test(prompt)) throw new Error('stale report leaked into checkpoint');
  if (!/CHECKPOINT_WAKE/.test(prompt)) throw new Error('missing wake prompt');
  emit({ event: 'init', conversation_id: newSid });
  fs.writeFileSync(path.join(cwd, 'recovered.txt'), 'checkpoint-ok\\n');
  emit({ event: 'result', result: { conversation_id: newSid, status: 'SUCCESS', response: '按检查点续做完成' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const report = join(f.cwd, 'report.md');
  writeFileSync(report, 'STALE_INITIAL_REPORT');
  const id = await f.start('ORIGINAL_AUTH_LINE', ['--report', report]);
  await f.parked(id);
  writeFileSync(join(f.cwd, 'ready.flag'), 'go');
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 1);
  assert.equal(f.read(id, 'pid.json').sessionId, '44444444-4444-4444-4444-444444444444');
  assert.equal(readFileSync(join(f.cwd, 'recovered.txt'), 'utf8'), 'checkpoint-ok\n');
  assert.equal(f.trace().length, 3);
  assert.match(readFileSync(join(f.runs, `${id}.log`), 'utf8'), /会话不可恢复.*按检查点开启续做轮/);
});

test('agy wake without any sessionId starts checkpoint continuation immediately', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
if (step === 1) {
  fleet('park', '--until', 'after:300ms', '--timeout', '30s', '--say', 'NO_SID_WAKE');
  process.stdout.write('无会话ID首轮结束\\n');
  process.exit(0);
}
if (step === 2) {
  if (conv !== null) throw new Error('expected fresh turn without --conversation');
  if (!/NO_SID_WAKE/.test(prompt) || !/无会话ID首轮结束/.test(prompt)) throw new Error('bad checkpoint prompt: ' + prompt);
  emit({ event: 'init', conversation_id: '55555555-5555-5555-5555-555555555555' });
  emit({ event: 'result', result: { conversation_id: '55555555-5555-5555-5555-555555555555', status: 'SUCCESS', response: '无会话ID已按检查点完成' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const id = await f.start('无 sessionId 停靠测试');
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 1);
  assert.equal(f.trace().length, 2);
  assert.match(readFileSync(join(f.runs, `${id}.result.md`), 'utf8'), /无会话ID已按检查点完成/);
});

test('provider error after wake is not treated as missing conversation', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = '66666666-6666-6666-6666-666666666666';
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fleet('park', '--until', 'reply', '--timeout', '30s', '--say', 'AUTH_WAKE');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '等待回复' } });
  process.exit(0);
}
if (step === 2) {
  process.stderr.write('error: UNAUTHENTICATED (code 401): authentication required\\n');
  process.exit(1);
}
throw new Error('unexpected step ' + step);
`);
  const id = await f.start('唤醒后鉴权失败测试');
  await f.parked(id);
  await f.cliRun(['say', id, 'GO']);
  const state = await f.terminal(id, 'failed');
  assert.equal(state.wakeCount, 1);
  assert.equal(f.trace().length, 2);
  assert.doesNotMatch(readFileSync(join(f.runs, `${id}.log`), 'utf8'), /按检查点开启续做轮/);
});

test('agy park frees capacity for another run and reacquires slot before waking', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const isHolder = /HOLDER_TASK/.test(prompt);
if (isHolder) {
  const sid = '77777777-7777-7777-7777-777777777777';
  emit({ event: 'init', conversation_id: sid });
  fs.writeFileSync(path.join(cwd, 'holder.started'), '1');
  while (!fs.existsSync(path.join(cwd, 'holder.release'))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'HOLDER_DONE' } });
  process.exit(0);
}
const sid = '88888888-8888-8888-8888-888888888888';
emit({ event: 'init', conversation_id: sid });
if (!conv) {
  fleet('park', '--until', 'reply', '--timeout', '30s', '--say', 'WAKE_AFTER_SLOT');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'WAITING_FOR_SLOT' } });
  process.exit(0);
}
emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'RESUMED_AFTER_SLOT' } });
`, { capacity: '1' });
  const waiting = await f.start('CAPACITY_WAIT_TASK');
  await f.parked(waiting);
  const holder = await f.start('HOLDER_TASK');
  try {
    await f.until(() => existsSync(join(f.cwd, 'holder.started')), 'holder started');
    assert.equal(f.read(holder, 'queue.json').state, 'running');
    await f.cliRun(['say', waiting, 'WAKE_NOW']);
    await f.until(() => f.read(waiting, 'queue.json')?.state === 'queued', 'waiting queued for slot');
    assert.equal(f.read(waiting, 'yield').resolvedAt, undefined);
  } finally {
    writeFileSync(join(f.cwd, 'holder.release'), '1');
  }
  await f.terminal(holder, 'done');
  const waitedState = await f.terminal(waiting, 'done');
  assert.equal(waitedState.wakeCount, 1);
  assert.equal(f.read(waiting, 'yield').resolvedAt > 0, true);
});

test('stopping a parked agy run resolves yield as stopped without another agy turn', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = '99999999-9999-9999-9999-999999999999';
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fleet('park', '--until', 'reply', '--timeout', '30s', '--say', 'NEVER_WAKE');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '停靠待停' } });
  process.exit(0);
}
throw new Error('stopped parked run must not launch another turn');
`);
  const id = await f.start('停靠后停止测试');
  await f.parked(id);
  await f.cliRun(['stop', id]);
  await f.terminal(id, 'stopped');
  assert.equal(f.read(id, 'yield').result.status, 'stopped');
  assert.equal(f.trace().length, 1);
});

test('attached agy uses the same runId for slot, inbox and yield', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fleet('park', '--until', 'reply', '--timeout', '30s', '--say', 'WAKE_ATTACHED');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'ATTACHED_PARKED' } });
  process.exit(0);
}
if (step === 2) {
  if (!/WAKE_ATTACHED[\\s\\S]*ATTACHED_REPLY/.test(prompt)) throw new Error('bad attached wake: ' + prompt);
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'ATTACHED_DONE' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const attached = f.attach('ATTACHED_TASK').then(value => ({ value }), error => ({ error }));
  let id;
  try {
    id = await f.until(() => existsSync(f.runs) && readdirSync(f.runs).find(name => name.startsWith('attach-') && name.endsWith('.queue.json'))?.replace(/\.queue\.json$/, ''), 'attached run');
    await f.parked(id);
    assert.equal(f.read(id, 'pid.json').slotRunId, id);
    await f.cliRun(['say', id, 'ATTACHED_REPLY']);
    const { value, error } = await attached;
    if (error) throw error;
    assert.match(value.stdout, /ATTACHED_DONE/);
    assert.ok(f.read(id, 'yield').resolvedAt);
  } finally {
    if (id && !f.read(id, 'pid.json')?.finished) await f.cliRun(['stop', id, '--grace', '0']).catch(() => {});
    await attached;
  }
});

test('say arriving right after fleet park in the same turn resolves park cleanly so next turn can re-park on job', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const jobFile = path.join(cwd, 'job-until.txt');
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  const bg = JSON.parse(fleet('bg', '--', process.execPath, '-e', 'setTimeout(() => console.log("late-job-ok"), 1500)'));
  fs.writeFileSync(jobFile, bg.until);
  fleet('park', '--until', bg.until, '--timeout', '30s', '--say', 'WAKE_AFTER_JOB');
  fs.writeFileSync(path.join(cwd, 'turn1-parked'), '1');
  // Stay in turn 1 briefly so an inbox say arrives before turn 1 ends (reproducing ci-e2e-5min-2).
  const deadline = Date.now() + 800;
  while (Date.now() < deadline && !fs.existsSync(path.join(cwd, 'say-sent'))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '首轮已登记停靠' } });
  process.exit(0);
}
if (step === 2) {
  if (conv !== sid) throw new Error('expected same session on interrupted wake');
  if (!/MID_TURN_SAY/.test(prompt) || !/"reason":"say"/.test(prompt)) throw new Error('expected say-interrupted park wake: ' + prompt);
  const until = fs.readFileSync(jobFile, 'utf8').trim();
  fleet('park', '--until', until, '--timeout', '30s', '--say', 'WAKE_AFTER_REPARK');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '处理插话后重新停靠' } });
  process.exit(0);
}
if (step === 3) {
  if (conv !== sid) throw new Error('expected same session on job wake');
  if (!/WAKE_AFTER_REPARK[\\s\\S]*"status":"done"/.test(prompt)) throw new Error('expected job done wake: ' + prompt);
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '作业完成后终稿完成' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const id = await f.start('同回合 park 后插话竞态测试');
  await f.until(() => existsSync(join(f.cwd, 'turn1-parked')), 'turn 1 registered park');
  await f.cliRun(['say', id, 'MID_TURN_SAY']);
  writeFileSync(join(f.cwd, 'say-sent'), '1');
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 2);
  assert.equal(f.trace().length, 3);
  assert.match(readFileSync(join(f.runs, `${id}.result.md`), 'utf8'), /作业完成后终稿完成/);
});

test('fresh partial report gets one nudge to park before finishing', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
const sid = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const report = path.join(cwd, 'report.md');
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fs.writeFileSync(report, '## 结论\\n部分完成：尚未等到外部结果。\\n');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '提前部分完成' } });
  process.exit(0);
}
if (step === 2) {
  if (!/报告仍有未完成项.*fleet park/.test(prompt)) throw new Error('expected partial nudge: ' + prompt);
  fleet('park', '--until', 'after:300ms', '--timeout', '30s', '--say', 'FINISH_AFTER_NUDGE');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '已补登记停靠' } });
  process.exit(0);
}
if (step === 3) {
  if (!/FINISH_AFTER_NUDGE/.test(prompt)) throw new Error('expected wake prompt: ' + prompt);
  fs.writeFileSync(report, '## 结论\\n完成\\n动了什么：核对结果\\n没做什么：未上线\\n意外发现：无\\n要谁决定：无需决定\\n');
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '补全后完成' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const report = join(f.cwd, 'report.md');
  const id = await f.start('部分完成提醒停靠测试', ['--report', report]);
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 1);
  assert.equal(f.trace().length, 3);
  assert.match(readFileSync(report, 'utf8'), /^## 结论\n完成/m);
});

for (const mode of ['idle', 'signal', 'park', 'child']) {
  test('agy interruption: ' + mode, async t => {
    const f = createFixture(t, `
const sid = '11111111-1111-1111-1111-111111111111';
const mode = '${mode}';
emit({ event: 'init', conversation_id: sid });
const finish = () => emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'ok'}});
if (step > 1) finish();
else if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
else {
  if (mode === 'park') fleet('park','--until','after:100ms','--say','WAKE');
  if (mode === 'child') {
    const dir = process.env.AGENT_FLEET_RUNS_DIR;
    fs.writeFileSync(path.join(dir,'worker.json'), JSON.stringify({detach:true,runId:'worker',parentRunId:process.env.FLEET_SLOT_RUN_ID,status:'running',pid:process.pid}));
  }
  setTimeout(finish, mode === 'idle' ? 5000 : 1500);
}
`, { idle: '1' });
    const id = await f.start('original');
    await f.terminal(id, 'done');
    const trace = f.trace();
    assert.deepEqual(trace.map(r => r.conv), mode === 'child' ? [null] : [null, '11111111-1111-1111-1111-111111111111']);
    if (mode !== 'child') assert.match(trace[1].prompt, mode === 'park' ? /WAKE/ : mode === 'idle' ? /无输出超时/ : /中断/);
  });
}

test('silent agy hands a registered park to Fleet without waiting for model output', async t => {
  const f = createFixture(t, `
const sid = '11111111-1111-1111-1111-111111111111';
emit({event:'init',conversation_id:sid});
if (step === 1) {
  fleet('park','--until','after:100ms','--timeout','500ms','--say','REGISTERED_WAKE');
  setTimeout(() => { fs.writeFileSync(path.join(cwd,'late'),'late'); process.exit(0); }, 4600);
} else {
  emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'done'}});
}
`, {idle:'1'});
  const id = await f.start('park');
  const state = await f.terminal(id, 'done');
  assert.equal(existsSync(join(f.cwd,'late')),false);
  assert.equal(state.wakeCount,1);
  assert.equal(f.read(id,'yield').result.status,'done');
  assert.equal(f.trace().length,2);
  assert.match(f.trace()[1].prompt,/REGISTERED_WAKE/);
  assert.equal(f.trace()[1].conv,state.sessionId);
});

test('repeated idle without progress releases the slot and keeps the conversation', async t => {
  const f = createFixture(t, `
const sid = '11111111-1111-1111-1111-111111111111';
emit({event:'init',conversation_id:sid});
if (step < 4) setTimeout(() => process.exit(124),4000);
else emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'unexpected retry'}});
`, {idle:'1'});
  f.env.FLEET_NETWORK_RETRY_DELAYS_MS='1,2';
  const id=await f.start('idle');
  const state=await f.terminal(id,'failed');
  assert.deepEqual(f.trace().map(x=>x.conv),[null,state.sessionId,state.sessionId]);
  assert.match(readFileSync(state.logPath,'utf8'),/连续中断/);
});

test('agy does not start a follow-up turn in a workspace the executor already removed', { timeout: 30000 }, async t => {
  // 复现：执行者收尾时按 brief 把隔离工作区 prune 掉，同时还有一条待投递的插话（resume 接管旧棒时会带来持久消息）。
  // 以前插话回合 spawn 的 cwd 已不存在，Node 报误导性的 "spawn python3 ENOENT"，把已完成的单标成 failed。
  const f = createFixture(t, `
const sid = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const workspace = path.join(cwd, 'workspace');
emit({ event: 'init', conversation_id: sid });
if (step === 1) {
  fs.writeFileSync(path.join(cwd, 'turn1-started'), '1');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !fs.existsSync(path.join(cwd, 'say-sent'))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  fs.rmSync(workspace, { recursive: true, force: true });
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '已完成并清理了工作区' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`);
  const workspace = join(f.cwd, 'workspace');
  mkdirSync(workspace);
  const id = await f.start('工作区被清除后还有插话', ['--cwd', workspace]);
  await f.until(() => existsSync(join(f.cwd, 'turn1-started')), 'turn 1 started');
  await f.cliRun(['say', id, 'LATE_SAY_AFTER_PRUNE']);
  writeFileSync(join(f.cwd, 'say-sent'), '1');
  const state = await f.terminal(id, 'done');
  assert.equal(f.trace().length, 1);
  assert.equal(existsSync(workspace), false);
  const log = readFileSync(join(f.runs, `${id}.log`), 'utf8');
  assert.match(log, /工作区已被执行者清除/);
  assert.doesNotMatch(log, /ENOENT/);
  const result = readFileSync(join(f.runs, `${id}.result.md`), 'utf8');
  assert.match(result, /已完成并清理了工作区/);
  assert.match(result, /后续回合未执行[\s\S]*LATE_SAY_AFTER_PRUNE/);
  assert.equal(state.status, 'done');
});

test('agy spawn failure in a missing workspace names the missing directory instead of the interpreter', { timeout: 30000 }, async t => {
  const f = createFixture(t, `emit({ event: 'result', result: { conversation_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', status: 'SUCCESS', response: 'unreachable' } });`);
  const missing = join(f.cwd, 'never-created');
  const id = await f.start('工作目录一开始就不存在', ['--cwd', missing]);
  await f.terminal(id, 'failed');
  assert.equal(f.trace().length, 0);
  const log = readFileSync(join(f.runs, `${id}.log`), 'utf8');
  assert.match(log, /工作目录不存在[^\n]*never-created/);
});

test('agy manual resume keeps agent mode, model and conversation', async t => {
  const f = createFixture(t, `
emit({event:'result',result:{conversation_id:'11111111-1111-1111-1111-111111111111',status:'SUCCESS',response:'ok'}});
`);
  const id = await f.start('original', ['--model', 'agy-sonnet']);
  await f.terminal(id, 'done');
  await f.cliRun(['resume', id, '接着做']);
  const [, again] = f.trace();
  assert.equal(again.conv, '11111111-1111-1111-1111-111111111111');
  assert.ok(again.args.includes('stream-json'));
  assert.ok(again.args.includes('claude-sonnet-5-5-high'));
});

test('handoff resumes old conversation without competing with live task or adopting children', async t => {
  const f = createFixture(t, `
emit({event:'result',result:{conversation_id:'11111111-1111-1111-1111-111111111111',status:'SUCCESS',response:'交接内容'}});
`);
  const id = await f.start('old', ['--name', 'same-name']);
  await f.terminal(id, 'done');
  // The supervisor writes state once more after releasing its queue slot.
  await f.until(() => f.read(id, 'json')?.admissionReleased, 'admission released');
  const old = f.read(id, 'json');
  const reportPath = join(f.cwd, 'active.md');
  writeFileSync(reportPath, 'active');
  const identity = {name:'same-name', taskId:'same-task', reportPath};
  writeFileSync(join(f.runs,id+'.json'),JSON.stringify({...old,...identity}));
  const live = {...identity,runId:'current',pid:process.pid,detach:true,sessionId:'different',status:'running',state:'running'};
  for (const ext of ['json','queue.json']) writeFileSync(join(f.runs,'current.'+ext),JSON.stringify(live));
  await assert.rejects(f.cliRun(['resume',id,'接着做']), /同 taskId 已有活 run/);
  await assert.rejects(f.cliRun(['resume',id,'--handoff','额外任务']), /不接受额外任务/);
  await assert.rejects(f.cliRun(['resume',id,'--handoff','--report',reportPath]), /不接受额外任务/);
  const {stdout} = await f.cliRun(['resume',id,'--handoff','--no-wait']);
  const next = stdout.match(/^runId: ([\w-]+)$/m)?.[1];
  const state = await f.terminal(next, 'done');
  assert.equal(state.status,'done');
  assert.equal(state.readonly,true);
  assert.equal(state.reportPath,null);
  await assert.rejects(f.cliRun(['resume', next, '继续写文件']), /只读交接/);
  assert.equal(f.trace().length, 2);
  assert.equal(state.handoffOnly,true);
  assert.equal(f.read(next,'adopted.json'),undefined);
  assert.equal(readFileSync(reportPath,'utf8'),'active');
  assert.equal(f.read('current','json').status,'running');
  const [, handoff] = f.trace();
  assert.equal(handoff.conv,old.sessionId);
  assert.match(handoff.prompt,/只.*交接/);
  assert.ok(handoff.args.includes('plan') && !handoff.args.includes('--dangerously-skip-permissions'));
  writeFileSync(join(f.runs,'current.json'), JSON.stringify({...live,sessionId:old.sessionId}));
  await assert.rejects(f.cliRun(['resume',id,'--handoff']),/会话仍在运行/);
});

for (const mode of ['refusal', 'quota', 'busy', 'missing', 'foreign', 'result-error']) {
  test('agy does not replay interrupted ' + mode, async t => {
    const f = createFixture(t, `
if (step > 1) throw new Error('unexpected replay');
if ('${mode}' === 'foreign') fs.writeFileSync(path.join(cwd,'convs.txt'), '22222222-2222-2222-2222-222222222222 other');
else if ('${mode}' !== 'missing') emit({event:'init',conversation_id:'11111111-1111-1111-1111-111111111111'});
if ('${mode}' === 'result-error') emit({event:'result',result:{status:'FAILED',error:'invalid session'}});
if ('${mode}' === 'busy') emit({event:'step_update',step_update:{step_type:'tool',step_index:1,state:'ACTIVE'}});
if ('${mode}' === 'refusal') console.error('error: permission denied');
if ('${mode}' === 'quota') console.error('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"short_error":"quota exhausted"}');
process.exit(137);
`);
    const id = await f.start('original');
    await f.terminal(id, 'failed');
    assert.equal(f.trace().length, 1);
  });
}

test('fleet-go relaunch uses fleet resume with the original admission and conversation', async t => {
  const f = createFixture(t, `
emit({event:'result',result:{conversation_id:'11111111-1111-1111-1111-111111111111',status:'SUCCESS',response:'ok'}});
`);
  const bin = fileURLToPath(new URL('../bin/', import.meta.url));
  const go = args => call(join(bin, 'fleet-go'), [...args, '--on', 'local', '--local-reason', 'fixture', '--no-wait'], {
    cwd: f.cwd, env: {...f.env, PATH: bin + ':' + f.env.PATH}, timeout: 25000,
  });
  const launched = async args => {
    const {stdout} = await go(args);
    const id = stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(id, stdout);
    return f.terminal(id, 'done');
  };
  const body = join(f.cwd, 'task.md');
  writeFileSync(body, '## 入口\n仓库: ' + f.cwd + '\n');
  const first = await launched(['new', 'resume-test', '--body', body, '--to', 'gemini', '--model', 'agy', '--auth', 'review', '--action', '只读', '--goal', 'fixture', '--no-lint']);
  const next = await launched(['relaunch', 'resume-test']);
  assert.equal(next.resumedFrom, first.runId);
  assert.equal(next.taskId, first.taskId);
  assert.equal(next.reportPath, first.reportPath);
  const [, repair, resumed] = f.trace();
  assert.equal(repair.conv, first.sessionId);
  assert.match(repair.prompt, /只补报告/);
  assert.equal(resumed.conv, first.sessionId);
  assert.match(resumed.prompt, /最新任务说明/);
});

test('agy waits without a Fleet slot and reacquires before starting its CLI', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
if (fs.readFileSync(0, 'utf8') !== '') throw new Error('Fleet slot handshake reached the agy CLI');
emit({ event: 'result', result: { status: 'SUCCESS', response: '## 结论\\n完成。' } });
`);
  f.env.FLEET_AGY_MAX_PARALLEL = '1';
  const immediate = await f.start('agy starts with an immediately available seat');
  await f.terminal(immediate, 'done');
  assert.equal(f.trace().length, 1);
  const lock = spawn('python3', ['-c',
    'import fcntl,sys; lock=open(sys.argv[1],"a"); fcntl.flock(lock,fcntl.LOCK_EX); print("ready",flush=True); sys.stdin.read()',
    join(f.cwd, 'fleet-agy.lock'),
  ]);
  const lockClosed = once(lock, 'close');
  t.after(() => { lock.stdin.end(); return lockClosed; });
  assert.match(String((await once(lock.stdout, 'data'))[0]), /ready/);
  const id = await f.start('agy waits for its internal seat');
  await f.until(() => f.read(id, 'json')?.agyQueue?.waiting &&
    f.read(id, 'queue.json')?.state === 'waiting', 'agy yields a previously running slot');

  const original = process.env;
  process.env = { ...original, ...f.env };
  try {
    const holder = await registerAndAdmit({ runId: 'other-fleet-task', model: 'mock' });
    assert.equal(holder.admitted, true);
    lock.stdin.end();
    await lockClosed;
    await f.until(() => f.read(id, 'queue.json')?.state === 'queued', 'agy reacquisition queues for the occupied Fleet slot');
    assert.equal(f.read(id, 'json').agyQueue.waiting, true);
    assert.equal(f.trace().length, 1, 'agy CLI started before reacquiring capacity');
    await setSlotState('other-fleet-task', 'done');
    await f.terminal(id, 'done');
    assert.equal(f.trace().length, 2);
  } finally {
    process.env = original;
  }
});

test('agy long session rotates to a fresh conversation at the tool-step limit', { timeout: 30000 }, async t => {
  const f = createFixture(t, `
if (step === 1) {
  const sid = '33333333-3333-3333-3333-333333333333';
  emit({ event: 'init', conversation_id: sid });
  let i = 0;
  const tick = setInterval(() => {
    i++;
    emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: i, step_type: 'tool', state: 'DONE' } });
    if (i > 60) { clearInterval(tick); emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'should have been rotated' } }); process.exit(0); }
  }, 5);
  process.on('SIGTERM', () => process.exit(143));
  return;
}
if (step === 2) {
  if (conv) throw new Error('expected fresh conversation, got ' + conv);
  if (!/第 1 次换班/.test(prompt)) throw new Error('missing rotation prompt: ' + prompt.slice(-400));
  const sid = '44444444-4444-4444-4444-444444444444';
  emit({ event: 'init', conversation_id: sid });
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: '接手完成' } });
  process.exit(0);
}
throw new Error('unexpected step ' + step);
`, { extraEnv: { FLEET_AGY_MAX_SESSION_STEPS: '20' } });
  const id = await f.start('测试长会话换班');
  await f.terminal(id, 'done');
  const turns = f.trace();
  assert.equal(turns.length, 2);
  assert.equal(turns[1].conv, null);
  assert.match(readFileSync(join(f.runs, `${id}.log`), 'utf8'), /换班：旧会话 33333333/);
});
