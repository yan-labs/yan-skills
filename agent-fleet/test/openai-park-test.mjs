import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const call = promisify(execFile);
const q = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const textResponse = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const bash = (name, command) => ({ type: 'function_call', name: 'Bash', call_id: name, arguments: JSON.stringify({ command, description: name }) });

async function fixture(t, respond) {
  const cwd = mkdtempSync(join(tmpdir(), 'openai-park-'));
  const runs = join(cwd, 'runs'), home = join(cwd, 'home');
  mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: cwd, AGENT_FLEET_RUNS_DIR: runs,
    FLEET_WATCH_DIR: join(cwd, 'watch'), AGENT_FLEET_LEDGER: join(cwd, 'ledger'), FLEET_SLOT_CAPACITY: '1',
    FLEET_NO_ARCHIVE_SWEEP: '1', OPENAI_PARK_FIXTURE_KEY: 'not-a-real-credential' };
  const cliRun = (args, options = {}) => call(process.execPath, [cli, ...args], { cwd, env, timeout: 18000, ...options });
  const failures = [], requests = [], ids = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const part of req) raw += part;
      if (req.url === '/v1/responses/input_tokens') return res.end(JSON.stringify({ input_tokens: 100 }));
      assert.equal(req.url, '/v1/responses');
      const body = JSON.parse(raw);
      const step = requests.push(body);
      const output = await respond(step, body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', output, usage: { input_tokens: 100, output_tokens: 10 } }));
    } catch (error) {
      failures.push(error);
      res.writeHead(400); res.end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = join(cwd, 'models.json');
  writeFileSync(config, JSON.stringify({ 'openai-gpt-sol': { model: 'fixture-model', baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    protocol: 'openai-responses', authHeader: 'bearer-raw', apiKeyEnv: 'OPENAI_PARK_FIXTURE_KEY' } }));
  const read = (id, ext) => {
    const path = join(runs, `${id}.${ext}`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  t.after(async () => {
    for (const id of ids) if (read(id, 'json')?.status === 'running') await cliRun(['stop', id]).catch(() => {});
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(cwd, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  const attach = (prompt, extra = []) => cliRun(['openai', '--prompt', prompt, '--models-config', config, '--attach', ...extra]);
  const start = async (prompt, extra = []) => {
    const { stdout } = await cliRun(['openai', '--prompt', prompt, '--models-config', config, '--no-wait', ...extra]);
    const id = stdout.match(/^runId: ([\w-]+)$/m)?.[1];
    assert.ok(id, stdout);
    ids.push(id);
    return id;
  };
  const until = async (fn, label) => {
    for (let i = 0; i < 250; i++) {
      if (failures.length) throw failures[0];
      const value = fn();
      if (value) return value;
      await delay(40);
    }
    assert.fail(`timed out waiting for ${label}; requests=${requests.length}; states=${ids.map(id => read(id, 'json')?.status)}`);
  };
  const parked = id => until(() => read(id, 'queue.json')?.state === 'parked', 'parked');
  const terminal = (id, state) => until(() => read(id, 'queue.json')?.state === state && read(id, 'json'), state);
  const park = (when, say, timeout = '30s') => `${q(process.execPath)} ${q(cli)} park --until ${q(when)} --say ${q(say)} --timeout ${q(timeout)}`;
  return { cwd, runs, read, start, attach, parked, terminal, cliRun, until, requests, park };
}

// The real SDK + bridge + supervisor are exercised; only the Responses server is fake.
test('OpenAI park wakes the same SDK session, consumes yield and can park again', { timeout: 30000 }, async t => {
  let f, id, session;
  f = await fixture(t, (step, body) => {
    const input = JSON.stringify(body.input);
    switch (step) {
      case 1: return [bash('park_one', f.park('after:4s', 'WAKE_ONE'))];
      case 2: assert.match(input, /function_call_output/); return [textResponse('First turn ending')];
      case 3:
        assert.match(input, /WAKE_ONE.*终态.*done/);
        assert.equal(f.read(id, 'pid.json').sessionId, session);
        assert.equal(f.read(id, 'queue.json').state, 'running');
        assert.ok(f.read(id, 'yield').resolvedAt);
        return [bash('park_two', f.park('reply', 'WAKE_TWO'))];
      case 4: return [textResponse('Second turn ending')];
      case 5:
        assert.match(input, /WAKE_TWO.*FIXTURE_REPLY/);
        assert.equal(f.read(id, 'pid.json').sessionId, session);
        assert.equal(f.read(id, 'queue.json').state, 'running');
        assert.equal(f.read(id, 'yield').result.reason, 'say');
        return [textResponse('Completed after two parks')];
      default: assert.fail(`unexpected model request ${step}`);
    }
  });
  id = await f.start('Park lifecycle fixture');
  await f.parked(id);
  session = f.read(id, 'pid.json').sessionId;
  assert.ok(session);
  assert.equal(f.read(id, 'yield').resolvedAt, undefined);
  await delay(2200); // longer than the ordinary post-result close grace
  assert.equal(f.requests.length, 2, 'parked turn must not call the upstream');
  await f.until(() => f.read(id, 'yield')?.until === 'reply' && f.read(id, 'queue.json')?.state === 'parked', 'second park');
  await f.cliRun(['say', id, 'FIXTURE_REPLY']);
  const state = await f.terminal(id, 'done');
  assert.equal(state.wakeCount, 2);
  assert.equal(state.externalWait.waiting, false);
  assert.equal(f.read(id, 'pid.json').sessionId, session);
  assert.ok(f.read(id, 'yield').resolvedAt);
});

test('a fresh partial report gets one chance to park; repeated timeout becomes blocked', { timeout: 30000 }, async t => {
  let f, id;
  f = await fixture(t, (step, body) => {
    const input = JSON.stringify(body.input);
    switch (step) {
      case 1:
        assert.match(body.instructions, /fleet park --until/);
        writeFileSync(join(f.cwd, 'report.md'), '## 结论\n部分完成：等待外部终态。\n');
        return [textResponse('Early partial')];
      case 2:
        assert.match(input, /报告仍有未完成项.*fleet park/);
        return [bash('timeout_one', f.park('reply', 'TIMEOUT_ONE', '500ms'))];
      case 3: return [textResponse('Waiting')];
      case 4:
        assert.match(input, /TIMEOUT_ONE.*终态.*timeout/);
        assert.equal(f.read(id, 'yield').timeouts, 1);
        return [bash('timeout_two', f.park('reply', 'TIMEOUT_TWO', '500ms'))];
      case 5: return [textResponse('Waiting again')];
      default: assert.fail(`unexpected model request ${step}`);
    }
  });
  id = await f.start('Partial report fixture', ['--report', join(f.cwd, 'report.md')]);
  const state = await f.terminal(id, 'blocked');
  assert.equal(state.wakeCount, 1);
  assert.equal(state.externalWait.reason, 'park-timeout');
  assert.equal(state.failureSignal.code, 'external-wait');
  assert.equal(f.read(id, 'yield').type, 'blocked');
  assert.equal(f.requests.length, 5);
});

test('park frees capacity, then waits to reacquire it before sending the wake prompt', { timeout: 30000 }, async t => {
  let f, waiting, releaseHolder;
  const holderGate = new Promise(resolve => { releaseHolder = resolve; });
  f = await fixture(t, (step, body) => {
    switch (step) {
      case 1: return [bash('park_for_slot', f.park('reply', 'WAKE_AFTER_SLOT'))];
      case 2: return [textResponse('Waiting')];
      case 3:
        assert.match(JSON.stringify(body.input), /Capacity holder/);
        return holderGate.then(() => [textResponse('Holder finished')]);
      case 4:
        assert.match(JSON.stringify(body.input), /WAKE_AFTER_SLOT.*RESUME_AFTER_SLOT/);
        assert.equal(f.read(waiting, 'queue.json').state, 'running');
        assert.ok(f.read(waiting, 'yield').resolvedAt);
        return [textResponse('Resumed')];
      default: assert.fail(`unexpected model request ${step}`);
    }
  });
  waiting = await f.start('Capacity wait fixture');
  await f.parked(waiting);
  const holder = await f.start('Capacity holder');
  try {
    await f.until(() => f.requests.length === 3, 'holder started');
    assert.equal(f.read(holder, 'queue.json').state, 'running');
    await f.cliRun(['say', waiting, 'RESUME_AFTER_SLOT']);
    await f.until(() => f.read(waiting, 'queue.json')?.state === 'queued', 'wake queued');
    assert.equal(f.requests.length, 3);
    assert.equal(f.read(waiting, 'yield').resolvedAt, undefined);
  } finally { releaseHolder(); }
  await f.terminal(holder, 'done');
  await f.terminal(waiting, 'done');
});

test('attached OpenAI uses the same run ID for its inbox, slot and yield', { timeout: 30000 }, async t => {
  let f, id;
  f = await fixture(t, (step, body) => {
    if (step === 1) return [bash('park_attached', f.park('reply', 'WAKE_ATTACHED'))];
    if (step === 2) return [textResponse('Waiting')];
    assert.equal(step, 3);
    assert.match(JSON.stringify(body.input), /WAKE_ATTACHED.*ATTACHED_REPLY/);
    assert.equal(f.read(id, 'queue.json').state, 'running');
    return [textResponse('Attached finished')];
  });
  const attached = f.attach('Attached fixture').then(value => ({ value }), error => ({ error }));
  try {
    id = await f.until(() => existsSync(f.runs) && readdirSync(f.runs).find(name => name.startsWith('attach-') && name.endsWith('.queue.json'))?.replace(/\.queue\.json$/, ''), 'attached run');
    await f.parked(id);
    assert.equal(f.read(id, 'pid.json').slotRunId, id);
    await f.cliRun(['say', id, 'ATTACHED_REPLY']);
    const { value, error } = await attached;
    if (error) throw error;
    assert.match(value.stdout, /Attached finished/);
    assert.ok(f.read(id, 'yield').resolvedAt);
  } finally {
    if (id && !f.read(id, 'pid.json')?.finished) await f.cliRun(['stop', id, '--grace', '0']).catch(() => {});
    await attached;
  }
});

test('stopping a parked OpenAI run resolves its yield without another request', { timeout: 30000 }, async t => {
  let f;
  f = await fixture(t, step => {
    if (step === 1) return [bash('park_for_stop', f.park('reply', 'NEVER_WAKE'))];
    assert.equal(step, 2);
    return [textResponse('Waiting')];
  });
  const id = await f.start('Stop fixture');
  await f.parked(id);
  await f.cliRun(['stop', id]);
  await f.terminal(id, 'stopped');
  assert.equal(f.read(id, 'yield').result.status, 'stopped');
  assert.equal(f.requests.length, 2);
});
