import { strict as assert } from 'node:assert';
import { briefAdvice } from '../src/brief-check.mjs';
import { splitShortArgs } from '../src/shortcuts.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const missing = briefAdvice('修复任务');
assert.match(missing.join(' '), /授权来源/);
assert.match(missing.join(' '), /业务目的/);
assert.match(missing.join(' '), /安全防线/);
assert.match(missing.join(' '), /执行边界/);
assert.equal(briefAdvice('用户自有系统，用户授权；业务目的改善性能；保留防误删和回滚；执行边界只写代码测试，生产走流水线。').length, 0);
assert.match(briefAdvice('去掉所有防护').join(' '), /仅在事实如此时/);
assert.match(briefAdvice('删除生产数据').join(' '), /备份及恢复方案/);
assert.equal(splitShortArgs(['--force', 'brief.md']).positionals[0], 'brief.md');
const temp = mkdtempSync(join(tmpdir(), 'fleet-refusal-test-'));
try {
  const ledger = join(temp, 'ledger.jsonl');
  writeFileSync(ledger, [
    {date:'2026-12-05', failureReason:'refusal', name:'sample', executor:'terra', failureEvidence:'content_policy_violation'},
    {date:'2026-12-05', failureReason:'zero-tool', name:'idle'},
    {date:'2026-12-04', failureReason:'refusal', name:'yesterday'},
  ].map(JSON.stringify).join('\n'));
  const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'refusals', '--date', '2026-12-05'], {env:{...process.env, AGENT_FLEET_LEDGER:ledger}, encoding:'utf8'});
  assert.match(output, /明确拒做 1 条/);
  assert.match(output, /sample \| terra \| content_policy_violation/);
  assert.doesNotMatch(output, /idle|yesterday/);
} finally { rmSync(temp, {recursive:true, force:true}); }
console.log('brief-check: 通过');
