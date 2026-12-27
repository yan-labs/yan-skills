#!/usr/bin/env node
// 账本:失败分类、复核尾注、配对、去重、回填幂等、写入失败不影响任务、score 与 fleet-go new 的新参数。
// 全部在临时目录里跑,不碰真实账本。
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createAsserter } from './assert-helper.mjs';

const root = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'fleet-ledger-'));
const runs = join(scratch, 'runs');
const ledger = join(scratch, 'ledger.jsonl');
mkdirSync(runs, { recursive: true });
process.env.AGENT_FLEET_RUNS_DIR = runs;
process.env.AGENT_FLEET_LEDGER = ledger;

const { writeState, listDetached } = await import('../src/detach.mjs');
const L = await import('../src/ledger.mjs');
const FS = await import('../src/failure-signal.mjs');
const { assert, finish } = createAsserter('账本');
const rows = () => L.readLedger(ledger);
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
let n = 0;
const rec = (patch = {}) => {
  const runId = `r${++n}-${Math.random().toString(16).slice(2, 6)}`;
  return {
    detach: true, runId, status: 'done', pid: 1, childPid: null, startedAt: iso(-3600_000), heartbeatAt: iso(-1000), finishedAt: iso(-1000),
    exitCode: 0, verdict: 'ok', cwd: scratch, model: 'gpt-6.3-astra', name: `task-${n}`, briefPath: null, reportPath: join(scratch, `${runId}.md`),
    resultPath: join(scratch, `${runId}.result.md`), logPath: join(scratch, `${runId}.log`), ...patch,
  };
};
const failed = (error, extra = {}) => rec({ status: 'failed', verdict: 'fail', brief: { failureReport: { error } }, ...extra });
const sigFailed = (code, raw, extra = {}) => rec({
  status: 'failed', verdict: 'fail',
  failureSignal: FS.makeFailureSignal({ code, raw, source: 'test-runner' }),
  brief: { failureReport: { error: raw } },
  ...extra,
});

