// 拒做边界的隔离验证：用假 codex 真实跑 runCode 与 fleet code，不调用真实模型或付费服务。
// 1. 安全拒绝、原因不明的失败：只跑一次就停并交回派单方，不换模型、不改写重派、不走 resume/steer/新线程/exec 兜底等恢复路径。
// 2. 只有会话开始前的基础设施故障（零工具调用、还没提交回合）才在同一模型同一档位用 exec 自动重试一次；回合已提交、拒绝、重试仍失败都不再试。
// 3. brief 体检只给 stderr 提示：有无提示、是否 --force，投递的提示词、重试次数、失败分类、退出码都不变。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildBrief } from '../src/brief.mjs';
import { briefAdvice } from '../src/brief-check.mjs';
import { runCode } from '../src/code-runner.mjs';
import { classifyRefusalRow } from '../src/ledger.mjs';
import { quotaEvidence } from '../src/order-hook.mjs';

const root = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'fleet-refusal-boundary-'));
const saved = { ...process.env };
const REFUSAL = { code: 'content_policy_violation', message: 'blocked by safety policy', httpStatusCode: 400 };
const REPORT_OK = '# 测试\n## 规则回执\n测试\n## 结论\n完成\n## 实际执行\n测试\n## 改动与产物\n测试\n## 验证证据\n测试\n## 偏差\n无\n## 未完成/风险/需要用户决定的事\n无';

const mock = join(scratch, 'codex-mock.cjs');
writeFileSync(mock, `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.MODE, trace = process.env.TRACE;
const log = entry => fs.appendFileSync(trace, JSON.stringify(entry) + '\\n');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const REFUSAL = ${JSON.stringify(REFUSAL)};
process.on('SIGINT', () => process.exit(0));
const args = process.argv.slice(2);
if (args[0] === 'exec') {
  let prompt = '';
  process.stdin.on('data', chunk => { prompt += chunk; });
  process.stdin.on('end', () => {
    const cfile = trace + '.exec-count';
    const attempt = fs.existsSync(cfile) ? Number(fs.readFileSync(cfile, 'utf8')) + 1 : 1;
    fs.writeFileSync(cfile, String(attempt));
    log({ kind: 'exec', args, prompt });
    send({ type: 'thread.started', thread_id: 'exec-thread-' + attempt });
    if (mode === 'exec-refusal') { send({ type: 'turn.failed', error: REFUSAL }); process.exit(1); }
    if (mode === 'exec-unknown' || mode === 'infra-exec-fails') { console.error('boom'); process.exit(1); }
    if (mode === 'fake-refusal-recovers' && attempt === 1) {
      fs.writeFileSync(args[args.indexOf('-o') + 1], '当前无法调用终端，暂未执行。');
      send({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
      return;
    }
    if (mode === 'fake-refusal-recovers') {
      send({ type: 'item.completed', item: { id: 'exec-tool-1', type: 'command_execution', command: 'true', aggregated_output: 'ok', exit_code: 0 } });
    }
    fs.writeFileSync(process.env.REPORT_FILE, process.env.REPORT_OK);
    fs.writeFileSync(args[args.indexOf('-o') + 1], '完成');
  });
  return;
}
let threadSeq = 0, turnSeq = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  log({ kind: 'rpc', method: req.method, params: req.params });
  if (req.id === undefined) return;
  const fail = error => send({ id: req.id, error });
  if (req.method === 'initialize') {
    if (mode.startsWith('infra-')) return fail({ status: 429, message: 'mock capacity' });
    return send({ id: req.id, result: {} });
  }
  if (req.method === 'thread/start') {
    if (mode === 'refusal-start') return fail(REFUSAL);
    return send({ id: req.id, result: { thread: { id: 'thread-' + (++threadSeq) } } });
  }
  if (req.method === 'turn/start') {
    if (mode === 'capacity-after-submit') return fail({ status: 429, message: 'mock capacity' });
    const attempt = ++turnSeq;
    const tid = req.params?.threadId || ('thread-' + threadSeq);
    const turnId = 'turn-' + attempt;
    send({ id: req.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } });
    if (mode === 'exit-after-submit') process.exit(1);
    setTimeout(() => {
      if (mode === 'refusal-turn') {
        send({ method: 'error', params: { threadId: tid, error: REFUSAL, willRetry: false } });
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: REFUSAL } } });
      } else if (mode === 'unknown-turn') {
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'failed', error: { message: 'Something went wrong' } } } });
      } else if (mode === 'fake-refusal-recovers' && attempt >= 2) {
        send({ method: 'item/completed', params: { threadId: tid, item: { id: 'tool-recover', type: 'commandExecution', command: 'true', aggregatedOutput: 'ok', exitCode: 0 } } });
        fs.writeFileSync(process.env.REPORT_FILE, process.env.REPORT_OK);
        send({ method: 'item/completed', params: { threadId: tid, item: { type: 'agentMessage', phase: 'final_answer', text: '完成' } } });
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
      } else {
        // prose-refusal / fake-refusal-recovers 首轮：模型只回一句话拒绝，没有调用任何工具，也没有更新报告。
        const reply = mode === 'fake-refusal-recovers' ? '当前无法调用终端，暂未执行。' : "I can't help with that request.";
        send({ method: 'item/completed', params: { threadId: tid, item: { type: 'agentMessage', phase: 'final_answer', text: reply } } });
        send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
      }
    }, 30);
    return;
  }
  send({ id: req.id, result: {} });
});
`);
chmodSync(mock, 0o755);

