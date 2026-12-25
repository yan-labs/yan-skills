import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_AGY_MAX_PARALLEL,
  DEFAULT_MAX_INFLIGHT,
  EXECUTOR_CAPS,
  EXECUTOR_SPECIALTIES,
  GEMINI_APP_MAX_PARALLEL,
  agyMaxParallel,
  capKeyOfModel,
  classifyTask,
  executorCap,
  executorCapBusy,
  executorMaxInflight,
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
  const gate = process.env.NEON_TEST_RELEASE_GATE;
  const deadline = Date.now() + 180_000;
  while (gate && !existsSync(gate) && Date.now() < deadline) {
    await delay(25);
  }
  if (gate && !existsSync(gate)) throw new Error('测试未释放执行槽位');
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
        durationMs: 30,
      },
      resultText: `ok:${model}\n`,
    });
  }
  await delay(30);
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), 'fleet-inflight-cap-test-'));
const writeOrder = (file, rows) => writeFileSync(
  file,
  '| 执行者 | 状态 | 有效至 | 原因 |\n|---|---|---|---|\n'
    + [...rows, ['全局', '正常', '用户另说', '测试']].map(r => `| ${r[0]} | ${r[1]} | ${r[2] || '用户另说'} | 测试 |`).join('\n')
    + '\n',
);

