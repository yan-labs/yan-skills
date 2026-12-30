// 覆盖四项可靠性修复的最小测试：
// 1. --rework-of：原单非终态结论（如受阻）如实作为历史背景展示，新目标/正文前置，旧原单正文里的目标与完成标准不泄漏。
// 2. Codex resume 已归档会话：自动 thread/unarchive 后再 thread/resume，失败时不触发多余 thread/archive。
// 3. 瞬时网络错误退避重试：Codex（workspace routing discovery failed）、agy（EOF）、Gateway/SDK（ECONNRESET）按递增退避重试 3 次，仍失败判 network；非网络错不重试。
// 4. fleet resume（SDK/Gateway 如 apily-neon）：走 detach 保留短名/报告/brief 并纳入 fleet-watch 追踪；Anthropic 协议启用 fleetPark，park 在 gh-run 时状态保持 parked，CI 绿后自动唤醒并续接原会话。
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  classifyAgyFailureChannel, classifyRunnerErrorChannel, IDLE_PROMPT,
  isTransientNetworkFailure, NETWORK_RETRY_CONTINUE_PROMPT,
} from '../src/failure-signal.mjs';
import { continuationRules } from '../src/code-continue.mjs';
import { runCode } from '../src/code-runner.mjs';
import { runAgy } from '../src/agy-runner.mjs';
import { runTask } from '../src/run-task.mjs';
import { buildBrief } from '../src/brief.mjs';
import { createProgress } from '../src/progress.mjs';
import { registerQueue, acquireSlot, queueRecord, taskIdentity } from '../src/queue.mjs';
import { writeYield } from '../src/yield.mjs';
import { resolveDetached } from '../src/detach.mjs';
import { deliverSay } from '../src/control.mjs';
import { pendingFor, allPending } from '../src/requests.mjs';

const root = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'fleet-resume-robust-'));
const saved = { ...process.env };