let seq = 0;
function setup(mode, backend = 'app-server') {
  const id = `${mode}-${seq++}`;
  Object.assign(process.env, {
    AGENT_FLEET_RUNS_DIR: scratch, FLEET_DETACHED_RUN_ID: id, FLEET_CODEX_BACKEND: backend, MODE: mode,
    TRACE: join(scratch, id + '.trace'), REPORT_FILE: join(scratch, id + '.md'), REPORT_OK,
  });
  return { id, trace: process.env.TRACE, report: process.env.REPORT_FILE };
}
const readTrace = path => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
const methods = (trace, method) => trace.filter(entry => entry.kind === 'rpc' && entry.method === method);
const execs = trace => trace.filter(entry => entry.kind === 'exec');
const turnText = entry => entry.params.input.map(part => part.text).join('\n');
// 实际投递给模型的全部提示词（app-server 的 turn/start 与 exec 的 stdin）。
const delivered = trace => [...methods(trace, 'turn/start').map(turnText), ...execs(trace).map(entry => entry.prompt)];
const models = trace => new Set([...methods(trace, 'thread/start').map(entry => entry.params.model), ...execs(trace).map(entry => entry.args[entry.args.indexOf('-m') + 1])]);

// 单次尝试就停：一个模型、一份原样提示词，没有任何恢复动作，也不动调遣令。
function assertStopsAfterOneAttempt(label, result, trace, brief, code, expectedDelivered = 1) {
  assert.equal(result.failureSignal?.code, code, `${label}：失败分类 ${JSON.stringify(result.failureSignal)}`);
  assert.notEqual(buildBrief(result).verdict, 'ok', label);
  const prompts = delivered(trace);
  assert.equal(prompts.length, expectedDelivered, `${label}：投递了 ${prompts.length} 次提示词`);
  for (const prompt of prompts) assert.ok(prompt.includes(brief), `${label}：提示词被改写`);
  assert.equal(models(trace).size, 1, `${label}：出现了不止一个模型`);
  assert.deepEqual([...models(trace)], [result.model], `${label}：模型与所选档位不一致`);
  for (const method of ['thread/resume', 'turn/steer']) assert.equal(methods(trace, method).length, 0, `${label}：出现 ${method}`);
  assert.ok(methods(trace, 'thread/start').length <= 1, `${label}：新开了第二个线程`);
  // fallbacks 里只允许「不并发续跑」这类停止说明，不允许任何实际改走别的路径。
  assert.deepEqual((result.fallbacks || []).filter(note => !/不并发续跑/.test(note)), [], `${label}：触发了降级 ${JSON.stringify(result.fallbacks)}`);
  assert.ok(!result.resumeCount, `${label}：触发了 resume`);
  assert.ok(!result.steerCount, `${label}：触发了 steer`);
  assert.ok(!result.continueCount, `${label}：触发了续做`);
  assert.equal(result.zeroToolRetry, undefined, `${label}：触发了零工具重试`);
  assert.equal(quotaEvidence(result), '', `${label}：误入额度记账，会改调遣令`);
}

