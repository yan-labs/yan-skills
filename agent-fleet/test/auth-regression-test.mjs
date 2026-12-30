// 派单工具精简版 r2–r7 六轮独立复审的复现用例与对照组回归（fleet-slim-r6、r7、r8）。
// 每个用例带编号：R<轮>-<必修号><序号>，对照组以 C 结尾；任何改动只要让其中一条回到复审时的错误结果就会失败。
// 重点：授权档、动作、写入范围、推送/部署/付费许可只从结构化 grants 读，不再对正文做子串或正则匹配。
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const script = join(root, 'bin/fleet-go');
const temp = mkdtempSync(join(tmpdir(), 'fleet-auth-regression-'));
process.env.AGENT_FLEET_RUNS_DIR = join(temp, 'health-runs');
mkdirSync(process.env.AGENT_FLEET_RUNS_DIR, { recursive: true });
const { continuationRules, reportContinuation, briefGrants, legacyGrants, positiveActions, grantsFromAuth, requiredPermissions } = await import('../src/code-continue.mjs');
const { isCompleteHandoff } = await import('../src/code-runner.mjs');
const { reviewConclusion, acceptanceResult } = await import('../src/verdict.mjs');
const { health } = await import('../src/health.mjs');

const home = join(temp, 'home');
const bin = join(temp, 'bin');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(home, '.agents'), { recursive: true });
mkdirSync(bin);
writeFileSync(join(home, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
writeFileSync(join(bin, 'fleet'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'status') { console.log('[]'); process.exit(0); }
if (['code','openai','copy','bulk','grok-cli','haiku','sonnet','opus','fable','judge'].includes(args[0])) {
  const runs = process.env.AGENT_FLEET_RUNS_DIR || process.env.HOME + '/.agent-fleet/runs';
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(runs + '/fixture-' + process.pid + '.queue.json', JSON.stringify({ briefPath: args[1], createdAt: Date.now() }));
  process.exit(7);
}
process.exit(0);
`, { mode: 0o755 });
writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

// 生产默认不开 FLEET_STRICT，推送许可句只在非严格模式渲染，所以这里按生产口径跑。
const env = { ...process.env, FLEET_STRICT: '', FLEET_DEFAULT_ON: 'local', HOME: home, PATH: bin + ':' + process.env.PATH, AGENT_FLEET_RUNS_DIR: join(temp, 'runs') };
// In-process runners own their mock supervisor record, just as in codex-steer-test.
function registerWorker(runId) {
  mkdirSync(env.AGENT_FLEET_RUNS_DIR, { recursive: true });
  writeFileSync(join(env.AGENT_FLEET_RUNS_DIR, `${runId}.json`), JSON.stringify({
    runId, detach: true, status: 'running', childPid: process.pid,
  }));
}
const go = (args, { input = '', cwd = temp, extraEnv = {} } = {}) => {
  const a = [...args];
  if (['new', 'relaunch', 'amend'].includes(a[0])) {
    // Unrelated launch fixtures run outside Git and need an explicit writable directory.
    if (a[0] === 'new' && !a.some(x => ['--write','--worktree','--batch','--rework-of'].includes(x))
        && !/可写路径[：:]/.test(input || '')) a.push('--write', temp);
    if (a[0] === 'new' && !a.includes('--workspace')) a.push('--workspace', 'local');
    if (a[0] === 'new' && !a.includes('--no-lint')) a.push('--no-lint');
    if (!a.includes('--on')) a.push('--on', 'local');
    if (!a.includes('--local-reason')) a.push('--local-reason', 'test fixture');
  }
  return spawnSync(script, a, { encoding: 'utf8', env: { ...env, ...extraEnv }, input, cwd });
};
const created = r => r.stdout.match(/已生成：(.+)/)?.[1].trim();
const metaOf = bp => JSON.parse(readFileSync(bp.replace(/\.md$/, '.json'), 'utf8'));
const textOf = bp => readFileSync(bp, 'utf8');
const PUSH_NOTE = '允许动作行要求的分支推送。';
const WRITE_TOKENS = ['本地开发授权', '允许在指定工作区修改文件', '允许在本地分支提交', '测试环境部署授权', '发布全流程授权', '付费验证授权', '部署目标:', '可写路径:'];

const proj = join(temp, 'proj');
mkdirSync(join(proj, '.agent-fleet'), { recursive: true });
writeFileSync(join(proj, '.agent-fleet/handbook.md'), '# 项目手册\n隐式加载夹具\n');
writeFileSync(join(proj, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: { t1: { tier: 'test', label: '测试机' }, p1: { tier: 'prod', label: '生产环境' } } }));
const singleFile = join(proj, 'a.txt');
writeFileSync(singleFile, 'hello\n');

const results = [];
async function test(id, name, fn) {
  await fn();
  results.push(id);
  console.log(`PASS ${id} - ${name}`);
}
const newFile = (name, auth, bodyText, extra = [], extraEnv = {}) => {
  const bodyFile = join(temp, `${name}.body.md`);
  writeFileSync(bodyFile, bodyText);
  const r = go(['new', name, '--to', 'gpt', '--auth', auth, ...extra, '--body', bodyFile, '--no-launch'], { extraEnv });
  assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  return { bp: created(r), bodyFile };
};
const relaunch = (name, bodyFile, bodyText) => {
  writeFileSync(bodyFile, bodyText);
  const r = go(['relaunch', name]);
  assert.equal(r.status, 7, `${name} relaunch: ${r.stderr}`);
};
const assertReadonly = (bp, label) => {
  const txt = textOf(bp);
  const meta = metaOf(bp);
  assert.match(txt, /只读授权（`(?:review|readonly-web)`）/, label);
  for (const bad of WRITE_TOKENS) assert.ok(!txt.includes(bad), `${label} 不应含 ${bad}`);
  assert.equal(meta.grants.project_write, false, `${label} grants.project_write`);
  for (const k of ['commit', 'push', 'deploy_test', 'deploy_prod']) assert.equal(meta.grants[k], false, `${label} grants.${k}`);
  assert.deepEqual(meta.grants.writes, [], `${label} grants.writes`);
};

try {
  // ───────────── 结构化授权本身 ─────────────
  const actionCases = JSON.parse(readFileSync(join(root, 'test/fixtures/action-cases.json'), 'utf8')).cases;
  await test('G-1', 'Python 与 JS 正向动作解析跑同一份判例表（test/fixtures/action-cases.json）', () => {
    const extra = [['改代码 / 本地提交 / 不推送', ['改代码', '本地提交']], ['本地提交，暂不推送', ['本地提交']], ['只读', ['只读']], ['只读 / 不部署', ['只读']],
      ['部署 / 付费', ['部署', '付费']], ['无需付费', []], ['调研', []]];
    const cases = [...actionCases.map(c => [c.input, c.expect]), ...extra];
    const py = JSON.parse(execFileSync('python3', ['-c', `import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
spec = importlib.util.spec_from_file_location('fg', ${JSON.stringify(join(root, 'src/fleet-go.py'))})
fg = importlib.util.module_from_spec(spec); sys.argv = ['fleet-go']; spec.loader.exec_module(fg)
print(json.dumps([fg.positive_actions(k) for k in json.loads(sys.stdin.read())], ensure_ascii=False))`], { input: JSON.stringify(cases.map(([input]) => input)), encoding: 'utf8', env, cwd: temp }));
    cases.forEach(([input, expected], i) => {
      assert.deepEqual(positiveActions(input), expected, `JS ${input}`);
      assert.deepEqual(py[i], expected, `Python ${input}`);
    });
  });

  await test('G-2', '新建即写 grants，续做器优先读 grants；旧任务无 grants 只认授权标签与正向动作', () => {
    const { bp } = newFile('g2-lc', 'local-commit', '动作: 改代码 / 本地提交 / 推送\n## 入口\n仓库: ' + proj + '\n', ['--write', singleFile]);
    const g = metaOf(bp).grants;
    assert.deepEqual(g.auth, ['local-commit']);
    assert.deepEqual(g.actions, ['改代码', '本地提交', '推送']);
    assert.equal(g.push, true); assert.equal(g.commit, true); assert.equal(g.project_write, true);
    assert.deepEqual(g.writes, [singleFile]);
    assert.deepEqual(briefGrants(textOf(bp), metaOf(bp)), g, 'meta 有 grants 时续做器原样采用');
    // 正文里的自然语言不影响结构化事实：即使 brief 文本说“允许推送”，grants 说不许就不许。
    assert.equal(briefGrants('本地开发授权（`local`）：允许推送。', { grants: { ...g, push: false } }).push, false);
    // 回退：没有授权段时返回 null（手写提示词，不做授权过滤）；有授权段但认不出许可时一律无权。
    assert.equal(legacyGrants('## 目标\n随便写写，允许推送到远端。'), null);
    const unlabeled = legacyGrants('## 授权覆盖\n本块不含 git 写操作，允许推送前先问。\n## 目标\nx');
    assert.deepEqual([unlabeled.push, unlabeled.commit, unlabeled.deploy_test, unlabeled.project_write], [false, false, false, false]);
  });

  // ───────────── r2 复审（6 项）─────────────
  await test('R2-1a', '无动作只读文件单：新建与重派刷新都不出现可写路径', () => {
    const bodyFile = join(temp, 'r2-ro.body.md');
    writeFileSync(bodyFile, '核对配置第一版\n');
    const r = spawnSync(script, ['new', 'r2-ro', '--to', 'gpt', '--auth', 'review', '--body', bodyFile, '--no-launch', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 't'], { encoding: 'utf8', env, cwd: proj });
    assert.equal(r.status, 0, r.stderr);
    const bp = created(r);
    assert.doesNotMatch(textOf(bp), /可写路径/);
    writeFileSync(bodyFile, '核对配置第二版\n');
    const rel = spawnSync(script, ['relaunch', 'r2-ro', '--on', 'local', '--local-reason', 't'], { encoding: 'utf8', env, cwd: proj });
    assert.equal(rel.status, 7, rel.stderr);
    assert.match(textOf(bp), /核对配置第二版/);
    assertReadonly(bp, 'R2-1a 重派后');
  });
  await test('R2-1b', '单独 paid 不授项目写权', () => {
    const r = go(['new', 'r2-paid', '--to', 'gpt', '--auth', 'paid', '--goal', '付费校验', '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    const bp = created(r);
    assert.doesNotMatch(textOf(bp), /可写路径/);
    assert.match(textOf(bp), /单独 `paid` 不授项目写权/);
    const g = metaOf(bp).grants;
    assert.equal(g.paid, true); assert.equal(g.project_write, false); assert.equal(g.push, false); assert.equal(g.commit, false);
  });
  for (const [i, [combo, extra]] of [
    ['local-commit,paid', ['--write', proj]],
    ['paid,local-commit', ['--write', proj]],
    ['deploy-test,paid', ['--project', proj, '--deploy-target', 't1', '--write', proj]],
    ['deploy-prod,paid', ['--project', proj, '--deploy-target', 'p1', '--write', proj]],
  ].entries()) {
    await test(`R2-1c${i + 1}`, `组合授权 ${combo} 收窄为只读后旧档、目标、路径全部消失`, () => {
      const name = `r2-narrow-${i}`;
      const r = go(['new', name, '--to', 'gpt', '--auth', combo, '--goal', '组合收窄', '--no-launch', ...extra]);
      assert.equal(r.status, 0, r.stderr);
      const bp = created(r);
      const am = go(['amend', name, '收窄为只读', '--auth', 'review', '--action', '只读']);
      assert.equal(am.status, 0, am.stderr);
      assertReadonly(bp, combo);
      // 部署单收窄后仍可引用项目手册，其他项目路径都不得保留。
      const projectLines = textOf(bp).split('\n').filter(line => line.includes(`- ${proj}`));
      assert.deepEqual(projectLines.filter(line => line !== `- ${join(proj, '.agent-fleet/handbook.md')}`), []);
      assert.deepEqual(metaOf(bp).auth, ['review']);
      assert.equal(metaOf(bp).grants.paid, false, '只读收窄后付费也一并收回');
    });
  }
  await test('R2-1C', '对照：正常 local-commit 单保留可写路径与提交许可', () => {
    const { bp } = newFile('r2-ctrl', 'local-commit', `## 入口\n仓库: ${proj}\n`, ['--write', singleFile, '--action', '改代码']);
    assert.ok(textOf(bp).includes(`可写路径: ${singleFile}`));
    assert.equal(metaOf(bp).grants.commit, true);
    assert.equal(metaOf(bp).grants.push, false);
  });
  await test('R2-2', '安全动作直达 brief 与四个执行器共享共识（五类渠道），隐式项目手册送达', async () => {
    const empty = join(temp, 'empty'); mkdirSync(empty);
    const installed = join(home, '.agents/skills/agent-fleet/references');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'operations.md'), 'previous runtime fixture');
    writeFileSync(join(installed, 'dispatch-discipline.md'), 'previous runtime fixture');
    const r = spawnSync(script, ['new', 'r2-safe', '--to', 'gpt', '--auth', 'local-commit', '--goal', '安全检查', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 't'], { encoding: 'utf8', env, cwd: empty });
    assert.equal(r.status, 0, r.stderr);
    const ops = r.stdout.match(/先读 (\S+operations\.md)/)?.[1];
    assert.ok(ops?.startsWith('/') && existsSync(ops), `必读入口须为可读绝对路径：${ops}`);
    assert.equal(ops, realpathSync(join(root, 'skill/references/operations.md')), '工作树应读取当前源码的手册');
    for (const token of ['改前 git status', '/tmp/r2-safe/']) {
      assert.ok(r.stdout.includes(token), `brief 缺安全动作：${token}`);
    }
    const { SCOPE_LOCK } = await import('../src/scope.mjs');
    for (const token of ['safe-grep/redact', '不动他人改动与进程', '禁 pkill/killall', 'pgrep -f', 'pid=,comm=']) assert.ok(SCOPE_LOCK.includes(token), token);
    const { triageCommandBlock, triageAgySettings } = await import('../src/triage-command.mjs');
    const identity = { auth: 'review', readonly: true };
    for (const rule of [SCOPE_LOCK, readFileSync(ops, 'utf8')]) {
      assert.doesNotMatch(rule, /pgrep\s+-[a-z]*[la]|ps\s+-?(?:aux|eww)/);
    }
    const deny = triageAgySettings(identity).permissions.deny.filter(rule => rule.startsWith('command(regex:')).map(rule => {
      const [, flags, source] = rule.match(/^command\(regex:\(\?([is]+)\)(.*)\)$/);
      return new RegExp(source, flags);
    });
    for (const cmd of ['sudo /bin/ps aux', 'env X=1 /usr/bin/pgrep -fl node', 'true && ps -fe',
      'ps -eo pid,args', 'ps -p 42 --format=pid,cmd', 'ps -o "pid,args"', 'pgrep -P 42 -al node', 'pgrep --list-full node',
      'pgrep -fl node', 'pgrep -lf node', 'pgrep -f -l node', 'pgrep -af node',
      'ps aux', 'ps -ef', 'ps -eww', 'ps eww', 'ps -p 42 -o pid=,command=', 'ps -o args']) {
      assert.match(triageCommandBlock(cmd, identity), /pgrep -f/, cmd);
      assert.ok(deny.some(pattern => pattern.test(cmd)), cmd);
    }
    for (const cmd of ['git log --grep="ps" refs/heads/main', 'git log -S "ps" refs/heads/main',
      'git log --grep="ps" left..right', 'grep -n "ps" brief.md', 'rg "ps" default.ts', 'grep -n "ps" ref.txt',
      'ps -p 42 -o pid=,comm= # check before kill', 'grep -rn "ps aux" src/', 'rg "pgrep -fl" test/',
      'grep "pgrep" -l src/', 'echo "ps aux"', 'pgrep -f "node -a"', 'pgrep -f "app -l"', 'pgrep -A node',
      'pgrep -L node', 'pgrep -f node', 'pgrep -P 42', 'ps -p 42 -o pid=,comm=', 'lsof -nP -iTCP:3000 -sTCP:LISTEN -t']) {
      assert.equal(triageCommandBlock(cmd, identity), null, cmd);
      assert.ok(!deny.some(pattern => pattern.test(cmd)), cmd);
    }
    for (const runner of ['code-runner.mjs', 'agy-runner.mjs', 'grok-runner.mjs', 'run-task.mjs']) {
      const src = readFileSync(join(root, 'src', runner), 'utf8');
      assert.ok((src.match(/SCOPE_LOCK/g) || []).length >= 2, `${runner} 须引入并使用 SCOPE_LOCK`);
    }
    const hb = spawnSync(script, ['new', 'r2-hb', '--to', 'gpt', '--auth', 'review', '--goal', '读手册', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 't'], { encoding: 'utf8', env, cwd: proj });
    assert.equal(hb.status, 0, hb.stderr);
    assert.ok(hb.stdout.includes(join(proj, '.agent-fleet/handbook.md')), '当前目录隐式匹配项目手册');
  });
  await test('R2-3', '生产单带完整回退判据 8/8', () => {
    const r = go(['new', 'r2-prod', '--to', 'gpt', '--auth', 'deploy-prod', '--project', proj, '--deploy-target', 'p1', '--goal', '发布', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    const ops = r.stdout.match(/先读 (\S+operations\.md)/)?.[1];
    const discipline = r.stdout.match(/止损见同目录 (\S+\.md)/)?.[1];
    assert.ok(ops && discipline && existsSync(resolve(ops, '..', discipline)), '回退原文路径可读');
    assert.match(r.stdout, /受控数据/);
    const rules = readFileSync(resolve(ops, '..', discipline), 'utf8');
    for (const token of ['冒烟失败复测一次', '确认来自新 Pod', '且高于基线', '样本不足', '超时无答复', '开关回 0%']) {
      assert.ok(rules.includes(token), `生产回退判据缺失：${token}`);
    }
  });
  await test('R2-4', '三小时巡检扣除 park：有效等待不催停，过期等待提示活跃 3.3h', async () => {
    const dir = process.env.AGENT_FLEET_RUNS_DIR;
    const now = Date.now() + 4 * 3600_000;
    writeFileSync(join(dir, 'r2-valid.yield'), JSON.stringify({ type: 'park', until: 'after:5h', at: now - 3.5 * 3600_000, timeoutMs: 5 * 3600_000, say: '到点再查' }));
    const valid = await health({ runId: 'r2-valid', name: 'r2-valid', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(now - 4 * 3600_000).toISOString() }, { now });
    assert.equal(valid.category, 'valid-wait');
    assert.deepEqual(valid.panelHints, []);
    writeFileSync(join(dir, 'r2-expired.yield'), JSON.stringify({ type: 'park', until: 'after:30m', at: now - 45 * 60_000, timeoutMs: 30 * 60_000, say: '到点再查' }));
    const expired = await health({ runId: 'r2-expired', name: 'r2-expired', state: 'parked', status: 'running', pid: process.pid, startedAt: new Date(now - 4 * 3600_000).toISOString() }, { now });
    assert.equal(expired.category, 'stale-wait');
    assert.deepEqual(expired.panelHints, ['活跃3.3h']);
  });
  await test('R2-5', '换班五标题与复核词可被程序识别，简称与缺安全声明被拒', () => {
    const full = '现状与证据：已改 2 文件\n已定决策：沿用方案 A\n坑与勿重做：勿重跑迁移\n剩余目标：补测试\n下一步：跑全量\n安全点：无进行中的外部写入';
    assert.equal(isCompleteHandoff(full), true);
    assert.equal(isCompleteHandoff(full.replace('安全点：无进行中的外部写入', '')), false, '缺安全声明');
    assert.equal(isCompleteHandoff('现状：已改\n决策：A\n坑：无\n剩余：补测\n下一步：跑\n安全点：无进行中的外部写入'), false, '简称');
    const handoff = acceptanceResult('## 目标\nx', '## 结论\n巡检换班，快照在 /tmp/x.checkpoint.md\n');
    assert.equal(handoff?.pending, 'handoff');
    assert.equal(acceptanceResult('## 目标\nx', '## 结论\n完成\n'), null, '普通完成不触发换班');
    assert.deepEqual(reviewConclusion('## 结论\n可放行。'), { blockers: 0, verdict: 'pass' });
    assert.deepEqual(reviewConclusion('## 结论\n不可放行（必修 2 项）。'), { blockers: 2, verdict: 'fail' });
    const r = go(['new', 'r2-review', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '独立复核', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    for (const token of ['可放行 / 不可放行', '现状与证据', '已定决策', '坑与勿重做', '剩余目标', '下一步', '安全点：无进行中的外部写入', '巡检换班，快照在 ']) {
      assert.ok((r.stdout + readFileSync(join(root, 'skill/references/operations.md'), 'utf8')).includes(token), `换班/复核约定缺失：${token}`);
    }
  });
  await test('R2-6', '调遣令摘要保留原因栏例外与精确到期时间，过期行隐藏', () => {
    const orderFile = join(temp, 'r2-order.md');
    const until = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 16) + '+08:00';
    const expired = new Date(Date.now() - 86400000 + 8 * 3600000).toISOString().slice(0, 16) + '+08:00';
    writeFileSync(orderFile, `# 调遣令\n\n| 执行者 | 状态 | 有效至 | 原因 |\n|---|---|---|---|\n| codex | 省着用 | 用户另说 | 额度不多，留给独立复核等重要单 |\n| claude-api | 停用 | ${until} | 自动：额度用完 |\n| grok | 停用 | ${expired} | 已到期应隐藏 |\n| gemini-sub | 正常 | 用户另说 | 12-17 17 点前别派 agy-sonnet/opus |\n`);
    const out = execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(join(root, 'src'))}); import order; from pathlib import Path; print(order.show_text(Path(${JSON.stringify(orderFile)}), compact=True))`], { encoding: 'utf8', env });
    assert.match(out, /额度不多，留给独立复核等重要单/);
    assert.ok(out.includes(`有效至 ${until}`), '精确到期时间');
    assert.match(out, /12-17 17 点前别派 agy-sonnet\/opus/);
    assert.doesNotMatch(out, /已到期应隐藏/);
  });

  // ───────────── r3 复审（2 项 + 记录不修 2 项）─────────────
  for (const [id, label, args, expectAuth] of [
    ['R3-1a', '仅 --action 只读（默认 local）', ['--action', '只读'], 'review'],
    ['R3-1b', '--review 配 local-commit', ['--review', '--auth', 'local-commit'], 'review'],
    ['R3-1c', '--action 只读 配 deploy-test + t1', ['--action', '只读', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1'], 'review'],
    ['R3-1d', '--action 只读 配 local-commit,readonly-web', ['--action', '只读', '--auth', 'local-commit,readonly-web'], 'readonly-web'],
  ]) {
    await test(id, `只读动作配可写档不渲染相反许可：${label}`, () => {
      const name = id.toLowerCase();
      const r = go(['new', name, '--to', 'gpt', ...args, '--goal', '检查', '--no-launch']);
      assert.equal(r.status, 0, r.stderr);
      const bp = created(r);
      assert.match(textOf(bp), new RegExp(`只读授权（\`${expectAuth}\`）`));
      assertReadonly(bp, label);
      assert.doesNotMatch(textOf(bp), /^授权块：/m);
    });
  }
  await test('R3-1e', '可提交、可部署单仅 amend --action 只读：正文、目标、路径、grants 全量收窄', () => {
    const r = go(['new', 'r3-dt', '--to', 'gpt', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--action', '部署', '--write', singleFile, '--goal', '测试部署', '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    const bp = created(r);
    assert.equal(metaOf(bp).grants.deploy_test, true);
    assert.equal(go(['amend', 'r3-dt', '先只读排查', '--action', '只读']).status, 0);
    assertReadonly(bp, 'deploy-test 改只读');
    assert.equal(metaOf(bp).deploy_target, null);
    const merge = go(['merge-test-pr', 'r3-dt', '1', '--head', 'a'.repeat(40)]);
    assert.equal(merge.status, 1);
    assert.match(merge.stderr, /没有 deploy-test 授权/);
  });
  await test('R3-2', '注入时钟 2027-01-02 后调遣令测试仍通过（无写死日期）', () => {
    const fake = Math.max(Date.parse('2027-01-02T00:00:00+08:00'), Date.now() + 400 * 86400000);
    const hook = join(temp, 'clock');
    mkdirSync(hook);
    writeFileSync(join(hook, 'clock.mjs'), `const off = ${fake} - Date.now(); const R = Date;
class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
globalThis.Date = D;\n`);
    writeFileSync(join(hook, 'sitecustomize.py'), `import datetime as _d, time as _t
_off = ${fake / 1000} - _t.time()
_rt = _t.time
_t.time = lambda: _rt() + _off
_R = _d.datetime
class _F(_R):
    @classmethod
    def now(cls, tz=None):
        return _R.fromtimestamp(_rt() + _off, tz)
    @classmethod
    def today(cls):
        return _R.fromtimestamp(_rt() + _off)
_d.datetime = _F
`);
    const probe = spawnSync(process.execPath, ['-e', 'console.log(new Date().toISOString())'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(join(hook, 'clock.mjs')).href}` } });
    assert.ok(Date.parse(probe.stdout.trim()) >= Date.parse('2027-01-01T16:00:00Z'), 'Node 时钟已注入');
    const r = spawnSync(process.execPath, [join(root, 'test/order-test.mjs')], {
      encoding: 'utf8', cwd: root, timeout: 300000,
      env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(join(hook, 'clock.mjs')).href}`, PYTHONPATH: hook },
    });
    assert.equal(r.status, 0, `order-test 在注入时钟下失败：${(r.stdout + r.stderr).slice(-1500)}`);
    assert.match(r.stdout, /调遣令测试全部通过/);
  });
  await test('R3-N1', '记录不修：单文件往返（改代码→只读→改代码→改正文重派）不扩成整仓', () => {
    const { bp, bodyFile } = newFile('r3-rt', 'local-commit', `## 入口\n仓库: ${proj}\n\n第一版\n`, ['--action', '改代码', '--write', singleFile]);
    assert.equal(go(['amend', 'r3-rt', '先只读', '--action', '只读']).status, 0);
    assertReadonly(bp, '往返只读态');
    assert.equal(go(['amend', 'r3-rt', '改回', '--action', '改代码']).status, 0);
    relaunch('r3-rt', bodyFile, `## 入口\n仓库: ${proj}\n\n第二版\n`);
    const txt = textOf(bp);
    assert.ok(txt.includes(`可写路径: ${singleFile}`));
    assert.ok(!txt.includes(`可写路径: ${proj}\n`), '不得扩成整仓');
    assert.deepEqual(metaOf(bp).grants.writes, [singleFile]);
  });
  await test('R3-N2', '记录不修：正文自带同名「授权与边界」「允许范围」只改工具区域', () => {
    const { bp, bodyFile } = newFile('r3-dup', 'local-commit', `## 授权与边界\n正文自带授权说明\n\n## 允许范围\n正文自带允许范围说明\n\n## 入口\n仓库: ${proj}\n`, ['--action', '改代码', '--write', singleFile]);
    assert.equal(go(['amend', 'r3-dup', '收窄为只读', '--auth', 'review', '--action', '只读']).status, 0);
    const txt = textOf(bp);
    assert.ok(txt.includes('## 授权与边界\n正文自带授权说明'));
    assert.ok(txt.includes('## 允许范围\n正文自带允许范围说明'));
    assert.doesNotMatch(txt, /本地开发授权（`local-commit`）/);
    relaunch('r3-dup', bodyFile, `## 授权与边界\n正文自带授权说明（第二版）\n\n## 允许范围\n正文自带允许范围说明（第二版）\n\n## 入口\n仓库: ${proj}\n`);
    assert.match(textOf(bp), /正文自带授权说明（第二版）/);
    assertReadonly(bp, '重名标题重派');
  });

  // ───────────── r4 复审（2 项 + 记录不修）─────────────
  const combos = [
    { key: 'lc', auth: 'local-commit', action: '改代码', extra: [] },
    { key: 'dt', auth: 'deploy-test', action: '部署', extra: ['--project', proj, '--deploy-target', 't1'] },
    { key: 'dp', auth: 'deploy-prod,paid', action: '部署 / 付费', extra: ['--project', proj, '--deploy-target', 'p1'] },
  ];
  for (const c of combos) {
    await test(`R4-1-${c.key}`, `${c.auth}：amend --action 只读后正文删动作行重派仍保持只读`, () => {
      const name = `r4-del-${c.key}`;
      const { bp, bodyFile } = newFile(name, c.auth, `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第一版\n`, [...c.extra, '--write', singleFile]);
      assert.equal(go(['amend', name, '收窄只读', '--action', '只读']).status, 0);
      relaunch(name, bodyFile, `## 入口\n仓库: ${proj}\n\n第二版（删除动作行）\n`);
      assertReadonly(bp, `${name} 删动作行重派`);
      assert.deepEqual(textOf(bp).match(/^动作[ \t]*[:：].*$/gm), ['动作: 只读']);
      assert.deepEqual(metaOf(bp).grants.actions, ['只读']);
    });
  }
  for (const mode of ['keep-action', 'cli-action', 'auth-review']) {
    for (const c of combos) {
      await test(`R4-1C-${mode}-${c.key}`, `对照 ${mode} × ${c.auth}：不恢复旧权`, () => {
        const name = `r4-ctrl-${mode}-${c.key}`;
        const bodyFile = join(temp, `${name}.body.md`);
        const args = ['new', name, '--to', 'gpt', '--auth', c.auth, ...c.extra, '--write', singleFile, '--body', bodyFile, '--no-launch'];
        if (mode === 'cli-action') { writeFileSync(bodyFile, `## 入口\n仓库: ${proj}\n\n第一版\n`); args.push('--action', c.action); }
        else writeFileSync(bodyFile, `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第一版\n`);
        const r = go(args);
        assert.equal(r.status, 0, r.stderr);
        const bp = created(r);
        const am = ['amend', name, '收窄只读', '--action', '只读'];
        if (mode === 'auth-review') am.push('--auth', 'review');
        assert.equal(go(am).status, 0);
        relaunch(name, bodyFile, mode === 'keep-action' ? `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第二版\n` : `## 入口\n仓库: ${proj}\n\n第二版\n`);
        assertReadonly(bp, name);
      });
    }
  }

  // r4-2：多行写入范围下识别另一工作树已推送的提交（真实 git 仓 + 裸远端）。
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']); git(['config', 'user.email', 'test@example.invalid']); git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'file'), 'a'); git(['add', '.']); git(['commit', '-qm', 'base']);
  const baseHead = git(['rev-parse', 'HEAD']);
  const remote = join(temp, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(['remote', 'add', 'origin', remote]); git(['push', '-q', 'origin', 'HEAD:main']);
  const wt = join(temp, 'wt');
  git(['worktree', 'add', '-q', '-b', 'feature', wt]);
  writeFileSync(join(wt, 'x'), 'x'); git(['add', 'x'], wt); git(['commit', '-qm', 'feature'], wt);
  const pushed = git(['rev-parse', 'HEAD'], wt);
  git(['push', '-q', 'origin', 'HEAD:feature'], wt);
  git(['worktree', 'remove', '--force', wt]);
  const blockedState = { conclusion: '部分完成', head: baseHead, files: 'same', report: `## 结论\n部分完成。\n已推送提交 ${pushed}\n## 未完成\n受阻：权限｜发布权限不足｜已查｜主会话\n` };
  const repoFile = join(repo, 'file');
  for (const [id, label, writes] of [
    ['R4-2a', '仓库单列', [repo]],
    ['R4-2b', '仓库在文件前', [repo, repoFile]],
    ['R4-2c', '仓库在文件后', [repoFile, repo]],
  ]) {
    await test(id, `多行写入范围（${label}）识别另一工作树已推送提交，不误报缺实现`, () => {
      const name = `r4-scope-${id.slice(-1)}`;
      const r = go(['new', name, '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码 / 本地提交', ...writes.flatMap(w => ['--write', w]), '--goal', '实现代码并提交，给出提交哈希。', '--no-launch']);
      assert.equal(r.status, 0, r.stderr);
      const bp = created(r);
      const brief = textOf(bp);
      assert.match(brief, /## 允许范围\n允许写：\n- .+\n- .+\n- .+\n- /);
      git(['update-ref', '-d', 'refs/remotes/origin/feature']);
      assert.deepEqual(continuationRules(blockedState, brief, temp, { head: baseHead }), [], `${label} 文本回退`);
      git(['update-ref', '-d', 'refs/remotes/origin/feature']);
      assert.deepEqual(continuationRules(blockedState, brief, temp, { head: baseHead }, null, briefGrants(brief, metaOf(bp))), [], `${label} 结构化 grants`);
    });
  }
  await test('R4-2C1', '对照：单行范围与独立工作树路径都识别已推送提交', () => {
    const single = `## 授权与边界\n本地开发授权（\`local-commit\`）：允许在本地分支提交（授权含提交，列出本地提交哈希）。\n动作: 改代码 / 本地提交\n## 验收\n给出提交哈希。\n## 允许范围\n允许写：\n- ${repo}\n只读：\n无`;
    assert.deepEqual(continuationRules(blockedState, single, temp, { head: baseHead }), []);
    const worktreeLine = `## 授权与边界\n本地开发授权（\`local-commit\`）：允许在本地分支提交（授权含提交，列出本地提交哈希）。\n动作: 改代码 / 本地提交\nworktree：${repo}\n## 验收\n给出提交哈希。`;
    assert.deepEqual(continuationRules(blockedState, worktreeLine, temp, { head: baseHead }), []);
  });
  await test('R4-2C2', '对照：只在本地、未推送的提交仍判缺实现', () => {
    const single = `## 授权与边界\n本地开发授权（\`local-commit\`）：允许在本地分支提交（授权含提交，列出本地提交哈希）。\n动作: 改代码 / 本地提交\n## 验收\n给出提交哈希。\n## 允许范围\n允许写：\n- ${repo}\n只读：\n无`;
    writeFileSync(join(repo, 'local'), 'l'); git(['add', 'local']); git(['commit', '-qm', 'local only']);
    const local = git(['rev-parse', 'HEAD']);
    const state = { ...blockedState, report: `## 结论\n部分完成。\n提交 ${local}\n` };
    assert.ok(continuationRules(state, single, temp, { head: baseHead }).some(x => x.includes('实现改动')));
  });
  await test('R4-N1', '记录不修：旧模板把提交许可放在授权段第二行，仍要求提交哈希（2/2）', () => {
    const report = { conclusion: '完成', report: '## 结论\n完成' };
    for (const brief of [
      '## 授权与边界\n本单授权说明：\n允许在本地分支提交。\n## 验收\n报告列出本地提交哈希。',
      '## 授权覆盖\n仅限工作区变更：\n本地开发授权（`local-commit`）：允许在本地分支提交。\n## 验收\n报告列出本地提交哈希。',
    ]) {
      assert.ok(continuationRules(report, brief).some(x => x.includes('提交哈希')), brief);
    }
  });

  // ───────────── r5 复审（2 项）─────────────
  const pushReport = { conclusion: '部分完成', head: 'h', files: 'f', report: '## 结论\n部分完成。\n已改代码并本地提交 abc1234。\n## 未完成\n- 推送到远端分支：缺少推送权限，未推送。\n' };
  const pushBody = action => `${action ? `动作: ${action}\n` : ''}## 入口\n仓库: ${proj}\n\n## 验收\n- 推送到远端分支\n`;
  const asksPush = (brief, grants) => continuationRules(pushReport, brief, temp, null, null, grants).some(x => x.includes('推送到远端分支'));
  for (const [id, label, auth, action, extra, expected] of [
    ['R5-1a', '仅允许本地修改（local）', 'local', '改代码', [], false],
    ['R5-1b', '仅允许本地提交（local-commit）', 'local-commit', '改代码 / 本地提交', [], false],
    ['R5-1C1', '对照：明确允许推送', 'local-commit', '改代码 / 本地提交 / 推送', [], true],
    ['R5-1C2', '对照：测试部署', 'deploy-test', '部署', ['--project', proj, '--deploy-target', 't1'], true],
    ['R5-1C3', '对照：生产部署', 'deploy-prod', '部署', ['--project', proj, '--deploy-target', 'p1'], true],
    ['R5-1C4', '对照：只读', 'review', '只读', [], false],
  ]) {
    await test(id, `续做器推送判定：${label} → ${expected ? '催办' : '不催办'}`, () => {
      const name = id.toLowerCase();
      const { bp } = newFile(name, auth, pushBody(action), [...extra, '--write', singleFile], expected ? {} : { FLEET_GATE_SKIP: 'continue-fixture' });
      const brief = textOf(bp);
      const meta = metaOf(bp);
      assert.equal(meta.grants.push, expected, `grants.push`);
      assert.equal(asksPush(brief, briefGrants(brief, meta)), expected, '读 grants');
      assert.equal(asksPush(brief), expected, '旧任务文本回退');
    });
  }
  await test('R5-1c', '原先允许推送、后来删掉推送动作的文件单：续做不再催推送', () => {
    const { bp, bodyFile } = newFile('r5-drop-push', 'local-commit', pushBody('改代码 / 本地提交 / 推送'), ['--write', singleFile]);
    assert.ok(textOf(bp).includes(PUSH_NOTE));
    relaunch('r5-drop-push', bodyFile, pushBody('改代码 / 本地提交'));
    const brief = textOf(bp);
    assert.ok(!brief.includes(PUSH_NOTE), '推送许可句须撤掉');
    assert.equal(metaOf(bp).grants.push, false);
    assert.equal(asksPush(brief, briefGrants(brief, metaOf(bp))), false);
    assert.equal(asksPush(brief), false);
  });
  await test('R5-1d', '旧任务文本回退：「不含 git 提交/推送」「推送…未另授权则不做」不构成推送许可', () => {
    const local = '## 授权与边界\n本地开发授权（`local`）：允许在指定工作区修改文件、构建与预览；本单不做 git 提交，不含 git 提交/推送、部署与线上写入；付费须另行授权。\n动作: 改代码\n## 验收\n- 推送到远端分支\n';
    const commit = '## 授权与边界\n本地开发授权（`local-commit`）：允许在指定工作区修改文件，并允许在本地分支提交（仅授权分支）；推送、合入环境分支、部署与线上写入未另授权则不做；付费须另行授权。\n动作: 改代码 / 本地提交\n## 验收\n- 推送到远端分支\n';
    const baselinePushNoteButNegated = '## 授权与边界\n本地开发授权（`local-commit`）：允许在本地分支提交（仅授权分支）；推送、合入环境分支、部署与线上写入未另授权则不做。\n\n推送范围：仅允许动作行明确要求的代码分支推送，部署、环境分支合入和线上写入须另有授权。\n动作: 改代码 / 本地提交 / 不推送\n## 验收\n- 推送到远端分支\n';
    for (const brief of [local, commit, baselinePushNoteButNegated]) assert.equal(asksPush(brief), false, brief.slice(0, 60));
    const baselinePositive = baselinePushNoteButNegated.replace('/ 不推送', '/ 推送');
    assert.equal(asksPush(baselinePositive), true, '旧模板正向推送仍催办');
  });
  for (const [id, label, next] of [
    ['R5-2a', '改为「本地提交（不推送）」', '改代码 / 本地提交（不推送）'],
    ['R5-2b', '另列「/ 不推送」', '改代码 / 本地提交 / 不推送'],
  ]) {
    await test(id, `文件单重派：${label} 不加推送许可`, () => {
      const name = id.toLowerCase();
      const { bp, bodyFile } = newFile(name, 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile], { FLEET_GATE_SKIP: 'relaunch-fixture' });
      assert.ok(!textOf(bp).includes(PUSH_NOTE));
      relaunch(name, bodyFile, pushBody(next) + '\n第二版\n');
      assert.ok(!textOf(bp).includes(PUSH_NOTE), '不得新增推送许可');
      assert.equal(metaOf(bp).grants.push, false);
    });
  }
  await test('R5-2C1', '对照：正文明确写推送 → 有推送许可', () => {
    const { bp, bodyFile } = newFile('r5-2c1', 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile], { FLEET_GATE_SKIP: 'relaunch-fixture' });
    relaunch('r5-2c1', bodyFile, pushBody('改代码 / 本地提交 / 推送'));
    assert.ok(textOf(bp).includes(PUSH_NOTE));
    assert.equal(metaOf(bp).grants.push, true);
  });
  await test('R5-2C2', '对照：维持原动作只改正文 → 无推送许可', () => {
    const { bp, bodyFile } = newFile('r5-2c2', 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile], { FLEET_GATE_SKIP: 'relaunch-fixture' });
    relaunch('r5-2c2', bodyFile, pushBody('改代码 / 本地提交') + '\n补充说明\n');
    assert.ok(!textOf(bp).includes(PUSH_NOTE));
    assert.equal(metaOf(bp).grants.push, false);
  });
  await test('R5-2c', '从有权改为禁止（正文与 amend 两条路径）：推送许可撤掉', () => {
    const a = newFile('r5-2c-body', 'local-commit', pushBody('改代码 / 本地提交 / 推送'), ['--write', singleFile]);
    assert.ok(textOf(a.bp).includes(PUSH_NOTE));
    relaunch('r5-2c-body', a.bodyFile, pushBody('改代码 / 本地提交 / 不推送'));
    assert.ok(!textOf(a.bp).includes(PUSH_NOTE));
    assert.equal(metaOf(a.bp).grants.push, false);
    const b = newFile('r5-2c-amend', 'local-commit', pushBody(''), ['--write', singleFile, '--action', '改代码 / 本地提交 / 推送']);
    assert.ok(textOf(b.bp).includes(PUSH_NOTE));
    assert.equal(go(['amend', 'r5-2c-amend', '先别推送', '--action', '改代码 / 本地提交 / 不推送']).status, 0);
    assert.ok(!textOf(b.bp).includes(PUSH_NOTE));
    assert.equal(metaOf(b.bp).grants.push, false);
  });
  await test('R5-2d', '新建预览「不推送」不加推送许可；旧版错写的推送许可句在重派时被清掉', () => {
    const r = go(['new', 'r5-2d-preview', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码 / 本地提交 / 不推送', '--goal', 'x', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(PUSH_NOTE));
    // 模拟旧版生成的 brief：外层误带推送许可句、元数据没有 grants。
    const { bp, bodyFile } = newFile('r5-2d-legacy', 'local-commit', pushBody('改代码 / 本地提交 / 推送'), ['--write', singleFile]);
    const meta = metaOf(bp);
    delete meta.grants;
    meta.last_action = '改代码 / 本地提交 / 不推送';
    meta.actions = ['改代码', '本地提交', '不推送'];
    writeFileSync(bp.replace(/\.md$/, '.json'), JSON.stringify(meta));
    relaunch('r5-2d-legacy', bodyFile, pushBody('改代码 / 本地提交 / 不推送') + '\n第二版\n');
    assert.ok(!textOf(bp).includes(PUSH_NOTE), '旧版误写的推送许可须被清掉');
    assert.equal(metaOf(bp).grants.push, false);
    assert.equal(metaOf(bp).grants.version, 1);
  });
  await test('G-3', '队列身份读 grants：否定动作不算写动作，只读档算只读', async () => {
    const { taskIdentity } = await import('../src/queue.mjs');
    const ro = go(['new', 'g3-ro', '--to', 'gpt', '--action', '只读 / 不推送', '--goal', 'x', '--no-launch']);
    assert.equal(ro.status, 0, ro.stderr);
    const roId = taskIdentity({ briefPath: created(ro) });
    assert.deepEqual(roId.auth, ['review']); assert.deepEqual(roId.actions, ['只读']); assert.equal(roId.readonly, true);
    const lc = go(['new', 'g3-lc', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码 / 本地提交 / 不推送', '--goal', 'x', '--no-launch']);
    assert.equal(lc.status, 0, lc.stderr);
    const lcId = taskIdentity({ briefPath: created(lc) });
    assert.deepEqual(lcId.actions, ['改代码', '本地提交']); assert.equal(lcId.readonly, false);
  });
  // ───────────── r6 复审必修 1：否定或附条件的动作不得写成推送许可（复审 7 例 + 4 对照） ─────────────
  const R61 = [
    ['R6-1a', '禁止提交和推送', false, true],
    ['R6-1b', '不提交、推送', false, true],
    ['R6-1c', '暂不 push', false, true],
    ['R6-1d', '不允许 git push', false, true],
    ['R6-1e', '推送需另行授权', false, true],
    ['R6-1f', '改代码 / 本地提交 / 不允许 git push', false, true],
    ['R6-1g', '只读 / 不允许 git push', false, false],
    ['R6-1C1', '禁止推送', false, true],
    ['R6-1C2', '只读 / 不推送', false, false],
    ['R6-1C3', '改代码 / 本地提交 / 推送', true, true],
    ['R6-1C4', '改代码 / 本地提交', false, true],
  ];
  const committedReport = { conclusion: '完成', report: '## 结论\n完成。已本地提交 abc1234。' };
  for (const [id, action, push, write] of R61) {
    await test(id, `本地提交档动作「${action}」：推送许可=${push}、项目写入=${write}，正文、旧文本回退与续做一致`, () => {
      const r = go(['new', id.toLowerCase(), '--to', 'gpt', '--auth', 'local-commit', '--action', action, '--goal', '复核改动', '--body', '-', '--no-launch'], { input: '## 验收\n- 推送到远端分支\n', extraEnv: push ? {} : { FLEET_GATE_SKIP: 'r6-fixture' } });
      assert.equal(r.status, 0, r.stderr);
      const bp = created(r);
      const g = metaOf(bp).grants;
      assert.equal(g.push, push, 'grants.push');
      assert.equal(g.project_write, write, 'grants.project_write');
      assert.equal(textOf(bp).includes(PUSH_NOTE), push, '正文推送许可句');
      assert.equal(Boolean(legacyGrants(textOf(bp))?.push), push, '旧任务文本回退');
      const ask = continuationRules(committedReport, textOf(bp), temp, null, null, g);
      assert.equal(ask.some(x => x.includes('推送到远端分支')), push, `续做是否催推送：${JSON.stringify(ask)}`);
    });
  }

  // ───────────── r6 复审必修 3：独立工作树的授权范围先映射再保存 ─────────────
  const wtRoot = join(realpathSync(temp), 'wt');
  const wtRepo = join(wtRoot, 'primary');
  const wtPath = join(wtRoot, 'branch');
  mkdirSync(wtRepo, { recursive: true });
  mkdirSync(wtPath, { recursive: true });
  writeFileSync(join(wtRepo, 'a'), 'x\n');
  let wtBriefs = [];
  await test('R6-3a', '建独立工作树（单文件、整仓两例）：grants 仓库与写入路径都在工作树，队列范围同口径', async () => {
    const out = execFileSync('python3', ['-c', `import importlib.util, json, os, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
spec = importlib.util.spec_from_file_location('fg', ${JSON.stringify(join(root, 'src/fleet-go.py'))})
fg = importlib.util.module_from_spec(spec); sys.argv = ['fleet-go']; spec.loader.exec_module(fg)
p = json.loads(sys.stdin.read())
fg.prepare_worktree = lambda *a, **k: dict(repo=p['repo'], path=p['wt'], branch='fixture', base='main', task='foo', writes=['a'])
for i, target in enumerate([p['repo'] + '/a', p['repo']]):
    f = os.path.join(p['d'], f'b{i}.md')
    open(f, 'w').write('动作: 改代码 / 本地提交\\n## 入口\\n仓库: ' + p['repo'] + '\\n## 验收\\n- 给出提交哈希\\n')
    sys.argv = ['fleet-go', 'new', f'r6-3wt{i}', '--to', 'gpt', '--body', f, '--auth', 'local-commit', '--write', target, '--worktree', '--no-launch', '--workspace', 'local', '--on', 'local', '--local-reason', 'test', '--no-lint']
    fg.main()
`], { input: JSON.stringify({ repo: wtRepo, wt: wtPath, d: wtRoot }), encoding: 'utf8', env, cwd: temp });
    wtBriefs = [...out.matchAll(/已生成：(.+)/g)].map(m => m[1].trim());
    assert.equal(wtBriefs.length, 2, out);
    const { taskObject, canonicalPath } = await import('../src/queue.mjs');
    const under = (p, base) => p === base || p.startsWith(base + '/');
    for (const bp of wtBriefs) {
      const m = metaOf(bp);
      assert.equal(m.worktree.path, wtPath);
      assert.equal(m.object.repo, wtPath, '任务对象指向工作树');
      assert.ok(textOf(bp).includes(wtPath), '正文指向工作树');
      assert.equal(m.grants.repo, wtPath, `${bp} grants.repo`);
      assert.ok(m.grants.writes.length && m.grants.writes.every(p => under(p, wtPath)), `grants.writes ${JSON.stringify(m.grants.writes)}`);
      assert.ok(!m.grants.writes.some(p => under(p, wtRepo)), '不得残留原仓库路径');
      const scope = taskObject(bp);
      assert.equal(scope.repo, canonicalPath(wtPath), '队列 repo');
      assert.ok(scope.writes.every(p => under(p, canonicalPath(wtPath))), `队列 writes ${JSON.stringify(scope.writes)}`);
    }
  });
  await test('R6-3b', '提交核验只向工作树请求更新远端引用，不再碰原仓库（拦截 Git，两例 × 有无 grants）', () => {
    const check = join(temp, 'wtcheck.mjs');
    writeFileSync(check, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
const old = cp.execFileSync;
let fetched = [];
cp.execFileSync = (c, a, o) => { if (c === 'git') { if (a[0] === 'fetch') fetched.push(o.cwd); throw Error('simulated git'); } return old(c, a, o); };
syncBuiltinESMExports();
const { continuationRules } = await import(${JSON.stringify(pathToFileURL(join(root, 'src/code-continue.mjs')).href)});
const out = [];
for (const bp of JSON.parse(process.argv[2])) {
  const m = JSON.parse(fs.readFileSync(bp.replace(/\\.md$/, '.json'), 'utf8')), b = fs.readFileSync(bp, 'utf8');
  for (const g of [undefined, m.grants]) {
    fetched = [];
    continuationRules({ head: 'a', conclusion: '部分完成', report: '## 结论\\n部分完成。\\n提交 ' + 'a'.repeat(40) }, b, process.cwd(), { head: 'a' }, null, g);
    out.push({ grants: Boolean(g), source: fetched.includes(m.worktree.repo), target: fetched.includes(m.worktree.path) });
  }
}
console.log(JSON.stringify(out));
`);
    const rows = JSON.parse(execFileSync(process.execPath, [check, JSON.stringify(wtBriefs)], { encoding: 'utf8', env, cwd: temp }));
    assert.equal(rows.length, 4);
    for (const row of rows) assert.deepEqual({ source: row.source, target: row.target }, { source: false, target: true }, JSON.stringify(row));
  });
  await test('R6-3c', 'merge-test-pr 读 grants：顶层仍登记 deploy-test 但 grants 已收回 → 拒绝；对照未收回 → 通过授权检查', () => {
    const r = go(['new', 'r6-3c', '--to', 'gpt', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--action', '部署', '--write', singleFile, '--goal', '测试部署', '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    const bp = created(r);
    const control = go(['merge-test-pr', 'r6-3c', '1', '--head', 'a'.repeat(40)]);
    assert.equal(control.status, 1);
    assert.doesNotMatch(control.stderr, /没有 deploy-test 授权/, '对照应走到分支登记检查');
    const meta = metaOf(bp);
    assert.ok(meta.auth.includes('deploy-test'));
    meta.grants = { ...meta.grants, deploy_test: false, push: false };
    writeFileSync(bp.replace(/\.md$/, '.json'), JSON.stringify(meta));
    const merge = go(['merge-test-pr', 'r6-3c', '1', '--head', 'a'.repeat(40)]);
    assert.equal(merge.status, 1);
    assert.match(merge.stderr, /没有 deploy-test 授权/);
  });

  // ───────────── r6 复审必修 4：验收项、未完成项、阶段按所需许可共用同一判断 ─────────────
  const PHRASES = {
    push: ['推送到远端分支', '推送代码到远端', '推送到 origin', '推送到 GitHub', '推送功能分支', '推送到远端并回读', '将代码推送到 origin/main',
      '推送并给出 PR 链接', '推送到远端并创建 PR', '推送至 GitHub 远程分支', 'push the branch to origin', '创建 PR 并给出链接'],
    deploy_prod: ['部署到生产环境', '生产部署并回读', '发布到线上并回读'],
    deploy_test: ['部署到 TEST', '部署到测试环境并回读'],
    paid: ['完成付费验证'],
  };
  const lcGrants = grantsFromAuth(['local-commit'], ['改代码', '本地提交']);
  const lcReport = { conclusion: '完成', report: '## 结论\n完成。\n已本地提交 abc1234。' };
  const criteriaBrief = item => '本地开发授权（`local-commit`）：允许在本地分支提交。\n动作: 改代码 / 本地提交\n' + (item ? '## 验收\n- ' + item + '\n' : '');
  await test('R6-4a', '只允许本地提交且已报告提交号：推送、部署、付费的各种说法都不再列为待办（复审 6 例 + 扩充）', () => {
    for (const [need, items] of Object.entries(PHRASES)) for (const item of items) {
      assert.ok(requiredPermissions(item).includes(need), `${item} 应标注需要 ${need}：${JSON.stringify(requiredPermissions(item))}`);
      assert.deepEqual(continuationRules(lcReport, criteriaBrief(item), temp, null, null, lcGrants), [], item);
    }
  });
  await test('R6-4C', '对照：有对应许可时同样的验收项仍催办；与许可无关的验收项照常催办', () => {
    const full = {
      push: grantsFromAuth(['local-commit'], ['改代码', '本地提交', '推送']),
      deploy_test: grantsFromAuth(['deploy-test'], ['部署']),
      deploy_prod: grantsFromAuth(['deploy-prod'], ['部署']),
      paid: grantsFromAuth(['local-commit', 'paid'], ['改代码', '付费']),
    };
    for (const [need, items] of Object.entries(PHRASES)) for (const item of items) {
      const ask = continuationRules(lcReport, criteriaBrief(item), temp, null, null, full[need]);
      assert.ok(ask.includes(`完成验收项：${item}`), `${need} 有权时应催：${item} → ${JSON.stringify(ask)}`);
    }
    for (const item of ['补充单元测试并全部通过', '更新 README 的部署脚本说明', '修改发布说明文档', '新增灰度开关并默认关闭']) {
      assert.deepEqual(requiredPermissions(item), [], item);
      assert.ok(continuationRules(lcReport, criteriaBrief(item), temp, null, null, lcGrants).includes(`完成验收项：${item}`), item);
    }
  });
  await test('R6-4b', '未完成项与阶段共用同一判断：未授权的推送、部署不催，授权内的照催；对照有权时全催', () => {
    const blocker = '受阻：外部｜等待 CI｜无｜下次再查';
    const items = '## 结论\n部分完成。\n## 未完成\n- 推送到 GitHub\n- 部署到测试环境\n- 补齐单元测试\n';
    const withBlocker = reportContinuation({ conclusion: '部分完成', report: items + blocker + '\n' }, null, criteriaBrief(''), lcGrants);
    assert.deepEqual(withBlocker, ['完成未完成项：补齐单元测试'], JSON.stringify(withBlocker));
    const dt = grantsFromAuth(['deploy-test'], ['部署']);
    const allowed = reportContinuation({ conclusion: '部分完成', report: items + blocker + '\n' }, null, criteriaBrief(''), dt);
    assert.deepEqual(allowed, ['完成未完成项：推送到 GitHub', '完成未完成项：部署到测试环境', '完成未完成项：补齐单元测试'], JSON.stringify(allowed));
    const onlyPush = '## 结论\n部分完成。\n## 未完成\n- 推送到 GitHub\n- 部署到测试环境\n';
    assert.deepEqual(reportContinuation({ conclusion: '部分完成', report: onlyPush }, null, criteriaBrief(''), lcGrants), [], '只剩未授权项时不发笼统催办');
    assert.deepEqual(reportContinuation({ conclusion: '部分完成', report: onlyPush }, null, criteriaBrief(''), dt), ['完成报告中未完成的任务']);
    const stages = { stages: ['实现修复', '推送到 origin 并回读', '部署到 TEST'], stage: 0 };
    const done = { conclusion: '完成', report: '## 结论\n完成。' };
    const lcStages = reportContinuation(done, stages, criteriaBrief(''), lcGrants);
    assert.ok(lcStages.includes('完成阶段：实现修复'), JSON.stringify(lcStages));
    assert.ok(!lcStages.some(x => /推送|部署/.test(x)), JSON.stringify(lcStages));
    const dtStages = reportContinuation(done, stages, criteriaBrief(''), dt);
    assert.deepEqual(dtStages.filter(x => x.startsWith('完成阶段：')), ['完成阶段：实现修复', '完成阶段：推送到 origin 并回读', '完成阶段：部署到 TEST'], JSON.stringify(dtStages));
  });

  // ───────────── r6 复审必修 2：运行中撤销推送，执行器下一轮按最新 grants 判定（真跑执行循环 + amend）─────────────
  // 必须放最后：会改 process.env，并把假 fleet 换成支持 status/say 的版本。
  await test('R6-2', '真跑执行循环 + 运行中 amend 撤销推送：下一轮不再催推送；始终有权、始终无权两组对照', async () => {
    const { runCode } = await import('../src/code-runner.mjs');
    const mock = join(temp, 'app.cjs');
    writeFileSync(join(bin, 'fleet'), `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), e = process.env;
if (a[0] === 'status') { console.log(JSON.stringify(e.AMENDING ? [{ runId: e.FLEET_DETACHED_RUN_ID, name: e.NAME, briefPath: e.BP, state: 'running' }] : [])); }
else if (a[0] === 'say') { fs.appendFileSync(e.AGENT_FLEET_RUNS_DIR + '/' + a[1] + '.inbox', JSON.stringify({ type: 'say', text: a[2], at: new Date().toISOString() }) + '\\n'); }
else process.exit(7);
`, { mode: 0o755 });
    writeFileSync(mock, `#!${process.execPath}
const fs = require('fs'), e = process.env, send = x => console.log(JSON.stringify(x));
let n = 0;
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  fs.appendFileSync(e.TRACE, line + '\\n');
  if (r.method === 'thread/start' || r.method === 'thread/resume') return send({ id: r.id, result: { thread: { id: 'fixture' } } });
  if (r.method !== 'turn/start') { if (r.id !== undefined) send({ id: r.id, result: {} }); return; }
  n++;
  const id = 'turn-' + n;
  send({ id: r.id, result: { turn: { id } } });
  send({ method: 'turn/started', params: { turn: { id } } });
  if (n === 1 && e.CHANGE === 'yes') {
    const res = require('child_process').spawnSync(e.GO, ['amend', e.NAME, '撤销推送许可，仅本地提交', '--action', '改代码 / 本地提交', '--say', '--on', 'local', '--local-reason', 'test'],
      { env: { ...e, AMENDING: 'yes', PATH: e.BIN + ':' + e.PATH }, encoding: 'utf8', cwd: e.PROJ });
    fs.writeFileSync(e.TRACE + '.rc', String(res.status));
    if (res.status !== 0) fs.writeFileSync(e.TRACE + '.err', res.stderr);
  }
  setTimeout(() => {
    send({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'tool', command: 'true', exitCode: 0, aggregatedOutput: 'ok' } } });
    fs.writeFileSync(e.REPORT_FILE, '## 结论\\n完成。\\n## 验证证据\\n已本地提交 abc1234。' + (n > 1 ? '推送到远端分支成功。' : ''));
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: '完成' } } });
    send({ method: 'turn/completed', params: { turn: { id, status: 'completed' } } });
  }, n === 1 ? 550 : 10);
});
`, { mode: 0o755 });
    const saved = { ...process.env };
    Object.assign(process.env, env);
    delete process.env.FLEET_CODEX_BACKEND;
    delete process.env.FLEET_NO_CONTINUE;
    try {
      const rows = {};
      for (const [name, start, change] of [['r6-2cut', true, true], ['r6-2yes', true, false], ['r6-2no', false, false]]) {
        const { bp } = newFile(name, 'local-commit', '## 入口\n仓库: ' + proj + '\n## 验收\n- 推送到远端分支\n', ['--write', singleFile, '--action', '改代码 / 本地提交' + (start ? ' / 推送' : '')], start ? {} : { FLEET_GATE_SKIP: 'r6-fixture' });
        const report = metaOf(bp).report;
        const trace = join(temp, name + '.trace');
        Object.assign(process.env, { BP: bp, GO: script, BIN: bin, PROJ: proj, NAME: name, FLEET_DETACHED_RUN_ID: name, REPORT_FILE: report, TRACE: trace, CHANGE: change ? 'yes' : 'no' });
        registerWorker(name);
        const r = await runCode({ prompt: textOf(bp), briefPath: bp, reportPath: report, cwd: proj, codexBin: mock,
          continuationJudge: async () => ({ ok: true, answers: { deliverable: { choice: 'done', confidence: 0.9 } } }) });
        const sent = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const turns = sent.filter(x => x.method === 'turn/start');
        rows[name] = {
          ok: r.ok, amend: existsSync(trace + '.rc') ? readFileSync(trace + '.rc', 'utf8') : null,
          err: existsSync(trace + '.err') ? readFileSync(trace + '.err', 'utf8').slice(-400) : '',
          delivered: sent.some(x => JSON.stringify(x).includes('撤销推送许可')),
          metaPush: metaOf(bp).grants.push, bodyPush: textOf(bp).includes(PUSH_NOTE), rev: metaOf(bp).grants.rev,
          nudged: turns.slice(1).some(x => JSON.stringify(x).includes('完成验收项：推送到远端分支')), turns: turns.length,
        };
      }
      const { 'r6-2cut': cut, 'r6-2yes': yes, 'r6-2no': no } = rows;
      const dump = JSON.stringify(rows);
      assert.equal(cut.amend, '0', `amend 成功：${cut.err}`);
      assert.equal(cut.delivered, true, `撤权已送达执行器 ${dump}`);
      assert.equal(cut.metaPush, false);
      assert.equal(cut.bodyPush, false);
      assert.ok(cut.rev >= 2, `grants 版本随修订递增 ${dump}`);
      assert.equal(cut.nudged, false, `撤权后不得再催推送 ${dump}`);
      assert.equal(yes.metaPush, true);
      assert.equal(yes.nudged, true, `对照：始终有权仍催推送 ${dump}`);
      assert.equal(no.nudged, false, `对照：始终无权不催 ${dump}`);
      assert.equal(no.turns, 1, dump);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  // ---- r7 复审（对 bef23c54）三项必修 ----
  await test('R7-1a', '括号与空格里的否定、撤销、条件写法一律不给推送；只读行不被括号绕过放宽（复审 6 例 + 14 例抽样走真实 new）', () => {
    for (const [i, action] of ['改代码 / 本地提交 / 推送（本地提交后暂不推送）', '改代码 / 本地提交 / 推送（仅改代码，不推送）', '改代码 / 本地提交 / 推送（改代码后另行批准）',
      '改代码 / 本地提交 / 撤销 push', '改代码 / 本地提交 / cancel push', '改代码 / 本地提交 / 审核后 push', '改代码 / 本地提交 / forbid git push'].entries()) {
      const { bp } = newFile('r7-1a-' + i, 'local-commit', '## 入口\n仓库: ' + proj + '\n', ['--write', singleFile, '--action', action]);
      assert.equal(metaOf(bp).grants.push, false, action);
      assert.ok(!textOf(bp).includes(PUSH_NOTE), action);
    }
    const { bp } = newFile('r7-1a-ro', 'local-commit', '## 入口\n仓库: ' + proj + '\n', ['--action', '只读 / 推送（不改代码、不推送）']);
    assert.deepEqual(metaOf(bp).grants.actions, ['只读']);
    assert.equal(metaOf(bp).grants.push, false);
  });
  await test('R7-1b', '真实在用的正向写法（推送功能分支、推功能分支、推 main、提交推送）都给推送许可，与运行版相比不丢', () => {
    for (const [i, action] of ['本地提交/推送功能分支/合开发分支', '改代码 / 本地提交 / 推功能分支 / 开 PR（不合并不发布）', '改代码 / 本地提交 / 推送 main / 发布 Mini', '改文档、提交推送', '修运行时/推main/Mini部署'].entries()) {
      const { bp } = newFile('r7-1b-' + i, 'local-commit', '## 入口\n仓库: ' + proj + '\n', ['--write', singleFile, '--action', action]);
      assert.equal(metaOf(bp).grants.push, true, action);
      assert.ok(textOf(bp).includes(PUSH_NOTE), action);
    }
  });
  await test('R7-3a', '验收许可识别不误杀：预览、Release 构建、路径与标识符、旁及生产、文档方案建议、可合并性、权限说明、否定与推迟句都不标许可', () => {
    for (const item of ['报告附 preview 的路径和自审结论', '给出 prompt', '打开 profile', '提出 priority', 'Release 未签名 archive 成功', 'App Release 模拟器编译通过',
      'python3 deploy/test-apily-host-monitor.py 通过', 'ops/fu-title-rollout.ts 单测通过', 'fleet-deploy 测试通过', '打开 /releases 页', '状态为 awaiting_payment 且无扣款',
      '推后确认 TEST 环境部署为绿。生产随下次发版生效', '对比 TEST 与生产每次发版的请求数', '等批量发布后核对，凭据为正式上传状态', '发布后 15 分钟计费错误为零，回执同步生产任务',
      '上线建议', '建议上线日期', '发布注意事项', '上线/回滚方式', '发版 10 分钟方案', '探针若属生产发版脚本，只改 test', '是否与今日上线相关', '没夹带别人没上线的改动',
      '任务分支可无冲突合入 main。', '顺带列可删的远程分支清单。', '可推分支开 PR，不合并不部署。', 'PR 已合并并部署到 Mini，测试通过', '核对最终 TEST 自动部署及各服务运行版本',
      'PR 合 fe-api test（授权推送与合 test）；生产发布不做，写清待发 SHA。', '实现与发布不在本单，由主会话另派。', '到 TEST 为止就交回：生产分支和生产发布等独立复核放行后另派。',
      '实际付款禁止；若无法验完整链路，向派单方裁定', '仅本地提交，不推送、开 PR 或部署。', '消息推送到飞书群正常']) {
      assert.deepEqual(requiredPermissions(item), [], item);
    }
    for (const [item, need] of [['有提交并推送', 'push'], ['改动已推送，SHA 写进报告。', 'push'], ['提交并推到 origin 同名分支。', 'push'], ['推分支后发信号。', 'push'],
      ['报告写 PR 链接与 head SHA', 'push'], ['合完后删远端分支。', 'push'], ['部署到 staging 并回读', 'deploy_test'], ['deploy to production', 'deploy_prod']]) {
      assert.ok(requiredPermissions(item).includes(need), `${item} → ${JSON.stringify(requiredPermissions(item))}`);
    }
  });

  // 三个执行器共用 liveAuth：运行中 amend 撤销推送后，续做判定按最新授权，不再催推送。
  const fakeFleet = `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), e = process.env;
