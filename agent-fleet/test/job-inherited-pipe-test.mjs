import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
const root = mkdtempSync(join(tmpdir(), 'fleet-job-pipe-'));
const runs = join(root, 'runs'); mkdirSync(runs);
process.env.AGENT_FLEET_RUNS_DIR = runs;
const { startBackground } = await import('../src/yield.mjs');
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
    await delay(1700);
    assert.match(readFileSync(job.logPath, 'utf8'), /service alive/);
  }
  console.log('PASS: child exit finishes job while inherited output stays open');
} finally { rmSync(root, { recursive: true, force: true }); }