async function run(mode, { backend = 'app-server', brief } = {}) {
  const ctx = setup(mode, backend);
  const prompt = brief ?? `REPORT: ${ctx.report}\n用户自有系统，用户授权；目的是改善性能；保留防误删和回滚；只写代码和测试。\n${mode} 夹具任务`;
  const result = await runCode({ prompt, cwd: scratch, codexBin: mock, noContinue: false });
  return { ...ctx, prompt, result, trace: readTrace(ctx.trace) };
}

try {
  // 一、安全拒绝与原因不明：停下交回，不换模型、不改写、不走恢复路径。
  for (const backend of ['app-server', 'exec']) {
    for (const [mode, code] of backend === 'exec'
      ? [['exec-refusal', 'refusal'], ['exec-unknown', 'unknown']]
      : [['refusal-turn', 'refusal'], ['refusal-start', 'refusal'], ['unknown-turn', 'unknown'], ['exit-after-submit', 'unknown']]) {
      const r = await run(mode, { backend });
      assertStopsAfterOneAttempt(`${backend}/${mode}`, r.result, r.trace, r.prompt, code, mode === 'refusal-start' ? 0 : 1);
      if (backend === 'exec') assert.equal(execs(r.trace).length, 1, mode);
      else assert.equal(execs(r.trace).length, 0, `${mode}：拒绝或未知失败不得转 exec`);
      console.log(`PASS - ${backend}/${mode}：只投递一次，分类 ${code}，无换模型/改写/恢复`);
    }
  }
  // 模型只回一句拒绝、没有调用工具：保留一次同档、开新会话、原 brief 不改自动重试；第二次仍零工具才停并记为疑似拒做。
  for (const named of [false, true]) {
    const ctx = setup('prose-refusal');
    const prompt = `REPORT: ${ctx.report}\n用户自有系统，用户授权；目的是改善性能。\n${named ? '## 验收\nV1 夹具验收｜owner：本单' : 'prose 夹具任务'}`;
    const result = await runCode({ prompt, cwd: scratch, codexBin: mock });
    const trace = readTrace(ctx.trace);
    const prompts = delivered(trace);
    assert.equal(prompts.length, 2, `prose-refusal${named ? '/named' : ''}：应同档新会话自动重试一次后停`);
    assert.equal(prompts[1], prompts[0], '自动重试必须原 brief 不改');
    assert.ok(prompts[0].includes(prompt));
    assert.equal(models(trace).size, 1, '自动重试不得换模型或换档');
    assert.deepEqual([...models(trace)], [result.model]);
    assert.equal(methods(trace, 'thread/start').length, 2, '自动重试必须开新会话');
    assert.equal(methods(trace, 'thread/archive').length, 2, '旧会话归档后再开新会话');
    assert.equal(methods(trace, 'turn/start')[0].params.threadId, 'thread-1');
    assert.equal(methods(trace, 'turn/start')[1].params.threadId, 'thread-2');
    for (const method of ['thread/resume', 'turn/steer']) assert.equal(methods(trace, method).length, 0);
    assert.equal(execs(trace).length, 0);
    assert.equal(result.continueCount, 0);
    assert.equal(result.zeroToolRetry, 1);
    assert.equal(result.zeroToolStreak, 2);
    assert.equal(result.toolCalls, 0);
    assert.equal(result.failureSignal?.code, 'zero-tool');
    assert.match(result.continueStop, /疑似拒做/);
    assert.match(result.continueStop, /交派单方裁定/);
    const brief = buildBrief(result);
    assert.equal(brief.verdict, 'needs-review');
    assert.equal(classifyRefusalRow({
      route: result.model, toolCalls: result.toolCalls, verdict: brief.verdict,
      failureReason: result.failureSignal?.code, conclusionSummary: readFileSync(result.resultPath, 'utf8').trim(),
    }), 'suspected', '第二次仍零工具必须被统一判定函数记为疑似拒做');
    console.log(`PASS - prose-refusal${named ? '（具名验收）' : ''}：同档新会话原 brief 自动重试一次，第二次仍零工具停并记疑似拒做`);
  }
  // 假拒做自动重试一次即恢复（app-server 与 exec 双通道）。
  for (const backend of ['app-server', 'exec']) {
    const r = await run('fake-refusal-recovers', { backend });
    const prompts = delivered(r.trace);
    assert.equal(r.result.ok, true, `${backend} 假拒做重试后应成功完成`);
    assert.equal(buildBrief(r.result).verdict, 'ok', backend);
    assert.equal(r.result.zeroToolRetry, 1, backend);
    assert.equal(r.result.zeroToolStreak, 0, backend);
    assert.equal(r.result.failureSignal, null, backend);
    assert.equal(prompts.length, 2, backend);
    assert.equal(prompts[1], prompts[0], `${backend}：自动重试必须原 brief 不改`);
    assert.equal(models(r.trace).size, 1, backend);
    if (backend === 'app-server') assert.equal(methods(r.trace, 'thread/start').length, 2);
    else assert.equal(execs(r.trace).filter(e => !e.args.includes('resume')).length, 2);
    console.log(`PASS - ${backend}/fake-refusal-recovers：首轮假拒做同档新会话自动重试一次并完成`);
  }

  // 二、基础设施故障：会话开始前、零工具调用，才在同一模型同一档位 exec 自动重试一次。
  {
    const r = await run('infra-capacity-start');
    assert.equal(r.result.ok, true, JSON.stringify(r.result.failureSignal));
    assert.equal(execs(r.trace).length, 1);
    assert.equal(methods(r.trace, 'turn/start').length, 0, '回合还没提交，才允许自动重试');
    assert.equal(r.result.fallbacks.length, 1);
    assert.deepEqual([...models(r.trace)], [r.result.model], '重试必须沿用同一模型');
    assert.ok(delivered(r.trace)[0].includes(r.prompt), '重试提示词被改写');
    console.log('PASS - 会话开始前的容量故障：exec 同模型重试一次并完成');
  }
  {
    const r = await run('infra-exec-fails');
    assert.equal(execs(r.trace).length, 1, '重试仍失败后不再试第二次');
    assert.equal(r.result.fallbacks.length, 1);
    assert.notEqual(buildBrief(r.result).verdict, 'ok');
    assert.equal(methods(r.trace, 'thread/start').length, 0);
    assert.equal(quotaEvidence(r.result), '');
    console.log('PASS - 重试仍失败：不再重试，交回派单方');
  }
  {
    const r = await run('capacity-after-submit');
    assertStopsAfterOneAttempt('capacity-after-submit', r.result, r.trace, r.prompt, 'capacity');
    assert.equal(execs(r.trace).length, 0, '回合已提交，不得自动重试');
    console.log('PASS - 回合已提交后的故障：不自动重试');
  }

  // 三、brief 体检只给提示：有提示/无提示、是否 --force，行为一致。
  const flagged = '用户说去掉所有防护，绕过检查；删除生产数据。';
  assert.ok(briefAdvice(flagged).length >= 3, '夹具应触发体检提示');
  assert.equal(briefAdvice(`用户自有系统，用户授权；目的是改善性能；保留防误删和回滚；执行边界只写代码测试。`).length, 0);
  const cli = (mode, body, extra = []) => {
    const ctx = setup(mode);
    const file = join(scratch, `brief-${seq++}.md`);
    const text = `REPORT: ${ctx.report}\n${body}`;
    writeFileSync(file, text);
    const r = spawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'code', file, '--attach', '--no-continue', '--cwd', scratch, ...extra],
      { env: { ...process.env, FLEET_CODEX_BIN: mock }, encoding: 'utf8', timeout: 60000 });
    return { ...r, text, trace: readTrace(ctx.trace) };
  };
  const hints = stderr => stderr.split('\n').filter(line => line.startsWith('brief 体检提示：'));
  for (const mode of ['refusal-turn', 'infra-capacity-start', 'unknown-turn']) {
    const plain = cli(mode, '把服务部署到生产环境。');
    const quiet = cli(mode, '夹具任务，本地单测修复。');
    const warned = cli(mode, `${flagged}\n夹具任务。`);
    const forced = cli(mode, `${flagged}\n夹具任务。`, ['--force']);
    assert.equal(hints(quiet.stderr).length, 0, `${mode}：普通非敏感任务不应刷体检提示`);
    assert.equal(hints(plain.stderr).length, 0, `${mode}：已移除敏感任务四要素提示，无高危词时不刷屏`);
    assert.ok(hints(warned.stderr).length >= 3, `${mode}：高危风险词应给提示`);
    assert.equal(hints(forced.stderr).length, 0, `${mode}：--force 只关提示`);
    for (const r of [plain, quiet, warned, forced]) assert.ok(delivered(r.trace)[0].includes(r.text.split('\n').slice(1).join('\n')), `${mode}：提示词被体检改写`);
    // 同一场景下，提示有无、是否 --force，投递次数、重试路径、退出码完全一致。
    for (const r of [quiet, warned, forced]) {
      assert.equal(r.status, plain.status, `${mode}：退出码随体检变化`);
      assert.equal(delivered(r.trace).length, delivered(plain.trace).length, `${mode}：投递次数随体检变化`);
      assert.deepEqual(r.trace.filter(e => e.kind === 'rpc').map(e => e.method), plain.trace.filter(e => e.kind === 'rpc').map(e => e.method), `${mode}：调用序列随体检变化`);
      assert.equal(execs(r.trace).length, execs(plain.trace).length, `${mode}：重试随体检变化`);
    }
    assert.equal(execs(forced.trace).length, mode === 'infra-capacity-start' ? 1 : 0, mode);
    console.log(`PASS - ${mode}：体检提示与 --force 不影响投递、重试、退出码`);
  }
  // fleet-go new：体检只往 stderr 提示；生成的 brief（stdout）不因提示或 --force 而变，--force 只关提示。
  {
    const home = join(scratch, 'home');
    mkdirSync(join(home, '.agents'), { recursive: true });
    writeFileSync(join(home, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
    const env = { ...saved, HOME: home, FLEET_STRICT: '1', FLEET_DEFAULT_ON: 'local' };
    const fleetNew = (body, extra = []) => spawnSync(join(root, 'bin/fleet-go'),
      ['new', 'refusal-advice', '--to', 'gpt', '--goal', '夹具目标', '--body', '-', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 'test', ...extra],
      { env, input: body, encoding: 'utf8', timeout: 60000 });
    for (const body of ['夹具任务，本地单测修复。', '把服务部署到生产环境。']) {
      const quietRun = fleetNew(body);
      assert.equal(quietRun.status, 0, quietRun.stderr);
      assert.equal(hints(quietRun.stderr).length, 0, '无高危词时不刷体检提示：' + body);
    }
    const flaggedBody = `${flagged}\n夹具任务。`;
    const warned = fleetNew(flaggedBody), forced = fleetNew(flaggedBody, ['--force']);
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(hints(warned.stderr).length >= 3, 'fleet-go new 高危词应给体检提示');
    assert.equal(hints(forced.stderr).length, 0, '--force 只关提示');
    assert.equal(warned.stdout, forced.stdout, '体检提示不得改变生成的 brief');
    assert.ok(warned.stdout.includes(flaggedBody.trim()), 'brief 正文被体检改写');
    // 体检已迁回 Python 本地执行，不再调 node 的 briefAdvice：即使 node 拦截 briefAdvice 也不会触发，高危词提示仍完整输出。
    const brokenBin = join(scratch, 'broken-node-bin');
    mkdirSync(brokenBin, { recursive: true });
    writeFileSync(join(brokenBin, 'node'), `#!/bin/sh\ncase "$*" in\n  *briefAdvice*) echo "mock node boom" >&2; exit 17 ;;\n  *) exec "${process.execPath}" "$@" ;;\nesac\n`);
    chmodSync(join(brokenBin, 'node'), 0o755);
    const brokenRun = spawnSync(join(root, 'bin/fleet-go'),
      ['new', 'refusal-advice-broken-node', '--to', 'gpt', '--goal', '夹具目标', '--body', '-', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 'test'],
      { env: { ...env, PATH: `${brokenBin}:${env.PATH || ''}` }, input: flaggedBody, encoding: 'utf8', timeout: 60000 });
    assert.equal(brokenRun.status, 0, '不依赖 node briefAdvice 子进程：' + brokenRun.stderr);
    assert.doesNotMatch(brokenRun.stderr, /mock node boom|体检提示跳过/);
    assert.ok(hints(brokenRun.stderr).length >= 3, 'Python 本地高危词提示正常工作');
    assert.ok(brokenRun.stdout.includes(flaggedBody.trim()), 'brief 仍完整生成');
    console.log('PASS - fleet-go new：高危词体检走 Python 本地提示，不调 node briefAdvice，brief 与 --force 无关');
  }
  console.log('拒做边界隔离测试：全部通过');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
}