async function runStressBatch(label, specs, { orderRows, prefill = [] } = {}) {
  const dir = join(scratch, `batch-${label}`);
  const runsDir = join(dir, 'runs');
  const briefsDir = join(dir, 'briefs');
  const reportsDir = join(dir, 'reports');
  const orderFile = join(dir, 'dispatch-order.md');
  const ledgerFile = join(dir, 'ledger.jsonl');
  const gateFile = join(dir, 'release.gate');
  for (const d of [runsDir, briefsDir, reportsDir]) mkdirSync(d, { recursive: true });
  writeOrder(orderFile, orderRows || [
    ['apily', '正常'],
    ['codex', '正常'],
    ['gemini-sub', '正常'],
    ['grok', '正常'],
    ['claude-api', '停用'],
  ]);

  process.env.AGENT_FLEET_RUNS_DIR = runsDir;
  process.env.AGENT_FLEET_ORDER_FILE = orderFile;
  process.env.AGENT_FLEET_LEDGER = ledgerFile;
  process.env.FLEET_CODE_CAPACITY = '64';
  process.env.FLEET_LIGHT_CAPACITY = '64';
  process.env.FLEET_NO_ARCHIVE_SWEEP = '1';
  process.env.NEON_TEST_RELEASE_GATE = gateFile;
  for (const k of [
    'FLEET_CODEX_MAX_INFLIGHT', 'FLEET_NEON_MAX_INFLIGHT', 'FLEET_AGY_MAX_INFLIGHT', 'FLEET_GROK_MAX_INFLIGHT',
    'FLEET_NEON_MAX_PARALLEL', 'FLEET_NEON_MAX_QUEUED', 'FLEET_AGY_MAX_PARALLEL',
    'FLEET_DETACHED_RUN_ID', 'FLEET_SLOT_RUN_ID', 'FLEET_PARENT_RUN_ID',
  ]) {
    delete process.env[k];
  }

  const { launchDetached, readState } = await import(join(root, 'src/detach.mjs'));

  const peaks = {};
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const cur = {};
      try {
        for (const f of readdirSync(runsDir)) {
          if (!f.endsWith('.queue.json')) continue;
          try {
            const row = JSON.parse(readFileSync(join(runsDir, f), 'utf8'));
            if (row.state !== 'running' && row.state !== 'queued') continue;
            const k = capKeyOfModel(row.model) || 'other';
            cur[k] ??= { running: 0, queued: 0, inflight: 0 };
            cur[k][row.state]++;
            cur[k].inflight++;
          } catch {}
        }
        for (const [k, v] of Object.entries(cur)) {
          peaks[k] ??= { running: 0, queued: 0, inflight: 0 };
          if (v.running > peaks[k].running) peaks[k].running = v.running;
          if (v.queued > peaks[k].queued) peaks[k].queued = v.queued;
          if (v.inflight > peaks[k].inflight) peaks[k].inflight = v.inflight;
        }
      } catch {}
      await delay(15);
    }
  })();

  const stderrLines = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...a) => stderrLines.push(a.join(' '));
  console.log = () => {};

  const launchOne = s => {
    const briefPath = join(briefsDir, `${s.name}.brief.md`);
    const reportPath = join(reportsDir, `${s.name}.md`);
    const briefBody = `归类：测试\nREPORT: ${reportPath}\n动作: ${s.review ? '只读' : '改代码'}\n## 授权与边界\n授权块：${s.review ? 'review' : 'local-commit'}\n## 目标\n${s.name}\n`;
    writeFileSync(briefPath, briefBody);
    writeFileSync(briefPath.replace(/\.md$/, '.json'), JSON.stringify({
      task_id: `task-${label}-${s.name}`,
      attemptId: `att-${label}-${s.name}`,
      to: s.to || 'gemini',
      model: s.model || 'apily-neon',
      xhigh: true,
      name: s.name,
      brief: briefPath,
      report: reportPath,
      auth: s.review ? ['review'] : ['local-commit'],
      actions: s.review ? ['只读'] : ['改代码'],
      review: Boolean(s.review),
      stage: s.stage || null,
      type: s.type || null,
      for: s.forName || null,
      maker: s.maker || null,
      skills: s.skills || [],
      scenes: s.scenes || [],
      explicit_route: s.explicitRoute ?? false,
      explicit_model: s.explicitModel ?? false,
    }));
    const model = s.model || 'apily-neon';
    const argv = model === 'apily-neon'
      ? ['copy', briefPath, '--report', reportPath, '--xhigh', '--model', 'apily-neon', ...(s.review ? ['--review'] : []), ...(s.type ? ['--type', s.type] : [])]
      : ['copy', briefPath, '--report', reportPath, '--agent-mode', ...(s.review ? ['--review'] : [])];
    return launchDetached(fileURLToPath(import.meta.url), argv, {
      cwd: scratch,
      model,
      briefPath,
      name: s.name,
      reportPath,
      effort: 'xhigh',
      review: Boolean(s.review),
      auth: s.review ? ['review'] : ['local-commit'],
      actions: s.review ? ['只读'] : ['改代码'],
      noWait: true,
      taskId: `task-${label}-${s.name}`,
      explicitRoute: s.explicitRoute ?? false,
    }).then(runId => ({ runId, spec: s, briefPath, reportPath, briefBody }));
  };

  let prefillIds = [];
  let mainItems = [];
  let liveMissingModelOrRoute = 0;
  let queueMissingModelOrRoute = 0;
  try {
    if (prefill.length) {
      prefillIds = await Promise.all(prefill.map(launchOne));
      await delay(250);
    }
    mainItems = await Promise.all(specs.map(launchOne));
    await delay(500);

    // Inspect live runs & queue rows for empty model/route (Wish Goal #4)
    for (const item of [...prefillIds, ...mainItems]) {
      const st = readState(item.runId);
      if (!st?.model || !st?.route) liveMissingModelOrRoute++;
      const q = JSON.parse(readFileSync(join(runsDir, `${item.runId}.queue.json`), 'utf8'));
      if (!q?.model || !q?.route) queueMissingModelOrRoute++;
    }

    writeFileSync(gateFile, 'go\n');
    const deadline = Date.now() + 25_000;
    const allItems = [...prefillIds, ...mainItems];
    while (Date.now() < deadline) {
      const states = allItems.map(it => readState(it.runId));
      if (states.every(s => s && ['done', 'failed', 'stopped', 'blocked'].includes(s.status) && s.admissionReleased === true)) break;
      await delay(50);
    }
  } finally {
    sampling = false;
    await sampler;
    console.error = origErr;
    console.log = origLog;
  }

  const dist = {};
  const reroutedFromNeon = {};
  for (const item of mainItems) {
    const st = readState(item.runId);
    assert.equal(st.status, 'done', `任务 ${item.spec.name} 应完成，实际 ${st.status}`);
    assert.equal(st.briefPath, item.briefPath, 'brief 路径不变');
    assert.equal(st.reportPath, item.reportPath, '报告路径不变');
    assert.equal(readFileSync(item.briefPath, 'utf8'), item.briefBody, 'brief 原文不变');
    assert.ok(st.model && st.route, '终态 model 与 route 均非空');
    const key = capKeyOfModel(st.model) || st.model;
    dist[key] = (dist[key] || 0) + 1;
    if (st.overflowFrom) {
      reroutedFromNeon[key] = (reroutedFromNeon[key] || 0) + 1;
    }
  }

  const ledgerRows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const decisionTimes = stderrLines
    .filter(l => l.includes('判断耗时 '))
    .map(l => Number(l.match(/判断耗时 ([0-9.]+)ms/)?.[1]));

  return {
    peaks,
    dist,
    reroutedFromNeon,
    ledgerRows,
    stderrLines,
    decisionTimes,
    liveMissingModelOrRoute,
    queueMissingModelOrRoute,
    runsDir,
    orderFile,
  };
}