try {
  // ── 0. 错误分类与瞬时网络判定 ───────────────────────────────────────────────
  const agyEof = classifyAgyFailureChannel(
    'AGY_ERROR: {"status":"UNKNOWN","code_kind":"grpc","short_error":"error calling model: Post \\"https://example.invalid/v1\\": EOF","retryable":true}\nThere was a network issue connecting to the server.',
    { exitCode: 1 },
  );
  assert.equal(agyEof.code, 'network', 'agy EOF 归类为 network');
  assert.equal(isTransientNetworkFailure(agyEof), true);

  for (const sample of [
    'workspace routing discovery failed',
    'workspace routing discovery timed out',
    'API Error: Connection dropped (ECONNRESET)',
    'responseStreamDisconnected: stream disconnected',
  ]) {
    const sig = classifyRunnerErrorChannel({ source: 'code-runner', errorChannel: sample });
    assert.equal(sig.code, 'network', `${sample} 归类为 network`);
    assert.equal(isTransientNetworkFailure(sig), true, `${sample} 应可退避重试`);
  }
  const blocked = classifyRunnerErrorChannel({
    source: 'code-runner', errorChannel: 'workspace routing discovery timed out; content_policy refusal',
  });
  assert.equal(isTransientNetworkFailure(blocked), false, 'mixed refusal evidence must not trigger network retry');
  const certSig = classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'TLS certificate hostname mismatch' });
  assert.equal(certSig.code, 'network');
  assert.equal(isTransientNetworkFailure(certSig), false, '证书配置错误不视作瞬时网络错误');
  console.log('PASS - 瞬时网络错误分类（agy EOF / Codex routing / Gateway ECONNRESET）');

  // ── 1. --rework-of：旧单结论仅作历史背景、新目标/正文前置、旧完成标准不泄漏 ──
  {
    const home = join(scratch, 'home');
    const repo = join(scratch, 'repo');
    mkdirSync(join(home, '.agents'), { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(home, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
    const env = {
      ...saved,
      HOME: home,
      AGENT_FLEET_RUNS_DIR: join(scratch, 'runs-rework'),
      FLEET_DEFAULT_ON: 'local',
    };
    const go = (argv, input = '') => spawnSync(join(root, 'bin/fleet-go'), argv, {
      env, input, encoding: 'utf8', timeout: 60000,
    });
    const entry = `## 入口\n仓库: ${repo}\n可写路径: ${repo}\n`;
    const parent = go([
      'new', 'rw-parent', '--to', 'gpt', '--sol', '--auth', 'local-commit',
      '--goal', '初版发布准备', '--body', '-', '--no-launch', '--no-lint',
      '--workspace', 'local', '--on', 'local', '--local-reason', 'test',
    ], `动作: 改代码 / 本地提交\n${entry}## 正文\n检查工作区并执行发布准备。\n`);
    assert.equal(parent.status, 0, parent.stderr);
    const reportsRoot = join(home, '.agent-fleet/reports');
    const dayDir = join(reportsRoot, spawnSync('ls', [reportsRoot], { encoding: 'utf8' }).stdout.trim().split('\n').sort().pop());
    writeFileSync(join(dayDir, 'rw-parent.md'), '## 结论\n受阻：外层锁契约不一致，无法构建\n');

    // 1a. 自带新正文：新目标与新正文必须排在「## 返修说明」之前，且如实显示旧单「受阻」为历史背景而非「未出最终报告」。
    const childWithBody = go([
      'new', 'rw-child-body', '--rework-of', 'rw-parent', '--goal', '改用独立 worktree 重新执行',
      '--body', '-', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 'test',
    ], `动作: 改代码 / 本地提交\n${entry}## 正文\n新建独立 worktree 后重新执行并验证。\n`);
    assert.equal(childWithBody.status, 0, childWithBody.stderr);
    const out1 = childWithBody.stdout;
    assert.doesNotMatch(out1, /未出最终报告/, '原单已有受阻报告时不得误写「未出最终报告」');
    assert.match(out1, /历史结论：受阻：外层锁契约不一致，无法构建；仅作背景/);
    assert.match(out1, /「已完成」「受阻」「失败」「不可放行」「暂停」「不用续做」\)?仅作背景|历史结论（.*受阻.*）仅作背景/);
    assert.ok(out1.indexOf('## 目标') < out1.indexOf('## 返修说明'), '新目标必须在返修说明之前');
    assert.ok(out1.indexOf('新建独立 worktree 后重新执行并验证') < out1.indexOf('## 返修说明'), '新正文必须在返修说明之前');

    // 1b. 不带新正文（沿用原单正文）：新目标 -> 返修说明 -> 原单正文。
    const childInherit = go([
      'new', 'rw-child-inherit', '--rework-of', 'rw-parent', '--goal', '按新条件重新核查并执行',
      '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 'test',
    ]);
    assert.equal(childInherit.status, 0, childInherit.stderr);
    const out2 = childInherit.stdout;
    assert.ok(out2.indexOf('## 目标') < out2.indexOf('## 返修说明'), '沿用正文时新目标也在返修说明之前');
    assert.ok(out2.indexOf('## 返修说明') < out2.indexOf('## 原单正文（'), '返修说明紧接在原单正文之前');

    // 1c. 继承的「原单正文」里若含「## 目标」+「## 完成标准」，不得泄漏到新单的未完成项判定。
    const inheritedWithGoal = [
      '## 目标',
      '只验证当前新目标',
      '## 完成标准',
      '- 新单单测通过',
      '## 原单正文（背景与入口；要做的事以上面的目标为准）',
      '## 目标',
      '旧单老目标',
      '## 完成标准',
      '- 旧单遗留项必须通过',
      '## 允许范围',
      '允许写：',
      '- /tmp/x',
    ].join('\n');
    const missing = continuationRules(
      { conclusion: '完成', report: '## 结论\n完成\n## 验证证据\n新单单测通过。' },
      inheritedWithGoal,
    );
    assert.deepEqual(missing, [], '原单正文里含 ## 目标 后的旧完成标准不得泄漏给新单');
    console.log('PASS - --rework-of 旧结论背景化、新目标正文前置与旧完成标准隔离');
  }

  // ── 2. Codex resume 自动 unarchive + 网络退避重试 ──────────────────────────
  const codexMock = join(scratch, 'codex-mock.cjs');
  writeFileSync(codexMock, `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.MOCK_MODE;
const traceFile = process.env.MOCK_TRACE;
const stateFile = process.env.MOCK_STATE;
const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { archived: true, connectFails: 0, turnFails: 0 });
const writeState = s => fs.writeFileSync(stateFile, JSON.stringify(s));
const log = entry => fs.appendFileSync(traceFile, JSON.stringify({ t: Date.now(), ...entry }) + '\\n');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
process.on('SIGINT', () => process.exit(0));

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  log({ method: req.method, params: req.params });
  if (req.id === undefined) return;
  if (req.method === 'initialize') return send({ id: req.id, result: {} });
  if (req.method === 'thread/unarchive') {
    if (mode === 'unarchive-fail') return send({ id: req.id, error: { code: -32600, message: 'archive store unreadable' } });
    const st = readState();
    st.archived = false;
    writeState(st);
    return send({ id: req.id, result: {} });
  }
  if (req.method === 'thread/archive') return send({ id: req.id, result: {} });
  if (req.method === 'thread/resume') {
    const st = readState();
    if (mode === 'archived-ok' || mode === 'unarchive-fail') {
      if (st.archived) {
        return send({ id: req.id, error: { code: -32600, message: 'session ' + req.params.threadId + ' is archived. Run \`codex unarchive ' + req.params.threadId + '\` to unarchive it first.' } });
      }
      return send({ id: req.id, result: { thread: { id: req.params.threadId } } });
    }
    if (mode === 'connect-net-recover') {
      st.connectFails++;
      writeState(st);
      if (st.connectFails <= 2) return send({ id: req.id, error: { code: -32000, message: 'workspace routing discovery timed out' } });
      return send({ id: req.id, result: { thread: { id: req.params.threadId } } });
    }
    return send({ id: req.id, result: { thread: { id: req.params.threadId } } });
  }
  if (req.method === 'thread/start') return send({ id: req.id, result: { thread: { id: 'thread-fresh' } } });
  if (req.method === 'turn/start') {
    const st = readState();
    const tid = req.params.threadId;
    const turnId = 'turn-' + (st.turnFails + 1);
    if ((mode === 'always-before-ack' && st.turnFails++ < 5) || (mode === 'before-ack' && !st.turnFails++)) {
      writeState(st);
      process.exit(137);
    }
    send({ id: req.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } });
    setTimeout(() => {
      if (['busy-exit', 'refusal-exit'].includes(mode) && !st.turnFails++) {
        writeState(st);
        if (mode === 'busy-exit') send({method:'item/started',params:{threadId:tid,item:{id:'busy',type:'commandExecution'}}});
        else send({method:'error',params:{threadId:tid,error:{message:'content_policy_violation'},willRetry:false}});
        process.exit(137);
      }
      if ((mode === 'always-exit' && st.turnFails++ < 5) || (['process-exit', 'unexpected-eof'].includes(mode) && !st.turnFails++)) {
        writeState(st);
        process.exit(mode === 'unexpected-eof' ? 0 : 137);
      }
      if (mode === 'turn-net-recover' && st.turnFails < 2) {
        st.turnFails++;
        writeState(st);
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: { message: 'workspace routing discovery timed out' } } } });
        return;
      }
      if (mode === 'turn-net-exhaust') {
        st.turnFails++;
        writeState(st);
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: { message: 'workspace routing discovery timed out' } } } });
        return;
      }
      send({ method: 'item/completed', params: { threadId: tid, item: { type: 'agentMessage', phase: 'final_answer', text: '续跑完成' } } });
      send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
    }, 10);
  }
});
`);
  chmodSync(codexMock, 0o755);

  process.env.AGENT_FLEET_RUNS_DIR = join(scratch, 'runs-codex');
  mkdirSync(process.env.AGENT_FLEET_RUNS_DIR, { recursive: true });
  process.env.CODEX_HOME = join(scratch, 'empty-codex-home');
  process.env.FLEET_NETWORK_RETRY_DELAYS_MS = '20,40,80';
  delete process.env.FLEET_CODEX_BACKEND;

  async function runCodexScenario(mode, extra = {}) {
    const id = `codex-${mode}`;
    const traceFile = join(scratch, `${id}.trace`);
    const stateFile = join(scratch, `${id}.state.json`);
    process.env.FLEET_DETACHED_RUN_ID = id;
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, id + '.json'), JSON.stringify({
      runId: id, detach: true, childPid: process.pid, status: 'running',
    }));
    process.env.MOCK_MODE = mode;
    process.env.MOCK_TRACE = traceFile;
    process.env.MOCK_STATE = stateFile;
    const result = await runCode({ prompt: '继续执行', cwd: scratch, codexBin: codexMock, noContinue: true, ...extra });
    const trace = existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    return { result, trace };
  }

  for (const mode of ['process-exit', 'before-ack', 'unexpected-eof']) {
    const { result, trace } = await runCodexScenario(mode);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(trace.filter(e => e.method === 'thread/resume').map(e => e.params.threadId), ['thread-fresh']);
    assert.equal(trace.filter(e => e.method === 'thread/start').length, 1);
    assert.match(trace.filter(e => e.method === 'turn/start').at(-1).params.input[0].text, mode === 'before-ack' ? /继续执行/ : /中断/);
    console.log('PASS - Codex interrupted app-server resumes the original thread: ' + mode);
  }

  for (const mode of ['always-before-ack','always-exit']) {
    const {result,trace} = await runCodexScenario(mode);
    assert.equal(result.ok,false);
    assert.equal(trace.filter(e=>e.method==='thread/start').length,1);
    assert.deepEqual(trace.filter(e=>e.method==='thread/resume').map(e=>e.params.threadId),Array(3).fill('thread-fresh'));
    console.log('PASS - Codex releases stalled thread: '+mode);
  }
  for (const mode of ['busy-exit', 'refusal-exit']) {
    const {result, trace} = await runCodexScenario(mode);
    assert.equal(result.ok, false);
    assert.equal(trace.filter(e => e.method === 'turn/start').length, 1);
    assert.equal(trace.filter(e => e.method === 'thread/resume').length, 0);
    console.log('PASS - Codex interruption blocked: ' + mode);
  }
  {
    const id = 'codex-worker-restart';
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, id + '.stages.json'), JSON.stringify({anchor:'历史任务',stages:[],stage:0,baton:1}));
    const {trace} = await runCodexScenario('worker-restart', {resume:'old', prompt:'中断后接着做'});
    assert.match(trace.find(e => e.method === 'turn/start').params.input[0].text, /中断后接着做/);
  }

  {
    const runs = process.env.AGENT_FLEET_RUNS_DIR;
    const file = join(runs, 'codex-resumed-restart.stages.json');
    const stages = {anchor:'原任务', stages:[], stage:0, baton:1};
    writeFileSync(join(runs,'parent.stages.json'), JSON.stringify(stages));
    const current = {...stages, anchor:'原任务\n\n修订 1：\n只读', revisions:['只读']};
    writeFileSync(file, JSON.stringify(current));
    const {trace} = await runCodexScenario('resumed-restart', {resume:'old', resumedFrom:'parent', prompt:IDLE_PROMPT});
    assert.equal(trace.find(e=>e.method==='turn/start').params.input[0].text, IDLE_PROMPT);
    assert.deepEqual(JSON.parse(readFileSync(file)), current);
  }

  // 2026-12-12 两次真实失败的最小状态。只保留运行编号和阻断类型，使用假会话与隔离目录。
  for (const [runId, failedRun, need] of [
    ['2026-12-12T10-30-20-657Z-detach-01cbad46', '03e0aa52', 'access'],
    ['2026-12-12T08-57-15-913Z-detach-b22c22f8', '5ba2f8ac', 'auth'],
  ]) {
    const dir = join(scratch, failedRun);
    const runs = join(dir, 'runs');
    mkdirSync(runs, { recursive: true });
    const threadId = 'fixture-' + failedRun;
    const blocked = { type: 'blocked', need, what: '仍缺' + need, tried: '已核对范围', who: '派单方', at: 1, yieldId: failedRun };
    const rec = { runId, model: 'gpt-6.3-astra', backend: 'codex-app-server', status: 'blocked',
      finished: true, cwd: dir, threadId, sessionId: threadId, yield: blocked };
    for (const ext of ['json', 'pid.json', 'yield'])
      writeFileSync(join(runs, runId + '.' + ext), JSON.stringify(ext === 'yield' ? blocked : rec));
    const oldStages = runId + '.stages.json';
    if (need === 'auth') writeFileSync(join(runs, oldStages), JSON.stringify({anchor:'原任务',stages:[],stage:0,baton:1}));
    const env = { ...process.env, HOME: dir, AGENT_FLEET_RUNS_DIR: runs, FLEET_WATCH_DIR: join(dir, 'watch'),
      AGENT_FLEET_LEDGER: join(dir, 'ledger'), FLEET_NO_CONTINUE: '1', FLEET_NO_ARCHIVE_SWEEP: '1',
      FLEET_CODEX_BIN: codexMock, MOCK_MODE: 'archived-ok', MOCK_TRACE: join(dir, 'trace'), MOCK_STATE: join(dir, 'state') };
    for (const key of ['FLEET_DETACHED_RUN_ID', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID']) delete env[key];
    const extra = '只核对已有凭据-' + failedRun;
    const cli = spawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'resume', runId, extra],
      { env, cwd: dir, encoding: 'utf8', timeout: 20000 });
    const trace = readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
    const calls = trace.filter(e => /^(thread|turn)\//.test(e.method));
    console.log('Codex resume', failedRun, cli.status, calls.map(e => e.method).join(' → '));
    assert.equal(cli.status, 0, cli.stderr + cli.stdout);
    assert.match(cli.stdout + cli.stderr, /turns: 1\b/);
    assert.deepEqual(calls.map(e => e.method), ['thread/resume', 'thread/unarchive', 'thread/resume', 'turn/start', 'thread/archive']);
    assert.ok(calls.every(e => e.params.threadId === threadId));
    const input = calls[3].params.input[0].text;
    assert.equal(input.split(extra).length, 2);
    assert.ok(input.includes(blocked.what));
    assert.match(input, /授权/);
    const nextStages = readdirSync(runs).filter(f=>f.endsWith('.stages.json') && f !== oldStages);
    assert.equal(nextStages.length, 1);
    const stages = JSON.parse(readFileSync(join(runs,nextStages[0])));
    if (need === 'auth') assert.deepEqual(stages.revisions, [extra]);
    else assert.equal(existsSync(join(runs,oldStages)), false);
    assert.equal(stages.anchor.split(extra).length, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(runs, runId + '.yield'))), blocked);
  }

  {
    const resumedFrom = 'park-before-resume';
    writeYield(resumedFrom, { type: 'park', until: 'file:codex-mock.cjs', say: '核对等待结果' });
    const { result, trace } = await runCodexScenario('park-resume', { resume: 'park-thread', resumedFrom, prompt: '另查新增凭据' });
    assert.equal(result.ok, true, result.error);
    const starts = trace.filter(e => e.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.threadId, 'park-thread');
    assert.match(starts[0].params.input[0].text, /核对等待结果[\s\S]*另查新增凭据/);
  }

  // 2a. 已归档会话自动 unarchive 后成功 resume，并在结束时归档。
  {
    const { result, trace } = await runCodexScenario('archived-ok', { resume: 'thread-archived-1', prompt: IDLE_PROMPT });
    assert.equal(result.ok, true, result.error);
    const methods = trace.map(e => e.method);
    const resumeIdx1 = methods.indexOf('thread/resume');
    const unarchiveIdx = methods.indexOf('thread/unarchive');
    const resumeIdx2 = methods.lastIndexOf('thread/resume');
    const archiveIdx = methods.indexOf('thread/archive');
    assert.ok(resumeIdx1 >= 0 && unarchiveIdx > resumeIdx1 && resumeIdx2 > unarchiveIdx, `期望 resume->unarchive->resume，实际: ${methods.join(',')}`);
    assert.ok(archiveIdx > resumeIdx2, '任务完成后重新归档');
    assert.equal(trace[unarchiveIdx].params.threadId, 'thread-archived-1');
    assert.equal(result.numTurns, 1);
    const start = trace.find(e => e.method === 'turn/start');
    assert.equal(start.params.threadId, 'thread-archived-1');
    assert.equal(start.params.input[0].text, IDLE_PROMPT);
    console.log('PASS - Codex resume 已归档会话自动 thread/unarchive 后续跑成功');
  }

  // 2b. unarchive 失败时直接报错，且不发多余 thread/archive。
  {
    const { result, trace } = await runCodexScenario('unarchive-fail', { resume: 'thread-archived-bad' });
    assert.equal(result.ok, false);
    assert.match(buildBrief(result).error, /原会话.*archive store unreadable/);
    assert.equal(result.numTurns, 0);
    assert.equal(trace.filter(e => e.method === 'thread/archive').length, 0, '未成功 resume 时不得触发多余 thread/archive');
    assert.deepEqual(result.fallbacks || [], [], '不得产生多余 thread/archive failed fallback');
    console.log('PASS - Codex unarchive 失败不发多余 thread/archive');
  }

  // 2c. Codex resume 连接遇到 workspace routing discovery failed：退避重试 2 次后第 3 次成功。
  {
    const { result, trace } = await runCodexScenario('connect-net-recover', { resume: 'thread-net-1' });
    assert.equal(result.ok, true, result.error);
    const resumes = trace.filter(e => e.method === 'thread/resume');
    assert.equal(resumes.length, 3, '应尝试 1 次初始 + 2 次退避重试');
    const gap1 = resumes[1].t - resumes[0].t;
    const gap2 = resumes[2].t - resumes[1].t;
    assert.ok(gap1 >= 15 && gap2 >= 30, `退避间隔应生效且递增 (${gap1}ms, ${gap2}ms)`);
    console.log('PASS - Codex connect 网络瞬断退避重试后恢复');
  }

  // 2d. Codex turn/completed 遇到 workspace routing discovery failed：退避重试恢复 & 3 次用尽判 network。
  {
    const rec = await runCodexScenario('turn-net-recover');
    assert.equal(rec.result.ok, true, rec.result.error);
    assert.equal(rec.trace.filter(e => e.method === 'turn/start').length, 3);

    const exh = await runCodexScenario('turn-net-exhaust');
    assert.equal(exh.result.ok, false);
    assert.equal(exh.result.failureSignal?.code, 'network');
    assert.equal(exh.trace.filter(e => e.method === 'turn/start').length, 4, '1 次初始 + 3 次重试 = 共 4 次后判失败');
    console.log('PASS - Codex turn 瞬时网络错退避重试恢复与 3 次上限判 network');
  }

  // ── 3. agy-runner EOF 瞬时网络错退避重试 ───────────────────────────────────
  const fakeAgy = join(scratch, 'fake-agy');
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.AGY_MOCK_MODE;
const countFile = process.env.AGY_MOCK_COUNT;
const timesFile = process.env.AGY_MOCK_TIMES;
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
fs.writeFileSync(countFile, String(n));
fs.appendFileSync(timesFile, Date.now() + '\\n');
if (mode === 'eof-recover' && n <= 2) {
  console.error('AGY_ERROR: {"status":"UNKNOWN","code_kind":"grpc","short_error":"error calling model: Post \\"https://example.invalid/v1\\": EOF","retryable":true}');
  console.error('There was a network issue connecting to the server.');
  process.exit(1);
}
if (mode === 'eof-exhaust') {
  console.error('AGY_ERROR: {"status":"UNKNOWN","code_kind":"grpc","short_error":"error calling model: Post \\"https://example.invalid/v1\\": EOF","retryable":true}');
  process.exit(1);
}
if (mode === 'auth-fail') {
  console.error('AGY_ERROR: {"status":"PERMISSION_DENIED","error_code":403,"short_error":"error: PERMISSION_DENIED"}');
  process.exit(1);
}
process.stdout.write('agy 正常结果\\n');
`);
  chmodSync(fakeAgy, 0o755);

  process.env.FLEET_AGY_BIN = fakeAgy;
  process.env.AGENT_FLEET_RUNS_DIR = join(scratch, 'runs-agy');
  const savedHome = process.env.HOME;
  const agyHome = join(scratch, 'agy-home');
  mkdirSync(join(agyHome, '.agents'), { recursive: true });
  writeFileSync(join(agyHome, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
  process.env.HOME = agyHome;
  delete process.env.FLEET_DETACHED_RUN_ID;

  const savedSend = process.send;
  try {
  for (const [mode, expectOk, expectAttempts] of [
    ['eof-recover', true, 3],
    ['eof-exhaust', false, 4],
    ['auth-fail', false, 1],
  ]) {
    const countFile = join(scratch, `agy-${mode}.count`);
    const timesFile = join(scratch, `agy-${mode}.times`);
    process.env.AGY_MOCK_MODE = mode;
    process.env.AGY_MOCK_COUNT = countFile;
    process.env.AGY_MOCK_TIMES = timesFile;
    const sent = [];
    process.send = msg => sent.push(msg);
    const res = await runAgy({ prompt: '测试 agy 重试', cwd: scratch, agent: false });
    process.send = savedSend;
    const attempts = Number(readFileSync(countFile, 'utf8'));
    assert.equal(attempts, expectAttempts, `agy/${mode} 尝试次数应为 ${expectAttempts}，实际 ${attempts}`);
    if (expectOk) {
      assert.ok(res && res.ok, `agy/${mode} 应成功`);
      assert.match(res.result, /agy 正常结果/);
      const ts = readFileSync(timesFile, 'utf8').trim().split('\n').map(Number);
      assert.ok((ts[1] - ts[0]) >= 15 && (ts[2] - ts[1]) >= 30, 'agy 退避间隔应生效');
    } else {
      assert.equal(res, null, `agy/${mode} 应返回 null 失败`);
      const emitted = sent.find(m => m?.agyMetadata?.failureSignal)?.agyMetadata?.failureSignal;
      assert.equal(emitted?.code, mode === 'eof-exhaust' ? 'network' : 'auth');
    }
  }
  } finally {
    process.send = savedSend;
    process.env.HOME = savedHome;
  }
  console.log('PASS - agy EOF 退避重试恢复、3 次上限判 network、非网络错不重试');

  // ── 4. runTask（Gateway/SDK）ECONNRESET 退避重试 ───────────────────────────
  process.env.AGENT_FLEET_RUNS_DIR = join(scratch, 'runs-sdk');
  process.env.TEST_GATEWAY_KEY = 'sk-test-dummy-token';
  const sdkConfig = {
    'test-gw': {
      model: 'claude-sonnet-4-6',
      baseURL: 'https://example.invalid/anthropic',
      apiKeyEnv: 'TEST_GATEWAY_KEY',
    },
  };

  async function readFirstInputText(stream) {
    const iter = stream[Symbol.asyncIterator]();
    const { value } = await iter.next();
    return typeof value?.message?.content === 'string' ? value.message.content : '';
  }

  for (const mode of ['signal', 'eof']) {
    const calls = [];
    const queryImpl = ({prompt, options}) => ({
      async *[Symbol.asyncIterator]() {
        calls.push({resume: options.resume, text: await readFirstInputText(prompt)});
        yield {type:'system',subtype:'init',session_id:'sdk-original'};
        if (calls.length === 1) {
          if (mode === 'signal') throw new Error('Claude Code process terminated by signal SIGTERM');
          return;
        }
        yield {type:'result',subtype:'success',session_id:'sdk-original',result:'done'};
      },
    });
    const res = await runTask({friendlyModel:'test-gw',prompt:'original',cwd:scratch,config:sdkConfig,queryImpl});
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(calls.map(c => c.resume), [undefined, 'sdk-original']);
    assert.match(calls[1].text, /中断/);
    console.log('PASS - SDK interruption ' + mode);
  }

  for (const mode of ['signal', 'eof', 'progress']) {
    let calls=0;
    const reportPath=join(scratch,'progress-'+mode+'.md');
    const queryImpl = ({options}) => ({
      async *[Symbol.asyncIterator]() {
        calls++;
        if (calls>1) assert.equal(options.resume,'sdk-original');
        yield {type:'system',subtype:'init',session_id:'sdk-original'};
        if (mode==='progress' && calls===4) writeFileSync(reportPath,'finished milestone');
        if (calls===5) yield {type:'result',subtype:'success',session_id:'sdk-original',result:'done'};
        else if (mode==='signal') throw new Error('Claude Code process terminated by signal SIGTERM');
      }
    });
    const res=await runTask({friendlyModel:'test-gw',prompt:'original',cwd:scratch,config:sdkConfig,queryImpl,reportPath});
    assert.equal(calls,mode==='progress'?5:4);
    assert.equal(res.ok,mode==='progress');
    console.log('PASS - SDK consecutive interruptions: '+mode);
  }

  for (const mode of ['denial', 'busy', 'quota']) {
    let calls = 0;
    const queryImpl = () => ({
      async *[Symbol.asyncIterator]() {
        calls++;
        yield {type:'system',subtype:'init',session_id:'sdk-original'};
        if (calls > 1) throw new Error('unexpected retry');
        if (mode === 'busy') yield {type:'assistant',message:{content:[{type:'tool_use',id:'busy',name:'Write',input:{}}]}};
        else if (mode === 'denial') yield {type:'assistant',message:{stop_reason:'refusal',content:[]}};
        else yield {type:'assistant',error:'rate_limit',message:{model:'<synthetic>',content:[]}};
      },
    });
    const res = await runTask({friendlyModel:'test-gw',prompt:'original',cwd:scratch,config:sdkConfig,queryImpl});
    assert.equal(res.ok, false);
    assert.equal(calls, 1, mode);
    console.log('PASS - SDK interruption blocked: ' + mode);
  }

  // 4a. is_error ECONNRESET 前两次失败、第 3 次成功（且已调用过工具时改用 resume + 续接提示）。
  {
    const calls = [];
    const queryImpl = ({ prompt, options }) => {
      const idx = calls.length;
      const entry = { t: Date.now(), resume: options.resume ?? null, text: '' };
      calls.push(entry);
      return {
        async interrupt() {},
        async *[Symbol.asyncIterator]() {
          entry.text = await readFirstInputText(prompt);
          if (idx === 0) {
            yield { type: 'system', subtype: 'init', session_id: 'sess-gw-1' };
            yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'true' } }] } };
            yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-gw-1', errors: ['API Error: Connection dropped (ECONNRESET)'] };
            return;
          }
          if (idx === 1) {
            yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-gw-1', errors: ['API Error: Connection dropped (ECONNRESET)'] };
            return;
          }
          yield { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-gw-1', result: '网关恢复完成', num_turns: 1, duration_ms: 5 };
        },
      };
    };
    const res = await runTask({ friendlyModel: 'test-gw', prompt: '原始任务指令', cwd: scratch, config: sdkConfig, queryImpl });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result, '网关恢复完成');
    assert.equal(calls.length, 3);
    assert.equal(calls[1].resume, 'sess-gw-1', '已调用过工具时重试须 resume 原 session');
    assert.equal(calls[1].text, NETWORK_RETRY_CONTINUE_PROMPT, '已调用过工具时不得从头重放原 prompt');
    assert.ok((calls[1].t - calls[0].t) >= 15 && (calls[2].t - calls[1].t) >= 30, 'SDK 退避间隔应生效且递增');
  }

  // 4b. 抛异常 ECONNRESET 连续 4 次失败 -> 停在 4 次并判 network。
  {
    let count = 0;
    const queryImpl = () => ({
      async interrupt() {},
      async *[Symbol.asyncIterator]() {
        count++;
        throw Object.assign(new Error('API Error: Connection dropped (ECONNRESET)'), { code: 'ECONNRESET' });
      },
    });
    const res = await runTask({ friendlyModel: 'test-gw', prompt: '持续断网', cwd: scratch, config: sdkConfig, queryImpl });
    assert.equal(res.ok, false);
    assert.equal(res.failureSignal?.code, 'network');
    assert.equal(count, 4, '1 次初始 + 3 次重试 = 共 4 次后判失败');
  }

  // 4c. 非网络错（非 Neon 路线的 429 capacity / 额度耗尽 / 401 auth）绝不重试。
  for (const [label, msg, expectedCode] of [
    ['capacity', 'API Error: Request rejected (429) concurrent request limit', 'capacity'],
    ['quota', 'API Error: 429 credit_balance_exhausted', 'quota'],
    ['auth', 'API Error: 401 unauthorized', 'auth'],
  ]) {
    let count = 0;
    const queryImpl = () => ({
      async interrupt() {},
      async *[Symbol.asyncIterator]() {
        count++;
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-non-net', errors: [msg] };
      },
    });
    const res = await runTask({ friendlyModel: 'test-gw', prompt: '非网络错', cwd: scratch, config: sdkConfig, queryImpl });
    assert.equal(res.ok, false);
    assert.equal(res.failureSignal?.code, expectedCode, label);
    assert.equal(count, 1, `${label} 不得触发网络重试`);
  }
  console.log('PASS - runTask（Gateway/SDK）ECONNRESET 退避重试、工具后 resume 续接、上限判 network 与非网络错不重试');

  // Confirmed SDK output ceiling: bounded same-session resume, no replays,
  // no retry on policy refusal, mixed error, or missing session.
  {
    const err = "Claude Code returned an error result: API Error: Claude's response exceeded the 16000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.";
    for (const mode of ['recover', 'long-output', 'exhaust', 'refusal', 'refusal-result', 'mixed', 'missing-session', 'normal-text']) {
      const calls = [];
      const queryImpl = ({ prompt, options }) => ({
        async interrupt() {},
        async *[Symbol.asyncIterator]() {
          const text = await readFirstInputText(prompt);
          calls.push({ text, resume: options.resume });
          if (mode !== 'missing-session') yield { type: 'system', subtype: 'init', session_id: 'out-limit-1' };
          // Simulate a long streamed reply before the SDK reports its ceiling.
          // These are fixture words, not a claim about provider tokenization.
          if (mode === 'long-output' && calls.length === 1) yield { type: 'assistant', message: { id: 'long', content: [{type:'text', text:'word '.repeat(17000)}] } };
          if (mode === 'refusal' || mode === 'refusal-result') yield { type: 'assistant', message: { id: 'refuse', stop_reason: 'refusal', content: [{type:'text',text:'refused'}] } };
          if (mode === 'normal-text' || (['recover', 'long-output'].includes(mode) && calls.length === 2)) {
            yield { type: 'result', subtype: 'success', is_error: false, session_id: 'out-limit-1', result: mode === 'normal-text' ? err : 'done', num_turns: 1, duration_ms: 5 };
            return;
          }
          if (mode === 'refusal-result') {
            yield { type: 'result', subtype: 'error_during_execution', is_error: true, http_status: 402, errors: ['Payment Required'], session_id: 'out-limit-1' };
            return;
          }
          throw new Error(mode === 'mixed' ? err + ' content_policy refusal' : err);
        },
      });
      const res = await runTask({ friendlyModel: 'test-gw', prompt: '原始任务', cwd: scratch, config: sdkConfig, queryImpl });
      assert.equal(calls.length, ['recover','long-output','exhaust'].includes(mode) ? 2 : 1, mode);
      if (['recover','long-output','exhaust'].includes(mode)) {
        assert.equal(calls[1].resume, 'out-limit-1');
        assert.notEqual(calls[1].text, '原始任务');
      }
      assert.equal(res.ok, ['recover','long-output','normal-text'].includes(mode), mode);
      if (mode === 'exhaust') assert.equal(res.failureSignal?.category, 'env-tool');
      if (mode === 'refusal' || mode === 'refusal-result' || mode === 'mixed') assert.equal(res.failureSignal?.code, 'refusal');
    }
    console.log('PASS - SDK output ceiling bounded same-session continuation and explicit refusal/unknown-session boundaries');
  }

  // First request 402 proof comes from the actual runner, not the outer catch.
  for (const mode of ['402', 'result402', 'auth', 'refusal', 'tool', 'stream', 'history', 'outer']) {
    const queryImpl = ({options}) => {
      if (mode === 'outer') { const err = new Error('Payment Required'); err.status=402; throw err; }
      return { async interrupt() {}, async *[Symbol.asyncIterator]() {
      if (mode === 'result402') { yield {type:'result', subtype:'error_during_execution', is_error:true, http_status:402, errors:['Payment Required']}; return; }
      if (mode === 'stream') yield {type:'stream_event', event:{type:'content_block_start'}};
      if (mode === 'tool') await options.hooks.PreToolUse[0].hooks[0]();
      if (mode === 'refusal') yield {type:'assistant', message:{stop_reason:'refusal', content:[]}};
      const err = new Error(mode === 'auth' ? 'permission denied' : 'Payment Required');
      err.status = 402;
      throw err;
    }}; };
    const result = await runTask({friendlyModel:'test-gw', prompt:'test', cwd:scratch, config:sdkConfig, queryImpl, ...(mode === 'history' ? {resume:'old-session'} : {})});
    assert.equal(result.firstRequest402 === true, ['402','result402'].includes(mode), mode);
    assert.equal(buildBrief(result).firstRequest402 === true, ['402','result402'].includes(mode), mode);
    if (mode === 'outer') assert.equal(result.toolCalls, undefined);
  }
  console.log('PASS - SDK initial 402 proof and denial, tool, resume boundaries');

  // ── 5. fleet resume（Anthropic/Gateway SDK）+ park gh-run + watch 追踪与唤醒 ──
  // 5a. 完整 CLI 端到端：apily-neon（Anthropic 协议，无 openai-responses bridge）
  //     fleet resume 必须走 detach、保留短名与报告路径、纳入 fleet-watch 追踪、park 在 gh-run 上显示 parked、
  //     CI 绿后自动唤醒并续接原会话。
  {
    const parkDir = join(scratch, 'resume-park');
    const parkRuns = join(parkDir, 'runs');
    const parkWatch = join(parkDir, 'watch');
    const parkBin = join(parkDir, 'bin');
    const parkHome = join(parkDir, 'home');
    mkdirSync(parkRuns, { recursive: true });
    mkdirSync(parkWatch, { recursive: true });
    mkdirSync(parkBin, { recursive: true });
    mkdirSync(parkHome, { recursive: true });

    const sha = '34666399de769aea885c8dcc6b210e55dfda9ac0';
    const ghProbed = join(parkDir, 'gh-probed');
    const ciGreen = join(parkDir, 'ci-green');
    const traceFile = join(parkDir, 'sdk-trace.jsonl');
    const reportPath = join(parkDir, 'neon-report.md');
    const cli = join(root, 'bin', 'agent-fleet.mjs');

    // Fake gh CLI: marks probed, waits for ci-green marker, then returns completed/success.
    const fakeGh = join(parkBin, 'gh');
    writeFileSync(fakeGh, `#!/bin/sh
