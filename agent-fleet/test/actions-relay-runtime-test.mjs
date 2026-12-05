import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localCondition } from '../src/yield.mjs';

const cwd = mkdtempSync(join(tmpdir(), 'actions-relay-'));
process.env.AGENT_FLEET_RUNS_DIR = cwd;
process.env.PATH = cwd + ':' + process.env.PATH;
const sha = n => n.toString(16).padStart(40, '0');
const condition = 'gh-run:https://github.com/team/app/actions/runs/1@' + sha(1);
const run = (id, conclusion) => ({
  id, conclusion, head_sha: sha(id), status: 'completed', event: 'pull_request',
  workflow_id: 8, pull_requests: [{ number: 7 }], head_repository: { id: 9 }
});
writeFileSync(join(cwd, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const routes = JSON.parse(fs.readFileSync('routes.json'));
const route = process.argv.at(-1);
if (!Object.hasOwn(routes, route)) process.exit(1);
console.log(JSON.stringify(routes[route]));
`, {mode: 0o700});
let now = Date.now(), entry = { at: now };
const originalNow = Date.now;
Date.now = () => now;
function probe(id, records) {
  now += 121000;
  writeFileSync(join(cwd, 'routes.json'), JSON.stringify(records));
  return localCondition(condition, { id, entry, cwd });
}
function routes(id, next, conclusion = 'cancelled') {
  const prefix = 'repos/team/app/';
  return {
    [prefix+'actions/runs/'+id]: run(id, conclusion),
    [prefix+'pulls/7']: { state:'open', number:7, head:{ sha:sha(next), repo:{ id:9 } } },
    [prefix+'actions/workflows/8/runs?event=pull_request&head_sha='+sha(next)+'&per_page=100']:
      { workflow_runs: [run(next, 'success')] }
  };
}
try {
  for (const id of [1,2,3]) {
    assert.equal(await probe('relay', routes(id, id+1)), null);
  }
  writeFileSync(join(cwd, 'relay.wake.json'), JSON.stringify({
    condition, at: now, status:'failed', sha:sha(1), runId:1
  }));
  const result = await probe('relay', routes(4,4,'success'));
  assert.equal(result.status, 'done');
  assert.equal(result.sha, sha(4));
  assert.equal(result.originalSha, sha(1));
  assert.equal(await probe('manual', routes(1,1)), null);
  assert.equal((await probe('manual', routes(1,1))).conclusion, 'cancelled');
  // A new wait after a GitHub rerun must read the run again.
  entry = { at: ++now };
  assert.equal((await probe('manual', routes(1,1,'success'))).status, 'done');
} finally {
  Date.now = originalNow;
  rmSync(cwd, { recursive:true, force:true });
}
