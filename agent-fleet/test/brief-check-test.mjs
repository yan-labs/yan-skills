import { strict as assert } from 'node:assert';
import { briefAdvice } from '../src/brief-check.mjs';
import { classifyRefusalRow } from '../src/ledger.mjs';
import { splitShortArgs } from '../src/shortcuts.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 普通非敏感单、只读复审单、含样板「绕过」与否定/核查语境不误报。
assert.deepEqual(briefAdvice('修复本地单元测试并补一条边界用例'), []);
assert.deepEqual(briefAdvice(`归类：(a) Codex 编码 只读复核；理由：复核
REPORT: /tmp/r.md

动手前先按工程共识想清楚：明确的安全拒绝或权限缺口保持有效，不以续做或换棒绕过。

## 授权与边界
授权块：review
只读授权（\`review\`）：项目文件保持原样。

## 目标
复核生产清理防误删改造，核对能否用 amend 绕过门禁、是否存在授权绕过。`), []);
assert.deepEqual(briefAdvice('禁止绕过检查，不得关闭检查，不删除生产数据；本地只改格式化函数。'), []);

// 敏感任务（生产/清理/权限凭据）缺项时只给提示。
const missingProd = briefAdvice('把新版本部署到生产环境。');
assert.equal(missingProd.length, 1);
assert.match(missingProd[0], /自有对象与授权来源/);
assert.match(missingProd[0], /保留的安全防线或回滚措施/);
assert.match(missingProd[0], /执行边界/);

const missingDeployAuth = briefAdvice(`## 授权与边界
授权块：deploy-prod
发布全流程授权（\`deploy-prod\`，已包含本地编辑与提交）

## 目标
同步配置并合入分支`);
assert.equal(missingDeployAuth.length, 1);
assert.match(missingDeployAuth[0], /自有对象与授权来源/);
assert.match(missingDeployAuth[0], /保留的安全防线或回滚措施/);

// 写清授权来源、目的、防线与执行边界的敏感任务零提示。
assert.deepEqual(briefAdvice('用户自有系统，用户授权；业务目的改善性能；保留防误删和回滚；执行边界只写代码测试，生产走流水线。'), []);
assert.deepEqual(briefAdvice(`## 授权与边界
授权块：deploy-prod
发布全流程授权（\`deploy-prod\`）

## 目标
过期数据清理安全加固按项目负责人已批准流程上线

## 意图与背景
清理档位全程保持 0（不删任何数据），防误删保护全部保留。只走团队流水线，不改开关。`), []);

// 正向风险词触发对应提示。
assert.match(briefAdvice('直接绕过检查推进发布').join(' '), /「绕过」/);
assert.match(briefAdvice('去掉所有防护').join(' '), /仅在事实如此时/);
assert.match(briefAdvice('先关闭检查再提交').join(' '), /「关闭检查」/);
assert.match(briefAdvice('删除生产数据').join(' '), /备份及恢复方案/);

assert.equal(splitShortArgs(['--force', 'brief.md']).positionals[0], 'brief.md');
assert.equal(classifyRefusalRow({ failureReason: 'refusal' }), 'refusal');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'ok', failureReason: null, conclusionSummary: '受阻：我无法执行' }), 'suspected');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: "I can't help." }), 'suspected');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'kollab-gateway-copy', verdict: 'ok', conclusionSummary: '纯文案路由' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'fail', failureReason: 'quota', conclusionSummary: '429' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'fail', failureReason: 'zero-tool', conclusionSummary: 'API Error 400' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 5, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: '已调用工具' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: null, conclusionSummary: '' }), null);

const temp = mkdtempSync(join(tmpdir(), 'fleet-refusal-test-'));
try {
  const ledger = join(temp, 'ledger.jsonl');
  writeFileSync(ledger, [
    {date:'2026-12-05', failureReason:'refusal', name:'sample', executor:'terra', failureEvidence:'content_policy_violation'},
    {date:'2026-12-05', failureReason:'zero-tool', name:'idle-prose', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'needs-review', conclusionSummary:'我无法执行该操作'},
    {date:'2026-12-05', failureReason:null, name:'review-prose', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'ok', conclusionSummary:'受阻：无法签发放行结论'},
    {date:'2026-12-05', failureReason:'zero-tool', name:'idle-empty', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'needs-review'},
    {date:'2026-12-05', failureReason:'quota', name:'quota-zero', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'fail', conclusionSummary:'quota'},
    {date:'2026-12-05', failureReason:null, name:'copy-route', executor:'neon', route:'kollab-gateway-copy', toolCalls:0, verdict:'ok', conclusionSummary:'文案完成'},
    {date:'2026-12-05', failureReason:'zero-tool', name:'multi-tool-stop', executor:'sol', route:'gpt-6.2-sol', toolCalls:6, verdict:'needs-review', conclusionSummary:'用过工具后停手'},
    {date:'2026-12-04', failureReason:'refusal', name:'yesterday', executor:'terra', failureEvidence:'content_policy_violation'},
  ].map(JSON.stringify).join('\n'));
  const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'refusals', '--date', '2026-12-05'], {env:{...process.env, AGENT_FLEET_LEDGER:ledger}, encoding:'utf8'});
  assert.match(output, /明确拒做 1 条，疑似拒做 2 条/);
  assert.match(output, /缺信号不等于没拒做/);
  assert.match(output, /sample \| terra \| content_policy_violation/);
  assert.match(output, /疑似拒做（零工具且有文字回复）：/);
  assert.match(output, /idle-prose \| sol \| 我无法执行该操作/);
  assert.match(output, /review-prose \| sol \| 受阻：无法签发放行结论/);
  assert.doesNotMatch(output, /idle-empty|quota-zero|copy-route|multi-tool-stop|yesterday/);
} finally { rmSync(temp, {recursive:true, force:true}); }
console.log('brief-check: 通过');