case "$*" in
  "auth token --hostname github.com") printf 'fixture-token\\n'; exit 0 ;;
  "api --hostname github.com rate_limit")
    printf '%s\\n' '{"resources":{"core":{"limit":5000,"remaining":5000,"reset":4102444800},"graphql":{"limit":5000,"remaining":5000,"reset":4102444800}}}'
    exit 0 ;;
  "api --include repos/example-org/example-api/actions/runs/10000000001") ;;
  *) exit 2 ;;
esac
printf '1\\n' > ${JSON.stringify(ghProbed)}
while [ ! -f ${JSON.stringify(ciGreen)} ]; do
  sleep 0.05
done
printf '{"id":10000000001,"status":"completed","conclusion":"success","head_sha":"${sha}"}\\n'
`, { mode: 0o755 });

    // Mock @anthropic-ai/claude-agent-sdk: records prompts & resume sessions;
    // when prompt asks to park on gh-run, executes real `fleet park --until gh-run:...` before yielding result.
    const mockSdk = join(parkDir, 'mock-sdk.mjs');
    writeFileSync(mockSdk, `import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
export function query({ prompt, options }) {
  return {
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      const it = prompt[Symbol.asyncIterator]();
      const first = await it.next();
      const text = first.value?.message?.content ?? '';
      const sessionId = options.resume || 'neon-sess-1';
      appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
        runId: process.env.FLEET_SLOT_RUN_ID || null,
        resume: options.resume || null,
        text,
      }) + '\\n');
      yield { type: 'system', session_id: sessionId };
      if (text.includes('GATEWAY_WORKER_EXIT') && !options.resume) process.exit(137);
      if (text.includes('DO_PARK_GH_RUN')) {
        execFileSync(process.execPath, [
          ${JSON.stringify(cli)}, 'park',
          '--until', 'gh-run:https://github.com/example-org/example-api/actions/runs/10000000001@${sha}',
          '--say', 'CI 绿了继续收尾',
          '--timeout', '30m',
        ], { env: process.env, stdio: 'pipe' });
        yield { type: 'assistant', message: { id: 'm-park', model: 'gemini-4-neon', content: [{ type: 'text', text: '已登记 gh-run 等待' }] }, session_id: sessionId };
        yield { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: '已登记 gh-run 等待', num_turns: 1, total_cost_usd: 0.01 };
        return;
      }
      yield { type: 'assistant', message: { id: 'm-ok', model: 'gemini-4-neon', content: [{ type: 'text', text: 'DONE:' + text.slice(0, 40) }] }, session_id: sessionId };
      yield { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: 'DONE', num_turns: 1, total_cost_usd: 0.01 };
    },
  };
}
`);
    const loader = join(parkDir, 'loader.mjs');
    writeFileSync(loader, `export async function resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk') return { url: ${JSON.stringify(pathToFileURL(mockSdk).href)}, shortCircuit: true };
  return next(specifier, context);
}`);
    const parkCfg = join(parkDir, 'models.json');
    writeFileSync(parkCfg, JSON.stringify({
      'apily-neon': {
        model: 'gemini-4-neon',
        baseURL: 'http://127.0.0.1:1',
        apiKeyEnv: 'NEON_TEST_KEY',
      },
    }));

    const parkEnv = {
      ...process.env,
      PATH: `${parkBin}:${process.env.PATH}`,
      HOME: parkHome,
      AGENT_FLEET_RUNS_DIR: parkRuns,
      FLEET_WATCH_DIR: parkWatch,
      AGENT_FLEET_LEDGER: join(parkDir, 'ledger'),
      FLEET_NO_ARCHIVE_SWEEP: '1',
      FLEET_NO_CONTINUE: '1',
      FLEET_SLOT_CAPACITY: '2',
      NEON_TEST_KEY: 'fake-neon-key',
      NODE_OPTIONS: `--no-warnings --experimental-loader=${pathToFileURL(loader).href}`,
    };
    delete parkEnv.FLEET_DETACHED_RUN_ID;
    delete parkEnv.FLEET_SLOT_RUN_ID;
    delete parkEnv.FLEET_PARENT_RUN_ID;
    delete parkEnv.FLEET_DETACHED_BATCH;

    const callCli = promisify(execFile);
    const runCli = (args, timeout = 20000) => callCli(process.execPath, [cli, ...args], { cwd: parkDir, env: parkEnv, timeout });
    const readJson = (id, ext) => {
      const p = join(parkRuns, `${id}.${ext}`);
      return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
    };
    const watchSnapshot = () => {
      const py = spawnSync('python3', ['-c', `
