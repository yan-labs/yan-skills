import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executorEnv } from '../src/env.mjs';
import { remainingWork, reportContinuation, grantsFromAuth } from '../src/code-continue.mjs';
import { buildBrief } from '../src/brief.mjs';
import { recordRun, readLedger, buildRow, LedgerIndex } from '../src/ledger.mjs';
import { dispatchBoard } from '../src/dispatch-board.mjs';
import { watchRequest } from '../src/yield.mjs';

const root = mkdtempSync(join(tmpdir(), 'less-wake-'));
Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: root, AGENT_FLEET_LEDGER: join(root, 'ledger.jsonl'),
  FLEET_WATCH_DIR: join(root, '.watch'), FLEET_LINE: '', FLEET_NO_ARCHIVE_SWEEP: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
function call(cmd, args, input = '') {
  const result = spawnSync(cmd, args, { env: executorEnv(), encoding: 'utf8', input, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return result;
}
const fleet = (...args) => call(process.execPath, ['bin/agent-fleet.mjs', ...args]).stdout;
test('progress stays silent until decision and is recorded', () => {
  const run = { detach: true, runId: 'demo', name: 'demo', status: 'running', model: 'codex', startedAt: new Date().toISOString() };
  writeFileSync(join(root, 'demo.json'), JSON.stringify(run));
  const signal = kind => JSON.parse(fleet('signal', '--run', 'demo', '--kind', kind, '第一步完成'));
  const progress = signal('progress');
  assert.equal(existsSync(join(root, 'demo.asks')), false);
  assert.equal(JSON.parse(readFileSync(join(root, 'demo.progress'))).id, progress.id);
  assert.deepEqual(dispatchBoard()[0].asks, []); // 终态监听也不能补发进度
  assert.deepEqual(watchRequest('wait-events', { run: 'demo' }), []);
  assert.equal(JSON.parse(fleet('ls', '--json'))[0].lastProgress.text, '第一步完成');
  assert.deepEqual(JSON.parse(fleet('asks', '--pending', '--json')), []);
  const wait = () => spawnSync(process.execPath, ['bin/agent-fleet.mjs','wait','--any','demo','--timeout','1'], { env: executorEnv(), encoding: 'utf8', timeout: 6000 });
  const silent = wait();
  assert.equal(silent.status, 1, silent.stderr);
  assert.equal(silent.stdout, '');
  const decision = signal('decision');
  assert.equal(JSON.parse(wait().stdout).signals[0].id, decision.id);
  recordRun({ ...run, status: 'done', finishedAt: new Date().toISOString() });
  assert.equal(readLedger()[0].progress[0].id, progress.id);
});

let n = 0;
const dispatch = (args, body = '检查文档') => call('bin/fleet-go', ['new', 'wish-' + n++, '--to', 'gpt', '--on', 'local',
  '--local-reason', 'test', '--auth', 'review', '--action', '只读', '--goal', '核对', '--body', '-', '--scene', 'none', ...args], body);
test('line wish is reused, missing only warns once, previews never register', () => {
  const wish = '1 万倍：搜索在一秒内完成';
  const generate = ['--line', 'search', '--no-launch'];
  dispatch(['--line', 'search', '--dry-run', '--wish', wish]);
  assert.match(dispatch(generate).stderr, /--line search --wish/);
  assert.doesNotMatch(dispatch(generate).stderr, /--wish|许愿目标/);
  dispatch([...generate, '--wish', wish]);
  const preview = dispatch(['--line', 'search', '--dry-run']);
  assert.equal(preview.stdout.split(wish).length, 2);
  assert.match(preview.stderr, /✓.*许愿目标/);
  const override = dispatch(['--line', 'search', '--dry-run'], '# 许愿\n100 倍提速');
  assert.ok(!override.stdout.includes(wish));
  assert.ok(!dispatch(['--line', 'other', '--dry-run']).stdout.includes(wish));
});
test('wish heading requires content', () => {
  for (const title of ['# 许愿', '#### **许愿**', '## 许愿（100 倍）']) {
    assert.match(dispatch(['--dry-run'], title + '\n100 倍提速').stderr, /✓.*许愿目标/);
  }
  assert.match(dispatch(['--dry-run'], '# 许愿\n# 入口\n核对文档').stderr, /✗.*许愿目标/);
});
test('both executor prompts use the same acceptance rule', () => {
  for (const file of ['skill/templates/blocks/ambition.md', 'src/fleet-go.py']) {
    assert.ok(readFileSync(file, 'utf8').includes('最低 100 倍，往上 1000 倍、1 万倍；只抬高效果，不扩大范围；验收看怎样算过，不看倍数'));
  }
});

test('partial delivery retains external items without counting a failure', () => {
  const facts = grantsFromAuth(['local-commit'], ['推送']);
  const conclusion = '部分完成。已推送。';
  const state = { conclusion, report: '## 结论\n' + conclusion + '\n- 没做什么：未合入、部署、装服务。\n## 剩余项\n- 等待派单方复核' };
  assert.deepEqual(reportContinuation(state, null, '工作', facts), []);
  const original = { conclusion, report: '- 没做什么：未合入、部署、装服务或改动真实台账、任务、监听和定时任务。单任务监督器本身死亡时不自动重建执行现场。' };
  assert.deepEqual(reportContinuation(original, null, '不碰正在跑的单、监听、定时任务和真实台账。', facts), []);
  const remainingItems = remainingWork(state, facts).items;
  assert.deepEqual(remainingItems, ['等待派单方复核', '未合入、部署、装服务']);
  const result = { ok: true, result: '已推送代码，剩余工作交派单方。', reportConclusion: conclusion, remainingItems };
  const brief = buildBrief(result);
  assert.equal(brief.verdict, 'ok');
  const row = buildRow({ runId: 'external-items', status: 'done', brief }, new LedgerIndex());
  assert.equal(row.outcome, 'partial');
  assert.equal(row.verdict, 'partial');
  assert.equal(row.failureReason, null);
  assert.equal(row.failureCategory, null);
  assert.equal(row.failureEvidence, null);
  assert.deepEqual(row.remainingItems, remainingItems);
  for (const todo of ['本地测试', '推送功能分支', '本地测试、部署']) {
    assert.ok(reportContinuation({ ...state, report: state.report + '\n- ' + todo }, null, '工作', facts).length);
  }
  assert.equal(buildBrief({ ...result, continueRequired: true }).verdict, 'partial');
});
test('new blocks auth gaps, supports FLEET_GATE_SKIP, and respects negative boundaries', () => {
  const rejects = join(root, 'gate1-rejects.jsonl');
  const tryDispatch = (args, body, extra = {}) => spawnSync('bin/fleet-go', ['new', 'auth-gate-' + n++, '--to', 'gpt', '--on', 'local',
    '--local-reason', 'test', '--write', root, '--body', '-', '--scene', 'none', '--dry-run', ...args],
    { env: { ...executorEnv(), AGENT_FLEET_GATE_REJECTS: rejects, ...extra }, encoding: 'utf8', input: body, timeout: 15000 });
  const preview = (goal, body, action = '本地提交', auth = 'local-commit', extra = {}) =>
    tryDispatch(['--auth', auth, '--action', action, '--goal', goal], body, extra);

  // 缺授权报错退出，且只报一次
  const blocked = preview('提交并推送', '开 PR，合入 main，部署生产。');
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.equal(blocked.stderr.split('\n').filter(line => line.includes('缺授权或动作声明')).length, 1);
  assert.match(blocked.stderr, /生产部署需/);

  const combo = preview('交付', '推送、开 PR、合入、部署');
  assert.equal(combo.status, 1, combo.stderr);
  assert.match(combo.stderr, /部署需/);

  const pushOnly = preview('推送功能分支', '不合入、不部署。');
  assert.equal(pushOnly.status, 1, pushOnly.stderr);
  assert.match(pushOnly.stderr, /推送缺许可/);

  // 反例①：brief 写「推送分支并开草稿 PR」配 --auth local 必须被拦
  const localPushPr = preview('修缺陷', '推送分支并开草稿 PR。', '改代码', 'local');
  assert.equal(localPushPr.status, 1, '反例①必须失败：local 授权不得派出推送并开草稿 PR');
  assert.match(localPushPr.stderr, /开 PR缺许可/);

  // 反例⑤：只在硬边界里写「不推送、不开 PR」的只读单必须放行
  const readonlyNeg = preview('核对代码', '## 硬边界\n只读，不推送、不开 PR。', '只读', 'review');
  assert.equal(readonlyNeg.status, 0, readonlyNeg.stderr);
  assert.doesNotMatch(readonlyNeg.stderr, /缺授权或动作声明/);

  for (const body of ['部署、合并到环境分支、删除，仍只通知。', '部署、删除及付款属于受控动作。', '部署测试，不自动执行。']) {
    const result = preview('修复流程', body, '修复、本地提交、推送功能分支并开 PR');
    assert.equal(result.status, 0, result.stderr);
  }

  // 否定边界与足够授权放行（含 --auth local-commit --action 推送 开 PR，不误拦）
  assert.equal(preview('不要推送、开 PR', '不合并、不部署。禁止推送和部署。核对部署脚本。').status, 0);
  assert.equal(preview('提交并推送', '开 PR，不合入。', '提交、推送并开 PR').status, 0);
  assert.equal(preview('提交并推送', '开草稿 PR，不合入。', '推送').status, 0);

  // FLEET_GATE_SKIP 放行并把原因写入现有 gate-rejects.jsonl
  const skipped = preview('修缺陷', '推送分支并开草稿 PR。', '改代码', 'local', { FLEET_GATE_SKIP: '紧急验证放行' });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stderr, /已按 FLEET_GATE_SKIP 跳过缺授权拦截（原因：紧急验证放行）/);
  const rows = readFileSync(rejects, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.stage === 'gate-skip' && row.category === 'auth-gap' && row.reason.includes('紧急验证放行')));
});
test('Git defaults go through the same metadata and brief renderer', () => {
  call('git', ['init', root]);
  call('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', 'fixture']);
  const entry = '\n## 入口\n仓库: ~/\n';
  const pushScope = '推送范围：只推本单功能分支并开 PR，不合并、不推环境分支。';
  const dispatchGit = (flags, body, mode = '--dry-run') => spawnSync('bin/fleet-go',
    ['new', 'git-default-' + n++, '--to', 'gpt', '--on', 'local', '--write', root,
      '--scene', 'none', '--body', '-', mode, ...flags],
    { env: { ...executorEnv(), FLEET_STRICT: '', FLEET_GATE_SKIP: '' }, encoding: 'utf8', input: body + entry });

  for (const [flags, body, push] of [
    [[], '动作: 改代码\n## 目标\n提交、推送功能分支并开 PR。', true],
    [['--auth', 'push'], '动作: 改代码\n## 目标\n修复缺陷。', true],
    [[], '动作: 改代码 / 本地提交\n## 目标\n修复缺陷。', false],
    [[], '动作: 改代码 / 推送功能分支并开 PR\n## 目标\n修复缺陷。', true],
  ]) {
    const result = dispatchGit(flags, body, '--no-launch');
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stderr.match(/已自动补默认推送授权/g) || []).length, 1);
    const path = result.stdout.match(/已生成：(.+)/)[1].trim();
    const meta = JSON.parse(readFileSync(path.replace(/\.md$/, '.json'), 'utf8'));
    const brief = readFileSync(path, 'utf8');
    assert.deepEqual(meta.auth, ['local-commit']);
    assert.deepEqual(meta.grants.auth, meta.auth);
    assert.equal(meta.grants.commit, true);
    assert.equal(meta.grants.push, push);
    assert.equal(meta.grants.actions.includes('推送'), push);
    assert.match(brief, /本地开发授权（`local-commit`）/);
    assert.equal(brief.includes(pushScope), push);
    assert.doesNotMatch(brief, /允许动作行要求的分支推送/);
    const actions = [...brief.matchAll(/^动作: (.*)$/gm)];
    assert.equal(actions.length, 1);
    assert.equal(actions[0][1].includes('推送'), push);
  }

  for (const [flags, body, expected] of [
    [[], '部署到测试。', /部署需/],
    [[], '部署到生产。', /生产部署需/],
    [['--review'], '', /开 PR缺许可/],
    [['--auth', 'review'], '', /开 PR缺许可/],
    [['--auth', 'paid', '--action', '改代码'], '', /开 PR缺许可/],
    [['--action', '改代码 / 付费'], '', /付费需 --auth paid/],
    [[], '执行付费调用验证。', /付费需 --auth paid/],
    [['--auth', 'push', '--action', '改代码 / 付费'], '', /付费需 --auth paid/],
    [['--action', '只读'], '', /开 PR缺许可/],
    [['--auth', 'readonly-web'], '', /开 PR缺许可/],
    [[], '## 硬边界\n不推送。', /开 PR缺许可/],
    [['--action', '改代码 / 不提交'], '', /开 PR缺许可/],
    [[], '只在本地修改。', /开 PR缺许可/],
    [[], '推送到 origin/main。', /开 PR缺许可/],
    [[], '推送代码到 main。', /开 PR缺许可/],
    [[], '推送到main并开PR。', /开 PR缺许可/],
    ...['test-oversea', 'ai-dev', 'ai-dev-oversea', 'dev', 'pre'].map(branch =>
      [[], '推送到 ' + branch + '。', /开 PR缺许可/]),
    ...['推到 test-oversea', '推至 feature/custom', '推送代码到 main', 'push origin feature/custom',
      '推送 feature/custom', '推送（到 feature/custom）', '推 custom', '推main'].map(action =>
      [['--action', '改代码 / ' + action], '', /开 PR缺许可/]),
    [[], '合入测试分支。', /开 PR缺许可/],
    [[], '不部署并合入 main。', /开 PR缺许可/],
    [[], 'git push --mirror。', /开 PR缺许可/],
  ]) {
    const result = dispatchGit(['--goal', '开 PR。', ...flags], body);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /已自动补默认推送授权|推送缺许可.*(?:部署|付费)/);
  }

  const paymentPage = dispatchGit([], '动作: 改代码 / 付费\n## 目标\n- 付款页按钮改颜色', '--no-launch');
  assert.equal(paymentPage.status, 0, paymentPage.stderr);
  assert.doesNotMatch(paymentPage.stderr, /已自动补默认推送授权/);
  const paymentPath = paymentPage.stdout.match(/已生成：(.+)/)[1].trim();
  assert.equal(JSON.parse(readFileSync(paymentPath.replace(/\.md$/, '.json'), 'utf8')).grants.paid, false);

  const paidAmend = spawnSync('bin/fleet-go', ['amend', paymentPath, '补推送并开 PR。', '--auth', 'push'],
    { env: executorEnv(), encoding: 'utf8' });
  assert.equal(paidAmend.status, 1, paidAmend.stderr);
  assert.match(paidAmend.stderr, /付费需 --auth paid/);
  assert.doesNotMatch(paidAmend.stderr, /已自动补默认推送授权|推送缺许可/);
  assert.equal(JSON.parse(readFileSync(paymentPath.replace(/\.md$/, '.json'), 'utf8')).grants.push, false);

  const paymentCopy = dispatchGit(['--goal', '开 PR。'], '动作: 改代码\n付款页按钮改颜色。');
  assert.equal(paymentCopy.status, 0, paymentCopy.stderr);
  assert.match(paymentCopy.stdout, /只推本单功能分支/);

  const created = dispatchGit([], '动作: 改代码\n## 目标\n修复缺陷。', '--no-launch');
  assert.equal(created.status, 0, created.stderr);
  const path = created.stdout.match(/已生成：(.+)/)[1].trim();
  const amended = call('bin/fleet-go', ['amend', path, '补开 PR。', '--auth', 'push']);
  assert.match(amended.stderr, /已自动补默认推送授权/);
  const revised = JSON.parse(readFileSync(path.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(revised.grants.auth, ['local-commit']);
  assert.equal(revised.grants.push, true);
  assert.match(readFileSync(path, 'utf8'), /^动作: .*推送功能分支/m);

  assert.ok(readFileSync(path, 'utf8').includes(pushScope));

  call('bin/fleet-go', ['amend', path, '补充验收。']);
  assert.ok(readFileSync(path, 'utf8').includes(pushScope));
  call('bin/fleet-go', ['amend', path, '收窄权限。', '--action', '改代码 / 不推送']);
  assert.ok(!readFileSync(path, 'utf8').includes(pushScope));

  const bodyFile = join(root, 'batch-body.md');
  writeFileSync(bodyFile, '动作: 改代码\n## 目标\n推送功能分支并开 PR。' + entry);
  const manifest = join(root, 'manifest.json');
  writeFileSync(manifest, JSON.stringify([['git-default-batch', '--to', 'gpt', '--on', 'local',
    '--write', root, '--scene', 'none', '--body', bodyFile]]));
  const batch = call('bin/fleet-go', ['new', '--batch', manifest, '--dry-run']);
  assert.match(batch.stderr, /已自动补默认推送授权/);
});
test('cursor groups five events across reconnects at exactly two minutes, alerts bypass it', () => {
  call('python3', ['-B', '-c', `
import runpy, sqlite3, sys
sys.path.insert(0, "src")
store = runpy.run_path('src/watch-store.py')
db = sqlite3.connect(':memory:')
db.row_factory = sqlite3.Row
cursor = store['dispatch_wait_cursor']
db.executescript(store['SCHEMA'])
def scan(at, events, preview=False):
    cursor.__globals__['millis'] = lambda: at
    return cursor(db, 'owner', 0, events, preview, 120000)
assert scan(1000, ['first']) == ['first']
burst = [str(i) for i in range(5)]
assert scan(1200, burst) == []
assert scan(1400, ['alert:urgent']) == ['alert:urgent']
assert scan(120999, burst) == []
assert scan(121000, burst, True) == burst
assert scan(121000, burst) == burst
assert scan(242000, burst) == []
assert scan(242001, ['isolated']) == ['isolated']
# Managers batch ordinary asks; urgent ones still wake them at once.
def manager(at, events, urgent=()):
    cursor.__globals__['millis'] = lambda: at
    return cursor(db, 'manager', 0, events, interval=600000, urgent=urgent, batchAsks=True)
assert manager(1000, ['ask:r:1']) == ['ask:r:1']
assert manager(2000, ['ask:r:2']) == []
assert manager(3000, ['ask:r:2', 'ask:r:3'], ['ask:r:3']) == ['ask:r:2', 'ask:r:3']
assert manager(4000, ['ask:r:4']) == []
assert manager(603000, ['ask:r:4']) == ['ask:r:4']
# One listener can finish both scans before its peer reads the board.
events = ['terminal:r', 'ask:r:q']
before = cursor(db, 'pair', 0, attach=True)
assert cursor(db, 'pair', 0, events) == events
for event in events:
    assert cursor(db, 'pair', events=[event], preview=True, interval=600000, **before) == [event]
after = cursor(db, 'pair', 0, attach=True)
assert cursor(db, 'pair', events=events, preview=True, **after) == []
`]);
});

