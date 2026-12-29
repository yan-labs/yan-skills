import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runAgy, agyTimeout, isUrgentSay, parseAgyJsonLine, isAgyLocationError, isAgyQuotaError } from '../src/agy-runner.mjs';
import { runGeminiApi } from '../src/gemini-api-runner.mjs';
import { runMany } from '../src/run-many.mjs';

const dir = mkdtempSync(join(tmpdir(), 'fleet-gemini-test-'));
const savedTmpDir = process.env.TMPDIR;
process.env.TMPDIR = dir;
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
assert.doesNotMatch(agentArgs, /--disable-slash-commands|不调用工具/);
assert.match(agentArgs, /不提交、不推送/);
assert.match(agentArgs, /--output-format\nstream-json/);
await runMany([{model:'gemini', type:'research', prompt:'检查'}], {config:{}, defaultCwd:dir});
assert.doesNotMatch(readFileSync(join(dir, 'args'), 'utf8'), /不调用工具/);
assert.match(readFileSync(join(dir, 'args'), 'utf8'), /--output-format\nstream-json/);
await runMany([{model:'copy', prompt:'文案'}], {config:{}, defaultCwd:dir});
assert.match(readFileSync(join(dir, 'args'), 'utf8'), /不调用工具/);
assert.equal(isUrgentSay({ type: 'say', text: '顺便改一下标题' }), false);
assert.equal(isUrgentSay({ type: 'say', text: '立刻停手', urgent: true }), true);
assert.equal(isUrgentSay({ type: 'say', text: '[紧急] 改用方案 B' }), true);
assert.equal(isUrgentSay({ type: 'say', text: '紧急：停止当前部署' }), true);
assert.equal(isUrgentSay({ type: 'say', text: '本棒 的持久消息。先运行 fleet mailbox ack x 登记收件。\n紧急：停' }), true);
assert.equal(isUrgentSay({ type: 'say', text: '本棒 的持久消息。先运行 fleet mailbox ack x 登记收件。\n普通\n紧急：引用' }), false);
assert.equal(parseAgyJsonLine('{"conversation_id":"aaaa-1111","status":"SUCCESS","response":"单对象结果"}')?.sessionId, 'aaaa-1111');
process.env.FLEET_AGY_MODEL = 'gemini-4-neon-high';
await runAgy({ prompt:'写 REPORT 文件', cwd:dir, noVoice:true, effort:'xhigh' });
const modelArgs = readFileSync(join(dir, 'args'), 'utf8');
assert.match(modelArgs, /--model\ngemini-4-neon-high/);
assert.doesNotMatch(modelArgs, /--effort/);
delete process.env.FLEET_AGY_MODEL;
// F4 + 收尾项 6：普通插话不发 SIGINT，等当前回合自然结束后用 stream-json conversation_id 续接（即使同时多出多个会话也无歧义）
const normalSayRunId = '2026-12-01T00-00-00-000Z-agy-say-normal';
const normalSayCalls = join(dir, 'agy-normal-say-calls.log');
const normalSigLog = join(dir, 'agy-normal-sig.log');
const convs = join(dir, 'agy-convs.txt');
writeFileSync(convs, 'ID  SIZE\n');
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh
if [ "$1" = conversations ]; then cat '${convs}'; exit 0; fi
printf '%s\\n' "$@" >> '${normalSayCalls}'
printf -- '---TURN---\\n' >> '${normalSayCalls}'
if echo "$*" | grep -q -- "--conversation"; then
  printf '{"event":"result","result":{"conversation_id":"22222222-2222-2222-2222-222222222222","status":"SUCCESS","response":"普通插话已在回合后处理"}}\\n'
else
  printf '22222222-2222-2222-2222-222222222222  1 MB  x  running  a\\n99999999-9999-9999-9999-999999999999  1 MB  x  running  other\\n' >> '${convs}'
  trap 'printf "SIGINT\\n" >> "${normalSigLog}"; exit 130' INT
  printf '{"event":"init","conversation_id":"22222222-2222-2222-2222-222222222222"}\\n'
  sleep 0.7
  printf '{"event":"result","result":{"conversation_id":"22222222-2222-2222-2222-222222222222","status":"SUCCESS","response":"首轮自然结束"}}\\n'
