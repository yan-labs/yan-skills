import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { missingFields, withCloseout } from '../src/report-closeout.mjs';

const done = '## 结论\n完成。\n## 实际执行\n修复入口\n未覆盖：线上\n偏差：无\n无需用户决定。';
assert.deepEqual(missingFields(done), []);
assert.deepEqual(missingFields(done.replace('偏差：无', '')), ['意外发现']);
assert.equal(missingFields('成没成：\n动了什么：\n没做什么：\n意外发现：\n要谁决定：').length, 5);
const dir = mkdtempSync(join(tmpdir(), 'closeout-'));
try {
  for (const mode of ['fixed', 'unchanged', 'error', 'complete', 'blocked']) {
    const reportPath = join(dir, mode);
    const receipt = { ok: true, sessionId: 'same', result: '已交单', resultPath: reportPath + '.result' };
    if (mode === 'blocked') receipt.yield = { type: 'blocked' };
    let calls = 0;
    const run = withCloseout(async options => {
      if (++calls === 1) {
        writeFileSync(reportPath, mode === 'complete' ? done : '完成。');
        return receipt;
      }
      assert.equal(options.resume, 'same');
      assert.equal(options.noContinue, true);
      assert.match(options.prompt, /只补报告.*禁止重做/);
      if (mode === 'error') throw new Error('fixture');
      if (mode === 'fixed') writeFileSync(reportPath, done);
      return { ok: true };
    });
    assert.equal(await run({ reportPath }), receipt);
    assert.equal(calls, ['complete', 'blocked'].includes(mode) ? 1 : 2);
    const text = readFileSync(reportPath, 'utf8');
    if (mode === 'fixed') assert.equal(text, done);
    if (mode === 'unchanged' || mode === 'error') assert.match(text, /交单报告仍缺：动了什么、没做什么、意外发现、要谁决定/);
  }
} finally { rmSync(dir, { recursive: true }); }
