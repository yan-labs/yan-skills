#!/usr/bin/env node
// verdict / 控制 token / 简报生成的纯函数单测。不起 SDK、不发网。

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { createAsserter } from './assert-helper.mjs';
import { computeVerdict, hasControlTokens, looksLikeSkillIntro, isEmptyResult } from '../src/verdict.mjs';
import {
  buildBrief,
  previewLines,
  resultPathFromLog,
  snapshotGit,
  inspectGit,
  formatBriefJson,
  formatBriefHuman,
  maybeJudge,
  DEFAULT_BRIEF_LINES,
} from '../src/brief.mjs';

const { assert, finish } = createAsserter('verdict/brief 单测');

assert(hasControlTokens('<|tool_calls_section_begin|> foo'), '检测 <|tool_calls_section_begin|>');
assert(hasControlTokens('x <|tool_call_begin|> y'), '检测 <|tool_call_begin|>');
assert(hasControlTokens('<minimax:tool_call>'), '检测 <minimax:tool_call>');
assert(hasControlTokens('prefix <tool_call> suffix'), '检测 <tool_call>');
assert(!hasControlTokens('正常完成,写了 hello.txt'), '正常文本不含控制 token');

assert(looksLikeSkillIntro('## 核心命令\nrun --model'), '检测 ## 核心命令');
assert(looksLikeSkillIntro('什么时候用 / 什么时候不用'), '检测 什么时候用');
assert(looksLikeSkillIntro('本 Skill 用于派发任务'), '检测 本 Skill');
assert(!looksLikeSkillIntro('已创建 hello.txt 并提交'), '任务结果不像介绍');
assert(isEmptyResult('') && isEmptyResult('  \n') && isEmptyResult(null), '空结果判定');

assert(
  computeVerdict({ ok: true, result: 'done', subtype: 'success' }).verdict === 'ok',
  '成功且有回复 → ok',
);
assert(
  computeVerdict({ ok: false, result: 'x <|tool_call_begin|> y', subtype: 'success' }).verdict === 'fail',
  '控制 token → fail(即使其它字段看起来成功)',
);
assert(
  computeVerdict({ ok: true, result: '', subtype: 'success' }).verdict === 'fail',
  '空结果 → fail',
);
assert(
  computeVerdict({ ok: false, error: 'SDK 挂了' }).verdict === 'fail',
  '报错 → fail',
);
assert(
  computeVerdict({ ok: false, stopped: true, result: '进度' }).verdict === 'stopped',
  'stop 中断 → stopped',
);
assert(
  computeVerdict({
    ok: false,
    subtype: 'error_max_turns',
    result: '还在写',
    hasNewCommits: true,
  }).verdict === 'partial' &&
    computeVerdict({
      ok: false,
      subtype: 'error_max_turns',
      result: '还在写',
      hasNewCommits: true,
    }).note === '可能已完成',
  '撞 max-turns 但已有提交 → partial + 可能已完成',
);
assert(
  computeVerdict({
    ok: false,
    subtype: 'error_max_turns',
    result: '还在写',
    hasUncommittedChanges: true,
  }).verdict === 'partial',
  '撞 max-turns 但有未提交改动 → partial',
);
assert(
  computeVerdict({
    ok: true,
    result: '没改文件',
    expectChanges: true,
    hasNewCommits: false,
    hasUncommittedChanges: false,
  }).verdict === 'suspect',
  '期望改动却零改动 → suspect',
);
assert(
  computeVerdict({
    ok: true,
    result: '## 核心命令\n什么时候用',
  }).verdict === 'suspect',
  '疑似复述介绍 → suspect',
);
assert(
  computeVerdict({
    ok: true,
    result: '已完成',
    judgeConfidence: 0.4,
  }).verdict === 'needs-review',
  'JEV 置信度 < 0.55 → needs-review',
);
assert(
  computeVerdict({
    ok: true,
    result: '已完成',
    judgeConfidence: 0.9,
  }).verdict === 'ok',
  'JEV 置信度 ≥ 0.55 保持 ok',
);