fi
`);
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
process.env.FLEET_DETACHED_RUN_ID = normalSayRunId;
try {
  const startedNormal = Date.now();
  const runningNormal = runAgy({ prompt: '长任务', cwd: dir, agent: true });
  setTimeout(() => {
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${normalSayRunId}.inbox`), JSON.stringify({ type: 'say', text: '完成后顺带检查日志' }) + '\n');
  }, 200);
  const normalRes = await runningNormal;
  assert.equal(normalRes.ok, true);
  assert.match(normalRes.result, /首轮自然结束/);
  assert.match(normalRes.result, /普通插话已在回合后处理/);
  assert.equal(normalRes.sessionId, '22222222-2222-2222-2222-222222222222');
  assert.equal(existsSync(normalSigLog), false, '普通插话不得发 SIGINT 中断当前回合');
  assert.ok(Date.now() - startedNormal >= 600, '普通插话应等待当前回合自然结束');
  const calls = readFileSync(normalSayCalls, 'utf8');
  assert.match(calls, /--conversation\n22222222-2222-2222-2222-222222222222/);
  assert.match(calls, /完成后顺带检查日志/);
} finally {
  delete process.env.FLEET_DETACHED_RUN_ID;
}
// F4：标紧急的插话才发 SIGINT（且不强杀进程树），并用 JSON conversation_id 续接
const sayRunId = '2026-12-01T00-00-00-000Z-agy-say-urgent';
const sayCalls = join(dir, 'agy-say-calls.log');
writeFileSync(convs, 'ID  SIZE\n11111111-1111-1111-1111-111111111111  1 MB  2026-11-28 04:21  idle  旧会话\n');
writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh
if [ "$1" = conversations ]; then cat '${convs}'; exit 0; fi
printf '%s\\n' "$@" >> '${sayCalls}'
printf -- '---TURN---\\n' >> '${sayCalls}'
if echo "$*" | grep -q -- "--conversation"; then
  printf '{"conversation_id":"22222222-2222-2222-2222-222222222222","status":"SUCCESS","response":"已收到紧急插话并完成"}\\n'
