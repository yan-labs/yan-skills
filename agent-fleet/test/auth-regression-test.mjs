// 派单工具精简版 r2–r5 四轮独立复审的复现用例与对照组回归（fleet-slim-r6）。
// 每个用例带编号：R<轮>-<必修号><序号>，对照组以 C 结尾；任何改动只要让其中一条回到复审时的错误结果就会失败。
// 重点：授权档、动作、写入范围、推送/部署/付费许可只从结构化 grants 读，不再对正文做子串或正则匹配。
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const script = join(root, 'bin/fleet-go');
const temp = mkdtempSync(join(tmpdir(), 'fleet-auth-regression-'));
process.env.AGENT_FLEET_RUNS_DIR = join(temp, 'health-runs');
mkdirSync(process.env.AGENT_FLEET_RUNS_DIR, { recursive: true });
const { continuationRules, briefGrants, legacyGrants, positiveActions } = await import('../src/code-continue.mjs');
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
const go = (args, { input = '', cwd = temp } = {}) => {
  const a = [...args];
  if (['new', 'relaunch', 'amend'].includes(a[0])) {
    if (a[0] === 'new' && !a.includes('--workspace')) a.push('--workspace', 'local');
    if (a[0] === 'new' && !a.includes('--no-lint')) a.push('--no-lint');
    if (!a.includes('--on')) a.push('--on', 'local');
    if (!a.includes('--local-reason')) a.push('--local-reason', 'test fixture');
  }
  return spawnSync(script, a, { encoding: 'utf8', env, input, cwd });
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
const newFile = (name, auth, bodyText, extra = []) => {
  const bodyFile = join(temp, `${name}.body.md`);
  writeFileSync(bodyFile, bodyText);
  const r = go(['new', name, '--to', 'gpt', '--auth', auth, ...extra, '--body', bodyFile, '--no-launch']);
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
  await test('G-1', 'Python 与 JS 正向动作解析同口径（否定、括号、未知项不计）', () => {
    const cases = {
      '改代码 / 本地提交': ['改代码', '本地提交'],
      '改代码 / 本地提交（不推送）': ['改代码', '本地提交'],
      '改代码 / 本地提交 / 不推送': ['改代码', '本地提交'],
      '本地提交，暂不推送': ['本地提交'],
      '改代码 / 本地提交 / 推送': ['改代码', '本地提交', '推送'],
      '只读': ['只读'],
      '只读 / 不部署': ['只读'],
      '部署 / 付费': ['部署', '付费'],
      '禁止推送': [],
      '无需付费': [],
      '调研': [],
      '': [],
    };
    const py = execFileSync('python3', ['-c', `import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
spec = importlib.util.spec_from_file_location('fg', ${JSON.stringify(join(root, 'src/fleet-go.py'))})
fg = importlib.util.module_from_spec(spec); sys.argv = ['fleet-go']; spec.loader.exec_module(fg)
print(json.dumps({k: fg.positive_actions(k) for k in json.loads(sys.stdin.read())}, ensure_ascii=False))`], { input: JSON.stringify(Object.keys(cases)), encoding: 'utf8', env, cwd: temp });
    const pyOut = JSON.parse(py);
    for (const [input, expected] of Object.entries(cases)) {
      assert.deepEqual(positiveActions(input), expected, `JS ${input}`);
      assert.deepEqual(pyOut[input], expected, `Python ${input}`);
    }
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
      assert.ok(!textOf(bp).includes(`- ${proj}`));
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
    const r = spawnSync(script, ['new', 'r2-safe', '--to', 'gpt', '--auth', 'local-commit', '--goal', '安全检查', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 't'], { encoding: 'utf8', env, cwd: empty });
    assert.equal(r.status, 0, r.stderr);
    const ops = r.stdout.match(/细则见 (\S+operations\.md)/)?.[1];
    assert.ok(ops?.startsWith('/') && existsSync(ops), `必读入口须为可读绝对路径：${ops}`);
    for (const token of ['safe-grep/redact', '不动他人改动与进程', '共享工作树，改前核对 git status', '禁 pkill/killall', 'pgrep -fl', 'kill <PID>', '/tmp/r2-safe/']) {
      assert.ok(r.stdout.includes(token), `brief 缺安全动作：${token}`);
    }
    const { SCOPE_LOCK } = await import('../src/scope.mjs');
    for (const token of ['safe-grep/redact', '不动他人改动与进程', '禁 pkill/killall', 'pgrep -fl']) assert.ok(SCOPE_LOCK.includes(token), token);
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
    for (const token of ['冒烟失败须复测一次', '确认来自新实例', '且高于基线', '滚动期零星报错不计入', '样本不足', '超时无答复', '开关回 0%', '受控数据操作']) {
      assert.ok(r.stdout.includes(token), `生产回退判据缺失：${token}`);
    }
    const discipline = r.stdout.match(/原文见 `([^`]+dispatch-discipline\.md)`/)?.[1];
    assert.ok(discipline && existsSync(discipline), '回退原文路径可读');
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
    for (const token of ['可放行 / 不可放行', '现状与证据', '已定决策', '坑与勿重做', '剩余目标', '下一步', '安全点：无进行中的外部写入', '巡检换班，快照在 ', 'r2-review.checkpoint.md']) {
      assert.ok(r.stdout.includes(token), `换班/复核约定缺失：${token}`);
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
      const { bp } = newFile(name, auth, pushBody(action), [...extra, '--write', singleFile]);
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
      const { bp, bodyFile } = newFile(name, 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile]);
      assert.ok(!textOf(bp).includes(PUSH_NOTE));
      relaunch(name, bodyFile, pushBody(next) + '\n第二版\n');
      assert.ok(!textOf(bp).includes(PUSH_NOTE), '不得新增推送许可');
      assert.equal(metaOf(bp).grants.push, false);
    });
  }
  await test('R5-2C1', '对照：正文明确写推送 → 有推送许可', () => {
    const { bp, bodyFile } = newFile('r5-2c1', 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile]);
    relaunch('r5-2c1', bodyFile, pushBody('改代码 / 本地提交 / 推送'));
    assert.ok(textOf(bp).includes(PUSH_NOTE));
    assert.equal(metaOf(bp).grants.push, true);
  });
  await test('R5-2C2', '对照：维持原动作只改正文 → 无推送许可', () => {
    const { bp, bodyFile } = newFile('r5-2c2', 'local-commit', pushBody('改代码 / 本地提交'), ['--write', singleFile]);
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
  await test('R5-3', 'code-runner 把 meta grants 传给续做规则与 JEV', () => {
    const src = readFileSync(join(root, 'src/code-runner.mjs'), 'utf8');
    assert.match(src, /const taskGrants = briefGrants\(prompt, briefMetaInit\)/);
    assert.equal((src.match(/continuationRules\(state, prompt, workdir, initial, gitRunner, taskGrants\)/g) || []).length, 2);
    assert.equal((src.match(/reportContinuation\(state, stages, prompt, taskGrants\)/g) || []).length, 2);
    assert.match(src, /judgeContinuation\(\{ brief: prompt, grants: taskGrants/);
  });

  console.log(`授权回归：${results.length} 条用例全部通过（${results.join(' ')}）。`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
