import assert from 'node:assert/strict';
import { renewObjectiveWait } from '../src/yield.mjs';

for (const until of ['job:long-build', 'gh-run:https://github.com/team/repo/actions/runs/42@' + 'a'.repeat(40)]) {
  const entry = { until, at: 0, timeoutMs: 100 };
  assert.equal(renewObjectiveWait(entry, 99), false);
  for (const now of [100, 201, 302]) {
    assert.equal(renewObjectiveWait(entry, now), true);
    assert.equal(entry.deadlineAt, now + 100);
  }
}
assert.equal(renewObjectiveWait({ until: 'reply', at: 0, timeoutMs: 100 }, 101), false);

import { replacementRun } from '../src/actions-relay.mjs';
const run = id => ({ id, event: 'pull_request', workflow_id: 9, pull_requests: [{ number: 3 }],
  head_sha: String(id), head_repository: { id: 80 } });
const pr = id => ({ number: 3, state: 'open', head: { sha: String(id), repo: { id: 80 } } });
let current = run(1);
for (const id of [2, 3, 4]) {
  const next = run(id);
  assert.equal(replacementRun(current, pr(id), [next]), next);
  current = next;
}
assert.equal(replacementRun(current, pr(5), []), null);
assert.equal(replacementRun(current, pr(5), [{ ...run(5), workflow_id: 10 }]), null);
assert.equal(replacementRun(current, pr(5), [{ ...run(5), pull_requests: [{ number: 4 }] }]), null);
