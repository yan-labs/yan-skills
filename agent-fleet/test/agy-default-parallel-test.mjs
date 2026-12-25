import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { agyIdleTimeout, agyMaxParallel, DEFAULT_AGY_IDLE_TIMEOUT_S, DEFAULT_AGY_MAX_PARALLEL, resolveAgyModel, runAgy } from '../src/agy-runner.mjs';
import { executorOf } from '../src/ledger.mjs';
import { capKeyOfModel, normalizeMakerKey, orderChannelOfModel } from '../src/executor-caps.mjs';
import { startMockAnthropicServer } from './mock-anthropic-server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'bin/agent-fleet.mjs');
const fleetGo = join(root, 'bin/fleet-go');

const scratch = mkdtempSync(join(tmpdir(), 'agy-default-parallel-test-'));
const home = join(scratch, 'home');
const runs = join(scratch, 'runs');
const lockTmp = join(scratch, 'tmp');
const orderFile = join(home, '.agent-fleet/dispatch-order.md');
mkdirSync(join(home, '.agent-fleet'), { recursive: true });
mkdirSync(runs, { recursive: true });
mkdirSync(lockTmp, { recursive: true });

const writeOrder = rows => writeFileSync(
  orderFile,
  '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n'
    + [...rows, ['全局', '正常', '用户另说', '测试']].map(r => `| ${r[0]} | ${r[1]} | ${r[2] || '用户另说'} | ${r[3] || '测试'} |`).join('\n')
    + '\n',
);

const cleanEnv = (extra = {}) => {
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: lockTmp,
    AGENT_FLEET_RUNS_DIR: runs,
    AGENT_FLEET_ORDER_FILE: orderFile,
    AGENT_FLEET_LEDGER: join(scratch, 'ledger.jsonl'),
    FLEET_NO_ARCHIVE_SWEEP: '1',
    FLEET_DEFAULT_ON: 'local',
    FLEET_LINE: 'test-line',
    ...extra,
  };
  for (const k of ['FLEET_DETACHED_RUN_ID', 'FLEET_DETACHED_BATCH', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_AGY_MAX_INFLIGHT', 'FLEET_AGY_MAX_PARALLEL', 'FLEET_AGY_MODEL', 'FLEET_CODE_CAPACITY', 'FLEET_LIGHT_CAPACITY', 'FLEET_SLOT_CAPACITY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
};

const delay = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await delay(80);
  }
  throw new Error('waitFor timeout');
}

