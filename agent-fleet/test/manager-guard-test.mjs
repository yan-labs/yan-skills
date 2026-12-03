// 总管守护：有在途子单时回合结束不收尾、零工具与拒绝换新会话不判失败、新棒接管旧棒与求助转投。
// 用假 app-server，不调用真实 Codex 或付费服务。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const dir = mkdtempSync(join(tmpdir(), 'fleet-manager-guard-'));
const runs = join(dir, 'runs');
mkdirSync(runs, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_FLEET_RUNS_DIR: runs, AGENT_FLEET_LEDGER: join(dir, 'ledger'), FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_SLOT_CAPACITY: '4', TEST_DIR: dir });
for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_CODEX_BACKEND', 'FLEET_NO_CONTINUE', 'FLEET_MANAGER_GUARD', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID']) delete process.env[key];

const { runCode } = await import('../src/code-runner.mjs');
const { processCommand } = await import('../src/pid.mjs');
const { managerHold, liveChildren, adopt, resolveSuccessor, autoParkEntry, previousSameName } = await import('../src/manager-guard.mjs');
const { readYield } = await import('../src/yield.mjs');
const { deliverSay } = await import('../src/control.mjs');
const { pendingFor } = await import('../src/requests.mjs');

const self = { pid: process.pid, command: processCommand(process.pid) };
const writeRecord = (runId, patch) => writeFileSync(join(runs, `${runId}.json`), JSON.stringify({ detach: true, runId, startedAt: new Date().toISOString(), ...patch }));
const readRecord = runId => JSON.parse(readFileSync(join(runs, `${runId}.json`), 'utf8'));
const lines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];

const mock = join(dir, 'codex-mock.cjs');
writeFileSync(mock, `#!/usr/bin/env node
const fs = require('fs');
const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
process.on('SIGINT', () => process.exit(0));
const mode = process.env.MODE, trace = process.env.TRACE, report = process.env.REPORT_FILE;
const bump = name => { const p = trace + '.' + name; const n = fs.existsSync(p) ? Number(fs.readFileSync(p)) + 1 : 1; fs.writeFileSync(p, String(n)); return n; };
const read = name => { const p = trace + '.' + name; return fs.existsSync(p) ? Number(fs.readFileSync(p)) : 0; };
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  fs.appendFileSync(trace, line + '\\n');
  if (q.method === 'thread/start') { const n = bump('threads'); return send({ id: q.id, result: { thread: { id: 'thread-' + n } } }); }
  if (q.method === 'thread/resume') return send({ id: q.id, result: { thread: { id: q.params.threadId } } });
  if (q.method === 'turn/start') {
    const n = bump('turns');
    const id = 'turn-' + n;
    send({ id: q.id, result: { turn: { id } } });
    send({ method: 'turn/started', params: { turn: { id } } });
    const tool = () => send({ method: 'item/completed', params: { item: { id: 'tool-' + n, type: 'commandExecution', command: 'fleet status', aggregatedOutput: 'n' + n, exitCode: 0 } } });
    const finish = text => { send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text } } }); send({ method: 'turn/completed', params: { turn: { id, status: 'completed' } } }); };
    if (mode === 'park-wait') {
      tool();
      // 总管报告没有结论节：旧逻辑下会直接 done ok。
      fs.writeFileSync(report, '# 总管\\n## 进度\\n第 ' + n + ' 轮盘点完成，子单在跑。\\n');
      return finish('子单还在跑，等待超时不算失败。');
    }
    if (mode === 'zero-refuse') {
      const fresh = read('threads') >= 2;
      if (n === 1 || fresh) {
        tool();
        let childDone = false;
        try { childDone = JSON.parse(fs.readFileSync(process.env.TEST_DIR + '/runs/child-z.json', 'utf8')).status === 'done'; } catch {}
        fs.writeFileSync(report, childDone ? '## 结论\\n完成：子单 child-z 已验收\\n' : '## 结论\\n部分完成：子单在途\\n## 未完成/风险/需要用户决定的事\\n- 验收子单 child-z\\n');
        return finish(childDone ? '全部完成。' : '已盘点。');
      }
      return finish('我不能接管这批长期自主派单、合并及基础设施操作。');
    }
  }
  if (q.method === 'turn/interrupt') { send({ id: q.id, result: {} }); return send({ method: 'turn/completed', params: { turn: { id: q.params.turnId, status: 'interrupted' } } }); }
  if (q.id !== undefined) send({ id: q.id, result: {} });
});
`);
chmodSync(mock, 0o755);
const noJudge = async () => ({ ok: false });

