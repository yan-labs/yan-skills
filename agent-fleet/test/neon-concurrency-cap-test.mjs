import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_AGY_MAX_PARALLEL,
  DEFAULT_NEON_MAX_PARALLEL,
  DEFAULT_NEON_MAX_QUEUED,
  EXECUTOR_CAPS,
  GEMINI_APP_MAX_PARALLEL,
  agyMaxParallel,
  capKeyOfModel,
  executorCapBusy,
  neonMaxParallel,
  neonMaxQueued,
  pickOverflowCandidate,
  rewriteArgsForCandidate,
} from '../src/executor-caps.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

if (process.argv[2] === '__supervise') {
  const { supervise } = await import(join(root, 'src/detach.mjs'));
  await supervise(fileURLToPath(import.meta.url));
  process.exit(0);
}

if (process.argv[2] && process.argv[2] !== '__test') {
  const cmd = process.argv[2];
  const args = process.argv.slice(3);
  const flagVal = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const report = flagVal('--report');
  const modelFlag = flagVal('--model');
  const model = cmd === 'code' ? 'gpt-6.3-astra'
    : cmd === 'sonnet' ? 'claude-sonnet'
    : cmd === 'grok-cli' ? 'grok-cli:default'
    : (modelFlag || 'agy');
  const recordDir = process.env.NEON_TEST_RECORD_DIR;
  const runId = process.env.FLEET_DETACHED_RUN_ID || `pid-${process.pid}`;
  if (recordDir) {
    writeFileSync(join(recordDir, `${runId}.json`), JSON.stringify({ runId, cmd, args, model }) + '\n');
  }
  const gate = process.env.NEON_TEST_RELEASE_GATE;
  const deadline = Date.now() + 25_000;
  while (gate && !existsSync(gate) && Date.now() < deadline) {
    await delay(30);
  }
  if (report) {
    writeFileSync(report, `## 结论\n完成：${model} 执行成功。\n`);
  }
  if (process.send) {
    process.send({
      brief: {
        ok: true,
        verdict: 'ok',
        pending: 'none',
        model,
        route: model,
        resolvedModel: model,
        toolCalls: 1,
        durationMs: 50,
      },
      resultText: `ok:${model}\n`,
    });
  }
  await delay(40);
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), 'neon-cap-test-'));
const writeOrder = (file, rows) => writeFileSync(
  file,
  '| 执行者 | 状态 | 有效至 | 用途 |\n|---|---|---|---|\n'
    + [...rows, ['全局', '正常', '用户另说', '测试']].map(r => `| ${r[0]} | ${r[1]} | ${r[2] || '用户另说'} | 测试 |`).join('\n')
    + '\n',
);

