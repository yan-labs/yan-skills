import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDetached, readState, supervise, waitDetached } from '../src/detach.mjs';
import { buildBrief, writeResultFile } from '../src/brief.mjs';
import { runTask } from '../src/run-task.mjs';
import { isPidAlive } from '../src/pid.mjs';
import { pickDisabledCandidate } from '../src/executor-caps.mjs';
import { queueRecord, registerAndAdmit, setSlotState } from '../src/queue.mjs';

const self = fileURLToPath(import.meta.url);
const runs = process.env.AGENT_FLEET_RUNS_DIR;
const id = 'ipc-disconnect-regression';
const base = join(runs, id);
if (process.argv[2] === '__supervise') {
  // 在首次发布终态的原子改名处采样，避免等待进程调度快慢掩盖竞争。
  const rename = fs.renameSync;
  fs.renameSync = (src, dst) => {
    if (dst === base + '.json' && !existsSync(base + '.first-terminal') &&
        JSON.parse(readFileSync(src, 'utf8')).finishedAt) {
      writeFileSync(base + '.first-terminal', queueRecord(id).state);
    }
    return rename(src, dst);
  };
  syncBuiltinESMExports();
  await supervise(self, { heartbeatMs: 150 });
} else if (process.argv[2] === 'circular-error') {
  const error = new Error('fixture SDK failed');
  const providerError = new Error('fixture provider quota exhausted');
  providerError.code = 'credit_balance_exhausted';
  providerError.cause = providerError;
  error.error = providerError;
  error.status = 402;
  process.env.FLEET_TEST_SDK_KEY = 'fixture-sdk-credential';
  const result = await runTask({
    friendlyModel: 'claude-sonnet', prompt: 'test', cwd: process.cwd(),
    config: { 'claude-sonnet': { model: 'sonnet', baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'FLEET_TEST_SDK_KEY' } },
    queryImpl: () => (async function* () { throw error; })(),
  });
  process.send({ brief: buildBrief(result), resultText: readFileSync(result.resultPath, 'utf8') });
  process.disconnect();
  process.exitCode = 1;
} else if (process.argv[2] === 'late-result') {
  const runId = process.env.FLEET_DETACHED_RUN_ID;
  const marker = join(runs, runId + '.late');
  const watch = setInterval(() => {
    if (!existsSync(marker)) return;
    clearInterval(watch);
    writeResultFile(join(runs, runId + '.log'), 'late direct result');
    process.send({ sdkMetadata: { sessionId: 'too-late' }, brief: { ok: true, verdict: 'ok' }, resultText: 'late IPC result' });
    process.disconnect();
  }, 10);
} else if (['execute', 'code', 'copy'].includes(process.argv[2])) {
  writeFileSync(base + '.started', 'running');
  process.send({brief: {ok:true, verdict:'ok'}, resultText:'completed'});
  process.disconnect();
} else if (process.argv[2] === 'launcher') {
  const child = spawn(process.execPath, [self, '__supervise', id], {detached:true, stdio:['ignore','ignore','ignore','ipc']});
  child.kill('SIGSTOP');
  writeFileSync(base+'.supervisor', String(child.pid));
  writeFileSync(base + '.report.md', 'existing report');
  const rec = {reportPath:base+'.report.md', detach:true, runId:id, cwd:process.cwd(), model:'mock', status:'running', startedAt:new Date().toISOString(), logPath:base+'.log', resultPath:base+'.result.md'};
  child.send({rec, args:['execute']}, err => { if (err) throw err; process.exit(0); });
} else {
  const launcher = spawnSync(process.execPath, [self, 'launcher'], {env:process.env, timeout:30000});
  assert.equal(launcher.status, 0, launcher.stderr.toString());
  process.kill(Number(readFileSync(base+'.supervisor', 'utf8')), 'SIGCONT');
  // Directory watch events can be missed for atomic renames on macOS.
  const deadline = Date.now() + 30000;
  while (!existsSync(base+'.json')) {
    if (Date.now() >= deadline) throw Error('supervisor did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await waitDetached(id);
  const rec = JSON.parse(readFileSync(base+'.json', 'utf8'));
  assert.equal(rec.status, 'done');
  assert.equal(rec.pending, undefined);
  assert.equal(readFileSync(base + '.first-terminal', 'utf8'), 'done');
  assert.equal(rec.admissionReleased, true);
  assert.equal(queueRecord(id).state, 'done');
  assert.match(readFileSync(base+'.report.md', 'utf8'), /残留清单/);
  assert(!readFileSync(base+'.log', 'utf8').includes('自动收尾：'));
  console.log('PASS missing pending preserves residuals');
  assert(existsSync(base+'.started'));
  assert.equal(readFileSync(base+'.result.md', 'utf8'), 'completed');
  assert(!existsSync(base+'.stop'));
  console.log('PASS parent exited before ready; executor completed and terminal state is done');

  // Unequal queue sizes must not make a full agy channel a Codex overflow target.
  process.env.FLEET_CODEX_MAX_INFLIGHT = '1';
  process.env.FLEET_AGY_MAX_INFLIGHT = '1';
  process.env.AGENT_FLEET_ORDER_FILE = base + '.order.md';
  writeFileSync(process.env.AGENT_FLEET_ORDER_FILE,
    '| 执行者 | 状态 | 有效至 | 原因 |\n|---|---|---|---|\n'
    + '| codex | 正常 | 用户另说 | 测试 |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
  const model = 'gpt-6.2-sol';
  for (const [runId, route] of [['codex-running', model], ['codex-queued', model], ['agy-running', 'agy']]) {
    await registerAndAdmit({runId, model: route});
  }
  const briefPath = base + '.queued.brief.md';
  writeFileSync(briefPath, 'Queued fixture');
  writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({to: 'gpt'}));
  const queuedId = await launchDetached(self, ['code'], {
    name: 'queued-after-no-wait', briefPath, cwd: process.cwd(), model, noWait: true,
  });
  try {
    const queued = readState(queuedId);
    const deadline = Date.now() + 5000;
    while (!readFileSync(queued.logPath, 'utf8').includes('父 IPC 已断开')) {
      if (Date.now() >= deadline) throw Error('launcher IPC did not disconnect');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(queueRecord(queuedId).state, 'queued');
    assert.equal(readState(queuedId).model, model);
    assert(!existsSync(queued.resultPath));
  } finally {
    await setSlotState('codex-queued', 'done');
    await setSlotState('codex-running', 'done');
    await setSlotState('agy-running', 'done');
    await waitDetached(queuedId, {timeout: 15});
  }
  assert.equal(readState(queuedId).status, 'done');
  console.log('PASS no-wait disconnect preserved the original queue until capacity opened');

  // A stopped source may still execute under the old policy. It cannot consume
  // a different executor's last slot via the JS disabled-route selector.
  const disabledOrder = '| claude-api | 停用 | 用户另说 | 测试 |\n'
    + '| gemini-sub | 停用 | 用户另说 | 测试 |\n| apily | 停用 | 用户另说 | 测试 |\n'
    + '| grok | 停用 | 用户另说 | 测试 |\n';
  writeFileSync(process.env.AGENT_FLEET_ORDER_FILE, disabledOrder);
  const fullCodex = [{ runId: 'full-codex', model, state: 'running' }];
  const blocked = pickDisabledCandidate(fullCodex, { sourceChannel: 'claude-api' });
  assert.equal(blocked.candidate, null);
  assert.match(blocked.skipped.flat().join(' '), /达到在途上限（1\/1）/);
  assert.equal(pickDisabledCandidate([], { sourceChannel: 'claude-api' }).candidate?.capKey, 'codex');

  process.env.FLEET_SLOT_CAPACITY = '1';
  const failedId = await launchDetached(self, ['circular-error'], { name: 'circular-error', model: 'mock', noWait: true });
  await waitDetached(failedId, { timeout: 15 });
  const failed = readState(failedId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.failureSignal.code, 'quota');
  assert.match(failed.brief.error, /fixture SDK failed/);
  assert.match(readFileSync(failed.resultPath, 'utf8'), /fixture provider quota exhausted/);
  assert.equal(queueRecord(failedId).state, 'failed');
  assert.equal((await registerAndAdmit({ runId: 'slot-after-sdk-failure', model: 'mock' })).admitted, true);
  await setSlotState('slot-after-sdk-failure', 'done');
  assert.equal(failed.brief.failureReport.errorObject.cause, '[Circular]');

  // Keep admission blocked until a terminal record is published by another owner.
  process.env.FLEET_SLOT_CAPACITY = '1';
  await registerAndAdmit({runId: 'slot-holder', model: 'mock'});
  try {
    for (const archive of [false, true]) {
      const retiredId = await launchDetached(self, ['execute'], { name: 'retired-supervisor', model: 'mock', noWait: true });
      const retired = readState(retiredId);
      assert.equal(queueRecord(retiredId).state, 'queued');
      const path = join(runs, retiredId + '.json');
      const terminal = { ...retired, status: 'done', finishedAt: new Date().toISOString() };
      writeFileSync(path, JSON.stringify(terminal));
      await setSlotState(retiredId, 'done');
      if (archive) renameSync(path, path + '.archived');
      const deadline = Date.now() + 5000;
      while (isPidAlive(retired.pid)) {
        if (Date.now() >= deadline) throw Error('retired supervisor did not exit');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(archive ? readState(retiredId) : readState(retiredId)?.finishedAt, archive ? null : terminal.finishedAt);
      assert(!existsSync(retired.resultPath));
    }
  } finally {
    await setSlotState('slot-holder', 'done');
  }
  for (const archive of [false, true]) {
    const runId = await launchDetached(self, ['late-result'], { model: 'mock', noWait: true });
    const active = readState(runId);
    const path = join(runs, runId + '.json');
    const terminal = { ...active, status: 'stopped', finishedAt: new Date().toISOString() };
    writeFileSync(active.resultPath, 'original terminal result');
    const tmp = path + '.terminal';
    writeFileSync(tmp, JSON.stringify(terminal));
    renameSync(tmp, path);
    if (archive) {
      renameSync(path, path + '.archived');
      renameSync(active.resultPath, active.resultPath + '.archived');
    }
    writeFileSync(join(runs, runId + '.late'), 'send');
    const deadline = Date.now() + 5000;
    while (isPidAlive(active.pid)) {
      if (Date.now() >= deadline) assert.fail('retired running supervisor did not exit');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(JSON.parse(readFileSync(path + (archive ? '.archived' : ''), 'utf8')), terminal);
    assert.equal(readFileSync(active.resultPath + (archive ? '.archived' : ''), 'utf8'), 'original terminal result');
    if (archive) {
      assert(!existsSync(path));
      assert(!existsSync(active.resultPath));
    }
  }
  console.log('PASS terminal and archived queue records release the supervisor');
}
