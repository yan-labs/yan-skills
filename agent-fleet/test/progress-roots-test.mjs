// 误判无进展的回归：任务目录不动，执行者在本单登记的另一个工作树里提交、或经 push-head 推送，都必须算进展；
// 没登记的工作树（别的单的、顺路看过的）不参与判定。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as progressApi from '../src/code-continue.mjs';
import { continuationProgress, CONTINUE_PROMPT, pushReceiptCount, readContinuationState, registeredWorkRoots } from '../src/code-continue.mjs';
import { deliverSay } from '../src/control.mjs';
import { deferredMessages } from '../src/inbox.mjs';

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'progress-roots-')));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
try {
  const task = join(scratch, 'task'), work = join(scratch, 'work'), runs = join(scratch, 'runs'), plain = join(scratch, 'plain');
  for (const dir of [task, work, runs, plain]) mkdirSync(dir);
  for (const dir of [task, work]) { git(dir, 'init', '-q'); writeFileSync(join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'init'); }
  const runId = 'run-under-test';
  const extra = { roots: [work], runsDir: runs, runId };
  const read = (cwd = task, more = extra) => readContinuationState(cwd, null, '', null, null, null, more);

  // 1. 什么都没变：不算进展。
  const base = read();
  assert.equal(continuationProgress(base, read()).progress, false, '没有任何变化不应算进展');

  // 2. 只在另一个 worktree 里改文件、再提交：任务目录的 HEAD 和文件都没变，仍然算进展。
  writeFileSync(join(work, 'b.txt'), 'b\n');
  const dirty = read();
  let progress = continuationProgress(base, dirty);
  assert.equal(progress.commits, false); assert.equal(progress.files, false);
  assert.equal(progress.workRoots, true, '其他工作仓的未提交改动算进展');
  assert.equal(progress.progress, true);

  // 2b. 连续编辑同一个未跟踪文件：文件名和 git diff HEAD 都不变，仍然算进展。
  writeFileSync(join(work, 'b.txt'), 'b 第二次编辑，内容更长\n');
  const edited = read();
  assert.equal(continuationProgress(dirty, edited).workRoots, true, '同一未跟踪文件的后续编辑算进展');
  assert.equal(continuationProgress(edited, read()).progress, false, '没再动就不算');

  git(work, 'add', '.'); git(work, 'commit', '-qm', 'work');
  const committed = read();
  assert.equal(continuationProgress(edited, committed).workRoots, true, '其他工作仓的新提交算进展');
  assert.equal(continuationProgress(committed, read()).progress, false);

  // 3. push-head 推送回执算进展；别的 run 的回执不算。
  writeFileSync(join(runs, 'other-run.push-aaaa.json'), '{}');
  assert.equal(continuationProgress(committed, read()).progress, false);
  writeFileSync(join(runs, runId + '.push-bbbb.json'), '{}');
  assert.equal(pushReceiptCount(runs, runId), 1);
  progress = continuationProgress(committed, read());
  assert.equal(progress.pushes, true); assert.equal(progress.progress, true);

  // 4. 登记表：fleet 为本单建的工作树加派单时 --track-worktree 登记的；任务目录本身、相对路径、非字符串不收。
  assert.deepEqual(registeredWorkRoots({ worktree: { path: task }, tracked_worktrees: [work, 'rel/path', work, 42] }, task), [work]);
  assert.deepEqual(registeredWorkRoots({ worktree: { path: work } }, task), [work]);
  assert.deepEqual(registeredWorkRoots(null, task), []);

  // 4b. 没登记的工作树不参与（复审复现的现场）：兄弟单在共享仓的另一个 worktree 里提交，本单不管有没有进去看过，都不算本单进展。
  const sibling = join(scratch, 'sibling-wt');
  git(task, 'worktree', 'add', '-q', '-b', 'fleet/other-20261206', sibling);
  const mine = { roots: registeredWorkRoots({ worktree: { path: work } }, task), runsDir: runs, runId };
  const quietBefore = read(task, mine);
  writeFileSync(join(sibling, 'n.txt'), 'n\n'); git(sibling, 'add', '.'); git(sibling, 'commit', '-qm', 'by another task');
  assert.equal(continuationProgress(quietBefore, read(task, mine)).progress, false, '别的单在兄弟 worktree 里的提交不算本单进展');
  // 中途才冒出来的仓没有登记基线，同样不算。
  assert.equal(continuationProgress(quietBefore, read(task, { ...mine, roots: [work, sibling] })).workRoots, false, '没在开工时登记的工作树不算');
  // 派单时登记了它（合法的跨仓单），里面的提交才算。
  const both = { ...mine, roots: [work, sibling] };
  const bothBefore = read(task, both);
  writeFileSync(join(sibling, 'm.txt'), 'm\n'); git(sibling, 'add', '.'); git(sibling, 'commit', '-qm', 'registered');
  assert.equal(continuationProgress(bothBefore, read(task, both)).workRoots, true, '登记过的工作树里的提交算进展');

  // 4c. 真推送会更新远端跟踪分支：这是已验证的状态变化，不需要去解析命令文本。
  const remote = join(scratch, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(work, 'remote', 'add', 'origin', remote);
  const prePush = read();
  // 别人往同一个远端推了别的分支、本仓 fetch 到了：不是本单的变化。
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/someone-else');
  git(work, 'fetch', '-q', 'origin');
  assert.equal(continuationProgress(prePush, read()).workRoots, false, '别的分支的远端变化不算本单进展');
  git(work, 'push', '-q', 'origin', git(work, 'symbolic-ref', '--short', 'HEAD').trim());
  assert.equal(continuationProgress(prePush, read()).workRoots, true, '当前分支推送后远端跟踪分支变化算进展');

  // 5. 任务目录不是 git 仓时不报错，照样靠登记的工作树判断。
  const before = read(plain);
  writeFileSync(join(work, 'c.txt'), 'c\n');
  assert.equal(continuationProgress(before, read(plain)).progress, true);

  // 6. 不靠命令文本和访问记录猜：按命令认动作、从命令里认目录、开工时列全部 worktree 这三个入口都已移除。
  for (const gone of ['actionId', 'commandDirs', 'worktreeHeads']) assert.equal(progressApi[gone], undefined, gone + ' 已移除');
  const quiet = read();
  assert.equal(continuationProgress(quiet, read()).progress, false);

  // 7. 续做提示明确「写下一步不算交付」。
  assert.match(CONTINUE_PROMPT, /「仍未完成」「下一步」不算交付/);
  console.log('PASS - 登记工作树的改动与提交、push-head 回执、当前分支的真实推送算进展；没登记的工作树、命令文本和无变化不算');

  // 8. 裁定发给已经退出的 run：落盘保存而不是报错丢失。
  process.env.AGENT_FLEET_RUNS_DIR = runs;
  const dead = 'dead-run-1';
  writeFileSync(join(runs, dead + '.pid.json'), JSON.stringify({ runId: dead, pid: 999999, command: 'none', model: 'claude-test', cwd: task, finished: true, startedAt: new Date().toISOString() }));
  const result = deliverSay(dead, '裁定：按方案乙继续', { cwd: task });
  assert.equal(result.delivered, false); assert.equal(result.deferred, true);
  const saved = deferredMessages().find(row => row.id === result.messageId);
  assert.ok(saved, '裁定已落盘');
  assert.equal(saved.text, '裁定：按方案乙继续'); assert.equal(saved.runId, dead);
  console.log('PASS - 发给已退出 run 的裁定落盘保存，不丢');
} finally { rmSync(scratch, { recursive: true, force: true }); }
