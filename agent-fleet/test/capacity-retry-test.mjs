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
const config = { mock: { model: 'claude-sonnet-4-6', baseURL: 'http://127.0.0.1', apiKeyEnv: 'TEST_GATEWAY_KEY' } };
let replies = [], requests = 0;
const server = createServer((req, res) => {
  requests++;
  const kind = replies.shift() ?? 'capacity';
  res.writeHead(kind === 'success' ? 200 : 429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: kind === 'quota' ? 'credit_balance_exhausted' : 'All routes are rate limited. Please retry later.' } }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
async function run(name, sequence, { tool = false, message = '', stop = false, grants = {version:1,deploy_test:false,deploy_prod:false} } = {}) {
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
  const result = await runTask({ friendlyModel:'mock', prompt:'original instruction', cwd:scratch, config, queryImpl, progress });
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
};
try {
  for (const [name, test] of Object.entries(cases)) if (selected === 'all' || selected === name) { await test(); console.log(`PASS ${name}`); }
} finally { server.close(); rmSync(scratch, {recursive:true, force:true}); }