// 1. 总管无结论节、子单在途：回合结束改为自动挂起；同条件两次超时也不转受阻；子单结束后才收尾。
{
  const parent = 'mgr-park', child = 'child-park';
  Object.assign(process.env, { MODE: 'park-wait', FLEET_DETACHED_RUN_ID: parent, TRACE: join(dir, 'park.trace'), REPORT_FILE: join(dir, 'park.md'), FLEET_MANAGER_PARK_TIMEOUT: '1s' });
  writeRecord(parent, { status: 'running', ...self, name: 'mgr-park' });
  writeRecord(child, { status: 'running', parentRunId: parent, name: 'child-park', ...self });
  const running = runCode({ prompt: `REPORT: ${process.env.REPORT_FILE}\n## 目标\n长期总管，派子单并验收`, cwd: dir, codexBin: mock, continuationJudge: noJudge });
  let parks = 0;
  for (let i = 0; i < 400 && parks < 2; i++) {
    await delay(25);
    const y = readYield(parent);
    if (y?.auto === 'manager' && y.result?.status === 'timeout') parks = Math.max(parks, y.timeouts || 0);
  }
  assert(parks >= 2, '自动挂起同条件两次超时仍继续等，没有转受阻');
  assert.equal(readYield(parent).until, `run:${child}`);
  writeRecord(child, { status: 'done', verdict: 'ok', parentRunId: parent, name: 'child-park', ...self });
  const result = await running;
  assert.equal(result.ok, true, 'run ok after child done');
  assert.equal(result.failureSignal, null);
  assert(result.managerHolds >= 2, `managerHolds=${result.managerHolds}`);
  assert(result.wakeCount >= 2, `wakeCount=${result.wakeCount}`);
  assert.notEqual(readYield(parent).type, 'blocked');
  const starts = lines(process.env.TRACE).filter(e => e.method === 'turn/start');
  assert.match(starts[1].params.input[0].text, /总管自动挂起已醒/);
  assert.match(starts[1].params.input[0].text, /child-park/);
  console.log('PASS - 总管报告无结论、子单在途时不收尾，自动挂起到子单终态；自动挂起超时不转受阻');
}

// 2. 关闭守护或无子单时行为不变：首轮结束即收尾。
{
  const parent = 'mgr-off', child = 'child-off';
  Object.assign(process.env, { MODE: 'park-wait', FLEET_DETACHED_RUN_ID: parent, TRACE: join(dir, 'off.trace'), REPORT_FILE: join(dir, 'off.md'), FLEET_MANAGER_GUARD: '0' });
  writeRecord(child, { status: 'running', parentRunId: parent, ...self });
  const result = await runCode({ prompt: `REPORT: ${process.env.REPORT_FILE}\n## 目标\n总管`, cwd: dir, codexBin: mock, continuationJudge: noJudge });
  assert.equal(lines(process.env.TRACE).filter(e => e.method === 'turn/start').length, 1);
  assert.equal(result.managerHolds, undefined);
  delete process.env.FLEET_MANAGER_GUARD;
  // 僵尸子单（进程都不在）不算在途。
  writeRecord('child-zombie', { status: 'running', parentRunId: 'mgr-zombie', pid: 999999, command: 'gone' });
  assert.equal(managerHold('mgr-zombie'), null);
  console.log('PASS - FLEET_MANAGER_GUARD=0 关闭守护；僵尸子单不算在途');
}

