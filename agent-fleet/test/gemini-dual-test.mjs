import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runAgy, agyTimeout } from '../src/agy-runner.mjs';
import { runGeminiApi } from '../src/gemini-api-runner.mjs';

const dir = mkdtempSync(join(tmpdir(), 'fleet-gemini-test-'));
try {
process.env.AGENT_FLEET_ORDER_FILE = join(dir, 'order.md');
writeFileSync(process.env.AGENT_FLEET_ORDER_FILE, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
process.env.AGENT_FLEET_RUNS_DIR = join(dir, 'runs');
process.env.FLEET_AGY_BIN = join(dir, 'agy');
delete process.env.FLEET_AGY_MODEL;
const stub = text => { writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh\nprintf '%s\\n' '${text}'\n`); chmodSync(process.env.FLEET_AGY_BIN, 0o755); };
process.env.FLEET_TEST_SECRET = 'fixture-secret';
process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh\n[ -z "$FLEET_TEST_SECRET" ] && [ -z "$HTTPS_PROXY" ] || exit 1\nprintf '%s\\n' '完成：示例文案'\n`);
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
assert.equal((await runAgy({ prompt:'hello', cwd:dir, noVoice:true })).result, '完成：示例文案');
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh
printf '%s\\n' "$@" > '${dir}/args'
printf '完成'
`);
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
await runAgy({ prompt:'写 REPORT 文件', cwd:dir, noVoice:true, effort:'xhigh' });
const args = readFileSync(join(dir, 'args'), 'utf8');
assert.match(args, /--disable-slash-commands/);
assert.match(args, /直接在回复中给出最终文本，不读写文件、不调用工具/);
assert.match(args, /REPORT 由调用方回填/);
assert.match(args, /--effort\nxhigh/);
assert.doesNotMatch(args, /--model|dangerously-skip-permissions/);
await runAgy({ prompt:'执行', cwd:dir, agent:true });
const agentArgs = readFileSync(join(dir, 'args'), 'utf8');
assert.doesNotMatch(agentArgs, /--disable-slash-commands/);
assert.match(agentArgs, /按 brief 授权范围执行/);
assert.doesNotMatch(agentArgs, /不提交、不推送/);
process.env.FLEET_AGY_MODEL = 'gemini-4-neon-high';
await runAgy({ prompt:'写 REPORT 文件', cwd:dir, noVoice:true, effort:'xhigh' });
const modelArgs = readFileSync(join(dir, 'args'), 'utf8');
assert.match(modelArgs, /--model\ngemini-4-neon-high/);
assert.doesNotMatch(modelArgs, /--effort/);
delete process.env.FLEET_AGY_MODEL;
// 验证 agy agent 模式：插话会中断当前回合，并按启动前后会话差集续接本单会话
const sayRunId = '2026-12-01T00-00-00-000Z-agy-say-test';
const sayCalls = join(dir, 'agy-say-calls.log');
const convs = join(dir, 'agy-convs.txt');
writeFileSync(convs, 'ID  SIZE\n11111111-1111-1111-1111-111111111111  1 MB  2026-11-28 04:21  idle  旧会话\n');
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh
if [ "$1" = conversations ]; then cat '${convs}'; exit 0; fi
printf '%s\\n' "$@" >> '${sayCalls}'
printf -- '---TURN---\\n' >> '${sayCalls}'
if echo "$*" | grep -q -- "--conversation"; then
  printf '已收到插话并完成\\n'
else
  printf '22222222-2222-2222-2222-222222222222  1 MB  2026-12-01 13:41  running  本单\\n' >> '${convs}'
  trap 'printf "回合被中断\\n"; exit 130' INT
  printf '首轮进展\\n'
  i=0; while [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
fi
`);
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
process.env.FLEET_DETACHED_RUN_ID = sayRunId;
try {
  const startedSay = Date.now();
  const runningAgy = runAgy({ prompt: '长任务', cwd: dir, agent: true });
  setTimeout(() => {
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${sayRunId}.inbox`), JSON.stringify({ type: 'say', text: '请改用更稳妥方案' }) + '\n');
  }, 600);
  const sayRes = await runningAgy;
  assert.equal(sayRes.ok, true);
  assert.match(sayRes.result, /已收到插话并完成/);
  assert.equal(sayRes.sessionId, '22222222-2222-2222-2222-222222222222');
  const recordedCalls = readFileSync(sayCalls, 'utf8');
  assert.match(recordedCalls, /--conversation\n22222222-2222-2222-2222-222222222222/);
  assert.doesNotMatch(recordedCalls, /--continue/);
  assert.match(recordedCalls, /请改用更稳妥方案/);
  assert.ok(Date.now() - startedSay < 3500, '插话应中断当前回合而不是等它跑完');
} finally {
  delete process.env.FLEET_DETACHED_RUN_ID;
}
// 有歧义（同时新增两个会话）时不续接，插话写进结果交派单方
const ambiguousRunId = '2026-12-01T00-00-00-000Z-agy-say-ambiguous';
writeFileSync(convs, 'ID  SIZE\n');
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh
if [ "$1" = conversations ]; then cat '${convs}'; exit 0; fi
printf '33333333-3333-3333-3333-333333333333  1 MB  x  running  a\\n44444444-4444-4444-4444-444444444444  1 MB  x  running  b\\n' >> '${convs}'
sleep 0.5; printf '首轮完成\\n'
`);
process.env.FLEET_DETACHED_RUN_ID = ambiguousRunId;
try {
  const running = runAgy({ prompt: '长任务', cwd: dir, agent: true });
  setTimeout(() => writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${ambiguousRunId}.inbox`), JSON.stringify({ type: 'say', text: '换个方向' }) + '\n'), 150);
  const res = await running;
  assert.equal(res.ok, true);
  assert.match(res.result, /插话未投递.*换个方向/s);
  assert.equal(res.sessionId, null);
} finally {
  delete process.env.FLEET_DETACHED_RUN_ID;
}
const fallbackHome = join(dir, 'fallback-home');
mkdirSync(join(fallbackHome, '.local', 'bin'), { recursive: true });
writeFileSync(join(fallbackHome, '.local', 'bin', 'agy'), '#!/bin/sh\nprintf "来自兜底路径\\n"\n');
chmodSync(join(fallbackHome, '.local', 'bin', 'agy'), 0o755);
const savedBin = process.env.FLEET_AGY_BIN;
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
try {
  delete process.env.FLEET_AGY_BIN;
  process.env.HOME = fallbackHome;
  process.env.PATH = '/usr/bin:/bin';
  assert.equal((await runAgy({ prompt:'hello', cwd:dir, noVoice:true })).result, '来自兜底路径');
} finally {
  process.env.FLEET_AGY_BIN = savedBin;
  process.env.HOME = savedHome;
  process.env.PATH = savedPath;
}
stub('authentication required');
assert.equal(await runAgy({ prompt:'hello', cwd:dir, noVoice:true }), null);
writeFileSync(process.env.FLEET_AGY_BIN, '#!/bin/sh\necho "token=fixture-secret failure-detail" >&2\nexit 1\n');
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
process.env.FLEET_DETACHED_RUN_ID = '2026-11-27T00-00-00-000Z-detach-deadbeef';
try {
  assert.equal(await runAgy({ prompt:'hello', cwd:dir, noVoice:true }), null);
} finally {
  delete process.env.FLEET_DETACHED_RUN_ID;
}
const detachLog = readFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, '2026-11-27T00-00-00-000Z-detach-deadbeef.log'), 'utf8');
assert.match(detachLog, /agy 失败摘要:.*failure-detail/);
assert.doesNotMatch(detachLog, /fixture-secret/);
writeFileSync(join(dir, 'agy'), '#!/bin/sh\nsleep 3\n');
chmodSync(join(dir, 'agy'), 0o755);
process.env.FLEET_AGY_BIN = join(dir, 'agy');
process.env.FLEET_AGY_TIMEOUT_S = '1';
await assert.rejects(runAgy({ prompt:'slow', cwd:dir, agent:true }), /超时 1 秒/);
delete process.env.FLEET_AGY_TIMEOUT_S;

stub('quota exhausted 429');
assert.equal(await runAgy({ prompt:'hello', cwd:dir, noVoice:true }), null);
assert.match(readFileSync(process.env.AGENT_FLEET_ORDER_FILE, 'utf8'), /gemini-sub.*停用/);
console.log('agy: success, fallback bin, detach failure summary, authentication fallback, quota fallback and order OK');
process.env.FLEET_GEMINI_API_BIN = join(dir, 'gemini-api');
writeFileSync(process.env.FLEET_GEMINI_API_BIN, '#!/bin/sh\nprintf \'%s\\n\' \'{"dry_run":true}\'\n');
chmodSync(process.env.FLEET_GEMINI_API_BIN, 0o755);
for (const kind of ['image','video','research','analyze']) {
  const r = runGeminiApi(kind, { prompt:'test', input:kind === 'analyze' ? new URL('../package.json', import.meta.url).pathname : undefined, dryRun:true });
  assert.equal(r.error, undefined, `${kind}: ${r.error}`);
  assert.equal(JSON.parse(r.output).dry_run, true);
}
delete process.env.GEMINI_API_KEY;
assert.equal(runGeminiApi('image', { prompt:'test' }).unavailable, true);
console.log('gemini-api: image/video/research/analyze dry-run and no-key unavailable OK');
const kollab = join(dir, 'kollab');
writeFileSync(kollab, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/kollab-args'\nprintf \'%s\\n\' \'{"data":{"status":"ok","local_path":"mock.png"}}'\n`);
chmodSync(kollab, 0o755);
const cli = new URL('../bin/agent-fleet.mjs', import.meta.url).pathname;
const home = join(dir, 'home');
mkdirSync(join(home, '.agent-fleet'), { recursive:true });
writeFileSync(join(home, '.agent-fleet', '.env'), 'GEMINI_API_KEY=fixture-home-key\n');
const homeEnv = { ...process.env, HOME:home };
delete homeEnv.GEMINI_API_KEY;
const fromHome = spawnSync(process.execPath, [cli, 'media', 'run', 'image', '--provider', 'gemini-api', '--prompt', 'test'], { encoding:'utf8', env:homeEnv });
assert.equal(fromHome.status, 0, fromHome.stderr);
assert.match(fromHome.stdout, /dry_run/);
const fallback = spawnSync(process.execPath, [cli, 'media', 'run', 'image', '--provider', 'gemini-api', '--prompt', 'test'], { encoding:'utf8', env:{ ...process.env, PATH:`${dir}:${process.env.PATH}`, GEMINI_API_KEY:'' } });
assert.equal(fallback.status, 1, fallback.stderr);
assert.match(fallback.stderr, /改派/);
assert.equal(existsSync(join(dir, 'kollab-args')), false);
console.log('fleet media: no-key Kollab fallback OK');

} finally { rmSync(dir, { recursive: true, force: true }); }

assert.equal(agyTimeout({ taskType: 'research', override: '' }), '3600');
assert.equal(agyTimeout({ agent: true, taskType: 'work', override: '' }), '3600');
assert.equal(agyTimeout({ taskType: 'copy', override: '' }), '600');
assert.equal(agyTimeout({ taskType: 'research', override: '42' }), '42');
