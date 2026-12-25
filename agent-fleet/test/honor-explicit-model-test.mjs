import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMockAnthropicServer } from './mock-anthropic-server.mjs';
import { buildRow, LedgerIndex } from '../src/ledger.mjs';
import { dispatchBoard } from '../src/dispatch-board.mjs';
import { publishDispatchEvent } from '../src/dispatch-notice.mjs';
import { runTask } from '../src/run-task.mjs';
import { acquireSlot, registerAndAdmit } from '../src/queue.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'bin/agent-fleet.mjs');
const fleetGo = join(root, 'bin/fleet-go');
const fleetBin = join(root, 'bin/fleet');

const scratch = mkdtempSync(join(tmpdir(), 'fleet-honor-explicit-test-'));
const home = join(scratch, 'home');
const runs = join(scratch, 'runs');
const watchDir = join(scratch, 'watch');
const lockTmp = join(scratch, 'tmp');
const orderFile = join(home, '.agent-fleet/dispatch-order.md');
mkdirSync(join(home, '.agent-fleet'), { recursive: true });
mkdirSync(runs, { recursive: true });
mkdirSync(watchDir, { recursive: true });
mkdirSync(lockTmp, { recursive: true });

const writeOrder = rows => writeFileSync(
  orderFile,
  '| 执行者 | 状态 | 有效至 | 原因 |\n|---|---|---|---|\n'
    + [...rows, ['全局', '正常', '用户另说', '测试']]
      .map(r => `| ${r[0]} | ${r[1]} | ${r[2] || '用户另说'} | ${r[3] || '测试'} |`)
      .join('\n') + '\n',
);

const baseEnv = (extra = {}) => {
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: lockTmp,
    AGENT_FLEET_RUNS_DIR: runs,
    AGENT_FLEET_ORDER_FILE: orderFile,
    AGENT_FLEET_LEDGER: join(scratch, 'ledger.jsonl'),
    FLEET_WATCH_DIR: watchDir,
    FLEET_MACHINE: 'mini',
    FLEET_OWNER: 'test-owner',
    FLEET_NO_ARCHIVE_SWEEP: '1',
    FLEET_DEFAULT_ON: 'local',
    FLEET_LINE: 'test-line',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    ...extra,
  };
  for (const k of ['FLEET_DETACHED_RUN_ID', 'FLEET_DETACHED_BATCH', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_TRIAGE_DISPATCH']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
};

const runNode = (args, env) => new Promise((resolvePromise, reject) => {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd: scratch });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error(`timeout: ${args.join(' ')}`)); }, 30000);
  child.once('error', err => { clearTimeout(timer); reject(err); });
  child.once('close', status => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
});

const server = await startMockAnthropicServer();