else
  printf '{"event":"init","conversation_id":"22222222-2222-2222-2222-222222222222"}\\n'
  trap 'printf "回合被优雅中断\\n"; exit 130' INT
  i=0; while [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
fi
`);
chmodSync(process.env.FLEET_AGY_BIN, 0o755);
process.env.FLEET_DETACHED_RUN_ID = sayRunId;
try {
  const startedSay = Date.now();
  const runningAgy = runAgy({ prompt: '长任务', cwd: dir, agent: true });
  setTimeout(() => {
    writeFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, `${sayRunId}.inbox`), JSON.stringify({ type: 'say', text: '[紧急] 请改用更稳妥方案', urgent: true }) + '\n');
  }, 500);
  const sayRes = await runningAgy;
  assert.equal(sayRes.ok, true);
  assert.match(sayRes.result, /已收到紧急插话并完成/);
  assert.equal(sayRes.sessionId, '22222222-2222-2222-2222-222222222222');
  const recordedCalls = readFileSync(sayCalls, 'utf8');
  assert.match(recordedCalls, /--conversation\n22222222-2222-2222-2222-222222222222/);
  assert.doesNotMatch(recordedCalls, /--continue/);
  assert.match(recordedCalls, /请改用更稳妥方案/);
  assert.ok(Date.now() - startedSay < 3500, '紧急插话应发 SIGINT 提前中断当前回合');
} finally {
  delete process.env.FLEET_DETACHED_RUN_ID;
}
// 纯文本回退兜底：无 JSON conversation_id 且同时新增两个会话时，有歧义不续接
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
const orderText = () => readFileSync(process.env.AGENT_FLEET_ORDER_FILE, 'utf8');
const resetOrder = () => writeFileSync(process.env.AGENT_FLEET_ORDER_FILE, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
const script = body => { writeFileSync(process.env.FLEET_AGY_BIN, `#!/bin/sh\n${body}\n`); chmodSync(process.env.FLEET_AGY_BIN, 0o755); };
const agyErr = (status, code, msg, step = 6) => `printf '%s\\n' 'error: ${status} (code ${code}): ${msg}' 'AGY_ERROR: {"short_error":"${status} (code ${code}): ${msg}","status":"${status}","error_code":${code},"code_kind":"http","retryable":false,"error_id":"1d94433b-b1a0-42a4-976c-7915f4161d81-${step}"}' >&2; exit 1`;
const gemOrderAuto = (text, failureSignal = undefined) => spawnSync('python3', [new URL('../src/order.py', import.meta.url).pathname, 'auto'], { input: JSON.stringify({ route: 'agy', runId: 'scan', text, ...(failureSignal !== undefined ? { failureSignal } : {}) }), encoding: 'utf8' });

// 回归：执行内容里的关键词不能把好单判失败、更不能停用 gemini-sub（2026-12-01 两次误杀）。
resetOrder();
stub('已核对 quota、rate limit、exhausted 与 HTTP 429 的处理');
assert.equal((await runAgy({ prompt:'hello', cwd:dir, noVoice:true })).result, '已核对 quota、rate limit、exhausted 与 HTTP 429 的处理');
script(`printf '%s\\n' "$@" | tail -n 1`);
assert.match((await runAgy({ prompt:'brief 正文：quota exhausted 429 rate limit not logged in authentication required', cwd:dir, noVoice:true })).result, /quota exhausted 429/);
const toolOut = '-rw-r--r--  1 yan  staff  429 Dec  1 17:15 quota-notes.md\\nerror: quota exhausted (code 429) 是被测字符串';
script(`printf '%s\\n' '{"event":"init","conversation_id":"11111111-1111-1111-1111-111111111111","init":{"cwd":"/tmp/agy-quota-misjudge"}}' '{"event":"step_update","step_update":{"conversation_id":"11111111-1111-1111-1111-111111111111","step_index":2,"state":"DONE","step_type":"tool","tool_output":"${toolOut}"}}' '{"event":"step_update","step_update":{"conversation_id":"11111111-1111-1111-1111-111111111111","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"看到 429 字节文件\\nerror: quota exhausted (code 429) 只是引用"}}' '{"event":"result","result":{"conversation_id":"11111111-1111-1111-1111-111111111111","response":"完成：ls 里有个 429 字节的文件，quota 正常","status":"done"}}'`);
process.env.FLEET_DETACHED_RUN_ID = '2026-12-01T00-00-00-000Z-detach-kw0ok';
try {
  const ok = await runAgy({ prompt:'修 agy-quota-misjudge：quota|rate limit|exhausted|429|not logged in', cwd:dir, agent:true });
  assert.equal(ok.ok, true);
  assert.equal(ok.toolCalls, 1, 'agy agent-mode 统计 stream-json 中的工具调用数');
  assert.match(ok.result, /429 字节/);
} finally { delete process.env.FLEET_DETACHED_RUN_ID; }
assert.match(orderText(), /\| gemini-sub \| 正常 \|/);
assert.match(gemOrderAuto(readFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, '2026-12-01T00-00-00-000Z-detach-kw0ok.log'), 'utf8')).stdout, /不是额度类/);
// 真失败但不是额度（地区限制），工具输出和 error_id 尾号里有 429：按环境类失败抛出（原因写明、交派单方改派），不写调遣令，摘要给出 agy 的真实错误。
script(`printf '%s\\n' '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_output":"${toolOut}"}}'\n${agyErr('FAILED_PRECONDITION', 400, 'User location is not supported for the API use.', 429)}`);
process.env.FLEET_DETACHED_RUN_ID = '2026-12-01T00-00-00-000Z-detach-loc400';
try {
  await assert.rejects(runAgy({ prompt:'quota 429', cwd:dir, agent:true }), /agy 环境类失败：Google 判定请求出口地区不受支持，Gemini 未停用，请由派单方改派/);
} finally { delete process.env.FLEET_DETACHED_RUN_ID; }
const locLog = readFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, '2026-12-01T00-00-00-000Z-detach-loc400.log'), 'utf8');
assert.match(locLog, /agy 失败摘要: error: FAILED_PRECONDITION \(code 400\): User location is not supported/);
assert.match(locLog, /agy 环境类失败（出口地区不受支持）：error: FAILED_PRECONDITION/);
assert.doesNotMatch(locLog, /agy 额度类失败/);
// 地区判定只认 agy 致命错误；中途恢复过的地区告警、额度错误都不算。
assert.equal(isAgyLocationError('error: PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: CN.'), true);
assert.equal(isAgyLocationError('error: RESOURCE_EXHAUSTED (code 429): quota'), false);
assert.equal(isAgyQuotaError('error: FAILED_PRECONDITION (code 400): User location is not supported for the API use.'), false);
assert.equal(isAgyQuotaError('error: RESOURCE_EXHAUSTED (code 429): transient retrying\nerror: tool crashed'), false);
assert.match(orderText(), /\| gemini-sub \| 正常 \|/);
assert.match(gemOrderAuto(locLog).stdout, /不是额度类/);
// 登录失效：agy 报错退出 → null，不写调遣令。
script(agyErr('UNAUTHENTICATED', 401, 'authentication required'));
assert.equal(await runAgy({ prompt:'hello', cwd:dir, noVoice:true }), null);
assert.match(orderText(), /\| gemini-sub \| 正常 \|/);
// 中途报过 429 但已恢复、最终正常完成：成功，不写调遣令。
script(`printf '%s\\n' 'error: RESOURCE_EXHAUSTED (code 429): retrying' >&2; printf '%s\\n' '完成：重试后成功'`);
assert.equal((await runAgy({ prompt:'hello', cwd:dir, noVoice:true })).result, '完成：重试后成功');
assert.match(orderText(), /\| gemini-sub \| 正常 \|/);
console.log('agy: keyword in output/prompt/tool output no longer fails or disables gemini-sub; non-quota failure keeps order OK');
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

