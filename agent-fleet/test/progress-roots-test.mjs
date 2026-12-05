// 误判无进展的回归：任务目录不动，执行者在另一个 worktree 里提交、经 push-head 推送、开 PR，都必须算进展。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as progressApi from '../src/code-continue.mjs';
import { commandDirs, continuationProgress, CONTINUE_PROMPT, pushReceiptCount, readContinuationState, worktreeHeads } from '../src/code-continue.mjs';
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

  // 4. 这一轮才进去的仓先立基线：没有开工基线的旧仓，首次见到不算进展（哪怕里面最近刚有人动过）；
  //    开工时记过它的 HEAD、现在变了，才是已验证的变化。
  const unseen = read(task, { runsDir: runs, runId });
  assert.equal(continuationProgress(unseen, read()).workRoots, false, '只读进入没有基线的旧目录不算进展');
  const heads = worktreeHeads(work);
  assert.equal(heads[work], git(work, 'rev-parse', 'HEAD').trim());
  assert.equal(continuationProgress(unseen, read(task, { ...extra, startHeads: heads })).workRoots, false, '首次进入、HEAD 与开工时相同：只立基线');
  const stale = { [work]: git(work, 'rev-parse', 'HEAD~1').trim() };
  assert.equal(continuationProgress(unseen, read(task, { ...extra, startHeads: stale })).workRoots, true, '首次进入、HEAD 已不是开工时那个：算进展');
  assert.equal(continuationProgress(read(), read()).progress, false, '立了基线之后没变化仍不算');

  // 4b. 任务仓自己的 worktree：开工时一次列出所有 worktree 的 HEAD，执行者进去提交后有基线可比。
  const linked = join(scratch, 'task-wt');
  git(task, 'worktree', 'add', '-q', '-b', 'fleet/x-20261206', linked);
  const atStart = worktreeHeads(task);
  assert.ok(atStart[linked] && atStart[task], 'worktree list 给出主仓和各 worktree 的 HEAD');
  const beforeWork = read(task, { runsDir: runs, runId, startHeads: atStart });
  writeFileSync(join(linked, 'n.txt'), 'n\n'); git(linked, 'add', '.'); git(linked, 'commit', '-qm', 'in linked worktree');
  assert.equal(continuationProgress(beforeWork, read(task, { roots: [linked], runsDir: runs, runId, startHeads: atStart })).progress, true, 'worktree 里提交后首次纳入即算进展');

  // 4c. 真推送会更新远端跟踪分支：这是已验证的状态变化，不需要去解析命令文本。
  const remote = join(scratch, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(work, 'remote', 'add', 'origin', remote);
  const prePush = read();
  // 别人往同一个远端推了别的分支、本仓 fetch 到了：不是本单的变化。
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/someone-else');
  git(work, 'fetch', '-q', 'origin');
  assert.equal(continuationProgress(prePush, read()).workRoots, false, '别的分支的远端变化不算本单进展');
  const mine = git(work, 'symbolic-ref', '--short', 'HEAD').trim();
  git(work, 'push', '-q', 'origin', mine);
  assert.equal(continuationProgress(prePush, read()).workRoots, true, '当前分支推送后远端跟踪分支变化算进展');

  // 5. 任务目录不是 git 仓时不报错，照样靠工作仓判断。
  const before = read(plain);
  writeFileSync(join(work, 'c.txt'), 'c\n');
  assert.equal(continuationProgress(before, read(plain)).progress, true);

  // 5b. 执行者在任务目录下发命令、cd 进 worktree 提交并推送（run 294c3ffb 的现场）：命令里的目录被纳入，判定为有进展。
  assert.deepEqual(commandDirs(`/bin/zsh -lc 'cd ${work}; git commit -qm x; fleet push-head o/r fleet/x'`), [work]);
  assert.deepEqual(commandDirs(`git -C ${work} push origin HEAD`), [work]);
  assert.deepEqual(commandDirs('cd src && ls; echo cd /tmp'), ['/tmp']);
  assert.deepEqual(commandDirs('git status'), []);
  const noRoots = { runsDir: runs, runId: 'run-cd' };
  const start = read(task, noRoots);
  const headsAtStart = worktreeHeads(work);
  git(work, 'add', '.'); git(work, 'commit', '-qm', 'in worktree');
  assert.equal(continuationProgress(start, read(task, noRoots)).progress, false, '不知道 worktree 时看不到提交（旧行为）');
  const found = { ...noRoots, roots: commandDirs(`cd ${work}; git commit -qm x`), startHeads: headsAtStart };
  assert.equal(continuationProgress(start, read(task, found)).progress, true, '从命令里认出 worktree 后，对照开工基线的提交算进展');

  // 6. 不再靠解析命令文本认「推送动作」：`true || git push`、`echo git push` 这类没有真正执行的命令拿不到任何进展证据。
  assert.equal(progressApi.actionId, undefined, '按命令文本判定动作的入口已移除');
  const quiet = read();
  assert.equal(continuationProgress(quiet, read()).progress, false);

  // 7. 续做提示明确「写下一步不算交付」。
  assert.match(CONTINUE_PROMPT, /「仍未完成」「下一步」不算交付/);
  console.log('PASS - 其他 worktree 的改动与提交、push-head 回执、当前分支的真实推送算进展；命令文本、别人的改动和无变化不算');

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
