// 端到端与单元验收测试：
// 1. 点名调遣令「停用」通道（claude-api 等）：不拦截、不报错，按 executor-caps.json 直接改派（复核优先 Codex 且不派回原执行者），
//    打印「X 已停用，改派到 Y」，台账记一行；三张原失败复核单参数回放全部 <1s 落到 Codex/Neon/agy、0 张派到 claude。
// 2. 运行中报 issue with the selected model / may not exist or you may not have access / Credit balance is too low：
//    源头识别为通道不可用/额度不足，自动写调遣令停用（原因以「自动：」开头），并按能做名单自动改派续跑，无需人工 relaunch。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { classifyRunnerErrorChannel } from '../src/failure-signal.mjs';
import { firstRequestChannelUnavailableEvidence, runTask } from '../src/run-task.mjs';
import { buildBrief } from '../src/brief.mjs';
import { subscriptionClaude } from '../src/claude-sub.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Self-invoked supervisor / mock worker mode for queue admission & runtime auto-fallback E2E.
if (process.argv[2] === '__supervise') {
  const { supervise } = await import(join(root, 'src/detach.mjs'));
  await supervise(fileURLToPath(import.meta.url));
  process.exit(0);
}

if (process.argv[2] && process.argv[2] !== '__test') {
  const cmd = process.argv[2];
  const args = process.argv.slice(3);
  const flagVal = name => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  const report = flagVal('--report');
  const modelFlag = flagVal('--model');
  const model = cmd === 'sonnet' ? 'claude-sonnet'
    : cmd === 'code' ? 'gpt-6.3-astra'
    : cmd === 'grok-cli' ? 'grok-cli:default'
    : (modelFlag || 'agy');
  const failMode = process.env.FAILOVER_TEST_SONNET_MODE || '';
  if (cmd === 'sonnet' && failMode) {
    const errText = failMode === 'credit'
      ? 'Claude Code returned an error result: Your credit balance is too low to access the Anthropic API.'
      : "Claude Code returned an error result: There's an issue with the selected model (sonnet). It may not exist or you may not have access to it.";
    const sig = classifyRunnerErrorChannel({ source: 'run-task', errorChannel: errText });
    const chUnavail = firstRequestChannelUnavailableEvidence({
      message: errText,
      failureSignal: sig,
      explicitRefusal: false,
      preToolObserved: false,
      toolCalls: 0,
      assistantTurnMessages: 0,
      queryCount: 1,
    });
    if (process.send) {
      process.send({
        brief: buildBrief({
          ok: false,
          model,
          route: model,
          resolvedModel: '<synthetic>',
          toolCalls: 0,
          durationMs: 25,
          error: '调用 Claude Agent SDK 失败: ' + errText,
          failureSignal: sig,
          channelUnavailable: chUnavail,
        }),
        resultText: errText + '\n',
      });
    }
    await delay(20);
    process.exit(1);
  }
  if (report) writeFileSync(report, `## 结论\n可放行：${model} 复核完成。\n`);
  if (process.send) {
    process.send({
      brief: {
        ok: true,
        verdict: 'ok',
        pending: 'none',
        model,
        route: model,
        resolvedModel: model,
        reportPath: report,
        toolCalls: 1,
        durationMs: 25,
      },
      resultText: `ok:${model}\n`,
    });
  }
  await delay(20);
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), 'fleet-disabled-failover-'));

