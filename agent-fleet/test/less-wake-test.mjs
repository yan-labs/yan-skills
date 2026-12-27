import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordRun, readLedger } from '../src/ledger.mjs';
import { dispatchBoard } from '../src/dispatch-board.mjs';
import { watchRequest } from '../src/yield.mjs';

const root = mkdtempSync(join(tmpdir(), 'less-wake-'));
Object.assign(process.env, { HOME: root, AGENT_FLEET_RUNS_DIR: root, AGENT_FLEET_LEDGER: join(root, 'ledger.jsonl'),
  FLEET_WATCH_DIR: join(root, '.watch'), FLEET_LINE: '', FLEET_NO_ARCHIVE_SWEEP: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
function call(cmd, args, input = '') {
  const result = spawnSync(cmd, args, { encoding: 'utf8', input, timeout: 15000 });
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
  const wait = () => spawnSync(process.execPath, ['bin/agent-fleet.mjs','wait','--any','demo','--timeout','1'], { encoding: 'utf8', timeout: 6000 });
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
