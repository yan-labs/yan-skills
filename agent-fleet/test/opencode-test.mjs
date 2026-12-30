import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capKeyOfModel, executorCap, executorCapBusy, EXECUTOR_SPECIALTIES } from '../src/executor-caps.mjs';
import { checkOpenCodeExpiry, OPENCODE_MODEL } from '../src/opencode-runner.mjs';
import { rescueScope } from '../src/rescue.mjs';

test('OpenCode 截止时间不可覆盖', () => {
  assert.doesNotThrow(() => checkOpenCodeExpiry(Date.parse('2027-01-02T03:44:59Z')));
  assert.throws(() => checkOpenCodeExpiry(Date.parse('2027-01-02T03:45:00Z')), /到期停用/);
});
test('OpenCode 独占执行且不参与自动选择', () => {
  assert.equal(capKeyOfModel(OPENCODE_MODEL), 'opencode');
  const cap = executorCap('opencode', { FLEET_OPENCODE_MAX_INFLIGHT: '1' });
  assert.equal(cap.maxParallel, 1);
  assert.equal(cap.overflowReroute, false);
  assert.equal(cap.candidate, null);
  assert.equal(executorCapBusy({ runId: 'second', model: OPENCODE_MODEL }, [{ runId: 'first', model: OPENCODE_MODEL, state: 'running' }]), true);
  assert.equal(executorCapBusy({ runId: 'second', model: OPENCODE_MODEL }, []), false);
  for (const spec of Object.values(EXECUTOR_SPECIALTIES)) {
    assert.ok(![...(spec.preferred || []), ...(spec.capable || [])].includes('opencode'));
  }
  assert.equal(rescueScope({ model: OPENCODE_MODEL }), undefined);
});

test('runner 处理 JSON 输出并记录会话和工具调用', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { runOpenCode } = await import('../src/opencode-runner.mjs');
  const root = `/tmp/fleet-opencode/runner-test-${process.pid}`;
  mkdirSync(root, { recursive: true });
  process.env.AGENT_FLEET_RUNS_DIR = `${root}/runs`;
  const fake = `${root}/fake-opencode`;
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' '{"type":"step_start","sessionID":"ses_test"}' '{"type":"tool_use","sessionID":"ses_test","part":{"state":{"status":"completed"}}}' '{"type":"text","sessionID":"ses_test","part":{"text":"结论：完成"}}'\n`, { mode: 0o755 });
  const result = await runOpenCode({ prompt: 'test', cwd: root, opencodeBin: fake });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'ses_test');
  assert.equal(result.toolCalls, 1);
  assert.match(result.result, /完成/);
  delete process.env.AGENT_FLEET_RUNS_DIR;
});

test('已有任务运行时后续任务保留原通道排队', async () => {
  const { mkdirSync } = await import('node:fs');
  const { registerAndAdmit, setSlotState } = await import('../src/queue.mjs');
  const root = `/tmp/fleet-opencode/queue-test-${process.pid}`;
  mkdirSync(root, { recursive: true });
  process.env.AGENT_FLEET_RUNS_DIR = root;
  const one = await registerAndAdmit({ runId: 'opencode-first', name: 'first', model: OPENCODE_MODEL, explicitRoute: true });
  const two = await registerAndAdmit({ runId: 'opencode-second', name: 'second', model: OPENCODE_MODEL, explicitRoute: true }, { allowOverflowReroute: true });
  assert.equal(one.admitted, true);
  assert.equal(two.admitted, false);
  assert.equal(two.row.state, 'queued');
  assert.equal(two.row.model, OPENCODE_MODEL);
  assert.equal(two.rerouted, null);
  await setSlotState('opencode-first', 'done');
  await setSlotState('opencode-second', 'done');
  delete process.env.AGENT_FLEET_RUNS_DIR;
});