try {
  // ---------------------------------------------------------------------------
  // 1. 源头错误分类与 firstRequestChannelUnavailableEvidence 边界
  // ---------------------------------------------------------------------------
  {
    const s1 = classifyRunnerErrorChannel({
      source: 'run-task',
      errorChannel: "Claude Code returned an error result: There's an issue with the selected model (sonnet). It may not exist or you may not have access to it.",
    });
    assert.equal(s1.code, 'channel-unavailable');
    assert.equal(s1.category, 'auth');
    assert.equal(firstRequestChannelUnavailableEvidence({
      message: s1.raw,
      failureSignal: s1,
      explicitRefusal: false,
      preToolObserved: false,
      toolCalls: 0,
      assistantTurnMessages: 0,
      queryCount: 1,
    }), true);

    const s2 = classifyRunnerErrorChannel({
      source: 'run-task',
      errorChannel: 'Credit balance is too low',
    });
    assert.equal(s2.code, 'quota');
    assert.equal(s2.category, 'quota');
    assert.equal(firstRequestChannelUnavailableEvidence({
      message: 'Credit balance is too low',
      failureSignal: s2,
      explicitRefusal: false,
      preToolObserved: false,
      toolCalls: 0,
      assistantTurnMessages: 0,
      queryCount: 1,
    }), true);

    // 边界：已有工具调用、显式拒做、权限拒绝、续跑均不得触发自动改派
    for (const patch of [
      { toolCalls: 1 },
      { assistantTurnMessages: 1 },
      { queryCount: 2 },
      { explicitRefusal: true },
      { preToolObserved: true },
      { resume: 'prev-sess' },
      { resumedFrom: 'prev-run' },
      { message: 'issue with the selected model; permission denied' },
      { failureSignal: { code: 'auth', category: 'auth', raw: '403 Forbidden' }, message: '403 Forbidden' },
    ]) {
      assert.equal(firstRequestChannelUnavailableEvidence({
        message: s1.raw,
        failureSignal: s1,
        explicitRefusal: false,
        preToolObserved: false,
        toolCalls: 0,
        assistantTurnMessages: 0,
        queryCount: 1,
        ...patch,
      }), false, JSON.stringify(patch));
    }

    // 真实 runTask + <synthetic> 助手错误消息：assistantTurnMessages 保持 0，产出 channelUnavailable=true
    const cfg = {
      'claude-sonnet': {
        model: 'sonnet',
        baseURL: 'http://127.0.0.1:1',
        apiKeyEnv: 'TEST_DUMMY_KEY',
        authHeader: 'x-api-key',
      },
    };
    process.env.TEST_DUMMY_KEY = 'dummy-local-only';
    for (const [label, syntheticMsg, expectedCode] of [
      ['model-access', "There's an issue with the selected model (sonnet). It may not exist or you may not have access to it.", 'channel-unavailable'],
      ['credit-low', 'Credit balance is too low', 'quota'],
    ]) {
      const res = await runTask({
        friendlyModel: 'claude-sonnet',
        prompt: '复核任务',
        cwd: scratch,
        config: cfg,
        queryImpl: () => (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'sess-synth-1' };
          yield {
            type: 'assistant',
            session_id: 'sess-synth-1',
            message: { model: '<synthetic>', content: [{ type: 'text', text: syntheticMsg }] },
          };
          throw new Error('Claude Code returned an error result: ' + syntheticMsg);
        })(),
      });
      assert.equal(res.ok, false, label);
      assert.equal(res.failureSignal?.code, expectedCode, `${label}: ${JSON.stringify(res.failureSignal)}`);
      assert.equal(res.channelUnavailable, true, `${label}: expected channelUnavailable=true`);
      assert.equal(res.toolCalls, 0, label);
    }
    delete process.env.TEST_DUMMY_KEY;
    console.log('PASS 1 - 源头错误分类与 runTask <synthetic> 通道不可用识别');
  }

  // ---------------------------------------------------------------------------
  // 2. 许愿目标 1：三张原失败复核单参数回放 + 非 Codex maker 复核优先 Codex + 台账落盘
  // ---------------------------------------------------------------------------
  {
    const dir = join(scratch, 'replay-disabled');
    const home = join(dir, 'home');
    const runsDir = join(dir, 'runs');
    const binDir = join(dir, 'bin');
    const orderFile = join(home, '.agent-fleet/dispatch-order.md');
    const ledgerFile = join(home, '.agent-fleet/ledger.jsonl');
    const callsFile = join(dir, 'calls.jsonl');
    for (const d of [join(home, '.agent-fleet/reports'), join(home, '.claude'), runsDir, binDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, '.claude/CLAUDE.md'), '你是这单的负责人，自己掌握全局\n');
    writeFileSync(orderFile, [
      '# 调遣令',
      '| 执行者 | 状态 | 有效至 | 原因 |',
      '|---|---|---|---|',
      '| apily | 正常 | 用户另说 | 正常 |',
      '| codex | 正常 | 用户另说 | |',
      '| claude-api | 停用 | 2027-01-01T08:00+08:00 | 自动：额度用完，每月 1 日重置 |',
      '| claude-sub | 正常 | 用户另说 | |',
      '| gemini-sub | 正常 | 用户另说 | |',
      '| grok | 正常 | 用户另说 | |',
      '| 全局 | 正常 | 用户另说 | |',
    ].join('\n') + '\n');

    writeFileSync(join(binDir, 'fleet'), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { recordRun } from ${JSON.stringify(join(root, 'src/ledger.mjs'))};
const a = process.argv.slice(2);
if (a[0] === 'status') { console.log('[]'); process.exit(0); }
const cmd = a[0], brief = a[1];
const flag = f => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : null; };
const name = flag('--name'), report = flag('--report'), model = flag('--model');
const route = cmd === 'sonnet' ? (model || 'claude-sonnet') : cmd === 'code' ? 'gpt-6.3-astra' : (model || 'agy');
appendFileSync(process.env.CALLS_FILE, JSON.stringify({ name, cmd, route, args: a }) + '\\n');
if (cmd === 'sonnet' && !model?.startsWith('claude-sub:')) { console.error('should not call Claude API'); process.exit(1); }
const meta = JSON.parse(readFileSync(brief.replace(/\\.md$/, '.json'), 'utf8'));
if (report) writeFileSync(report, '## 结论\\n可放行：测试替身通过。\\n');
recordRun({
  detach: true, runId: '2026-12-15T04-30-00-000Z-detach-' + Math.random().toString(16).slice(2, 10),
  taskId: meta.task_id, name, model: route, route, briefPath: brief, reportPath: report,
  status: 'done', verdict: 'ok', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
  toolCalls: 1, rerouteReason: meta.reroute_reason || null,
  brief: { ok: true, verdict: 'ok', pending: 'none', toolCalls: 1, model: route, route },
});
process.exit(0);
`, { mode: 0o755 });

    const env = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}:${process.env.PATH}`,
      AGENT_FLEET_RUNS_DIR: runsDir,
      AGENT_FLEET_ORDER_FILE: orderFile,
      AGENT_FLEET_LEDGER: ledgerFile,
      CALLS_FILE: callsFile,
      FLEET_DEFAULT_ON: 'local',
    };
    delete env.FLEET_MACHINE;
    const go = args => spawnSync(join(root, 'bin/fleet-go'), [...args, '--on', 'local', '--local-reason', 'test'], { encoding: 'utf8', env });

    for (const mk of ['rel-v2search-503', 'agent-config-sync', 'fix-apily-price-5']) {
      assert.equal(go(['new', mk, '--to', 'gpt', '--astra', '--auth', 'local-commit', '--write', scratch, '--action', '改代码', '--goal', mk, '--no-launch', '--no-lint']).status, 0);
    }
    assert.equal(go(['new', 'mk-neon-maker', '--to', 'gemini', '--model', 'apily-neon', '--auth', 'local-commit', '--write', scratch, '--action', '改代码', '--goal', 'neon', '--no-launch', '--no-lint']).status, 0);

    // 三张显式点名停用 claude-api 的复核单：必须直接报错退出、0 改派、0 调用 fleet
    for (const [rvName, forName] of [
      ['rv-v2search-gray', 'rel-v2search-503'],
      ['rv-agent-config-sync', 'agent-config-sync'],
      ['rv-apily-6', 'fix-apily-price-5'],
    ]) {
      const t0 = performance.now();
      const r = go(['new', rvName, '--to', 'claude-api', '--tier', 'sonnet', '--for', forName, '--auth', 'review', '--action', '只读', '--goal', '复核', '--no-wait', '--no-lint']);
      const ms = performance.now() - t0;
      assert.equal(r.status, 1, `${rvName} 点名停用通道应报错退出: ${r.stderr}`);
      assert.ok(ms < 1000, `${rvName} 报错耗时 ${ms.toFixed(0)}ms 应 <1000ms`);
      assert.match(r.stderr, /调遣令把 claude-api 设为「停用」/, r.stderr);
      assert.doesNotMatch(r.stderr, /改派到/, r.stderr);
    }
    assert.equal(existsSync(callsFile), false, '点名停用 claude-api 时不得调用 fleet');

    // 未点名的自动选人复核单：自动走 Apily Neon（Apily 接口），0 张派到 claude
    for (const [rvName, forName] of [
      ['rv-auto-1', 'rel-v2search-503'],
      ['rv-auto-2', 'agent-config-sync'],
    ]) {
      const r = go(['new', rvName, '--for', forName, '--auth', 'review', '--action', '只读', '--goal', '复核', '--no-wait', '--no-lint']);
      assert.equal(r.status, 0, `${rvName}: ${r.stderr}`);
      assert.match(r.stderr, /选人：独立复核自动选 Apily Neon（Apily 接口）/, r.stderr);
    }

    const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.equal(calls.filter(c => c.cmd === 'sonnet' || c.route.startsWith('claude')).length, 0, '0 张派到 claude');
    for (const c of calls) {
      assert.equal(c.route, 'apily-neon');
    }

    const ledgerRows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(ledgerRows.length, 2);
    for (const row of ledgerRows) {
      assert.equal(row.outcome, 'complete');
      assert.equal(row.channel, 'apily');
    }
    writeFileSync(join(binDir, 'claude'), `#!/bin/sh
[ "$1 $2" = "auth status" ] || exit 99
printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
`, { mode: 0o755 });
    env.FLEET_CLAUDE_SUBSCRIPTION_ONLY = '1';
    const probe = status => subscriptionClaude(env, (file, args) =>
      file === 'which' ? join(binDir, 'claude') : JSON.stringify(status));
    const valid = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' };
    assert.ok(probe(valid));
    assert.equal(probe({ ...valid, subscriptionType: null }), null);
    assert.equal(probe({ ...valid, authMethod: 'api_key' }), null);
    assert.equal(probe({ ...valid, loginExpiresAt: '2000-01-01T00:00:00Z' }), null);
    const subArgs = ['--write', scratch, '--to', 'claude', '--auth', 'local-commit', '--action', '改代码', '--no-lint'];
    const sub = go(['new', 'claude-sub-new', ...subArgs, '--goal', '检查订阅子代理路由']);
    assert.equal(sub.status, 0, sub.stderr);
    const again = go(['relaunch', 'claude-sub-new', '--new-session', '--to', 'claude']);
    assert.equal(again.status, 0, again.stderr);
    const subCalls = readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(subCalls.filter(call => call.name === 'claude-sub-new').map(call => call.route),
      ['claude-sub:sonnet', 'claude-sub:sonnet']);
    const denied = (name, ...flags) => go(['new', name, ...subArgs, '--goal', '检查订阅拒绝', ...flags]);
    const unsupported = denied('sub-unsupported', '--tier', 'fable');
    assert.notEqual(unsupported.status, 0);
    assert.match(unsupported.stderr, /Claude 订阅不支持档位 fable/);
    env.FLEET_CLAUDE_SUBSCRIPTION_ONLY = '0';
    const off = denied('sub-off');
    assert.notEqual(off.status, 0);
    assert.match(off.stderr, /Claude 订阅不可用/);
    env.FLEET_CLAUDE_SUBSCRIPTION_ONLY = '1';
    const claude = join(binDir, 'claude');
    const goodProbe = readFileSync(claude);
    writeFileSync(claude, '#!/bin/sh\nexit 2\n');
    const broken = denied('sub-probe-failed');
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /就绪探测未通过/);
    const brokenRelaunch = go(['relaunch', 'claude-sub-new', '--new-session', '--to', 'claude']);
    assert.notEqual(brokenRelaunch.status, 0);
    assert.match(brokenRelaunch.stderr, /就绪探测未通过/);
    writeFileSync(claude, goodProbe);
    assert.deepEqual(readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse), subCalls);
    console.log('PASS explicit Claude subscription rejects disabled, failed probe, unsupported tier and relaunch without API use');
    const previousEnv = process.env;
    try {
      process.env = env;
      for (const completed of [false, true]) {
        const result = await runTask({
          friendlyModel: 'claude-sub:sonnet',
          prompt: '执行原始授权任务',
          cwd: dir,
          config: {},
          queryImpl: ({ options }) => (async function* () {
            assert.equal(options.pathToClaudeCodeExecutable, join(binDir, 'claude'));
            assert.equal(options.agents['fleet-executor'].model, 'sonnet');
            assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
            const [before] = options.hooks.PreToolUse[0].hooks;
            assert.equal((await before({ tool_name: 'Bash' })).hookSpecificOutput.permissionDecision, 'deny');
            const { updatedInput } = (await before({ tool_name: 'Agent' })).hookSpecificOutput;
            assert.equal(updatedInput.prompt, '执行原始授权任务');
            assert.equal(updatedInput.run_in_background, false);
            assert.equal((await before({ tool_name: 'Agent' })).hookSpecificOutput.permissionDecision, 'deny');
            const event = { agent_id: 'test-worker', agent_type: 'fleet-executor' };
            await options.hooks.SubagentStart[0].hooks[0](event);
            assert.deepEqual(await before({ ...event, tool_name: 'Read' }), {});
            if (completed) await options.hooks.SubagentStop[0].hooks[0]({ ...event, last_assistant_message: '子代理完成' });
            yield { type: 'result', subtype: 'success', result: '父会话声称完成', is_error: false };
          })(),
        });
        assert.equal(result.ok, completed, result.error);
        if (completed) assert.equal(result.result, '子代理完成');
        else assert.match(result.error, /没有返回完成回执/);
      }
    } finally {
      process.env = previousEnv;
    }
    console.log('PASS 2 - 三张失败复核单回放全部 <1s 改派成功、0 张派到 claude、台账落盘完整');
  }

  // ---------------------------------------------------------------------------
  // 3. 准入锁层（queue.mjs + detach.mjs）：直调 sonnet 且 claude-api 停用时锁内改派
  // ---------------------------------------------------------------------------
  {
    const dir = join(scratch, 'queue-disabled');
    const runsDir = join(dir, 'runs');
    const orderFile = join(dir, 'dispatch-order.md');
    const ledgerFile = join(dir, 'ledger.jsonl');
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(orderFile, [
      '| 执行者 | 状态 | 有效至 | 原因 |',
      '|---|---|---|---|',
      '| apily | 正常 | 用户另说 | |',
      '| codex | 正常 | 用户另说 | |',
      '| claude-api | 停用 | 2027-01-01T08:00+08:00 | 自动：额度用完 |',
      '| gemini-sub | 正常 | 用户另说 | |',
      '| 全局 | 正常 | 用户另说 | |',
    ].join('\n') + '\n');

    const briefPath = join(dir, 'rv-direct.brief.md');
    const reportPath = join(dir, 'rv-direct.md');
    writeFileSync(briefPath, `归类：Claude 只读复核\nREPORT: ${reportPath}\n动作: 只读\n## 目标\n复核\n`);
    writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: 'task-direct-disabled',
      attemptId: 'att-direct-1',
      to: 'claude',
      tier: 'sonnet',
      review: true,
      stage: 'review',
      for: 'mk-codex',
      maker: 'astra',
      auth: ['review'],
      actions: ['只读'],
      report: reportPath,
      explicit_route: false,
      explicit_model: false,
    }));

    const prevEnv = {
      AGENT_FLEET_RUNS_DIR: process.env.AGENT_FLEET_RUNS_DIR,
      AGENT_FLEET_ORDER_FILE: process.env.AGENT_FLEET_ORDER_FILE,
      AGENT_FLEET_LEDGER: process.env.AGENT_FLEET_LEDGER,
      FLEET_MACHINE: process.env.FLEET_MACHINE,
      FAILOVER_TEST_SONNET_MODE: process.env.FAILOVER_TEST_SONNET_MODE,
    };
    process.env.AGENT_FLEET_RUNS_DIR = runsDir;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.AGENT_FLEET_LEDGER = ledgerFile;
    delete process.env.FLEET_MACHINE;
    delete process.env.FAILOVER_TEST_SONNET_MODE;

    const warnings = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = (...a) => warnings.push(a.join(' '));
    console.log = () => {};
    try {
      const { launchDetached, readState, waitDetached } = await import(join(root, 'src/detach.mjs'));
      // 3a. 显式点名任务（explicitRoute=true）停用时绝不在准入锁层改派
      const explicitRunId = await launchDetached(
        fileURLToPath(import.meta.url),
        ['sonnet', briefPath, '--report', reportPath, '--review'],
        { cwd: dir, model: 'claude-sonnet', briefPath, name: 'rv-direct-explicit', reportPath, review: true, auth: ['review'], actions: ['只读'], noWait: true, taskId: 'task-direct-explicit', explicitRoute: true },
      );
      await waitDetached(explicitRunId, { quiet: true, timeout: 15 });
      for (let i = 0; i < 60 && !readState(explicitRunId)?.admissionReleased; i++) await delay(25);
      assert.equal(readState(explicitRunId).route, 'claude-sonnet', '点名任务在准入锁层不得被改派');
      // 3b. 未点名任务（explicitRoute=false）在准入锁层原子改派并记台账
      const runId = await launchDetached(
        fileURLToPath(import.meta.url),
        ['sonnet', briefPath, '--report', reportPath, '--review'],
        { cwd: dir, model: 'claude-sonnet', briefPath, name: 'rv-direct', reportPath, review: true, auth: ['review'], actions: ['只读'], noWait: true, taskId: 'task-direct-disabled', explicitRoute: false },
      );
      const code = await waitDetached(runId, { quiet: true, timeout: 15 });
      assert.equal(code, 0);
      for (let i = 0; i < 60 && !readState(runId)?.admissionReleased; i++) await delay(25);
      const st = readState(runId);
      assert.equal(st.status, 'done');
      assert.ok(['apily-neon', 'agy'].includes(st.route), `应改派到 Neon/agy，实际 ${st.route}`);
      assert.match(st.rerouteReason || '', /^claude-api 已停用，改派到 (?:Neon|agy)/);
      assert.ok(warnings.some(w => /claude-api 已停用，改派到 (?:Neon|agy)/.test(w)), JSON.stringify(warnings));
      const rows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const reroutedRow = rows.find(r => r.runId === runId);
      assert.match(reroutedRow?.reroute || '', /^claude-api 已停用，改派到 (?:Neon|agy)/);
    } finally {
      console.error = origErr;
      console.log = origLog;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    console.log('PASS 3 - 准入锁层直调 claude-sonnet 停用时原子改派并记台账');
  }

  // ---------------------------------------------------------------------------
  // 4. 许愿目标 2：运行中报模型不可用 / Credit balance is too low → 自动记调遣令停用 + 自动改派续跑
  // ---------------------------------------------------------------------------
  for (const [scenarioName, failMode, makerTo, makerFlag, expectedRoutes] of [
    ['runtime-model-issue-codex-maker', 'model', 'gpt', '--astra', ['apily-neon', 'agy']],
    ['runtime-credit-low-neon-maker', 'credit', 'gemini', '--model', ['gpt-6.3-astra']],
  ]) {
    const dir = join(scratch, scenarioName);
    const home = join(dir, 'home');
    const runsDir = join(dir, 'runs');
    const binDir = join(dir, 'bin');
    const orderFile = join(home, '.agent-fleet/dispatch-order.md');
    const ledgerFile = join(home, '.agent-fleet/ledger.jsonl');
    for (const d of [join(home, '.agent-fleet/reports'), join(home, '.claude'), runsDir, binDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, '.claude/CLAUDE.md'), '你是这单的负责人，自己掌握全局\n');
    // 初始时 claude-api 是「正常」，运行中才失败
    writeFileSync(orderFile, [
      '# 调遣令',
      '| 执行者 | 状态 | 有效至 | 原因 |',
      '|---|---|---|---|',
      '| apily | 正常 | 用户另说 | |',
      '| codex | 正常 | 用户另说 | |',
      '| claude-api | 正常 | 用户另说 | |',
      '| claude-sub | 正常 | 用户另说 | |',
      '| gemini-sub | 正常 | 用户另说 | |',
      '| grok | 正常 | 用户另说 | |',
      '| 全局 | 正常 | 用户另说 | |',
    ].join('\n') + '\n');

    // Fake fleet wrapper that delegates to real launchDetached + waitDetached using our test worker.
    writeFileSync(join(binDir, 'fleet'), `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
import { launchDetached, waitDetached } from ${JSON.stringify(join(root, 'src/detach.mjs'))};
const a = process.argv.slice(2);
if (a[0] === 'status') { console.log('[]'); process.exit(0); }
const cmd = a[0], briefPath = a[1];
const flag = f => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : null; };
const name = flag('--name');
const reportPath = flag('--report');
const modelFlag = flag('--model');
const review = a.includes('--review');
const model = cmd === 'sonnet' ? 'claude-sonnet' : cmd === 'code' ? 'gpt-6.3-astra' : (modelFlag || 'agy');
const workerArgs = [cmd, briefPath, ...(reportPath ? ['--report', reportPath] : []), ...(modelFlag ? ['--model', modelFlag] : []), ...(review ? ['--review'] : [])];
const forceAuto = process.env.FAILOVER_FORCE_AUTO === '1';
if (forceAuto && briefPath) {
  const metaPath = briefPath.replace(/\\.md$/, '.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.explicit_route = false;
  meta.explicit_model = false;
  writeFileSync(metaPath, JSON.stringify(meta));
}
const runId = await launchDetached(${JSON.stringify(fileURLToPath(import.meta.url))}, workerArgs, {
  cwd: ${JSON.stringify(dir)}, model, briefPath, name, reportPath, review, auth: ['review'], actions: ['只读'], noWait: true,
  ...(forceAuto ? { explicitRoute: false } : {}),
});
process.exitCode = await waitDetached(runId, { quiet: true, timeout: 25 });
`, { mode: 0o755 });

    const env = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}:${process.env.PATH}`,
      AGENT_FLEET_RUNS_DIR: runsDir,
      AGENT_FLEET_ORDER_FILE: orderFile,
      AGENT_FLEET_LEDGER: ledgerFile,
      FLEET_DEFAULT_ON: 'local',
      FAILOVER_TEST_SONNET_MODE: failMode,
    };
    delete env.FLEET_MACHINE;

    const makerArgs = makerFlag === '--model'
      ? ['new', 'maker-task', '--to', makerTo, '--model', 'apily-neon', '--auth', 'local-commit', '--write', scratch, '--action', '改代码', '--goal', '原单', '--no-launch', '--no-lint', '--on', 'local', '--local-reason', 'test']
      : ['new', 'maker-task', '--to', makerTo, makerFlag, '--auth', 'local-commit', '--write', scratch, '--action', '改代码', '--goal', '原单', '--no-launch', '--no-lint', '--on', 'local', '--local-reason', 'test'];
    const mk = spawnSync(join(root, 'bin/fleet-go'), makerArgs, { encoding: 'utf8', env });
    assert.equal(mk.status, 0, mk.stderr);

    // 4a. 点名 --to claude-api 运行中失败：原样报错退出，绝不自动改派
    const pExplicit = spawn(join(root, 'bin/fleet-go'), [
      'new', 'rv-runtime-explicit', '--to', 'claude-api', '--tier', 'sonnet', '--for', 'maker-task',
      '--auth', 'review', '--action', '只读', '--goal', '点名通道失败不改派', '--on', 'local', '--local-reason', 'test', '--no-lint',
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let eOut = '', eErr = '';
    pExplicit.stdout.on('data', b => { eOut += b; });
    pExplicit.stderr.on('data', b => { eErr += b; });
    const [eCode] = await once(pExplicit, 'close');
    assert.equal(eCode, 1, `${scenarioName} explicit should fail without auto-failover: out=${eOut}\nerr=${eErr}`);
    const explicitStates = readdirSync(runsDir)
      .filter(n => n.endsWith('.json') && n.indexOf('.') === n.length - 5)
      .map(n => JSON.parse(readFileSync(join(runsDir, n), 'utf8')))
      .filter(r => r.detach && r.name === 'rv-runtime-explicit');
    assert.equal(explicitStates.length, 1, `${scenarioName} explicit must NOT auto-failover`);
    assert.equal(explicitStates[0].route, 'claude-sonnet');
    assert.equal(explicitStates[0].status, 'failed');
    // 等待显式失败单的终态自动记账落盘后再重置 orderFile，避免和 4b 竞争写 dispatch-order.md
    for (let i = 0; i < 80; i++) {
      const curOrder = readFileSync(orderFile, 'utf8');
      if (/^\| claude-api \| 停用 \| [^|]+ \| 自动：/m.test(curOrder)) break;
      await delay(25);
    }

    // 4b. 未点名（自动选人）任务运行中通道不可用：自动记停用并无缝改派
    writeFileSync(orderFile, readFileSync(orderFile, 'utf8').replace(/^\| claude-api \|[^\n]+$/m, '| claude-api | 正常 | 用户另说 | |'));
    const p = spawn(join(root, 'bin/fleet-go'), [
      'new', 'rv-runtime', '--to', 'claude-api', '--tier', 'sonnet', '--for', 'maker-task',
      '--auth', 'review', '--action', '只读', '--goal', '运行中通道不可用自动改派', '--on', 'local', '--local-reason', 'test', '--no-lint',
    ], { env: { ...env, FAILOVER_FORCE_AUTO: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', b => { out += b; });
    p.stderr.on('data', b => { err += b; });
    const [code] = await once(p, 'close');
    assert.equal(code, 0, `${scenarioName} should auto-failover and succeed: out=${out}\nerr=${err}`);

    // 1) 调遣令自动记 claude-api 停用，且原因以「自动：」开头
    const orderAfter = readFileSync(orderFile, 'utf8');
    const claudeRow = orderAfter.split('\n').find(l => l.startsWith('| claude-api |')) || '';
    assert.match(claudeRow, /^\| claude-api \| 停用 \| [^|]+ \| 自动：/, `${scenarioName} order row: ${claudeRow}`);

    // 2) 两次运行共享同一个 taskId：第一次 claude-sonnet 失败，第二次自动改派成功且不派回 maker
    const states = readdirSync(runsDir)
      .filter(n => n.endsWith('.json') && n.indexOf('.') === n.length - 5)
      .map(n => JSON.parse(readFileSync(join(runsDir, n), 'utf8')))
      .filter(r => r.detach && r.name === 'rv-runtime')
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    assert.equal(states.length, 2, `${scenarioName} states: ${JSON.stringify(states.map(s => [s.runId, s.route, s.status]))}`);
    assert.equal(states[0].route, 'claude-sonnet');
    assert.equal(states[0].status, 'failed');
    assert.equal(states[0].brief?.channelUnavailable, true);
    assert.equal(states[1].status, 'done');
    assert.equal(states[1].autoFallbackFrom, states[0].runId);
    assert.equal(states[1].taskId, states[0].taskId);
    assert.ok(expectedRoutes.includes(states[1].route), `${scenarioName}: expected ${expectedRoutes}, got ${states[1].route}`);

    // 3) 台账记录最终为 complete 且 switched=true、reroute 非空
    const ledgerRows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const lastRow = ledgerRows.find(r => r.runId === states[1].runId);
    assert.equal(lastRow.outcome, 'complete');
    assert.equal(lastRow.task?.switched, true);
    assert.match(lastRow.reroute || '', /claude-api 不可用，自动改派到 (?:Codex|Neon|agy)/, JSON.stringify(lastRow));
    console.log(`PASS 4 (${scenarioName}) - 点名失败不改派；未点名运行中通道不可用自动记停用并无缝改派到 ${states[1].route}`);
  }

  console.log('ALL disabled-route-failover tests passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
