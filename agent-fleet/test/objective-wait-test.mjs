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
