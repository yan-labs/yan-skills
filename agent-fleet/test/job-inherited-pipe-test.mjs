import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
const root = mkdtempSync(join(tmpdir(), 'fleet-job-pipe-'));
const runs = join(root, 'runs'); mkdirSync(runs);
process.env.AGENT_FLEET_RUNS_DIR = runs;
const { startBackground } = await import('../src/yield.mjs');
// Under contention the descendant may be scheduled after the direct process
// exits. Observe the actual inherited-pipe output, not a fixed 200ms margin.
async function expectLog(path, pattern) {
  const deadline = Date.now() + 5000;
  let text;
  do {
    text = readFileSync(path, 'utf8');
    if (pattern.test(text)) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.match(text, pattern);
}
try {
  for (const code of [0, 7]) {
    const job = startBackground([process.execPath, '-e', `const {spawn}=require('child_process'); const p=spawn(process.execPath,['-e','setTimeout(()=>console.log("service alive"),1500)'],{stdio:['ignore','inherit','inherit']}); p.unref(); process.exit(${code})`], root);
    let result;
    for (let i=0; i<100; i++) {
      result = JSON.parse(readFileSync(join(runs, `${job.jobId}.job.json`)));
      if (result.status !== 'running') break;
      await delay(10);
    }
    assert.equal(result.status, code === 0 ? 'done' : 'failed');
    assert.equal(result.code, code);
    await expectLog(job.logPath, /service alive/);
  }
  for (const [script, expected, reason] of [
    ['process.exit(0)', 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'NOT READY\\n'.repeat(26)); setTimeout(() => process.exit(1), 80)", 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'READY'); setTimeout(() => process.exit(1), 80)", 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'READY'); setTimeout(() => { require('fs').writeSync(3, ' FAILED\\n'); process.exit(1) }, 80)", 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'x'.repeat(256) + 'READY\\n'); setTimeout(() => process.exit(1), 80)", 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'x'.repeat(300) + '\\nREADY\\n'); setTimeout(() => process.exit(0), 80)", 'done', 'ready-signal'],
    ["require('fs').writeSync(3, 'READ'); setTimeout(() => { require('fs').writeSync(3, 'Y\\n'); process.exit(0) }, 80)", 'done', 'ready-signal'],

    ["require('fs').writeSync(3, 'NOT READY\\n'); process.exit(0)", 'failed', 'exited-before-ready'],
    ["require('fs').writeSync(3, 'READY\\n'); process.exit(0)", 'done', 'ready-signal'],
    ["require('fs').writeSync(3, 'READY\\n'); setTimeout(() => console.log('service still alive'), 1200)", 'done', 'ready-signal'],
  ]) {
    const job = startBackground([process.execPath, '-e', script], root, { readyFd: true });
    let result;
    for (let i=0; i<100; i++) {
      result = JSON.parse(readFileSync(join(runs, `${job.jobId}.job.json`)));
      if (result.status !== 'running') break;
      await delay(10);
    }
    assert.equal(result.status, expected);
    assert.equal(result.exitReason, reason);
    if (expected === 'done') {
      assert.equal(result.code, null);
    }
    if (script.includes('service still alive')) {
      await expectLog(job.logPath, /service still alive/);
      assert.equal(JSON.parse(readFileSync(join(runs, `${job.jobId}.job.json`))).status, 'done');
    }
  }
  console.log('PASS: child exit finishes job while inherited output stays open');
} finally { rmSync(root, { recursive: true, force: true }); }
