import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('PageSpeed consumes OpenCLI 2 session and eval envelopes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'psi-core-'));
  const stub = path.join(dir, 'opencli'); const log = path.join(dir, 'calls');
  const script = fileURLToPath(new URL('../scripts/pagespeed.mjs', import.meta.url));
  const fake = `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a)+'\\n');
if (a[0] !== 'browser' || !a.includes('--session') || a[a.indexOf('--session')+1] !== 'psi-test') process.exit(3);
const lhr = JSON.stringify({categories:{performance:{score:0.9,auditRefs:[]}},audits:{}});
let data = null;
if (a.includes('eval')) { const js = a[a.indexOf('eval')+1];
 if (js.includes('gauges:o.filter')) data = JSON.stringify({visibility:'visible',elements:1000,gauges:1,head:'ready'});
 else if (js.startsWith('typeof window.')) data = 'object';
 else if (js.includes('__psiLhrStr=JSON.stringify')) data = lhr.length;
 else if (js === 'window.__psiLhrStr') data = lhr;
 else data = 'ok';
}
if (a.includes('screenshot')) fs.writeFileSync(a[a.indexOf('screenshot')+1], 'stub');
console.log(JSON.stringify({ok:true,data}));`;
  writeFileSync(stub, fake, {mode:0o755});
  try {
    const out = path.join(dir, 'out');
    const run = spawnSync(process.execPath, [script,'collect','https://example.com/','--strategy','mobile','--session','psi-test','--budget','10','--out',out,'--sleep','0'], {cwd:dir,encoding:'utf8',env:{...process.env,PAGESPEED_OPENCLI:stub,FAKE_LOG:log},timeout:30000});
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(readFileSync(path.join(out,'results.json'),'utf8'));
    assert.equal(result[0].stopReason, 'ready');
    assert.equal(result[0].lhrSource, 'window-global');
    assert.equal(result[0].summary.scores.performance, 0.9);
    const calls = readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(calls.every(a => a.includes('--session')));
    assert.ok(calls.some(a => a.includes('close')));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
