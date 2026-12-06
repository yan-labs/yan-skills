// 覆盖四项可靠性修复的最小测试：
// 1. --rework-of：原单非终态结论（如受阻）如实作为历史背景展示，新目标/正文前置，旧原单正文里的目标与完成标准不泄漏。
// 2. Codex resume 已归档会话：自动 thread/unarchive 后再 thread/resume，失败时不触发多余 thread/archive。
// 3. 瞬时网络错误退避重试：Codex（workspace routing discovery failed）、agy（EOF）、Gateway/SDK（ECONNRESET）按递增退避重试 3 次，仍失败判 network；非网络错不重试。
// 4. fleet resume（SDK/Gateway 如 kollab-gateway-neon）：走 detach 保留短名/报告/brief 并纳入 fleet-watch 追踪；Anthropic 协议启用 fleetPark，park 在 gh-run 时状态保持 parked，CI 绿后自动唤醒并续接原会话。
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  classifyAgyFailureChannel, classifyRunnerErrorChannel,
  isTransientNetworkFailure, NETWORK_RETRY_CONTINUE_PROMPT,
} from '../src/failure-signal.mjs';
import { continuationRules } from '../src/code-continue.mjs';
import { runCode } from '../src/code-runner.mjs';
import { runAgy } from '../src/agy-runner.mjs';
import { runTask } from '../src/run-task.mjs';
import { createProgress } from '../src/progress.mjs';
import { registerQueue, acquireSlot, queueRecord } from '../src/queue.mjs';
import { writeYield } from '../src/yield.mjs';
import { resolveDetached } from '../src/detach.mjs';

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
    'API Error: Connection dropped (ECONNRESET)',
    'responseStreamDisconnected: stream disconnected',
  ]) {
    const sig = classifyRunnerErrorChannel({ source: 'code-runner', errorChannel: sample });
    assert.equal(sig.code, 'network', `${sample} 归类为 network`);
    assert.equal(isTransientNetworkFailure(sig), true, `${sample} 应可退避重试`);
  }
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
      if (st.connectFails <= 2) return send({ id: req.id, error: { code: -32000, message: 'workspace routing discovery failed' } });
      return send({ id: req.id, result: { thread: { id: req.params.threadId } } });
    }
    return send({ id: req.id, result: { thread: { id: req.params.threadId } } });
  }
  if (req.method === 'thread/start') return send({ id: req.id, result: { thread: { id: 'thread-fresh' } } });
  if (req.method === 'turn/start') {
    const st = readState();
    const tid = req.params.threadId;
    const turnId = 'turn-' + (st.turnFails + 1);
    send({ id: req.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } });
    setTimeout(() => {
      if (mode === 'turn-net-recover' && st.turnFails < 2) {
        st.turnFails++;
        writeState(st);
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: { message: 'workspace routing discovery failed' } } } });
        return;
      }
      if (mode === 'turn-net-exhaust') {
        st.turnFails++;
        writeState(st);
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: { message: 'workspace routing discovery failed' } } } });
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
  process.env.CODEX_HOME = join(scratch, 'empty-codex-home');
  process.env.FLEET_NETWORK_RETRY_DELAYS_MS = '20,40,80';
  delete process.env.FLEET_CODEX_BACKEND;

  async function runCodexScenario(mode, extra = {}) {
    const id = `codex-${mode}`;
    const traceFile = join(scratch, `${id}.trace`);
    const stateFile = join(scratch, `${id}.state.json`);
    process.env.FLEET_DETACHED_RUN_ID = id;
    process.env.MOCK_MODE = mode;
    process.env.MOCK_TRACE = traceFile;
    process.env.MOCK_STATE = stateFile;
    const result = await runCode({ prompt: '继续执行', cwd: scratch, codexBin: codexMock, noContinue: true, ...extra });
    const trace = existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    return { result, trace };
  }

  // 2a. 已归档会话自动 unarchive 后成功 resume，并在结束时归档。
  {
    const { result, trace } = await runCodexScenario('archived-ok', { resume: 'thread-archived-1' });
    assert.equal(result.ok, true, result.error);
    const methods = trace.map(e => e.method);
    const resumeIdx1 = methods.indexOf('thread/resume');
    const unarchiveIdx = methods.indexOf('thread/unarchive');
    const resumeIdx2 = methods.lastIndexOf('thread/resume');
    const archiveIdx = methods.indexOf('thread/archive');
    assert.ok(resumeIdx1 >= 0 && unarchiveIdx > resumeIdx1 && resumeIdx2 > unarchiveIdx, `期望 resume->unarchive->resume，实际: ${methods.join(',')}`);
    assert.ok(archiveIdx > resumeIdx2, '任务完成后重新归档');
    assert.equal(trace[unarchiveIdx].params.threadId, 'thread-archived-1');
    console.log('PASS - Codex resume 已归档会话自动 thread/unarchive 后续跑成功');
  }

  // 2b. unarchive 失败时直接报错，且不发多余 thread/archive。
  {
    const { result, trace } = await runCodexScenario('unarchive-fail', { resume: 'thread-archived-bad' });
    assert.equal(result.ok, false);
    assert.match(result.error, /archive store unreadable/);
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
  delete process.env.FLEET_DETACHED_RUN_ID;

  const savedSend = process.send;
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

  // 4c. 非网络错（429 capacity / refusal / 401 auth）绝不重试。
  for (const [label, msg, expectedCode] of [
    ['capacity', 'API Error: Request rejected (429) concurrent request limit', 'capacity'],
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

  // ── 5. fleet resume（Anthropic/Gateway SDK）+ park gh-run + watch 追踪与唤醒 ──
  // 5a. 完整 CLI 端到端：kollab-gateway-neon（Anthropic 协议，无 openai-responses bridge）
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
      'kollab-gateway-neon': {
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

    // Step 1: Launch original named kollab-gateway-neon detached run and let it finish.
    const launchOut = await runCli([
      'run', '--model', 'kollab-gateway-neon', '--prompt', '初始任务',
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
    const legacyId = '2026-12-06T07-01-58-598Z-kollab-gateway-neon';
    writeFileSync(join(parkRuns, `${legacyId}.pid.json`), JSON.stringify({
      pid: 999999,
      model: 'kollab-gateway-neon',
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

  console.log('ALL PASS - resume-robust-test');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
}
