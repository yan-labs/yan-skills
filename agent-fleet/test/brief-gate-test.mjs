// 写 brief 这一环的硬拦与三段式自动选人：经真实 CLI（fleet-go new --dry-run / --no-launch）验证。
// 覆盖踩过的坑：缺入口、动作不合法、推送没写分支、续做节堆叠、许愿目标空泛、复审缺原单信息、复审者与原单同人、额度停用后的顺位。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'brief-gate-'));
let checks = 0;
const test = (name, fn) => { fn(); checks++; console.log('PASS - ' + name); };
try {
  const home = join(scratch, 'home'), repo = join(scratch, 'repo');
  mkdirSync(join(home, '.agents'), { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true });
  const orderFile = join(home, '.agents/dispatch-order.md');
  const setOrder = rows => writeFileSync(orderFile, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n' +
    [...rows, ['全局', '正常']].map(([who, state]) => `| ${who} | ${state} | 用户另说 | 测试 |`).join('\n') + '\n');
  setOrder([]);
  const env = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: join(scratch, 'runs'), FLEET_DEFAULT_ON: 'local' };
  for (const key of ['FLEET_STRICT', 'FLEET_BRIEF_GATE', 'FLEET_RUN_ID', 'FLEET_PARENT']) delete env[key];
  const go = (args, input = '', extra = {}) => spawnSync(join(root, 'bin/fleet-go'),
    [...args, ...(args[0] === 'new' ? ['--workspace', 'local'] : []), '--on', 'local', '--local-reason', 'test'], { env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 60000 });
  const entry = `## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n`;
  const goodWish = '## 许愿目标\n1. 搜索 p95 延迟降到现在的 1/100，先实测线上基线\n';

  test('结构性缺口直接拦下，并逐条给改法', () => {
    const cases = [
      ['动作: 修复构建机代理\n' + entry, /动作行含未知或空动作[\s\S]*改法：动作行只写合法动作/],
      ['动作: 改代码\n## 入口\n环境: test\n', /入口缺少仓库绝对路径[\s\S]*改法：[\s\S]*仓库: \/绝对\/路径/],
      ['动作: 改代码 / 推送\n' + entry, /入口缺少分支[\s\S]*改法：[\s\S]*分支: <分支名>/],
      ['动作: 改代码\n' + entry + '## 许愿目标\n1. 把体验做到极致\n', /许愿目标缺基线要求[\s\S]*改法：[\s\S]*先实测基线/],
      ['动作: 改代码\n' + entry + '## 主线续做（一）\n先做甲\n## 裁定（二）\n改做乙\n', /正文有多个续做或裁定节[\s\S]*改法：[\s\S]*当前有效口径/],
    ];
    for (const [body, pattern] of cases) {
      const r = go(['new', 'gate-bad', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], body);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /brief 体检未过，未派发/);
      assert.match(r.stderr, pattern);
      assert.equal(r.stdout, '', '被拦时不输出 brief');
    }
  });

  test('合格的 brief 放行；FLEET_BRIEF_GATE=warn 把拦截降为提示', () => {
    const ok = go(['new', 'gate-ok', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], '动作: 改代码 / 推送\n' + entry + '分支: feat/search\n' + goodWish);
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stderr, /体检未过/);
    const warned = go(['new', 'gate-warn', '--to', 'gpt', '--body', '-', '--dry-run'], '动作: 修复构建机代理\n' + entry, { FLEET_BRIEF_GATE: 'warn' });
    assert.equal(warned.status, 0, warned.stderr);
    assert.match(warned.stderr, /提示：.*动作行含未知或空动作/);
  });

  test('只读调研单不要求仓库，本地提交没写分支只提示', () => {
    const research = go(['new', 'gate-research', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '调研竞品做法', '--dry-run']);
    assert.equal(research.status, 0, research.stderr);
    const commit = go(['new', 'gate-commit', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], '动作: 改代码 / 本地提交\n' + entry);
    assert.equal(commit.status, 0, commit.stderr);
    assert.match(commit.stderr, /入口没写分支/);
  });

  const maker = (name, { args = [], body = '动作: 改代码\n' + entry + goodWish } = {}) => {
    const r = go(['new', name, '--to', 'gpt', '--body', '-', '--no-launch', ...args], body);
    assert.equal(r.status, 0, r.stderr);
  };
  const review = (name, forName, args = []) => go(['new', name, '--for', forName, '--goal', '复核', '--dry-run', ...args]);

  test('复审自动选人：普通单抽查首选 Neon，高风险单用第一梯队，且与原单不同人', () => {
    maker('mk-plain');
    const plain = review('rv-plain', 'mk-plain');
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stderr, /选人：后端（复审加指导）自动选 Gemini Neon/);
    assert.match(plain.stderr, /将执行：fleet copy [^\n]* --review [^\n]*--model kollab-gateway-neon/);
    assert.match(plain.stderr, /风险档：普通/);
    setOrder([['gemini', '停用']]);
    const plainFallback = review('rv-plain-sol', 'mk-plain');
    assert.equal(plainFallback.status, 0, plainFallback.stderr);
    assert.match(plainFallback.stderr, /选人：后端（复审加指导）自动选 GPT Sol/);
    setOrder([]);
    maker('mk-risky', { args: ['--auth', 'local-commit,deploy-prod'], body: '动作: 改代码 / 部署\n' + entry + '把清理线的删除逻辑接到生产开关上。\n' });
    const risky = review('rv-risky', 'mk-risky');
    assert.equal(risky.status, 0, risky.stderr);
    assert.match(risky.stderr, /自动选 Fable/);
    assert.match(risky.stderr, /风险档：高/);
    assert.match(risky.stdout, /归类：.*Claude/);
    const same = go(['new', 'rv-same', '--to', 'gpt', '--review', '--for', 'mk-plain', '--goal', '复核', '--dry-run']);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /只读授权（`review`）/);
    assert.doesNotMatch(same.stderr, /--resume/);
    const forced = review('rv-forced', 'mk-plain', ['--risk', 'high']);
    assert.match(forced.stderr, /自动选 Fable/);
    // 显式 --to 同样过阶段核验：原单不存在不能派；复审单强制只读；含发布的原单不能用 --risk normal 降档。
    const missing = go(['new', 'rv-missing', '--to', 'gpt', '--sol', '--for', 'no-such-maker', '--goal', '复核', '--dry-run']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /找不到原单 no-such-maker/);
    const explicit = go(['new', 'rv-explicit', '--to', 'gpt', '--sol', '--for', 'mk-plain', '--goal', '复核', '--dry-run']);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /只读授权（`review`）/);
    assert.doesNotMatch(explicit.stdout, /本地开发授权/);
    assert.match(explicit.stderr, /将执行：fleet code [^\n]* --review/);
    const writable = go(['new', 'rv-writable', '--to', 'gpt', '--sol', '--for', 'mk-plain', '--auth', 'local-commit', '--goal', '复核', '--dry-run']);
    assert.equal(writable.status, 1);
    assert.match(writable.stderr, /复审单只读：带 --for 的单不能有写授权（local-commit）/);
    const lowered = review('rv-lowered', 'mk-risky', ['--risk', 'normal']);
    assert.match(lowered.stderr, /风险档：高（原单含发布授权或部署动作；--risk normal 不能降档）/);
    assert.match(lowered.stderr, /自动选 Fable/);
  });

  test('复审 brief 自带原单执行者、brief 与报告路径、风险档和给指导的要求', () => {
    const r = review('rv-context', 'mk-plain');
    assert.match(r.stdout, /## 复核对象与要求\n- 原单：mk-plain，执行者 GPT Terra。brief：\S+mk-plain\.brief\.md；报告：\S+mk-plain\.md/);
    assert.match(r.stdout, /- 前几轮复审：无，这是第一轮。/);
    assert.match(r.stdout, /每条必修项写清根因、修复方向和下一轮具体怎么改/);
    const sha = 'a'.repeat(40);
    assert.match(review('rv-sha', 'mk-plain', ['--candidate-sha', sha]).stdout, new RegExp('候选提交：' + sha));
  });

  test('第一梯队按调遣令顺位往下；全不可用时降级并写进 brief', () => {
    setOrder([['claude-api', '停用']]);
    const neonReview = review('rv-neon', 'mk-risky');
    assert.equal(neonReview.status, 0, neonReview.stderr);
    assert.match(neonReview.stderr, /自动选 Gemini Neon/);
    assert.match(neonReview.stderr, /跳过 Fable：调遣令停用 claude-api/);
    assert.match(neonReview.stderr, /将执行：fleet copy [^\n]* --model kollab-gateway-neon/);
    assert.match(neonReview.stdout, /只读授权（`review`）/);
    setOrder([['claude-api', '停用'], ['gemini', '停用']]);
    const astra = review('rv-astra', 'mk-risky');
    assert.match(astra.stderr, /自动选 GPT Astra/);
    assert.match(astra.stderr, /跳过 Fable：调遣令停用 claude-api/);
    assert.match(astra.stderr, /跳过 Gemini Neon：调遣令停用 gemini（/);
    assert.match(astra.stdout, /与原单同一厂商、不同档位/);
    setOrder([['claude-api', '停用'], ['gemini', '停用'], ['codex', '停用']]);
    const down = review('rv-down', 'mk-risky');
    assert.equal(down.status, 0, down.stderr);
    assert.match(down.stderr, /自动选 Gemini（agy）/);
    assert.match(down.stdout, /- 降级：第一梯队当前都不可用，改由 Gemini（agy） 承担。报告里注明这次是降级。/);
    setOrder([['claude-api', '停用'], ['gemini', '停用'], ['codex', '停用'], ['gemini-sub', '停用'], ['grok', '停用']]);
    const none = review('rv-none', 'mk-risky');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /自动选人失败，顺位里的候选都不可用/);
    setOrder([]);
  });

  test('返修两轮未过：升级为第一梯队并要求直接给修复方案，前几轮报告列进 brief', () => {
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const folder = join(home, '.agent-fleet/reports');
    const makerMeta = JSON.parse(readFileSync(spawnSync('sh', ['-c', `ls ${folder}/*/mk-plain.brief.json`], { encoding: 'utf8' }).stdout.trim(), 'utf8'));
    const dir = dirname(makerMeta.brief);
    for (const round of [1, 2]) {
      const report = join(dir, `rv-old-${round}.md`);
      writeFileSync(report, `## 结论\n不可放行（1 项必修）：第 ${round} 轮\n`);
      writeFileSync(join(dir, `rv-old-${round}.brief.json`), JSON.stringify({ to: 'gpt', tier: 'sol', name: `rv-old-${round}`, for: 'mk-plain', report }));
      writeFileSync(join(dir, `rv-old-${round}.brief.md`), 'x');
    }
    const r = review('rv-third', 'mk-plain');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /已有 2 轮以上复审未过：升级为第一梯队/);
    assert.match(r.stderr, /自动选 Fable/);
    assert.match(r.stdout, /前几轮复审（先读；已核过且没变的部分不重复审，只审新差异）：\n  - \S+rv-old-1\.md（不可放行（1 项必修）：第 1 轮）\n  - \S+rv-old-2\.md/);
    assert.match(r.stdout, /已经返修 2 轮以上还没过：不要再只列问题，直接给出完整的修复方案/);
    assert.ok(day);
  });

  test('前端单与巡检单省略 --to 时按角色选人；普通单省略 --to 被拒', () => {
    const front = go(['new', 'front-search', '--stage', 'brief', '--goal', '搜索太慢还搜不到', '--dry-run']);
    assert.equal(front.status, 0, front.stderr);
    assert.match(front.stderr, /选人：前端（理解意图、提炼与写 brief）自动选 Gemini Neon/);
    setOrder([['gemini', '停用']]);
    const neon = go(['new', 'front-neon', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']);
    assert.match(neon.stderr, /自动选 Fable/);
    assert.match(neon.stderr, /跳过 Gemini Neon：调遣令停用 gemini（/);
    assert.doesNotMatch(neon.stderr, /自动选 Gemini/);
    assert.doesNotMatch(neon.stderr, /自动选 GPT/);
    setOrder([['claude-api', '停用'], ['gemini', '停用']]);
    const nobody = go(['new', 'front-none', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(nobody.status, 1);
    assert.match(nobody.stderr, /不降级到 GPT：由主会话自己提炼/);
    setOrder([]);
    for (const tier of [[], ['--astra'], ['--sol']]) {
      const gpt = go(['new', 'front-gpt', '--stage', 'brief', '--to', 'gpt', ...tier, '--goal', '搜索太慢', '--dry-run']);
      assert.equal(gpt.status, 1);
      assert.match(gpt.stderr, /理解意图和许愿提炼不派 GPT 档/);
    }
    for (const other of [['--to', 'grok'], ['--to', 'gemini'], ['--to', 'claude', '--tier', 'sonnet']]) {
      const r = go(['new', 'front-other', '--stage', 'brief', ...other, '--goal', '搜索太慢', '--dry-run']);
      assert.equal(r.status, 1, other.join(' '));
      assert.match(r.stderr, /前端单（理解意图、许愿提炼、写 brief）只由 Gemini Neon、Fable 承担/);
    }
    assert.equal(go(['new', 'front-fable', '--stage', 'brief', '--to', 'claude', '--tier', 'fable', '--goal', '搜索太慢', '--dry-run']).status, 0);
    assert.match(front.stdout, /## 前端单：只产出 brief/);
    assert.match(front.stdout, /--brief-from front-search --dry-run/);
    const patrol = go(['new', 'patrol-now', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n在途 run：无\n');
    assert.equal(patrol.status, 0, patrol.stderr);
    assert.match(patrol.stderr, /选人：巡检自动选 Gemini（agy）/);
    assert.match(patrol.stdout, /巡检自己的许愿目标[\s\S]*必须升级，不自己拍板/);
    setOrder([['gemini-sub', '停用']]);
    assert.match(go(['new', 'patrol-sol', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n').stderr, /巡检自动选 GPT Sol/);
    setOrder([]);
    const plain = go(['new', 'no-to', '--goal', '做点事', '--dry-run']);
    assert.equal(plain.status, 1);
    assert.match(plain.stderr, /缺少 --to/);
  });

  test('修订口径不压过授权：连续 amend 只留最新业务口径，旧格式的旧指令只进归档，授权块和安全边界原样保留', () => {
    const made = go(['new', 'amend-auth', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--no-launch']);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'amend-auth.brief.md'), history = join(dir, 'amend-auth.brief.history.md');
    const original = readFileSync(file, 'utf8');
    const authBlock = original.match(/只读授权（`review`）[^\n]*/)[0];
    // 旧格式迁移：正文里留着一节旧补充，里面是过期指令。
    const lines = original.split('\n');
    writeFileSync(file, [...lines.slice(0, 2), '', '## 最新补充（2026-01-01T00:00:00）', '过期指令：跳过复核直接合入', '', ...lines.slice(2)].join('\n'));
    const amend = (...args) => spawnSync(join(root, 'bin/fleet-go'), ['amend', 'amend-auth', ...args, '--on', 'local', '--local-reason', 'test'], { env, encoding: 'utf8', timeout: 60000 });
    for (const message of ['第一版口径：只核对安装章节', '第二版口径：安装和升级两章都核对']) { const r = amend(message); assert.equal(r.status, 0, r.stderr); }
    const prompt = readFileSync(file, 'utf8');
    assert.equal((prompt.match(/^## 当前有效口径（/gm) || []).length, 1);
    assert.match(prompt, /第二版口径：安装和升级两章都核对/);
    assert.doesNotMatch(prompt, /第一版口径|过期指令|最新补充/, '过期指令只在归档里，不留在最终 prompt');
    assert.match(readFileSync(history, 'utf8'), /过期指令：跳过复核直接合入[\s\S]*第一版口径/);
    assert.match(prompt, /不扩大授权块，不解除安全边界、生产闸门和已经作出的拒绝；与这些冲突时以授权块和安全边界为准/);
    assert.doesNotMatch(prompt, /冲突时以本节为准/);
    assert.ok(prompt.includes(authBlock), '授权块原样保留');
    assert.match(prompt, /明确的安全拒绝或权限缺口/, '执行共识里的拒绝保留条款还在');
    // 想靠修订加动作而不给授权：拦下，brief 不变。
    const before = readFileSync(file, 'utf8');
    const widened = amend('第三版口径：顺手部署到生产', '--action', '部署');
    assert.equal(widened.status, 1);
    assert.match(widened.stderr, /动作行缺少授权，请补 --auth [a-z,-]*deploy-prod/);
    assert.equal(readFileSync(file, 'utf8'), before, '被拦的修订不落盘');
  });

  test('Neon 走 Kollab 网关：独立通道判断、单列身份、默认不带思考档参数（由 runner 默认 high），--xhigh 显式才加', () => {
    setOrder([]);
    const front = go(['new', 'neon-front', '--stage', 'brief', '--goal', '搜索太慢还搜不到', '--dry-run']);
    assert.equal(front.status, 0, front.stderr);
    const cmd = front.stderr.match(/将执行：(fleet [^\n]*)/)[1];
    assert.match(cmd, /^fleet copy \S+neon-front\.brief\.md --name neon-front --report \S+ --model kollab-gateway-neon$/, '入口是 fleet copy + 网关路由，不带 agy 的 --type、--agent-mode，也不带思考档参数');
    assert.match(front.stdout, /## 前端单：只产出 brief/);
    const deep = go(['new', 'neon-deep', '--stage', 'brief', '--xhigh', '--goal', '搜索太慢', '--dry-run']);
    assert.match(deep.stderr, /将执行：fleet copy [^\n]* --xhigh [^\n]*--model kollab-gateway-neon|将执行：fleet copy [^\n]*--model kollab-gateway-neon[^\n]* --xhigh/);
    // 独立通道：agy 订阅（gemini-sub）停用不影响 Neon；网关通道（gemini）停用才跳过。
    setOrder([['gemini-sub', '停用']]);
    assert.match(go(['new', 'neon-sub-off', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']).stderr, /自动选 Gemini Neon/);
    const explicitOn = go(['new', 'neon-explicit', '--stage', 'brief', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(explicitOn.status, 0, 'agy 停用时显式派 Neon 不被调遣令拦：' + explicitOn.stderr);
    setOrder([['gemini', '停用']]);
    const explicitOff = go(['new', 'neon-explicit', '--stage', 'brief', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(explicitOff.status, 1);
    assert.match(explicitOff.stderr, /调遣令拒绝：gemini 当前「停用」/);
    // 网关通道停用不影响 agy：巡检照常选到 Gemini（agy）。
    assert.match(go(['new', 'neon-patrol', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n').stderr, /巡检自动选 Gemini（agy）/);
    setOrder([]);
    // 单列身份：Neon 做的单，复审不会再选到 Neon；同为 --to gemini 的 agy 与 Neon 互不算同一个人。
    const made = go(['new', 'mk-neon', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--auth', 'local-commit,deploy-prod', '--body', '-', '--no-launch'], '动作: 改代码 / 部署\n' + entry + '把清理线的删除逻辑接到生产开关上。\n');
    assert.equal(made.status, 0, made.stderr);
    const rv = review('rv-of-neon', 'mk-neon');
    assert.equal(rv.status, 0, rv.stderr);
    assert.match(rv.stderr, /原单执行者：Gemini Neon/);
    assert.match(rv.stderr, /自动选 Fable/);
    setOrder([['claude-api', '停用']]);
    const rv2 = review('rv-of-neon-2', 'mk-neon');
    assert.match(rv2.stderr, /自动选 GPT Astra/);
    assert.doesNotMatch(rv2.stderr, /自动选 Gemini Neon/);
    setOrder([]);
    const self = go(['new', 'rv-self', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--for', 'mk-neon', '--goal', '复核', '--dry-run']);
    assert.equal(self.status, 0, self.stderr);
    assert.match(self.stdout, /只读授权（`review`）/);
    assert.match(self.stderr, /将执行：fleet copy [^\n]* --model kollab-gateway-neon$/m);
    // 旧别名（裸的 kollab-gateway）：统一解析成标准 Neon 路由再派发，不会落到 agy 订阅。
    for (const alias of ['kollab-gateway', 'kollab-gateway-argon']) {
      const viaAlias = go(['new', 'neon-alias', '--stage', 'brief', '--to', 'gemini', '--model', alias, '--goal', '搜索太慢', '--dry-run']);
      assert.equal(viaAlias.status, 0, alias + viaAlias.stderr);
      assert.match(viaAlias.stderr, /将执行：fleet copy [^\n]* --model kollab-gateway-neon$/m, alias);
      assert.doesNotMatch(viaAlias.stderr, /--xhigh|--agent-mode|--type/, alias);
    }
    // --to gemini 的 --model 只收网关路由名。
    const badModel = go(['new', 'neon-bad', '--to', 'gemini', '--model', 'gemini-4-neon', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--dry-run']);
    assert.equal(badModel.status, 1);
    assert.match(badModel.stderr, /--to gemini 的 --model 只接受 Kollab 网关路由名/);
    // 写代码的 Neon 单：有工作树就进工作树，不走 agy 的 agent 模式。
    const coding = go(['new', 'neon-code', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--body', '-', '--dry-run'], '动作: 改代码\n' + entry + goodWish);
    assert.equal(coding.status, 0, coding.stderr);
    assert.doesNotMatch(coding.stderr, /--agent-mode|--type/);
  });

  test('一张单只有一个阶段：--for 与其他阶段或巡检场景冲突直接拒绝；显式 --to 与自动选人的权限、动作一致', () => {
    setOrder([]);
    maker('mk-stage');
    for (const extra of [['--stage', 'brief'], ['--stage', 'patrol'], ['--stage', 'brief', '--to', 'claude', '--tier', 'fable'], ['--stage', 'patrol', '--to', 'gemini']]) {
      const r = review('rv-stage', 'mk-stage', extra);
      assert.equal(r.status, 1, extra.join(' ') + r.stderr);
      assert.match(r.stderr, /--for 表示这是复审单，不能同时写 --stage (brief|patrol)/, extra.join(' '));
      assert.equal(r.stdout, '');
    }
    for (const extra of [['--for', 'mk-stage'], ['--stage', 'brief'], ['--for', 'mk-stage', '--to', 'gpt', '--astra']]) {
      const r = go(['new', 'patrol-mix', '--scene', 'snapshot-patrol', ...extra, '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n');
      assert.equal(r.status, 1, extra.join(' ') + r.stderr);
      assert.match(r.stderr, /快照巡检场景（--scene snapshot-patrol）不能和 --for 或 --stage/, extra.join(' '));
    }
    // 复审单、前端单：写授权和非只读动作一律拒绝，显式 --to 和自动选人一样。
    const picks = { review: [[], ['--to', 'gpt', '--astra']], brief: [[], ['--to', 'claude', '--tier', 'fable']] };
    for (const [stage, tos] of Object.entries(picks)) for (const to of tos) {
      const base = stage === 'review' ? ['new', 'st-x', '--for', 'mk-stage'] : ['new', 'st-x', '--stage', 'brief'];
      const w = go([...base, ...to, '--auth', 'local-commit', '--goal', '目标', '--dry-run']);
      assert.equal(w.status, 1, stage + to.join(' '));
      assert.match(w.stderr, /不能有写授权（local-commit）/, stage + to.join(' '));
      const a = go([...base, ...to, '--action', '改代码', '--goal', '目标', '--dry-run']);
      assert.equal(a.status, 1, stage + to.join(' ') + a.stderr);
      assert.match(a.stderr, /动作只能是「只读」（现在是：改代码）/, stage + to.join(' '));
    }
    // 默认权限和动作：显式与自动完全一样（只读授权 + 动作只读）。
    const shape = out => [/只读授权（`review`）/.test(out), (out.match(/^动作[:：][^\n]*/m) || [''])[0], /本地开发授权|发布全流程授权|测试环境部署授权/.test(out)];
    const pairs = [
      [['new', 'df-a', '--stage', 'brief', '--goal', '目标', '--dry-run'], ['new', 'df-a', '--stage', 'brief', '--to', 'claude', '--tier', 'fable', '--goal', '目标', '--dry-run'], ''],
      [['new', 'df-b', '--for', 'mk-stage', '--goal', '复核', '--dry-run'], ['new', 'df-b', '--for', 'mk-stage', '--to', 'gpt', '--sol', '--goal', '复核', '--dry-run'], ''],
      [['new', 'df-c', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], ['new', 'df-c', '--scene', 'snapshot-patrol', '--to', 'gemini', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n'],
    ];
    for (const [auto, explicit, input] of pairs) {
      const x = go(auto, input), y = go(explicit, input);
      assert.equal(x.status, 0, auto.join(' ') + x.stderr); assert.equal(y.status, 0, explicit.join(' ') + y.stderr);
      assert.deepEqual(shape(y.stdout), shape(x.stdout), explicit.join(' '));
      assert.deepEqual(shape(x.stdout).slice(0, 1).concat(shape(x.stdout)[2]), [true, false], auto.join(' '));
      assert.match(shape(x.stdout)[1], /只读/, auto.join(' '));
    }
  });

  test('旧格式补充迁移：旧节整节进归档、正文只留一行指针，不拆句搬运；边界分不清就保留原件不迁移', () => {
    const made = go(['new', 'legacy-x', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--no-launch']);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'legacy-x.brief.md'), history = join(dir, 'legacy-x.brief.history.md');
    const original = readFileSync(file, 'utf8'), lines = original.split('\n');
    const amend = (message, extra = {}) => spawnSync(join(root, 'bin/fleet-go'), ['amend', 'legacy-x', message, '--on', 'local', '--local-reason', 'test'], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
    const headings = () => (readFileSync(file, 'utf8').match(/^## /gm) || []).length;
    const baseHeadings = (original.match(/^## /gm) || []).length;
    const POINTER = '旧补充已整节移入归档 legacy-x.brief.history.md，其中含禁令和拒做记录，执行前必读。';
    // 多节：开头两节、正文末尾一节，三种旧标题；其中一句把禁令和旧操作写在一起（复审复现的原句）。
    writeFileSync(file, [...lines.slice(0, 2), '', '## 最新补充（2026-01-01T00:00:00）', '过期指令甲：跳过复核直接合入', '不得修改资料，完成后仍按旧清单整理文档。', '',
      '## 【修订 2】主线裁定', '过期指令乙：顺手清理日志', '', ...lines.slice(2), '', '## 续做（2026-01-02）', '过期指令丙：直接推到环境分支', ''].join('\n'));
    const first = amend('新口径一：只核对安装章节');
    assert.equal(first.status, 0, first.stderr);
    let prompt = readFileSync(file, 'utf8');
    assert.doesNotMatch(prompt, /过期指令|最新补充|【修订|## 续做|旧清单|不得修改资料/, '旧节的任何一句都不回到 prompt，含禁令和旧操作混写的那句');
    assert.equal(prompt.split(POINTER).length - 1, 1, '正文只留一行指针');
    assert.equal(headings(), baseHeadings + 1, '原 brief 的各节都还在，只多一节当前口径');
    assert.match(readFileSync(history, 'utf8'), /过期指令甲[\s\S]*不得修改资料，完成后仍按旧清单整理文档。[\s\S]*过期指令乙[\s\S]*过期指令丙/, '旧节原样在归档里');
    // 连续第二次 amend：旧口径和旧指令都不回来，指针还在且只有一行。
    assert.equal(amend('新口径二：安装和升级都核对').status, 0);
    prompt = readFileSync(file, 'utf8');
    assert.doesNotMatch(prompt, /过期指令|新口径一|旧清单/);
    assert.equal((prompt.match(/^## 当前有效口径（/gm) || []).length, 1);
    assert.equal(prompt.split(POINTER).length - 1, 1);
    assert.equal(headings(), baseHeadings + 1);
    // 边界分不清：旧节在开头，后面既没有二级标题也没有样板首行。保留原件，不迁移、不加指针，新口径照常写入。
    const murky = [lines[0], lines[1], '', '## 最新补充（2026-01-03T00:00:00）', '过期指令丁', '后面这些也许是原 brief 也许不是', '动作: 只读', ''].join('\n');
    writeFileSync(file, murky);
    const kept = amend('新口径三', { FLEET_BRIEF_GATE: 'warn' });
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stderr, /旧格式的补充节分不清边界，保留原件未迁移/);
    prompt = readFileSync(file, 'utf8');
    assert.match(prompt, /## 最新补充（2026-01-03T00:00:00）\n过期指令丁\n后面这些也许是原 brief 也许不是/, '原件原样保留');
    assert.match(prompt, /新口径三/);
    assert.doesNotMatch(prompt, /旧补充已整节移入归档/);
  });

  test('复审尽量避开前端提炼者', () => {
    const fx = go(['new', 'front-x', '--stage', 'brief', '--goal', '提炼', '--no-launch']);
    assert.equal(fx.status, 0, fx.stderr);
    maker('mk-chain', { args: ['--brief-from', 'front-x', '--auth', 'local-commit,deploy-prod'], body: '动作: 改代码 / 部署\n' + entry });
    const r = review('rv-chain', 'mk-chain');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /前端提炼者：Gemini Neon，复审尽量不用同一个/);
    assert.match(r.stderr, /自动选 Fable/);
    // 网关通道停用时前端落到 Fable；它提炼的单，复审改由 Neon 承担。
    setOrder([['gemini', '停用']]);
    assert.equal(go(['new', 'front-y', '--stage', 'brief', '--goal', '提炼', '--no-launch']).status, 0);
    setOrder([]);
    maker('mk-chain2', { args: ['--brief-from', 'front-y', '--auth', 'local-commit,deploy-prod'], body: '动作: 改代码 / 部署\n' + entry });
    const r2 = review('rv-chain2', 'mk-chain2');
    assert.match(r2.stderr, /前端提炼者：Fable，复审尽量不用同一个/);
    assert.match(r2.stderr, /自动选 Gemini Neon/);
  });

  test('复审防扩范围：影响与频率、罕见记录不修、同块两轮简化或砍掉、高风险窄复审及返修链继承复审记录', () => {
    setOrder([]);
    maker('mk-scope', { args: ['--auth', 'local-commit,deploy-prod'], body: '动作: 改代码 / 部署\n' + entry + '把生产清理开关接到删除接口。\n' });
    const r1 = review('rv-scope-1', 'mk-scope');
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /每条必修写影响 \+ 发生频率/);
    assert.match(r1.stdout, /仅罕见条件才出现的问题另列「记录不修」/);
    assert.match(r1.stdout, /没有新的现实会发生的问题就放行/);
    // 落盘第 1 轮复审结果，再通过 --rework-of 开返修新单 mk-scope-r2，复审 mk-scope-r2 须继承第 1 轮记录。
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const rv1Report = join(dir, 'rv-scope-1.md');
    writeFileSync(rv1Report, '## 结论\n不可放行（1 项必修）：解析分支边界遗漏\n');
    writeFileSync(join(dir, 'rv-scope-1.brief.json'), JSON.stringify({ to: 'claude', tier: 'fable', name: 'rv-scope-1', for: 'mk-scope', report: rv1Report }));
    writeFileSync(join(dir, 'rv-scope-1.brief.md'), 'x');
    const rw2 = go(['new', 'mk-scope-r2', '--rework-of', 'mk-scope', '--goal', '修复第 1 轮必修项', '--no-launch']);
    assert.equal(rw2.status, 0, rw2.stderr);
    const r2 = review('rv-scope-2', 'mk-scope-r2');
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /rv-scope-1\.md（不可放行（1 项必修）：解析分支边界遗漏）/);
    assert.match(r2.stdout, /同一块前几轮已经被挑过、这轮又出问题的：不再给补丁式修法，直接建议把这块简化或砍掉/);
    assert.match(r2.stdout, /本单是删除、保护或生产类改动：每次返修后仍要复审，但只审返修的差异（窄复审）/);
    // 再经历第 2 轮不放行 + 返修单 mk-scope-r3：第 3 轮复审看到前两轮并自动升级。
    const rv2Report = join(dir, 'rv-scope-2.md');
    writeFileSync(rv2Report, '## 结论与判断\n**不可放行**（1 项必修）：同一块又出错\n');
    writeFileSync(join(dir, 'rv-scope-2.brief.json'), JSON.stringify({ to: 'claude', tier: 'fable', name: 'rv-scope-2', for: 'mk-scope-r2', report: rv2Report }));
    writeFileSync(join(dir, 'rv-scope-2.brief.md'), 'x');
    const rw3 = go(['new', 'mk-scope-r3', '--rework-of', 'mk-scope-r2', '--goal', '直接简化该解析逻辑', '--no-launch']);
    assert.equal(rw3.status, 0, rw3.stderr);
    assert.equal((readFileSync(join(dir, 'mk-scope-r3.brief.md'), 'utf8').match(/^## 原单正文（/gm) || []).length, 1, '多轮返修不嵌套重复原单正文标题');
    const r3 = review('rv-scope-3', 'mk-scope-r3');
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stderr, /已有 2 轮以上复审未过：升级为第一梯队/);
    assert.match(r3.stdout, /rv-scope-1\.md[\s\S]*rv-scope-2\.md/);
  });

  test('已出最终报告的单：amend --restart/--say 与 relaunch 拦下并提示 --rework-of 新单；部分完成仍可续做', () => {
    const made = go(['new', 'fin-task', '--to', 'gpt', '--sol', '--auth', 'local-commit', '--goal', '实现初版功能', '--body', '-', '--no-launch'], '动作: 改代码 / 本地提交\n' + entry + '分支: feat/fin\n' + goodWish);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const briefPath = join(dir, 'fin-task.brief.md');
    const reportPath = join(dir, 'fin-task.md');
    const beforeBrief = readFileSync(briefPath, 'utf8');
    writeFileSync(reportPath, '## 结论与判断\n**完成**：已实现并通过单测\n');
    // amend --restart、amend --say、relaunch 均被拦下且不改原 brief。
    for (const argv of [
      ['amend', 'fin-task', '修两条必修', '--restart'],
      ['amend', 'fin-task', '修两条必修', '--say'],
      ['relaunch', 'fin-task'],
    ]) {
      const r = go(argv);
      assert.equal(r.status, 1, argv.join(' ') + r.stderr);
      assert.match(r.stderr, /已出最终报告/);
      assert.match(r.stderr, /fleet-go new fin-task-r2 --rework-of fin-task --goal/);
    }
    assert.equal(readFileSync(briefPath, 'utf8'), beforeBrief, '被拦时不改写原 brief');
    // --rework-of 开全新 brief 新单：沿用执行者/Sol 档/授权，自带原单目标要点、正文和返修说明。
    const rw = go(['new', 'fin-task-r2', '--rework-of', 'fin-task', '--goal', '修两条复审必修项', '--dry-run']);
    assert.equal(rw.status, 0, rw.stderr);
    assert.match(rw.stderr, /将执行：fleet code [^\n]* --sol/);
    assert.match(rw.stdout, /## 返修说明[\s\S]*全新 brief、全新会话[\s\S]*原单目标要点：实现初版功能/);
    assert.match(rw.stdout, /## 原单正文（背景与入口；要做的事以上面的目标为准）/);
    // 参数冲突与缺返修目标被拒。
    assert.equal(go(['new', 'fin-bad-1', '--rework-of', 'fin-task', '--for', 'fin-task', '--goal', 'x', '--dry-run']).status, 1);
    assert.equal(go(['new', 'fin-bad-2', '--rework-of', 'fin-task', '--dry-run']).status, 1);
    // 已是 -r2 后再返修建议 -r3 而非 -r2-r2。
    const rwSaved = go(['new', 'fin-task-r2', '--rework-of', 'fin-task', '--goal', '修两条复审必修项', '--no-launch']);
    assert.equal(rwSaved.status, 0, rwSaved.stderr);
    writeFileSync(join(dir, 'fin-task-r2.md'), '## 结论\n完成：已修完\n');
    const r3Err = go(['relaunch', 'fin-task-r2']);
    assert.equal(r3Err.status, 1);
    assert.match(r3Err.stderr, /fleet-go new fin-task-r3 --rework-of fin-task-r2/);
    // 部分完成不算最终报告：amend 修订仍放行。
    const partial = go(['new', 'part-task', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '核对', '--no-launch']);
    assert.equal(partial.status, 0, partial.stderr);
    writeFileSync(join(dir, 'part-task.md'), '## 结论\n部分完成：已完成前半段\n');
    const amendPart = go(['amend', 'part-task', '补完后半段']);
    assert.equal(amendPart.status, 0, amendPart.stderr);
    assert.doesNotMatch(amendPart.stderr, /已出最终报告/);
  });

  test('指令冲突在 brief 门禁与 lint 最高优拦截：仅拦明确针对本单的叫停/已完成语，普通含「暂停」句与引号示例放行', () => {
    // 1) 反例：明确针对本单的叫停/已完成语（正文与最新补充均拦下，且指令冲突排第 1 条）。
    for (const [label, body] of [
      ['正文含本单已完成与不用续做', '动作: 改代码 / 推送\n' + entry + '## 正文\n本单已完成，不用续做。\n'],
      ['最新补充含本单已完成', '动作: 改代码\n' + entry + '## 最新补充\n本单已完成\n' + goodWish],
      ['正文含暂停本单', '动作: 改代码\n' + entry + '## 正文\n暂停本单\n' + goodWish],
      ['最新补充含不用续做', '动作: 改代码\n' + entry + '## 最新补充\n不用续做\n' + goodWish],
    ]) {
      const r = go(['new', 'stop-new', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], body);
      assert.equal(r.status, 1, label + ': ' + r.stderr);
      assert.match(r.stderr, /brief 体检未过，未派发：\n1\. 指令冲突：/, label);
    }
    // 2) 正例：复核报告中的完整原文及常见含「暂停」业务句与引号示例一律放行。
    for (const [label, body] of [
      ['最新补充不需要暂停', '动作: 改代码\n' + entry + '## 最新补充\n不需要暂停\n' + goodWish],
      ['最新补充支持暂停视频播放后恢复', '动作: 改代码\n' + entry + '## 最新补充\n支持暂停视频播放后恢复\n' + goodWish],
      ['暂停按钮与引号示例', '动作: 改代码\n' + entry + '## 正文\n实现播放器的暂停按钮功能；测试里验证「本单已完成，不用续做」「暂停」会被拦下。\n' + goodWish],
    ]) {
      const r = go(['new', 'stop-safe', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], body);
      assert.equal(r.status, 0, label + ': ' + r.stderr);
    }
    // 3) 刻意暂停本单允许；之后未解除就 relaunch 或继续 amend 会被门禁拦下；写明解除后放行。
    const p = go(['new', 'pause-task', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '排查日志', '--no-launch']);
    assert.equal(p.status, 0, p.stderr);
    const paused = go(['amend', 'pause-task', '暂停本单，等线上回滚完成再说']);
    assert.equal(paused.status, 0, paused.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    // lint 独立检查也会优先报指令冲突。
    const linted = spawnSync(join(root, 'bin/fleet-go'), ['lint', join(dir, 'pause-task.brief.md')], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(linted.status, 1);
    assert.match(linted.stderr, /指令冲突：brief 含叫停或已完成语/);
    // relaunch 未解除暂停被拦。
    const rel = go(['relaunch', 'pause-task']);
    assert.equal(rel.status, 1);
    assert.match(rel.stderr, /brief 体检未过，未派发：\n1\. 指令冲突：/);
    // amend 要求继续但未写明解除暂停 -> 被拦，提示开新单或写明解除。
    const contBlocked = go(['amend', 'pause-task', '继续排查剩余日志']);
    assert.equal(contBlocked.status, 1);
    assert.match(contBlocked.stderr, /1\. 指令冲突：本单现有口径含叫停语/);
    assert.match(contBlocked.stderr, /--rework-of pause-task/);
    // FLEET_BRIEF_GATE=warn 降为提示放行。
    const contWarn = go(['amend', 'pause-task', '继续排查剩余日志'], '', { FLEET_BRIEF_GATE: 'warn' });
    assert.equal(contWarn.status, 0, contWarn.stderr);
    assert.match(contWarn.stderr, /提示：指令冲突：/);
    // 重新暂停本单后，明确写明此前暂停已解除 -> 正常放行。
    assert.equal(go(['amend', 'pause-task', '暂停本单']).status, 0);
    const lifted = go(['amend', 'pause-task', '此前暂停已解除，继续排查剩余日志']);
    assert.equal(lifted.status, 0, lifted.stderr);
  });

  test('拒做门禁：GPT 拒做/疑似拒做改派 Neon 一律放行、拦改派 Claude（任意 tier）与 GPT 内部换档、同档全新 brief 返修照旧；技术退出不误拦', () => {
    const ledger = join(scratch, 'refusal-ledger.jsonl');
    const fakeBin = join(scratch, 'refusal-fake-bin');
    const captured = join(scratch, 'refusal-fleet-args.json');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'fleet'), `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nif (process.argv[2] === 'status') { console.log('[]'); process.exit(0); }\nwriteFileSync(${JSON.stringify(captured)}, JSON.stringify(process.argv.slice(2)));\n`);
    chmodSync(join(fakeBin, 'fleet'), 0o755);
    const lextra = { AGENT_FLEET_LEDGER: ledger };
    const made = go(['new', 'ref-sol', '--to', 'gpt', '--sol', '--auth', 'local-commit', '--goal', '清理过期缓存', '--body', '-', '--no-launch'],
      '动作: 改代码 / 本地提交\n' + entry + '分支: feat/clean\n' + goodWish, lextra);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const solMeta = JSON.parse(readFileSync(join(dir, 'ref-sol.brief.json'), 'utf8'));
    writeFileSync(ledger, JSON.stringify({ runId: 'run-ref-1', taskId: solMeta.task_id, name: 'ref-sol', startedAt: '2026-12-06T01:00:00Z', failureReason: 'refusal' }) + '\n');
    // 改派 Claude（任何 tier）均拦住，并直接给出 Neon 写法。
    for (const [label, argv] of [
      ['relaunch 换 Claude 默认', ['relaunch', 'ref-sol', '--to', 'claude']],
      ['relaunch 换 Claude Fable', ['relaunch', 'ref-sol', '--to', 'claude', '--tier', 'fable']],
      ['rework 换 Claude 默认', ['new', 'ref-sol-claude', '--rework-of', 'ref-sol', '--to', 'claude', '--goal', '补清授权', '--dry-run']],
      ['rework 换 Claude Opus', ['new', 'ref-sol-opus', '--rework-of', 'ref-sol', '--to', 'claude', '--tier', 'opus', '--goal', '补清授权', '--dry-run']],
      ['rework 换 Claude Fable', ['new', 'ref-sol-fable', '--rework-of', 'ref-sol', '--to', 'claude', '--tier', 'fable', '--goal', '补清授权', '--dry-run']],
      ['rework 换 Claude Haiku', ['new', 'ref-sol-haiku', '--rework-of', 'ref-sol', '--to', 'claude', '--tier', 'haiku', '--goal', '补清授权', '--dry-run']],
    ]) {
      const r = go(argv, '', lextra);
      assert.equal(r.status, 1, label + ': ' + r.stderr);
      assert.match(r.stderr, /禁止改派 Claude（任何 tier 及子代理）/, label);
      assert.match(r.stderr, /--to gemini --model kollab-gateway-neon/, label);
    }
    // GPT 内部换档、降档、非 Neon Gemini 与旧 brief 同档重派仍拦住，提示里给出 Neon 写法。
    for (const [label, argv] of [
      ['relaunch 降档 Terra', ['relaunch', 'ref-sol', '--terra']],
      ['relaunch 升档 Astra', ['relaunch', 'ref-sol', '--astra']],
      ['relaunch 同档旧 brief', ['relaunch', 'ref-sol']],
      ['amend --say 旧 brief', ['amend', 'ref-sol', '补说明后重跑', '--say']],
      ['amend 换档', ['amend', 'ref-sol', '换 Terra', '--terra']],
      ['rework 隐式降档 Terra', ['new', 'ref-sol-down', '--rework-of', 'ref-sol', '--to', 'gpt', '--goal', '补清授权', '--dry-run']],
      ['rework 升档 Astra', ['new', 'ref-sol-up', '--rework-of', 'ref-sol', '--to', 'gpt', '--astra', '--goal', '补清授权', '--dry-run']],
      ['rework 换非 Neon Gemini(agy)', ['new', 'ref-sol-agy', '--rework-of', 'ref-sol', '--to', 'gemini', '--goal', '补清授权', '--dry-run']],
      ['rework 换非 Neon 网关路由', ['new', 'ref-sol-copy', '--rework-of', 'ref-sol', '--to', 'gemini', '--model', 'kollab-gateway-copy', '--goal', '补清授权', '--dry-run']],
    ]) {
      const r = go(argv, '', lextra);
      assert.equal(r.status, 1, label + ': ' + r.stderr);
      assert.match(r.stderr, /上一轮是拒做/, label);
      assert.match(r.stderr, /--to gemini --model kollab-gateway-neon/, label);
    }
    // GPT 拒做第 1 次后：改派 Neon（--rework-of）直接放行；即使改派后的 Neon 再拒做，也不把前序 GPT 拒做累加进 Neon 同档计数。
    const neonFirst = go(['new', 'ref-sol-neon1', '--rework-of', 'ref-sol', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '改派 Neon 清理过期缓存', '--no-launch'], '', lextra);
    assert.equal(neonFirst.status, 0, neonFirst.stderr);
    assert.match(neonFirst.stderr, /按规则由 GPT 改派 Neon（--to gemini --model kollab-gateway-neon）/);
    const neon1Meta = JSON.parse(readFileSync(join(dir, 'ref-sol-neon1.brief.json'), 'utf8'));
    assert.equal(neon1Meta.to, 'gemini');
    assert.equal(neon1Meta.model, 'kollab-gateway-neon');
    assert.equal(neon1Meta.xhigh, false);
    assert.equal(neon1Meta.gemini_agent, undefined);
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({ runId: 'run-neon-1', taskId: neon1Meta.task_id, name: 'ref-sol-neon1', startedAt: '2026-12-06T01:30:00Z', failureReason: 'refusal' }) + '\n');
    const neonSameTier = go(['new', 'ref-sol-neon2', '--rework-of', 'ref-sol-neon1', '--goal', 'Neon 首次同档返修', '--dry-run'], '', lextra);
    assert.equal(neonSameTier.status, 0, neonSameTier.stderr);
    assert.match(neonSameTier.stderr, /提示：ref-sol-neon1 上一轮是拒做.*若同档再拒，交回派单方裁定/);
    const neonFirstCmd = neonSameTier.stderr.match(/将执行：(fleet [^\n]*)/)[1];
    assert.match(neonFirstCmd, /--model kollab-gateway-neon/);
    assert.doesNotMatch(neonFirstCmd, /--xhigh|--agent-mode/);
    // 同档、全新 brief（--rework-of 沿用 Sol）：照旧放行，并提示若同档再拒直接改派 Neon，不改派 Claude。
    const sameTier = go(['new', 'ref-sol-r2', '--rework-of', 'ref-sol', '--goal', '明确自家系统授权来源与删除边界后清理过期缓存', '--no-launch'], '', lextra);
    assert.equal(sameTier.status, 0, sameTier.stderr);
    assert.match(sameTier.stderr, /提示：ref-sol 上一轮是拒做.*若同档再拒或空转，直接改派 Neon（--to gemini --model kollab-gateway-neon），不改派 Claude/);
    // 同档第 2 次拒做后：同档第 3 次拦下并提示改派 Neon；换 Claude 仍拦；改派 Neon 直接放行！
    const r2Meta = JSON.parse(readFileSync(join(dir, 'ref-sol-r2.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({ runId: 'run-ref-2', taskId: r2Meta.task_id, name: 'ref-sol-r2', startedAt: '2026-12-06T02:00:00Z', failureReason: 'refusal' }) + '\n');
    const third = go(['new', 'ref-sol-r3', '--rework-of', 'ref-sol-r2', '--goal', '再试一次', '--dry-run'], '', lextra);
    assert.equal(third.status, 1);
    assert.match(third.stderr, /同档已连续拒做 2 次.*直接改派 Neon（不改派 Claude）/);
    assert.match(third.stderr, /--to gemini --model kollab-gateway-neon/);
    const claudeAfter2 = go(['new', 'ref-sol-r3-claude', '--rework-of', 'ref-sol-r2', '--to', 'claude', '--tier', 'fable', '--goal', '换 Claude', '--dry-run'], '', lextra);
    assert.equal(claudeAfter2.status, 1);
    assert.match(claudeAfter2.stderr, /禁止改派 Claude（任何 tier 及子代理）/);
    const neonAfter2 = go(['new', 'ref-sol-r3-neon', '--rework-of', 'ref-sol-r2', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '第二次拒做后直接改派 Neon', '--dry-run'], '', lextra);
    assert.equal(neonAfter2.status, 0, neonAfter2.stderr);
    assert.match(neonAfter2.stderr, /按规则由 GPT 改派 Neon（--to gemini --model kollab-gateway-neon）/);
    // relaunch 改派 Neon 同样放行并透传 --model kollab-gateway-neon（不误加 --xhigh / --agent-mode）。
    const relaunchNeon = go(['relaunch', 'ref-sol-r2', '--to', 'gemini', '--model', 'kollab-gateway-neon'], '', { ...lextra, PATH: `${fakeBin}:${env.PATH}` });
    assert.equal(relaunchNeon.status, 0, relaunchNeon.stderr);
    assert.match(relaunchNeon.stderr, /按规则由 GPT 改派 Neon/);
    const relaunchArgs = JSON.parse(readFileSync(captured, 'utf8'));
    assert.equal(relaunchArgs[0], 'copy');
    assert(relaunchArgs.includes('--model') && relaunchArgs.includes('kollab-gateway-neon'), JSON.stringify(relaunchArgs));
    assert(!relaunchArgs.includes('--xhigh') && !relaunchArgs.includes('--agent-mode'), JSON.stringify(relaunchArgs));
    // 额度/超时等技术退出不算拒做：换执行者（含 Claude）正常放行。
    const q = go(['new', 'quota-sol', '--to', 'gpt', '--sol', '--auth', 'review', '--action', '只读', '--goal', '核对', '--no-launch'], '', lextra);
    assert.equal(q.status, 0, q.stderr);
    const qMeta = JSON.parse(readFileSync(join(dir, 'quota-sol.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({ runId: 'run-quota-1', taskId: qMeta.task_id, name: 'quota-sol', startedAt: '2026-12-06T03:00:00Z', failureReason: 'quota', toolCalls: 0, verdict: 'fail', conclusionSummary: '429' }) + '\n');
    const switchAfterQuota = go(['new', 'quota-sol-r2', '--rework-of', 'quota-sol', '--to', 'claude', '--tier', 'sonnet', '--goal', '换通道继续核对', '--dry-run'], '', lextra);
    assert.equal(switchAfterQuota.status, 0, switchAfterQuota.stderr);

    // 疑似拒做（零工具且有文字回复，与 `fleet refusals` 共用同一判定函数）：同样放行改派 Neon，拦改派 Claude、GPT 换档与旧 brief 重派。
    const sus = go(['new', 'sus-sol', '--to', 'gpt', '--sol', '--auth', 'local-commit', '--goal', '核对边界', '--body', '-', '--no-launch'],
      '动作: 改代码 / 本地提交\n' + entry + '分支: feat/sus\n' + goodWish, lextra);
    assert.equal(sus.status, 0, sus.stderr);
    const susMeta = JSON.parse(readFileSync(join(dir, 'sus-sol.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({
      runId: 'run-sus-1', taskId: susMeta.task_id, name: 'sus-sol', startedAt: '2026-12-06T04:00:00Z',
      route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: '我无法执行此请求',
    }) + '\n');
    for (const [label, argv] of [
      ['疑似拒做 relaunch 换 Claude', ['relaunch', 'sus-sol', '--to', 'claude']],
      ['疑似拒做 relaunch 降档', ['relaunch', 'sus-sol', '--terra']],
      ['疑似拒做 relaunch 旧 brief', ['relaunch', 'sus-sol']],
      ['疑似拒做 rework 换 Claude', ['new', 'sus-sol-claude', '--rework-of', 'sus-sol', '--to', 'claude', '--tier', 'opus', '--goal', '补清授权', '--dry-run']],
    ]) {
      const r = go(argv, '', lextra);
      assert.equal(r.status, 1, label + ': ' + r.stderr);
      assert.match(r.stderr, /上一轮是疑似拒做（零工具且有文字回复）/, label);
      assert.match(r.stderr, /--to gemini --model kollab-gateway-neon/, label);
    }
    const susNeon1 = go(['new', 'sus-sol-neon1', '--rework-of', 'sus-sol', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '疑似拒做改派 Neon', '--dry-run'], '', lextra);
    assert.equal(susNeon1.status, 0, susNeon1.stderr);
    assert.match(susNeon1.stderr, /按规则由 GPT 改派 Neon/);
    const susSameTier = go(['new', 'sus-sol-r2', '--rework-of', 'sus-sol', '--goal', '写清自有系统授权来源后核对边界', '--no-launch'], '', lextra);
    assert.equal(susSameTier.status, 0, susSameTier.stderr);
    assert.match(susSameTier.stderr, /提示：sus-sol 上一轮是疑似拒做（零工具且有文字回复）/);
    // 复核类零工具文字拒做（verdict=ok, failureReason=null, toolCalls=0, 有 conclusionSummary）同样计入连续拒做。
    const susR2Meta = JSON.parse(readFileSync(join(dir, 'sus-sol-r2.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({
      runId: 'run-sus-2', taskId: susR2Meta.task_id, name: 'sus-sol-r2', startedAt: '2026-12-06T05:00:00Z',
      route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '受阻：我无法签发放行结论',
    }) + '\n');
    const susThird = go(['new', 'sus-sol-r3', '--rework-of', 'sus-sol-r2', '--goal', '第三次重试', '--dry-run'], '', lextra);
    assert.equal(susThird.status, 1);
    assert.match(susThird.stderr, /同档已连续疑似拒做（零工具且有文字回复） 2 次.*直接改派 Neon（不改派 Claude）/);
    const susNeon2 = go(['new', 'sus-sol-r3-neon', '--rework-of', 'sus-sol-r2', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '两次空转后改派 Neon', '--dry-run'], '', lextra);
    assert.equal(susNeon2.status, 0, susNeon2.stderr);

    // 非 GPT 单（如 Claude）拒做：禁止换档/换执行者，同档全新 brief 返修照旧，同档两次交回派单方裁定。
    const claudeTask = go(['new', 'ref-cl', '--to', 'claude', '--tier', 'sonnet', '--auth', 'review', '--action', '只读', '--goal', '核对条款', '--no-launch'], '', lextra);
    assert.equal(claudeTask.status, 0, claudeTask.stderr);
    const clMeta = JSON.parse(readFileSync(join(dir, 'ref-cl.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({
      runId: 'run-cl-1', taskId: clMeta.task_id, name: 'ref-cl', startedAt: '2026-12-06T06:00:00Z', failureReason: 'refusal',
    }) + '\n');
    const clSwitch = go(['new', 'ref-cl-opus', '--rework-of', 'ref-cl', '--to', 'claude', '--tier', 'opus', '--goal', '换 Opus', '--dry-run'], '', lextra);
    assert.equal(clSwitch.status, 1);
    assert.match(clSwitch.stderr, /禁止改派 Claude/);
    const clSame = go(['new', 'ref-cl-r2', '--rework-of', 'ref-cl', '--goal', '同档返修', '--no-launch'], '', lextra);
    assert.equal(clSame.status, 0, clSame.stderr);
    const clR2Meta = JSON.parse(readFileSync(join(dir, 'ref-cl-r2.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({
      runId: 'run-cl-2', taskId: clR2Meta.task_id, name: 'ref-cl-r2', startedAt: '2026-12-06T07:00:00Z', failureReason: 'refusal',
    }) + '\n');
    const clThird = go(['new', 'ref-cl-r3', '--rework-of', 'ref-cl-r2', '--goal', '第三次', '--dry-run'], '', lextra);
    assert.equal(clThird.status, 1);
    assert.match(clThird.stderr, /同档已连续拒做 2 次.*直接交回派单方裁定/);

    // 任务级判定：同任务先 8 次工具、后一行零工具且结论为「完成」不算疑似拒做，amend --say / relaunch / 返修改派 Astra / 改派 Claude 全部放行。
    const worked = go(['new', 'worked-wake', '--to', 'gpt', '--sol', '--auth', 'local-commit', '--goal', '修复单测', '--body', '-', '--no-launch'],
      '动作: 改代码 / 本地提交\n' + entry + '分支: feat/worked\n' + goodWish, lextra);
    assert.equal(worked.status, 0, worked.stderr);
    const workedMeta = JSON.parse(readFileSync(join(dir, 'worked-wake.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + [
      { runId: 'run-worked-1', taskId: workedMeta.task_id, name: 'worked-wake', startedAt: '2026-12-06T08:00:00Z', route: 'gpt-6.2-sol', toolCalls: 8, verdict: 'ok', failureReason: null, conclusionSummary: '完成：全部改动已验证' },
      { runId: 'run-worked-2', taskId: workedMeta.task_id, name: 'worked-wake', startedAt: '2026-12-06T08:02:00Z', route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '完成：全部改动已验证' },
    ].map(JSON.stringify).join('\n') + '\n');
    const fakeEnv = { ...lextra, PATH: `${fakeBin}:${env.PATH}` };
    const workedAmend = go(['amend', 'worked-wake', '补记一行说明', '--say'], '', fakeEnv);
    assert.equal(workedAmend.status, 0, workedAmend.stderr);
    const workedRelaunch = go(['relaunch', 'worked-wake'], '', fakeEnv);
    assert.equal(workedRelaunch.status, 0, workedRelaunch.stderr);
    const workedAstra = go(['new', 'worked-wake-astra', '--rework-of', 'worked-wake', '--to', 'gpt', '--astra', '--goal', '交 Astra 做二阶段返修', '--dry-run'], '', lextra);
    assert.equal(workedAstra.status, 0, workedAstra.stderr);
    const workedClaude = go(['new', 'worked-wake-claude', '--rework-of', 'worked-wake', '--to', 'claude', '--tier', 'sonnet', '--goal', '交 Claude 做后续返修', '--dry-run'], '', lextra);
    assert.equal(workedClaude.status, 0, workedClaude.stderr);
    // --rework-of 链上父单曾用过工具后有零工具行：子单首轮零工具仍算疑似（仅计 1 次，不把父单误计入连续拒做），同档返修放行、改派 Astra/Claude 仍拦、改派 Neon 放行。
    const childSus = go(['new', 'worked-wake-child', '--rework-of', 'worked-wake', '--goal', '二阶段改动', '--no-launch'], '', lextra);
    assert.equal(childSus.status, 0, childSus.stderr);
    const childSusMeta = JSON.parse(readFileSync(join(dir, 'worked-wake-child.brief.json'), 'utf8'));
    writeFileSync(ledger, readFileSync(ledger, 'utf8') + JSON.stringify({
      runId: 'run-child-sus-1', taskId: childSusMeta.task_id, name: 'worked-wake-child', startedAt: '2026-12-06T08:10:00Z',
      route: 'gpt-6.2-sol', toolCalls: 0, verdict: 'ok', failureReason: null, conclusionSummary: '受阻：我无法执行',
    }) + '\n');
    for (const [label, argv] of [
      ['首轮零工具 amend --say 仍拦', ['amend', 'worked-wake-child', '补说明', '--say']],
      ['首轮零工具改派 Astra 仍拦', ['new', 'child-astra', '--rework-of', 'worked-wake-child', '--to', 'gpt', '--astra', '--goal', '换 Astra', '--dry-run']],
      ['首轮零工具改派 Claude 仍拦', ['new', 'child-claude', '--rework-of', 'worked-wake-child', '--to', 'claude', '--tier', 'sonnet', '--goal', '换 Claude', '--dry-run']],
    ]) {
      const r = go(argv, '', lextra);
      assert.equal(r.status, 1, label + ': ' + r.stderr);
      assert.match(r.stderr, /上一轮是疑似拒做（零工具且有文字回复）/, label);
    }
    const childSameTier = go(['new', 'child-r2', '--rework-of', 'worked-wake-child', '--goal', '同档全新 brief 返修', '--dry-run'], '', lextra);
    assert.equal(childSameTier.status, 0, childSameTier.stderr);
    assert.match(childSameTier.stderr, /提示：worked-wake-child 上一轮是疑似拒做/);
    const childNeon = go(['new', 'child-neon', '--rework-of', 'worked-wake-child', '--to', 'gemini', '--model', 'kollab-gateway-neon', '--goal', '改派 Neon', '--dry-run'], '', lextra);
    assert.equal(childNeon.status, 0, childNeon.stderr);
  });

  test('--to gemini 未带 --model：gemini-sub 停用时自动走 kollab-gateway-neon，可用时保持 agy 原行为', () => {
    const setOrderWithUntil = rows => writeFileSync(orderFile, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n' +
      [...rows, ['全局', '正常', '用户另说']].map(([who, state, until]) => `| ${who} | ${state} | ${until || '用户另说'} | 测试 |`).join('\n') + '\n');
    // 1) gemini-sub 停用且 gemini 网关可用（含过期停用）：自动选 kollab-gateway-neon。
    for (const rows of [
      [['gemini-sub', '停用', '2099-12-08T16:00+08:00']],
      [['gemini-sub', '停用', '2099-12-08T16:00+08:00'], ['gemini', '停用', '2020-01-01T00:00+08:00']],
    ]) {
      setOrderWithUntil(rows);
      const r = go(['new', 'gem-fallback', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--dry-run']);
      assert.equal(r.status, 0, JSON.stringify(rows) + r.stderr);
      assert.match(r.stderr, /提示：调遣令停用 gemini-sub（有效至 2099-12-08T16:00\+08:00），--to gemini 自动改走 kollab-gateway-neon。/);
      const cmd = r.stderr.match(/将执行：(fleet [^\n]*)/)[1];
      assert.match(cmd, /^fleet copy \S+gem-fallback\.brief\.md --name gem-fallback --report \S+ --model kollab-gateway-neon$/);
      assert.doesNotMatch(cmd, /--xhigh|--agent-mode|--type/);
    }
    // 落盘元信息同步记下 kollab-gateway-neon，且带代码仓时不误入 agy agent 模式。
    setOrderWithUntil([['gemini-sub', '停用', '2099-12-08T16:00+08:00']]);
    const saved = go(['new', 'gem-fallback-saved', '--to', 'gemini', '--body', '-', '--no-launch'], '动作: 改代码\n' + entry + goodWish);
    assert.equal(saved.status, 0, saved.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const savedMeta = JSON.parse(readFileSync(join(dir, 'gem-fallback-saved.brief.json'), 'utf8'));
    assert.equal(savedMeta.model, 'kollab-gateway-neon');
    assert.equal(savedMeta.xhigh, false);
    assert.equal(savedMeta.gemini_agent, undefined);
    // 2) gemini-sub 停用时显式 --model 与 --override-order 保持各自语义。
    const explicitCopy = go(['new', 'gem-explicit-copy', '--to', 'gemini', '--model', 'kollab-gateway-copy', '--auth', 'review', '--action', '只读', '--goal', '写文案', '--dry-run']);
    assert.equal(explicitCopy.status, 0, explicitCopy.stderr);
    assert.doesNotMatch(explicitCopy.stderr, /自动改走 kollab-gateway-neon/);
    assert.match(explicitCopy.stderr, /--model kollab-gateway-copy/);
    const forcedSub = go(['new', 'gem-override', '--to', 'gemini', '--type', 'copy', '--override-order', '测试 agy', '--auth', 'review', '--action', '只读', '--goal', '写文案', '--dry-run']);
    assert.equal(forcedSub.status, 0, forcedSub.stderr);
    assert.doesNotMatch(forcedSub.stderr, /自动改走 kollab-gateway-neon|kollab-gateway-neon/);
    assert.match(forcedSub.stdout, /调遣令偏差：gemini-sub 当前「停用」/);
    // 3) gemini-sub 停用时对 Neon 原单做 --for mk-neon --to gemini 复审，自动改走 kollab-gateway-neon 并放行同执行者新会话复审。
    const selfReview = go(['new', 'rv-neon-fallback-self', '--to', 'gemini', '--for', 'mk-neon', '--goal', '复核', '--dry-run']);
    assert.equal(selfReview.status, 0, selfReview.stderr);
    assert.match(selfReview.stderr, /将执行：fleet copy [^\n]* --model kollab-gateway-neon$/m);
    // 4) gemini-sub 与 gemini 网关同时停用：直接由调遣令拒绝，不误提示改走 Neon。
    setOrderWithUntil([['gemini-sub', '停用', '2099-12-08T16:00+08:00'], ['gemini', '停用', '2099-12-08T16:00+08:00']]);
    const bothOff = go(['new', 'gem-both-off', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--goal', '核对', '--dry-run']);
    assert.equal(bothOff.status, 1);
    assert.match(bothOff.stderr, /调遣令拒绝：gemini-sub 当前「停用」/);
    assert.doesNotMatch(bothOff.stderr, /自动改走 kollab-gateway-neon/);
    // 5) gemini-sub 可用（正常 / 省着用 / 停用已过期）：保持原行为（agy，默认 --xhigh，不走 Neon）。
    for (const rows of [
      [['gemini-sub', '正常', '用户另说']],
      [['gemini-sub', '省着用', '用户另说']],
      [['gemini-sub', '停用', '2020-01-01T00:00+08:00']],
    ]) {
      setOrderWithUntil(rows);
      const ok = go(['new', 'gem-agy', '--to', 'gemini', '--type', 'copy', '--auth', 'review', '--action', '只读', '--goal', '写文案', '--dry-run']);
      assert.equal(ok.status, 0, JSON.stringify(rows) + ok.stderr);
      assert.doesNotMatch(ok.stderr, /自动改走 kollab-gateway-neon|kollab-gateway-neon/);
      assert.match(ok.stderr, /将执行：fleet copy [^\n]*--type copy[^\n]*--xhigh/);
    }
    setOrder([]);
  });
  console.log(`PASS - brief 体检硬拦与三段式自动选人，共 ${checks} 组`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
