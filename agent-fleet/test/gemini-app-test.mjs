import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { prepareDesktopSnapshot, answer, checkDesktopFlags, cleanupDesktop, dispatchTurn, runDesktop, verifyMount } from '../src/gemini-app.mjs';
import { processCommand } from '../src/pid.mjs';
import { appendInbox, deferredMessages } from '../src/inbox.mjs';
import { splitShortArgs } from '../src/shortcuts.mjs';
import { acquireSlot, registerQueue, setSlotState, desktopBusy } from '../src/queue.mjs';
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
  assert.throws(() => verifyMount(tmpdir(), mount, root), /任务目录不在/);
  assert.throws(() => verifyMount(home, { ...mount, connected_folders: [root, join(home, root.split('/').at(-1))] }, root), /同名/);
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
    status: 'running', pid: process.pid, childPid: process.pid, command: processCommand(process.pid),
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
    status: 'running', pid: process.pid, childPid: process.pid, command: processCommand(process.pid),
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
  // Review snapshots use the actual CLI and git. Only the model boundary is a fixture.
  mkdirSync(join(home, 'PROJECT/kcsx/macmini'), { recursive: true });
  const parent = realpathSync(join(home, 'PROJECT/kcsx/macmini'));
  const outside = join(root, 'outside'), inside = join(parent, 'inside');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  for (const dir of [outside, inside]) {
    mkdirSync(dir);
    git(dir, 'init', '-q');
    for (const text of ['candidate', 'later']) {
      writeFileSync(join(dir, 'README.md'), text);
      git(dir, 'add', 'README.md');
      git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', text);
    }
  }
  const sha = git(outside, 'rev-parse', 'HEAD^');
  const capture = join(root, 'launch.json'), bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'fleet'), `#!/usr/bin/env python3
import sys,json,os
if sys.argv[1]=='status':
    print(json.dumps([dict(name="retry-app",runId="old-app",status="failed")]) if os.path.exists(os.environ['FAILED']) else '[]')
else:
    assert sys.argv[1]=='gemini-app'
    with open(os.environ['CAPTURE'],'x') as f: json.dump(sys.argv[1:], f)
`, { mode: 0o755 });
  const oldReport = join(root, 'prior.md');
  const invoke = (repo, args) => spawnSync(join(import.meta.dirname, '../bin/fleet-go'), args, {
    env: { ...env, PATH: bin + ':' + env.PATH, CAPTURE: capture, FAILED: oldReport, FLEET_GO_NO_EXEC: '1' },
    encoding: 'utf8', input: '## 入口\n仓库: ' + repo + '\n## 验收\n只读摘要\n',
  });
  const readArgs = ['new','retry-app','--to','gemini-app','--auth','review','--action','只读','--goal','只读摘要','--body','-', '--report',oldReport];
  const local = invoke(inside, [...readArgs, '--dry-run']);
  assert.equal(local.status, 0, local.stderr);
  assert(local.stderr.includes('--cwd ' + inside), local.stderr);
  assert(!local.stderr.includes('--desktop-source'));
  const planned = join(parent, '.gemini-worktrees/outside/retry-app');
  const previewRead = invoke(outside, [...readArgs, '--dry-run']);
  assert.equal(previewRead.status, 0, previewRead.stderr);
  assert(previewRead.stderr.includes('--cwd ' + planned), previewRead.stderr);
  assert(previewRead.stderr.includes(git(outside, 'rev-parse', 'HEAD')));
  assert(!existsSync(planned));
  // Research can inherit its project from cwd and have no repository entry.
  mkdirSync(join(outside, '.agent-fleet'));
  const research = spawnSync(join(import.meta.dirname, '../bin/fleet-go'), [
    'new', 'web-research', '--to', 'gemini-app', '--auth', 'readonly-web',
    '--action', '调研', '--goal', '核对公开资料', '--body', '-', '--dry-run',
  ], { cwd: outside, env, encoding: 'utf8', input: '## 验收\n核对公开资料\n' });
  assert.equal(research.status, 0, research.stderr);
  assert(research.stderr.includes('--cwd ' + join(parent, '.gemini-worktrees/outside/web-research')), research.stderr);
  assert(research.stderr.includes('--desktop-revision ' + git(outside, 'rev-parse', 'HEAD')), research.stderr);
  const first = invoke(outside, [...readArgs, '--candidate-sha', sha]);
  assert.equal(first.status, 0, first.stderr);
  const original = JSON.parse(readFileSync(capture));
  assert.equal(original[original.indexOf('--desktop-revision') + 1], sha);
  assert.equal(original[original.indexOf('--cwd') + 1], planned);
  rmSync(capture);
  writeFileSync(oldReport, '## 结论\n受阻，原报告。');
  const again = ['relaunch', original[1]];
  const refused = invoke(outside, again);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--new-session/);
  assert(!existsSync(capture));
  const retry = invoke(outside, [...again, '--new-session']);
  assert.equal(retry.status, 0, retry.stderr);
  const launched = JSON.parse(readFileSync(capture));
  const { flags: retryFlags } = splitShortArgs(launched);
  const meta = JSON.parse(readFileSync(original[1].replace(/\.md$/, '.json')));
  assert.equal(meta.report, retryFlags.report);
  assert.notEqual(meta.report, oldReport);
  assert(!readFileSync(original[1], 'utf8').includes(oldReport));
  assert(readFileSync(original[1], 'utf8').includes(meta.report));
  assert.equal(retryFlags.cwd, planned);
  const remove = prepareDesktopSnapshot(retryFlags, parent);
  assert.equal(git(planned, 'rev-parse', 'HEAD'), sha);
  assert.equal(readFileSync(join(planned, 'README.md'), 'utf8'), 'candidate');
  assert.throws(() => prepareDesktopSnapshot(retryFlags, parent));
  assert.equal(readFileSync(join(outside, 'README.md'), 'utf8'), 'later');
  const current = { model, runId: 'retry-app-run', name: 'retry-app', actions: ['只读'], status: 'running', detach: true,
    pid: process.pid, childPid: process.pid, command: processCommand(process.pid), reportPath: meta.report };
  process.env.FLEET_DETACHED_RUN_ID = current.runId;
  const save = () => writeFileSync(join(root, current.runId + '.json'), JSON.stringify(current));
  save();
  await registerQueue(current);
  assert(await acquireSlot(current.runId));
  await registerQueue({ model, name: 'second-app', runId: 'second-app', actions: ['只读'] });
  const messages = [];
  process.send = msg => messages.push(msg);
  calls.length = 0;
  const frames = ['busy','personal','ready'];
  const collected = await runDesktop({ cwd: planned, prompt: '检查版本', reportPath: meta.report }, {
    ...driver, ax: async req => {
      if (req.action !== 'observe') return driver.ax(req);
      assert.equal(req.cid, cid);
      assert.equal(await acquireSlot('second-app'), false);
      assert(!existsSync(meta.report));
      const next = frames.shift();
      if (next === 'busy') return { busy: true };
      if (next === 'personal') return { unavailable: true };
      assert.equal(next, 'ready');
      const stamp = req.marker + '-1';
      return { text: stamp + ' START\n## 结论\n完成，重派成功。\n' + stamp + ' END' };
    },
  });
  assert.equal(collected.ok, true, collected.error);
  assert.deepEqual(messages.slice(1), [{ desktopWaiting:true }, { desktopWaiting:false }]);
  assert.deepEqual(calls, ['select','read','send']);
  assert.equal(readFileSync(oldReport, 'utf8'), '## 结论\n受阻，原报告。');
  assert.equal(readFileSync(meta.report, 'utf8'), '## 结论\n完成，重派成功。');
  Object.assign(current, { status:'done', desktopReceipt: messages[0].desktopReceipt,
    finishedAt:new Date().toISOString(), desktopCleanup:'pending' });
  save();
  assert.equal(await acquireSlot('second-app'), false);
  assert.equal(await cleanupDesktop(current, driver), cid);
  assert.deepEqual(calls, ['select','read','send','delete']);
  remove();
  assert(!existsSync(planned));
  assert(!git(outside, 'worktree', 'list', '--porcelain').includes(planned));
  current.desktopCleanup = 'verified';
  save();
  assert(await acquireSlot('second-app'));
  await setSlotState('second-app','done');
  console.log('PASS gemini-app: 3 snapshots, slot retained through cleanup, pinned read-only checkout removed, one new report and original preserved');
  console.log('PASS gemini-app: CLI, orders, concurrency, Carbon, same-session say, report and terminal deletion');
} finally {
  rmSync(root, { recursive: true, force: true });
}
