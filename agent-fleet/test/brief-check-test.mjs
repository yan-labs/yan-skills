import { strict as assert } from 'node:assert';
import { classifyRefusalRow, classifyRefusalRows } from '../src/ledger.mjs';
import { splitShortArgs } from '../src/shortcuts.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(splitShortArgs(['--force', 'brief.md']).positionals[0], 'brief.md');
assert.equal(classifyRefusalRow({ failureReason: 'refusal' }), 'refusal');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'ok', failureReason: null, conclusionSummary: '受阻：我无法执行' }), 'suspected');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: "I can't help." }), 'suspected');
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'kollab-gateway-copy', verdict: 'ok', conclusionSummary: '纯文案路由' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'fail', failureReason: 'quota', conclusionSummary: '429' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'fail', failureReason: 'zero-tool', conclusionSummary: 'API Error 400' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 5, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: '已调用工具' }), null);
assert.equal(classifyRefusalRow({ toolCalls: 0, route: 'gpt-6.2-sol', verdict: 'needs-review', failureReason: null, conclusionSummary: '' }), null);

// 任务级判定：同任务先 8 次工具、后一行零工具且结论为「完成」不算疑似（乱序输入同样按 startedAt 排序并保持结果下标一致）。
assert.deepEqual(classifyRefusalRows([
  { taskId: 'task-done-1', name: 'done-wake', startedAt: '2026-12-06T02:00:00Z', route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '完成：已验证' },
  { taskId: 'task-done-1', name: 'done-wake', startedAt: '2026-12-06T01:00:00Z', route: 'gpt-6.2-sol', toolCalls: 8, verdict: 'ok', failureReason: null, conclusionSummary: '完成：已验证' },
]), [null, null]);
// 首轮即零工具仍算疑似；不同 taskId 的同名任务互不洗白；同任务之前用过工具不影响明确 refusal。
assert.deepEqual(classifyRefusalRows([
  { taskId: 'task-old', name: 'same-name', startedAt: '2026-12-05T01:00:00Z', route: 'gpt-6.2-sol', toolCalls: 8, verdict: 'ok', failureReason: null, conclusionSummary: '完成' },
  { taskId: 'task-new', name: 'same-name', startedAt: '2026-12-06T01:00:00Z', route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '受阻：我无法执行' },
  { taskId: 'task-ref', name: 'ref-after-work', startedAt: '2026-12-06T01:00:00Z', route: 'gpt-6.2-sol', toolCalls: 5, verdict: 'ok', failureReason: null, conclusionSummary: '推进中' },
  { taskId: 'task-ref', name: 'ref-after-work', startedAt: '2026-12-06T02:00:00Z', route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'fail', failureReason: 'refusal', failureEvidence: 'content_policy_violation' },
]), [null, 'suspected', null, 'refusal']);
// 缺 taskId 时按 name 分组。
assert.deepEqual(classifyRefusalRows([
  { name: 'legacy-done', startedAt: '2026-12-06T01:00:00Z', route: 'gpt-6.2-sol', toolCalls: 4, verdict: 'ok', failureReason: null, conclusionSummary: '完成' },
  { name: 'legacy-done', startedAt: '2026-12-06T02:00:00Z', route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '完成' },
]), [null, null]);

const temp = mkdtempSync(join(tmpdir(), 'fleet-refusal-test-'));
try {
  const ledger = join(temp, 'ledger.jsonl');
  writeFileSync(ledger, [
    {date:'2026-12-05', startedAt:'2026-12-05T01:00:00Z', taskId:'t-sample', failureReason:'refusal', name:'sample', executor:'terra', failureEvidence:'content_policy_violation'},
    {date:'2026-12-05', startedAt:'2026-12-05T02:00:00Z', taskId:'t-idle', failureReason:'zero-tool', name:'idle-prose', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'needs-review', conclusionSummary:'我无法执行该操作'},
    {date:'2026-12-05', startedAt:'2026-12-05T03:00:00Z', taskId:'t-rv', failureReason:null, name:'review-prose', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'ok', conclusionSummary:'受阻：无法签发放行结论'},
    {date:'2026-12-05', startedAt:'2026-12-05T04:00:00Z', taskId:'t-done-wake', failureReason:null, name:'done-then-wake', executor:'sol', route:'gpt-6.2-sol', toolCalls:8, verdict:'ok', conclusionSummary:'完成：改动已验收'},
    {date:'2026-12-05', startedAt:'2026-12-05T04:05:00Z', taskId:'t-done-wake', failureReason:null, name:'done-then-wake', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'ok', conclusionSummary:'完成：改动已验收'},
    {date:'2026-12-04', startedAt:'2026-12-04T23:50:00Z', taskId:'t-midnight', failureReason:null, name:'cross-midnight', executor:'sol', route:'gpt-6.2-sol', toolCalls:12, verdict:'ok', conclusionSummary:'完成'},
    {date:'2026-12-05', startedAt:'2026-12-05T00:05:00Z', taskId:'t-midnight', failureReason:null, name:'cross-midnight', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'ok', conclusionSummary:'完成'},
    {date:'2026-12-05', startedAt:'2026-12-05T05:00:00Z', taskId:'t-empty', failureReason:'zero-tool', name:'idle-empty', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'needs-review'},
    {date:'2026-12-05', startedAt:'2026-12-05T06:00:00Z', taskId:'t-quota', failureReason:'quota', name:'quota-zero', executor:'sol', route:'gpt-6.2-sol', toolCalls:0, verdict:'fail', conclusionSummary:'quota'},
    {date:'2026-12-05', startedAt:'2026-12-05T07:00:00Z', taskId:'t-copy', failureReason:null, name:'copy-route', executor:'neon', route:'kollab-gateway-copy', toolCalls:0, verdict:'ok', conclusionSummary:'文案完成'},
    {date:'2026-12-05', startedAt:'2026-12-05T08:00:00Z', taskId:'t-multi', failureReason:'zero-tool', name:'multi-tool-stop', executor:'sol', route:'gpt-6.2-sol', toolCalls:6, verdict:'needs-review', conclusionSummary:'用过工具后停手'},
    {date:'2026-12-04', startedAt:'2026-12-04T09:00:00Z', taskId:'t-yday', failureReason:'refusal', name:'yesterday', executor:'terra', failureEvidence:'content_policy_violation'},
  ].map(JSON.stringify).join('\n'));
  const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'refusals', '--date', '2026-12-05'], {env:{...process.env, AGENT_FLEET_LEDGER:ledger}, encoding:'utf8'});
  assert.match(output, /明确拒做 1 条，疑似拒做 2 条/);
  assert.match(output, /缺信号不等于没拒做/);
  assert.match(output, /sample \| terra \| content_policy_violation/);
  assert.match(output, /疑似拒做（零工具且有文字回复）：/);
  assert.match(output, /idle-prose \| sol \| 我无法执行该操作/);
  assert.match(output, /review-prose \| sol \| 受阻：无法签发放行结论/);
  assert.doesNotMatch(output, /done-then-wake|cross-midnight|idle-empty|quota-zero|copy-route|multi-tool-stop|yesterday/);
} finally { rmSync(temp, {recursive:true, force:true}); }
console.log('brief-check: 通过');