try {
  const modelsCfg = join(scratch, 'models.json');
  writeFileSync(modelsCfg, JSON.stringify({
    'apily-neon': {
      baseURL: server.baseURL,
      model: 'gemini-4-neon',
      apiKeyEnv: 'TEST_APILY_KEY',
      authHeader: 'x-api-key',
    },
  }));

  const agyHit = join(scratch, 'agy-hit');
  const agyMock = join(scratch, 'agy-mock');
  writeFileSync(agyMock, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' "$@" >> "${agyHit}"
printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000099","status":"SUCCESS","response":"agy-ok"}}\\n'
`);
  chmodSync(agyMock, 0o755);

  const go = (args, extraEnv = {}, input = '') => spawnSync(
    fleetGo,
    [...args, '--on', 'local', '--local-reason', 'test'],
    { env: baseEnv({ FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key', ...extraEnv }), input, encoding: 'utf8', timeout: 20000 },
  );

  // ---------------------------------------------------------------------------
  // 1. 点名 apily-neon 且 agy 可用时，实际用 apily-neon（Apily 接口），绝不改写为 agy-neon
  // ---------------------------------------------------------------------------
  for (const apilyState of ['正常', '省着用']) {
    writeOrder([['gemini-sub', '正常'], ['apily', apilyState], ['codex', '正常']]);
    const r = go(['new', `explicit-apily-${apilyState === '正常' ? 'ok' : 'lim'}`, '--to', 'gemini', '--model', 'apily-neon', '--auth', 'review', '--action', '只读', '--goal', '验证点名 apily-neon', '--dry-run']);
    assert.equal(r.status, 0, `apily=${apilyState}: ${r.stderr}`);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--model apily-neon/, `apily=${apilyState} 必须保留 apily-neon:\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /agy-neon|gemini-4-neon-/, `apily=${apilyState} 不得改写成 agy-neon:\n${r.stderr}`);
    assert.match(r.stderr, /点名 apily-neon（Apily 接口），实际 apily-neon（Apily 接口）/, `应打印点名与实际:\n${r.stderr}`);
  }

  // 直接调 fleet run / copy / code / run-many --model apily-neon（在 agy 正常时）必须打 Apily 接口，绝不落 agy
  writeOrder([['gemini-sub', '正常'], ['apily', '省着用']]);
  const batchFile = join(scratch, 'batch-apily.json');
  writeFileSync(batchFile, JSON.stringify([{ model: 'apily-neon', prompt: 'batch apily task', type: 'work' }]));
  for (const [label, args] of [
    ['fleet run --model apily-neon', ['run', '--model', 'apily-neon', '--prompt', 'direct run apily', '--attach', '--cwd', scratch, '--models-config', modelsCfg]],
    ['fleet copy --model apily-neon', ['copy', 'direct copy apily', '--model', 'apily-neon', '--attach', '--cwd', scratch, '--models-config', modelsCfg]],
    ['fleet code --model apily-neon', ['code', 'direct code apily', '--model', 'apily-neon', '--attach', '--cwd', scratch, '--models-config', modelsCfg]],
    ['fleet run-many apily-neon', ['run-many', '--config', batchFile, '--attach', '--cwd', scratch, '--models-config', modelsCfg]],
  ]) {
    rmSync(agyHit, { force: true });
    const before = server.receivedRequests.length;
    const res = await runNode(args, baseEnv({ FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key' }));
    assert.equal(res.status, 0, `${label} failed: ${res.stderr}\n${res.stdout}`);
    assert.equal(existsSync(agyHit), false, `${label} 不得悄悄改走 agy`);
    const hits = server.receivedRequests.slice(before).filter(r => r.url?.startsWith('/v1/messages') && !r.url.includes('count_tokens'));
    assert.ok(hits.length >= 1, `${label} 必须打到 Apily SDK 端点`);
  }
  // 真实 models.config.json 也不应被「仅在 agy 停用时兜底」拒绝（无托管凭据时应走凭据缺失，而不是 agy 停用门禁）
  {
    const res = await runNode(
      ['run', '--model', 'apily-neon', '--prompt', 'real cfg explicit apily', '--attach', '--cwd', scratch, '--models-config', join(root, 'models.config.json'), '--json'],
      baseEnv({ FLEET_AGY_BIN: agyMock }),
    );
    assert.equal(res.status, 1);
    assert.doesNotMatch(res.stdout + res.stderr, /仅在调遣令确认 agy 停用时兜底/, '点名 apily-neon 不得被旧的 agy 未停用门禁拦住');
    assert.match(res.stdout + res.stderr, /未找到 Apily 托管凭据|APILY_AGENT_FLEET_API_KEY/, '应直接进入 Apily 凭据解析');
  }
  console.log('PASS 1 - 点名 apily-neon 且 agy 可用时，全路径实际走 apily-neon（Apily 接口）');

  // ---------------------------------------------------------------------------
  // 2. 点名 apily-neon 且 apily 停用时，明确报错退出，绝不落 agy
  // ---------------------------------------------------------------------------
  writeOrder([['gemini-sub', '正常'], ['apily', '停用', '2099-01-01T00:00+08:00', '网关维护'], ['codex', '正常']]);
  {
    const r = go(['new', 'explicit-apily-stopped', '--to', 'gemini', '--model', 'apily-neon', '--auth', 'review', '--action', '只读', '--goal', '验证停用报错', '--dry-run']);
    assert.notEqual(r.status, 0, `点名已停用 apily-neon 必须非零退出，实际 0:\n${r.stderr}`);
    assert.match(r.stderr, /apily.*停用|停用.*apily/, r.stderr);
    assert.doesNotMatch(r.stderr, /改派到 agy|将执行：fleet copy [^\n]*agy/, r.stderr);

    rmSync(agyHit, { force: true });
    const direct = await runNode(
      ['run', '--model', 'apily-neon', '--prompt', 'stopped direct apily', '--attach', '--cwd', scratch, '--models-config', modelsCfg],
      baseEnv({ FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key' }),
    );
    assert.notEqual(direct.status, 0, '直接 fleet run --model apily-neon 在 apily 停用时必须失败');
    assert.equal(existsSync(agyHit), false, 'apily 停用时绝不落 agy');
    assert.match(direct.stdout + direct.stderr, /停用.*apily|apily.*停用/);
  }
  console.log('PASS 2 - 点名 apily-neon 且其停用时报错退出，不落 agy');

  // ---------------------------------------------------------------------------
  // 3. 点名 agy-neon 时不落 Apily；gemini-sub 停用时报错退出，不落 Apily
  // ---------------------------------------------------------------------------
  writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
  {
    const r = go(['new', 'explicit-agy-neon', '--to', 'gemini', '--model', 'agy-neon', '--auth', 'review', '--action', '只读', '--goal', '验证点名 agy-neon', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--model gemini-4-neon-high/, r.stderr);
    assert.doesNotMatch(r.stderr, /apily-neon/, r.stderr);
    assert.match(r.stderr, /点名 agy-neon（agy 订阅），实际 agy:gemini-4-neon-high（agy 订阅）/, r.stderr);

    rmSync(agyHit, { force: true });
    const before = server.receivedRequests.length;
    const directAgy = await runNode(
      ['copy', 'direct agy neon', '--model', 'agy-neon', '--agent-mode', '--attach', '--cwd', scratch, '--models-config', modelsCfg],
      baseEnv({ FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key' }),
    );
    assert.equal(directAgy.status, 0, directAgy.stderr);
    assert.equal(existsSync(agyHit), true, '点名 agy-neon 必须走 agy');
    assert.equal(server.receivedRequests.slice(before).filter(x => x.url?.startsWith('/v1/messages')).length, 0, '点名 agy-neon 不得请求 Apily');
  }
  writeOrder([['gemini-sub', '停用', '2099-01-01T00:00+08:00', '订阅暂停'], ['apily', '正常'], ['codex', '正常']]);
  {
    const r = go(['new', 'explicit-agy-stopped', '--to', 'gemini', '--model', 'agy-neon', '--auth', 'review', '--action', '只读', '--goal', '验证 agy 停用报错', '--dry-run']);
    assert.notEqual(r.status, 0, `点名已停用 agy-neon 必须非零退出，实际 0:\n${r.stderr}`);
    assert.match(r.stderr, /gemini-sub.*停用|停用.*gemini-sub/, r.stderr);
    assert.doesNotMatch(r.stderr, /apily-neon/, r.stderr);
  }
  console.log('PASS 3 - 点名 agy-neon 不落 Apily，且停用时报错退出');

  // ---------------------------------------------------------------------------
  // 4. 没点名时先走 apily-neon --xhigh，apily 停用时才落 agy 并在输出和台账写明原因
  // ---------------------------------------------------------------------------
  writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
  {
    const r = go(['new', 'auto-apily-first', '--auth', 'review', '--action', '只读', '--goal', '没点名默认路由', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--xhigh[^\n]*--model apily-neon/, r.stderr);
    assert.match(r.stderr, /点名 未点名（默认），实际 apily-neon（Apily 接口）/, r.stderr);

    // 裸 fleet code 没点名时同样走 apily-neon --xhigh
    rmSync(agyHit, { force: true });
    const before = server.receivedRequests.length;
    const bareCode = await runNode(
      ['code', 'bare code default apily', '--attach', '--cwd', scratch, '--models-config', modelsCfg],
      baseEnv({ FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key' }),
    );
    assert.equal(bareCode.status, 0, bareCode.stderr);
    assert.equal(existsSync(agyHit), false, '裸 fleet code 在 apily 可用时应优先走 apily-neon');
    assert.ok(server.receivedRequests.slice(before).some(x => x.url?.startsWith('/v1/messages') && !x.url.includes('count_tokens')));
  }
  writeOrder([['gemini-sub', '正常'], ['apily', '停用', '2099-01-01T00:00+08:00', 'Apily 额度用尽'], ['codex', '正常']]);
  {
    const r = go(['new', 'auto-apily-fallback-agy', '--auth', 'review', '--action', '只读', '--goal', 'apily 停用落 agy', '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /apily.*停用|停用 apily/, r.stderr);
    assert.match(r.stderr, /点名 未点名（默认），实际 agy（agy 订阅）/, r.stderr);
    const briefPath = r.stdout.match(/已生成：(.+)/)[1].trim();
    const meta = JSON.parse(readFileSync(briefPath.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(meta.to, 'gemini');
    assert.equal(meta.explicit_route, false);
    assert.match(meta.reroute_reason || '', /apily.*agy|Apily.*agy/i, `brief meta 必须记录换谁与原因: ${JSON.stringify(meta)}`);

    // 对应台账行包含换线原因和真实渠道
    const ledgerRow = buildRow({
      runId: 'run-auto-fb-1',
      name: 'auto-apily-fallback-agy',
      detach: true,
      status: 'done',
      verdict: 'ok',
      model: 'agy',
      route: 'agy',
      briefPath,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }, new LedgerIndex([]));
    assert.equal(ledgerRow.channel, 'gemini-sub');
    assert.equal(ledgerRow.channelLabel, 'agy 订阅');
    assert.match(ledgerRow.reroute || '', /apily.*agy|Apily.*agy/i, `台账必须写明换了谁和为什么: ${JSON.stringify(ledgerRow)}`);
  }
  console.log('PASS 4 - 没点名优先 apily-neon --xhigh，停用时落 agy 并在输出与台账写明原因');

  // ---------------------------------------------------------------------------
  // 5. 超并发 / 排队 / 首请求失败（含 Codex）点名一律不改写；安全拦截上报保留
  // ---------------------------------------------------------------------------
  {
    const capRuns = join(scratch, 'cap-runs');
    mkdirSync(capRuns, { recursive: true });
    writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常'], ['grok', '正常']]);
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(capRuns, `n${i}.queue.json`), JSON.stringify({
        runId: `n${i}`, model: 'apily-neon', route: 'apily-neon', state: 'running', pid: process.pid, command: '', createdAt: 1000 + i,
      }));
    }
    const briefPath = join(scratch, 'exp-cap.brief.md');
    writeFileSync(briefPath, '归类：Gemini\nREPORT: /tmp/r.md\n动作: 只读\n## 目标\n测试\n');
    writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: 'task-exp-cap', attemptId: 'att-exp-cap', to: 'gemini', model: 'apily-neon',
      explicit_route: true, explicit_to: true, explicit_model: true,
      auth: ['review'], actions: ['只读'],
    }));
    const prevRuns = process.env.AGENT_FLEET_RUNS_DIR;
    const prevOrder = process.env.AGENT_FLEET_ORDER_FILE;
    process.env.AGENT_FLEET_RUNS_DIR = capRuns;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    try {
      const res = await registerAndAdmit({
        runId: 'exp-cap-7', name: 'exp-cap-7', model: 'apily-neon', route: 'apily-neon',
        briefPath, reportPath: '/tmp/exp-cap-7.md', explicitRoute: true,
      }, { allowOverflowReroute: true, warn: () => {} });
      assert.equal(res.rerouted, null, '点名 apily-neon 满并发时绝不改派');
      assert.equal(res.row.model, 'apily-neon');
      assert.equal(res.row.state, 'queued');
    } finally {
      if (prevRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = prevRuns;
      if (prevOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = prevOrder;
    }

    // reroute.py 与 auto-fallback.py 对点名任务一律返回 None（包含 Codex Terra/Sol 首请求）
    const pyCheck = spawnSync('python3', ['-c', `
import datetime, importlib.util, json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
import order
spec_fb = importlib.util.spec_from_file_location('auto_fallback', ${JSON.stringify(join(root, 'src/auto-fallback.py'))})
fb = importlib.util.module_from_spec(spec_fb); spec_fb.loader.exec_module(fb)
spec_rr = importlib.util.spec_from_file_location('reroute', ${JSON.stringify(join(root, 'src/reroute.py'))})
rr = importlib.util.module_from_spec(spec_rr); spec_rr.loader.exec_module(rr)

now = datetime.datetime.now().astimezone()
orders = {k: order.Order(k, '正常', order.NO_LIMIT, '', now) for k in ('全局', 'apily', 'gemini-sub', 'codex', 'claude-api')}

# 显式 apily-neon 首请求 402 -> 不自动改派
rec_402 = {'runId':'r1','status':'failed','taskId':'t1','briefPath':'/x.md','firstAttemptId':'a1','firstTaskAdmission':True,'admissionReleased':True,'brief':{'firstRequest402':True,'toolCalls':0},'failureSignal':{'code':'quota','httpStatus':402,'source':'run-task'}}
meta_explicit = {'task_id':'t1','attemptId':'a1','first_attempt_id':'a1','to':'gemini','model':'apily-neon','explicit_route':True,'explicit_model':True}
assert fb.select(rec_402, meta_explicit, [rec_402], orders, now) is None, 'explicit apily-neon must not auto-fallback'

# 没点名（自动选）apily-neon 首请求 402 -> 自动落 agy
meta_auto = {'task_id':'t1','attemptId':'a1','first_attempt_id':'a1','to':'gemini','model':'apily-neon','explicit_route':False,'explicit_model':False}
cand_auto = fb.select(rec_402, meta_auto, [rec_402], orders, now)
assert cand_auto and cand_auto['channel'] == 'gemini-sub', f'auto apily-neon 402 should fallback to agy, got {cand_auto}'

# Codex Terra 可用性故障 & Sol 安全拦截/可用性故障 -> 均不自动改派
terra_rec = {'runId':'t-1','status':'failed','taskId':'tt','dispatchAttempt':'a1','terraDispatch':True,'family':'terra','admissionReleased':True,'brief':{'toolCalls':0},'failureSignal':{'code':'capacity','source':'code-runner','codexAvailability':'capacity','codexErrorCode':'serverOverloaded'}}
assert fb.select(terra_rec, {'task_id':'tt','attemptId':'a1','to':'gpt','tier':'terra','explicit_route':True}, [terra_rec], orders, now) is None, 'Terra must not auto-fallback'
sol_rec = {'runId':'s-1','status':'failed','taskId':'ts','dispatchAttempt':'a1','solDispatch':True,'family':'sol','admissionReleased':True,'brief':{'toolCalls':0},'failureSignal':{'code':'refusal','source':'code-runner','codexPolicy':True,'codexErrorCode':'cyberPolicy'}}
assert fb.select(sol_rec, {'task_id':'ts','attemptId':'a1','to':'gpt','tier':'sol','explicit_route':True}, [sol_rec], orders, now) is None, 'Sol policy must not auto-fallback'

# reroute.py 对排队中的点名任务返回 None
with tempfile.TemporaryDirectory() as td:
    p = Path(td); rdir = p / 'runs'; rdir.mkdir()
    ordf = p / 'order.md'
    ordf.write_text('| 执行者 | 状态 | 有效至 | 原因 |\\n|---|---|---|---|\\n| codex | 停用 | 用户另说 | 测试 |\\n| gemini-sub | 正常 | 用户另说 | |\\n| apily | 正常 | 用户另说 | |\\n| 全局 | 正常 | 用户另说 | |\\n')
    br = p / 'job.brief.md'; br.write_text('归类：编码\\nREPORT: x\\n')
    br.with_suffix('.json').write_text(json.dumps({'to':'gpt','tier':'sol','explicit_route':True}))
    (rdir / 'q1.queue.json').write_text(json.dumps({'runId':'q1','name':'job','model':'gpt-6.2-sol','state':'queued','briefPath':str(br),'explicitRoute':True,'createdAt':1000}))
    (rdir / 'q1.json').write_text(json.dumps({'runId':'q1','briefPath':str(br),'status':'running','explicitRoute':True}))
    os.environ['AGENT_FLEET_RUNS_DIR'] = str(rdir)
    os.environ['AGENT_FLEET_ORDER_FILE'] = str(ordf)
    assert rr.decide('q1') is None, 'explicit queued run must not reroute'
print('PY_OK')
`], { encoding: 'utf8' });
    assert.equal(pyCheck.status, 0, pyCheck.stderr + pyCheck.stdout);
    assert.match(pyCheck.stdout, /PY_OK/);

    // 安全拦截上报逻辑不动
    const prevWatch = process.env.FLEET_WATCH_DIR;
    const prevRuns2 = process.env.AGENT_FLEET_RUNS_DIR;
    process.env.FLEET_WATCH_DIR = watchDir;
    process.env.AGENT_FLEET_RUNS_DIR = runs;
    try {
      publishDispatchEvent({
        runId: 'refusal-keep-1',
        name: 'refusal-keep',
        status: 'failed',
        model: 'gpt-6.2-sol',
        route: 'gpt-6.2-sol',
        dispatchOwner: 'refusal-owner',
        finishedAt: new Date().toISOString(),
        failureSignal: { code: 'refusal', codexErrorCode: 'cyberPolicy' },
      }, 'terminal');
      const mail = spawnSync(fleetBin, ['watch', 'dispatch-mail', '--owner', 'refusal-owner', '--once'], {
        env: baseEnv({ FLEET_OWNER: 'refusal-owner' }), encoding: 'utf8',
      });
      assert.equal(mail.status, 0, mail.stderr);
      assert.match(mail.stdout, /Codex 拒绝（cyberPolicy）/);
    } finally {
      if (prevWatch === undefined) delete process.env.FLEET_WATCH_DIR; else process.env.FLEET_WATCH_DIR = prevWatch;
      if (prevRuns2 === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = prevRuns2;
    }
  }
  console.log('PASS 5 - 点名任务超并发/排队/首请求失败一律不改写，安全拦截上报完整保留');

  // ---------------------------------------------------------------------------
  // 6. 台账与 fleet ls 显示真实渠道（Apily 接口 vs agy 订阅）
  // ---------------------------------------------------------------------------
  {
    const apilyRow = buildRow({
      runId: 'ch-apily-1', name: 'ch-apily', detach: true, status: 'done', verdict: 'ok',
      model: 'apily-neon', route: 'apily-neon', resolvedModel: 'gemini-4-neon',
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      brief: { resolvedModel: 'gemini-4-neon', verdict: 'ok' },
    }, new LedgerIndex([]));
    assert.equal(apilyRow.channel, 'apily');
    assert.equal(apilyRow.channelLabel, 'Apily 接口');

    const agyRow = buildRow({
      runId: 'ch-agy-1', name: 'ch-agy', detach: true, status: 'done', verdict: 'ok',
      model: 'agy:gemini-4-neon-high', route: 'agy:gemini-4-neon-high', resolvedModel: 'gemini-4-neon-high',
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      brief: { resolvedModel: 'gemini-4-neon-high', verdict: 'ok' },
    }, new LedgerIndex([]));
    assert.equal(agyRow.channel, 'gemini-sub');
    assert.equal(agyRow.channelLabel, 'agy 订阅');

    const boardRuns = join(scratch, 'board-runs');
    mkdirSync(boardRuns, { recursive: true });
    writeFileSync(join(boardRuns, 'ls-apily.json'), JSON.stringify({
      runId: 'ls-apily', detach: true, status: 'running', name: 'ls-apily',
      model: 'apily-neon', route: 'apily-neon', resolvedModel: 'gemini-4-neon',
      startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), dispatchOwner: 'test-owner',
    }));
    writeFileSync(join(boardRuns, 'ls-agy.json'), JSON.stringify({
      runId: 'ls-agy', detach: true, status: 'running', name: 'ls-agy',
      model: 'agy:gemini-4-neon-high', route: 'agy:gemini-4-neon-high', resolvedModel: 'gemini-4-neon-high',
      startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), dispatchOwner: 'test-owner',
    }));
    const prevRuns = process.env.AGENT_FLEET_RUNS_DIR;
    const prevWatch = process.env.FLEET_WATCH_DIR;
    process.env.AGENT_FLEET_RUNS_DIR = boardRuns;
    process.env.FLEET_WATCH_DIR = watchDir;
    try {
      const rows = dispatchBoard({ owner: 'test-owner' });
      const rApily = rows.find(r => r.runId === 'ls-apily');
      const rAgy = rows.find(r => r.runId === 'ls-agy');
      assert.equal(rApily.channel, 'apily');
      assert.equal(rApily.channelLabel, 'Apily 接口');
      assert.match(rApily.executor, /Apily 接口/);
      assert.equal(rAgy.channel, 'gemini-sub');
      assert.equal(rAgy.channelLabel, 'agy 订阅');
      assert.match(rAgy.executor, /agy 订阅/);
    } finally {
      if (prevRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = prevRuns;
      if (prevWatch === undefined) delete process.env.FLEET_WATCH_DIR; else process.env.FLEET_WATCH_DIR = prevWatch;
    }
  }
  console.log('PASS 6 - 台账与 fleet ls 正确显示真实渠道（Apily 接口 / agy 订阅）');

  // ---------------------------------------------------------------------------
  // 7. 告警自动分诊：order.triage_agy_unavailable 正常，未点名模型时按新默认走且保留门禁
  // ---------------------------------------------------------------------------
  {
    writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
    const triAgy = spawnSync('python3', [join(root, 'src/order.py'), 'triage-gemini'], {
      env: baseEnv({ FLEET_AGY_BIN: agyMock }), encoding: 'utf8',
    });
    assert.equal(triAgy.status, 0, triAgy.stderr);
    assert.deepEqual(JSON.parse(triAgy.stdout), { unavailable: null });

    const triDry = go(
      ['new', 'alert999-test', '--to', 'gemini', '--high', '--auth', 'review', '--action', '只读', '--goal', '分诊测试', '--dry-run'],
      { FLEET_TRIAGE_DISPATCH: '1' },
    );
    assert.equal(triDry.status, 0, triDry.stderr);
    assert.match(triDry.stderr, /将执行：fleet code [^\n]*--model apily-neon/, `分诊未点名模型应按新默认走 apily-neon:\n${triDry.stderr}`);

    // apily 停用时分诊落 agy
    writeOrder([['gemini-sub', '正常'], ['apily', '停用', '2099-01-01T00:00+08:00', 'Apily 维护']]);
    const triFb = go(
      ['new', 'alert999-fb', '--to', 'gemini', '--high', '--auth', 'review', '--action', '只读', '--goal', '分诊兜底测试', '--dry-run'],
      { FLEET_TRIAGE_DISPATCH: '1' },
    );
    assert.equal(triFb.status, 0, triFb.stderr);
    assert.match(triFb.stderr, /将执行：fleet code [^\n]*--model agy/, triFb.stderr);
    assert.doesNotMatch(triFb.stderr, /--model apily-neon/, triFb.stderr);

    // runTask 在 triage + apily-neon 下执行生产数据/合并门禁
    writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
    const prevOrder = process.env.AGENT_FLEET_ORDER_FILE;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.TEST_APILY_KEY = 'fixture-apily-key';
    try {
      const triageRes = await runTask({
        friendlyModel: 'apily-neon',
        prompt: '分诊测试',
        cwd: scratch,
        config: JSON.parse(readFileSync(modelsCfg, 'utf8')),
        triage: { triageAuto: true, auth: ['deploy-prod'], readonly: false },
        queryImpl: ({ options }) => (async function* () {
          const [before] = options.hooks.PreToolUse[0].hooks;
          const denyMerge = await before({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 1' } });
          assert.equal(denyMerge.hookSpecificOutput?.permissionDecision, 'deny');
          const denyAgent = await before({ tool_name: 'Agent', tool_input: {} });
          assert.equal(denyAgent.hookSpecificOutput?.permissionDecision, 'deny');
          const allowLs = await before({ tool_name: 'Bash', tool_input: { command: 'git status' } });
          assert.equal(allowLs.hookSpecificOutput?.permissionDecision, undefined);
          yield { type: 'result', subtype: 'success', result: 'triage-apily-ok', is_error: false };
        })(),
      });
      assert.equal(triageRes.ok, true, triageRes.error);
      assert.equal(triageRes.result, 'triage-apily-ok');
    } finally {
      delete process.env.TEST_APILY_KEY;
      if (prevOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = prevOrder;
    }
  }
  console.log('PASS 7 - 告警自动分诊保持 triage_agy_unavailable、未点名按新默认走且门禁生效');

  // ---------------------------------------------------------------------------
  // 8. 复核补测：未带 --to 的无效/非 Gemini --model 不得静默改写成 apily-neon；
  //    旧单（无 explicit_route/explicitRoute/channel）不卡死不报错；brief meta 兜底透传 explicit_route=false
  // ---------------------------------------------------------------------------
  {
    writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
    for (const badModel of ['grok-4', 'agy-neom', 'carbon', 'claude-sonnet']) {
      const r = go(['new', `bad-model-${badModel}`, '--model', badModel, '--auth', 'review', '--action', '只读', '--goal', '验证未知模型不改写', '--dry-run']);
      assert.notEqual(r.status, 0, `未带 --to 的 --model ${badModel} 必须报错拒绝，实际 0:\n${r.stderr}`);
      assert.match(r.stderr, /无法识别的 --model/, `${badModel}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, /将执行：fleet copy [^\n]*--model apily-neon/, `${badModel} 不得静默改写成 apily-neon:\n${r.stderr}`);
    }

    // 旧版（升级前）已在排队/运行的单没有 explicit_route / explicitRoute / channel / requestedRoute 字段：不报错、不卡死，空位后正常准入
    const legacyRuns = join(scratch, 'legacy-runs');
    mkdirSync(legacyRuns, { recursive: true });
    const legacyBrief = join(scratch, 'legacy-queued.brief.md');
    writeFileSync(legacyBrief, '归类：编码\nREPORT: /tmp/legacy.md\n动作: 只读\n## 目标\n旧排队单兼容\n');
    writeFileSync(legacyBrief.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: 'task-legacy-1', attemptId: 'att-legacy-1', to: 'gemini', model: null,
      auth: ['review'], actions: ['只读'],
    }));
    writeFileSync(join(legacyRuns, 'legacy-run-1.queue.json'), JSON.stringify({
      runId: 'legacy-run-1', name: 'legacy-queued', model: 'agy:gemini-4-neon-xhigh', route: 'agy:gemini-4-neon-xhigh',
      briefPath: legacyBrief, state: 'queued', pid: process.pid, command: '', createdAt: 1000,
    }));
    writeFileSync(join(legacyRuns, 'legacy-run-1.json'), JSON.stringify({
      runId: 'legacy-run-1', name: 'legacy-queued', detach: true, status: 'running',
      model: 'agy:gemini-4-neon-xhigh', route: 'agy:gemini-4-neon-xhigh', briefPath: legacyBrief,
      startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), dispatchOwner: 'test-owner',
    }));
    const prevRuns = process.env.AGENT_FLEET_RUNS_DIR;
    const prevOrder = process.env.AGENT_FLEET_ORDER_FILE;
    const prevWatch = process.env.FLEET_WATCH_DIR;
    process.env.AGENT_FLEET_RUNS_DIR = legacyRuns;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.FLEET_WATCH_DIR = watchDir;
    try {
      const legacyCheck = spawnSync('python3', ['-c', `
import importlib.util, os, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
spec = importlib.util.spec_from_file_location('reroute', ${JSON.stringify(join(root, 'src/reroute.py'))})
rr = importlib.util.module_from_spec(spec); spec.loader.exec_module(rr)
assert rr.decide('legacy-run-1') is None, 'legacy queued run without explicit_route must not crash or reroute'
print('LEGACY_RR_OK')
`], { env: baseEnv({ AGENT_FLEET_RUNS_DIR: legacyRuns, AGENT_FLEET_ORDER_FILE: orderFile }), encoding: 'utf8' });
      assert.equal(legacyCheck.status, 0, legacyCheck.stderr + legacyCheck.stdout);
      assert.match(legacyCheck.stdout, /LEGACY_RR_OK/);

      const admitted = await acquireSlot('legacy-run-1');
      assert.equal(admitted, true, '升级前无 explicitRoute 字段的旧排队单在有空位时必须正常准入不卡死');
      const legacyBoard = dispatchBoard({ owner: 'test-owner' });
      const legacyEntry = legacyBoard.find(r => r.runId === 'legacy-run-1');
      assert.ok(legacyEntry, '旧运行单必须正常出现在 fleet ls');
      assert.equal(legacyEntry.channel, 'gemini-sub');
      assert.match(legacyEntry.executor, /agy 订阅/);

      const legacyLedger = buildRow({
        runId: 'legacy-run-1', name: 'legacy-queued', detach: true, status: 'done', verdict: 'ok',
        model: 'agy:gemini-4-neon-xhigh', route: 'agy:gemini-4-neon-xhigh', briefPath: legacyBrief,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      }, new LedgerIndex([]));
      assert.equal(legacyLedger.channel, 'gemini-sub');
      assert.equal(legacyLedger.requested, null);
    } finally {
      if (prevRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = prevRuns;
      if (prevOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = prevOrder;
      if (prevWatch === undefined) delete process.env.FLEET_WATCH_DIR; else process.env.FLEET_WATCH_DIR = prevWatch;
    }

    // brief meta 中的 explicit_route=false 即使未传 FLEET_EXPLICIT_ROUTE 也由 CLI 保留（防跨机或直接调 fleet 丢标记）
    const metaFallbackRuns = join(scratch, 'meta-fallback-runs');
    mkdirSync(metaFallbackRuns, { recursive: true });
    const autoBrief = join(scratch, 'auto-meta.brief.md');
    writeFileSync(autoBrief, '归类：Gemini\nREPORT: ' + join(scratch, 'auto-meta.md') + '\n动作: 只读\n## 目标\n测试\n');
    writeFileSync(autoBrief.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: 'task-auto-meta', attemptId: 'att-auto-meta', to: 'gemini', model: 'apily-neon',
      explicit_route: false, explicit_model: false, requested_route: '未点名（默认）',
      auth: ['review'], actions: ['只读'],
    }));
    const detachedRes = await runNode(
      ['copy', autoBrief, '--name', 'auto-meta', '--report', join(scratch, 'auto-meta.md'), '--model', 'apily-neon', '--models-config', modelsCfg, '--cwd', scratch],
      baseEnv({ AGENT_FLEET_RUNS_DIR: metaFallbackRuns, FLEET_AGY_BIN: agyMock, TEST_APILY_KEY: 'fixture-apily-key' }),
    );
    assert.equal(detachedRes.status, 0, detachedRes.stderr + detachedRes.stdout);
    const stateFile = readdirSync(metaFallbackRuns).find(n => n.endsWith('.json') && n.indexOf('.') === n.length - 5);
    assert.ok(stateFile, `missing detached state json in ${metaFallbackRuns}`);
    const savedRec = JSON.parse(readFileSync(join(metaFallbackRuns, stateFile), 'utf8'));
    assert.equal(savedRec.explicitRoute, false, '未传 FLEET_EXPLICIT_ROUTE 时应从 brief meta 继承 explicit_route=false');
    assert.equal(savedRec.requestedRoute, '未点名（默认）');
  }
  console.log('PASS 8 - 无效 --model 不改写、旧排队/运行单兼容不卡死、brief meta 路由标记透传');
  console.log('ALL honor-explicit-model tests passed');
} finally {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
}