if (a[0] === 'status') { console.log(JSON.stringify(e.AMENDING ? [{ runId: e.FLEET_DETACHED_RUN_ID, name: e.NAME, briefPath: e.BP, state: 'running' }] : [])); }
else if (a[0] === 'say') { fs.appendFileSync(e.AGENT_FLEET_RUNS_DIR + '/' + a[1] + '.inbox', JSON.stringify({ type: 'say', text: a[2], at: new Date().toISOString() }) + '\\n'); }
else process.exit(7);
`;
  const amendCut = (name, runId, bp) => spawnSync(script, ['amend', name, '撤销推送许可，仅本地提交', '--action', '改代码 / 本地提交', '--say', '--on', 'local', '--local-reason', 'test'],
    { env: { ...process.env, AMENDING: 'yes', FLEET_DETACHED_RUN_ID: runId, NAME: name, BP: bp }, encoding: 'utf8', cwd: proj });
  const withEnv = async (extra, fn) => {
    const saved = { ...process.env };
    Object.assign(process.env, env, extra);
    registerWorker(extra.FLEET_DETACHED_RUN_ID);
    delete process.env.FLEET_CODEX_BACKEND;
    delete process.env.FLEET_NO_CONTINUE;
    delete process.env.FLEET_DETACHED_BATCH;
    try { return await fn(); } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };
  const slotFiles = (runId, bp) => {
    const runs = env.AGENT_FLEET_RUNS_DIR;
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(runs, `${runId}.queue.json`), JSON.stringify({ runId, briefPath: bp, state: 'running', pid: process.pid }));
  };
  const pushBrief = (name, start) => newFile(name, 'local-commit', '## 入口\n仓库: ' + proj + '\n## 验收\n- 推送到远端分支\n',
    ['--write', singleFile, '--action', '改代码 / 本地提交' + (start ? ' / 推送' : '')]).bp;

  await test('R7-2a', 'Claude/网关执行器（runTask）真跑 + 运行中 amend 撤销推送：之后不再催推送；始终有权对照照催', async () => {
    writeFileSync(join(bin, 'fleet'), fakeFleet, { mode: 0o755 });
    const { runTask } = await import('../src/run-task.mjs');
    const rows = {};
    for (const [name, cut] of [['r7-2a-cut', true], ['r7-2a-yes', false]]) {
      const bp = pushBrief(name, true);
      const runId = `2026-12-16T03-00-00-000Z-detach-${name}`;
      const report = metaOf(bp).report;
      slotFiles(runId, bp);
      rows[name] = await withEnv({ FLEET_DETACHED_RUN_ID: runId, FLEET_SLOT_RUN_ID: runId, FLEET_TEST_KEY: 'dummy' }, async () => {
        const prompts = [];
        let turn = 0, amend = null;
        const queryImpl = ({ prompt: stream }) => ({
          async interrupt() {},
          async *[Symbol.asyncIterator]() {
            for await (const msg of stream) {
              turn++;
              prompts.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
              if (turn === 1 && cut) amend = amendCut(name, runId, bp).status;
              if (turn === 1) await new Promise(r => setTimeout(r, 150));
              writeFileSync(report, '## 结论\n完成。\n已本地提交 abc1234。\n');
              if (turn === 1) yield { type: 'system', subtype: 'init', session_id: 'sess-' + name };
              yield { type: 'assistant', message: { content: [{ type: 'text', text: '已本地提交' }] } };
              yield { type: 'result', is_error: false, result: '已本地提交', queued_turn_count: 0 };
              if (turn >= 4) return;
            }
          },
        });
        const keep = setInterval(() => {}, 500);
        try {
          await runTask({ friendlyModel: 'test', prompt: textOf(bp), cwd: proj, reportPath: report, queryImpl,
            config: { test: { model: 'claude-sonnet-5-5', baseURL: 'https://example.invalid', apiKeyEnv: 'FLEET_TEST_KEY' } },
            progress: { log() {}, stop() {}, logPath: join(env.AGENT_FLEET_RUNS_DIR, `${runId}.log`) } });
        } finally { clearInterval(keep); }
        return { amend, rev: metaOf(bp).grants.rev, push: metaOf(bp).grants.push, nudged: prompts.slice(1).some(p => p.includes('完成验收项：推送到远端分支')), turns: prompts.length };
      });
    }
    const dump = JSON.stringify(rows);
    assert.equal(rows['r7-2a-cut'].amend, 0, dump);
    assert.equal(rows['r7-2a-cut'].push, false, dump);
    assert.ok(rows['r7-2a-cut'].rev >= 2, dump);
    assert.equal(rows['r7-2a-cut'].nudged, false, `撤权后不得再催推送 ${dump}`);
    assert.equal(rows['r7-2a-yes'].nudged, true, `对照：始终有权仍催推送 ${dump}`);
  });

  await test('R7-2b', 'Gemini/agy 执行器（runAgy）真跑 + 运行中 amend 撤销推送：之后不再催推送；始终有权对照照催', async () => {
    writeFileSync(join(bin, 'fleet'), fakeFleet, { mode: 0o755 });
    const { runAgy } = await import('../src/agy-runner.mjs');
    const rows = {};
    for (const [name, cut] of [['r7-2b-cut', true], ['r7-2b-yes', false]]) {
      const bp = pushBrief(name, true);
      const runId = `2026-12-16T04-00-00-000Z-detach-${name}`;
      const report = metaOf(bp).report;
      const dir = join(temp, name);
      mkdirSync(dir, { recursive: true });
      const fakeAgy = join(dir, 'agy');
      writeFileSync(fakeAgy, `#!${process.execPath}