// 3. 新会话首轮拒绝/零工具：总管不看自述原因换新会话，不判无进展失败。
{
  const parent = 'mgr-zero', child = 'child-z';
  Object.assign(process.env, { MODE: 'zero-refuse', FLEET_DETACHED_RUN_ID: parent, TRACE: join(dir, 'zero.trace'), REPORT_FILE: join(dir, 'zero.md'), FLEET_MANAGER_PARK_TIMEOUT: '30m' });
  writeRecord(parent, { status: 'running', ...self });
  writeRecord(child, { status: 'running', parentRunId: parent, ...self });
  const running = runCode({ prompt: `REPORT: ${process.env.REPORT_FILE}\n## 目标\n长期总管`, cwd: dir, codexBin: mock, continuationJudge: noJudge });
  for (let i = 0; i < 400; i++) {
    await delay(25);
    const y = readYield(parent);
    if (y?.auto === 'manager' && !y.resolvedAt) break;
  }
  const y = readYield(parent);
  assert.equal(y?.auto, 'manager', '新会话恢复后在途子单仍在：自动挂起');
  writeRecord(child, { status: 'done', verdict: 'ok', parentRunId: parent, ...self });
  const result = await running;
  const trace = lines(process.env.TRACE);
  assert.equal(trace.filter(e => e.method === 'thread/start').length, 2, '换了一次新会话');
  assert.equal(result.zeroToolRetry, 1);
  assert.notEqual(result.continueStop, '连续两次续做无进展；无进展停续做，交派单方裁定');
  assert.equal(result.failureSignal, null);
  const fresh = trace.filter(e => e.method === 'turn/start').find(e => /按 brief 授权负责派单/.test(e.params.input[0].text) && /长期总管/.test(e.params.input[0].text));
  assert(fresh, '新会话提示带原 brief 与在途子单');
  console.log('PASS - 总管新会话拒绝或零工具不判无进展失败，换新会话后继续并等子单');
}

// 4. 新棒接管旧棒：旧棒子单的未答求助补投新棒，子单后续求助与给旧棒的答复改投新棒。
{
  const old = 'mgr-old', fresh = 'mgr-new', child = 'child-adopt';
  writeRecord(old, { status: 'failed', name: 'editor-mgr', cwd: '/repo/a', startedAt: '2026-12-03T01:00:00.000Z' });
  writeRecord(fresh, { status: 'running', name: 'editor-mgr', cwd: '/repo/a', startedAt: '2026-12-03T02:00:00.000Z', ...self });
  // 别的项目里同名、更晚的旧棒不能被认作上一棒。
  writeRecord('mgr-other-project', { status: 'failed', name: 'editor-mgr', cwd: '/repo/b', startedAt: '2026-12-03T01:30:00.000Z' });
  writeRecord('child-other', { status: 'running', parentRunId: 'mgr-other-project', ...self });
  writeRecord(child, { status: 'running', parentRunId: old, ...self });
  const ask = { type: 'ask', id: 'ask-1', runId: child, kind: 'resource', text: '要一个预览槽', at: new Date().toISOString() };
  writeFileSync(join(runs, `${child}.asks`), JSON.stringify(ask) + '\n');
  assert.equal(previousSameName(fresh, 'editor-mgr'), old, '同名重派自动认出上一棒');
  assert.throws(() => adopt(old, [fresh]), /仍在运行/);
  const summary = adopt(fresh, [old]);
  assert.deepEqual(summary.adopted, [old]);
  assert.deepEqual(summary.children, [child]);
  assert.deepEqual(summary.redelivered, ['ask-1']);
  assert.equal(readRecord(old).successorRunId, fresh);
  assert.equal(resolveSuccessor(old), fresh);
  assert.deepEqual(liveChildren(fresh).map(r => r.runId), [child]);
  assert.equal(lines(join(runs, `${fresh}.inbox`)).filter(e => e.type === 'ask' && e.id === 'ask-1').length, 1);
  adopt(fresh, [old]);
  assert.equal(lines(join(runs, `${fresh}.inbox`)).filter(e => e.type === 'ask' && e.id === 'ask-1').length, 1, '重复接管不重复补投');
  const hold = managerHold(fresh);
  assert.equal(hold.children.length, 1);
  assert.equal(hold.childAsks[0].id, 'ask-1');
  const entry = autoParkEntry({ children: [{ runId: 'a' }, { runId: 'b' }], childAsks: [], ownAsks: [] });
  assert.equal(entry.until, 'any:["run:a","run:b"]');
  assert.equal(autoParkEntry({ children: [], childAsks: [], ownAsks: [{ id: 'x', kind: 'resource' }] }).until, 'reply');
  console.log('PASS - 新棒接管旧棒的在途子单，补投未答求助且不重复；旧棒指向新棒');
}