assert(resultPathFromLog('/tmp/runs/2026-01-01-mock.log') === '/tmp/runs/2026-01-01-mock.result.md', '日志同源 result 路径');
assert(previewLines('a\nb\nc\nd', 3).join(',') === 'a,b,c', 'preview 默认截前 N 行');
assert(previewLines('a\nb', 3).length === 2, '不足 N 行就全要');
assert(DEFAULT_BRIEF_LINES === 3, '默认 brief-lines 为 3');

const brief = buildBrief(
  {
    ok: true,
    model: 'mock',
    result: 'line1\nline2\nline3\nline4',
    durationMs: 12,
    totalCostUsd: 0.001,
    numTurns: 2,
    resultPath: '/tmp/x.result.md',
    logPath: '/tmp/x.log',
    newCommits: ['abc1234'],
    hasUncommittedChanges: false,
    subtype: 'success',
  },
  { briefLines: 3 },
);
assert(brief.verdict === 'ok', 'buildBrief 成功任务 verdict=ok');
assert(brief.preview.length === 3 && brief.preview[0] === 'line1', 'buildBrief 截前 3 行');
assert(brief.hasControlTokens === false, 'buildBrief 无控制 token');
assert(brief.newCommits[0] === 'abc1234', 'buildBrief 带上提交 hash');
assert(brief.resultPath.endsWith('.result.md'), 'buildBrief 含结果文件路径');

const jsonOut = formatBriefJson(brief);
let parsedBrief = null;
try {
  parsedBrief = JSON.parse(jsonOut);
} catch {
  parsedBrief = null;
}
assert(parsedBrief?.verdict === 'ok' && Array.isArray(parsedBrief?.preview), '--json 简报是单个合法 JSON 对象');

const human = formatBriefHuman(brief);
assert(human.includes('verdict: ok'), '人类简报含 verdict');
assert(human.split('\n').filter(Boolean).length <= 15, '人类简报不超过 15 行');

const dirty = buildBrief({
  ok: true,
  result: 'ok',
  expectChanges: undefined,
  hasUncommittedChanges: true,
  newCommits: [],
});
assert(dirty.hasUncommittedChanges === true, '简报反映未提交改动');

const ctrlBrief = buildBrief({ ok: true, result: 'hello <tool_call> x' });
assert(ctrlBrief.verdict === 'fail' && ctrlBrief.hasControlTokens === true, '简报标记控制 token 且 verdict=fail');