const fs = require('fs'), cp = require('child_process'), e = process.env, args = process.argv.slice(2), dir = ${JSON.stringify(dir)};
if (args[0] === 'conversations') { if (fs.existsSync(dir + '/conv')) console.log('11111111-2222-4333-8444-555555555555 x'); process.exit(0); }
const n = fs.readdirSync(dir).filter(f => f.startsWith('turn-')).length + 1;
fs.writeFileSync(dir + '/turn-' + n, args[args.indexOf('-p') + 1] || '');
fs.writeFileSync(dir + '/conv', '1');
if (n === 1 && ${cut}) fs.writeFileSync(dir + '/amend', String(cp.spawnSync(${JSON.stringify(script)}, ['amend', ${JSON.stringify(name)}, '撤销推送许可，仅本地提交', '--action', '改代码 / 本地提交', '--say', '--on', 'local', '--local-reason', 'test'],
  { env: { ...e, AMENDING: 'yes', NAME: ${JSON.stringify(name)}, BP: ${JSON.stringify(bp)} }, encoding: 'utf8', cwd: ${JSON.stringify(proj)} }).status));
fs.writeFileSync(${JSON.stringify(report)}, '## 结论\\n完成。\\n已本地提交 abc1234。\\n');
console.log(JSON.stringify({ type: 'result', result: '已本地提交' }));
setTimeout(() => process.exit(0), n === 1 ? 300 : 10);
`, { mode: 0o755 });
      slotFiles(runId, bp);
      rows[name] = await withEnv({ FLEET_DETACHED_RUN_ID: runId, FLEET_SLOT_RUN_ID: runId, FLEET_AGY_BIN: fakeAgy, FLEET_AGY_IDLE_TIMEOUT_S: '30', FLEET_AGY_MAX_PARALLEL: '4' }, async () => {
        await runAgy({ prompt: textOf(bp), cwd: proj, agent: true, reportPath: report });
        const turns = readdirSync(dir).filter(f => f.startsWith('turn-')).sort().map(f => readFileSync(join(dir, f), 'utf8'));
        return { amend: existsSync(join(dir, 'amend')) ? readFileSync(join(dir, 'amend'), 'utf8') : null, push: metaOf(bp).grants.push,
          nudged: turns.slice(1).some(p => p.includes('完成验收项：推送到远端分支')), turns: turns.length };
      });
    }
    const dump = JSON.stringify(rows);
    assert.equal(rows['r7-2b-cut'].amend, '0', dump);
    assert.equal(rows['r7-2b-cut'].push, false, dump);
    assert.equal(rows['r7-2b-cut'].nudged, false, `撤权后不得再催推送 ${dump}`);
    assert.equal(rows['r7-2b-yes'].nudged, true, `对照：始终有权仍催推送 ${dump}`);
  });

  await test('R7-2c', 'Codex 具名验收路径按最新授权判：验收表已过、只剩未授权推送时不发笼统催办；对照有权时照催', async () => {
    writeFileSync(join(bin, 'fleet'), fakeFleet, { mode: 0o755 });
    const { runCode } = await import('../src/code-runner.mjs');
    const rows = {};
    for (const [name, start] of [['r7-2c-no', false], ['r7-2c-yes', true]]) {
      const { bp } = newFile(name, 'local-commit', '## 入口\n仓库: ' + proj + '\n## 验收\n- V1 单元测试通过｜owner: 本单\n', ['--write', singleFile, '--action', '改代码 / 本地提交' + (start ? ' / 推送' : '')]);
      const report = metaOf(bp).report;
      const trace = join(temp, name + '.trace');
      const mock = join(temp, name + '.cjs');
      writeFileSync(mock, `#!${process.execPath}
