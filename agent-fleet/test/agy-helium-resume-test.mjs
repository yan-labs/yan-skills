import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'agy-helium-resume-'));

try {
  const runs = join(scratch, 'runs');
  const fleetHome = join(scratch, 'home', '.agent-fleet');
  mkdirSync(runs);
  mkdirSync(fleetHome, { recursive: true });
  const order = join(fleetHome, 'dispatch-order.md');
  writeFileSync(order, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | 测试 |\n');

  const agy = join(scratch, 'agy');
  const codex = join(scratch, 'codex');
  const agyArgs = join(scratch, 'agy-args');
  const codexArgs = join(scratch, 'codex-args');
  const conversationId = '00000000-0000-0000-0000-000000000055';
  writeFileSync(agy, `#!/bin/sh
if [ "$1" = conversations ]; then printf 'ID  SIZE\\n'; exit 0; fi
printf '%s\\n' "$@" > "$AGY_CAPTURE"
printf '%s\\n' '{"event":"result","result":{"conversation_id":"${conversationId}","status":"SUCCESS","response":"完成：Helium"}}'
`, { mode: 0o755 });
  writeFileSync(codex, `#!/bin/sh
printf '%s\\n' "$@" > "$CODEX_CAPTURE"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    printf '%s\\n' '完成：Codex' > "$2"
    break
  fi
  shift
done
printf '%s\\n' '{"type":"thread.started","thread_id":"codex-medium-thread"}' '{"type":"item.completed","item":{"type":"agent_message","text":"完成：Codex"}}' '{"type":"turn.completed","usage":{}}'
`, { mode: 0o755 });

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:FLEET_|AGENT_FLEET_)/.test(key))),
    HOME: join(scratch, 'home'),
    CODEX_HOME: join(scratch, 'codex-home'),
    AGENT_FLEET_RUNS_DIR: runs,
    AGENT_FLEET_ORDER_FILE: order,
    FLEET_AGY_BIN: agy,
    FLEET_CODEX_BIN: codex,
    FLEET_CODEX_BACKEND: 'exec',
    FLEET_NO_ARCHIVE_SWEEP: '1',
    AGY_CAPTURE: agyArgs,
    CODEX_CAPTURE: codexArgs,
  };
  const withHelium = { ...env, FLEET_AGY_MODEL: 'gemini-helium-medium' };
  const run = (args, { env: childEnv = env, status = 0 } = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: scratch, env: childEnv, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, status, result.error || result.stderr || result.stdout);
    return result;
  };
  const readRecord = name => JSON.parse(readFileSync(join(runs, name), 'utf8'));
  const stateFor = name => readdirSync(runs)
    .filter(file => /-detach-[a-f0-9]{8}\.json$/.test(file))
    .map(readRecord)
    .find(row => row.name === name);
  const heliumModel = 'agy:gemini-helium-xhigh';

  run(['copy', '用环境变量选择 Helium', '--agent-mode', '--name', 'from-env'], { env: withHelium });
  assert.match(readFileSync(agyArgs, 'utf8'), /--model\ngemini-helium-xhigh\n/);
  const original = stateFor('from-env');
  for (const record of [original, readRecord(`${original.runId}.pid.json`)]) {
    assert.equal(record.model, heliumModel);
    assert.equal(record.route, heliumModel);
    assert.equal(record.sessionId, conversationId);
  }

  for (const [options, childEnv] of [[['--medium'], withHelium], [[], env]]) {
    rmSync(agyArgs);
    run(['resume', original.runId, ...options], { env: childEnv });
    const captured = readFileSync(agyArgs, 'utf8');
    assert.match(captured, /--model\ngemini-helium-xhigh\n/);
    assert.ok(captured.includes(`--conversation\n${conversationId}\n`));
  }
  assert.equal(existsSync(codexArgs), false);

  rmSync(agyArgs);
  run(['code', '用 Codex 建立可续跑会话', '--medium', '--name', 'codex-medium']);
  const codexRun = stateFor('codex-medium');
  assert.equal(codexRun.sessionId, 'codex-medium-thread');
  assert.equal(existsSync(agyArgs), false);
  rmSync(codexArgs);
  const rejected = run(['resume', codexRun.runId, '用 Helium 续跑', '--model', 'agy-helium', '--medium'], { status: 1 });
  assert.match(rejected.stderr, /请用 Helium 新开任务/);
  assert.equal(existsSync(codexArgs), false, '跨渠道续跑不得启动 Codex');
  assert.equal(existsSync(agyArgs), false, '跨渠道续跑不得启动 agy');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
