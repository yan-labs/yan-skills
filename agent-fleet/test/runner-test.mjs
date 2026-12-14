import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedFiles, command, quickTests, run, schedule } from './run.mjs';
import { detachParts, shortcutChildren, suites } from './suites.mjs';

const all = Object.values(suites).flat();
assert.equal(new Set(all).size, all.length);
assert.deepEqual(new Set(schedule(all).map(task => task.split('#')[0])), new Set([...all, ...shortcutChildren]));
assert.equal(new Set(schedule(all)).size, all.length - 1 + detachParts.length + shortcutChildren.length);
assert.deepEqual(command('detach-test.mjs#queue'), [process.execPath, 'test/detach-test.mjs', 'queue']);
assert.deepEqual(command('shortcuts-test.mjs'), [process.execPath, 'test/shortcuts-test.mjs', '--separate']);
assert.deepEqual(new Set(schedule(['shortcuts-test.mjs'])), new Set(['shortcuts-test.mjs',
  'codex-steer-test.mjs', 'grok-runner-test.mjs', 'grok-control-test.mjs']));
for (const file of [...all, ...shortcutChildren]) assert.ok(existsSync(join('test', file)), file);
assert.deepEqual(command('routing-test.py'), ['python3', 'test/routing-test.py']);
assert.deepEqual(command('agy-park-test.mjs'), [process.execPath, '--test', 'test/agy-park-test.mjs']);
assert.deepEqual(command('openai-park-test.mjs'), [process.execPath, '--test', 'test/openai-park-test.mjs']);
assert.ok(quickTests([]).includes('smoke-test.mjs'));
assert.deepEqual(quickTests(['skill/references/operations.md']), quickTests([]));
const selection = quickTests(['src/queue.mjs', 'src/review_record.py', 'test/fixtures/legacy-queue.mjs',
  'test/queue-lock-test.mjs', 'src/auto-fallback.py', 'bin/fleet-watch.py']);
for (const file of ['queue-lock-test.mjs', 'review-record-test.py', 'auto-fallback-test.py',
  'auto-fallback-test.mjs', 'watch-durable-test.py']) assert.ok(selection.includes(file), file);
assert.equal(selection.length, new Set(selection).size);
assert.ok(!selection.includes('fleet-go-test.mjs'));
assert.ok(quickTests(['test/fixtures/legacy-queue.mjs']).includes('queue-lock-test.mjs'));
assert.ok(quickTests(['test/grok-runner-test.mjs']).includes('shortcuts-test.mjs'));
assert.ok(quickTests(['src/github-guard.py']).includes('actions-relay-runtime-test.mjs'));
assert.deepEqual(quickTests(['test/runner-test.mjs']), quickTests([]));

const repo = mkdtempSync(join(tmpdir(), 'diff-'));
try {
  const cwd = join(repo, 'agent-fleet');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo });
  mkdirSync(cwd);
  git('init', '-q');
  for (const name of ['a', 'b', 'c']) writeFileSync(join(cwd, name), name);
  git('add', '.');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(join(cwd, 'a'), 'branch');
  git('commit', '-qam', 'change');
  renameSync(join(cwd, 'b'), join(cwd, 'renamed'));
  git('add', '.');
  writeFileSync(join(cwd, 'c'), 'unstaged');
  writeFileSync(join(cwd, 'new file'), 'new');
  writeFileSync(join(repo, 'unrelated'), 'outside');
  assert.deepEqual(changedFiles(cwd).sort(), ['a', 'b', 'c', 'new file', 'renamed']);
} finally {
  rmSync(repo, { recursive: true, force: true });
}

const seen = [];
let active = 0, peak = 0;
const failed = await run(['slow', 'watch-contention-test.py', 'broken', 'park-job-wake-test.mjs', 'last'], 2, async file => {
  if (file === 'watch-contention-test.py' || file === 'park-job-wake-test.mjs') {
    assert.equal(active, 0);
    assert.equal(seen.length, file === 'park-job-wake-test.mjs' ? 3 : 4);
  }
  seen.push(file);
  peak = Math.max(peak, ++active);
  await new Promise(resolve => setImmediate(resolve));
  active--;
  return file !== 'broken';
});
assert.equal(peak, 2);
assert.deepEqual(seen.sort(), ['broken', 'last', 'park-job-wake-test.mjs', 'slow', 'watch-contention-test.py']);
assert.deepEqual(failed, ['broken']);