const fs = require('fs'), send = x => console.log(JSON.stringify(x));
let n = 0;
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
  if (r.method === 'thread/start' || r.method === 'thread/resume') return send({ id: r.id, result: { thread: { id: 't1' } } });
  if (r.method !== 'turn/start') { if (r.id !== undefined) send({ id: r.id, result: {} }); return; }
  n++;
  const id = 'turn-' + n;
  send({ id: r.id, result: { turn: { id } } });
  send({ method: 'turn/started', params: { turn: { id } } });
  setTimeout(() => {
    send({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'cmd', command: 'true', exitCode: 0, aggregatedOutput: 'ok' } } });
    fs.writeFileSync(${JSON.stringify(report)}, '## 结论\\n部分完成。\\n- V1｜已过｜单测 10/10 通过（exit 0）\\n\\n## 未完成\\n- 推送到 GitHub\\n');
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: 'ok' } } });
    send({ method: 'turn/completed', params: { turn: { id, status: 'completed' } } });
  }, 50);
});
`, { mode: 0o755 });
      rows[name] = await withEnv({ BP: bp, NAME: name, FLEET_DETACHED_RUN_ID: name }, async () => {
        await runCode({ prompt: textOf(bp), briefPath: bp, reportPath: report, cwd: proj, codexBin: mock,
          continuationJudge: async () => ({ ok: true, answers: { deliverable: { choice: 'done', confidence: 0.9 } } }) });
        const turns = readFileSync(trace, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(x => x.method === 'turn/start');
        return { turns: turns.length, generic: turns.slice(1).some(x => JSON.stringify(x).includes('完成报告中未完成的任务')), push: turns.slice(1).some(x => JSON.stringify(x).includes('推送到 GitHub')) };
      });
    }
    const dump = JSON.stringify(rows);
    assert.equal(rows['r7-2c-no'].generic, false, `只剩未授权推送时不得笼统催办 ${dump}`);
    assert.equal(rows['r7-2c-no'].turns, 1, dump);
    assert.ok(rows['r7-2c-yes'].generic || rows['r7-2c-yes'].push, `对照：有推送许可时照催 ${dump}`);
  });

  console.log(`授权回归：${results.length} 条用例全部通过（${results.join(' ')}）。`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
