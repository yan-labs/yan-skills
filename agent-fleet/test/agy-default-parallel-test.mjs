import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { agyMaxParallel, DEFAULT_AGY_MAX_PARALLEL, runAgy } from '../src/agy-runner.mjs';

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
  for (const k of ['FLEET_DETACHED_RUN_ID', 'FLEET_DETACHED_BATCH', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_AGY_MAX_PARALLEL', 'FLEET_AGY_MODEL', 'FLEET_CODE_CAPACITY', 'FLEET_LIGHT_CAPACITY', 'FLEET_SLOT_CAPACITY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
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
  // 1. 默认并发上限为 10，且多席位锁真能同时跑 10 单（用文件屏障证明 10 个进程同时持有席位）
  assert.equal(DEFAULT_AGY_MAX_PARALLEL, 10);
  assert.equal(agyMaxParallel({}), 10);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '' }), 10);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: 'invalid' }), 10);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '6' }), 6);

  writeOrder([['gemini-sub', '正常'], ['apily', '正常']]);
  const barrierDir = join(scratch, 'barrier10');
  mkdirSync(barrierDir, { recursive: true });
  const agyBarrier = join(scratch, 'agy-barrier10');
  writeFileSync(agyBarrier, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
touch "${barrierDir}/$$"
i=0
while [ $i -lt 100 ]; do
  n=$(ls -1 "${barrierDir}" | wc -l | tr -d ' ')
  if [ "$n" -ge 10 ]; then
    printf '{"event":"result","result":{"conversation_id":"00000000-0000-0000-0000-000000000010","status":"SUCCESS","response":"parallel-10-ok"}}\\n'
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
  const savedModel = process.env.FLEET_AGY_MODEL;
  try {
    process.env.TMPDIR = lockTmp;
    process.env.AGENT_FLEET_ORDER_FILE = orderFile;
    process.env.AGENT_FLEET_RUNS_DIR = runs;
    process.env.FLEET_AGY_BIN = agyBarrier;
    delete process.env.FLEET_AGY_MAX_PARALLEL;
    delete process.env.FLEET_AGY_MODEL;
    const results10 = await Promise.all(Array.from({ length: 10 }, (_, idx) => runAgy({
      prompt: `parallel-${idx}`,
      cwd: scratch,
      agent: true,
    })));
    assert.equal(results10.every(r => r?.ok && r.result === 'parallel-10-ok'), true, '默认 10 席位应全部同时进入并完成');
    const lockFiles = readdirSync(lockTmp).filter(f => /^fleet-agy(?:-\d+)?\.lock$/.test(f)).sort();
    assert.equal(lockFiles.length, 10, `应创建 10 个独立席位锁文件，实际: ${lockFiles.join(', ')}`);
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    if (savedOrder === undefined) delete process.env.AGENT_FLEET_ORDER_FILE; else process.env.AGENT_FLEET_ORDER_FILE = savedOrder;
    if (savedRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = savedRuns;
    if (savedBin === undefined) delete process.env.FLEET_AGY_BIN; else process.env.FLEET_AGY_BIN = savedBin;
    if (savedMax === undefined) delete process.env.FLEET_AGY_MAX_PARALLEL; else process.env.FLEET_AGY_MAX_PARALLEL = savedMax;
    if (savedModel === undefined) delete process.env.FLEET_AGY_MODEL; else process.env.FLEET_AGY_MODEL = savedModel;
  }
  console.log('PASS - agy 默认并发上限 10（10 单同时过屏障、10 个席位锁）');

  // 2. 席位满时排队明确提示 + fleet status 清楚显示 queued 及原因，释放后自动执行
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
    FLEET_AGY_MAX_PARALLEL: '2',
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
  // 等待第 3 单落盘 agyQueue.waiting = true
  const statusJson = await waitFor(() => {
    const r = spawnSync(process.execPath, [cli, 'status', '--running', '--json', '--fresh'], { env: qEnv, encoding: 'utf8', timeout: 20000 });
    if (r.status !== 0) return null;
    const rows = JSON.parse(r.stdout);
    const queued = rows.filter(x => x.state === 'queued' && x.agyQueue?.waiting);
    const running = rows.filter(x => x.state === 'running');
    return queued.length === 1 && running.length === 2 ? rows : null;
  });
  const queuedRow = statusJson.find(x => x.state === 'queued');
  assert.equal(queuedRow.agyQueue.limit, 2);
  const statusHuman = spawnSync(process.execPath, [cli, 'status', '--running', '--fresh'], { env: qEnv, encoding: 'utf8', timeout: 20000 });
  assert.equal(statusHuman.status, 0, statusHuman.stderr);
  assert.match(statusHuman.stdout, /queued[^\n]*排队=agy席位满\(2\/2\)/, statusHuman.stdout);
  const queuedLog = readFileSync(join(queueRuns, `${queuedRow.runId}.log`), 'utf8');
  assert.match(queuedLog, /席位已满（2\/2），排队等待空闲席位/);
  assert.match(queuedLog, /"method":"fleet\/queued"/);
  assert.doesNotMatch(queuedLog, /__FLEET_AGY_SEAT__/);

  // 放行，3 单全部应完成
  writeFileSync(releaseGate, 'go');
  for (const id of qIds) {
    const w = spawnSync(process.execPath, [cli, 'wait', id, '--timeout', '20'], { env: qEnv, encoding: 'utf8', timeout: 25000 });
    assert.equal(w.status, 0, `wait ${id}: ${w.stderr}\n${w.stdout}`);
  }
  const doneLog = readFileSync(join(queueRuns, `${queuedRow.runId}.log`), 'utf8');
  assert.match(doneLog, /已取得席位 #\d\/2（排队 /);
  console.log('PASS - 席位满排队提示、fleet status 显示 queued 及原因、释放后自动恢复执行');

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

  // 3a. agy 正常时：不点名 / --for / --scene snapshot-patrol 全部自动选 agy，不选 GPT
  for (const [label, args, input] of [
    ['不点名', ['new', 'auto-plain', '--goal', '实现功能', '--dry-run'], ''],
    ['--for 复核', ['new', 'auto-rev', '--for', 'mk-agy-base', '--goal', '复核', '--dry-run'], ''],
    ['--scene snapshot-patrol', ['new', 'auto-patrol', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n'],
  ]) {
    const r = go(args, input);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /自动选 Gemini（agy）/, `${label}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /GPT|codex|fleet code/i, `${label}: ${r.stderr}`);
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

  // 3c. 额度用尽后：不点名 / --for / --scene snapshot-patrol 全部自动落到 apily-neon --xhigh，绝不选 codex/gpt
  for (const [label, args, input] of [
    ['不点名（额度用尽）', ['new', 'auto-plain-fb', '--goal', '实现功能', '--dry-run'], ''],
    ['--for 复核（额度用尽）', ['new', 'auto-rev-fb', '--for', 'mk-agy-base', '--goal', '复核', '--dry-run'], ''],
    ['--scene snapshot-patrol（额度用尽）', ['new', 'auto-patrol-fb', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n'],
  ]) {
    const r = go(args, input);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /自动选 Gemini Neon/, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /跳过 Gemini（agy）：调遣令停用 gemini-sub/, `${label}: ${r.stderr}`);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--xhigh[^\n]*--model apily-neon/, `${label}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /GPT|codex|fleet code/i, `${label}: ${r.stderr}`);
  }

  // 3d. 裸 fleet code：agy 正常时走 agy（agent 模式 + 许愿块），绝不调用 codex；agy 停用时自动切 apily-neon --xhigh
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

  writeOrder([['gemini-sub', '正常'], ['apily', '正常'], ['codex', '正常']]);
  const codeAgy = spawnSync(process.execPath, [cli, 'code', '修复登录逻辑', '--attach', '--cwd', scratch], {
    env: cleanEnv({ FLEET_AGY_BIN: agyCodeMock, FLEET_CODEX_BIN: codexTrap }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(codeAgy.status, 0, codeAgy.stderr);
  assert.equal(existsSync(trapHit), false, '裸 fleet code 不得调用 codex');
  const capturedArgs = readFileSync(agyCapture, 'utf8');
  assert.match(capturedArgs, /--output-format\nstream-json/);
  assert.match(capturedArgs, /--dangerously-skip-permissions/);
  assert.match(capturedArgs, /修复登录逻辑/);
  assert.match(capturedArgs, /## 许愿式高目标/);

  // 裸 fleet code 在 gemini-sub 停用时：自动改走 apily-neon（xhigh），不调用 codex 也不调用 agy
  writeOrder([['gemini-sub', '停用', '2099-12-10T22:00+08:00', '自动：额度用尽'], ['apily', '正常'], ['codex', '正常']]);
  const agyTrap = join(scratch, 'agy-trap');
  const agyTrapHit = join(scratch, 'agy-trap-hit');
  writeFileSync(agyTrap, `#!/bin/sh\necho hit > "${agyTrapHit}"\nexit 98\n`);
  chmodSync(agyTrap, 0o755);
  // 用自定义 models-config（指向无效本地端口或缺少凭据），只要验证确实路由到了 apily-neon（--xhigh）且未碰 agy/codex
  const mockModels = join(scratch, 'models.json');
  writeFileSync(mockModels, JSON.stringify({
    'apily-neon': {
      baseURL: 'http://127.0.0.1:1',
      model: 'gemini-4-neon',
      apiKeyEnv: 'TEST_MOCK_APILY_KEY',
      authHeader: 'x-api-key',
    },
  }));
  const codeFallback = spawnSync(process.execPath, [cli, 'code', '修复登录逻辑', '--attach', '--cwd', scratch, '--models-config', mockModels], {
    env: cleanEnv({ FLEET_AGY_BIN: agyTrap, FLEET_CODEX_BIN: codexTrap }),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.match(codeFallback.stderr, /提示：调遣令停用 gemini-sub.*fleet code 自动改走 apily-neon（xhigh）/, codeFallback.stderr);
  assert.match(codeFallback.stdout + codeFallback.stderr, /TEST_MOCK_APILY_KEY/, '确实进入了 apily-neon 模型解析路径');
  assert.equal(existsSync(trapHit), false, 'agy 停用时 fleet code 也不得回退到 codex');
  assert.equal(existsSync(agyTrapHit), false, 'agy 停用时 fleet code 应直接落到 apily-neon');

  console.log('PASS - 自动选人与额度用尽模拟（不点名 / --for / --scene snapshot-patrol / fleet code 全部 agy 优先 → apily-neon --xhigh，不选 GPT）');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