test('executor returns external work once, resumes an unfinished local test', async () => {
  const { runCode } = await import('../src/code-runner.mjs');
  const codexBin = join(root, 'fake.cjs');
  writeFileSync(codexBin, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  const report = process.env.REPORT_FILE;
  const first = !fs.existsSync(report);
  const text = first ? '部分完成。' : '完成。';
  fs.writeFileSync(report, '## 结论\\n' + text + (first ? '\\n## 未完成\\n' + process.env.TODO : ''));
  fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], text);
  console.log(JSON.stringify({type:'thread.started',thread_id:'fixture'}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'true',exit_code:0}}));
  console.log(JSON.stringify({type:'turn.completed'}));
});`, { mode: 0o700 });
  process.env.FLEET_CODEX_BACKEND = 'exec';
  for (const [todo, count] of [['合入、部署、装服务', 0], ['本地测试', 1]]) {
    const reportPath = join(root, 'report-' + count + '.md');
    Object.assign(process.env, { REPORT_FILE: reportPath, TODO: todo });
    const result = await runCode({ codexBin, cwd: root, reportPath, prompt: '授权块：local-commit\n动作：推送\n\n## 目标\n修复问题' });
    assert.equal(result.continueCount, count);
    const brief = buildBrief(result);
    assert.equal(brief.verdict, 'ok');
    assert.deepEqual(brief.remainingItems, count ? undefined : [todo]);
  }
});

test('batch-asks holds ordinary asks and returns urgent or release asks at once', () => {
  const env = { ...executorEnv(), FLEET_OWNER: 'group-ui' };
  const start = name => writeFileSync(join(root, name + '.json'), JSON.stringify({ detach: true, runId: name, name, taskId: name,
    dispatchOwner: 'group-ui', status: 'running', model: 'codex', pid: process.pid, startedAt: new Date().toISOString() }));
  const signal = (run, ...extra) => JSON.parse(fleet('signal', '--run', run, '--kind', 'challenge', ...extra, '换个做法'));
  const wait = () => {
    const result = spawnSync(process.execPath, ['bin/agent-fleet.mjs', 'wait', '--owner', 'group-ui', '--follow', '--batch-asks', '--local', '--timeout', '1'],
      { env, encoding: 'utf8', timeout: 15000 });
    const event = JSON.parse(result.stdout);
    assert.match(event.rehang, /--batch-asks/);
    assert.match(result.stderr, /【决策提示】[\s\S]*1\. \*\*到底替用户解决什么[\s\S]*5\. \*\*定了就落地/);
    return event.events.flatMap(item => (item.signals || []).map(ask => ask.id));
  };
  start('coder'); start('web-prod');
  const first = signal('coder');
  assert.deepEqual(wait(), [first.id]);
  const ordinary = signal('coder');
  assert.deepEqual(wait(), []);
  const urgent = signal('coder', '--urgent');
  assert.equal(urgent.urgent, true);
  assert.deepEqual(wait().sort(), [ordinary.id, urgent.id].sort());
  const release = signal('web-prod');
  assert.deepEqual(wait(), [release.id]);
  const claim = owner => spawnSync(process.execPath, ['bin/agent-fleet.mjs', 'claim', 'coder', '--to', 'group-ops'],
    { env: { ...env, FLEET_OWNER: owner }, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(claim('stranger').status, 0);
  const moved = claim('group-ui');
  assert.equal(moved.status, 0, moved.stderr);
  const names = owner => JSON.parse(fleet('ls', '--json', '--owner', owner)).map(row => row.name);
  assert.deepEqual(names('group-ops'), ['coder']);
  assert.ok(!names('group-ui').includes('coder'));
});
