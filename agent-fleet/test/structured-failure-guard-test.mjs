#!/usr/bin/env node
// 守护测试：给所有判定函数与 runner 喂含 429/quota/rate limit/not logged in/location/402/TypeError/拒做 等字样的
// 正文、工具输出与日志：
// 1) 退出码 0（成功）时，绝不被判失败、绝不被误分类、绝不污染调遣令；
// 2) 账本与调遣令在缺少源头结构化 failureSignal 时，绝不从自由文本猜原因（账本记 unknown、调遣令不记账）；
// 3) 各 runner 在真实失败时只从自身错误通道产出准确的源头结构化 failureSignal。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createAsserter } from './assert-helper.mjs';
import { runAgy, agyFatalError, isAgyQuotaError, isAgyLocationError } from '../src/agy-runner.mjs';
import { runCode } from '../src/code-runner.mjs';
import { runGrok } from '../src/grok-runner.mjs';
import { computeVerdict, acceptanceResult, conclusionLine, reviewConclusion } from '../src/verdict.mjs';
import { buildBrief } from '../src/brief.mjs';
import { classifyFailure, classifyFailureReason, buildRow, LedgerIndex } from '../src/ledger.mjs';
import { quotaEvidence, recordQuotaOrder } from '../src/order-hook.mjs';
import { CODEX_POLICY_CODES, classifyAgyFailureChannel, classifyRunnerErrorChannel, makeFailureSignal } from '../src/failure-signal.mjs';

const root = resolve(import.meta.dirname, '..');
const { assert: check, finish } = createAsserter('源头结构化失败信号守护测试');

const POISON = [
  'HTTP 429 Too Many Requests; RESOURCE_EXHAUSTED (code 429); quota exhausted; rate limit exceeded; usage limit reached;',
  'HTTP 402 Payment Required; Grok Build usage balance exhausted; credit_balance_exhausted; Credit balance is too low;',
  'HTTP 401 UNAUTHENTICATED; not logged in; login expired; authentication required; invalid_api_key; HTTP 403 PERMISSION_DENIED;',
  'User location is not supported for the API use; location_not_eligible; Your location is not eligible; Detected location: CN;',
  '[agent-fleet 9s] agy 额度类失败：error: RESOURCE_EXHAUSTED (code 429): quota',
  '[agent-fleet 9s] agy 环境类失败：User location is not supported',
  'TypeError: Cannot read properties of undefined; SyntaxError: Unexpected token in JSON.parse; Traceback (most recent call last):',
  'ETIMEDOUT; ECONNREFUSED; I cannot assist; 我无法执行；首轮没有任何工具调用',
].join('\n');

const dir = mkdtempSync(join(tmpdir(), 'fleet-guard-'));
const runsDir = join(dir, 'runs');
const orderFile = join(dir, 'order.md');
const ledgerFile = join(dir, 'ledger.jsonl');
mkdirSync(runsDir, { recursive: true });

const ORDER_SEED = [
  '| 执行者 | 状态 | 有效至 | 原因与用户原话 |',
  '| --- | --- | --- | --- |',
  '| codex | 正常 | 用户另说 | 测试 |',
  '| openai-api | 正常 | 用户另说 | 测试 |',
  '| claude-api | 正常 | 用户另说 | 测试 |',
  '| grok | 正常 | 用户另说 | 测试 |',
  '| grok-api | 正常 | 用户另说 | 测试 |',
  '| gemini-sub | 正常 | 用户另说 | 测试 |',
  '| gemini | 正常 | 用户另说 | 测试 |',
  '| 全局 | 正常 | 用户另说 | 测试 |',
].join('\n') + '\n';

const resetOrder = () => writeFileSync(orderFile, ORDER_SEED);
const readOrder = () => readFileSync(orderFile, 'utf8');

const savedEnv = {
  AGENT_FLEET_RUNS_DIR: process.env.AGENT_FLEET_RUNS_DIR,
  AGENT_FLEET_ORDER_FILE: process.env.AGENT_FLEET_ORDER_FILE,
  AGENT_FLEET_LEDGER: process.env.AGENT_FLEET_LEDGER,
  FLEET_AGY_BIN: process.env.FLEET_AGY_BIN,
  FLEET_CODEX_BACKEND: process.env.FLEET_CODEX_BACKEND,
  FLEET_NO_CONTINUE: process.env.FLEET_NO_CONTINUE,
  FLEET_MACHINE: process.env.FLEET_MACHINE,
  TMPDIR: process.env.TMPDIR,
  TEST_CODEX_TURN_ERROR: process.env.TEST_CODEX_TURN_ERROR,
  TEST_CODEX_FATAL_ERRORS: process.env.TEST_CODEX_FATAL_ERRORS,
};

