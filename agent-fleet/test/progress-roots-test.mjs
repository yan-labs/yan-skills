// 误判无进展的回归：任务目录不动，执行者在另一个 worktree 里提交、经 push-head 推送、开 PR，都必须算进展。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionId, commandDirs, continuationProgress, CONTINUE_PROMPT, pushReceiptCount, readContinuationState } from '../src/code-continue.mjs';
import { deliverSay } from '../src/control.mjs';
import { deferredMessages } from '../src/inbox.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'progress-roots-'));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
try {
  const task = join(scratch, 'task'), work = join(scratch, 'work'), runs = join(scratch, 'runs'), plain = join(scratch, 'plain');
  for (const dir of [task, work, runs, plain]) mkdirSync(dir);
  for (const dir of [task, work]) { git(dir, 'init', '-q'); writeFileSync(join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'init'); }
  const runId = 'run-under-test';
  const NEVER = Date.now() + 3600e3, ALWAYS = 0;   // since：开工时刻。NEVER 表示开工以来没人动过，ALWAYS 表示都算开工后动的。
  const extra = { roots: [work], runsDir: runs, runId, since: NEVER };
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

  // 4. 这一轮才进去的仓先立基线：只读看一眼开工前就有的旧仓不算进展；开工后在里面动过才算。
  const unseen = read(task, { runsDir: runs, runId });
  assert.equal(continuationProgress(unseen, read(task, { ...extra, since: NEVER })).workRoots, false, '只读进入旧目录不算进展');
  assert.equal(continuationProgress(unseen, read(task, { ...extra, since: ALWAYS })).workRoots, true, '开工后在新发现的仓里提交过算进展');
  const baseline = read(task, { ...extra, since: NEVER });
  assert.equal(continuationProgress(baseline, read(task, { ...extra, since: NEVER })).progress, false, '立了基线之后没变化仍不算');

  // 5. 任务目录不是 git 仓时不报错，照样靠工作仓判断。
  const before = read(plain);
  writeFileSync(join(work, 'c.txt'), 'c\n');
  assert.equal(continuationProgress(before, read(plain)).progress, true);

  // 5b. 执行者在任务目录下发命令、cd 进 worktree 提交并推送（run 294c3ffb 的现场）：命令里的目录被纳入，判定为有进展。
  assert.deepEqual(commandDirs(`/bin/zsh -lc 'cd ${work}; git commit -qm x; fleet push-head o/r fleet/x'`), [work]);
  assert.deepEqual(commandDirs(`git -C ${work} push origin HEAD`), [work]);
  assert.deepEqual(commandDirs('cd src && ls; echo cd /tmp'), ['/tmp']);
  assert.deepEqual(commandDirs('git status'), []);
  const opened = Date.now() - 1;
  const noRoots = { runsDir: runs, runId: 'run-cd' };
  const start = read(task, noRoots);
  git(work, 'add', '.'); git(work, 'commit', '-qm', 'in worktree');
  assert.equal(continuationProgress(start, read(task, noRoots)).progress, false, '不知道 worktree 时看不到提交（旧行为）');
  const found = { ...noRoots, roots: commandDirs(`cd ${work}; git commit -qm x`), since: opened };
  assert.equal(continuationProgress(start, read(task, found)).progress, true, '从命令里认出 worktree 后，开工以来的提交算进展');

  // 6. 成功的推送与 PR 命令是进展证据；失败的、只是提到这些词的不算。
  const ok = (command, output = 'done') => actionId({ command, aggregatedOutput: output, exitCode: 0 });
  for (const command of ['git push origin HEAD:refs/heads/feat/x', "/bin/zsh -c 'git -C /tmp/wt push origin feat/x'", 'fleet push-head example-org/example-app feat/x', "/bin/zsh -c 'gh pr create --draft --title t --body b'", 'gh pr ready 360']) {
    assert.ok(ok(command), command);
  }
  assert.equal(actionId({ command: 'git push origin feat/x', aggregatedOutput: 'rejected', exitCode: 1 }), null, '失败的推送不算');
  for (const command of ['git status', 'gh pr view 360', 'echo 稍后再 git pushes', 'cat notes-about-gh-pr-create.md']) assert.equal(ok(command), null, command);
  // 纯打印、搜索这些字样的命令成功退出也不是推送：
  for (const command of ['echo git push origin main', "/bin/zsh -lc 'echo git push origin main'", 'printf "%s\\n" "fleet push-head o/r x"', 'grep -rn "gh pr create" docs', 'echo done # git push origin main', 'cat plan.md | grep "git push"']) assert.equal(ok(command), null, command);
  for (const command of ["/bin/zsh -lc 'cd /tmp/wt; git add -A && git commit -qm x && git push origin HEAD'", 'GIT_SSH_COMMAND=ssh git push origin HEAD', 'make build && fleet push-head o/r feat/x']) assert.ok(ok(command), command);
  assert.notEqual(ok('git push origin a'), ok('git push origin b'));
  assert.equal(ok('git push origin a'), ok('git push origin a'), '同一命令同一输出只算一次');

  // 7. 续做提示明确「写下一步不算交付」。
  assert.match(CONTINUE_PROMPT, /「仍未完成」「下一步」不算交付/);
  console.log('PASS - 其他 worktree 的改动与提交、push-head 回执、推送和 PR 命令都算进展；无变化仍判无进展');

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