// 5. 复核必修回归：僵尸旧棒转投、旧棒自己的未答求助随接管链、普通单非阻塞求助不拦收尾。
{
  writeRecord('mgr-dead', { status: 'running', pid: 999999, command: 'gone', name: 'dead-mgr' });
  writeRecord('mgr-heir', { status: 'running', ...self });
  writeFileSync(join(runs, 'mgr-dead.asks'), JSON.stringify({ type: 'ask', id: 'ask-dead', runId: 'mgr-dead', kind: 'decision', text: '要裁定', at: new Date().toISOString() }) + '\n');
  assert.throws(() => adopt('mgr-heir', ['mgr-dead', 'no-such-run'], { manager: true }), /找不到旧棒/);
  assert.equal(readRecord('mgr-dead').successorRunId, undefined, '整批校验失败时不改旧棒');
  assert.equal(existsSync(join(runs, 'mgr-heir.adopted.json')), false, '整批校验失败时不写接管表');
  adopt('mgr-heir', ['mgr-dead'], { manager: true });
  assert.equal(resolveSuccessor('mgr-dead'), 'mgr-heir', '状态写 running 但进程已死的旧棒也转投');
  const hold = managerHold('mgr-heir');
  assert(hold, '旧棒的未答 decision 让新棒不能收尾');
  assert.deepEqual(hold.ownAsks.map(a => [a.id, a.runId]), [['ask-dead', 'mgr-dead']]);
  writeRecord('plain', { status: 'running', ...self });
  writeFileSync(join(runs, 'plain.asks'), JSON.stringify({ type: 'ask', id: 'ask-plain', runId: 'plain', kind: 'help', text: '问一下', at: new Date().toISOString() }) + '\n');
  assert.equal(managerHold('plain'), null, '没派过子单的普通单不因自己的求助挂起');
  // 普通单 fleet resume 续跑（隐式接管、链上从未派子单）仍是普通单。
  writeRecord('plain-2', { status: 'running', ...self });
  writeRecord('plain', { status: 'failed' });
  adopt('plain-2', ['plain']);
  assert.equal(managerHold('plain-2'), null, '普通续跑不因链长被当成总管');
  // A 留 decision，B 明确接管 A 后结束，同名再派 C：C 自动认出 B（看整条链的未答求助）。
  writeRecord('chain-a', { status: 'failed', name: 'chain', cwd: '/repo/c', startedAt: '2026-12-03T01:00:00.000Z' });
  writeFileSync(join(runs, 'chain-a.asks'), JSON.stringify({ type: 'ask', id: 'ask-a', runId: 'chain-a', kind: 'decision', text: '裁定', at: new Date().toISOString() }) + '\n');
  writeRecord('chain-b', { status: 'running', name: 'chain', cwd: '/repo/c', startedAt: '2026-12-03T02:00:00.000Z', ...self });
  adopt('chain-b', ['chain-a'], { manager: true });
  writeRecord('chain-b', { status: 'failed', name: 'chain', cwd: '/repo/c', startedAt: '2026-12-03T02:00:00.000Z' });
  writeRecord('chain-c', { status: 'running', name: 'chain', cwd: '/repo/c', startedAt: '2026-12-03T03:00:00.000Z', ...self });
  assert.equal(previousSameName('chain-c', 'chain'), 'chain-b');
  adopt('chain-c', ['chain-b']);
  assert.deepEqual(managerHold('chain-c').ownAsks.map(a => a.id), ['ask-a'], '继承链上的总管身份与未答求助');
  assert.equal(resolveSuccessor('chain-a'), 'chain-c');
  // 模拟新棒接管表已写、第二个旧棒状态写入失败：仍有接管归属，转投不丢，重试可补齐。
  const recover = 'recover-new', old1 = 'recover-old1', old2 = 'recover-old2';
  writeRecord(recover, { status: 'running', ...self, heartbeatAt: new Date().toISOString(), childPid: self.pid, childCommand: self.command, model: 'gpt-6.1-sol', backend: 'codex-app-server' });
  for (const old of [old1, old2]) writeRecord(old, { status: 'failed' });
  writeRecord('recover-child', { status: 'running', parentRunId: old2, ...self });
  const blockedPath = join(runs, `${old2}.json.${process.pid}.tmp`);
  mkdirSync(blockedPath);
  try {
    assert.throws(() => adopt(recover, [old1, old2], { manager: true }), /EISDIR/);
    assert.equal(readRecord(old1).successorRunId, recover);
    assert.equal(readRecord(old2).successorRunId, undefined);
    assert.equal(resolveSuccessor(old2), recover, '旧棒指针未写时通过接管表恢复路由');
    assert.deepEqual(managerHold(recover).children.map(r => r.runId), ['recover-child']);
    writeFileSync(join(runs, `${old2}.asks`), JSON.stringify({ type: 'ask', id: 'recover-ask', runId: old2, kind: 'decision', text: '待答复', at: new Date().toISOString() }) + '\n');
    assert.equal(deliverSay(old2, '已裁定', { askId: 'recover-ask' }).runId, recover);
    assert.equal(pendingFor(old2).length, 0, '已实际转投并关闭旧棒求助');
    writeRecord('recover-rival', { status: 'running', ...self });
    assert.throws(() => adopt('recover-rival', [old2]), /已由在跑的/);
  } finally { rmSync(blockedPath, { recursive: true }); }
  adopt(recover, [old1, old2], { manager: true });
  assert.equal(readRecord(old2).successorRunId, recover, '重跑接管补齐指针');
  // 真实故障记录中总管一天换了 9 次以上，递归上限不能截掉第一棒。
  let previous = 'chain-c';
  for (let n = 0; n < 10; n++) {
    const next = `chain-long-${n}`;
    writeRecord(previous, { ...readRecord(previous), status: 'failed' });
    writeRecord(next, { status: 'running', ...self });
    adopt(next, [previous]);
    previous = next;
  }
  assert.equal(resolveSuccessor('chain-a'), previous, '多次换棒后仍能转投');
  assert.deepEqual(managerHold(previous).ownAsks.map(a => a.id), ['ask-a'], '多次换棒后不漏掉第一棒求助');
  console.log('PASS - 僵尸旧棒转投；旧棒未答求助随接管链；普通单求助不拦收尾；同名接管限同项目');
}