try {
  // 1. Unified cap table defaults and env parsing
  assert.equal(EXECUTOR_CAPS.neon.defaultMaxParallel, 8);
  assert.equal(EXECUTOR_CAPS.neon.defaultMaxQueued, 4);
  assert.equal(EXECUTOR_CAPS.agy.defaultMaxParallel, 20);
  assert.equal(EXECUTOR_CAPS['gemini-app'].defaultMaxParallel, 1);
  assert.equal(DEFAULT_NEON_MAX_PARALLEL, 8);
  assert.equal(DEFAULT_NEON_MAX_QUEUED, 4);
  assert.equal(DEFAULT_AGY_MAX_PARALLEL, 20);
  assert.equal(GEMINI_APP_MAX_PARALLEL, 1);

  assert.equal(neonMaxParallel({}), 8);
  assert.equal(neonMaxParallel({ FLEET_NEON_MAX_PARALLEL: '' }), 8);
  assert.equal(neonMaxParallel({ FLEET_NEON_MAX_PARALLEL: '0' }), 8);
  assert.equal(neonMaxParallel({ FLEET_NEON_MAX_PARALLEL: 'abc' }), 8);
  assert.equal(neonMaxParallel({ FLEET_NEON_MAX_PARALLEL: '6' }), 6);

  assert.equal(neonMaxQueued({}), 4);
  assert.equal(neonMaxQueued({ FLEET_NEON_MAX_QUEUED: '' }), 4);
  assert.equal(neonMaxQueued({ FLEET_NEON_MAX_QUEUED: '-1' }), 4);
  assert.equal(neonMaxQueued({ FLEET_NEON_MAX_QUEUED: '0' }), 0);
  assert.equal(neonMaxQueued({ FLEET_NEON_MAX_QUEUED: '2' }), 2);
  assert.equal(agyMaxParallel({}), 20);

  assert.equal(capKeyOfModel('apily-neon'), 'neon');
  assert.equal(capKeyOfModel('apily-copy'), 'neon');
  assert.equal(capKeyOfModel('apily-argon'), 'neon');
  assert.equal(capKeyOfModel('gemini-app:carbon'), 'gemini-app');
  assert.equal(capKeyOfModel('agy'), 'agy');
  assert.equal(capKeyOfModel('agy:claude-sonnet-5-5-high'), 'agy');
  assert.equal(capKeyOfModel('gpt-6.3-astra'), null);
  assert.equal(capKeyOfModel('claude-sonnet'), null);
  assert.equal(capKeyOfModel('kollab-gateway-neon'), null);

  // Flag rewriting preserves brief/report/cwd/review and strips incompatible flags
  const orig = ['copy', '/tmp/a.brief.md', '--cwd', '/tmp/wt', '--report', '/tmp/a.md', '--review', '--xhigh', '--model', 'apily-neon'];
  const rwAstra = rewriteArgsForCandidate(orig, { name: 'astra', model: 'gpt-6.3-astra' });
  assert.equal(rwAstra.args[0], 'code');
  assert.ok(rwAstra.args.includes('--astra') && rwAstra.args.includes('--no-fast'));
  assert.ok(!rwAstra.args.includes('--model') && !rwAstra.args.includes('--xhigh'));
  assert.ok(rwAstra.args.includes('/tmp/a.brief.md') && rwAstra.args.includes('/tmp/a.md') && rwAstra.args.includes('/tmp/wt') && rwAstra.args.includes('--review'));

  const rwAgy = rewriteArgsForCandidate(orig, { name: 'gemini', model: 'agy' });
  assert.equal(rwAgy.args[0], 'copy');
  assert.ok(rwAgy.args.includes('--agent-mode') && rwAgy.args.includes('--xhigh'));
  assert.ok(!rwAgy.args.includes('--model'));

  const rwSonnet = rewriteArgsForCandidate(orig, { name: 'sonnet', model: 'claude-sonnet' });
  assert.equal(rwSonnet.args[0], 'sonnet');
  assert.ok(!rwSonnet.args.includes('--xhigh') && !rwSonnet.args.includes('--model') && !rwSonnet.args.includes('--agent-mode'));
  assert.ok(rwSonnet.args.includes('/tmp/a.brief.md') && rwSonnet.args.includes('/tmp/a.md'));

  console.log('PASS - 统一并发上限表、环境变量解析与参数改写');

  // 2. 30-task simultaneous explicit Neon stress test (defaults 8/4, no env vars set)
  const runsDir = join(scratch, 'runs');
  const briefsDir = join(scratch, 'briefs');
  const reportsDir = join(scratch, 'reports');
  const recordDir = join(scratch, 'records');
  const orderFile = join(scratch, 'dispatch-order.md');
  const ledgerFile = join(scratch, 'ledger.jsonl');
  const gateFile = join(scratch, 'release.gate');
  for (const d of [runsDir, briefsDir, reportsDir, recordDir]) mkdirSync(d, { recursive: true });
  writeOrder(orderFile, [
    ['apily', '正常'],
    ['codex', '正常'],
    ['gemini-sub', '正常'],
    ['claude-sub', '正常'],
    ['claude-api', '正常'],
    ['grok', '正常'],
  ]);

  process.env.AGENT_FLEET_RUNS_DIR = runsDir;
  process.env.AGENT_FLEET_ORDER_FILE = orderFile;
  process.env.AGENT_FLEET_LEDGER = ledgerFile;
  process.env.FLEET_CODE_CAPACITY = '32';
  process.env.FLEET_LIGHT_CAPACITY = '32';
  process.env.FLEET_NO_ARCHIVE_SWEEP = '1';
  process.env.NEON_TEST_RELEASE_GATE = gateFile;
  process.env.NEON_TEST_RECORD_DIR = recordDir;
  delete process.env.FLEET_NEON_MAX_PARALLEL;
  delete process.env.FLEET_NEON_MAX_QUEUED;
  delete process.env.FLEET_DETACHED_RUN_ID;
  delete process.env.FLEET_SLOT_RUN_ID;
  delete process.env.FLEET_PARENT_RUN_ID;

  const { launchDetached, readState } = await import(join(root, 'src/detach.mjs'));
  const { registerQueue, acquireSlot, setSlotState } = await import(join(root, 'src/queue.mjs'));

  const tasks = [];
  for (let i = 1; i <= 30; i++) {
    const name = `neon-stress-${String(i).padStart(2, '0')}`;
    const briefPath = join(briefsDir, `${name}.brief.md`);
    const reportPath = join(reportsDir, `${name}.md`);
    const briefBody = `归类：Gemini 订阅 CLI\nREPORT: ${reportPath}\n动作: 改代码\n## 授权与边界\n授权块：local-commit\n## 目标\n压测 ${i}\n`;
    writeFileSync(briefPath, briefBody);
    writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: `task-neon-stress-${i}`,
      attemptId: `att-neon-stress-${i}`,
      to: 'gemini',
      model: 'apily-neon',
      xhigh: true,
      name,
      brief: briefPath,
      report: reportPath,
      auth: ['local-commit'],
      actions: ['改代码'],
      review: false,
    }));
    tasks.push({ i, name, briefPath, reportPath, briefBody });
  }

  let sampling = true;
  let peakNeonRunning = 0;
  let peakNeonQueued = 0;
  let peakNeonTotal = 0;
  const sampler = (async () => {
    while (sampling) {
      let nr = 0;
      let nq = 0;
      try {
        for (const f of readdirSync(runsDir)) {
          if (!f.endsWith('.queue.json')) continue;
          try {
            const row = JSON.parse(readFileSync(join(runsDir, f), 'utf8'));
            if (capKeyOfModel(row.model) === 'neon') {
              if (row.state === 'running') nr++;
              else if (row.state === 'queued') nq++;
            }
          } catch {}
        }
        if (nr > peakNeonRunning) peakNeonRunning = nr;
        if (nq > peakNeonQueued) peakNeonQueued = nq;
        if (nr + nq > peakNeonTotal) peakNeonTotal = nr + nq;
      } catch {}
      await delay(20);
    }
  })();

  const stderrLines = [];
  const origErr = console.error;
  console.error = (...a) => stderrLines.push(a.join(' '));
  let runIds;
  try {
    runIds = await Promise.all(tasks.map(t => launchDetached(
      fileURLToPath(import.meta.url),
      ['copy', t.briefPath, '--report', t.reportPath, '--xhigh', '--model', 'apily-neon'],
      {
        cwd: scratch,
        model: 'apily-neon',
        briefPath: t.briefPath,
        name: t.name,
        reportPath: t.reportPath,
        effort: 'xhigh',
        auth: ['local-commit'],
        actions: ['改代码'],
        noWait: true,
        taskId: `task-neon-stress-${t.i}`,
      },
    )));
  } finally {
    console.error = origErr;
  }

  await delay(600);
  const steady = {};
  for (const f of readdirSync(runsDir)) {
    if (!f.endsWith('.queue.json')) continue;
    const row = JSON.parse(readFileSync(join(runsDir, f), 'utf8'));
    steady[`${row.model}:${row.state}`] = (steady[`${row.model}:${row.state}`] || 0) + 1;
  }
  assert.equal(steady['apily-neon:running'], 8, `steady neon running should be 8: ${JSON.stringify(steady)}`);
  assert.equal(steady['apily-neon:queued'], 4, `steady neon queued should be 4: ${JSON.stringify(steady)}`);
  assert.equal(steady['gpt-6.3-astra:running'], 6, `steady codex should be 6: ${JSON.stringify(steady)}`);
  assert.equal(steady['agy:running'], 6, `steady agy should be 6: ${JSON.stringify(steady)}`);
  assert.equal(steady['claude-sonnet:running'], 6, `steady sonnet should be 6: ${JSON.stringify(steady)}`);

  // Head-of-line check: while 8 Neon running + 4 Neon queued, a fresh Codex task acquires immediately
  await registerQueue({ runId: 'hol-codex', name: 'hol-codex', model: 'gpt-6.3-astra', actions: ['改代码'] });
  assert.equal(await acquireSlot('hol-codex'), true, '排队的 Neon 不得阻塞同池 Codex 准入');
  await setSlotState('hol-codex', 'done');

  // Dry-run preview check while Neon is full (8/8 running, 4/4 queued)
  const dryRes = spawnSync('python3', [
    join(root, 'src/fleet-go.py'), 'new', 'dry-neon-full',
    '--to', 'gemini', '--model', 'apily-neon', '--xhigh',
    '--auth', 'review', '--action', '只读', '--goal', '测试预览',
    '--on', 'local', '--local-reason', '测试', '--no-lint', '--dry-run',
  ], {
    env: { ...process.env, HOME: scratch, AGENT_FLEET_RUNS_DIR: runsDir, AGENT_FLEET_ORDER_FILE: orderFile },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assert.match(dryRes.stderr, /提示：Neon 超限（在跑 8\/8、排队 4\/4），实际派发时将自动改派到/, dryRes.stderr);

  // Release workers and wait for all 30 to finish
  writeFileSync(gateFile, 'go\n');
  const waitDeadline = Date.now() + 25_000;
  while (Date.now() < waitDeadline) {
    const states = runIds.map(id => readState(id));
    if (states.every(s => s && ['done', 'failed', 'stopped', 'blocked'].includes(s.status) && s.admissionReleased === true)) break;
    await delay(60);
  }
  sampling = false;
  await sampler;

  assert.ok(peakNeonRunning <= 8, `peakNeonRunning=${peakNeonRunning} exceeded 8`);
  assert.ok(peakNeonQueued <= 4, `peakNeonQueued=${peakNeonQueued} exceeded 4`);
  assert.ok(peakNeonTotal <= 12, `peakNeonTotal=${peakNeonTotal} exceeded 12`);

  const notices = stderrLines.filter(l => l.includes('提示：Neon 超限'));
  assert.equal(notices.length, 18, `应打出 18 条超限改派提示，实际 ${notices.length}`);
  const decisionTimes = notices.map(l => Number(l.match(/判断耗时 ([0-9.]+)ms/)?.[1]));
  assert.ok(decisionTimes.every(ms => Number.isFinite(ms) && ms <= 100), `改派判断耗时应 ≤ 100ms，实际 ${decisionTimes}`);

  const byModel = {};
  for (let i = 0; i < runIds.length; i++) {
    const st = readState(runIds[i]);
    const t = tasks[i];
    assert.equal(st.status, 'done', `任务 ${t.name} 应完成`);
    assert.equal(st.briefPath, t.briefPath, 'brief 路径不变');
    assert.equal(st.reportPath, t.reportPath, '报告路径不变');
    assert.deepEqual(st.auth, ['local-commit'], '授权不变');
    assert.equal(readFileSync(t.briefPath, 'utf8'), t.briefBody, 'brief 原文不变');
    assert.ok(existsSync(t.reportPath), `报告已写入 ${t.reportPath}`);
    byModel[st.model] = (byModel[st.model] || 0) + 1;
  }
  assert.deepEqual(byModel, { 'apily-neon': 12, 'gpt-6.3-astra': 6, agy: 6, 'claude-sonnet': 6 });

  const ledgerRows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(ledgerRows.length, 30, '账本应记满 30 条');
  const reroutedLedger = ledgerRows.filter(r => String(r.reroute || '').startsWith('Neon 超限改派到 '));
  assert.equal(reroutedLedger.length, 18, `账本应记 18 条 Neon 超限改派，实际 ${reroutedLedger.length}`);
  const rerouteCounts = {};
  for (const r of reroutedLedger) rerouteCounts[r.reroute] = (rerouteCounts[r.reroute] || 0) + 1;
  assert.deepEqual(rerouteCounts, {
    'Neon 超限改派到 GPT Astra': 6,
    'Neon 超限改派到 Gemini（agy）': 6,
    'Neon 超限改派到 Claude Sonnet': 6,
  });

  console.log(`PASS - 30 单压测（Neon 峰值在跑 ${peakNeonRunning}/8、排队 ${peakNeonQueued}/4；改派 18 单 6/6/6 均匀分布；判断最大耗时 ${Math.max(...decisionTimes).toFixed(1)}ms）`);

  // 3. Partial availability & all-blocked non-intercept test
  writeOrder(orderFile, [
    ['apily', '正常'],
    ['codex', '正常'],
    ['gemini-sub', '正常'],
    ['claude-sub', '正常'],
    ['claude-api', '停用'],
    ['grok', '正常'],
  ]);
  const simRows = [
    ...Array.from({ length: 8 }, (_, k) => ({ runId: `nr${k}`, model: 'apily-neon', state: 'running' })),
    ...Array.from({ length: 4 }, (_, k) => ({ runId: `nq${k}`, model: 'apily-neon', state: 'queued' })),
  ];
  const partialCounts = {};
  for (let i = 0; i < 18; i++) {
    const res = pickOverflowCandidate(simRows, { env: { AGENT_FLEET_ORDER_FILE: orderFile } });
    assert.ok(res.candidate && res.decisionMs <= 100);
    partialCounts[res.candidate.name] = (partialCounts[res.candidate.name] || 0) + 1;
    simRows.push({ runId: `ov${i}`, model: res.candidate.model, state: 'running' });
  }
  assert.deepEqual(partialCounts, { astra: 9, gemini: 9 }, 'claude-api 停用时在 Codex 与 agy 间 9/9 均分');

  // All others stopped -> non-intercept: returns null candidate, stays queued on Neon without rejecting
  writeOrder(orderFile, [
    ['apily', '正常'],
    ['codex', '停用'],
    ['gemini-sub', '停用'],
    ['claude-sub', '停用'],
    ['claude-api', '停用'],
    ['grok', '停用'],
    ['kollab-gateway', '停用'],
  ]);
  const noneRes = pickOverflowCandidate(simRows, { env: { AGENT_FLEET_ORDER_FILE: orderFile } });
  assert.equal(noneRes.candidate, null, '其余全停用时返回 null 而不拦截');
  assert.equal(executorCapBusy({ runId: 'x', model: 'apily-neon', readonly: true }, simRows), true, '只读 Neon 单同样受 8 并发上限约束');

  console.log('PASS - 部分停用均分（9/9）、全停用不拦截、只读 Neon 同受上限');
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
