import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runTask } from '../src/run-task.mjs';
import { createProgress } from '../src/progress.mjs';
import { appendInbox } from '../src/inbox.mjs';
import { sessionWork } from '../src/overtime.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'fleet-capacity-'));
process.env.HOME = join(scratch, 'home');
process.env.AGENT_FLEET_RUNS_DIR = join(scratch, 'runs');
process.env.FLEET_WATCH_DIR = join(scratch, 'watch');
delete process.env.FLEET_DETACHED_RUN_ID;
delete process.env.FLEET_SLOT_RUN_ID;
delete process.env.FLEET_DETACHED_BATCH;
for (const dir of [process.env.HOME, process.env.AGENT_FLEET_RUNS_DIR, process.env.FLEET_WATCH_DIR]) mkdirSync(dir, {recursive:true});
process.env.FLEET_CAPACITY_TEST_SCALE = '0.0004';
process.env.TEST_GATEWAY_KEY = 'dummy';
const config = {
  'apily-neon': { model: 'gemini-4-neon', baseURL: 'http://127.0.0.1', apiKeyEnv: 'TEST_GATEWAY_KEY' },
  'claude-sonnet': { model: 'sonnet', baseURL: 'http://127.0.0.1', apiKeyEnv: 'TEST_GATEWAY_KEY' },
};
let replies = [], requests = 0;
const server = createServer((req, res) => {
  requests++;
  const kind = replies.shift() ?? 'capacity';
  res.writeHead(kind === 'success' ? 200 : 429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: kind === 'quota' ? 'credit_balance_exhausted' : 'All routes are rate limited. Please retry later.' } }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
async function run(name, sequence, { friendlyModel = 'apily-neon', tool = false, message = '', stop = false, grants = {version:1,deploy_test:false,deploy_prod:false} } = {}) {
  const brief = join(scratch, name + '.md');
  writeFileSync(brief, 'test'); writeFileSync(brief.replace(/\.md$/, '.json'), JSON.stringify({grants}));
  process.env.FLEET_SLOT_RUN_ID = 'test-auth-slot';
  writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, 'test-auth-slot.queue.json'), JSON.stringify({briefPath:brief}));
  process.env.FLEET_CAPACITY_TEST_SCALE = stop ? '0.05' : '0.0004';
  replies = [...sequence]; requests = 0;
  const inputs = [], resumes = [], writes = [];
  const writePath = join(scratch, name + '.writes');
  const base = createProgress({ quiet: true, label: name });
  const id = base.logPath.split('/').pop().replace(/\.log$/, '');
  let delivered = false, stopAt, stopCommand;
  const progress = { ...base, log(line) {
    base.log(line);
    if (!delivered && line.includes('[capacity-retry]') && (message || stop)) {
      delivered = true;
      setTimeout(() => {
        if (stop) {
          stopAt = Date.now();
          const cli = fileURLToPath(new URL('../bin/fleet', import.meta.url));
          const child = spawn(cli, ['stop', id, '--grace', '10'], {env:process.env, stdio:'ignore'});
          stopCommand = new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`fleet stop exit ${code}`))); });
        } else appendInbox(id, {type:'say', text:message});
      }, 5);
    }
  }};
  const queryImpl = ({ prompt, options }) => ({ async interrupt() {}, async *[Symbol.asyncIterator]() {
    const first = await prompt[Symbol.asyncIterator]().next();
    inputs.push(first.value?.message?.content); resumes.push(options.resume ?? null);
    yield { type:'system', subtype:'init', session_id:'original-session' };
    if (tool && inputs.length === 1) {
      appendFileSync(writePath, 'written\n'); writes.push('written');
      yield { type:'assistant', message:{ model:'real', content:[{type:'tool_use', id:'t1', name:'Write', input:{}}] } };
      yield { type:'user', message:{content:[{type:'tool_result', tool_use_id:'t1', content:'ok'}]} };
    }
    const response = await fetch(url);
    const body = await response.json();
    if (!response.ok) yield { type:'result', subtype:'error_during_execution', is_error:true, session_id:'original-session', http_status:429, errors:[body.error.message] };
    else yield { type:'result', subtype:'success', is_error:false, session_id:'original-session', result:'done' };
  }});
  const result = await runTask({ friendlyModel, prompt:'original instruction', cwd:scratch, config, queryImpl, progress });
  const finishedAt = Date.now();
  const inboxAt = stop ? statSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${id}.inbox`)).mtimeMs : null;
  if (stopCommand) await stopCommand;
  const pid = JSON.parse(readFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${id}.pid.json`),'utf8'));
  delete process.env.FLEET_SLOT_RUN_ID;
  return { result, inputs, resumes, writes, diskWrites: writes.length ? readFileSync(writePath,'utf8') : '', requests, stopAt, inboxAt, finishedAt, pid, log:readFileSync(base.logPath,'utf8') };
}
const selected = process.argv[2] || 'all';
const cases = {
  async after() {
    const r = await run('after-tool', ['capacity','capacity','success'], {tool:true});
    assert.equal(r.result.ok, true); assert.equal(r.writes.length, 1); assert.equal(r.diskWrites, 'written\n'); assert.equal(r.requests, 3);
    assert.deepEqual(r.resumes, [null,'original-session','original-session']); assert.match(r.inputs[1], /不要重复/);
  },
  async before() {
    const r = await run('before-tool', ['capacity','success']);
    assert.equal(r.result.ok, true); assert.equal(r.requests,2); assert.equal(r.inputs[1], 'original instruction');
  },
  async quota() {
    const r = await run('quota', ['quota','success']);
    assert.equal(r.result.failureSignal.code, 'quota'); assert.equal(r.requests,1);
  },
  async stop() {
    const r = await run('stop', ['capacity','success'], {stop:true});
    assert.equal(r.result.stopped, true); assert.equal(r.requests,1); assert.ok(r.finishedAt-r.inboxAt < 1000, `stop delivery took ${r.finishedAt-r.inboxAt}ms`);
  },
  async say() {
    const r = await run('say', ['capacity','capacity','success'], {message:'主管插话已送达'});
    assert.equal(r.result.ok,true); assert.match(r.inputs[1], /主管插话已送达/); assert.match(r.inputs[2], /主管插话已送达/);
  },
  async deploy() {
    const r = await run('deploy', ['capacity','success'], {grants:{version:1,deploy_test:true,deploy_prod:false}});
    assert.equal(r.result.ok,true); assert.match(r.inputs[1], /先读一遍线上现状和操作日志/);
  },
  async limit() {
    const r = await run('limit', []);
    assert.equal(r.result.failureSignal.code,'capacity'); assert.ok(r.requests >= 2); assert.ok(r.pid.waitMs <= 610);
  },
  async overtime() {
    const now = Date.now();
    assert.equal(sessionWork({startedAt:now-120000, sessionStartedAt:now-120000, waitMs:10000, externalWait:{waiting:true,reason:'capacity',startedAt:now-30000}}, null, now).workMs, 80000);
  },
  async realSdk() {
    let plan = [], fallbackStep = '429-retry', hits = 0, first429At = 0, sawToolResult = false;
    const realServer = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        if (req.url?.startsWith('/v1/messages/count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"input_tokens":50}');
        }
        if (!req.url?.startsWith('/v1/messages')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{}');
        }
        hits++;
        const payload = JSON.parse(raw || '{}');
        if (JSON.stringify(payload.messages ?? []).includes('"tool_use_id":"tool_w1"')) sawToolResult = true;
        const step = plan.shift() ?? fallbackStep;
        if (step === '429-retry' || step === '429-final') {
          first429At ||= Date.now();
          res.writeHead(429, { 'content-type': 'application/json', ...(step === '429-final' ? { 'x-should-retry': 'false' } : {}) });
          return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'All routes are rate limited. Please retry later.' } }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        send('message_start', { message: { id: `msg_${hits}`, type: 'message', role: 'assistant', content: [], model: payload.model || 'mock', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        if (step.tool) {
          send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: step.id, name: step.tool, input: {} } });
          send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } });
          send('content_block_stop', { index: 0 });
          send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 10 } });
        } else {
          send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: step.text } });
          send('content_block_stop', { index: 0 });
          send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
        }
        send('message_stop', {});
        res.end();
      });
    });
    await new Promise(resolve => realServer.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${realServer.address().port}`;
    const realConfig = {
      'apily-neon': { model: 'gemini-4-neon', baseURL, apiKeyEnv: 'TEST_GATEWAY_KEY' },
      'claude-sonnet': { model: 'sonnet', baseURL, apiKeyEnv: 'TEST_GATEWAY_KEY' },
    };
    try {
      // 1. 持续 429（保留 SDK 内层重试），上限缩为 3 秒：到点失败，误差 <= 2 秒。
      process.env.FLEET_CAPACITY_TEST_SCALE = '0.002';
      plan = ['429-retry', '429-final', '429-retry', '429-final', '429-retry', '429-final', '429-retry', '429-final'];
      fallbackStep = '429-retry'; hits = 0; first429At = 0;
      const limitRes = await runTask({ friendlyModel: 'apily-neon', prompt: 'continuous 429', cwd: scratch, config: realConfig });
      const elapsedFromFirst429 = Date.now() - first429At;
      assert.equal(limitRes.ok, false);
      assert.equal(limitRes.failureSignal?.code, 'capacity');
      assert.ok(hits >= 2, `expected SDK internal retry hits >= 2, got ${hits}`);
      assert.ok(Math.abs(elapsedFromFirst429 - 3000) <= 2000, `expected ~3000ms after first 429 (<=2s drift), got ${elapsedFromFirst429}ms`);
      assert.ok(Math.abs(limitRes.durationMs - 3000) <= 2000, `expected total duration within 2s of 3000ms, got ${limitRes.durationMs}ms`);

      // 2. 429 后恢复：真实 SDK 执行写操作仅一次，续跑携带原工具回执完成；中途恢复后再次限流重新计时。
      process.env.FLEET_CAPACITY_TEST_SCALE = '0.003';
      const onceFile = join(scratch, 'real-sdk-once.txt');
      plan = [
        '429-retry', '429-final',
        { tool: 'Bash', id: 'tool_w1', input: { command: `printf 'once\\n' >> ${JSON.stringify(onceFile)}` } },
        '429-retry', '429-final',
        { text: 'neon recovered' },
      ];
      hits = 0; first429At = 0; sawToolResult = false;
      const recRes = await runTask({ friendlyModel: 'apily-neon', prompt: 'write once and finish', cwd: scratch, config: realConfig });
      assert.equal(recRes.ok, true, recRes.error);
      assert.equal(recRes.result, 'neon recovered');
      assert.equal(readFileSync(onceFile, 'utf8'), 'once\n');
      assert.equal(sawToolResult, true);
      assert.equal(hits, 6);

      // 3. 同一组 429 -> 恢复响应给 apily-neon vs claude-sonnet：claude-sonnet 不触发新增等待续跑。
      const sharedSeq = ['429-final', '429-final', { text: 'recovered' }];
      plan = [...sharedSeq]; hits = 0;
      const neonShared = await runTask({ friendlyModel: 'apily-neon', prompt: 'shared sequence', cwd: scratch, config: realConfig });
      const neonHits = hits;
      plan = [...sharedSeq]; hits = 0;
      const sonnetShared = await runTask({ friendlyModel: 'claude-sonnet', prompt: 'shared sequence', cwd: scratch, config: realConfig });
      const sonnetHits = hits;
      assert.equal(neonShared.ok, true);
      assert.equal(neonHits, 3);
      assert.equal(sonnetShared.ok, false);
      assert.equal(sonnetShared.failureSignal?.code, 'capacity');
      assert.equal(sonnetHits, 1);
    } finally {
      await new Promise(resolve => realServer.close(resolve));
    }
  },
};
try {
  for (const [name, test] of Object.entries(cases)) if (selected === 'all' || selected === name) { await test(); console.log(`PASS ${name}`); }
} finally { server.close(); rmSync(scratch, {recursive:true, force:true}); }