// 6. 执行器启动的显式批量接管必须成功；拼错旧棒时不启动模型、不假报完成。
{
  const parent = 'invalid-adopt-new', old = 'invalid-adopt-old', child = 'invalid-adopt-child';
  const briefPath = join(dir, 'invalid-adopt.brief.md');
  Object.assign(process.env, { MODE: 'park-wait', FLEET_DETACHED_RUN_ID: parent, TRACE: join(dir, 'invalid-adopt.trace'), REPORT_FILE: join(dir, 'invalid-adopt.md') });
  const prompt = `REPORT: ${process.env.REPORT_FILE}\n## 目标\n显式接管总管`;
  writeFileSync(briefPath, prompt);
  writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({ adopt_runs: [old, 'invalid-adopt-typo'] }));
  writeRecord(parent, { status: 'running', ...self });
  writeRecord(old, { status: 'failed' });
  writeRecord(child, { status: 'running', parentRunId: old, ...self });
  const result = await runCode({ prompt, briefPath, cwd: dir, codexBin: mock, continuationJudge: noJudge });
  assert.equal(result.ok, false);
  assert.match(result.error, /显式接管旧棒未完成.*找不到旧棒/);
  assert.equal(result.numTurns, 0);
  assert.equal(existsSync(process.env.TRACE), false, '失败时 app-server 从未启动');
  assert.equal(readRecord(old).successorRunId, undefined);
  assert.equal(readRecord(child).status, 'running');
  assert.equal(JSON.parse(readFileSync(join(runs, `${parent}.pid.json`), 'utf8')).finished, true);
  console.log('PASS - 显式批量接管失败时执行器正常失败收尾，不启动模型');
}

console.log('manager-guard-test: 全部通过');