// 真实额度错误（agy 自己的 stderr + 非 0 退出）：返回 null，写标记行与结构化 failureSignal，调遣令停用 gemini-sub；order.py 只认结构化 failureSignal，不扫自由日志文本。
resetOrder();
script(agyErr('RESOURCE_EXHAUSTED', 429, 'Resource has been exhausted (e.g. check quota).'));
process.env.FLEET_DETACHED_RUN_ID = '2026-12-01T00-00-00-000Z-detach-quota429';
try {
  assert.equal(await runAgy({ prompt:'hello', cwd:dir, noVoice:true }), null);
} finally { delete process.env.FLEET_DETACHED_RUN_ID; }
assert.match(orderText(), /\| gemini-sub \| 停用 \|.*RESOURCE_EXHAUSTED/);
const quotaLog = readFileSync(join(process.env.AGENT_FLEET_RUNS_DIR, '2026-12-01T00-00-00-000Z-detach-quota429.log'), 'utf8');
assert.match(quotaLog, /agy 额度类失败：error: RESOURCE_EXHAUSTED \(code 429\)/);
resetOrder();
assert.match(gemOrderAuto(quotaLog).stdout, /不是额度类/, '无结构化 failureSignal 时 order.py 不扫日志文本');
assert.match(gemOrderAuto('', { category: 'quota', code: 'quota', raw: 'error: RESOURCE_EXHAUSTED (code 429): quota exhausted', source: 'agy-runner' }).stdout, /已记入调遣令：gemini-sub 停用/);
assert.match(gemOrderAuto('', { category: 'env-tool', code: 'env-location', raw: 'error: PERMISSION_DENIED (code 403): location is not eligible', source: 'agy-runner' }).stdout, /不是额度类/);
resetOrder();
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

} finally {
  if (savedTmpDir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpDir;
  rmSync(dir, { recursive: true, force: true });
}

assert.equal(agyTimeout({ taskType: 'research', override: '' }), '1200');
assert.equal(agyTimeout({ agent: true, taskType: 'work', override: '' }), '1200');
assert.equal(agyTimeout({ taskType: 'copy', override: '' }), '1200');
assert.equal(agyTimeout({ override: '0' }), '0');
assert.equal(agyTimeout({ taskType: 'research', override: '42' }), '42');
