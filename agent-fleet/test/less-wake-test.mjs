import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.equal(JSON.parse(readFileSync(join(root, 'demo.asks'))).id, progress.id);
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
  assert.deepEqual(row.remainingItems, remainingItems);
  for (const todo of ['本地测试', '推送功能分支', '本地测试、部署']) {
    assert.ok(reportContinuation({ ...state, report: state.report + '\n- ' + todo }, null, '工作', facts).length);
  }
  assert.equal(buildBrief({ ...result, continueRequired: true }).verdict, 'partial');
});
test('new warns once without blocking, respecting action and negative boundaries', () => {
  const preview = (goal, body, action = '本地提交') => dispatch(['--dry-run', '--auth', 'local-commit', '--action', action, '--goal', goal], body).stderr;
  const hint = preview('提交并推送', '开 PR，合入 main，部署生产。');
  assert.equal(hint.split('\n').filter(line => line.includes('缺授权或动作声明')).length, 1);
  assert.match(hint, /推送需.*开 PR 需.*合入需.*部署需/);
  assert.doesNotMatch(preview('不要推送、开 PR', '不合并、不部署。禁止推送和部署。核对部署脚本。'), /缺授权或动作声明/);
  assert.doesNotMatch(preview('提交并推送', '开 PR，不合入。', '提交、推送并开 PR'), /缺授权或动作声明/);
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
`]);
});