const dir = mkdtempSync(join(tmpdir(), 'agent-fleet-git-'));
try {
  const notRepo = snapshotGit(dir);
  assert(notRepo.isRepo === false, '非 git 目录 snapshot.isRepo=false');
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const empty = snapshotGit(dir);
  assert(empty.isRepo === true, 'git init 后是仓库');
  writeFileSync(join(dir, 'hello.txt'), 'hi\n');
  execFileSync('git', ['add', 'hello.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'test'], {
    cwd: dir,
    stdio: 'ignore',
  });
  const after = inspectGit(dir, empty);
  assert(after.newCommits.length >= 1, '运行期间新提交被列出');
  assert(after.hasUncommittedChanges === false, '干净工作树 dirty=false');
  writeFileSync(join(dir, 'hello.txt'), 'changed\n');
  const dirtyGit = inspectGit(dir, { isRepo: true, head: after.newCommits[0] ? undefined : null });
  assert(dirtyGit.hasUncommittedChanges === true, '有未提交改动 dirty=true');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

{
  const saved = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  const skipped = await maybeJudge({ prompt: 'x', result: 'y' }, { jev: { protocol: 'typesafe-systemone' } });
  assert(typeof skipped.skipped === 'string' && skipped.skipped.includes('TYPESAFE_API_KEY'), '--judge 无 key 时跳过并注明');
  if (saved !== undefined) process.env.TYPESAFE_API_KEY = saved;
}


const { acceptanceResult, outcomeFor, conclusionLine, reviewConclusion } = await import('../src/verdict.mjs');
const named = '## 验收\nV1 核验｜owner：本单\n## 授权覆盖\n回滚条件：异常时回原版本';
for (const [status, verdict, pending] of [
  ['已过', 'ok', 'none'], ['未过', 'partial', 'none'], ['等外部', 'needs-review', 'external'],
  ['待下游', 'needs-review', 'downstream'], ['已回滚', 'ok', 'rolled-back'], ['不适用', 'ok', 'none'],
]) {
  const result = acceptanceResult(named, `## 结论\nV1｜${status}｜证据\n## 偏差\n无`);
  if (result.verdict !== verdict || result.pending !== pending) throw new Error(`wrong acceptance status: ${status}`);
}
if (acceptanceResult(named.split('## 授权')[0], '## 结论\nV1｜已回滚｜无授权').verdict !== 'needs-review') throw new Error('rollback needs a brief exit');
if (acceptanceResult('## 验收\n旧验收', '## 结论\n部分完成') !== null) throw new Error('legacy brief must fall through');
if (outcomeFor('ok', 'external') !== 'external') throw new Error('external outcome');

for (const report of ['V1｜等外部｜等待', 'V1｜已过｜无', 'V1｜已过｜\nV2｜等外部｜服务', 'V2｜等外部｜等待']) {
  if (acceptanceResult(named + '\nV2 外部｜owner：外部：服务', '## 结论\n' + report, { external: true }).verdict === 'ok') throw new Error('owned acceptance must have evidence: ' + report);
}
for (const evidence of ['无', '暂无。', '（没有）', 'N/A', 'none', '-', '略', '同上', '待补', '。']) {
  if (acceptanceResult(named, `## 结论\nV1｜已过｜${evidence}`).verdict !== 'needs-review') throw new Error(`empty evidence: ${evidence}`);
}
if (acceptanceResult(named, '## 结论\nV1｜已过（目标分支偏差）｜无需额外证据：已核对提交').verdict !== 'ok') throw new Error('deviation and substantive evidence');
const review = acceptanceResult('归类：只读复核\n' + named, '## 结论\nV1｜未过｜发现必修项\nLEDGER: blockers=1 verdict=fail');
if (acceptanceResult('归类：只读复核\n' + named, '## 结论\n不可放行，必修项如下\nV1｜未过｜发现必修项').verdict !== 'ok') throw new Error('review without ledger');
if (review.verdict !== 'ok' || review.unmet.length) throw new Error('completed review');
const four = '## 验收\n' + Array.from({length: 4}, (_, i) => `V${i + 1} 核验｜owner：本单`).join('\n');
const failed = Array.from({length: 4}, (_, i) => `V${i + 1}｜未过｜未验证`).join('\n');
const staleReport = `## 结论\n巡检换班，快照在 previous.checkpoint.md\n${failed}`;
const inherited = acceptanceResult(four, staleReport, null, staleReport);
if (inherited.verdict !== 'partial' || inherited.pending !== 'none' || inherited.unmet.length !== 4 || inherited.counts.failed !== 4) throw new Error('stale handoff must not bypass failed acceptance');
const quoted = acceptanceResult(four, staleReport.replace('## 结论\n', '## 结论\n未完成：旧标记仅供引用\n').replace('previous.checkpoint.md', 'previous.checkpoint.md（原报告标记）'), null, staleReport);
if (quoted.pending !== 'none' || quoted.verdict !== 'partial') throw new Error('a quoted old marker after the first conclusion line is not a handoff');
const rewritten = acceptanceResult(four, staleReport + '\n## 偏差\n更新文字', null, staleReport);
if (rewritten.pending !== 'none' || rewritten.verdict !== 'partial') throw new Error('rewriting other sections does not refresh handoff');
const freshHandoff = acceptanceResult(four, staleReport.replace('previous.', 'current.'), null, staleReport);
if (freshHandoff.pending !== 'handoff' || freshHandoff.verdict !== 'partial' || outcomeFor(freshHandoff.verdict, freshHandoff.pending) !== 'handoff') throw new Error('current handoff preserves handoff but all-failed is not ok');
const explicitHandoff = acceptanceResult(four, staleReport, {type:'handoff'}, staleReport);
if (explicitHandoff.pending !== 'handoff' || explicitHandoff.verdict !== 'partial') throw new Error('explicit current handoff remains valid');
if (acceptanceResult(named, '## 结论\nV1｜已过｜证据\n## 未完成\n受阻：输入｜账单｜已查｜账单负责人提供').verdict !== 'needs-review') throw new Error('虚构负责人须复核');
if (acceptanceResult(named + '\n受阻行格式：受阻：类型｜缺什么｜找过哪里｜派单方需做什么。验收 owner 只写本单。', '## 结论\nV1｜已过｜证据').verdict !== 'ok') throw new Error('格式说明不应被当作受阻行');
if (acceptanceResult('## 验收\nV1 测试｜owner：派单方', '## 结论\nV1｜等外部｜等待派单方').pending !== 'external') throw new Error('派单方 owner');
if (acceptanceResult('归类：只读复核\n' + named, '## 结论与判断\n无必修项，可放行。').verdict !== 'ok') throw new Error('自然语言无必修复核应直接通过，不依赖 LEDGER 尾注');
if (acceptanceResult('归类：只读复核\n' + named, '## 结论\n需裁定，修完后可放行').verdict === 'ok') throw new Error('句中「可放行」不算复核结论');
{
  const dir = mkdtempSync(join(tmpdir(), 'status-line-'));
  try {
    for (const [line, expected] of [['完成，链接已修', 'ok'], ['部分完成：还差回读', 'partial'], ['受阻：缺授权', 'partial'], ['需裁定：方案有硬伤', 'partial'], ['失败：构建报错', 'fail']]) {
      writeFileSync(join(dir, 'r.md'), `# 报告\n## 结论\n${line}\n## 其他\n完成`);
      const got = buildBrief({ ok: true, model: 'agy', result: '已写报告', reportPath: join(dir, 'r.md'), cwd: dir, prompt: '## 目标\n测试' }).verdict;
      assert(got === expected, `结论首行「${line}」判为 ${expected}（实际 ${got}）`);
    }
    // F3：无「## 结论」时跳过 # 标题行，标题含「失败/未完成」不得误判
    assert(conclusionLine('# 失败排查报告\n\n服务正常') === '服务正常', '无结论节时跳过 # 标题行');
    assert(conclusionLine('# 未完成排查清单\n## 背景\n') === '', '只有标题行时返回空串');
    for (const content of ['# 失败原因排查\n\n已修复并验证', '# 未完成清单\n']) {
      writeFileSync(join(dir, 'no-sec.md'), content);
      const got = buildBrief({ ok: true, model: 'agy', result: '已写报告', reportPath: join(dir, 'no-sec.md'), cwd: dir, prompt: '## 目标\n测试' }).verdict;
      assert(got === 'ok', `标题含失败/未完成但不含结论节不应误判（实际 ${got}）`);
    }
    // F3：兼容「结论：可放行」「**结论**：可合并」「可合并」「有必修」写法
    assert(JSON.stringify(reviewConclusion('## 结论\n结论：可放行，无必修')) === '{"blockers":0,"verdict":"pass"}', '支持「结论：可放行」');
    assert(JSON.stringify(reviewConclusion('## 结论\n**结论**：可合并，检查全过')) === '{"blockers":0,"verdict":"pass"}', '支持「**结论**：可合并」');
    assert(JSON.stringify(reviewConclusion('## 结论\n可合并')) === '{"blockers":0,"verdict":"pass"}', '支持「可合并」');
    assert(JSON.stringify(reviewConclusion('## 结论\n有必修 2 项，见下')) === '{"blockers":2,"verdict":"fail"}', '支持「有必修 2 项」');
    assert(JSON.stringify(reviewConclusion('## 结论\n结论：有必修，请先补测试')) === '{"blockers":1,"verdict":"fail"}', '支持「结论：有必修」');
    assert(JSON.stringify(reviewConclusion('## 结论\n不可合并，3 项必修')) === '{"blockers":3,"verdict":"fail"}', '支持「不可合并」');
    assert(reviewConclusion('## 结论\n需裁定：修完后可合并') === null, '句中「可合并」不算通过');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
finish();
