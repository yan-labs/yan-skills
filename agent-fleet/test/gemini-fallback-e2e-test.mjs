import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockAnthropicServer, FIXED_REPLY_TEXT } from './mock-anthropic-server.mjs';
const dir = mkdtempSync(join(tmpdir(), 'gemini-fallback-e2e-'));
const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const server = await startMockAnthropicServer();
const run = (args, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd: dir });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => stdout += d); child.stderr.on('data', d => stderr += d);
  child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
});
try {
  const config = join(dir, 'models.json');
  const model = { baseURL: server.baseURL, model: 'mock-model', apiKeyEnv: 'MOCK_API_KEY', authHeader: 'x-api-key' };
  writeFileSync(config, JSON.stringify({ 'kollab-gateway-copy': model, 'kollab-gateway-research': model }));
  const order = join(dir, 'order.md');
  const resetOrder = () => writeFileSync(order, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n| --- | --- | --- | --- |\n| gemini-sub | 正常 | 用户另说 | 测试 |\n');
  const agy = join(dir, 'agy');
  const env = { ...process.env, MOCK_API_KEY: 'fixture', GEMINI_API_KEY: '', FLEET_GEMINI_SUB: '1', FLEET_AGY_BIN: agy,
    AGENT_FLEET_ORDER_FILE: order, AGENT_FLEET_RUNS_DIR: join(dir, 'runs'), HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' };
  // 只有 agy 自己报错（stderr + 非 0 退出）才算失败；正文里的 quota/429/未登录字样不改判，也不停用 gemini-sub。
  const fail = line => `printf '%s\\n' '${line}' >&2; exit 1`;
  for (const [name, body, expectedRequests] of [['success', `printf '%s\\n' 'completed copy'`, 0], ['keywords', `printf '%s\\n' 'copy about quota exhausted 429 and authentication required'`, 0],
    ['login', fail('error: UNAUTHENTICATED (code 401): authentication required'), 0], ['quota', fail('error: RESOURCE_EXHAUSTED (code 429): quota exhausted'), 0]]) {
    resetOrder();
    writeFileSync(agy, `#!/bin/sh\n${body}\n`); chmodSync(agy, 0o755);
    const before = server.receivedRequests.length;
    const r = await run(['copy', 'hello', '--attach', '--no-voice', '--cwd', dir, '--models-config', config, '--full'], env);
    const ok = ['success', 'keywords'].includes(name);
    assert.equal(r.code, ok ? 0 : 1, `${name}: ${r.stderr} ${r.stdout}`);
    assert.match(readFileSync(order, 'utf8'), name === 'quota' ? /\| gemini-sub \| 停用 \|/ : /\| gemini-sub \| 正常 \|/, `${name}: order`);
    const requests = server.receivedRequests.slice(before).filter(x => x.url?.startsWith('/v1/messages') && !x.url.includes('count_tokens'));
    assert.equal(requests.length, expectedRequests, `${name}: gateway requests`);
    if (name === 'success') assert.ok(r.stdout.includes('completed copy'));
    else if (name === 'keywords') assert.ok(r.stdout.includes('quota exhausted 429'));
    else assert.match(r.stderr, /agy/);
    console.log(`PASS fleet copy ${name}: ${requests.length} gateway requests`);
  }
  resetOrder();
  writeFileSync(agy, '#!/bin/sh\nprintf "detach agy copy ok\\n"\n'); chmodSync(agy, 0o755);
  const batch = join(dir, 'batch.json');
  writeFileSync(batch, JSON.stringify([{ model: 'gemini', prompt: 'hello' }]));
  for (const args of [['run', '--model', 'gemini', '--prompt', 'hello'], ['run-many', '--config', batch]]) {
    const before = server.receivedRequests.length;
    const r = await run([...args, '--attach', '--cwd', dir, '--models-config', config, '--full'], env);
    assert.equal(r.code, 0, `${args[0]}: ${r.stderr} ${r.stdout}`);
    assert.match(r.stdout, /detach agy copy ok/);
    assert.equal(server.receivedRequests.length, before);
  }
  console.log('PASS run and run-many Gemini use agy without gateway');
  const detachReport = join(dir, 'detach-agy.md');
  const detachRuns = join(dir, 'detach-runs');
  const detachEnv = { ...env, AGENT_FLEET_RUNS_DIR: detachRuns };
  const detachOk = await run(['copy', 'hello', '--no-voice', '--cwd', dir, '--models-config', config, '--report', detachReport], detachEnv);
  assert.equal(detachOk.code, 0, `detach ok: ${detachOk.stderr} ${detachOk.stdout}`);
  const okStateFile = readdirSync(detachRuns).find(x => x.endsWith('.json') && !x.endsWith('.pid.json') && !x.endsWith('.queue.json'));
  const okState = JSON.parse(readFileSync(join(detachRuns, okStateFile), 'utf8'));
  assert.equal(okState.model, 'agy');
  assert.match(readFileSync(detachReport, 'utf8'), /^detach agy copy ok(?:\n|$)/);
  console.log('PASS fleet copy detach agy: model=agy and report backfilled');

  writeFileSync(agy, '#!/bin/sh\necho "token=fixture-secret location blocked 400" >&2\nexit 1\n'); chmodSync(agy, 0o755);
  const detachFailRuns = join(dir, 'detach-fail-runs');
  const detachFailBefore = server.receivedRequests.length;
  const detachFail = await run(['copy', 'hello', '--no-voice', '--cwd', dir, '--models-config', config], { ...env, AGENT_FLEET_RUNS_DIR: detachFailRuns });
  assert.equal(detachFail.code, 1, `detach fallback: ${detachFail.stderr} ${detachFail.stdout}`);
  const failLogFile = readdirSync(detachFailRuns).find(x => x.endsWith('.log'));
  const failLog = readFileSync(join(detachFailRuns, failLogFile), 'utf8');
  assert.match(failLog, /agy 失败摘要:.*location blocked 400/);
  assert.doesNotMatch(failLog, /fixture-secret/);
  assert.equal(server.receivedRequests.slice(detachFailBefore).filter(x => x.url?.startsWith('/v1/messages') && !x.url.includes('count_tokens')).length, 0);
  console.log('PASS fleet copy detach failure: failure summary logged & redacted');

  for (const kind of ['research', 'analyze']) {
    const before = server.receivedRequests.length;
    const args = [kind, '--to', 'gemini-api', '--prompt', 'hello', '--models-config', config, '--cwd', dir, '--full'];
    if (kind === 'analyze') args.push('--input', config);
    const r = await run(args, env);
    assert.equal(r.code, 1, `${kind}: ${r.stderr} ${r.stdout}`);
    assert.match(r.stderr, /改派/);
    assert.equal(server.receivedRequests.slice(before).filter(x => x.url?.startsWith('/v1/messages') && !x.url.includes('count_tokens')).length, 0);
    console.log(`PASS fleet ${kind}: no key, no gateway request`);
  }
} finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