try {
  // 1. 默认在途上限为 6（统一上限表），且多席位锁真能同时跑 6 单（用文件屏障证明 6 个进程同时持有席位）
  assert.equal(DEFAULT_AGY_MAX_PARALLEL, 6);
  assert.equal(agyMaxParallel({}), 6);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '' }), 6);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: 'invalid' }), 6);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '4' }), 4);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_INFLIGHT: '5' }), 5);

  writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
  const barrierDir = join(scratch, 'barrier6');
  mkdirSync(barrierDir, { recursive: true });
  const agyBarrier = join(scratch, 'agy-barrier6');
  writeFileSync(agyBarrier, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
touch "${barrierDir}/$$"
i=0
while [ $i -lt 200 ]; do
  n=$(ls -1 "${barrierDir}" | wc -l | tr -d ' ')
  if [ "$n" -ge 6 ]; then
    printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000006","status":"SUCCESS","response":"parallel-6-ok"}}\\n'
    exit 0
  fi
  sleep 0.05
  i=$((i + 1))
done
echo "error: barrier timeout (only $n reached)" >&2
exit 1
`);
  chmodSync(agyBarrier, 0o755);

  const savedTmp = process.env.TMPDIR;
  const savedOrder = process.env.AGENT_FLEET_ORDER_FILE;
  const savedRuns = process.env.AGENT_FLEET_RUNS_DIR;
  const savedBin = process.env.FLEET_AGY_BIN;
  const savedMax = process.env.FLEET_AGY_MAX_PARALLEL;
  const savedInflight = process.env.FLEET_AGY_MAX_INFLIGHT;
  const savedModel = process.env.FLEET_AGY_MODEL;
  try {
    process.env.TMPDIR = lockTmp;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.AGENT_FLEET_RUNS_DIR = runs;
    process.env.FLEET_AGY_BIN = agyBarrier;
    delete process.env.FLEET_AGY_MAX_PARALLEL;
    delete process.env.FLEET_AGY_MAX_INFLIGHT;
    delete process.env.FLEET_AGY_MODEL;
    const results6 = await Promise.all(Array.from({ length: 6 }, (_, idx) => runAgy({
      prompt: `parallel-${idx}`,
      cwd: scratch,
      agent: true,
    })));
    assert.equal(results6.every(r => r?.ok && r.result === 'parallel-6-ok'), true, '默认 6 席位应全部同时进入并完成');
    const lockFiles = readdirSync(lockTmp).filter(f => /^fleet-agy(?:-\d+)?\.lock$/.test(f)).sort();
    assert.equal(lockFiles.length, 6, `应创建 6 个独立席位锁文件，实际: ${lockFiles.join(', ')}`);
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    if (savedOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = savedOrder;
    if (savedRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = savedRuns;
    if (savedBin === undefined) delete process.env.FLEET_AGY_BIN; else process.env.FLEET_AGY_BIN = savedBin;
    if (savedMax === undefined) delete process.env.FLEET_AGY_MAX_PARALLEL; else process.env.FLEET_AGY_MAX_PARALLEL = savedMax;
    if (savedInflight === undefined) delete process.env.FLEET_AGY_MAX_INFLIGHT; else process.env.FLEET_AGY_MAX_INFLIGHT = savedInflight;
    if (savedModel === undefined) delete process.env.FLEET_AGY_MODEL; else process.env.FLEET_AGY_MODEL = savedModel;
  }
  console.log('PASS - agy 默认在途上限 6（6 单同时过屏障、6 个席位锁）');

  // 2. 席位满且其余停用时排队不拦截，fleet status 清楚显示 queued，释放后自动执行
  writeOrder([['gemini-sub', '正常'], ['apily', '停用'], ['codex', '停用'], ['grok', '停用']]);
  const queueTmp = join(scratch, 'tmp-queue');
  const queueRuns = join(scratch, 'runs-queue');
  const releaseGate = join(scratch, 'release-gate');
  const activeDir = join(scratch, 'active2');
  mkdirSync(queueTmp, { recursive: true });
  mkdirSync(queueRuns, { recursive: true });
  mkdirSync(activeDir, { recursive: true });
  const agyGate = join(scratch, 'agy-gate');
  writeFileSync(agyGate, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
touch "${activeDir}/$$"
while [ ! -f "${releaseGate}" ]; do sleep 0.05; done
printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000022","status":"SUCCESS","response":"seat-ok"}}\\n'
`);
  chmodSync(agyGate, 0o755);

  const qEnv = cleanEnv({
    TMPDIR: queueTmp,
    AGENT_FLEET_RUNS_DIR: queueRuns,
    FLEET_AGY_BIN: agyGate,
    FLEET_AGY_MAX_INFLIGHT: '2',
    FLEET_CODE_CAPACITY: '10',
  });
  const launchQueueTask = name => {
    const r = spawnSync(process.execPath, [cli, 'copy', `task ${name}`, '--agent-mode', '--cwd', scratch, '--name', name, '--no-wait'], {
      env: qEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    return r.stdout.match(/runId: (.+)/)[1].trim();
  };
  const qIds = [launchQueueTask('agy-q1'), launchQueueTask('agy-q2'), launchQueueTask('agy-q3')];
  await waitFor(() => readdirSync(activeDir).length >= 2);
  const statusJson = await waitFor(() => {
    const r = spawnSync(process.execPath, [cli, 'status', '--running', '--json', '--fresh'], { env: qEnv, encoding: 'utf8', timeout: 20000 });
    if (r.status !== 0) return null;
    const rows = JSON.parse(r.stdout);
    const queued = rows.filter(x => x.state === 'queued');
    const running = rows.filter(x => x.state === 'running');
    return queued.length === 1 && running.length === 2 ? rows : null;
  });
  const queuedRow = statusJson.find(x => x.state === 'queued');
  assert.equal(queuedRow.model, 'agy');
  const queuedLog = readFileSync(join(queueRuns, `${queuedRow.runId}.log`), 'utf8');
  assert.match(queuedLog, /"method":"fleet\/queued"/);

  // 放行，3 单全部应完成
  writeFileSync(releaseGate, 'go');
  for (const id of qIds) {
    const w = spawnSync(process.execPath, [cli, 'wait', id, '--timeout', '20'], { env: qEnv, encoding: 'utf8', timeout: 25000 });
    assert.equal(w.status, 0, `wait ${id}: ${w.stderr}\n${w.stdout}`);
  }
  const doneLog = readFileSync(join(queueRuns, `${queuedRow.runId}.log`), 'utf8');
  assert.match(doneLog, /"method":"fleet\/wake"/);
  console.log('PASS - agy 在途满且其余停用时排队不拦截、fleet status 显示 queued、释放后自动恢复执行');

  // 3. 额度用尽模拟 + 自动选人全路径（不点名 / --for / --scene snapshot-patrol / --stage brief / fleet code）
  const agyQuotaErr = join(scratch, 'agy-quota-err');
  writeFileSync(agyQuotaErr, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' 'error: RESOURCE_EXHAUSTED (code 429): Quota exhausted.' 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Quota exhausted.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":false}' >&2
exit 1
`);
  chmodSync(agyQuotaErr, 0o755);

  writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
  const goEnv = cleanEnv({ FLEET_AGY_BIN: agyBarrier });
  const go = (args, input = '') => spawnSync(fleetGo, [...args, '--on', 'local', '--local-reason', 'test'], { env: goEnv, input, encoding: 'utf8', timeout: 20000 });
  // 先落盘一个原单用于 --for 复核
  const mk = go(['new', 'mk-agy-base', '--auth', 'review', '--action', '只读', '--goal', '基础改动', '--no-launch']);
  assert.equal(mk.status, 0, mk.stderr);

  // 3a. apily 正常时：不点名 / --for / --scene snapshot-patrol 全部自动选 Apily Neon（xhigh），不选 GPT
  for (const [label, args, input] of [
    ['不点名', ['new', 'auto-plain', '--goal', '实现功能', '--dry-run'], ''],
    ['--for 复核', ['new', 'auto-rev', '--for', 'mk-agy-base', '--goal', '复核', '--dry-run'], ''],
    ['--scene snapshot-patrol', ['new', 'auto-patrol', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n'],
  ]) {
    const r = go(args, input);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /自动选 Apily Neon（Apily 接口）/, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--xhigh[^\n]*--model apily-neon/, `${label}: ${r.stderr}`);
  }

  // 3b. 模拟 agy 报 429 额度用尽 -> 自动写入调遣令停用 gemini-sub（约 5 小时）
  const quotaRuns = join(scratch, 'runs-quota');
  mkdirSync(quotaRuns, { recursive: true });
  const qFail = spawnSync(process.execPath, [cli, 'copy', '触发额度上限', '--attach', '--cwd', scratch], {
    env: cleanEnv({ AGENT_FLEET_RUNS_DIR: quotaRuns, FLEET_AGY_BIN: agyQuotaErr }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(qFail.status, 1);
  const orderAfter = readFileSync(orderFile, 'utf8');
  assert.match(orderAfter, /\| gemini-sub \| 停用 \|.*RESOURCE_EXHAUSTED/, orderAfter);

  // 3c. apily 停用且 gemini-sub 正常时：不点名 / --for / --scene snapshot-patrol 全部自动落到 agy，绝不选 codex/gpt
  writeOrder([['apily', '停用', '2099-12-10T22:00+08:00', '自动：402 额度用尽'], ['gemini-sub', '正常'], ['codex', '正常']]);
  for (const [label, args, input] of [
    ['不点名（apily 停用）', ['new', 'auto-plain-fb', '--goal', '实现功能', '--dry-run'], ''],
    ['--for 复核（apily 停用）', ['new', 'auto-rev-fb', '--for', 'mk-agy-base', '--goal', '复核', '--dry-run'], ''],
    ['--scene snapshot-patrol（apily 停用）', ['new', 'auto-patrol-fb', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n'],
  ]) {
    const r = go(args, input);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /自动选 Gemini（agy 订阅）/, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /跳过 Apily Neon（Apily 接口）：调遣令停用 apily/, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /^将执行：fleet copy [^\n]*--agent-mode/m, `${label}: ${r.stderr}`);
  }

  // 3d. 裸 fleet code：apily 正常时走 apily-neon（xhigh），绝不调用 codex 或 agy；apily 停用时自动切 agy（agent 模式 + 许愿块）
  const codexTrap = join(scratch, 'codex-trap');
  const trapHit = join(scratch, 'codex-trap-hit');
  writeFileSync(codexTrap, `#!/bin/sh\necho hit > "${trapHit}"\nexit 99\n`);
  chmodSync(codexTrap, 0o755);

  const agyCapture = join(scratch, 'agy-code-capture');
  const agyCodeMock = join(scratch, 'agy-code-mock');
  writeFileSync(agyCodeMock, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' "$@" > "${agyCapture}"
printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000033","status":"SUCCESS","response":"code-via-agy-ok"}}\\n'
`);
  chmodSync(agyCodeMock, 0o755);

  const agyTrap = join(scratch, 'agy-trap');
  const agyTrapHit = join(scratch, 'agy-trap-hit');
  writeFileSync(agyTrap, `#!/bin/sh\necho hit > "${agyTrapHit}"\nexit 98\n`);
  chmodSync(agyTrap, 0o755);
  const mockModels = join(scratch, 'models.json');
  writeFileSync(mockModels, JSON.stringify({
    'apily-neon': {
      baseURL: 'http://127.0.0.1:1',
      model: 'gemini-4-neon',
      apiKeyEnv: 'TEST_MOCK_APILY_KEY',
      authHeader: 'x-api-key',
    },
  }));

  writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
  const codeDefault = spawnSync(process.execPath, [cli, 'code', '修复登录逻辑', '--attach', '--cwd', scratch, '--models-config', mockModels], {
    env: cleanEnv({ FLEET_AGY_BIN: agyTrap, FLEET_CODEX_BIN: codexTrap }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.match(codeDefault.stdout + codeDefault.stderr, /TEST_MOCK_APILY_KEY/, '裸 fleet code 默认优先走 apily-neon');
  assert.equal(existsSync(trapHit), false, '裸 fleet code 不得调用 codex');
  assert.equal(existsSync(agyTrapHit), false, 'apily 正常时裸 fleet code 不得调用 agy');

  // 裸 fleet code 在 apily 停用时：自动改走 agy（agent 模式 + 许愿块），绝不调用 codex
  writeOrder([['apily', '停用', '2099-12-10T22:00+08:00', '自动：402 额度用尽'], ['gemini-sub', '正常'], ['codex', '正常']]);
  const codeFallback = spawnSync(process.execPath, [cli, 'code', '修复登录逻辑', '--attach', '--cwd', scratch], {
    env: cleanEnv({ FLEET_AGY_BIN: agyCodeMock, FLEET_CODEX_BIN: codexTrap }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(codeFallback.status, 0, codeFallback.stderr);
  assert.match(codeFallback.stderr, /提示：.*apily.*fleet code 自动改走 agy/, codeFallback.stderr);
  assert.equal(existsSync(trapHit), false, 'apily 停用时 fleet code 也不得回退到 codex');
  const capturedArgs = readFileSync(agyCapture, 'utf8');
  assert.match(capturedArgs, /--output-format\nstream-json/);
  assert.match(capturedArgs, /--dangerously-skip-permissions/);
  assert.match(capturedArgs, /修复登录逻辑/);
  assert.match(capturedArgs, /## 许愿式高目标/);

  console.log('PASS - 自动选人与额度用尽模拟（不点名 / --for / --scene snapshot-patrol / fleet code 全部 Apily Neon xhigh 优先 → agy，不选 GPT）');

  // 4. 空闲无输出超时：持续有输出的长单不超时，静默无输出才触发空闲超时，排队期间不计空闲超时
  assert.equal(DEFAULT_AGY_IDLE_TIMEOUT_S, '1200');
  assert.equal(agyIdleTimeout({ override: '' }), '1200');
  assert.equal(agyIdleTimeout({ override: '0' }), '0');
  const agyActive = join(scratch, 'agy-active-stream');
  writeFileSync(agyActive, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '{"event":"init","conversation_id":"00000000-0000-0000-0000-000000000044"}\\n'
for s in 1 2 3 4 5 6; do
  sleep 0.35
  printf '{"event":"step_update","step_update":{"conversation_id":"00000000-0000-0000-0000-000000000044","step_index":%s,"state":"DONE","step_type":"agent_response","text_delta":"tick %s"}}\\n' "$s" "$s"
done
printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000044","status":"SUCCESS","response":"active-long-ok"}}\\n'
`);
  chmodSync(agyActive, 0o755);
  const agySilent = join(scratch, 'agy-silent-hang');
  writeFileSync(agySilent, '#!/bin/sh\nif [ "$1" = conversations ]; then printf "ID  SIZE\\n"; exit 0; fi\nsleep 5\n');
  chmodSync(agySilent, 0o755);
  writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
  const idleTmp = join(scratch, 'tmp-idle');
  mkdirSync(idleTmp, { recursive: true });
  const savedIdle = process.env.FLEET_AGY_IDLE_TIMEOUT_S;
  try {
    process.env.TMPDIR = idleTmp;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.AGENT_FLEET_RUNS_DIR = runs;
    process.env.FLEET_AGY_IDLE_TIMEOUT_S = '1';
    process.env.FLEET_AGY_BIN = agyActive;
    const activeRes = await runAgy({ prompt: '持续有输出长单', cwd: scratch, agent: true });
    assert.equal(activeRes.ok, true);
    assert.equal(activeRes.result, 'active-long-ok', '总时长超 2 倍空闲阈值但持续有输出时绝不被杀');

    process.env.FLEET_AGY_BIN = agySilent;
    await assert.rejects(runAgy({ prompt: '卡死无输出单', cwd: scratch, agent: true }), /agy 空闲超时 1 秒（无输出）/);

    // 排队等待 1.5s 不应计入空闲超时（上限 1，首单持续输出 1.5s，次单排队拿到席位后立刻完成）
    process.env.FLEET_AGY_MAX_PARALLEL = '1';
    const agyWaitThenFast = join(scratch, 'agy-wait-fast');
    writeFileSync(agyWaitThenFast, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
if echo "$*" | grep -q "HOLD_FIRST"; then
  for s in 1 2 3 4; do
    sleep 0.4
    printf '{"event":"step_update","step_update":{"step_index":%s,"state":"DONE","step_type":"agent_response","text_delta":"hold"}}\\n' "$s"
  done
  printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000045","status":"SUCCESS","response":"first-ok"}}\\n'
else
  printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000046","status":"SUCCESS","response":"second-ok"}}\\n'
fi
`);
    chmodSync(agyWaitThenFast, 0o755);
    process.env.FLEET_AGY_BIN = agyWaitThenFast;
    const [r1, r2] = await Promise.all([
      runAgy({ prompt: 'HOLD_FIRST', cwd: scratch, agent: true }),
      delay(150).then(() => runAgy({ prompt: 'SECOND_QUEUED', cwd: scratch, agent: true })),
    ]);
    assert.equal(r1.result, 'first-ok');
    assert.equal(r2.result, 'second-ok');
  } finally {
    if (savedIdle === undefined) delete process.env.FLEET_AGY_IDLE_TIMEOUT_S; else process.env.FLEET_AGY_IDLE_TIMEOUT_S = savedIdle;
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    if (savedOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = savedOrder;
    if (savedRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = savedRuns;
    if (savedBin === undefined) delete process.env.FLEET_AGY_BIN; else process.env.FLEET_AGY_BIN = savedBin;
    if (savedMax === undefined) delete process.env.FLEET_AGY_MAX_PARALLEL; else process.env.FLEET_AGY_MAX_PARALLEL = savedMax;
  }
  console.log('PASS - 空闲无输出超时（持续有输出长单不被杀、静默才超时、排队期间不计空闲超时）');

  // 5. agy Carbon / Neon / Helium / Claude Sonnet / Opus 路由与简写
  assert.equal(resolveAgyModel('agy-carbon'), 'gemini-4-carbon-medium');
  assert.equal(resolveAgyModel('agy-carbon', 'low'), 'gemini-4-carbon-low');
  assert.equal(resolveAgyModel('agy-carbon', 'high'), 'gemini-4-carbon-high');
  assert.equal(resolveAgyModel('agy-carbon', 'xhigh'), 'gemini-4-carbon-high');
  assert.equal(resolveAgyModel('agy-neon'), 'gemini-4-neon-high');
  assert.equal(resolveAgyModel('agy-neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(resolveAgyModel('gemini-4-carbon-medium'), 'gemini-4-carbon-medium');
  assert.equal(resolveAgyModel('agy-sonnet'), 'claude-sonnet-5-5-high');
  assert.equal(resolveAgyModel('agy-sonnet', 'low'), 'claude-sonnet-5-5-low');
  assert.equal(resolveAgyModel('agy-opus'), 'claude-opus-5-5-high');
  assert.equal(resolveAgyModel('claude-opus-5-5-medium'), 'claude-opus-5-5-medium');
  assert.equal(resolveAgyModel('claude-opus'), null, 'claude-opus 保留给 Anthropic 官方端点，不得被 agy 别名劫持');
  assert.equal(resolveAgyModel('claude-sonnet'), null, 'claude-sonnet 保留给 Anthropic 官方端点，不得被 agy 别名劫持');
  assert.equal(resolveAgyModel('gemini-4-neon'), null);
  assert.equal(executorOf('agy:claude-sonnet-5-5-high'), 'gemini-sub');
  assert.equal(executorOf('agy:claude-opus-5-5-high'), 'gemini-sub');
  assert.equal(executorOf('agy:gemini-4-carbon-medium'), 'gemini-sub');

  writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
  const goCarbon = go(['new', 'agy-c', '--model', 'agy-carbon', '--auth', 'review', '--action', '只读', '--goal', '用 agy Carbon', '--dry-run']);
  assert.equal(goCarbon.status, 0, goCarbon.stderr);
  assert.match(goCarbon.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--model gemini-4-carbon-medium --wake-on-ask$/m);
  const goNeonExplicit = go(['new', 'agy-n', '--model', 'agy-neon', '--xhigh', '--auth', 'review', '--action', '只读', '--goal', '显式 agy Neon', '--dry-run']);
  assert.equal(goNeonExplicit.status, 0, goNeonExplicit.stderr);
  assert.match(goNeonExplicit.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--model gemini-4-neon-xhigh --wake-on-ask$/m);
  const heliumTiers = ['low', 'medium', 'high', 'xhigh'];
  const heliumModels = ['agy-helium', ...heliumTiers.map(tier => `gemini-helium-${tier}`)];
  for (const model of heliumModels) {
    for (const effort of [undefined, ...heliumTiers]) {
      assert.equal(resolveAgyModel(model, effort), 'gemini-helium-xhigh');
    }
    assert.equal(capKeyOfModel(model), 'agy');
    assert.equal(normalizeMakerKey(model), 'agy');
    assert.equal(orderChannelOfModel(model), 'gemini-sub');
    assert.equal(executorOf(model), 'gemini-sub');
  }
  for (const model of ['gemini-helium', 'gemini-helium-max']) {
    assert.equal(resolveAgyModel(model), null);
    assert.equal(capKeyOfModel(model), null);
    assert.equal(orderChannelOfModel(model), 'gemini');
  }
  for (const [model, ...flags] of [
    ['agy-helium'], ['agy-helium', '--low'], ['agy-helium', '--medium'],
    ['agy-helium', '--high'], ['gemini-helium-medium'],
  ]) {
    const preview = go(['new', 'x', '--to', 'gemini', '--model', model, ...flags,
      '--auth', 'review', '--action', '只读', '--goal', '预览 Helium 派单', '--dry-run']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stderr, /^渠道：gemini-sub$/m);
    assert.match(preview.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--model gemini-helium-xhigh --wake-on-ask$/m);
  }
  const goSonnet = go(['new', 'claude-s', '--to', 'gemini', '--model', 'agy-sonnet', '--auth', 'review', '--action', '只读', '--goal', '用 agy Sonnet', '--dry-run']);
  assert.equal(goSonnet.status, 0, goSonnet.stderr);
  assert.match(goSonnet.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--model claude-sonnet-5-5-high --wake-on-ask$/m);
  const goSonnetLow = go(['new', 'claude-sl', '--to', 'gemini', '--model', 'agy-sonnet', '--low', '--auth', 'review', '--action', '只读', '--goal', '低档 Sonnet', '--dry-run']);
  assert.equal(goSonnetLow.status, 0, goSonnetLow.stderr);
  assert.match(goSonnetLow.stderr, /--model claude-sonnet-5-5-low/);
  const goOpusOmitTo = go(['new', 'claude-o', '--model', 'agy-opus', '--auth', 'review', '--action', '只读', '--goal', '省 --to 派 agy Opus', '--dry-run']);
  assert.equal(goOpusOmitTo.status, 0, goOpusOmitTo.stderr);
  assert.match(goOpusOmitTo.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--model claude-opus-5-5-high --wake-on-ask$/m);
  const goOpusRaw = go(['new', 'claude-or', '--to', 'gemini', '--model', 'claude-opus-5-5-medium', '--auth', 'review', '--action', '只读', '--goal', '原生名 Opus', '--dry-run']);
  assert.equal(goOpusRaw.status, 0, goOpusRaw.stderr);
  assert.match(goOpusRaw.stderr, /--model claude-opus-5-5-medium/);

  // 实跑 mock agy 验证显式 --model 覆盖 FLEET_AGY_MODEL 并记录 agy:claude-*
  const claudeCap = join(scratch, 'agy-claude-args');
  const agyClaudeMock = join(scratch, 'agy-claude-mock');
  writeFileSync(agyClaudeMock, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' "$@" > "${claudeCap}"
printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000055","status":"SUCCESS","response":"agy-claude-ok"}}\\n'
`);
  chmodSync(agyClaudeMock, 0o755);
  const runOpus = spawnSync(process.execPath, [cli, 'copy', '测试 Opus', '--agent-mode', '--model', 'agy-opus', '--attach', '--cwd', scratch], {
    env: cleanEnv({ FLEET_AGY_BIN: agyClaudeMock, FLEET_AGY_MODEL: 'gemini-4-neon-high' }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(runOpus.status, 0, runOpus.stderr);
  assert.match(readFileSync(claudeCap, 'utf8'), /--model\nclaude-opus-5-5-high/);
  assert.doesNotMatch(readFileSync(claudeCap, 'utf8'), /gemini-4-neon-high/);

  const heliumBatch = join(scratch, 'helium-batch.json');
  writeFileSync(heliumBatch, JSON.stringify([{ model: 'gemini-helium-low', prompt: '测试批量 Helium' }]));
  const heliumEnv = extra => cleanEnv({
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    FLEET_AGY_BIN: agyClaudeMock,
    FLEET_AGY_MODEL: 'gemini-4-neon-high',
    FLEET_CODEX_BIN: codexTrap,
    ...extra,
  });
  const expectHelium = (label, executable, args, env = heliumEnv()) => {
    rmSync(claudeCap, { force: true });
    const result = spawnSync(executable, args, { env, cwd: scratch, encoding: 'utf8', timeout: 20000 });
    assert.equal(existsSync(trapHit), false, `${label} 不得启动 Codex`);
    assert.equal(result.status, 0, `${label}: ${result.stderr}\n${result.stdout}`);
    const captured = readFileSync(claudeCap, 'utf8');
    assert.match(captured, /--model\ngemini-helium-xhigh\n/, label);
    return captured;
  };
  for (const [args, envModel] of [
    [['copy', '测试 Helium', '--agent-mode', '--model', 'agy-helium', '--medium']],
    [['bulk', '测试 Helium', '--model', 'gemini-helium-medium', '--medium']],
    [['run', '--prompt', '测试原生 Helium', '--model', 'gemini-helium-low', '--medium']],
    [['copy', '测试环境变量 Helium', '--agent-mode'], 'gemini-helium-medium'],
    [['run-many', '--config', heliumBatch]],
  ]) {
    expectHelium(args[0], process.execPath, [cli, ...args, '--attach'], heliumEnv({ FLEET_AGY_MODEL: envModel }));
  }
  const codeName = 'helium-code';
  expectHelium('code', process.execPath, [cli, 'code', '测试 Helium 编码', '--name', codeName, '--model', 'agy-helium', '--medium']);
  const stateFor = predicate => readdirSync(runs)
    .filter(name => /^\d.*-detach-[a-f0-9]{8}\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(runs, name), 'utf8')))
    .find(predicate);
  const original = stateFor(row => row.name === codeName);
  assert.equal(original.model, 'agy:gemini-helium-xhigh');
  assert.equal(original.tier, 'xhigh');
  const resumed = expectHelium('resume', process.execPath, [cli, 'resume', original.runId, '--medium']);
  assert.ok(resumed.includes(`--conversation\n${original.sessionId}\n`));
  assert.equal(stateFor(row => row.resumedFrom === original.runId).tier, 'xhigh');

  const local = ['--on', 'local', '--local-reason', 'test'];
  const taskName = 'helium-relaunch';
  expectHelium('new', fleetGo, ['new', taskName, '--to', 'gemini', '--model', 'agy-helium', '--high',
    '--auth', 'review', '--action', '只读', '--goal', '验证 Helium 派单', ...local]);
  const dispatched = stateFor(row => row.name === taskName);
  assert.equal(dispatched.tier, 'xhigh');
  const relaunched = expectHelium('relaunch 原会话', fleetGo, ['relaunch', taskName, '--medium', ...local]);
  assert.ok(relaunched.includes(`--conversation\n${dispatched.sessionId}\n`));
  expectHelium('relaunch 新会话', fleetGo, ['relaunch', taskName, '--model', 'gemini-helium-medium', '--medium', ...local]);

  rmSync(claudeCap, { force: true });
  const codexMedium = spawnSync(process.execPath, [cli, 'code', '普通 Codex 编码', '--medium', '--attach', '--cwd', scratch],
    { env: heliumEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(existsSync(trapHit), true, codexMedium.stderr);
  assert.equal(existsSync(claudeCap), false, '普通 code --medium 不得走 agy');
  rmSync(trapHit, { force: true });

  // Explicit --model agy-neon preserves tool and copy-voice behavior on agy; explicit --model apily-neon NEVER rewrites to agy-neon!
  for (const [args, needsTools] of [
    [['run', '--model', 'bailian-qwen4-max', '--model', 'agy-neon', '--agent-mode', '--prompt', '检查文件'], true],
    [['copy', '检查文件', '--model', 'agy-neon', '--type', 'work', '--agent-mode'], true],
    [['copy', '复核文案', '--model', 'agy-neon', '--type', 'copy', '--review', '--agent-mode'], true],
    [['copy', '起草文案', '--model', 'agy-neon', '--type', 'copy'], false],
  ]) {
    const agyExplicit = spawnSync(process.execPath, [cli, ...args, '--attach', '--cwd', scratch], {
      env: cleanEnv({ FLEET_AGY_BIN: agyClaudeMock }),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(agyExplicit.status, 0, agyExplicit.stderr);
    const argv = readFileSync(claudeCap, 'utf8');
    assert.match(argv, /--model\ngemini-4-neon-high/);
    assert.equal(argv.includes('--dangerously-skip-permissions'), needsTools, args.join(' '));
    assert.equal(argv.includes('COPY VOICE'), !needsTools, args.join(' '));
  }

  // Explicit --model apily-neon in run, copy, and run-many strictly stays on Apily and never calls agy.
  rmSync(agyTrapHit, { force: true });
  for (const args of [
    ['run', '--model', 'apily-neon', '--prompt', '检查文件', '--models-config', mockModels],
    ['copy', '检查文件', '--model', 'apily-neon', '--type', 'work', '--models-config', mockModels],
  ]) {
    const r = spawnSync(process.execPath, [cli, ...args, '--attach', '--cwd', scratch], {
      env: cleanEnv({ FLEET_AGY_BIN: agyTrap }),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(existsSync(agyTrapHit), false, `${args.join(' ')} 点名 apily-neon 绝不得改走 agy`);
    assert.match(r.stdout + r.stderr, /TEST_MOCK_APILY_KEY/, `${args.join(' ')} 应直接走 Apily 路径`);
  }

  const batch = join(scratch, 'explicit-neon-batch.json');
  writeFileSync(batch, JSON.stringify([{ model: 'apily-neon', prompt: '检查文件', type: 'work' }]));
  const explicitBatch = spawnSync(process.execPath, [cli, 'run-many', '--config', batch, '--models-config', mockModels, '--attach', '--cwd', scratch], {
    env: cleanEnv({ FLEET_AGY_BIN: agyTrap }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(existsSync(agyTrapHit), false, 'run-many 点名 apily-neon 绝不得改走 agy');
  assert.match(explicitBatch.stdout + explicitBatch.stderr, /TEST_MOCK_APILY_KEY/);

  // Explicit --model apily-neon honors its own channel stop-order (apily), never blocked by gemini-sub normal.
  for (const [apilyState, until, expectStopped] of [
    ['正常', '用户另说', false],
    ['省着用', '用户另说', false],
    ['停用', '2020-01-01', false],
    ['停用', '2099-01-01', true],
  ]) {
    writeOrder([['gemini-sub', '正常', '用户另说'], ['apily', apilyState, until]]);
    const managed = spawnSync(process.execPath, [cli, 'run', '--model', 'apily-neon', '--prompt', '测试 apily 门禁',
      '--models-config', join(root, 'models.config.json'), '--attach', '--cwd', scratch, '--json'], {
      env: cleanEnv({ FLEET_AGY_BIN: agyTrap }), encoding: 'utf8', timeout: 20000,
    });
    assert.equal(managed.status, 1, managed.stderr);
    assert.equal(existsSync(agyTrapHit), false, 'apily 门禁绝不得改走 agy');
    if (expectStopped) {
      assert.match(managed.stdout + managed.stderr, /调遣令把 apily 设为「停用」/, `${apilyState} ${until}`);
    } else {
      assert.match(managed.stdout, /未找到 Apily 托管凭据/, `${apilyState} ${until}`);
    }
  }
  writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
  console.log('PASS - 点名 agy-neon 走订阅，点名 apily-neon 走 Apily 接口绝不改走 agy 且独立校验 apily 停用令');

  // 6. 回归：--to claude --tier opus / sonnet 必须走 Anthropic SDK（带完整工具），绝不误路由到 agy 纯文本模式
  const goClaudeOpus = go(['new', 'claude-api-opus', '--to', 'claude-api', '--tier', 'opus', '--auth', 'review', '--action', '只读', '--goal', '验证官方 Claude Opus 路由与工具', '--dry-run']);
  assert.equal(goClaudeOpus.status, 0, goClaudeOpus.stderr);
  assert.match(goClaudeOpus.stderr, /将执行：fleet opus /);
  assert.doesNotMatch(goClaudeOpus.stderr, /将执行：fleet copy /);

  const mockAnthropic = await startMockAnthropicServer();
  try {
    const claudeCfg = join(scratch, 'claude-models.json');
    writeFileSync(claudeCfg, JSON.stringify({
      'claude-opus': { baseURL: mockAnthropic.baseURL, model: 'opus', apiKeyEnv: 'ANTHROPIC_CREDIT_API_KEY', authHeader: 'x-api-key', subagentModel: 'opus' },
      'claude-sonnet': { baseURL: mockAnthropic.baseURL, model: 'sonnet', apiKeyEnv: 'ANTHROPIC_CREDIT_API_KEY', authHeader: 'x-api-key', subagentModel: 'sonnet' },
    }));
    const claudeAgyTrapHit = join(scratch, 'claude-agy-trap-hit');
    const claudeAgyTrap = join(scratch, 'claude-agy-trap');
    writeFileSync(claudeAgyTrap, `#!/bin/sh\necho hit > "${claudeAgyTrapHit}"\nexit 1\n`);
    chmodSync(claudeAgyTrap, 0o755);

    const runAsync = (args, env) => new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { env, cwd: scratch });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error(`timeout: ${args.join(' ')}`)); }, 30000);
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('close', status => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
    });

    for (const tier of ['opus', 'sonnet']) {
      const beforeReqs = mockAnthropic.receivedRequests.length;
      const runClaudeApi = await runAsync([tier, `测试 ${tier} 工具链路`, '--attach', '--cwd', scratch, '--models-config', claudeCfg, '--full'], cleanEnv({
        ANTHROPIC_CREDIT_API_KEY: 'fixture-claude-credit-key',
        FLEET_AGY_BIN: claudeAgyTrap,
      }));
      assert.equal(runClaudeApi.status, 0, `fleet ${tier} failed: ${runClaudeApi.stderr}\n${runClaudeApi.stdout}`);
      assert.equal(existsSync(claudeAgyTrapHit), false, `fleet ${tier} 绝不能被劫持到 agy`);
      const msgReqs = mockAnthropic.receivedRequests.slice(beforeReqs).filter(r => r.url?.startsWith('/v1/messages') && !r.url.includes('count_tokens'));
      assert.ok(msgReqs.length >= 1, `fleet ${tier} 必须命中 Anthropic SDK /v1/messages`);
      assert.ok(Array.isArray(msgReqs[0].body?.tools) && msgReqs[0].body.tools.length > 0, `fleet ${tier} 必须携带工具定义（非纯文本模式）`);
    }
  } finally {
    await mockAnthropic.close();
  }
  console.log('PASS - agy Carbon/Neon/Claude 路由与 --to claude --tier opus/sonnet 官方 SDK 工具链路回归');

  // 7. agy 两个额度池分开：模拟 Claude 池 429 "Third-party quota reached"，只停用 agy-claude，agy 默认 Gemini 路由照常自动选中
  writeOrder([['gemini-sub', '正常'], ['agy-claude', '正常'], ['apily', '正常'], ['codex', '正常']]);
  const agyThirdParty429 = join(scratch, 'agy-third-party-429');
  writeFileSync(agyThirdParty429, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' 'error: RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 63h28m56s.' 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 63h28m56s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":false}' >&2
exit 1
`);
  chmodSync(agyThirdParty429, 0o755);
  const tpRuns = join(scratch, 'runs-third-party-429');
  mkdirSync(tpRuns, { recursive: true });
  const tpFail = spawnSync(process.execPath, [cli, 'copy', '触发第三方池 429', '--model', 'agy-sonnet', '--attach', '--cwd', scratch], {
    env: cleanEnv({ AGENT_FLEET_RUNS_DIR: tpRuns, FLEET_AGY_BIN: agyThirdParty429 }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(tpFail.status, 1);
  const orderAfterTp = readFileSync(orderFile, 'utf8');
  assert.match(orderAfterTp, /\| agy-claude \| 停用 \|.*Third-party quota reached/, orderAfterTp);
  assert.match(orderAfterTp, /\| gemini-sub \| 正常 \|/, `Third-party 429 绝不得停用 gemini-sub:\n${orderAfterTp}`);

  // 此时不点名派单仍优先选中 Apily Neon（apily 停用时落到 agy Gemini 池），--model agy-carbon 照常无停用警告，--model agy-sonnet 报错拒绝且不改派
  const autoAfterTp = go(['new', 'auto-after-tp429', '--goal', '验证第三方池 429 不影响默认路由', '--dry-run']);
  assert.equal(autoAfterTp.status, 0, autoAfterTp.stderr);
  assert.match(autoAfterTp.stderr, /自动选 Apily Neon（Apily 接口）/, autoAfterTp.stderr);
  const carbonAfterTp = go(['new', 'carbon-after-tp429', '--model', 'agy-carbon', '--auth', 'review', '--action', '只读', '--goal', 'Carbon 照常', '--dry-run']);
  assert.equal(carbonAfterTp.status, 0, carbonAfterTp.stderr);
  assert.doesNotMatch(carbonAfterTp.stderr, /停用/, carbonAfterTp.stderr);
  const sonnetAfterTp = go(['new', 'sonnet-after-tp429', '--model', 'agy-sonnet', '--auth', 'review', '--action', '只读', '--goal', 'Sonnet 报错拒绝', '--dry-run']);
  assert.equal(sonnetAfterTp.status, 1, sonnetAfterTp.stderr);
  assert.match(sonnetAfterTp.stderr, /调遣令把 agy-claude 设为「停用」/, sonnetAfterTp.stderr);
  assert.doesNotMatch(sonnetAfterTp.stderr, /改派到/, sonnetAfterTp.stderr);
  console.log('PASS - agy 双额度池隔离（Third-party 429 只停用 agy-claude，默认路由与 agy-carbon 照常，点名 agy-sonnet 报错不改派）');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
