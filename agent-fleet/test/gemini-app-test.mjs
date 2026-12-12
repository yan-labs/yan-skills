import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { answer, checkDesktopFlags, cleanupDesktop, dispatchTurn, runDesktop, verifyMount } from '../src/gemini-app.mjs';
import { processCommand } from '../src/pid.mjs';
import { appendInbox, deferredMessages } from '../src/inbox.mjs';
import { desktopBusy } from '../src/queue.mjs';
import { executorOf } from '../src/ledger.mjs';

const root = mkdtempSync(join(tmpdir(), 'gemini-app-'));
const cid = 'sidebar.conversation.c_aaaaaccc11112345', marker = 'Fleet-' + randomUUID();
const model = 'gemini-app:carbon', reportPath = join(root, 'result.md');
const task = { marker, mount: root };
const mount = { ok: true, mount_dir: root, connected_folders: [root] };
const calls = [];
const driver = {
  parent: root,
  mount: async () => mount,
  gate: async () => {},
  ax: async req => {
    calls.push(req.action);
    if (req.action === 'send') return { model: 'carbon', cid };
    if (req.action === 'delete') return { absent: req.cid };
    return { model: 'Carbon，选择模型' };
  },
};
const home = join(root, 'home');
const order = join(root, 'dispatch-order.md');
const runId = 'desktop-test';
try {
  mkdirSync(home);
  const flags = { cwd: root, report: reportPath };
  for (const bad of [{ model: 'Carbon' }, { model: 'neon' }, { high: true }, { attach: true }, { 'resume-session': cid }]) {
    assert.throws(() => checkDesktopFlags({ ...flags, ...bad }));
  }
  checkDesktopFlags({ ...flags, model: 'carbon' });
  assert.equal(executorOf(model), 'gemini-app');
  assert.equal(desktopBusy({ model, readonly: true }, [{ model, state: 'running' }]), true);
  assert.equal(desktopBusy({ model }, [{ model: 'agy', state: 'running' }]), false);
  assert.equal(desktopBusy({ model: 'agy' }, [{ model, state: 'running' }]), false);
  assert.throws(() => verifyMount(tmpdir(), mount, root));
  assert.throws(() => verifyMount(root, { ...mount, connected_folders: [tmpdir()] }, root));
  assert.equal(verifyMount(home, { ...mount, mount_dir: home, connected_folders: [root, home] }, root), realpathSync(root));
  for (const failAt of ['select', 'read']) {
    const fake = { ...driver, ax: req => req.action === failAt ? { model: 'Pro' } : driver.ax(req) };
    await assert.rejects(dispatchTurn(task, 'test', fake), /未确认 Carbon/);
    assert(!calls.includes('send'));
  }
  await assert.rejects(dispatchTurn({ ...task, cid: cid + 'a' }, 'test', driver), /编号/);
  assert.equal(answer('new START\n结论\n\uFFFC完成。\nnew END', 'new'), '## 结论\n完成。');
  assert.throws(() => answer('old START\nwrong\nold END', 'new'));
  assert.throws(() => answer('new START\npartial', 'new'));
  const rec = { model, reportPath, desktopReceipt: { ...task, cid }, status: 'done', finishedAt: new Date().toISOString() };
  await assert.rejects(cleanupDesktop(rec, driver), /未确认/);
  writeFileSync(order, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| gemini-sub | 停用 | 用户另说 | 测试 |\n');
  const env = { ...process.env, HOME: home, FLEET_MACHINE: 'mini', AGENT_FLEET_RUNS_DIR: root, AGENT_FLEET_ORDER_FILE: order };
  const cli = args => spawnSync(join(import.meta.dirname,'../bin/fleet-go'), args, {
    env, encoding: 'utf8', input: '## 入口\n仓库: ' + root + '\n可写路径: ' + root + '\n',
  });
  const dry = ['new', 'carbon-test', '--to', 'gemini-app', '--auth', 'local', '--goal', '测试', '--action', '改代码', '--body', '-', '--dry-run'];
  const preview = cli(dry);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /fleet gemini-app .*--cwd .*--model carbon/);
  assert(preview.stderr.includes(join(home, 'PROJECT/kcsx/macmini/.gemini-worktrees', root.split('/').at(-1), 'carbon-test')), preview.stderr);
  assert(preview.stdout.includes('可写路径: ' + join(home, 'PROJECT/kcsx/macmini/.gemini-worktrees', root.split('/').at(-1), 'carbon-test')), preview.stdout);
  assert.notEqual(cli([...dry, '--model', 'pro']).status, 0);
  assert.notEqual(cli([...dry, '--xhigh']).status, 0);
  for (const state of ['停用', '正常']) {
    const update = cli(['order', 'set', 'gemini-app', state, '--reason', '隔离测试']);
    assert.equal(update.status, 0, update.stderr);
    assert.equal(cli(dry).status === 0, state === '正常');
    assert.match(readFileSync(order, 'utf8'), /gemini-sub \| 停用/);
  }

  process.env.AGENT_FLEET_RUNS_DIR = root;
  process.env.FLEET_DETACHED_RUN_ID = runId;
  writeFileSync(join(root, runId + '.json'), JSON.stringify({
    detach: true, runId, taskId: 'carbon-task', cwd: root, model,
    status: 'running', pid: process.pid, command: processCommand(process.pid),
  }));
  const receipts = [];
  process.send = msg => receipts.push(msg.desktopReceipt);
  calls.length = 0;
  let turn = 0;
  const result = await runDesktop({ prompt: '测试', cwd: root, reportPath }, { ...driver, ax: async req => {
    if (req.action !== 'observe') {
      if (req.action === 'send' && turn === 1) {
        assert(req.prompt.includes('继续验证'));
        assert(!req.prompt.includes('fleet mailbox ack'));
        assert.equal(deferredMessages()[0].state, 'awaiting-receipt');
      }
      return driver.ax(req);
    }
    assert.equal(req.cid, cid);
    if (++turn === 1) appendInbox(runId, { type: 'say', text: '继续验证', askId: 'continue-test' });
    const stamp = req.marker + '-' + turn;
    return { busy: false, text: stamp + ' START\n## 结论\n完成第' + turn + '轮\n' + stamp + ' END' };
  } });
  assert.equal(result.ok, true, result.error);
  assert.equal(readFileSync(reportPath,'utf8'), '## 结论\n完成第2轮');
  assert.equal(deferredMessages()[0].state, 'acknowledged');
  assert.deepEqual(receipts.map(r => r.cid), [cid, cid]);
  assert.deepEqual(calls, ['select','read','send','select','read','send']);
  for (const bad of [{ status:'running' }, { finishedAt:null }, { desktopReceipt:{ cid, marker:'user' } }]) {
    await assert.rejects(cleanupDesktop({ ...rec, ...bad }, driver));
  }
  assert(!calls.includes('delete'));
  await assert.rejects(cleanupDesktop(rec, { ax: async () => ({ absent: 'other' }) }), /侧栏/);
  assert.equal(await cleanupDesktop(rec, driver), cid);
  assert.equal(calls.at(-1), 'delete');
  // A failed model check on a follow-up must retain the first report and
  // receipt for cleanup, but never acknowledge or submit the follow-up.
  const failedRun = 'failed-followup';
  process.env.FLEET_DETACHED_RUN_ID = failedRun;
  writeFileSync(join(root, failedRun + '.json'), JSON.stringify({
    detach: true, runId: failedRun, taskId: 'failed-carbon', cwd: root, model,
    status: 'running', pid: process.pid, command: processCommand(process.pid),
  }));
  const partial = join(root, 'partial.md');
  calls.length = receipts.length = 0;
  const failure = await runDesktop({ prompt: '第一轮', cwd: root, reportPath: partial }, {
    ...driver,
    ax: async req => {
      if (req.action === 'read' && req.cid) return { model: 'Pro' };
      if (req.action !== 'observe') return driver.ax(req);
      appendInbox(failedRun, { type: 'say', text: '再次核对', askId: 'retry-test' });
      const stamp = req.marker + '-1';
      return { busy: false, text: stamp + ' START\n第一轮已核对\n' + stamp + ' END' };
    },
  });
  assert.equal(failure.ok, false);
  assert.match(readFileSync(partial, 'utf8'), /未确认 Carbon[\s\S]*第一轮已核对/);
  assert.equal(deferredMessages().find(row => row.runId === failedRun).state, 'awaiting-receipt');
  assert.equal(calls.filter(action => action === 'send').length, 1);
  assert.equal(receipts.length, 1);
  assert.equal(await cleanupDesktop({ ...rec, status: 'failed', reportPath: partial, desktopReceipt: receipts[0] }, driver), cid);
  console.log('PASS gemini-app: CLI, orders, concurrency, Carbon, same-session say, report and terminal deletion');
} finally {
  rmSync(root, { recursive: true, force: true });
}