import importlib.util, json, time
from pathlib import Path
spec = importlib.util.spec_from_file_location('fleet_watch', ${JSON.stringify(join(root, 'bin', 'fleet-watch.py'))})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
store = mod.store
db = store['connect']()
now = time.time()
mod.reconcile(db, Path(${JSON.stringify(parkRuns)}), now)
pat = mod.patrol(db, Path(${JSON.stringify(parkRuns)}), now)
rows = {r['id']: dict(r) for r in db.execute('SELECT id, state, seat FROM runs').fetchall()}
print(json.dumps({'runs': rows, 'patrol': pat['rows']}))
`], { encoding: 'utf8', env: parkEnv });
      assert.equal(py.status, 0, py.stderr);
      return JSON.parse(py.stdout);
    };

    parkEnv.FLEET_CODEX_BIN = join(parkDir, 'must-not-use-codex');
    const gateway = await runCli(['code','--model','apily-neon','--prompt','GATEWAY_WORKER_EXIT',
      '--models-config',parkCfg,'--no-wait']);
    const recoveredId = gateway.stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    await runCli(['wait', recoveredId]);
    const attempts = readFileSync(traceFile,'utf8').trim().split('\n').map(JSON.parse).filter(t => t.runId === recoveredId);
    assert.deepEqual(attempts.map(t => t.resume), [null,'neon-sess-1']);
    assert.match(attempts[1].text, /中断/);
    console.log('PASS - fleet code worker restart preserves gateway session');

    // Step 1: Launch original named apily-neon detached run and let it finish.
    const launchOut = await runCli([
      'run', '--model', 'apily-neon', '--prompt', '初始任务',
      '--models-config', parkCfg, '--name', 'fu-gc-neon3', '--report', reportPath, '--no-wait',
    ]);
    const origId = launchOut.stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(origId, `初始 run 应返回 runId: ${launchOut.stdout}`);
    await runCli(['wait', origId]);
    assert.equal(readJson(origId, 'json')?.status, 'done');
    assert.equal(readJson(origId, 'pid.json')?.sessionId, 'neon-sess-1');

    // Step 2: fleet resume by short name with DO_PARK_GH_RUN --no-wait.
    const resumeOut = await runCli([
      'resume', 'fu-gc-neon3', 'DO_PARK_GH_RUN', '--models-config', parkCfg, '--no-wait',
    ]);
    const resumedId = resumeOut.stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(resumedId, `fleet resume 必须输出 detach runId: ${resumeOut.stdout}`);
    assert.match(resumedId, /-detach-[0-9a-f]+$/, 'SDK fleet resume 必须走 detach 生成标准 runId');
    const resumedInit = readJson(resumedId, 'json');
    assert.equal(resumedInit.name, 'fu-gc-neon3', '续跑单必须保留原短名');
    assert.equal(resumedInit.reportPath, reportPath, '续跑单必须保留原 reportPath');
    assert.equal(resumedInit.resumedFrom, origId, '续跑单必须记录 resumedFrom');

    // Wait until parkSdkTurn enters parked state and invokes fake gh probe.
    for (let i = 0; i < 200; i++) {
      if (existsSync(ghProbed) && readJson(resumedId, 'queue.json')?.state === 'parked') break;
      await delay(50);
    }
    assert.ok(existsSync(ghProbed), 'Anthropic 协议续跑单 park 后应立即触发 gh-run 探测');
    assert.equal(readJson(resumedId, 'queue.json')?.state, 'parked', '队列状态必须是 parked 而不是 done');
    assert.equal(readJson(resumedId, 'json')?.status, 'running', '监督器记录保持活跃（非 done）');
    assert.equal(readJson(resumedId, 'yield')?.type, 'park', '.yield 应记录 park');
    assert.equal(readJson(resumedId, 'yield')?.resolvedAt, undefined, 'CI 未绿前 .yield 不得已解');

    // Verify resolveDetached resolves short name to the active resumed run.
    const prevRunsDir = process.env.AGENT_FLEET_RUNS_DIR;
    process.env.AGENT_FLEET_RUNS_DIR = parkRuns;
    try {
      assert.equal(resolveDetached('fu-gc-neon3', parkDir), resumedId, '短名应解析到当前活跃续跑单');
    } finally {
      process.env.AGENT_FLEET_RUNS_DIR = prevRunsDir;
    }

    // Verify fleet status displays parked (NOT done) with the short name.
    const statusOut = await runCli(['status', '--fresh']);
    assert.match(statusOut.stdout, /parked/, `fleet status 应显示 parked:\n${statusOut.stdout}`);
    assert.match(statusOut.stdout, /fu-gc-neon3/, `fleet status 应显示短名 fu-gc-neon3:\n${statusOut.stdout}`);

    // Verify fleet-watch.py reconcile + patrol tracks the resumed run as parked on gh-run.
    const parkedWatch = watchSnapshot();
    assert.equal(parkedWatch.runs[resumedId]?.state, 'parked', 'fleet-watch 必须追踪续跑单且状态为 parked');
    const patrolRow = parkedWatch.patrol.find(r => r.runId === resumedId);
    assert.equal(patrolRow?.waitKind, 'gh-run', 'fleet-watch patrol 应识别 waitKind=gh-run');

    // Step 3: Turn CI green -> resumed run must wake automatically, resume same session, and finish done.
    writeFileSync(ciGreen, 'green\n');
    await runCli(['wait', resumedId]);
    const resumedDone = readJson(resumedId, 'json');
    assert.equal(resumedDone.status, 'done');
    assert.equal(resumedDone.wakeCount, 1, 'CI 绿后应自动唤醒 1 次');
    assert.equal(resumedDone.externalWait?.waiting, false);
    assert.ok(readJson(resumedId, 'yield')?.resolvedAt, '唤醒后 .yield 必须标记 resolvedAt');

    const traces = readFileSync(traceFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const resumedTraces = traces.filter(t => t.runId === resumedId);
    assert.equal(resumedTraces.length, 2, '续跑单应有 park 前 + CI 绿后唤醒共 2 轮 SDK 调用');
    assert.equal(resumedTraces[0].resume, 'neon-sess-1');
    assert.equal(resumedTraces[1].resume, 'neon-sess-1', 'CI 绿后必须续接原 SDK 会话');
    assert.match(resumedTraces[1].text, /CI 绿了继续收尾/, '唤醒 prompt 必须包含 --say 内容');
    assert.match(resumedTraces[1].text, /"status":"done"/, '唤醒 prompt 必须包含 gh-run 终态');

    const doneWatch = watchSnapshot();
    assert.equal(doneWatch.runs[resumedId]?.state, 'done', '完成后 fleet-watch 应推进到 done');

    // 5b. 兼容恢复历史无短名 pid-only 续跑链：自动沿 resumedFrom 找回原短名与 reportPath。
    const legacyId = '2026-12-06T07-01-58-598Z-apily-neon';
    writeFileSync(join(parkRuns, `${legacyId}.pid.json`), JSON.stringify({
      pid: 999999,
      model: 'apily-neon',
      cwd: parkDir,
      sessionId: 'neon-sess-legacy',
      resumedFrom: origId,
      finished: true,
    }));
    const legacyResumeOut = await runCli([
      'resume', legacyId, '恢复历史无短名链', '--models-config', parkCfg, '--no-wait',
    ]);
    const legacyNextId = legacyResumeOut.stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(legacyNextId && /-detach-[0-9a-f]+$/.test(legacyNextId), '恢复历史 pid-only 单也应转入 detach');
    await runCli(['wait', legacyNextId]);
    const legacyNextState = readJson(legacyNextId, 'json');
    assert.equal(legacyNextState.status, 'done');
    assert.equal(legacyNextState.name, 'fu-gc-neon3', '沿 resumedFrom 找回原短名');
    assert.equal(legacyNextState.reportPath, reportPath, '沿 resumedFrom 找回原 reportPath');
    assert.equal(legacyNextState.resumedFrom, legacyId);
  }

  // A stalled query must retire before the slot can change owners.
  {
    const id = 'sdk-silent-park';
    process.env.AGENT_FLEET_RUNS_DIR = join(scratch, 'silent-park');
    mkdirSync(process.env.AGENT_FLEET_RUNS_DIR);
    process.env.FLEET_DETACHED_RUN_ID = process.env.FLEET_SLOT_RUN_ID = id;
    await registerQueue({runId:id,cwd:scratch,model:'test-gw'});
    assert.equal(await acquireSlot(id),true);
    let closed = 0;
    const calls = [];
    const queryImpl = ({prompt,options}) => ({
      close() { closed++; },
      async *[Symbol.asyncIterator]() {
        calls.push({text:await readFirstInputText(prompt),resume:options.resume});
        yield {type:'system',subtype:'init',session_id:'park-session'};
        if (calls.length===1) {
          const park = writeYield(id,{type:'park',until:'after:1ms',say:'RESUME_ONCE'});
          process.emit('message',{finishPark:'stale'});
          assert.equal(closed,0);
          process.emit('message',{finishPark:park.yieldId});
          assert.equal(closed,1);
          assert.equal(queueRecord(id).state,'running');
          return;
        }
        yield {type:'result',subtype:'success',session_id:'park-session',result:'done'};
      },
    });
    const res=await runTask({friendlyModel:'test-gw',prompt:'start',cwd:scratch,config:sdkConfig,queryImpl});
    assert.equal(res.ok,true,res.error);
    assert.equal(calls.length,2);
    assert.equal(calls[1].resume,'park-session');
    assert.match(calls[1].text,/RESUME_ONCE/);
    delete process.env.FLEET_DETACHED_RUN_ID;
    delete process.env.FLEET_SLOT_RUN_ID;
    console.log('PASS - SDK retires stalled query before park and resumes once');
  }

  // 5c. Anthropic 协议（bridge === null）park 唤醒时若会话记录丢失，providerRequestCount 不崩且降级到检查点。
  {
    const cpRuns = join(scratch, 'cp-park-runs');
    mkdirSync(cpRuns, { recursive: true });
    process.env.AGENT_FLEET_RUNS_DIR = cpRuns;
    process.env.FLEET_SLOT_CAPACITY = '2';
    const cpRunId = '2026-12-06T08-00-00-000Z-detach-cp111111';
    process.env.FLEET_DETACHED_RUN_ID = cpRunId;
    process.env.FLEET_SLOT_RUN_ID = cpRunId;
    delete process.env.FLEET_DETACHED_BATCH;
    await registerQueue({ runId: cpRunId, cwd: scratch, model: 'test-gw' });
    assert.equal(await acquireSlot(cpRunId), true);
    const promptsSeen = [];
    let callNum = 0;
    const queryImpl = ({ prompt, options }) => ({
      async interrupt() {},
      async *[Symbol.asyncIterator]() {
        const text = await readFirstInputText(prompt);
        promptsSeen.push({ text, resume: options.resume ?? null });
        callNum++;
        if (callNum === 1) {
          writeYield(cpRunId, { type: 'park', until: 'after:1ms', say: '唤醒核对', timeout: '1m' });
          yield { type: 'assistant', message: { id: 'cp-1', model: 'gemini-4-neon', content: [{ type: 'text', text: 'PRE_PARK_FACT' }] }, session_id: 'sess-lost' };
          yield { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-lost', result: 'PRE_PARK_FACT', num_turns: 1, total_cost_usd: 0.01 };
          return;
        }
        if (callNum === 2) {
          throw new Error('No conversation found with session ID: sess-lost');
        }
        yield { type: 'assistant', message: { id: 'cp-3', model: 'gemini-4-neon', content: [{ type: 'text', text: 'CHECKPOINT_OK' }] }, session_id: 'sess-fresh' };
        yield { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-fresh', result: 'CHECKPOINT_OK', num_turns: 1, total_cost_usd: 0.01 };
      },
    });
    const res = await runTask({
      friendlyModel: 'test-gw',
      prompt: '检查点降级测试',
      cwd: scratch,
      config: sdkConfig,
      progress: createProgress({ quiet: true, label: 'test-gw' }),
      queryImpl,
    });
    assert.equal(res.ok, true, `Anthropic 协议丢失会话应降级检查点成功: ${res.error}`);
    assert.equal(callNum, 3);
    assert.equal(promptsSeen[1].resume, 'sess-lost');
    assert.equal(promptsSeen[2].resume, null);
    assert.match(promptsSeen[2].text, /会话记录不可用.*检查点/s);
    assert.match(promptsSeen[2].text, /PRE_PARK_FACT/);
    assert.match(promptsSeen[2].text, /唤醒核对/);
    assert.equal(queueRecord(cpRunId)?.state, 'running');
    delete process.env.FLEET_DETACHED_RUN_ID;
    delete process.env.FLEET_SLOT_RUN_ID;
  }
  console.log('PASS - fleet resume（SDK/Gateway）detach 保留短名、fleet-watch 追踪 parked、gh-run 绿后唤醒与无 bridge 检查点降级');

  // ── 6. 复核单 review=true 标记与常规复核首选 Neon ──────────────────────────
  {
    const rvHome = join(scratch, 'rv-home');
    const rvRepo = join(scratch, 'rv-repo');
    mkdirSync(join(rvHome, '.agents'), { recursive: true });
    mkdirSync(rvRepo, { recursive: true });
    writeFileSync(join(rvHome, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
    const rvEnv = { ...process.env, HOME: rvHome, FLEET_NO_ARCHIVE_SWEEP: '1' };
    delete rvEnv.FLEET_DETACHED_RUN_ID;
    delete rvEnv.FLEET_SLOT_RUN_ID;
    const go = (args, input = '') => spawnSync(join(root, 'bin/fleet-go'), args, { env: rvEnv, input, encoding: 'utf8', timeout: 30000 });

    // 先建原单（GPT Astra 普通改动）
    const mk = go(['new', 'mk-l1-strip', '--write', scratch, '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--goal', '整理冗余配置', '--body', '-', '--no-launch'],
      `动作: 改代码\n## 入口\n仓库: ${rvRepo}\n## 正文\n只整理一个本地工具函数。\n## 许愿目标\n希望：工具函数耗时降到现在的 1/2，先测基线。\n验收：实测耗时达标且单测全过。\n`);
    assert.equal(mk.status, 0, mk.stderr);

    // 6a. 省略 --to 自动选复审者：常规复核首选 Apily Neon（Apily 接口），且 meta.review === true、命令带 --review、taskIdentity().review === true。
    const autoRv = go(['new', 'rv-auto-agy', '--for', 'mk-l1-strip', '--auth', 'review', '--on', 'local', '--local-reason', 'test', '--goal', '复核整理', '--no-launch']);
    assert.equal(autoRv.status, 0, autoRv.stderr);
    assert.match(autoRv.stderr, /自动选 Apily Neon（Apily 接口）/, '常规复核应首选 Apily Neon（Apily 接口）');
    const autoMetaPath = join(rvHome, '.agent-fleet', 'reports', spawnSync('sh', ['-c', `ls ${rvHome}/.agent-fleet/reports`], { encoding: 'utf8' }).stdout.trim(), 'rv-auto-agy.brief.json');
    const autoMeta = JSON.parse(readFileSync(autoMetaPath, 'utf8'));
    assert.equal(autoMeta.to, 'gemini');
    assert.equal(autoMeta.model, 'apily-neon');
    assert.equal(autoMeta.review, true, '自动选中 Apily Neon 复核单必须记 review=true');
    assert.equal(taskIdentity({ briefPath: autoMeta.brief }).review, true);

    // 6b. 显式指定 --to gemini --model apily-neon / --to claude / --to gpt / --to gemini + --for + --auth review，一律 review=true。
    for (const [rvName, extraArgs] of [
      ['rv-explicit-apily-neon', ['--to', 'gemini', '--model', 'apily-neon']],
      ['rv-explicit-claude', ['--to', 'claude-api', '--tier', 'sonnet']],
      ['rv-explicit-gpt', ['--to', 'gpt', '--sol']],
    ]) {
      const r = go(['new', rvName, ...extraArgs, '--for', 'mk-l1-strip', '--auth', 'review', '--on', 'local', '--local-reason', 'test', '--goal', '复核整理', '--no-launch']);
      assert.equal(r.status, 0, `${rvName}: ${r.stderr}`);
      const metaPath = join(rvHome, '.agent-fleet', 'reports', spawnSync('sh', ['-c', `ls ${rvHome}/.agent-fleet/reports`], { encoding: 'utf8' }).stdout.trim(), `${rvName}.brief.json`);
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      assert.equal(meta.review, true, `${rvName} 显式指定 --to 也必须记 review=true`);
      assert.equal(taskIdentity({ briefPath: meta.brief }).review, true, `${rvName} taskIdentity().review 必须为 true`);
    }
    const agyRv = go(['new', 'rv-explicit-agy', '--to', 'gemini', '--for', 'mk-l1-strip', '--auth', 'review', '--on', 'local', '--local-reason', 'test', '--goal', '复核整理', '--dry-run']);
    assert.equal(agyRv.status, 0, agyRv.stderr);
    assert.match(agyRv.stderr, /将执行：fleet copy [^\n]* --review/, '显式 --to gemini 复核单也必须带 --review');

    // 6c. 兼容历史 brief.json（有 for + auth=['review'] 但 review: false）：taskIdentity 仍兜底判 review=true。
    const legacyBrief = join(scratch, 'legacy-rv.brief.md');
    writeFileSync(legacyBrief, '动作: 只读\n');
    writeFileSync(legacyBrief.replace(/\.md$/, '.json'), JSON.stringify({ for: 'mk-l1-strip', auth: ['review'], actions: ['只读'], review: false }));
    assert.equal(taskIdentity({ briefPath: legacyBrief }).review, true, '历史 --for + review 授权单 taskIdentity 应兜底判 review=true');
  }
  console.log('PASS - 复核单 --for + --auth review 一律 review=true（含显式/自动选 Gemini/Neon）且常规复核首选 Neon');

  // ── 7. fleet say --ask 沿续跑链找信号（完整 ID 与唯一前缀，含原单 runId 与短名 .asks）──
  {
    const askRuns = join(scratch, 'say-ask-runs');
    mkdirSync(askRuns, { recursive: true });
    process.env.AGENT_FLEET_RUNS_DIR = askRuns;
    const nowIso = new Date().toISOString();

    // 场景 7a：ask 写在原单 runId.asks，当前在跑的是两跳 resume 续跑单（parked/running），用 8 位前缀与完整 ID 均能找到并关闭原单信号。
    const origId = '2026-12-06T04-58-04-688Z-detach-1e2c0c62';
    const hop1Id = '2026-12-06T06-14-45-473Z-apily-neon';
    const hop2Id = '2026-12-06T08-10-00-000Z-detach-99aa11bb';
    writeFileSync(join(askRuns, `${origId}.json`), JSON.stringify({
      detach: true, runId: origId, name: 'bin-search-neon', status: 'done',
      cwd: scratch, model: 'apily-neon', startedAt: nowIso, heartbeatAt: nowIso, finishedAt: nowIso,
    }));
    writeFileSync(join(askRuns, `${hop1Id}.pid.json`), JSON.stringify({
      pid: 999999, model: 'apily-neon', cwd: scratch, resumedFrom: origId, finished: true,
    }));
    writeFileSync(join(askRuns, `${hop2Id}.json`), JSON.stringify({
      detach: true, runId: hop2Id, name: 'bin-search-neon', status: 'running', pid: process.pid,
      childPid: process.pid, command: '', childCommand: '', resumedFrom: hop1Id,
      cwd: scratch, model: 'apily-neon', startedAt: nowIso, heartbeatAt: nowIso,
    }));
    writeFileSync(join(askRuns, `${hop2Id}.queue.json`), JSON.stringify({ runId: hop2Id, state: 'parked' }));

    const askFullId1 = '5a8dcdb4-888b-401b-a632-368817ff945f';
    const askFullId2 = '7b2e9910-1111-4222-8333-444455556666';
    // 复现真实场景：5a8dcdb4 记在短名 bin-search-neon.asks；7b2e9910 记在原单 origId.asks。
    writeFileSync(join(askRuns, 'bin-search-neon.asks'), JSON.stringify({
      type: 'ask', id: askFullId1, runId: 'bin-search-neon', kind: 'challenge', text: '选方案 A 还是 B', at: nowIso,
    }) + '\n');
    writeFileSync(join(askRuns, `${origId}.asks`), JSON.stringify({
      type: 'ask', id: askFullId2, runId: origId, kind: 'decision', text: '是否切流', at: nowIso,
    }) + '\n');
    assert.equal(pendingFor('bin-search-neon').length, 1);
    assert.equal(pendingFor(origId).length, 1);

    // 用 8 位前缀 5a8dcdb4 对正在跑的续跑单 hop2Id 答复
    const r1 = deliverSay(hop2Id, '批准方案 A', { cwd: scratch, askId: '5a8dcdb4' });
    assert.equal(r1.delivered, true);
    assert.equal(r1.runId, hop2Id);
    assert.equal(pendingFor('bin-search-neon').length, 0, '短名 .asks 上的信号必须标记已答');
    const hop2Inbox1 = readFileSync(join(askRuns, `${hop2Id}.inbox`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(hop2Inbox1[0].askId, askFullId1, '收件箱应写入规范完整 askId');
    assert.equal(hop2Inbox1[0].text, '批准方案 A');

    // 用完整 ID 对原单 origId.asks 上的信号通过短名 bin-search-neon（解析到活跃续跑单 hop2Id）答复
    const r2 = deliverSay('bin-search-neon', '确认切流', { cwd: scratch, askId: askFullId2 });
    assert.equal(r2.delivered, true);
    assert.equal(r2.runId, hop2Id);
    assert.equal(pendingFor(origId).length, 0, '原单 runId.asks 上的信号必须标记已答');
    assert.equal(allPending().length, 0, '全部未答信号应已清空');

    // 场景 7b：前缀不唯一时必须明确拒绝，绝不误答。
    writeFileSync(join(askRuns, `${origId}.asks`),
      JSON.stringify({ type: 'ask', id: 'abcd1111-0000-4000-8000-000000000001', runId: origId, kind: 'decision', text: '一', at: nowIso }) + '\n' +
      JSON.stringify({ type: 'ask', id: 'abcd2222-0000-4000-8000-000000000002', runId: origId, kind: 'decision', text: '二', at: nowIso }) + '\n',
    );
    assert.throws(() => deliverSay(hop2Id, '答复', { cwd: scratch, askId: 'abcd' }), /前缀不唯一/);
    assert.equal(pendingFor(origId).length, 2, '前缀冲突时不得误关闭任一信号');
    // 提供足够长前缀即可唯一答复其中一条
    const r3 = deliverSay(hop2Id, '只答第一条', { cwd: scratch, askId: 'abcd1111' });
    assert.equal(r3.delivered, true);
    assert.equal(pendingFor(origId).length, 1);
  }
  console.log('PASS - fleet say --ask 沿续跑链查找（完整 ID 与唯一前缀、原单 runId 与短名 .asks）并标记已答');

  console.log('ALL PASS - resume-robust-test');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
}