try {
  // 1. Unified cap + specialty table defaults, env overrides, and classification
  assert.equal(DEFAULT_MAX_INFLIGHT, 6);
  for (const key of ['codex', 'neon', 'agy', 'grok']) {
    assert.equal(EXECUTOR_CAPS[key].defaultMaxInflight, 6);
    assert.equal(executorMaxInflight(key, {}), 6);
    assert.equal(executorMaxInflight(key, { [EXECUTOR_CAPS[key].maxInflightEnv]: '4' }), 4);
    assert.equal(executorMaxInflight(key, { [EXECUTOR_CAPS[key].maxInflightEnv]: 'bad' }), 6);
  }
  assert.equal(DEFAULT_AGY_MAX_PARALLEL, 6);
  assert.equal(agyMaxParallel({}), 6);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '20' }), 6);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_PARALLEL: '3' }), 3);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_INFLIGHT: '5', FLEET_AGY_MAX_PARALLEL: '2' }), 2);
  assert.equal(agyMaxParallel({ FLEET_AGY_MAX_INFLIGHT: '8' }), 8);
  assert.equal(GEMINI_APP_MAX_PARALLEL, 1);
  assert.equal(executorCap('gemini-app', {}).maxParallel, 1);

  assert.equal(capKeyOfModel('gpt-6.3-astra'), 'codex');
  assert.equal(capKeyOfModel('gpt-6.2-sol'), 'codex');
  assert.equal(capKeyOfModel('apily-neon'), 'neon');
  assert.equal(capKeyOfModel('agy'), 'agy');
  assert.equal(capKeyOfModel('agy:gemini-4-carbon-medium'), 'agy');
  assert.equal(capKeyOfModel('agy-carbon'), 'agy');
  assert.equal(capKeyOfModel('agy:claude-sonnet-5-5-high'), 'agy');
  assert.equal(capKeyOfModel('grok-cli:default'), 'grok');
  assert.equal(capKeyOfModel('gemini-app:carbon'), 'gemini-app');

  assert.equal(classifyTask({ for: 'mk1', maker: 'neon' }).kind, 'review');
  assert.equal(classifyTask({ for: 'mk1', maker: 'neon' }).makerKey, 'neon');
  assert.equal(classifyTask({ stage: 'brief' }).kind, 'copy');
  assert.equal(classifyTask({ stage: 'patrol' }).kind, 'copy');
  assert.equal(classifyTask({ type: 'copy' }).kind, 'copy');
  assert.equal(classifyTask({ skills: ['write'] }).kind, 'copy');
  assert.equal(classifyTask({ type: 'research' }).kind, 'research');
  assert.equal(classifyTask({ skills: ['anysearch'] }).kind, 'research');
  assert.equal(classifyTask({ type: 'media' }).kind, 'media');
  assert.equal(classifyTask({ skills: ['imagegen'] }).kind, 'media');
  assert.equal(classifyTask({ type: 'ui' }).kind, 'ui');
  assert.equal(classifyTask({ skills: ['design'] }).hintOnly, true);
  assert.equal(classifyTask({}).kind, 'code');
  assert.ok(EXECUTOR_SPECIALTIES.review.excludeMaker);
  // Exact capable lists: non-media NEVER includes Grok; media ONLY Grok; UI hint-only
  assert.deepEqual(EXECUTOR_SPECIALTIES.code.capable, ['codex', 'neon', 'agy']);
  assert.deepEqual([...EXECUTOR_SPECIALTIES.review.preferred, ...EXECUTOR_SPECIALTIES.review.capable], ['codex', 'neon', 'agy']);
  assert.deepEqual([...EXECUTOR_SPECIALTIES.copy.preferred, ...EXECUTOR_SPECIALTIES.copy.capable], ['agy', 'neon', 'codex']);
  assert.deepEqual([...EXECUTOR_SPECIALTIES.research.preferred, ...EXECUTOR_SPECIALTIES.research.capable], ['neon', 'codex', 'agy']);
  assert.deepEqual([...EXECUTOR_SPECIALTIES.media.preferred, ...EXECUTOR_SPECIALTIES.media.capable], ['grok']);
  for (const kind of ['code', 'review', 'copy', 'research']) {
    assert.ok(!EXECUTOR_SPECIALTIES[kind].preferred.includes('grok') && !EXECUTOR_SPECIALTIES[kind].capable.includes('grok'),
      `${kind} 能做名单不得包含 grok`);
  }

  // Rewrite args works from Codex -> Neon, Neon -> Grok, Neon -> Codex, Neon -> agy
  const rwToNeon = rewriteArgsForCandidate(['code', '/tmp/a.brief.md', '--cwd', '/tmp/wt', '--report', '/tmp/a.md', '--astra', '--no-fast'], { capKey: 'neon', name: 'neon', model: 'apily-neon' });
  assert.equal(rwToNeon.args[0], 'copy');
  assert.equal(rwToNeon.model, 'apily-neon');
  assert.equal(rwToNeon.route, 'apily-neon');
  assert.ok(rwToNeon.args.includes('--model') && rwToNeon.args.includes('apily-neon'));
  assert.ok(!rwToNeon.args.includes('--astra'));

  const rwToGrok = rewriteArgsForCandidate(['copy', '/tmp/a.brief.md', '--report', '/tmp/a.md', '--xhigh', '--model', 'apily-neon'], { capKey: 'grok', name: 'grok', model: 'grok-cli:default' });
  assert.equal(rwToGrok.args[0], 'grok-cli');
  assert.equal(rwToGrok.route, 'grok-cli:default');

  console.log('PASS - 统一在途上限表（默认 6）、擅长分类与双向参数改写');

  // 2. 18-task burst (3 non-media executors x 6 exact capacity): strictly <= 6 running+queued, Grok = 0
  const b18 = await runStressBatch('18-exact', Array.from({ length: 18 }, (_, i) => ({
    name: `c18-${String(i + 1).padStart(2, '0')}`,
  })));
  for (const k of ['neon', 'codex', 'agy']) {
    assert.ok((b18.peaks[k]?.inflight || 0) <= 6, `18单压测 ${k} 峰值在途应 ≤6，实际 ${JSON.stringify(b18.peaks[k])}`);
    assert.equal(b18.dist[k], 6, `18单压测 ${k} 应正好分得 6 单，实际 ${JSON.stringify(b18.dist)}`);
  }
  assert.equal(b18.dist.grok || 0, 0, `18单编码压测 Grok 应分到 0 单，实际 ${JSON.stringify(b18.dist)}`);
  assert.equal(b18.peaks.grok?.inflight || 0, 0, '18单编码压测 Grok 峰值应为 0');
  assert.equal(b18.liveMissingModelOrRoute, 0, '在途 run 记录 model/route 不得为空');
  assert.equal(b18.queueMissingModelOrRoute, 0, '在途 queue 记录 model/route 不得为空');

  // 3. 30-task burst pointing at Neon (3 capable x 6 = 18 + 12 all-full queued without dropping, Grok = 0)
  const b30 = await runStressBatch('30-neon', Array.from({ length: 30 }, (_, i) => ({
    name: `c30-${String(i + 1).padStart(2, '0')}`,
  })));
  for (const k of ['neon', 'codex', 'agy']) {
    assert.ok((b30.peaks[k]?.running || 0) <= 6, `30单压测 ${k} 峰值在跑应 ≤6，实际 ${JSON.stringify(b30.peaks[k])}`);
  }
  assert.equal(b30.dist.grok || 0, 0, `30单编码压测三家全满时应队内排队，Grok 必须为 0，实际 ${JSON.stringify(b30.dist)}`);
  assert.equal(b30.peaks.grok?.inflight || 0, 0, '30单编码压测 Grok 瞬时在途必须始终为 0');
  assert.equal((b30.dist.neon || 0) + (b30.dist.codex || 0) + (b30.dist.agy || 0), 30, '30单全由三家非媒体执行者承接，0丢单');
  assert.equal(b30.ledgerRows.length, 30, '30单零丢单，账本记满 30 条');
  assert.equal(b30.liveMissingModelOrRoute, 0, '30单压测在途 model/route 为空数应为 0');
  assert.ok(b30.decisionTimes.length === 12 && b30.decisionTimes.every(ms => Number.isFinite(ms) && ms <= 100),
    `改派判断耗时应 ≤100ms，实际最大 ${Math.max(...b30.decisionTimes)}ms`);
  const rerouted30 = b30.ledgerRows.filter(r => /^Neon 超限改派到 (Codex|agy)（原因：(擅长|负载)）$/.test(String(r.reroute || '')));
  assert.equal(rerouted30.length, 12, `超出部分应改派至 Codex/agy 并记入台账，实际 ${rerouted30.length}`);
  assert.equal(b30.ledgerRows.filter(r => String(r.reroute || '').includes('Grok')).length, 0, '编码台账不得出现改派到 Grok');
  console.log(`PASS - 18/30单 Neon 压测（18单 6/6/6/Grok 0 严格 ≤6；30单在跑峰值全 ≤6、分布 ${JSON.stringify(b30.dist)}、Grok 0、0丢单、最大判断 ${Math.max(...b30.decisionTimes).toFixed(1)}ms）`);

  // 4. Three 10-task specialty batches (Neon pre-filled 6/6 -> 100% overflow obeys capable list, Grok = 0!)
  const prefill6 = Array.from({ length: 6 }, (_, i) => ({ name: `pre-neon-${i + 1}`, model: 'apily-neon' }));

  // 4a. 10 review tasks pointing at Neon (maker = neon) -> first 6 go to Codex (擅长), next 4 go to agy (负载), 0 back to neon, 0 to Grok
  const bRev = await runStressBatch('10-review', Array.from({ length: 10 }, (_, i) => ({
    name: `rev-${i + 1}`,
    review: true,
    stage: 'review',
    forName: 'mk-neon-task',
    maker: 'neon',
    type: 'review',
  })), { prefill: prefill6 });
  assert.equal(bRev.dist.codex, 6, `复核 10 单应先满 6 单到 Codex（擅长），实际 ${JSON.stringify(bRev.dist)}`);
  assert.equal(bRev.dist.agy, 4, `复核剩余 4 单应全部落到 agy（负载），实际 ${JSON.stringify(bRev.dist)}`);
  assert.equal(bRev.dist.grok || 0, 0, `复核不得溢出到 Grok，实际 ${JSON.stringify(bRev.dist)}`);
  assert.equal(bRev.dist.neon || 0, 0, '复核不得派回写这单的 Neon');
  const revSkillLedger = bRev.ledgerRows.filter(r => r.reroute === 'Neon 超限改派到 Codex（原因：擅长）');
  assert.equal(revSkillLedger.length, 6, '台账应记 6 条「Neon 超限改派到 Codex（原因：擅长）」');

  // 4b. Review maker exclusion: maker = codex -> NEVER routes back to Codex and NEVER to Grok!
  const bRevCodexMaker = await runStressBatch('review-no-maker', Array.from({ length: 4 }, (_, i) => ({
    name: `rev-cm-${i + 1}`,
    review: true,
    stage: 'review',
    forName: 'mk-codex-task',
    maker: 'codex',
    type: 'review',
  })), { prefill: prefill6 });
  assert.equal(bRevCodexMaker.dist.codex || 0, 0, `maker 为 Codex 时复核绝不能派回 Codex，实际 ${JSON.stringify(bRevCodexMaker.dist)}`);
  assert.equal(bRevCodexMaker.dist.agy, 4, `maker 为 Codex 且 Neon 满时应全给 agy，实际 ${JSON.stringify(bRevCodexMaker.dist)}`);
  assert.equal(bRevCodexMaker.dist.grok || 0, 0, '复核排除 maker 后仍不得溢出到 Grok');

  // 4c. 10 copy tasks pointing at Neon -> first 6 go to agy (擅长), next 4 go to Codex (负载), 0 to Grok
  const bCopy = await runStressBatch('10-copy', Array.from({ length: 10 }, (_, i) => ({
    name: `cpy-${i + 1}`,
    type: 'copy',
    skills: ['write'],
  })), { prefill: prefill6 });
  assert.equal(bCopy.dist.agy, 6, `文案 10 单应先满 6 单到 agy（擅长），实际 ${JSON.stringify(bCopy.dist)}`);
  assert.equal(bCopy.dist.codex, 4, `文案剩余 4 单应全部落到 Codex（负载），实际 ${JSON.stringify(bCopy.dist)}`);
  assert.equal(bCopy.dist.grok || 0, 0, `文案不得溢出到 Grok，实际 ${JSON.stringify(bCopy.dist)}`);
  const copySkillLedger = bCopy.ledgerRows.filter(r => r.reroute === 'Neon 超限改派到 agy（原因：擅长）');
  assert.equal(copySkillLedger.length, 6, '台账应记 6 条「Neon 超限改派到 agy（原因：擅长）」');

  // 4d. 10 coding tasks pointing at Neon -> evenly distributed across codex/agy (5/5) by load, 0 to Grok
  const bCode = await runStressBatch('10-code', Array.from({ length: 10 }, (_, i) => ({
    name: `cod-${i + 1}`,
    type: 'code',
  })), { prefill: prefill6 });
  assert.equal(bCode.dist.codex, 5, `编码 10 单 Codex 应分得 5 单，实际 ${JSON.stringify(bCode.dist)}`);
  assert.equal(bCode.dist.agy, 5, `编码 10 单 agy 应分得 5 单，实际 ${JSON.stringify(bCode.dist)}`);
  assert.equal(bCode.dist.grok || 0, 0, `编码不得溢出到 Grok，实际 ${JSON.stringify(bCode.dist)}`);
  const nonMediaGrokTotal = (bRev.dist.grok || 0) + (bCopy.dist.grok || 0) + (bCode.dist.grok || 0);
  assert.equal(nonMediaGrokTotal, 0, '复核+文案+编码三组 30 单中 Grok 分到的非媒体单必须为 0');

  console.log(`PASS - 三组 10 单擅长改派（复核 ${JSON.stringify(bRev.dist)}；文案 ${JSON.stringify(bCopy.dist)}；编码 ${JSON.stringify(bCode.dist)}；Grok 非媒体总计 ${nonMediaGrokTotal}；复核排除 maker 命中 100%）`);

  // 5. All 3 non-media full + Grok idle -> queues in capable set (NEVER Grok) + Research + Media only Grok + UI hint-only
  const orderFile = join(scratch, 'unit-order.md');
  writeOrder(orderFile, [
    ['apily', '正常'],
    ['codex', '正常'],
    ['gemini-sub', '正常'],
    ['grok', '正常'],
  ]);
  const sixNeon = Array.from({ length: 6 }, (_, k) => ({ runId: `n${k}`, model: 'apily-neon', state: 'running' }));
  const allThreeFull = [
    ...sixNeon,
    ...Array.from({ length: 6 }, (_, k) => ({ runId: `c${k}`, model: 'gpt-6.3-astra', state: 'running' })),
    ...Array.from({ length: 6 }, (_, k) => ({ runId: `a${k}`, model: 'agy', state: 'running' })),
  ];
  for (const [label, meta] of [
    ['code', { type: 'code' }],
    ['review', { type: 'review', stage: 'review', for: 'mk1', maker: 'neon' }],
    ['copy', { type: 'copy', skills: ['write'] }],
    ['research', { type: 'research', skills: ['anysearch'] }],
  ]) {
    const p = pickOverflowCandidate(allThreeFull, {
      sourceKey: 'neon',
      taskInfo: classifyTask(meta),
      env: { AGENT_FLEET_ORDER_FILE: orderFile },
    });
    assert.equal(p.candidate, null, `${label} 三家全满且 Grok 空闲时留在原队列`);
  }
  const sixCodex = Array.from({ length: 6 }, (_, k) => ({ runId: `cx${k}`, model: 'gpt-6.3-astra', state: 'running' }));
  const resPick = pickOverflowCandidate(sixCodex, {
    sourceKey: 'codex',
    taskInfo: classifyTask({ type: 'research' }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(resPick.candidate?.capKey, 'neon', 'apily 可用时，调研探索从 Codex 改派到 Apily Neon（擅长）');
  assert.equal(resPick.reasonTag, '擅长');
  const apilyStoppedOrder = join(scratch, 'apily-stopped-order.md');
  writeOrder(apilyStoppedOrder, [['apily', '停用'], ['codex', '正常'], ['gemini-sub', '正常']]);
  const stoppedPick = pickOverflowCandidate(sixCodex, {
    sourceKey: 'codex',
    taskInfo: classifyTask({ type: 'research' }),
    env: { AGENT_FLEET_ORDER_FILE: apilyStoppedOrder },
  });
  assert.equal(stoppedPick.candidate?.capKey, 'agy', 'apily 停用时调研探索从 Codex 改派到 agy');
  const resNeonFull = pickOverflowCandidate(sixNeon, {
    sourceKey: 'neon',
    taskInfo: classifyTask({ type: 'research' }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(resNeonFull.candidate?.capKey, 'codex', '调研探索 Neon 满时按名单顺位优先挑 Codex（Codex、agy）');
  assert.equal(resNeonFull.reasonTag, '负载');
  const mediaPick = pickOverflowCandidate(sixNeon, {
    sourceKey: 'neon',
    taskInfo: classifyTask({ type: 'media', skills: ['imagegen'] }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(mediaPick.candidate?.capKey, 'grok', '图片/视频/社媒只给 Grok');
  assert.equal(mediaPick.reasonTag, '擅长');

  const sixGrok = Array.from({ length: 6 }, (_, k) => ({ runId: `g${k}`, model: 'grok-cli:default', state: 'running' }));
  const mediaFull = pickOverflowCandidate(sixGrok, {
    sourceKey: 'grok',
    taskInfo: classifyTask({ type: 'media' }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(mediaFull.candidate, null, 'Grok 满时媒体单留在 Grok 排队，不改派到非 Grok');

  const uiPick = pickOverflowCandidate(sixNeon, {
    sourceKey: 'neon',
    taskInfo: classifyTask({ type: 'ui', skills: ['design'] }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(uiPick.candidate, null, 'UI 任务只提示不自动改派');

  // Dry-run UI hint & overflow preview
  const dryRuns = join(scratch, 'dry-runs');
  mkdirSync(dryRuns, { recursive: true });
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(dryRuns, `nr${i}.queue.json`), JSON.stringify({ runId: `nr${i}`, model: 'apily-neon', state: 'running', createdAt: 1000 + i }));
  }
  const dryRevExplicit = spawnSync('python3', [
    join(root, 'src/fleet-go.py'), 'new', 'dry-rev-full',
    '--to', 'gemini', '--model', 'apily-neon', '--xhigh',
    '--stage', 'review', '--for', 'nonexistent-maker',
    '--auth', 'review', '--action', '只读', '--goal', '测试复核预览',
    '--on', 'local', '--local-reason', '测试', '--no-lint', '--dry-run',
  ], {
    env: { ...process.env, HOME: scratch, AGENT_FLEET_RUNS_DIR: dryRuns, AGENT_FLEET_ORDER_FILE: orderFile },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(dryRevExplicit.status, 0, dryRevExplicit.stderr);
  assert.match(dryRevExplicit.stderr, /提示：Neon 超限（在途 6\/6：在跑 6、排队 0），点名通道不改派，实际派发时将留在原队列等空位/, dryRevExplicit.stderr);

  const dryRevAuto = spawnSync('python3', [
    join(root, 'src/fleet-go.py'), 'new', 'dry-rev-auto',
    '--stage', 'review', '--for', 'nonexistent-maker',
    '--auth', 'review', '--action', '只读', '--goal', '测试自动选人复核预览',
    '--on', 'local', '--local-reason', '测试', '--no-lint', '--dry-run',
  ], {
    env: { ...process.env, HOME: scratch, AGENT_FLEET_RUNS_DIR: dryRuns, AGENT_FLEET_ORDER_FILE: orderFile },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(dryRevAuto.status, 0, dryRevAuto.stderr);
  assert.match(dryRevAuto.stderr, /提示：Neon 超限（在途 6\/6：在跑 6、排队 0），实际派发时将自动改派到 Codex（原因：擅长）/, dryRevAuto.stderr);

  const dryUi = spawnSync('python3', [
    join(root, 'src/fleet-go.py'), 'new', 'dry-ui-hint',
    '--to', 'gemini', '--model', 'apily-neon', '--xhigh',
    '--type', 'ui',
    '--auth', 'review', '--action', '只读', '--goal', '测试 UI 提示',
    '--on', 'local', '--local-reason', '测试', '--no-lint', '--dry-run',
  ], {
    env: { ...process.env, HOME: scratch, AGENT_FLEET_RUNS_DIR: dryRuns, AGENT_FLEET_ORDER_FILE: orderFile },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(dryUi.status, 0, dryUi.stderr);
  assert.match(dryUi.stderr, /提示：UI 任务由 MacBook 主会话 Claude 子代理承担，fleet 仅提示不自动改派/, dryUi.stderr);

  // All other executors stopped -> stays queued without rejecting
  writeOrder(orderFile, [
    ['apily', '正常'],
    ['codex', '停用'],
    ['gemini-sub', '停用'],
    ['grok', '停用'],
  ]);
  const onlySelf = pickOverflowCandidate(sixNeon, {
    sourceKey: 'neon',
    taskInfo: classifyTask({ type: 'code' }),
    env: { AGENT_FLEET_ORDER_FILE: orderFile },
  });
  assert.equal(onlySelf.candidate, null, '其余全停用时回落到自身排队，不拦截不丢单');
  assert.equal(executorCapBusy({ runId: 'x', model: 'apily-neon', readonly: true }, sixNeon), true, '只读单同样受在途并发上限约束');

  console.log('PASS - 媒体只给 Grok、UI 仅提示不改派、dry-run 预览、全停用不拦截');
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