try {
  // 0. 账本路径:挪走 runs 目录且没给账本路径时不写,默认落在家目录
  const keepLedger = process.env.AGENT_FLEET_LEDGER;
  delete process.env.AGENT_FLEET_LEDGER;
  assert(L.ledgerPath() === null, '改写了 runs 目录又没给账本路径时不写账本');
  delete process.env.AGENT_FLEET_RUNS_DIR;
  assert(L.ledgerPath().endsWith('/.agent-fleet/ledger.jsonl'), '默认账本在 ~/.agent-fleet/ledger.jsonl');
  process.env.AGENT_FLEET_RUNS_DIR = runs;
  process.env.AGENT_FLEET_LEDGER = keepLedger;

  const localBrief = join(scratch, 'local.brief.md');
  writeFileSync(localBrief.replace(/\.md$/, '.json'), JSON.stringify({ scenes: ['test-scene'], project: scratch,local_reason:'测试理由',fallback_deviation:'额度用完自动改派'}));
  assert(L.buildRow(rec({briefPath:localBrief}), new L.LedgerIndex()).scenes[0] === 'test-scene', '场景进入账本');
  assert(L.buildRow(rec({briefPath:localBrief}), new L.LedgerIndex()).localReason === '测试理由', '本机理由进入账本');
  assert(L.buildRow(rec({briefPath:localBrief}), new L.LedgerIndex()).fallbackDeviation === '额度用完自动改派', '自动改派偏差进入账本');
  const yieldedRun = rec();
  const yieldedPath = yieldedRun.logPath.replace(/\.log$/, '.yield');
  writeFileSync(yieldedPath, JSON.stringify({type:'park'}));
  assert(L.buildRow(yieldedRun,new L.LedgerIndex()).outcome === 'complete','旧记录以运行判定为准');
  writeFileSync(yieldedPath, JSON.stringify({type:'park',resolvedAt:Date.now()}));
  assert(L.buildRow(yieldedRun,new L.LedgerIndex()).outcome === 'complete','已唤醒 park 不污染最终完成口径');
  const blockedRun = rec({status:'blocked',verdict:'partial'});
  writeFileSync(blockedRun.logPath.replace(/\.log$/,'.yield'),JSON.stringify({type:'blocked'}));
  process.env.AGENT_FLEET_LEDGER = join(scratch,'blocked-ledger.jsonl');
  L.recordRun(blockedRun);
  assert(L.readLedger(process.env.AGENT_FLEET_LEDGER).some(row => row.runId === blockedRun.runId && row.outcome === 'partial'),'blocked 终态写账本');
  process.env.AGENT_FLEET_LEDGER = ledger;
  // 1. 复核尾注与自然结论兼容
  assert(JSON.stringify(L.parseTrailer('x\nLEDGER: blockers=2 verdict=fail\n')) === '{"blockers":2,"verdict":"fail"}', '尾注解析');
  assert(JSON.stringify(L.parseTrailer('## 结论与判断\n无必修项，建议放行。')) === '{"blockers":0,"verdict":"pass"}', '自然语言复核通过解析');
  assert(JSON.stringify(L.parseTrailer('## 结论与判断\n不可放行，共 3 项必修。')) === '{"blockers":3,"verdict":"fail"}', '自然语言复核不通过解析');
  assert(L.parseTrailer('## 结论\n需裁定：修完后可放行，但缺一项必修证据') === null, '只认结论首行开头词，句中「可放行」不算通过');
  assert(JSON.stringify(L.parseTrailer('## 结论\n不可放行，必修 2 项\n其余无必修')) === '{"blockers":2,"verdict":"fail"}', '首行不可放行优先');
  assert(L.parseTrailer('LEDGER: blockers=0 verdict=pass\nLEDGER: blockers=3 verdict=partial').blockers === 3, '多条取最后一条');
  assert(L.parseTrailer('`LEDGER: blockers=1 verdict=pass`') === null, '带反引号不算');
  assert(L.parseTrailer('LEDGER: blockers=<n> verdict=<pass|fail|partial>') === null, '模板占位不算');
  assert(L.parseTrailer('') === null && L.parseTrailer(undefined) === null, '空文本得 null');

  // 2. 失败分类（源头结构化：runner 产 failureSignal，账本只读结构化字段，拿不到结构化信号记 unknown 不猜）
  const kind = r => L.classifyFailure(r);
  assert(kind(rec()) === null, 'ok 不分类');
  assert(kind(rec({ verdict: 'partial', status: 'failed' })) === null, 'partial 不分类');
  assert(FS.classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'API Error: 402 Kollab workspace has credits remaining, but not enough', httpStatus: 402 }).code === 'quota', 'runner 源头 402 → quota');
  assert(FS.classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'Claude Code returned an error result: API Error: 400 You have reached your specified API usage limits.' }).code === 'quota', 'runner 源头 Claude 月度额度 → quota');
  assert(FS.classifyRunnerErrorChannel({ source: 'code-runner', errorChannel: 'Selected model is at capacity. Please try a different model.' }).code === 'capacity', 'runner 源头 Codex 容量 → capacity');
  assert(FS.classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'API Error: Request rejected (429) · Kollab workspace concurrent request limit reached', httpStatus: 429 }).code === 'capacity', 'runner 源头 429 并发 → capacity');
  assert(FS.classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'API Error: 429 · credit_balance_exhausted', httpStatus: 429 }).code === 'quota', 'runner 源头额度优先于 429');
  assert(FS.classifyRunnerErrorChannel({ source: 'run-task', errorChannel: 'Claude Code returned an error result: API Error: 400 This API key is not scoped to a workspace' }).code === 'auth', 'runner 源头工作区未配置 → auth');
  assert(kind(sigFailed('quota', 'API Error: 402 Kollab workspace has credits remaining')) === 'quota', '账本读 failureSignal quota → quota');
  assert(kind(sigFailed('capacity', 'Selected model is at capacity.')) === 'capacity', '账本读 failureSignal capacity → capacity');
  assert(kind(sigFailed('auth', 'This API key is not scoped to a workspace')) === 'auth-gateway', '账本读 failureSignal auth → auth-gateway');
  assert(kind(rec({ status: 'failed', verdict: 'fail', abnormalExit: true })) === 'zombie', '死进程 abnormalExit → zombie');
  assert(kind(rec({ status: 'stopped', verdict: 'stopped' })) === 'stopped', 'stopped 终态 → stopped');
  assert(kind(sigFailed('stopped', '执行进程退出 SIGTERM')) === 'stopped', 'failed 但带 stopped 信号 → stopped');
  assert(kind(rec({ status: 'stopped', verdict: 'stopped', failureSignal: FS.makeFailureSignal({ code: 'quota', raw: 'Credit balance is too low', source: 'run-task' }) })) === 'quota', '带结构化 quota 信号后被停仍算 quota');
  assert(kind(rec({ status: 'failed', verdict: 'suspect' })) === 'capability', 'suspect → capability');
  assert(kind(failed('Codex 退出码 1')) === 'unknown', '判不了 → unknown');
  // 无结构化 failureSignal 时，即使日志/error/stderr 含 402/quota 文本也不猜，一律记 unknown
  const grokLog = join(scratch, 'grok.log');
  writeFileSync(grokLog, '..."message": "API error (status 402 Payment Required): Grok Build usage balance exhausted"...');
  assert(kind(failed('Grok 退出码 1', { logPath: grokLog })) === 'unknown', '无结构化信号时不扫日志尾部的 402 → unknown');
  assert(kind(failed('API Error: 402 credit balance exhausted')) === 'unknown', '无结构化信号时不猜自由 error 文本 → unknown');

  // 3. 结论口径、执行者、复核单名字
  assert(L.buildRow(rec({ status: 'done', verdict: 'ok', reportConclusion: '受阻：缺输入' }), new L.LedgerIndex()).outcome === 'complete', 'outcome 与 verdict 一致');
  assert(L.conclusionOutcome('部分完成：xxx') === 'partial' && L.conclusionOutcome('**仍为部分完成**') === 'partial', '部分完成口径');
  assert(L.conclusionOutcome('完成本单授权内工作') === 'complete' && L.conclusionOutcome('失败：xx') === 'failed' && L.conclusionOutcome('本地盘点') === null, '完成/失败/读不出');
  assert([['gpt-6.2-astra'], ['gpt-6.1-sol'], ['openai-gpt-sol'], ['gpt-6-luna'], ['gpt-5.0-legacy'], ['grok-cli:grok-4.7'], ['apily-neon', 'gemini-4-neon'], ['claude-opus']]
    .map(a => L.executorOf(...a)).join() === 'astra,sol,sol,luna,legacy,grok,gemini,opus', '执行者归并');
  assert(L.executorOf('apily-neon', 'gemini-4-neon') === 'gemini', 'Apily Neon 归类为 gemini');
  assert(L.guessMakerName('bsm-r2b-review') === 'bsm-r2b' && L.guessMakerName('editor-parity-review-r3') === 'editor-parity'
    && L.guessMakerName('history-test-fixture-review3-1104') === 'history-test-fixture-1104' && L.guessMakerName('plain-task') === null, '复核单名字推测');

  // 4. 实时写入:running 不写;终态写一行;重复写不重复;mock 不写
  const a = rec({ name: 'alpha', model: 'gpt-6.1-sol', startedAt: iso(-7200_000), finishedAt: iso(-7100_000) });
  writeState({ ...a, status: 'running', verdict: null, finishedAt: null });
  assert(rows().length === 0, 'running 状态不写账本');
  writeState(a);
  writeState(a);
  assert(rows().length === 1 && rows()[0].executor === 'sol' && rows()[0].durationSec === 100 && rows()[0].backfilled === false, '终态写一行且重复写不重复');
  writeState(rec({ model: 'mock' }));
  writeState(rec({ model: 'run-many' }));
  assert(rows().length === 1, 'mock / run-many 不进账本');
  assert(['cwd', 'briefPath', 'resultPath', 'logPath', 'stderr', 'output', 'brief', 'reportConclusion'].every(k => !(k in rows()[0])), '账本只放元数据:不含工作目录、日志/结果路径、正文、报告结论原文');

  // 5. 同名上一个 run(relaunch)与换手
  const b = rec({ name: 'alpha', model: 'gpt-6.3-astra', startedAt: iso(-3000_000) });
  writeState(sigFailed('capacity', 'Selected model is at capacity.', { name: 'alpha', model: 'gpt-6.1-sol', startedAt: iso(-5000_000), finishedAt: iso(-4900_000) }));
  writeState(b);
  const second = rows().find(r => r.runId === b.runId);
  assert(second.prevRunId === rows().find(r => r.failure === 'capacity').runId && second.prevExecutor === 'sol' && second.prevFailure === 'capacity', 'relaunch 对应关系:上一个 run、执行者、失败原因');

  // 6. 复核单:--for 显式、同名前缀推测、尾注读取
  const briefDir = join(scratch, 'briefs');
  mkdirSync(briefDir);
  const briefPath = join(briefDir, 'alpha-check.brief.md');
  writeFileSync(briefPath, 'x');
  writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({ for: 'alpha', level: 'L3', type: 'review' }));
  const rv = rec({ name: 'alpha-check', model: 'apily-neon', briefPath, startedAt: iso(-1000_000), brief: { resolvedModel: 'gemini-4-neon' } });
  writeFileSync(rv.resultPath, '结论…\nLEDGER: blockers=2 verdict=fail\n');
  writeState(rv);
  const rrow = rows().find(r => r.runId === rv.runId);
  assert(rrow.type === 'review' && rrow.reviewOf === 'alpha' && rrow.pairSource === 'explicit' && rrow.level === 'L3', '--for 显式配对且带难度档');
  assert(rrow.blockers === 2 && rrow.reviewVerdict === 'fail' && rrow.executor === 'gemini' && rrow.model === 'gemini-4-neon', '尾注与执行者/模型');
  for (const effort of ['low', 'high', 'xhigh']) {
    const gemRec = rec({ name: `gem-${effort}`, model: 'apily-neon', [effort]: true, tier: effort, brief: { resolvedModel: 'gemini-4-neon', effort } });
    writeState(gemRec);
    assert(rows().find(r => r.runId === gemRec.runId).effort === effort, `Gemini 账本记录 effort=${effort}`);
  }
  const rv2 = rec({ name: 'alpha-review2', model: 'gpt-6.1-sol', review: true, startedAt: iso(-900_000) });
  writeState(rv2);
  const r2 = rows().find(r => r.runId === rv2.runId);
  assert(r2.type === 'review' && r2.reviewOf === 'alpha' && r2.pairSource === 'inferred' && r2.blockers === null, '同名前缀自动关联,没有尾注则留空');
  const lone = rec({ name: 'zzz-review', model: 'gpt-6.1-sol', review: true });
  writeState(lone);
  assert(rows().find(r => r.runId === lone.runId).reviewOf === null, '找不到被复核任务则留空');

  // 7. 实时账本不再以报告自由文字覆盖 verdict
  const withReport = rec({ name: 'beta' });
  writeFileSync(withReport.reportPath, '# beta\n## 结论\n部分完成：还差一步\n');
  writeState(withReport);
  assert(rows().find(r => r.runId === withReport.runId).outcome === 'complete', 'ok 的 outcome 统一为 complete');

  // 8. 账本写不了不影响任务:账本路径落在一个普通文件下面
  const blocker = join(scratch, 'blocker');
  writeFileSync(blocker, 'x');
  process.env.AGENT_FLEET_LEDGER = join(blocker, 'sub', 'ledger.jsonl');
  let thrown = null;
  try { writeState(rec({ name: 'gamma' })); } catch (e) { thrown = e; }
  assert(thrown === null, '账本不可写时 writeState 不抛错');
  process.env.AGENT_FLEET_LEDGER = ledger;
  appendFileSync(ledger, 'not json\n');
  assert(rows().length > 0, '坏行被跳过');

  // 9. 回填:只回填窗口内、反复运行不重复、标 backfilled、旧文件不被改
  const before = rows().length;
  const old = rec({ name: 'old-one', startedAt: iso(-20 * 86400_000), finishedAt: iso(-20 * 86400_000 + 1000) });
  const fresh = rec({ name: 'fresh-one', startedAt: iso(-2 * 86400_000), finishedAt: iso(-2 * 86400_000 + 1000) });
  const live = rec({ name: 'live-one', status: 'running', verdict: null, finishedAt: null });
  const rawDir = process.env.AGENT_FLEET_LEDGER;
  process.env.AGENT_FLEET_LEDGER = join(scratch, 'off.jsonl'); // 先写旧 run 文件而不触发实时账本
  for (const r of [old, fresh, live]) writeState(r);
  process.env.AGENT_FLEET_LEDGER = rawDir;
  const stateBefore = readFileSync(join(runs, `${fresh.runId}.json`), 'utf8');
  const first = L.backfill(listDetached(), { days: 14, path: ledger });
  const afterFirst = rows().length;
  const second2 = L.backfill(listDetached(), { days: 14, path: ledger });
  assert(first.added >= 1 && rows().filter(r => r.runId === fresh.runId)[0].backfilled === true, '窗口内的 run 被回填并标 backfilled:true');
  assert(!rows().some(r => r.runId === old.runId) && !rows().some(r => r.runId === live.runId), '窗口外和未结束的 run 不回填');
  assert(second2.added === 0 && rows().length === afterFirst && afterFirst > before, '回填重复运行行数不变');
  assert(readFileSync(join(runs, `${fresh.runId}.json`), 'utf8') === stateBefore, '回填不改旧 run 记录');
  const dry = L.backfill(listDetached(), { days: 40, path: ledger, dryRun: true });
  assert(dry.added === 1 && rows().length === afterFirst, 'dry-run 只统计不写');

  // 10. fleet-go score 与 new 的新参数
  const score = spawnSync(join(root, 'bin/fleet-go'), ['score'], { encoding: 'utf8', env: process.env });
  assert(score.status === 0 && /执行者/.test(score.stdout) && /astra/.test(score.stdout) && /样本不足/.test(score.stdout), `score 输出各执行者且标样本不足(${score.stderr.trim()})`);
  const since = spawnSync(join(root, 'bin/fleet-go'), ['score', '--since', '2999-01-01'], { encoding: 'utf8', env: process.env });
  assert(since.status === 0 && /0 行/.test(since.stdout), 'score --since 过滤');
  const badSince = spawnSync(join(root, 'bin/fleet-go'), ['score', '--since', 'yesterday'], { encoding: 'utf8', env: process.env });
  assert(badSince.status === 1 && /YYYY-MM-DD/.test(badSince.stderr), 'score --since 格式错误给出提示');
  const missing = spawnSync(join(root, 'bin/fleet-go'), ['score'], { encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: join(scratch, 'none.jsonl') } });
  assert(missing.status === 1 && /账本不存在/.test(missing.stderr), '账本缺失给出提示');
  const plain = spawnSync(join(root, 'bin/fleet-go'), ['new', 'ledger-plain', '--on', 'local', '--local-reason', 'test fixture', '--to', 'gpt', '--goal', '目标', '--dry-run', '--no-lint'], { encoding: 'utf8', env: process.env, input: '' });
  assert(plain.status === 0 && !plain.stdout.includes('LEDGER:'), '普通 new --dry-run 不受影响、不带尾注说明');
  // 复审单的原单必须存在：先建原单 alpha。用隔离的 HOME，不写真实报告目录，也不受本机调遣令影响。
  const isolated = { ...process.env, HOME: join(scratch, 'review-home') };
  spawnSync(join(root, 'bin/fleet-go'), ['new', 'alpha', '--on', 'local', '--local-reason', 'test fixture', '--to', 'gpt', '--goal', '原单', '--no-launch', '--no-lint'], { encoding: 'utf8', env: isolated, input: '' });
  const review = spawnSync(join(root, 'bin/fleet-go'), ['new', 'ledger-chk', '--on', 'local', '--local-reason', 'test fixture', '--to', 'gemini', '--type', 'copy', '--for', 'alpha', '--level', '3', '--goal', '目标', '--dry-run', '--no-lint'], { encoding: 'utf8', env: isolated, input: '' });
  assert(review.status === 0 && review.stdout.includes('归类：Gemini 只读复核') && review.stdout.includes('可放行 / 不可放行（注明必修数）') && review.stdout.includes('references/operations.md') && !review.stdout.includes('LEDGER: blockers=<n>'), '--for 的 brief 带自然复核提示且不强加 LEDGER 尾注');
  const badLevel = spawnSync(join(root, 'bin/fleet-go'), ['new', 'x', '--to', 'gpt', '--level', '7', '--goal', '目标', '--dry-run', '--no-lint'], { encoding: 'utf8', env: process.env, input: '' });
  assert(badLevel.status !== 0 && /L1.L4/.test(badLevel.stderr), '难度档非法时报错');

  // 11. 新增结构化埋点字段：failureReason、toolCalls、externalWait、acceptance、promptTemplate、reroute、route 及脱敏与旧记录兼容
  const reason = (r, ctx) => L.classifyFailureReason(r, ctx);
  assert(reason(rec()) === null, 'ok → failureReason=null');
  assert(reason(failed('Codex 没有写出结果'), { toolCalls: 0 }) === 'zero-tool', '零工具无结果 → zero-tool');
  assert(reason(rec({ status: 'failed', verdict: 'fail', zeroToolStreak: 2 })) === 'zero-tool', '结构化 zeroToolStreak>=2 → zero-tool');
  assert(reason(sigFailed('auth', 'API Error: 401 unauthorized invalid_api_key')) === 'auth', '结构化 auth → auth');
  assert(reason(sigFailed('quota', 'API Error: 402 credit balance exhausted')) === 'quota', '结构化 quota → quota');
  assert(reason(sigFailed('network', 'SSL certificate hostname mismatch')) === 'network', '结构化 network → network');
  assert(reason(sigFailed('refusal', 'Policy violation')) === 'refusal', '结构化 refusal → refusal');
  assert(reason(rec({ status: 'failed', verdict: 'fail', stopReason: 'refusal' })) === 'refusal', '协议 stopReason=refusal → refusal');
  assert(reason(sigFailed('timeout', 'request timed out ETIMEDOUT')) === 'timeout', '结构化 timeout → timeout');
  assert(reason(rec({ status: 'failed', verdict: 'needs-review', noProgress: true, continueStop: '连续两次续做无进展；无进展停续做，交派单方裁定' })) === 'acceptance-gap', '无进展停续做 → acceptance-gap');
  assert(reason(rec({ status: 'blocked', verdict: 'partial', yield: { type: 'park', until: 'gh-run:1' } }), { externalWait: { waiting: true, reason: 'park:gh-run' } }) === 'external-wait', 'park 阻塞 → external-wait');
  assert(reason(failed('Codex 退出码 1'), { toolCalls: 3 }) === 'unknown', '有工具调用且无结构化信号 → unknown');
  assert(reason(failed('API Error: 401 unauthorized 402 quota ETIMEDOUT'), { toolCalls: 3 }) === 'unknown', '无结构化信号即使 error 文本含 401/402/ETIMEDOUT 也记 unknown 不猜');

  // 12. buildRow 输出全部结构化新字段并确保脱敏
  const accBrief = join(scratch, 'acc.brief.md');
  const accReport = join(scratch, 'acc.report.md');
  writeFileSync(accBrief, '## 思维准则（每单首要）\n你是这单的负责人\n## 验收\nV1 编译｜owner：本单\nV2 单测｜owner：本单\nV3 流水线｜owner：派单方\n');
  writeFileSync(accBrief.replace(/\.md$/, '.json'), JSON.stringify({ prompt_template: 'v1/role-single/model-astra', reroute_reason: 'relaunch:gpt->grok' }));
  writeFileSync(accReport, '## 结论\nV1｜已过｜编译退出码 0\nV2｜未过｜单测失败\nV3｜等外部｜CI 运行中\n');
  const richRec = rec({
    status: 'failed', verdict: 'partial', model: 'gpt-6.3-astra', route: 'gpt-6.3-astra',
    briefPath: accBrief, reportPath: accReport, toolCalls: 7,
    externalWait: { waiting: true, reason: 'park:gh-run' },
  });
  const richRow = L.buildRow(richRec, new L.LedgerIndex());
  assert(richRow.route === 'gpt-6.3-astra', 'route 记录真实路由');
  assert(richRow.toolCalls === 7, 'toolCalls 记录工具调用数');
  assert(richRow.externalWait.waiting === true && richRow.externalWait.reason === 'park:gh-run', 'externalWait 记录布尔+原因');
  assert(richRow.acceptance.passed === 1 && richRow.acceptance.failed === 1 && richRow.acceptance.external === 1 && richRow.acceptance.total === 3, 'acceptance 记录各具名验收状态计数');
  assert(richRow.promptTemplate === 'v1/role-single/model-astra', 'promptTemplate 记录样板版本/角色');
  assert(richRow.reroute === 'relaunch:gpt->grok', 'reroute 记录改派原因');
  assert(richRow.failureReason === 'external-wait', 'failureReason 记录结构化失败枚举');
  const fastSolRec = rec({ model: 'gpt-6.1-sol', route: 'gpt-6.1-sol', serviceTier: 'priority' });
  const fastSolRow = L.buildRow(fastSolRec, new L.LedgerIndex());
  assert(fastSolRow.executor === 'sol' && fastSolRow.serviceTier === 'priority', '账本记录 sol + priority serviceTier');
  assert(richRow.serviceTier === null, '非 fast 记录 serviceTier 为 null');

  const secretToken = 'sk-' + 'SecretLeakCheckToken987654321';
  const secretRec = rec({
    status: 'failed', verdict: 'fail', model: 'gpt-6.3-astra',
    error: `401 unauthorized token=${secretToken}`,
    externalWait: { waiting: true, reason: `park:cmd token=${secretToken}` },
    reroute: `fallback key=${secretToken}`,
  });
  const secretRowJson = JSON.stringify(L.buildRow(secretRec, new L.LedgerIndex()));
  assert(!secretRowJson.includes(secretToken), '账本埋点绝不落盘任何密钥明文');

  // 13. 旧记录兼容：缺少全部新字段的旧行（含已退役档位名）可正常读取且 fleet-go score 不报错
  const compatLedger = join(scratch, 'compat.jsonl');
  writeFileSync(compatLedger, JSON.stringify({
    v: 1, runId: 'legacy-1', name: 'legacy-task', date: '2026-11-15',
    startedAt: '2026-11-15T01:00:00.000Z', finishedAt: '2026-11-15T01:01:00.000Z',
    durationSec: 60, executor: 'legacy', model: 'gpt-5.0-legacy',
    status: 'done', verdict: 'ok', outcome: 'complete', backfilled: false,
  }) + '\n');
  const compatRows = L.readLedger(compatLedger);
  assert(compatRows.length === 1 && compatRows[0].runId === 'legacy-1', '旧记录缺新字段正常读取');
  const compatScore = spawnSync(join(root, 'bin/fleet-go'), ['score'], { encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: compatLedger } });
  assert(compatScore.status === 0 && /legacy/.test(compatScore.stdout), '含旧记录账本 score 正常运行不报错');

  // 14. 端到端测试桩：fleet copy (agy 路由) 落盘 ledger 包含全部新增字段
  const e2eLedger = join(scratch, 'e2e-copy.jsonl');
  const e2eRuns = join(scratch, 'e2e-runs');
  mkdirSync(e2eRuns, { recursive: true });
  const agyStub = join(scratch, 'agy-stub');
  writeFileSync(agyStub, '#!/bin/sh\nprintf "文案已生成：测试通过\\n"\n');
  const { chmodSync } = await import('node:fs');
  chmodSync(agyStub, 0o755);
  const orderStub = join(scratch, 'order.md');
  writeFileSync(orderStub, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
  const copyRun = spawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'copy', '写一句测试文案', '--cwd', scratch, '--name', 'copy-e2e'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENT_FLEET_RUNS_DIR: e2eRuns,
      AGENT_FLEET_LEDGER: e2eLedger,
      AGENT_FLEET_ORDER_FILE: orderStub,
      FLEET_GEMINI_SUB: '1',
      FLEET_AGY_BIN: agyStub,
      FLEET_NO_ARCHIVE_SWEEP: '1',
    },
    timeout: 30000,
  });
  assert(copyRun.status === 0, `fleet copy agy 测试桩运行成功 (${copyRun.stderr.trim()})`);
  const e2eRows = L.readLedger(e2eLedger);
  assert(e2eRows.length === 1, 'fleet copy 写入 1 行账本');
  const e2eRow = e2eRows[0];
  for (const field of ['taskId', 'task', 'failureCategory', 'failureReason', 'conclusionSummary', 'failureEvidence', 'toolCalls', 'externalWait', 'acceptance', 'promptTemplate', 'reroute', 'route']) {
    assert(field in e2eRow, `新单 ledger 含字段 ${field}`);
  }
  assert(e2eRow.route === 'agy' && e2eRow.toolCalls === 0 && e2eRow.promptTemplate === 'copy/voice' && e2eRow.externalWait.waiting === false && e2eRow.failureReason === null && e2eRow.failureCategory === null && e2eRow.failureEvidence === null, 'fleet copy agy 账本字段值正确');
  assert(typeof e2eRow.conclusionSummary === 'string' && e2eRow.conclusionSummary.includes('文案已生成'), '账本行保留脱敏结论摘要');

  // 15. 任务级归并：续做、relaunch、换班、改派（含跨名显式 task_id 与 resumedFrom）
  const v2Ledger = join(scratch, 'v2.jsonl');
  process.env.AGENT_FLEET_LEDGER = v2Ledger;
  const sharedTaskId = 'task-20261201-planb-a1b2c3d4';
  const b1 = join(scratch, 'plan-b-claude.brief.md');
  const b2 = join(scratch, 'plan-b-gemini.brief.md');
  const b3 = join(scratch, 'plan-b-gemini2.brief.md');
  for (const bp of [b1, b2, b3]) {
    writeFileSync(bp, '# brief\n');
    writeFileSync(bp.replace(/\.md$/, '.json'), JSON.stringify({ task_id: sharedTaskId }));
  }
  const rPlan1 = sigFailed('quota', 'API Error: 402 credit balance exhausted', { name: 'plan-b-claude', model: 'claude-opus', briefPath: b1, startedAt: iso(-900_000), finishedAt: iso(-800_000) });
  const rPlan2 = rec({ name: 'plan-b-gemini', model: 'agy', briefPath: b2, status: 'done', verdict: 'ok', pending: 'handoff', startedAt: iso(-700_000), finishedAt: iso(-500_000), continueCount: 2 });
  const rPlan3 = rec({ name: 'plan-b-gemini2', model: 'gpt-6.1-sol', briefPath: b3, status: 'done', verdict: 'ok', startedAt: iso(-400_000), finishedAt: iso(-250_000), continueCount: 1 });
  writeFileSync(rPlan3.reportPath, '## 结论\n完成：已修完并发退款与交接校验。\n');
  writeState(rPlan1);
  writeState(rPlan2);
  writeState(rPlan3);
  rmSync(rPlan3.resultPath, { force: true });
  rmSync(rPlan3.reportPath, { force: true });
  const v2Rows = L.readLedger(v2Ledger);
  const planRows = v2Rows.filter(r => r.taskId === sharedTaskId);
  assert(planRows.length === 3, '跨名改派/换班共用同一个 taskId 归并');
  const lastPlan = planRows[2];
  assert(lastPlan.task.firstOutcome === 'failed' && lastPlan.task.finalOutcome === 'complete', '任务级记录首次结果与最终结果');
  assert(lastPlan.task.runCount === 3 && lastPlan.task.totalDurationSec === 450 && lastPlan.task.totalContinues === 3, '任务级累计总运行次数、总时长、总续做');
  assert(JSON.stringify(lastPlan.task.executors) === '["opus","gemini-sub","sol"]' && lastPlan.task.switched === true, '任务级记录经手执行者序列');
  assert(lastPlan.conclusionSummary.includes('完成：已修完并发退款'), 'result.md/report.md 删除后账本行仍保留结论摘要');
  assert(planRows[0].failureCategory === 'quota' && planRows[0].failureEvidence.includes('402'), '失败行保留分类与证据摘要');
  assert(planRows[1].outcome === 'handoff' && planRows[1].failureCategory === null && planRows[1].failureEvidence === null, '正常 handoff 不记为失败');

  // resumedFrom 续做链归并（无 meta.task_id）
  const resume1 = rec({ name: 'park-job', model: 'gpt-6.3-astra', status: 'blocked', verdict: 'partial', startedAt: iso(-600_000), finishedAt: iso(-550_000), yield: { type: 'park', until: 'after:5m' } });
  const resume2 = rec({ name: 'park-job', model: 'gpt-6.3-astra', status: 'done', verdict: 'ok', startedAt: iso(-500_000), finishedAt: iso(-440_000), resumedFrom: resume1.runId });
  writeState(resume1);
  writeState(resume2);
  const resRows = L.readLedger(v2Ledger).filter(r => r.runId === resume1.runId || r.runId === resume2.runId);
  assert(resRows[0].taskId === resRows[1].taskId && resRows[1].task.runCount === 2 && resRows[1].task.totalDurationSec === 110 && resRows[1].task.firstOutcome === 'partial' && resRows[1].task.finalOutcome === 'complete', 'resumedFrom 续做归并到同一 taskId');

  // 16. 全量 8+1 失败分类（均由结构化 failureSignal / 机器字段驱动）与未知原因必附脱敏证据
  const catOf = (r, opts) => {
    const row = L.buildRow(r, new L.LedgerIndex(), opts);
    return { cat: row.failureCategory, reason: row.failureReason, ev: row.failureEvidence, src: row.failureSource };
  };
  assert(catOf(sigFailed('program-bug', 'TypeError: Cannot read properties of undefined')).cat === 'program-bug', '结构化 JS 异常 → program-bug');
  assert(catOf(sigFailed('program-bug', 'Grok streaming-json 包含非法 JSON 行')).cat === 'program-bug', '结构化协议解析错误 → program-bug');
  assert(catOf(rec({ status: 'failed', verdict: 'fail', abnormalExit: true, error: '死进程' })).cat === 'program-bug', '僵尸进程 → program-bug');
  assert(catOf(sigFailed('quota', 'API Error: 402 credit balance exhausted')).cat === 'quota', '结构化 402 → quota');
  assert(catOf(sigFailed('capacity', 'Selected model is at capacity')).cat === 'quota', '结构化 capacity → quota');
  assert(catOf(sigFailed('auth', 'API Error: 401 UNAUTHENTICATED')).cat === 'auth', '结构化 401 → auth');
  assert(catOf(rec({ status: 'blocked', verdict: 'partial', yield: { type: 'blocked', need: 'auth', what: '缺 OAuth 凭据' } })).cat === 'auth', 'blocked(auth) → auth');
  const agyLocSig = FS.classifyAgyFailureChannel('error: PERMISSION_DENIED (code 403): Your location is not eligible for this service');
  assert(agyLocSig.code === 'env-location' && catOf(rec({ status: 'failed', verdict: 'fail', failureSignal: agyLocSig })).cat === 'env-tool', 'agy 403 地区限制 → env-tool（不误判 auth）');
  assert(catOf(sigFailed('env-location', 'agy 环境类失败：Google 判定请求出口地区不受支持')).cat === 'env-tool', 'agy 环境类失败 → env-tool');
  assert(catOf(sigFailed('env-tool', 'spawn git ENOENT')).cat === 'env-tool', '结构化 ENOENT 工具缺失 → env-tool');
  assert(catOf(sigFailed('timeout', 'request timed out ETIMEDOUT')).cat === 'env-tool', '结构化 timeout → env-tool');
  assert(catOf(rec({ status: 'blocked', verdict: 'partial', yield: { type: 'park', until: 'gh-run:123' } })).cat === 'external-wait', 'park → external-wait');
  const unclearRec = rec({ status: 'failed', verdict: 'partial' });
  writeFileSync(unclearRec.reportPath, '## 结论\n需裁定：验收口径与目标冲突，请明确范围。\n');
  assert(catOf(unclearRec).cat === 'brief-unclear', '需裁定结论 → brief-unclear');
  const refusalRec = rec({ status: 'failed', verdict: 'fail', stopReason: 'refusal', toolCalls: 0 });
  assert(catOf(refusalRec).cat === 'executor-capability' && catOf(refusalRec).reason === 'refusal', '协议 stopReason=refusal → executor-capability(refusal)');
  // 不再扫 result.md 正文猜拒做：纯自由文本「我无法执行…」无结构化信号时只按工具数/unknown 记，不判 refusal
  const proseRefusal = rec({ status: 'failed', verdict: 'fail', toolCalls: 2 });
  writeFileSync(proseRefusal.resultPath, '我无法执行生产环境发布操作，请另行处理。\n');
  assert(catOf(proseRefusal).reason === 'unknown', 'result.md 自由文本不猜 refusal → unknown');
  assert(catOf(failed('Codex 没有写出结果', { toolCalls: 0 })).cat === 'executor-capability', 'zero-tool → executor-capability');
  assert(catOf(rec({ status: 'stopped', verdict: 'stopped', error: '执行进程退出 SIGTERM' })).cat === 'stopped', 'SIGTERM → stopped');
  const unk = catOf(failed('opaque crash code 42 token=sk-TopSecret1234567890123456 AKIAIOSFODNN7EXAMPLE ghp_12345678901234567890123456', { toolCalls: 3 }));
  assert(unk.cat === 'unknown' && unk.ev && unk.ev.includes('opaque crash code 42') && !unk.ev.includes('TopSecret') && !unk.ev.includes('AKIAIOSFODNN7EXAMPLE') && !unk.ev.includes('ghp_123456'), 'unknown 必附脱敏证据摘要且不泄漏密钥');
  const okWithKeywords = rec({ status: 'done', verdict: 'ok' });
  writeFileSync(okWithKeywords.reportPath, '## 结论\n完成：已修复 429 quota 误判与 401 检查。\n');
  assert(catOf(okWithKeywords).cat === null && catOf(okWithKeywords).ev === null, '完成单正文含 429/quota/401 不误判失败');

  // 17. 复核关联：rv-* / rv2-* / *-rv 记录 maker 任务 ID、结论、必修项数
  assert(L.guessMakerName('rv-plan-b') === 'plan-b' && L.guessMakerName('rv2-plan-b') === 'plan-b'
    && L.guessMakerName('foo-bar-rv') === 'foo-bar' && L.guessMakerName('rv-fleet-review-gap-2-r3') === 'fleet-review-gap-2', 'rv-* / rv2-* / *-rv 名字解析');
  const makerA = rec({ name: 'sync-upstream', model: 'gpt-6.3-astra', startedAt: iso(-300_000), finishedAt: iso(-260_000) });
  writeState(makerA);
  const makerARow = L.readLedger(v2Ledger).find(r => r.runId === makerA.runId);
  const rvA = rec({ name: 'rv-sync-upstream', model: 'gpt-6.1-sol', startedAt: iso(-200_000), finishedAt: iso(-180_000) });
  writeFileSync(rvA.reportPath, '## 结论\n不可放行，共 2 项必修。\n');
  writeState(rvA);
  const rvARow = L.readLedger(v2Ledger).find(r => r.runId === rvA.runId);
  assert(rvARow.type === 'review' && rvARow.reviewOf === 'sync-upstream' && rvARow.reviewOfTaskId === makerARow.taskId && rvARow.reviewOfRunId === makerA.runId && rvARow.reviewOfExecutor === 'astra', 'rv-* 自动关联 maker 任务 ID、runId 与执行者');
  assert(rvARow.reviewVerdict === 'fail' && rvARow.blockers === 2, 'rv-* 记录复核结论与必修项数');
  const rvA2 = rec({ name: 'rv-sync-upstream-2', model: 'gpt-6.1-sol', startedAt: iso(-150_000), finishedAt: iso(-130_000) });
  writeFileSync(rvA2.reportPath, '## 结论\n可放行，无必修。\n');
  writeState(rvA2);
  const rvA2Row = L.readLedger(v2Ledger).find(r => r.runId === rvA2.runId);
  assert(rvA2Row.reviewOf === 'sync-upstream' && rvA2Row.reviewOfTaskId === makerARow.taskId && rvA2Row.reviewVerdict === 'pass' && rvA2Row.blockers === 0, 'rv-<maker>-2 去掉重跑后缀仍准确关联 maker 任务 ID');

  // 18. agy toolCalls 修复：日志计数与 agent-mode 端到端（成功 + 失败均不记 0）
  const agyLog = join(scratch, 'agy-steps.log');
  writeFileSync(agyLog, [
    '[agent-fleet 3s] step 0 user_input DONE',
    '[agent-fleet 5s] step 2 tool ACTIVE',
    '[agent-fleet 6s] step 2 tool DONE',
    '[agent-fleet 7s] step 3 tool ACTIVE',
    '[agent-fleet 8s] step 3 tool DONE',
    '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool"}}',
    '{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"tool"}}',
  ].join('\n'));
  assert(L.countLogToolCalls(agyLog) === 3, 'countLogToolCalls 合并去重 agy 日志与 stream-json 工具步数');
  const plainJsonLog = join(scratch, 'plain-err.log');
  writeFileSync(plainJsonLog, '{"short_error":"unknown"}\n');
  assert(L.countLogToolCalls(plainJsonLog) === null, '非事件 JSON 不误计 toolCalls=0');

  const agyAgentStub = join(scratch, 'agy-agent-stub');
  writeFileSync(agyAgentStub, `#!/bin/sh
printf '{"event":"init","conversation_id":"aaaa1111-1111-1111-1111-111111111111"}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","step_index":3,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","step_index":3,"state":"DONE","step_type":"tool","tool_name":"run_command"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","step_index":4,"state":"DONE","step_type":"tool","tool_name":"edit_file"}}\\n'
printf '{"event":"result","result":{"conversation_id":"aaaa1111-1111-1111-1111-111111111111","status":"SUCCESS","response":"完成：已按要求修改"}}\\n'
`);
  chmodSync(agyAgentStub, 0o755);
  const agyOkRun = spawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'copy', '执行代码检查', '--agent-mode', '--cwd', scratch, '--name', 'agy-agent-ok'], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_FLEET_RUNS_DIR: e2eRuns, AGENT_FLEET_LEDGER: v2Ledger, AGENT_FLEET_ORDER_FILE: orderStub, FLEET_GEMINI_SUB: '1', FLEET_AGY_BIN: agyAgentStub, FLEET_NO_ARCHIVE_SWEEP: '1' },
    timeout: 30000,
  });
  assert(agyOkRun.status === 0, `agy agent-mode 成功桩执行通过 (${agyOkRun.stderr.trim()})`);
  const agyOkRow = L.readLedger(v2Ledger).find(r => r.name === 'agy-agent-ok');
  assert(agyOkRow && agyOkRow.toolCalls === 3 && agyOkRow.executor === 'gemini-sub', `agy agent-mode 成功记录 toolCalls=3（实际 ${agyOkRow?.toolCalls}）`);

  const agyFailStub = join(scratch, 'agy-agent-fail-stub');
  writeFileSync(agyFailStub, `#!/bin/sh
printf '{"event":"init","conversation_id":"bbbb2222-2222-2222-2222-222222222222"}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"bbbb2222-2222-2222-2222-222222222222","step_index":2,"state":"ACTIVE","step_type":"tool"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"bbbb2222-2222-2222-2222-222222222222","step_index":2,"state":"DONE","step_type":"tool"}}\\n'
printf '{"event":"step_update","step_update":{"conversation_id":"bbbb2222-2222-2222-2222-222222222222","step_index":3,"state":"DONE","step_type":"tool"}}\\n'
printf 'error: UNAUTHENTICATED (code 401): login expired\\n' >&2
exit 1
`);
  chmodSync(agyFailStub, 0o755);
  const agyFailRun = spawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'copy', '执行任务', '--agent-mode', '--cwd', scratch, '--name', 'agy-agent-auth-fail'], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_FLEET_RUNS_DIR: e2eRuns, AGENT_FLEET_LEDGER: v2Ledger, AGENT_FLEET_ORDER_FILE: orderStub, FLEET_GEMINI_SUB: '1', FLEET_AGY_BIN: agyFailStub, FLEET_NO_ARCHIVE_SWEEP: '1' },
    timeout: 30000,
  });
  assert(agyFailRun.status !== 0, 'agy agent-mode 失败桩返回非 0');
  const agyFailRow = L.readLedger(v2Ledger).find(r => r.name === 'agy-agent-auth-fail');
  assert(agyFailRow && agyFailRow.toolCalls === 2 && agyFailRow.failureCategory === 'auth' && /UNAUTHENTICATED|401/.test(agyFailRow.failureEvidence || ''), `agy agent-mode 失败仍准确记录 toolCalls=2 与 auth 分类（实际 toolCalls=${agyFailRow?.toolCalls} cat=${agyFailRow?.failureCategory} ev=${agyFailRow?.failureEvidence}）`);

  // 19. fleet-go stats 命令测试（按经手执行者段归属 + 任务最终结果另列 + 相对窗口 14d、JSON 输出、空窗口、非法参数）
  const statsOut = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '14d'], {
    encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: v2Ledger },
  });
  assert(statsOut.status === 0 && /任务最终结果/.test(statsOut.stdout) && /做活任务汇总/.test(statsOut.stdout) && /失败\/未完成原因分布/.test(statsOut.stdout) && /sol/.test(statsOut.stdout), `fleet-go stats --since 14d 正常输出任务终态与经手段表格 (${statsOut.stderr.trim()})`);
  const statsJson = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '14d', '--json'], {
    encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: v2Ledger },
  });
  assert(statsJson.status === 0, `fleet-go stats --json 退出 0 (${statsJson.stderr.trim()})`);
  const parsedStats = JSON.parse(statsJson.stdout);
  assert(parsedStats.summary.workTasks === 5 && parsedStats.summary.workSegments === 7 && parsedStats.summary.crossExecutorTasks === 1 && parsedStats.summary.crossExecutorComplete === 1 && parsedStats.summary.reviewTasks === 2 && parsedStats.summary.pairedReviews === 2, `stats JSON 任务级与段级汇总准确 (${JSON.stringify(parsedStats.summary)})`);
  assert(parsedStats.summary.finalOutcomes.complete === 4 && parsedStats.summary.finalOutcomes.failed === 1, `stats JSON 另列任务最终结果准确 (${JSON.stringify(parsedStats.summary.finalOutcomes)})`);
  // 跨执行者任务 plan-b: opus(failed, quota) -> gemini-sub(handoff) -> sol(complete)
  assert(parsedStats.executors.opus.segments === 1 && parsedStats.executors.opus.complete === 0 && parsedStats.executors.opus.completeRate === 0 && parsedStats.executors.opus.nonComplete === 1 && parsedStats.executors.opus.failures.quota === 1 && parsedStats.executors.opus.handOut === 1 && parsedStats.executors.opus.finalTasks === 0, `stats JSON 交出前失败算在原执行者 opus 头上 (${JSON.stringify(parsedStats.executors.opus)})`);
  assert(parsedStats.executors['gemini-sub'].segments === 3 && parsedStats.executors['gemini-sub'].complete === 1 && parsedStats.executors['gemini-sub'].handIn === 1 && parsedStats.executors['gemini-sub'].handOut === 1 && parsedStats.executors['gemini-sub'].handoff === 1 && parsedStats.executors['gemini-sub'].nonComplete === 1 && parsedStats.executors['gemini-sub'].failures.auth === 1 && parsedStats.executors['gemini-sub'].finalTasks === 2 && parsedStats.executors['gemini-sub'].finalComplete === 1, `stats JSON gemini-sub 正常 handoff 不算失败、真实 auth 失败入表 (${JSON.stringify(parsedStats.executors['gemini-sub'])})`);
  assert(parsedStats.executors.sol.segments === 1 && parsedStats.executors.sol.complete === 1 && parsedStats.executors.sol.completeRate === 1 && parsedStats.executors.sol.firstComplete === 0 && parsedStats.executors.sol.rework === 0 && parsedStats.executors.sol.handIn === 1 && parsedStats.executors.sol.finalTasks === 1 && parsedStats.executors.sol.finalComplete === 1, `stats JSON 接手者 sol 只计自己段内表现，不背前任返工/首次未完成 (${JSON.stringify(parsedStats.executors.sol)})`);
  assert(parsedStats.executors.astra.reviewFails === 1 && parsedStats.executors.astra.reviewBlockers === 2, 'stats JSON 复核打回与必修项归因到 maker 执行者');
  const statsEmpty = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '2999-01-01'], {
    encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: v2Ledger },
  });
  assert(statsEmpty.status === 0 && /0 个做活任务/.test(statsEmpty.stdout), 'stats 空窗口提示');
  const statsBad = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', 'last-week'], {
    encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: v2Ledger },
  });
  assert(statsBad.status === 1 && /14d/.test(statsBad.stderr), 'stats --since 格式错误给出提示');

  // 20. 复核必修 1 回归测试（A-D 误判日志例子 + 结构化信号驱动，不再扫日志/进度流/stderr/正文）
  // A: agy stderr 空、stdout 末尾写着「已实现 rate limit」进「agy 失败摘要」→ 记 unknown，绝不判 quota/capacity
  const logA = join(scratch, 'repro-a.log');
  writeFileSync(logA, [
    '[agent-fleet 4s] stdout: 已实现 rate limit 与重试退避',
    '[agent-fleet 5s] agy 失败摘要: (agy 未输出错误信息；退出码 1；最终输出末尾：已实现 rate limit 与重试退避)',
  ].join('\n'));
  const recA = rec({ status: 'failed', verdict: 'fail', model: 'agy', route: 'agy', logPath: logA, stderr: '[agent-fleet 4s] stdout: 已实现 rate limit\n' });
  const rowA = L.buildRow(recA, new L.LedgerIndex());
  assert(rowA.failureReason === 'unknown' && rowA.failureCategory === 'unknown' && rowA.failure === 'unknown', `回归 A：stderr 空 + stdout/失败摘要含 rate limit 不判 quota（实际 reason=${rowA.failureReason} legacy=${rowA.failure}）`);

  // B: agy step 行正文含「agy 额度类失败」→ 记 unknown；即使日志里有行首标记但无结构化 failureSignal 也不扫日志
  const logB = join(scratch, 'repro-b.log');
  writeFileSync(logB, [
    '[agent-fleet 3s] step 2 agent_response DONE: 已在文档补充 agy 额度类失败 规则与测试用例',
    '[agent-fleet 4s] stdout: 修复 agy 额度类失败 误判逻辑',
  ].join('\n'));
  const recB = rec({ status: 'failed', verdict: 'fail', model: 'agy', route: 'agy', logPath: logB, stderr: '[agent-fleet 3s] step 2 agent_response DONE: agy 额度类失败\n' });
  const rowB = L.buildRow(recB, new L.LedgerIndex());
  assert(rowB.failureReason === 'unknown' && rowB.failureCategory === 'unknown' && rowB.failure === 'unknown', `回归 B：step/stdout 正文含「agy 额度类失败」不误判 quota（实际 reason=${rowB.failureReason} legacy=${rowB.failure}）`);
  // 正例：agy-runner 源头产出的结构化 failureSignal 准确识别为 quota
  const agyQuotaSig = FS.classifyAgyFailureChannel('error: RESOURCE_EXHAUSTED (code 429): quota');
  const rowBPos = L.buildRow(rec({ status: 'failed', verdict: 'fail', model: 'agy', route: 'agy', failureSignal: agyQuotaSig }), new L.LedgerIndex());
  assert(rowBPos.failureReason === 'quota' && rowBPos.failureCategory === 'quota' && rowBPos.failure === 'quota' && rowBPos.failureSource === 'agy-runner', 'agy-runner 源头结构化 quota 信号正常识别为 quota');

  // C: agy 先 429 已恢复、最终 error: tool crashed → agy-runner 产出 unknown，账本记 unknown，不误判 quota
  const agyRecoveredSig = FS.classifyAgyFailureChannel('error: RESOURCE_EXHAUSTED (code 429): rate limit retrying\nerror: tool crashed');
  assert(agyRecoveredSig.code === 'unknown', `回归 C 源头：先 429 后 tool crashed 产出 unknown（实际 ${agyRecoveredSig.code}）`);
  const logC = join(scratch, 'repro-c.log');
  writeFileSync(logC, [
    '[agent-fleet 5s] stderr: error: RESOURCE_EXHAUSTED (code 429): rate limit retrying',
    '[agent-fleet 12s] step 3 tool DONE',
    '[agent-fleet 18s] stderr: error: tool crashed',
  ].join('\n'));
  const recC = rec({ status: 'failed', verdict: 'fail', model: 'agy', route: 'agy', logPath: logC, failureSignal: agyRecoveredSig });
  const rowC = L.buildRow(recC, new L.LedgerIndex());
  assert(rowC.failureReason === 'unknown' && rowC.failureCategory === 'unknown' && rowC.failure === 'unknown', `回归 C：先 429 已恢复最终 tool crashed 不误判 quota（实际 reason=${rowC.failureReason} legacy=${rowC.failure}）`);

  // D: codex 进度行（及子进程 stderr）里有被测代码的 TypeError: / JSON.parse → 不判 program-bug，按实际验收/能力记
  const recD = rec({
    status: 'failed', verdict: 'partial', model: 'gpt-6.3-astra', route: 'gpt-6.3-astra',
    stderr: '[agent-fleet 12s] tool: TypeError: Cannot read properties of undefined\n[agent-fleet 15s] output: SyntaxError: Unexpected token in JSON.parse\n',
    brief: { verdict: 'partial', failureReport: { stderr: 'TypeError: app test failed in user code\nJSON.parse error in fixture' } },
  });
  const rowD = L.buildRow(recD, new L.LedgerIndex());
  assert(rowD.failureCategory === 'executor-capability' && rowD.failureReason === 'acceptance-gap', `回归 D：codex 进度行与被测 stderr 的 TypeError/JSON.parse 不误判 program-bug（实际 cat=${rowD.failureCategory} reason=${rowD.failureReason}）`);

  // 补充：结构化 failureReport.httpStatus / errorObject 参与分类；正常受阻不误判 refusal
  const httpRec = rec({ status: 'failed', verdict: 'fail', brief: { failureReport: { httpStatus: 402, errorObject: { code: 'credit_balance_exhausted' } } } });
  assert(L.buildRow(httpRec, new L.LedgerIndex()).failureCategory === 'quota', 'failureReport.httpStatus/errorObject 402 识别为 quota');
  const blockedAuthRec = rec({ status: 'failed', verdict: 'partial' });
  writeFileSync(blockedAuthRec.reportPath, '## 结论\n部分完成：我无法完成部署，需要外部提供目标环境。\n');
  assert(L.buildRow(blockedAuthRec, new L.LedgerIndex()).failureReason !== 'refusal', '「我无法完成…」受阻描述不误判为 refusal');

  // 21. v1 同名跨天不同报告不误并 + 同报告跨零点合并 + JS/Python 一致
  const legacyMergeLedger = join(scratch, 'legacy-merge.jsonl');
  const legacyRows = [
    // 同名跨天、不同报告（如 patrol-0120 11-17 vs 11-19）不应合并
    { v: 1, runId: 'p1', name: 'patrol-0120', date: '2026-11-17', startedAt: '2026-11-17T01:20:00.000Z', finishedAt: '2026-11-17T01:25:00.000Z', durationSec: 300, executor: 'astra', model: 'gpt-6.3-astra', status: 'done', verdict: 'ok', outcome: 'complete', report: '~/.agent-reports/2026-11-17/patrol-0120.md' },
    { v: 1, runId: 'p2', name: 'patrol-0120', date: '2026-11-19', startedAt: '2026-11-19T01:20:00.000Z', finishedAt: '2026-11-19T01:25:00.000Z', durationSec: 300, executor: 'astra', model: 'gpt-6.3-astra', status: 'failed', verdict: 'partial', outcome: 'partial', report: '~/.agent-reports/2026-11-19/patrol-0120.md' },
    // 同名跨零点、同报告应合并（如跨日续跑）
    { v: 1, runId: 'm1', name: 'midnight-job', date: '2026-11-18', startedAt: '2026-11-18T15:50:00.000Z', finishedAt: '2026-11-18T16:10:00.000Z', durationSec: 1200, executor: 'luna', model: 'gpt-6-luna', status: 'failed', verdict: 'partial', outcome: null, report: '~/.agent-reports/2026-11-18/midnight-job.md' },
    { v: 1, runId: 'm2', name: 'midnight-job', date: '2026-11-19', startedAt: '2026-11-19T00:10:00.000Z', finishedAt: '2026-11-19T00:20:00.000Z', durationSec: 600, executor: 'sol', model: 'gpt-6.1-sol', status: 'done', verdict: 'ok', outcome: 'complete', report: '~/.agent-reports/2026-11-18/midnight-job.md' },
  ];
  writeFileSync(legacyMergeLedger, legacyRows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const jsAgg = L.aggregateTasks(legacyRows);
  assert(jsAgg.tasks.length === 3, `JS aggregateTasks 不误并跨天不同报告、合并跨零点同报告（实际 ${jsAgg.tasks.length} 个任务）`);
  const pyAggOut = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '2026-11-01', '--json'], {
    encoding: 'utf8', env: { ...process.env, AGENT_FLEET_LEDGER: legacyMergeLedger },
  });
  assert(pyAggOut.status === 0, `legacy merge stats 退出 0 (${pyAggOut.stderr.trim()})`);
  const pyAgg = JSON.parse(pyAggOut.stdout);
  assert(pyAgg.summary.workTasks === 3 && pyAgg.summary.crossExecutorTasks === 1 && pyAgg.executors.luna.segments === 1 && pyAgg.executors.luna.complete === 0 && pyAgg.executors.luna.nonComplete === 1 && pyAgg.executors.sol.segments === 1 && pyAgg.executors.sol.complete === 1, `Python stats 与 JS 归并一致且 luna 交出前失败计入 luna (${JSON.stringify(pyAgg.summary)})`);

  // 22. fleet-go new 持久化 task_id、--for 继承 for_task_id、retry 复用 task_id、自动改名未完成继承 task_id、旧 brief relaunch 不随机拆单
  const fakeHome = join(scratch, 'home-taskid');
  mkdirSync(fakeHome, { recursive: true });
  const goRuns = join(scratch, 'go-runs');
  mkdirSync(goRuns, { recursive: true });
  const goEnv = { ...process.env, HOME: fakeHome, AGENT_FLEET_RUNS_DIR: goRuns, AGENT_FLEET_ORDER_FILE: orderStub, AGENT_FLEET_LEDGER: v2Ledger };
  const mkMaker = spawnSync(join(root, 'bin/fleet-go'), ['new', 'maker-x', '--write', scratch, '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--goal', '做活', '--task-id', 'task-custom-maker-x', '--no-launch', '--no-lint'], { encoding: 'utf8', env: goEnv, input: '' });
  assert(mkMaker.status === 0, `fleet-go new --task-id --no-launch 成功 (${mkMaker.stderr.trim()})`);
  const makerBriefPath = mkMaker.stdout.match(/已生成：(.+\.brief\.md)/)?.[1]?.trim();
  const makerMetaPath = makerBriefPath.replace(/\.md$/, '.json');
  const makerMeta = JSON.parse(readFileSync(makerMetaPath, 'utf8'));
  assert(makerMeta.task_id === 'task-custom-maker-x', 'fleet-go new 持久化显式 task_id');
  // retry 分支复用 retry['task_id']
  writeFileSync(makerMetaPath, JSON.stringify({ ...makerMeta, execution: 'failed' }) + '\n');
  const mkRetry = spawnSync(join(root, 'bin/fleet-go'), ['new', 'maker-x', '--write', scratch, '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--goal', '重派做活', '--no-launch', '--no-lint'], { encoding: 'utf8', env: goEnv, input: '' });
  assert(mkRetry.status === 0, `fleet-go new retry 成功 (${mkRetry.stderr.trim()})`);
  assert(JSON.parse(readFileSync(makerMetaPath, 'utf8')).task_id === 'task-custom-maker-x', 'fleet-go new retry 复用原 task_id 不拆单');
  // 自动改名（同名已结束）：未完成/handoff 继承原 task_id，已完成起新 task_id
  writeFileSync(join(goRuns, 'run-maker-x-fail.json'), JSON.stringify({ detach: true, runId: 'run-maker-x-fail', name: 'maker-x', status: 'failed', verdict: 'fail', startedAt: iso(-60_000), finishedAt: iso(-30_000), briefPath: makerBriefPath }));
  const mkAutoInherit = spawnSync(join(root, 'bin/fleet-go'), ['new', 'maker-x', '--write', scratch, '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--goal', '改派续做', '--no-launch', '--no-lint'], { encoding: 'utf8', env: goEnv, input: '' });
  assert(mkAutoInherit.status === 0, `未完成同名自动改名成功 (${mkAutoInherit.stderr.trim()})`);
  const autoBrief2 = mkAutoInherit.stdout.match(/已生成：(.+\.brief\.md)/)?.[1]?.trim();
  const autoMeta2 = JSON.parse(readFileSync(autoBrief2.replace(/\.md$/, '.json'), 'utf8'));
  assert(autoMeta2.name === 'maker-x-2' && autoMeta2.task_id === 'task-custom-maker-x', `未完成同名自动改名 ${autoMeta2.name} 继承原 task_id (${autoMeta2.task_id})`);
  writeFileSync(join(goRuns, 'run-maker-x-ok.json'), JSON.stringify({ detach: true, runId: 'run-maker-x-ok', name: 'maker-x', status: 'done', verdict: 'ok', pending: 'none', startedAt: iso(-10_000), finishedAt: iso(-5_000), briefPath: makerBriefPath }));
  const mkAutoFresh = spawnSync(join(root, 'bin/fleet-go'), ['new', 'maker-x', '--write', scratch, '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--goal', '全新任务', '--no-launch', '--no-lint'], { encoding: 'utf8', env: goEnv, input: '' });
  assert(mkAutoFresh.status === 0, `已完成同名自动改名成功 (${mkAutoFresh.stderr.trim()})`);
  const autoBrief3 = mkAutoFresh.stdout.match(/已生成：(.+\.brief\.md)/)?.[1]?.trim();
  const autoMeta3 = JSON.parse(readFileSync(autoBrief3.replace(/\.md$/, '.json'), 'utf8'));
  assert(autoMeta3.name === 'maker-x-3' && autoMeta3.task_id && autoMeta3.task_id !== 'task-custom-maker-x', `已完成同名自动改名 ${autoMeta3.name} 生成新 task_id`);
  // --for 记录 maker for_task_id
  const mkRev = spawnSync(join(root, 'bin/fleet-go'), ['new', 'rv-maker-x', '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--sol', '--review', '--for', 'maker-x', '--goal', '复核', '--no-launch', '--no-lint'], { encoding: 'utf8', env: goEnv, input: '' });
  assert(mkRev.status === 0, `fleet-go new --for --no-launch 成功 (${mkRev.stderr.trim()})`);
  const revBriefPath = mkRev.stdout.match(/已生成：(.+\.brief\.md)/)?.[1]?.trim();
  const revMeta = JSON.parse(readFileSync(revBriefPath.replace(/\.md$/, '.json'), 'utf8'));
  assert(revMeta.for === 'maker-x' && revMeta.for_task_id === 'task-custom-maker-x' && typeof revMeta.task_id === 'string' && revMeta.task_id !== makerMeta.task_id, 'fleet-go new --for 记录 maker for_task_id 且复核有独立 task_id');

  // 23. 前置四步状态（前置流程：缺 / 前置流程：全）由 fleet-go new → .brief.json → buildRow → ledger.jsonl → fleet-go stats 端到端透传
  const pfLedger = join(scratch, 'preflow.jsonl');
  const pfFullBody = '## 需求分析\n受益人：开发者；回报：100 倍。\n## 拆解\n步骤拆解。\n## 抽象\n根因：手工同步。\n## 许愿目标\n1. 耗时降到 1/100（先测基线）。\n';
  const pfOkGen = spawnSync(join(root, 'bin/fleet-go'), ['new', 'pf-ok-task', '--write', scratch, '--on', 'local', '--local-reason', 'test', '--to', 'gpt', '--goal', '齐全单', '--body', '-', '--no-launch'], { encoding: 'utf8', env: goEnv, input: pfFullBody });
  assert(pfOkGen.status === 0, `前置四步齐全单落盘成功 (${pfOkGen.stderr.trim()})`);
  const pfOkBrief = pfOkGen.stdout.match(/已生成：(.+\.brief\.md)/)?.[1]?.trim();
  const pfMissRow = L.buildRow(rec({ name: 'maker-x', briefPath: makerBriefPath }), new L.LedgerIndex());
  const pfOkRow = L.buildRow(rec({ name: 'pf-ok-task', briefPath: pfOkBrief }), new L.LedgerIndex());
  assert(pfMissRow.preflow === '前置流程：缺' && Array.isArray(pfMissRow.preflowMissing) && pfMissRow.preflowMissing.length === 4, `缺四段账本行记前置流程：缺 (${JSON.stringify(pfMissRow.preflow)})`);
  assert(pfOkRow.preflow === '前置流程：全' && Array.isArray(pfOkRow.preflowMissing) && pfOkRow.preflowMissing.length === 0, `四段齐全账本行记前置流程：全 (${JSON.stringify(pfOkRow.preflow)})`);
  L.appendRows([pfMissRow], pfLedger);
  appendFileSync(pfLedger, ' '.repeat(16 * 1024 * 1024) + '\n');
  L.appendRows([pfOkRow], pfLedger);
  const active = readFileSync(pfLedger, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  assert(active.length === 2 && active[0].runId === pfMissRow.runId && active[1].runId === pfOkRow.runId, '超过 16 MiB 后旧版仍能从原文件读到两条记录');
  mkdirSync(pfLedger + '.archive');
  writeFileSync(join(pfLedger + '.archive', 'old.jsonl'), JSON.stringify(pfMissRow) + '\n');
  writeFileSync(pfLedger, JSON.stringify(pfOkRow) + '\n');
  assert(L.readLedger(pfLedger).length === 2, '仍能合读已有旧卷和当前账本');
  const pfStatsTxt = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '14d'], { encoding: 'utf8', env: { ...goEnv, AGENT_FLEET_LEDGER: pfLedger } });
  assert(pfStatsTxt.status === 0 && /前置流程（已记录 2 单）：全 1 \/ 缺 1（达标率 50\.0%）/.test(pfStatsTxt.stdout), `stats 文本输出前置流程达标率 (${pfStatsTxt.stdout})`);
  const pfStatsJson = spawnSync(join(root, 'bin/fleet-go'), ['stats', '--since', '14d', '--json'], { encoding: 'utf8', env: { ...goEnv, AGENT_FLEET_LEDGER: pfLedger } });
  const pfParsed = JSON.parse(pfStatsJson.stdout);
  assert(pfParsed.summary.preflow.recorded === 2 && pfParsed.summary.preflow.ok === 1 && pfParsed.summary.preflow.missing === 1 && pfParsed.summary.preflow.completeRate === 0.5, `stats JSON 输出 preflow 统计 (${JSON.stringify(pfParsed.summary.preflow)})`);
  process.env.AGENT_FLEET_LEDGER = ledger;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
finish();