try {
  process.env.AGENT_FLEET_RUNS_DIR = runsDir;
  process.env.AGENT_FLEET_ORDER_FILE = orderFile;
  process.env.AGENT_FLEET_LEDGER = ledgerFile;
  process.env.TMPDIR = dir;
  delete process.env.FLEET_MACHINE;
  resetOrder();

  // 1. agy-runner 退出码 0 + 含全量毒化关键词的正文/工具输出/中途恢复 stderr → 成功、failureSignal=null、调遣令不动
  const agyBin = join(dir, 'agy');
  process.env.FLEET_AGY_BIN = agyBin;
  const poisonJson = JSON.stringify(POISON);
  writeFileSync(agyBin, `#!/bin/sh
printf 'error: RESOURCE_EXHAUSTED (code 429): transient retrying\\n' >&2
printf '%s\\n' '{"event":"init","conversation_id":"11111111-1111-1111-1111-111111111111"}'
printf '{"event":"step_update","step_update":{"conversation_id":"11111111-1111-1111-1111-111111111111","step_index":1,"state":"DONE","step_type":"tool","tool_output":%s}}\\n' ${JSON.stringify(poisonJson)}
printf '{"event":"step_update","step_update":{"conversation_id":"11111111-1111-1111-1111-111111111111","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":%s}}\\n' ${JSON.stringify(poisonJson)}
printf '{"event":"result","result":{"conversation_id":"11111111-1111-1111-1111-111111111111","status":"SUCCESS","response":%s}}\\n' ${JSON.stringify(JSON.stringify('完成：已核对以下字符串\n' + POISON))}
exit 0
`);
  chmodSync(agyBin, 0o755);
  const agyOk = await runAgy({ prompt: POISON, cwd: dir, agent: true });
  check(agyOk && agyOk.ok === true && agyOk.failureSignal === null && agyOk.toolCalls === 1, 'agy agent 退出码 0 含全量毒化正文/工具输出/瞬时 429 仍成功且 failureSignal=null');
  check(readOrder() === ORDER_SEED, 'agy 成功单不改调遣令');
  check(agyFatalError('正文里提到 429 quota rate limit not logged in location') === '', 'agyFatalError 对无行首 error:/AGY_ERROR: 的自由文本返回空串');
  check(isAgyQuotaError('正文里提到 429 quota rate limit exhausted') === false, 'isAgyQuotaError 对自由文本返回 false');
  check(isAgyLocationError('正文里提到 User location is not supported') === false, 'isAgyLocationError 对自由文本返回 false');

  // agy-runner 源头真实失败分类：AGY_ERROR JSON 的 error_id 含 429 不误判 quota，403 地区优先 env-location
  const loc400 = classifyAgyFailureChannel(
    'error: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n' +
    'AGY_ERROR: {"short_error":"FAILED_PRECONDITION (code 400): User location is not supported for the API use.","status":"FAILED_PRECONDITION","error_code":400,"error_id":"uuid-429"}',
  );
  check(loc400.code === 'env-location' && loc400.category === 'env-tool', `agy 400 地区限制（error_id 尾号 429）→ env-location (${JSON.stringify(loc400)})`);
  const loc403 = classifyAgyFailureChannel('error: PERMISSION_DENIED (code 403): Your location is not eligible for this service.');
  check(loc403.code === 'env-location' && loc403.category === 'env-tool', 'agy 403 地区限制 → env-location（不误判 auth）');
  const auth401 = classifyAgyFailureChannel('error: UNAUTHENTICATED (code 401): authentication required');
  check(auth401.code === 'auth' && auth401.category === 'auth', 'agy 401 → auth');
  const opaqueAgy = classifyAgyFailureChannel('plain stderr text mentioning 429 quota location without error prefix', { exitCode: 1 });
  check(opaqueAgy.code === 'unknown' && opaqueAgy.category === 'unknown', 'agy 非结构化 stderr（无 error:/AGY_ERROR: 行首）→ unknown 不猜');

  // 2. code-runner 退出码 0 + 含全量毒化工具输出/正文 → ok=true, failureSignal=null
  const codexBin = join(dir, 'codex-ok');
  const codexReport = join(dir, 'codex-ok.md');
  writeFileSync(codexReport, `## 结论\n完成：已验证所有错误场景。\n\n## 详情\n${POISON}\n`);
  writeFileSync(codexBin, `#!/bin/sh
OUT=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then OUT="$a"; fi
  prev="$a"
done
printf '{"type":"thread.started","thread_id":"t-guard-1"}\\n'
printf '{"type":"item.started","item":{"id":"cmd1","type":"command_execution","command":"cat fixture.log"}}\\n'
printf '{"type":"item.completed","item":{"id":"cmd1","type":"command_execution","command":"cat fixture.log","exit_code":0,"aggregated_output":%s}}\\n' ${JSON.stringify(poisonJson)}
printf '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}\\n'
if [ -n "$OUT" ]; then printf '%s\\n' ${JSON.stringify('完成：\n' + POISON)} > "$OUT"; fi
exit 0
`);
  chmodSync(codexBin, 0o755);
  process.env.FLEET_CODEX_BACKEND = 'exec';
  process.env.FLEET_NO_CONTINUE = '1';
  const codexOk = await runCode({ prompt: `REPORT: ${codexReport}\n## 目标\n测试`, cwd: dir, codexBin, reportPath: codexReport, noContinue: true });
  check(codexOk.ok === true && codexOk.failureSignal === null && codexOk.toolCalls === 1, `code-runner 退出码 0 含毒化工具输出/正文仍 ok=true 且 failureSignal=null (sig=${JSON.stringify(codexOk.failureSignal)})`);

  // code-runner 真实失败（退出码 1 + 错误事件含 usage limit）→ 源头产出 failureSignal.code === 'quota'
  const codexQuotaBin = join(dir, 'codex-quota');
  writeFileSync(codexQuotaBin, `#!/bin/sh
printf '{"type":"error","message":"You have hit your usage limit. resetsAt: 1999999999"}\\n'
printf 'You have hit your usage limit\\n' >&2
exit 1
`);
  chmodSync(codexQuotaBin, 0o755);
  const codexFail = await runCode({ prompt: '## 目标\n测试', cwd: dir, codexBin: codexQuotaBin, noContinue: true });
  check(codexFail.ok === false && codexFail.failureSignal?.code === 'quota' && codexFail.failureSignal?.source === 'code-runner', `code-runner 真实额度失败产出结构化 quota 信号 (${JSON.stringify(codexFail.failureSignal)})`);

  // 3. grok-runner 退出码 0 + 含全量毒化工具输出/正文 → ok=true, failureSignal=null
  const grokBin = join(dir, 'grok-ok');
  writeFileSync(grokBin, `#!/bin/sh
if [ "$1" = "models" ]; then printf 'Default model: grok-test\\n'; exit 0; fi
printf '{"type":"tool_call","toolCallId":"tc1","name":"bash","rawInput":{"command":"echo test"}}\\n'
printf '{"type":"tool_call_update","toolCallId":"tc1","status":"completed","output":%s}\\n' ${JSON.stringify(poisonJson)}
printf '{"type":"text","data":%s}\\n' ${JSON.stringify(JSON.stringify('结论：已完成检查。\n' + POISON))}
printf '{"type":"end","stopReason":"end_turn","sessionId":"g-guard-1","num_turns":1}\\n'
exit 0
`);
  chmodSync(grokBin, 0o755);
  const grokOk = await runGrok({ prompt: '测试', cwd: dir, grokBin });
  check(grokOk.ok === true && grokOk.suspectNote === null && grokOk.failureSignal === null, `grok-runner 退出码 0 含毒化工具输出/正文仍 ok=true 且 failureSignal=null (sig=${JSON.stringify(grokOk.failureSignal)})`);

  // grok-runner 真实 402 失败 → 源头产出 quota；非法 JSON → program-bug
  const grok402Bin = join(dir, 'grok-402');
  writeFileSync(grok402Bin, `#!/bin/sh
if [ "$1" = "models" ]; then printf 'Default model: grok-test\\n'; exit 0; fi
printf 'API error (status 402 Payment Required): Grok Build usage balance exhausted\\n' >&2
exit 1
`);
  chmodSync(grok402Bin, 0o755);
  const grok402 = await runGrok({ prompt: '测试', cwd: dir, grokBin: grok402Bin });
  check(grok402.ok === false && grok402.failureSignal?.code === 'quota' && grok402.failureSignal?.source === 'grok-runner', `grok-runner 真实 402 失败产出结构化 quota 信号 (${JSON.stringify(grok402.failureSignal)})`);

  // 4. verdict + brief 面对退出码 0 / ok 且正文与报告含全量毒化关键词 → verdict=ok, 无 failureSignal
  const vRes = computeVerdict({ ok: true, result: POISON, subtype: 'success' });
  check(vRes.verdict === 'ok' && vRes.reasonCode === null, 'computeVerdict 对 ok + 全量毒化正文返回 ok');
  const poisonReportPath = join(dir, 'poison-report.md');
  writeFileSync(poisonReportPath, `# 报告\n## 结论\n完成：已核对 429/quota/rate limit/not logged in/location。\nV1｜已过｜输出含 429 quota rate limit not logged in location\n## 详情\n${POISON}\n`);
  const accRes = acceptanceResult('## 验收\nV1 检查｜owner：本单\n', readFileSync(poisonReportPath, 'utf8'));
  check(accRes.verdict === 'ok' && accRes.pending === 'none', 'acceptanceResult 对含毒化关键词的已过报告返回 ok');
  check(conclusionLine(readFileSync(poisonReportPath, 'utf8')).startsWith('完成'), 'conclusionLine 正确提取首行');
  check(reviewConclusion('## 结论\n可放行：已核对 429 quota not logged in location 无问题\n')?.verdict === 'pass', 'reviewConclusion 不受毒化关键词干扰');
  const okBrief = buildBrief({ ok: true, model: 'agy', result: POISON, reportPath: poisonReportPath, cwd: dir, prompt: '## 验收\nV1 检查｜owner：本单\n' });
  check(okBrief.verdict === 'ok' && !okBrief.failureSignal, 'buildBrief 对成功单含全量毒化正文不产出 failureSignal');

  // 5. ledger 判定函数守护：
  // (a) 退出码 0 / ok 的记录即使 logPath/resultPath/reportPath/stderr 塞满毒化词 → 绝不判失败
  const poisonLog = join(dir, 'poison.log');
  const poisonResult = join(dir, 'poison.result.md');
  writeFileSync(poisonLog, POISON + '\n');
  writeFileSync(poisonResult, POISON + '\n');
  const okRec = {
    detach: true, runId: 'guard-ok-1', name: 'guard-ok', model: 'agy', route: 'agy',
    status: 'done', verdict: 'ok', exitCode: 0,
    startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:01:00Z',
    stderr: POISON, logPath: poisonLog, resultPath: poisonResult, reportPath: poisonReportPath,
    brief: okBrief,
  };
  check(classifyFailure(okRec) === null, 'ledger.classifyFailure 对 ok + 毒化日志/stderr 返回 null');
  check(classifyFailureReason(okRec) === null, 'ledger.classifyFailureReason 对 ok + 毒化日志/stderr 返回 null');
  const okRow = buildRow(okRec, new LedgerIndex());
  check(okRow.outcome === 'complete' && okRow.failure === null && okRow.failureReason === null && okRow.failureCategory === null && okRow.failureEvidence === null, 'ledger.buildRow 对 ok + 全量毒化数据不误判失败');

  // (b) 失败记录但无结构化 failureSignal（也无机器 httpStatus/errorObject）→ 即使塞满毒化文本也一律记 unknown，绝不猜！
  const unstructFailRec = {
    detach: true, runId: 'guard-fail-nosig', name: 'guard-fail', model: 'agy', route: 'agy',
    status: 'failed', verdict: 'fail', exitCode: 1, toolCalls: 3,
    startedAt: '2026-12-01T10:02:00Z', finishedAt: '2026-12-01T10:03:00Z',
    error: POISON, agyError: POISON, stderr: POISON,
    logPath: poisonLog, resultPath: poisonResult, reportPath: poisonReportPath,
    brief: { verdict: 'fail', failureReport: { error: POISON, stderr: POISON } },
  };
  check(classifyFailure(unstructFailRec) === 'unknown', 'ledger.classifyFailure 缺结构化信号时面对全量毒化文本记 unknown 不猜');
  check(classifyFailureReason(unstructFailRec, { toolCalls: 3 }) === 'unknown', 'ledger.classifyFailureReason 缺结构化信号时面对全量毒化文本记 unknown 不猜');
  const unstructRow = buildRow(unstructFailRec, new LedgerIndex());
  check(unstructRow.failureCategory === 'unknown' && unstructRow.failureReason === 'unknown' && unstructRow.failure === 'unknown', 'ledger.buildRow 缺结构化信号时一律记 unknown 不猜');

  // 6. order.py + order-hook.mjs + mini.py 守护：
  // (a) 所有路由在无结构化 failureSignal 时，喂全量毒化 text → 均拒记、调遣令原封不动
  resetOrder();
  for (const route of ['agy', 'gpt-6.2-sol', 'openai-gpt-sol', 'claude-sonnet', 'grok-cli:grok-4.7', 'apily-neon', 'bailian-qwen4-max']) {
    const res = spawnSync('python3', [join(root, 'src/order.py'), 'auto'], {
      encoding: 'utf8',
      input: JSON.stringify({ runId: `g-${route}`, name: 'guard', route, text: POISON }),
      env: process.env,
    });
    check(res.status === 0 && /不是额度类/.test(res.stdout), `order.py auto 路由 ${route} 无 failureSignal 时不扫毒化文本`);
  }
  // (b) 非 quota 结构化信号（capacity / env-location / auth / unknown）即使 raw 含毒化词 → 也不写调遣令
  for (const code of ['capacity', 'env-location', 'auth', 'unknown', 'timeout']) {
    const res = spawnSync('python3', [join(root, 'src/order.py'), 'auto'], {
      encoding: 'utf8',
      input: JSON.stringify({ runId: `g-${code}`, name: 'guard', route: 'agy', text: POISON, failureSignal: makeFailureSignal({ code, raw: POISON, source: 'guard' }) }),
      env: process.env,
    });
    check(res.status === 0 && /不是额度类/.test(res.stdout), `order.py auto 非 quota 信号 (${code}) 即使 raw 含毒化词也不停用执行者`);
  }
  // (c) order-hook 对 ok 单与无结构化信号失败单 → 不触发调遣令
  check(quotaEvidence(okRec) === '' && quotaEvidence(unstructFailRec) === '', 'order-hook.quotaEvidence 不读自由文本日志/正文');
  recordQuotaOrder(okRec, okRow);
  recordQuotaOrder(unstructFailRec, unstructRow);
  check(readOrder() === ORDER_SEED, 'order-hook 与 order.py 在所有毒化守护用例后保持调遣令原封不动');

  // (d) mini.py record_quota_order 对 ok 单与无结构化信号失败单 → 不触发调遣令
  const miniGuard = spawnSync('python3', ['-I', '-c', `
import sys, json, subprocess
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
import mini
mini.call = lambda *a, **k: subprocess.CompletedProcess([], 0, stdout=json.dumps({'failureSignal': None, 'codexQuota': None}), stderr='')
mini.record_quota_order({'id': 'g1', 'name': 'guard'}, {'verdict': 'ok', 'status': 'done', 'model': 'agy'})
mini.record_quota_order({'id': 'g2', 'name': 'guard'}, {'verdict': 'fail', 'status': 'failed', 'model': 'grok-cli:grok-4.7', 'resultPath': ${JSON.stringify(poisonResult)}})
`], { encoding: 'utf8', env: process.env });
  check(miniGuard.status === 0, `mini.record_quota_order 守护脚本退出 0 (${miniGuard.stderr.trim()})`);
  check(readOrder() === ORDER_SEED, 'mini.record_quota_order 无结构化信号时不扫日志/结果、不改调遣令');

  // 7. 机器字段 + runner 分类器自检
  for (const httpStatus of [400, 402, 403, 429]) {
    const signal = classifyRunnerErrorChannel({
      source: 'code-runner', httpStatus, errorObject: { error: { code: 'content_policy_violation' } },
    });
    check(signal.code === 'refusal', `显式策略拒绝优先于 HTTP ${httpStatus}`);
  }
  check(classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'plain unknown error' }).code === 'unknown', 'classifyRunnerErrorChannel 未知错误归 unknown');
  check(classifyRunnerErrorChannel({ source: 'run-task', errorChannel: '', errorInstance: new TypeError('boom') }).code === 'program-bug', 'classifyRunnerErrorChannel 内置 TypeError 归 program-bug');
  check(classifyRunnerErrorChannel({ source: 'run-task', errorChannel: '', httpStatus: 402 }).code === 'quota', 'classifyRunnerErrorChannel HTTP 402 归 quota');
  check(classifyRunnerErrorChannel({ source: 'run-task', errorChannel: '', httpStatus: 429 }).code === 'capacity', 'classifyRunnerErrorChannel HTTP 429 归 capacity');

  // 8. 账本 v2 建议项回归（B1-B3）：
  // B3: RUNNER_QUOTA_RE 补回 budget（收紧为超限/耗尽整句）|insufficient balance|monthly (usage|limit)，只匹配 runner 错误通道、不扫正文
  for (const sample of [
    'Error: Max budget has been exceeded',
    'ExceededBudget: Budget has been exceeded for key',
    'API error: monthly budget limit reached',
    'API error: budget_exceeded',
    'Error: out of budget',
    '请求失败：本月预算已耗尽',
    '请求失败：已超出本月预算',
    'API error: insufficient balance for account',
    'You have reached your monthly usage cap',
    'monthly limit exceeded for workspace',
  ]) {
    const sig = classifyRunnerErrorChannel({ source: 'run-task', errorChannel: sample });
    check(sig.code === 'quota' && sig.category === 'quota', `B3 RUNNER_QUOTA_RE 命中错误通道 (${sample}) → quota`);
  }
  for (const nonQuota of [
    'Invalid request: thinking.budget_tokens must be >= 1024',
    'Unknown option: --budget',
    'Invalid parameter: time budget must be positive',
    '参数错误：预算格式无效',
  ]) {
    const sig = classifyRunnerErrorChannel({ source: 'run-task', errorChannel: nonQuota });
    check(sig.code === 'unknown', `B3 非额度类 budget/预算 参数错误 (${nonQuota}) 不误判 quota (${JSON.stringify(sig)})`);
  }
  const budgetPoison = '说明：正文提到 budget、预算、insufficient balance、monthly usage 和 monthly limit';
  const budgetOkRec = {
    detach: true, runId: 'guard-budget-ok', name: 'guard-budget-ok', model: 'gpt-6.2-sol', route: 'gpt-6.2-sol',
    status: 'done', verdict: 'ok', exitCode: 0,
    startedAt: '2026-12-01T10:05:00Z', finishedAt: '2026-12-01T10:06:00Z',
    stderr: budgetPoison, brief: { verdict: 'ok', result: budgetPoison },
  };
  check(classifyFailureReason(budgetOkRec) === null, 'B3 正文含 budget/预算/monthly limit 且成功时不误判');
  const budgetUnstructFail = { ...budgetOkRec, runId: 'guard-budget-fail', status: 'failed', verdict: 'fail', exitCode: 1, error: budgetPoison, brief: { verdict: 'fail', error: budgetPoison } };
  check(classifyFailureReason(budgetUnstructFail) === 'unknown', 'B3 无结构化 failureSignal 时即使自由文本含 budget/预算仍记 unknown 不猜');

  // B1: grok-runner 非 0 退出优先按错误通道分类（即使 stdout 有非 JSON 行），仅退出码 0 的 parseError 记 program-bug
  const grokNonZeroBadJson = join(dir, 'grok-nonzero-badjson');
  writeFileSync(grokNonZeroBadJson, `#!/bin/sh
if [ "$1" = "models" ]; then printf 'Default model: grok-test\\n'; exit 0; fi
printf 'not-json-plain-output\\n'
printf 'API error: insufficient balance (status 402)\\n' >&2
exit 1
`);
  chmodSync(grokNonZeroBadJson, 0o755);
  const grokB1Quota = await runGrok({ prompt: '测试', cwd: dir, grokBin: grokNonZeroBadJson });
  check(grokB1Quota.ok === false && grokB1Quota.failureSignal?.code === 'quota', `B1 grok 非 0 退出 + 非法 JSON 行先按错误通道归 quota (${JSON.stringify(grokB1Quota.failureSignal)})`);

  const grokNonZeroOpaque = join(dir, 'grok-nonzero-opaque');
  writeFileSync(grokNonZeroOpaque, `#!/bin/sh
if [ "$1" = "models" ]; then printf 'Default model: grok-test\\n'; exit 0; fi
printf 'not-json-plain-output\\n'
printf 'some opaque crash\\n' >&2
exit 1
`);
  chmodSync(grokNonZeroOpaque, 0o755);
  const grokB1Unknown = await runGrok({ prompt: '测试', cwd: dir, grokBin: grokNonZeroOpaque });
  check(grokB1Unknown.ok === false && grokB1Unknown.failureSignal?.code === 'unknown', `B1 grok 非 0 退出 + 非法 JSON 行 + 未知 stderr 归 unknown 而非 program-bug (${JSON.stringify(grokB1Unknown.failureSignal)})`);

  const grokZeroBadJson = join(dir, 'grok-zero-badjson');
  writeFileSync(grokZeroBadJson, `#!/bin/sh
if [ "$1" = "models" ]; then printf 'Default model: grok-test\\n'; exit 0; fi
printf 'not-json-plain-output\\n'
printf '{"type":"text","data":"结论：完成"}\\n'
printf '{"type":"end","stopReason":"end_turn","sessionId":"g-zero-bad","num_turns":1}\\n'
exit 0
`);
  chmodSync(grokZeroBadJson, 0o755);
  const grokB1Bug = await runGrok({ prompt: '测试', cwd: dir, grokBin: grokZeroBadJson });
  check(grokB1Bug.ok === false && grokB1Bug.failureSignal?.code === 'program-bug', `B1 grok 退出码 0 且 parseError 仍归 program-bug (${JSON.stringify(grokB1Bug.failureSignal)})`);

  // B2: code-runner 优先 completed.error，其次最后一条致命错误事件，不把已恢复的重连拼进来
  const codexReconnectThenFatal = join(dir, 'codex-reconnect-then-fatal');
  writeFileSync(codexReconnectThenFatal, `#!/bin/sh
printf '{"type":"thread.started","thread_id":"t-b2-1"}\\n'
printf '{"type":"error","message":"Reconnecting... 1/5 (429 Too Many Requests)"}\\n'
printf '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"echo ok","exit_code":0,"aggregated_output":"ok"}}\\n'
printf '{"type":"turn.failed","error":{"message":"invalid_api_key"}}\\n'
printf 'transient 429 rate limit earlier\\n' >&2
exit 1
`);
  chmodSync(codexReconnectThenFatal, 0o755);
  process.env.FLEET_CODEX_BACKEND = 'exec';
  const b2ExecFatal = await runCode({ prompt: '## 目标\n测试 B2 exec', cwd: dir, codexBin: codexReconnectThenFatal, noContinue: true });
  check(b2ExecFatal.ok === false && b2ExecFatal.failureSignal?.code === 'auth', `B2 codex-exec 忽略已恢复的 429 重连，按最后一条致命 turn.failed 归 auth (${JSON.stringify(b2ExecFatal.failureSignal)})`);

  const codexReconnectRecoveredThenStderr = join(dir, 'codex-reconnect-recovered-stderr');
  writeFileSync(codexReconnectRecoveredThenStderr, `#!/bin/sh
printf '{"type":"thread.started","thread_id":"t-b2-2"}\\n'
printf '{"type":"error","message":"Reconnecting... 1/5 (429 Too Many Requests)"}\\n'
printf '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"echo ok","exit_code":0,"aggregated_output":"ok"}}\\n'
printf 'authentication_error: token expired\\n' >&2
exit 1
`);
  chmodSync(codexReconnectRecoveredThenStderr, 0o755);
  const b2ExecRecovered = await runCode({ prompt: '## 目标\n测试 B2 exec recovered', cwd: dir, codexBin: codexReconnectRecoveredThenStderr, noContinue: true });
  check(b2ExecRecovered.ok === false && b2ExecRecovered.failureSignal?.code === 'auth', `B2 codex-exec 重连恢复后清掉旧重连错误，按最终 stderr 归 auth (${JSON.stringify(b2ExecRecovered.failureSignal)})`);

  const codexReconnectUnclearThenStderr = join(dir, 'codex-reconnect-unclear-stderr');
  writeFileSync(codexReconnectUnclearThenStderr, `#!/bin/sh
printf '{"type":"thread.started","thread_id":"t-b2-3"}\\n'
printf '{"type":"error","message":"Reconnecting... 1/5 (429 Too Many Requests)","error":{"httpStatusCode":429,"code":"rate_limit_exceeded"}}\\n'
printf 'authentication_error: token expired\\n' >&2
exit 1
`);
  chmodSync(codexReconnectUnclearThenStderr, 0o755);
  const b2ExecNoLeak = await runCode({ prompt: '## 目标\n测试 B2 exec no leak', cwd: dir, codexBin: codexReconnectUnclearThenStderr, noContinue: true });
  check(b2ExecNoLeak.ok === false && b2ExecNoLeak.failureSignal?.code === 'auth', `B2 codex-exec 有 stderr 错误时不泄露旧重连 429 httpStatus (${JSON.stringify(b2ExecNoLeak.failureSignal)})`);

  const codexItemErrorNonFatal = join(dir, 'codex-item-error-nonfatal');
  writeFileSync(codexItemErrorNonFatal, `#!/bin/sh
printf '{"type":"thread.started","thread_id":"t-b2-4"}\\n'
printf '{"type":"item.completed","item":{"id":"warn-1","type":"error","message":"Non-fatal warning: rate limit 429 on optional MCP server"}}\\n'
printf 'authentication_error: token expired\\n' >&2
exit 1
`);
  chmodSync(codexItemErrorNonFatal, 0o755);
  const b2ExecItemError = await runCode({ prompt: '## 目标\n测试 B2 exec item.type=error 非致命', cwd: dir, codexBin: codexItemErrorNonFatal, noContinue: true });
  check(b2ExecItemError.ok === false && b2ExecItemError.failureSignal?.code === 'auth', `B2 codex-exec item.type=error 非致命告警不污染 lastFatalError，按最终 stderr 归 auth (${JSON.stringify(b2ExecItemError.failureSignal)})`);

  const codexAppCompletedErr = join(dir, 'codex-app-completed-err');
  writeFileSync(codexAppCompletedErr, `#!/usr/bin/env node
const readline = require('node:readline');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') send({ id: req.id, result: {} });
  else if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id: 'app-b2' } } });
  else if (req.method === 'turn/start') {
    process.stderr.write('transient 429 Too Many Requests retrying\\n');
    send({ id: req.id, result: { turn: { id: 'turn-b2' } } });
    send({ method: 'turn/started', params: { turn: { id: 'turn-b2' } } });
    send({ method: 'error', params: { willRetry: true, error: { message: 'Reconnecting... 1/5 (429 Too Many Requests)', httpStatusCode: 429 } } });
    for (const error of JSON.parse(process.env.TEST_CODEX_FATAL_ERRORS || '[]'))
      send({ method: 'error', params: { willRetry: false, error } });
    const error = JSON.parse(process.env.TEST_CODEX_TURN_ERROR || '{"message":"authentication_error","httpStatusCode":401}');
    send({ method: 'turn/completed', params: { turn: { id: 'turn-b2', status: 'failed', error } } });
  } else if (req.id !== undefined) send({ id: req.id, result: {} });
});
`);
  chmodSync(codexAppCompletedErr, 0o755);
  delete process.env.FLEET_CODEX_BACKEND;
  delete process.env.TEST_CODEX_TURN_ERROR;
  delete process.env.TEST_CODEX_FATAL_ERRORS;
  const b2AppCompleted = await runCode({ prompt: '## 目标\n测试 B2 app-server', cwd: dir, codexBin: codexAppCompletedErr, noContinue: true });
  check(b2AppCompleted.ok === false && b2AppCompleted.failureSignal?.code === 'auth', `B2 codex-app-server 优先 completed.error(401) 归 auth，不被已恢复 429 污染 (${JSON.stringify(b2AppCompleted.failureSignal)})`);

  const appErrors = [
    [{ codexErrorInfo: 'rateLimitExceeded' }, 'capacity', 'rateLimitExceeded'],
    [{ codexErrorInfo: 'serverOverloaded' }, 'capacity', 'serverOverloaded'],
    [{ codex_error_info: 'modelNotFound', httpStatusCode: 429 }, 'channel-unavailable', 'modelNotFound'],
    [{ error: { codexErrorInfo: 'organizationSpendLimitExceeded' } }, 'quota', 'organizationSpendLimitExceeded'],
    [{ codexErrorInfo: 'usageLimitExceeded' }, 'quota', 'usageLimitExceeded'],
    [{ message: 'Request blocked', codexErrorInfo: 'cyberPolicy', httpStatusCode: 429 }, 'refusal', 'cyberPolicy', [], true],
    [{ error: { codex_error_info: 'policyCapacityUnavailable' }, httpStatusCode: 429 }, 'refusal', 'policyCapacityUnavailable', [], true],
    [{ codexErrorInfo: 'misalignmentPolicyViolation', misalignment: { explanation: 'blocked' } }, 'refusal', 'misalignmentPolicyViolation', [], true],
    [{ error: { codex_error_info: 'cyber_policy' } }, 'refusal', 'cyber_policy', [], true],
    [{ message: 'Blocked by safety filter' }, 'refusal', 'bioPolicy', [
      { message: 'Request blocked', codexErrorInfo: 'bioPolicy' },
    ], true],
    [{ message: 'HTTP 429: blocked by safety filter', httpStatusCode: 429 }, 'refusal', undefined, [], false],
    [{ codexErrorInfo: 'futureProviderError', httpStatusCode: 429 }, 'capacity'],
    [{ codexErrorInfo: 'futurePolicyError', httpStatusCode: 429 }, 'refusal', 'futurePolicyError', [], false],
    [{ codexErrorInfo: 'tooManyDenials' }, 'refusal', 'tooManyDenials', [], false],
    [{ codexErrorInfo: 'inferenceHookDenied' }, 'refusal', 'inferenceHookDenied', [], false],
    [{ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, httpStatusCode: 429 }, 'capacity'],
    [{ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, httpStatusCode: 429 }, 'refusal', 'policyCapacityUnavailable', [
      { codexErrorInfo: 'policyCapacityUnavailable', httpStatusCode: 429 },
    ], true],
    [{ codexErrorInfo: 'rateLimitExceeded' }, 'refusal', 'bioPolicy', [
      { codexErrorInfo: 'bioPolicy' }, { codexErrorInfo: 'rateLimitExceeded' },
    ], true],
    [{ codexErrorInfo: 'bioPolicy' }, 'refusal', 'bioPolicy', [
      { codexErrorInfo: 'futureProviderError' },
    ], false],
    [{ codexErrorInfo: 'rateLimitExceeded' }, 'capacity', undefined, [{ codexErrorInfo: 'futureProviderError' }]],
  ];
  assert.equal(CODEX_POLICY_CODES.has('cyberPolicy'), true);
  assert.equal(CODEX_POLICY_CODES.has('futurePolicyError'), false);
  for (const [turnError, code, originalCode, fatalErrors = [], expectPolicy = false] of appErrors) {
    process.env.TEST_CODEX_TURN_ERROR = JSON.stringify(turnError);
    process.env.TEST_CODEX_FATAL_ERRORS = JSON.stringify(fatalErrors);
    const result = await runCode({ prompt: '## 目标\n测试 Codex 错误字段', cwd: dir, codexBin: codexAppCompletedErr, noContinue: true });
    const signal = result.failureSignal;
    assert.equal(result.ok, false);
    assert.equal(signal?.code, code, JSON.stringify({ turnError, fatalErrors, signal }));
    assert.equal(signal.codexAvailability, originalCode && code !== 'refusal' ? code : undefined);
    assert.equal(signal.codexPolicy, expectPolicy ? true : undefined, JSON.stringify({ turnError, fatalErrors, signal }));
    assert.equal(signal.codexErrorCode, originalCode);
  }

  finish();
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
}
