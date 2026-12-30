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
  const env = { ...process.env, FLEET_LINE: 'brief-fixture', HOME: home, AGENT_FLEET_RUNS_DIR: join(scratch, 'runs'), FLEET_DEFAULT_ON: 'local' };
  for (const key of ['FLEET_STRICT', 'FLEET_BRIEF_GATE', 'FLEET_RUN_ID', 'FLEET_PARENT']) delete env[key];
  const go = (args, input = '', extra = {}) => spawnSync(join(root, 'bin/fleet-go'),
    [...args, ...(args[0] === 'new' ? ['--workspace', 'local'] : []), '--on', 'local', '--local-reason', 'test'], { env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 60000 });
  const entry = `## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n`;
  const goodWish = '## 需求分析\n受益人：文档搜索用户；回报：秒查即得。\n## 拆解\n索引构建 → 查询路由 → 排序返回。\n## 抽象\n根因：全表扫描与同步阻塞。\n## 许愿目标\n1. 搜索 p95 延迟降到现在的 1/100，先实测线上基线\n';

  test('Apily 文案类型传入执行器，技术单不伪装为文案', () => {
    const copy = go(['new', 'apily-neon-copy', '--to', 'gemini', '--model', 'apily-neon', '--type', 'copy', '--goal', '写文案', '--dry-run']);
    assert.equal(copy.status, 0, copy.stderr);
    assert.match(copy.stderr, /将执行：fleet copy [^\n]*--type copy/);
    const tech = go(['new', 'apily-tech', '--to', 'gemini', '--model', 'apily-neon', '--type', 'work', '--goal', '检查代码', '--dry-run']);
    assert.equal(tech.status, 0, tech.stderr);
    assert.doesNotMatch(tech.stderr, /将执行：fleet copy [^\n]*--type copy/);
  });

  test('派单工具不设 brief 预检与拦截：仓库路径、续做节、动作、部署授权一律放行且无预检提示；密钥字面量自动脱敏为 [REDACTED]', () => {
    const cases = [
      '动作: 改代码\n## 入口\n仓库: relative/repo\n可写路径: /tmp/example\n',
      '动作: 改代码\n## 入口\n仓库: /no-such-repo-xyz-1206\n可写路径: /tmp/example\n',
      '动作: 改代码\n' + entry + '## 主线续做（一）\n先做甲\n## 裁定（二）\n改做乙\n',
      '动作: 修复构建机代理\n' + entry,
      '动作: 改代码\n## 入口\n环境: test\n可写路径: /tmp/example\n',
      '动作: 改代码 / 推送\n' + entry,
      '动作: 改代码 / 本地提交\n' + entry,
      '动作: 改代码\n' + entry + '## 许愿目标\n1. 把体验做到极致\n',
    ];
    for (const body of cases) {
      const r = go(['new', 'gate-free', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], body);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /brief 体检|入口仓库|入口没写分支|正文未写分支|缺少动作行|动作行缺少授权/);
    }
    // 动作要求部署但授权仅 local-commit：被缺授权门禁拦截，设 FLEET_GATE_SKIP 可放行。
    const deployMismatch = go(['new', 'gate-deploy-gap', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'],
      '动作: 改代码 / 部署 / 发布 / 上线\n' + entry);
    assert.equal(deployMismatch.status, 1, deployMismatch.stderr);
    assert.match(deployMismatch.stderr, /缺授权或动作声明.*部署需/);
    // 密钥字面量不拦截，自动替换为 [REDACTED] 并打一行提示。
    const withSecret = go(['new', 'gate-secret', '--to', 'gpt', '--goal', '使用 sk-testsecret1234567890abcd 调用', '--body', '-', '--dry-run'],
      '动作: 改代码\n' + entry + 'Authorization: Bearer secret_token_value_1234567890\nAPI_KEY=supersecretvalue1234567890\n');
    assert.equal(withSecret.status, 0, withSecret.stderr);
    assert.match(withSecret.stderr, /提示：检测到疑似密钥字面量.*已自动替换为 \[REDACTED\]/);
    assert.doesNotMatch(withSecret.stdout, /sk-testsecret1234567890abcd|secret_token_value_1234567890|supersecretvalue1234567890/);
    assert.match(withSecret.stdout, /\[REDACTED\]/);
  });

  test('只读调研单与常规编码单均可直接放行', () => {
    const research = go(['new', 'gate-research', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '调研竞品做法', '--dry-run']);
    assert.equal(research.status, 0, research.stderr);
    const ok = go(['new', 'gate-ok', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], '动作: 改代码 / 推送\n' + entry + '分支: feat/search\n' + goodWish + '\n## VERIFY\n执行 pnpm test。越权样本应拒绝提交，退出非零。\n');
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stderr, /体检未过|提示：/);
  });

  const maker = (name, { args = [], body = '动作: 改代码\n' + entry + goodWish } = {}) => {
    const r = go(['new', name, '--to', 'gpt', '--body', '-', '--no-launch', ...args], body);
    assert.equal(r.status, 0, r.stderr);
  };
  const review = (name, forName, args = []) => go(['new', name, '--for', forName, '--goal', '复核', '--dry-run', ...args]);

  test('复审自动选人：一律新会话，Apily Neon（xhigh）优先，停用/没额度落到 agy，不用 GPT/Fable/Astra/Opus', () => {
    maker('mk-plain');
    const plain = review('rv-plain', 'mk-plain');
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stderr, /选人：独立复核自动选 Apily Neon（Apily 接口）/);
    assert.match(plain.stderr, /将执行：fleet copy [^\n]* --review [^\n]*--xhigh [^\n]*--model apily-neon/);
    assert.match(plain.stderr, /风险档：普通/);
    assert.match(plain.stdout, /避免过度优化、过度防御、过多门槛/);
    assert.match(plain.stdout, /往前推进，出问题就地修继续走/);
    setOrder([['apily', '停用']]);
    const plainFallback = review('rv-plain-agy', 'mk-plain');
    assert.equal(plainFallback.status, 0, plainFallback.stderr);
    assert.match(plainFallback.stderr, /选人：独立复核自动选 Gemini（agy 订阅）/);
    assert.match(plainFallback.stderr, /将执行：fleet copy [^\n]* --agent-mode [^\n]* --review [^\n]*--xhigh/);
    setOrder([]);
    maker('mk-risky', { args: ['--auth', 'local-commit,deploy-prod', '--deploy-target', 'fixture-prod'], body: '动作: 改代码 / 部署\n' + entry + '把清理线的删除逻辑接到生产开关上。\n' });
    const risky = review('rv-risky', 'mk-risky');
    assert.equal(risky.status, 0, risky.stderr);
    assert.match(risky.stderr, /自动选 Apily Neon（Apily 接口）/);
    assert.match(risky.stderr, /风险档：高/);
    assert.doesNotMatch(risky.stderr, /自动选 Fable|自动选 GPT/);
    const same = go(['new', 'rv-same', '--to', 'gpt', '--review', '--for', 'mk-plain', '--goal', '复核', '--dry-run']);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /只读授权（`review`）/);
    assert.doesNotMatch(same.stderr, /--resume/);
    const forced = review('rv-forced', 'mk-plain', ['--risk', 'high']);
    assert.match(forced.stderr, /自动选 Apily Neon（Apily 接口）/);
    // 显式 --to 不设拦截：原单不存在或传写授权只打提示、照常派发。
    const missing = go(['new', 'rv-missing', '--to', 'gpt', '--sol', '--for', 'no-such-maker', '--goal', '复核', '--dry-run']);
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stderr, /提示：找不到原单 no-such-maker/);
    const explicit = go(['new', 'rv-explicit', '--to', 'gpt', '--sol', '--for', 'mk-plain', '--goal', '复核', '--dry-run']);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /只读授权（`review`）/);
    assert.doesNotMatch(explicit.stdout, /本地开发授权/);
    assert.match(explicit.stderr, /将执行：fleet code [^\n]* --review/);
    const writable = go(['new', 'rv-writable', '--to', 'gpt', '--sol', '--for', 'mk-plain', '--auth', 'local-commit', '--goal', '复核', '--dry-run']);
    assert.equal(writable.status, 0, writable.stderr);
    assert.match(writable.stderr, /提示：复审单通常用只读授权（当前：local-commit）/);
    const lowered = review('rv-lowered', 'mk-risky', ['--risk', 'normal']);
    assert.match(lowered.stderr, /风险档：高（原单含发布授权或部署动作；--risk normal 不能降档）/);
    assert.match(lowered.stderr, /自动选 Apily Neon（Apily 接口）/);
  });

  test('复审 brief 自带原单执行者、brief 与报告路径、风险档、全局原则和给指导的要求', () => {
    const r = review('rv-context', 'mk-plain');
    assert.match(r.stdout, /## 复核对象与要求\n- 原单：mk-plain，执行者 GPT Terra。brief：\S+mk-plain\.brief\.md；报告：\S+mk-plain\.md/);
    assert.match(r.stdout, /- 前几轮复审：无，这是第一轮。/);
    assert.match(r.stdout, /避免过度优化、过度防御、过多门槛/);
    assert.match(r.stdout, /不加监控、自动回退、自动暂停、层层门槛/);
    assert.match(r.stdout, /每条必修项写清根因、修复方向和下一轮具体怎么改/);
    const sha = 'a'.repeat(40);
    assert.match(review('rv-sha', 'mk-plain', ['--candidate-sha', sha]).stdout, new RegExp('候选提交：' + sha));
  });

  test('独立复核按 Apily Neon（xhigh）→ agy 顺位选人，不选 GPT/Fable/Astra', () => {
    setOrder([['apily', '停用']]);
    const agyReview = review('rv-agy', 'mk-risky');
    assert.equal(agyReview.status, 0, agyReview.stderr);
    assert.match(agyReview.stderr, /自动选 Gemini（agy 订阅）/);
    assert.match(agyReview.stderr, /跳过 Apily Neon（Apily 接口）：调遣令停用 apily（/);
    assert.match(agyReview.stdout, /只读授权（`review`）/);
    assert.doesNotMatch(agyReview.stdout, /降级：/);
    setOrder([['gemini-sub', '停用'], ['apily', '停用']]);
    const none = review('rv-none', 'mk-risky');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /自动选人失败，顺位里的候选都不可用/);
    assert.doesNotMatch(none.stderr, /GPT/);
    setOrder([]);
  });

  test('返修两轮不可放行：拦截第三轮独审，无结论重派不算一轮，FLEET_GATE_SKIP 可急用放行', () => {
    const folder = join(home, '.agent-fleet/reports');
    const makerMeta = JSON.parse(readFileSync(spawnSync('sh', ['-c', `ls ${folder}/*/mk-plain.brief.json`], { encoding: 'utf8' }).stdout.trim(), 'utf8'));
    const dir = dirname(makerMeta.brief);
    // 先放一轮不可放行 + 一轮中途断开（无报告/无结论）：合计仅 1 轮不可放行，必须放行第二轮。
    const rep1 = join(dir, 'rv-old-1.md');
    writeFileSync(rep1, '## 结论\n不可放行（1 项必修）：第 1 轮\n');
    writeFileSync(join(dir, 'rv-old-1.brief.json'), JSON.stringify({ to: 'gpt', tier: 'sol', name: 'rv-old-1', for: 'mk-plain', report: rep1 }));
    writeFileSync(join(dir, 'rv-old-1.brief.md'), 'x');
    const repCrash = join(dir, 'rv-old-crash.md');
    writeFileSync(repCrash, '只写了半截，没有结论节\n');
    writeFileSync(join(dir, 'rv-old-crash.brief.json'), JSON.stringify({ to: 'gpt', tier: 'sol', name: 'rv-old-crash', for: 'mk-plain', report: repCrash }));
    writeFileSync(join(dir, 'rv-old-crash.brief.md'), 'x');
    const secondOk = review('rv-second-ok', 'mk-plain');
    assert.equal(secondOk.status, 0, secondOk.stderr);

    // 补上第二轮不可放行：第三轮必须被拦（反例③）。
    const rep2 = join(dir, 'rv-old-2.md');
    writeFileSync(rep2, '## 结论\n不可放行（1 项必修）：第 2 轮\n');
    writeFileSync(join(dir, 'rv-old-2.brief.json'), JSON.stringify({ to: 'gpt', tier: 'sol', name: 'rv-old-2', for: 'mk-plain', report: rep2 }));
    writeFileSync(join(dir, 'rv-old-2.brief.md'), 'x');
    const blocked = review('rv-third', 'mk-plain');
    assert.equal(blocked.status, 1, '反例③必须失败：两轮不可放行后不得派第三轮');
    assert.match(blocked.stderr, /两轮不过，砍范围换最简做法，另开新单/);
    assert.match(blocked.stderr, /FLEET_GATE_SKIP/);

    // 急用出口：FLEET_GATE_SKIP 放行并把原因记入 gate-rejects.jsonl。
    const rejects = join(scratch, 'gate3-rejects.jsonl');
    const skipped = go(['new', 'rv-third', '--for', 'mk-plain', '--goal', '复核', '--dry-run'], '',
      { FLEET_GATE_SKIP: '主线特批第三轮', AGENT_FLEET_GATE_REJECTS: rejects });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stderr, /已按 FLEET_GATE_SKIP 跳过第三轮独审拦截（原因：主线特批第三轮）/);
    assert.match(skipped.stderr, /已有 2 轮以上复审未过：本轮直接给出完整修复方案/);
    assert.match(skipped.stdout, /前几轮复审（先读；已核过且没变的部分不重复审，只审新差异）：\n  - \S+rv-old-1\.md（不可放行（1 项必修）：第 1 轮）\n  - \S+rv-old-2\.md/);
    const skipRows = readFileSync(rejects, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(skipRows.some(row => row.stage === 'gate-skip' && row.category === 'review-rounds' && row.reason.includes('主线特批第三轮')));
  });

  test('不点名、前端单与巡检单自动选人顺位（Apily Neon xhigh 优先 → agy，不选 GPT）；显式 --to 不拦截', () => {
    const front = go(['new', 'front-search', '--stage', 'brief', '--goal', '搜索太慢还搜不到', '--dry-run']);
    assert.equal(front.status, 0, front.stderr);
    assert.match(front.stderr, /选人：前端（理解意图与外援写 brief）自动选 Apily Neon（Apily 接口）/);
    assert.match(front.stderr, /--xhigh [^\n]*--model apily-neon/);
    setOrder([['apily', '停用']]);
    const frontAgy = go(['new', 'front-agy', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(frontAgy.status, 0, frontAgy.stderr);
    assert.match(frontAgy.stderr, /自动选 Gemini（agy 订阅）/);
    setOrder([['gemini-sub', '停用'], ['apily', '停用']]);
    const nobody = go(['new', 'front-none', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(nobody.status, 1);
    assert.match(nobody.stderr, /前端候选都不可用/);
    setOrder([]);
    // 显式点名谁就派谁，仅提示不拦截。
    for (const extra of [['--to', 'gpt'], ['--to', 'claude-api', '--tier', 'sonnet']]) {
      const r = go(['new', 'front-explicit', '--stage', 'brief', ...extra, '--goal', '搜索太慢', '--dry-run']);
      assert.equal(r.status, 0, extra.join(' ') + r.stderr);
      assert.match(r.stderr, /提示：前端单通常推荐/);
    }
    assert.match(front.stdout, /## 前端单：只产出 brief/);
    assert.match(front.stdout, /--brief-from front-search --dry-run/);
    const patrol = go(['new', 'patrol-now', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n在途 run：无\n');
    assert.equal(patrol.status, 0, patrol.stderr);
    assert.match(patrol.stderr, /选人：巡检自动选 Apily Neon（Apily 接口）/);
    assert.match(patrol.stderr, /--xhigh [^\n]*--model apily-neon/);
    assert.match(patrol.stdout, /巡检自己的许愿目标[\s\S]*必须升级，不自己拍板/);
    setOrder([['apily', '停用']]);
    const patrolAgy = go(['new', 'patrol-agy', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n');
    assert.match(patrolAgy.stderr, /巡检自动选 Gemini（agy 订阅）/);
    setOrder([['gemini-sub', '停用'], ['apily', '停用']]);
    assert.match(go(['new', 'patrol-sonnet', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n').stderr, /巡检自动选 Claude Sonnet/);
    setOrder([['gemini-sub', '停用'], ['apily', '停用'], ['claude-api', '停用']]);
    const patrolNone = go(['new', 'patrol-none', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n');
    assert.equal(patrolNone.status, 1, '巡检绝不降级到 GPT');
    assert.doesNotMatch(patrolNone.stderr, /GPT/);
    setOrder([]);
    // 普通不点名任务：自动选 Apily Neon（xhigh），apily 停用自动落到 agy，不选 GPT。
    const plain = go(['new', 'no-to-neon', '--goal', '做点事', '--dry-run']);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stderr, /选人：默认执行自动选 Apily Neon（Apily 接口）/);
    assert.match(plain.stderr, /将执行：fleet copy [^\n]*--xhigh[^\n]*--model apily-neon/);
    setOrder([['apily', '停用']]);
    const plainAgy = go(['new', 'no-to-agy', '--goal', '做点事', '--dry-run']);
    assert.equal(plainAgy.status, 0, plainAgy.stderr);
    assert.match(plainAgy.stderr, /选人：默认执行自动选 Gemini（agy 订阅）/);
    assert.match(plainAgy.stderr, /将执行：fleet copy [^\n]*--agent-mode[^\n]*--xhigh/);
    setOrder([]);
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
    assert.match(prompt, /references\/operations\.md/, '执行细则指针仍在');
    // 修订不再按动作/授权拦截；含密钥时自动脱敏落盘。
    const widened = amend('第三版口径：顺手处理 sk-amendsecret1234567890abcd', '--action', '部署');
    assert.equal(widened.status, 0, widened.stderr);
    assert.match(widened.stderr, /已自动替换为 \[REDACTED\]/);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /sk-amendsecret1234567890abcd/);
  });

  test('Neon 走 Apily 网关：独立通道 apily 判断、不受 gemini/gemini-sub 停用影响、单列身份', () => {
    setOrder([['gemini-sub', '停用']]);
    const front = go(['new', 'neon-front', '--stage', 'brief', '--goal', '搜索太慢还搜不到', '--dry-run']);
    assert.equal(front.status, 0, front.stderr);
    const cmd = front.stderr.match(/将执行：(fleet [^\n]*)/)[1];
    assert.match(cmd, /^fleet copy \S+neon-front\.brief\.md --name neon-front --report \S+ --xhigh --model apily-neon --wake-on-ask$/, '默认先走 fleet copy + apily-neon --xhigh，不带 agy 的 --type、--agent-mode');
    assert.match(front.stdout, /## 前端单：只产出 brief/);
    const explicitNeon = go(['new', 'neon-explicit-default', '--stage', 'brief', '--to', 'gemini', '--model', 'apily-neon', '--goal', '搜索太慢', '--dry-run']);
    assert.match(explicitNeon.stderr, /将执行：fleet copy \S+neon-explicit-default\.brief\.md --name neon-explicit-default --report \S+ --model apily-neon --wake-on-ask$/m);
    const deep = go(['new', 'neon-deep', '--stage', 'brief', '--to', 'gemini', '--model', 'apily-neon', '--xhigh', '--goal', '搜索太慢', '--dry-run']);
    assert.match(deep.stderr, /将执行：fleet copy [^\n]* --xhigh [^\n]*--model apily-neon|将执行：fleet copy [^\n]*--model apily-neon[^\n]* --xhigh/);
    // 独立通道：gemini 与 gemini-sub 同时停用不影响 Neon；apily 停用时显式点名必须报错退出，绝不落 agy。
    setOrder([['gemini', '停用'], ['gemini-sub', '停用']]);
    assert.match(go(['new', 'neon-sub-off', '--stage', 'brief', '--goal', '搜索太慢', '--dry-run']).stderr, /自动选 Apily Neon（Apily 接口）/);
    const explicitOn = go(['new', 'neon-explicit', '--stage', 'brief', '--to', 'gemini', '--model', 'apily-neon', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(explicitOn.status, 0, 'gemini 与 gemini-sub 停用时显式派 Neon 无拦截无误报：' + explicitOn.stderr);
    assert.doesNotMatch(explicitOn.stderr, /调遣令/);
    setOrder([['apily', '停用']]);
    const explicitOff = go(['new', 'neon-explicit', '--stage', 'brief', '--to', 'gemini', '--model', 'apily-neon', '--goal', '搜索太慢', '--dry-run']);
    assert.equal(explicitOff.status, 1, explicitOff.stderr);
    assert.match(explicitOff.stderr, /调遣令把 apily 设为「停用」/);
    assert.doesNotMatch(explicitOff.stderr, /改派到 agy/);
    // 网关通道停用不影响 agy：巡检自动落到 Gemini（agy 订阅）。
    assert.match(go(['new', 'neon-patrol', '--scene', 'snapshot-patrol', '--goal', '巡检', '--body', '-', '--dry-run'], '时间窗: 00:00–00:15\n').stderr, /巡检自动选 Gemini（agy 订阅）/);
    setOrder([]);
    // 单列身份：Neon 做的单，复审默认优先 Apily Neon 新会话，apily 停用时落到 Gemini（agy 订阅）（绝不退回 GPT/Fable/Astra）。
    const made = go(['new', 'mk-neon', '--to', 'gemini', '--model', 'apily-neon', '--auth', 'local-commit,deploy-prod', '--deploy-target', 'fixture-prod', '--body', '-', '--no-launch'], '动作: 改代码 / 部署\n' + entry + '把清理线的删除逻辑接到生产开关上。\n');
    assert.equal(made.status, 0, made.stderr);
    const rv = review('rv-of-neon', 'mk-neon');
    assert.equal(rv.status, 0, rv.stderr);
    assert.match(rv.stderr, /原单执行者：Apily Neon（Apily 接口）/);
    assert.match(rv.stderr, /自动选 Apily Neon（Apily 接口）/);
    assert.match(rv.stderr, /与原单同模型、全新独立会话复核/);
    setOrder([['apily', '停用']]);
    const rv2 = review('rv-of-neon-2', 'mk-neon');
    assert.match(rv2.stderr, /自动选 Gemini（agy 订阅）/);
    assert.doesNotMatch(rv2.stderr, /自动选 Fable|自动选 GPT/);
    setOrder([]);
    const self = go(['new', 'rv-self', '--to', 'gemini', '--model', 'apily-neon', '--for', 'mk-neon', '--goal', '复核', '--dry-run']);
    assert.equal(self.status, 0, self.stderr);
    assert.match(self.stdout, /只读授权（`review`）/);
    assert.match(self.stderr, /将执行：fleet copy [^\n]* --model apily-neon --wake-on-ask$/m);
    // --to gemini 的 --model 只收网关路由名。
    const badModel = go(['new', 'neon-bad', '--to', 'gemini', '--model', 'gemini-4-neon', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--dry-run']);
    assert.equal(badModel.status, 1);
    assert.match(badModel.stderr, /--to gemini 的 --model 只接受网关路由名/);
    // 写代码的 Neon 单：有工作树就进工作树，不走 agy 的 agent 模式。
    const coding = go(['new', 'neon-code', '--to', 'gemini', '--model', 'apily-neon', '--body', '-', '--dry-run'], '动作: 改代码\n' + entry + goodWish);
    assert.equal(coding.status, 0, coding.stderr);
    assert.doesNotMatch(coding.stderr, /--agent-mode|--type/);
  });

  test('一张单只有一个阶段：--for 与其他阶段或巡检场景冲突参数报错；显式写授权/非只读动作只打提示照常派发', () => {
    setOrder([]);
    maker('mk-stage');
    for (const extra of [['--stage', 'brief'], ['--stage', 'patrol'], ['--stage', 'brief', '--to', 'claude-api', '--tier', 'fable'], ['--stage', 'patrol', '--to', 'gemini']]) {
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
    // 复审单、前端单传写授权和非只读动作只给提示，不拦截。
    const picks = { review: [[], ['--to', 'gpt', '--sol']], brief: [[], ['--to', 'gemini', '--model', 'apily-neon']] };
    for (const [stage, tos] of Object.entries(picks)) for (const to of tos) {
      const base = stage === 'review' ? ['new', 'st-x', '--for', 'mk-stage'] : ['new', 'st-x', '--stage', 'brief'];
      const w = go([...base, ...to, '--auth', 'local-commit', '--goal', '目标', '--dry-run']);
      assert.equal(w.status, 0, stage + to.join(' ') + w.stderr);
      assert.match(w.stderr, /通常用只读授权（当前：local-commit）/, stage + to.join(' '));
      const a = go([...base, ...to, '--action', '改代码', '--goal', '目标', '--dry-run']);
      assert.equal(a.status, 0, stage + to.join(' ') + a.stderr);
      assert.match(a.stderr, /通常用只读动作（当前：改代码）/, stage + to.join(' '));
    }
    // 默认权限和动作：显式与自动完全一样（只读授权 + 动作只读）。
    const shape = out => [/只读授权（`review`）/.test(out), (out.match(/^动作[:：][^\n]*/m) || [''])[0], /本地开发授权|发布全流程授权|测试环境部署授权/.test(out)];
    const pairs = [
      [['new', 'df-a', '--stage', 'brief', '--goal', '目标', '--dry-run'], ['new', 'df-a', '--stage', 'brief', '--to', 'gemini', '--model', 'apily-neon', '--goal', '目标', '--dry-run'], ''],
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

  test('带 --brief-from 的单仍按 Apily Neon 优先复审，不选 GPT/Fable/Astra', () => {
    const fx = go(['new', 'front-x', '--stage', 'brief', '--goal', '提炼', '--no-launch']);
    assert.equal(fx.status, 0, fx.stderr);
    maker('mk-chain', { args: ['--brief-from', 'front-x', '--auth', 'local-commit,deploy-prod', '--deploy-target', 'fixture-prod'], body: '动作: 改代码 / 部署\n' + entry });
    const r = review('rv-chain', 'mk-chain');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /自动选 Apily Neon（Apily 接口）/);
    assert.doesNotMatch(r.stderr, /自动选 Fable|自动选 GPT/);
  });

  test('复审防扩范围：影响与频率、罕见记录不修、同块两轮简化或砍掉、高风险窄复审及返修链继承复审记录', () => {
    setOrder([]);
    maker('mk-scope', { args: ['--auth', 'local-commit,deploy-prod', '--deploy-target', 'fixture-prod'], body: '动作: 改代码 / 部署\n' + entry + '把生产清理开关接到删除接口。\n' });
    const r1 = review('rv-scope-1', 'mk-scope');
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /可放行 \/ 不可放行（注明必修数）/);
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
    // 再经历第 2 轮不放行 + 返修单 mk-scope-r3：第 3 轮复审沿返修链识别两轮不可放行并拦截；FLEET_GATE_SKIP 可放行。
    const rv2Report = join(dir, 'rv-scope-2.md');
    writeFileSync(rv2Report, '## 结论与判断\n**不可放行**（1 项必修）：同一块又出错\n');
    writeFileSync(join(dir, 'rv-scope-2.brief.json'), JSON.stringify({ to: 'claude', tier: 'fable', name: 'rv-scope-2', for: 'mk-scope-r2', report: rv2Report }));
    writeFileSync(join(dir, 'rv-scope-2.brief.md'), 'x');
    const rw3 = go(['new', 'mk-scope-r3', '--rework-of', 'mk-scope-r2', '--goal', '直接简化该解析逻辑', '--no-launch']);
    assert.equal(rw3.status, 0, rw3.stderr);
    assert.equal((readFileSync(join(dir, 'mk-scope-r3.brief.md'), 'utf8').match(/^## 原单正文（/gm) || []).length, 1, '多轮返修不嵌套重复原单正文标题');
    const r3Blocked = review('rv-scope-3', 'mk-scope-r3');
    assert.equal(r3Blocked.status, 1, r3Blocked.stderr);
    assert.match(r3Blocked.stderr, /两轮不过，砍范围换最简做法，另开新单/);
    const r3 = go(['new', 'rv-scope-3', '--for', 'mk-scope-r3', '--goal', '复核', '--dry-run'], '', { FLEET_GATE_SKIP: '高风险核验' });
    assert.equal(r3.status, 0, r3.stderr);
    assert.match(r3.stderr, /已有 2 轮以上复审未过：本轮直接给出完整修复方案/);
    assert.match(r3.stdout, /rv-scope-1\.md[\s\S]*rv-scope-2\.md/);
  });

  test('已出最终报告的单：amend/relaunch 只提示建议 --rework-of 不拦截；--rework-of 开返修新单沿用原单配置', () => {
    const made = go(['new', 'fin-task', '--to', 'gpt', '--sol', '--auth', 'local-commit', '--goal', '实现初版功能', '--body', '-', '--no-launch'], '动作: 改代码 / 本地提交\n' + entry + '分支: feat/fin\n' + goodWish);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const reportPath = join(dir, 'fin-task.md');
    writeFileSync(reportPath, '## 结论与判断\n**完成**：已实现并通过单测\n');
    const fakeBin = join(scratch, 'fin-fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'fleet'), '#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; exit 0; fi\nexit 0\n');
    chmodSync(join(fakeBin, 'fleet'), 0o755);
    const finExtra = { PATH: `${fakeBin}:${env.PATH}` };
    for (const argv of [
      ['amend', 'fin-task', '修两条必修'],
      ['relaunch', 'fin-task'],
    ]) {
      const r = go(argv, '', finExtra);
      assert.equal(r.status, 0, argv.join(' ') + r.stderr);
      assert.match(r.stderr, /提示：fin-task 已出最终报告/);
      assert.match(r.stderr, /fleet-go new fin-task-r2 --rework-of fin-task/);
    }
    // --rework-of 开全新 brief 新单：沿用执行者与授权，自带原单目标要点、正文和返修说明。
    const rw = go(['new', 'fin-task-r2', '--rework-of', 'fin-task', '--goal', '修两条复审必修项', '--dry-run']);
    assert.equal(rw.status, 0, rw.stderr);
    assert.match(rw.stderr, /将执行：fleet code [^\n]* --terra/);
    assert.match(rw.stdout, /## 返修说明[\s\S]*全新 brief、全新会话[\s\S]*原单目标要点：实现初版功能/);
    assert.match(rw.stdout, /## 原单正文（背景与入口；要做的事以上面的目标为准）/);
    // 参数冲突与缺返修目标报错。
    assert.equal(go(['new', 'fin-bad-1', '--rework-of', 'fin-task', '--for', 'fin-task', '--goal', 'x', '--dry-run']).status, 1);
    assert.equal(go(['new', 'fin-bad-2', '--rework-of', 'fin-task', '--dry-run']).status, 1);
    // 已是 -r2 后再返修建议 -r3 而非 -r2-r2。
    const rwSaved = go(['new', 'fin-task-r2', '--rework-of', 'fin-task', '--goal', '修两条复审必修项', '--no-launch']);
    assert.equal(rwSaved.status, 0, rwSaved.stderr);
    writeFileSync(join(dir, 'fin-task-r2.md'), '## 结论\n完成：已修完\n');
    const r3Hint = go(['relaunch', 'fin-task-r2'], '', finExtra);
    assert.equal(r3Hint.status, 0, r3Hint.stderr);
    assert.match(r3Hint.stderr, /fleet-go new fin-task-r3 --rework-of fin-task-r2/);
    // 部分完成不算最终报告：amend 修订照常放行且无最终报告提示。
    const partial = go(['new', 'part-task', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '核对', '--no-launch']);
    assert.equal(partial.status, 0, partial.stderr);
    writeFileSync(join(dir, 'part-task.md'), '## 结论\n部分完成：已完成前半段\n');
    const amendPart = go(['amend', 'part-task', '补完后半段']);
    assert.equal(amendPart.status, 0, amendPart.stderr);
    assert.doesNotMatch(amendPart.stderr, /已出最终报告/);
  });

  test('amend 自动归档手写「主线裁定」与手写「当前有效口径」节，不再遗留造成续做节冲突', () => {
    const made = go(['new', 'amend-hand', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '核对', '--no-launch']);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'amend-hand.brief.md'), history = join(dir, 'amend-hand.brief.history.md');
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, original + '\n## 主线裁定\n旧裁定甲\n\n## 当前有效口径（巡检裁定）\n旧手写口径乙\n');
    const r = go(['amend', 'amend-hand', '最新统一口径丙']);
    assert.equal(r.status, 0, r.stderr);
    const prompt = readFileSync(file, 'utf8');
    assert.equal((prompt.match(/^## 当前有效口径（/gm) || []).length, 1);
    assert.doesNotMatch(prompt, /## 主线裁定|旧裁定甲|旧手写口径乙/);
    assert.match(prompt, /最新统一口径丙/);
    assert.match(readFileSync(history, 'utf8'), /旧裁定甲[\s\S]*旧手写口径乙/);
  });

  test('指令冲突已降为提示：正文叫停语不再硬拦，amend 覆盖旧叫停口径时只提示不阻断', () => {
    for (const [label, body] of [
      ['正文含本单已完成与不用续做', '动作: 改代码 / 推送\n' + entry + '## 正文\n本单已完成，不用续做。\n'],
      ['最新补充含暂停本单', '动作: 改代码\n' + entry + '## 正文\n暂停本单\n' + goodWish],
      ['暂停按钮与引号示例', '动作: 改代码\n' + entry + '## 正文\n实现播放器的暂停按钮功能。\n' + goodWish],
    ]) {
      const r = go(['new', 'stop-soft', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], body);
      assert.equal(r.status, 0, label + ': ' + r.stderr);
    }
    const p = go(['new', 'pause-task', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '排查日志', '--no-launch']);
    assert.equal(p.status, 0, p.stderr);
    const paused = go(['amend', 'pause-task', '暂停本单，等线上回滚完成再说']);
    assert.equal(paused.status, 0, paused.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    // lint 与 amend 不再因叫停语硬拦；amend 覆盖旧暂停口径时给提示并放行。
    const linted = spawnSync(join(root, 'bin/fleet-go'), ['lint', join(dir, 'pause-task.brief.md')], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(linted.status, 0, linted.stderr);
    const contHint = go(['amend', 'pause-task', '继续排查剩余日志']);
    assert.equal(contHint.status, 0, contHint.stderr);
    assert.match(contHint.stderr, /提示：指令冲突：本单现有口径含叫停语/);
    // 明确写明解除后零冲突提示。
    assert.equal(go(['amend', 'pause-task', '暂停本单']).status, 0);
    const lifted = go(['amend', 'pause-task', '此前暂停已解除，继续排查剩余日志']);
    assert.equal(lifted.status, 0, lifted.stderr);
    assert.doesNotMatch(lifted.stderr, /指令冲突/);
  });

  test('已移除旧拒做换档拦截：拒做/零工具后新会话重派、提思考档、Astra→Sol 升档与改派 Neon/Claude 均不再被门禁拦下', () => {
    const ledger = join(scratch, 'refusal-ledger.jsonl');
    const fakeBin = join(scratch, 'refusal-fake-bin');
    const captured = join(scratch, 'refusal-fleet-args.json');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'fleet'), `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nif (process.argv[2] === 'status') { console.log('[]'); process.exit(0); }\nwriteFileSync(${JSON.stringify(captured)}, JSON.stringify(process.argv.slice(2)));\n`);
    chmodSync(join(fakeBin, 'fleet'), 0o755);
    const lextra = { AGENT_FLEET_LEDGER: ledger };
    const made = go(['new', 'ref-astra', '--to', 'gpt', '--astra', '--auth', 'local-commit', '--goal', '清理过期缓存', '--body', '-', '--no-launch'],
      '动作: 改代码 / 本地提交\n' + entry + '分支: feat/clean\n' + goodWish, lextra);
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const astraMeta = JSON.parse(readFileSync(join(dir, 'ref-astra.brief.json'), 'utf8'));
    writeFileSync(ledger, [
      { runId: 'run-ref-1', taskId: astraMeta.task_id, name: 'ref-astra', startedAt: '2026-12-06T01:00:00Z', failureReason: 'refusal' },
      { runId: 'run-ref-2', taskId: astraMeta.task_id, name: 'ref-astra', startedAt: '2026-12-06T01:10:00Z', route: 'gpt-6.3-astra', toolCalls: 0, verdict: 'needs-review', failureReason: 'zero-tool', conclusionSummary: '我无法执行此请求' },
    ].map(JSON.stringify).join('\n') + '\n');
    for (const [label, argv] of [
      ['提思考档 --xhigh 新会话重派', ['new', 'ref-astra-xhigh', '--rework-of', 'ref-astra', '--to', 'gpt', '--astra', '--xhigh', '--goal', '提高思考档位重试', '--dry-run']],
      ['Astra 升 Sol 新会话重派', ['new', 'ref-astra-sol', '--rework-of', 'ref-astra', '--to', 'gpt', '--sol', '--goal', '升 Sol 新会话重试', '--dry-run']],
      ['Sol 提思考档 --xhigh 重派', ['new', 'ref-sol-xhigh', '--rework-of', 'ref-astra', '--to', 'gpt', '--sol', '--xhigh', '--goal', 'Sol xhigh 重试', '--dry-run']],
      ['改派 Neon', ['new', 'ref-astra-neon', '--rework-of', 'ref-astra', '--to', 'gemini', '--model', 'apily-neon', '--goal', '改派 Neon', '--dry-run']],
      ['改派 Claude Sonnet', ['new', 'ref-astra-claude', '--rework-of', 'ref-astra', '--to', 'claude-api', '--tier', 'sonnet', '--goal', '改派 Sonnet', '--dry-run']],
    ]) {
      const r = go(argv, '', lextra);
      assert.equal(r.status, 0, label + ': ' + r.stderr);
    }
    const relaunchSol = go(['relaunch', 'ref-astra', '--sol', '--xhigh'], '', { ...lextra, PATH: `${fakeBin}:${env.PATH}` });
    assert.equal(relaunchSol.status, 0, relaunchSol.stderr);
    const relaunchArgs = JSON.parse(readFileSync(captured, 'utf8'));
    assert.equal(relaunchArgs[0], 'code');
    assert(relaunchArgs.includes('--sol') && relaunchArgs.includes('--xhigh'), JSON.stringify(relaunchArgs));
  });

  test('Apily 省着用时显式点名 apily-neon 绝不悄悄改成订阅 Neon', () => {
    const orderFile = join(home, 'apily-limited.md');
    writeFileSync(orderFile, '| apily | 省着用 | 用户另说 | 省着用提示 |\n| gemini-sub | 正常 | 用户另说 | |\n');
    const r = go(['new', 'neon-limited', '--to', 'gemini', '--model', 'apily-neon', '--xhigh', '--goal', '核对路由', '--dry-run'], '', { AGENT_FLEET_ORDER_FILE: orderFile });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /将执行：fleet copy [^\n]*--model apily-neon/);
    assert.doesNotMatch(r.stderr, /gemini-4-neon/);
  });

  test('--to gemini 未带 --model：默认先走 apily-neon，apily 停用时落 agy，双停用报错不改派到 Codex', () => {
    const setOrderWithUntil = rows => writeFileSync(orderFile, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n' +
      [...rows, ['全局', '正常', '用户另说']].map(([who, state, until]) => `| ${who} | ${state} | ${until || '用户另说'} | 测试 |`).join('\n') + '\n');
    // 1) apily 可用时（无论 gemini-sub 正常还是停用），--to gemini 默认先走 apily-neon --xhigh。
    for (const rows of [
      [['apily', '正常', '用户另说'], ['gemini-sub', '正常', '用户另说']],
      [['apily', '正常', '用户另说'], ['gemini-sub', '停用', '2099-12-08T16:00+08:00']],
      [['apily', '停用', '2020-01-01T00:00+08:00'], ['gemini-sub', '正常', '用户另说']],
    ]) {
      setOrderWithUntil(rows);
      const r = go(['new', 'gem-default-neon', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--goal', '核对文档', '--dry-run']);
      assert.equal(r.status, 0, JSON.stringify(rows) + r.stderr);
      const cmd = r.stderr.match(/将执行：(fleet [^\n]*)/)[1];
      assert.match(cmd, /^fleet copy \S+gem-default-neon\.brief\.md --name gem-default-neon --report \S+ --xhigh --model apily-neon --wake-on-ask$/);
      assert.doesNotMatch(cmd, /--agent-mode|--type/);
    }
    // 2) apily 停用且 gemini-sub 可用时，--to gemini 未点名模型落到 agy，并落盘 reroute_reason。
    setOrderWithUntil([['apily', '停用', '2099-12-08T16:00+08:00'], ['gemini-sub', '正常', '用户另说']]);
    const saved = go(['new', 'gem-fallback-saved', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--body', '-', '--no-launch'], '动作: 只读\n' + entry + goodWish);
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stderr, /默认 apily-neon（Apily 接口）不可用.*改用 agy（agy 订阅）/);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const savedMeta = JSON.parse(readFileSync(join(dir, 'gem-fallback-saved.brief.json'), 'utf8'));
    assert.equal(savedMeta.model, null);
    assert.match(savedMeta.reroute_reason, /默认 apily-neon（Apily 接口）不可用.*改用 agy（agy 订阅）/);
    // 3) 显式 --model bailian-qwen4-max 独立于 apily/gemini-sub；显式 --model agy-neon 走订阅不落 Apily。
    const explicitCopy = go(['new', 'gem-explicit-copy', '--to', 'gemini', '--model', 'bailian-qwen4-max', '--auth', 'review', '--action', '只读', '--goal', '写文案', '--dry-run']);
    assert.equal(explicitCopy.status, 0, explicitCopy.stderr);
    assert.match(explicitCopy.stderr, /--model bailian-qwen4-max/);
    const explicitAgy = go(['new', 'gem-explicit-agy', '--to', 'gemini', '--model', 'agy-neon', '--auth', 'review', '--action', '只读', '--goal', '写文案', '--dry-run']);
    assert.equal(explicitAgy.status, 0, explicitAgy.stderr);
    assert.match(explicitAgy.stderr, /--model gemini-4-neon-high/);
    assert.doesNotMatch(explicitAgy.stderr, /apily-neon/);
    // 4) apily 与 gemini-sub 同时停用：点名 --to gemini 报错退出，绝不改派到 Codex！
    setOrderWithUntil([['gemini-sub', '停用', '2099-12-08T16:00+08:00'], ['apily', '停用', '2099-12-08T16:00+08:00'], ['codex', '正常', '用户另说']]);
    const allOff = go(['new', 'gem-both-off', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--goal', '核对', '--dry-run']);
    assert.equal(allOff.status, 1, allOff.stderr);
    assert.doesNotMatch(allOff.stderr, /fleet code|改派到 Codex/);
    const forcedBothOff = go(['new', 'gem-both-override', '--to', 'gemini', '--override-order', '强制放行', '--auth', 'review', '--action', '只读', '--goal', '核对', '--dry-run']);
    assert.equal(forcedBothOff.status, 0, forcedBothOff.stderr);
    assert.match(forcedBothOff.stderr, /提示：调遣令把 apily 设为「停用」/);
    setOrder([]);
  });
  test('改代码单写入范围门禁：缺 --write/--worktree 时先尝试正文唯一绝对路径自动补齐，认不出则提醒，纯发版单和只读单放行', () => {
    const rejects = join(scratch, 'scope-gate-rejects.jsonl');
    // 1. 缺 --write 和 --worktree 且正文无唯一绝对路径：local / local-commit 均直接报错
    for (const auth of ['local', 'local-commit']) {
      const blocked = go(['new', `scope-miss-${auth}`, '--to', 'gpt', '--auth', auth, '--action', '改代码', '--goal', '修缺陷', '--dry-run'],
        '仅描述需求，未写绝对路径。\n', { AGENT_FLEET_GATE_REJECTS: rejects });
      assert.equal(blocked.status, 0, blocked.stderr);
      assert.match(blocked.stderr, /改代码单未写能改哪里.*请补 --write <绝对路径> 或 --worktree/);
    }
    // 2. 正文含唯一绝对路径（如「授权在 /...」或「改动在工作树 /...」）：自动补 --write 并落盘
    const inferredDir = join(scratch, 'auto-wt-dir');
    mkdirSync(inferredDir, { recursive: true });
    const autoFilled = go(['new', 'scope-auto-fill', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码', '--goal', '修缺陷', '--body', '-', '--no-launch'],
      `已授权：在 \`${inferredDir}\` 修改并自测。\n`);
    assert.equal(autoFilled.status, 0, autoFilled.stderr);
    assert.match(autoFilled.stderr, new RegExp(`已从正文唯一绝对路径自动补齐 --write ${inferredDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const savedBrief = autoFilled.stdout.match(/已生成：(.+)/)[1].trim();
    const savedMeta = JSON.parse(readFileSync(savedBrief.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(savedMeta.writes, [inferredDir]);
    assert.deepEqual(savedMeta.grants.writes, [inferredDir]);

    // 3. 正文含多个不同工作树路径（不唯一）：不乱猜，直接拦截
    const ambig = go(['new', 'scope-ambig', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码', '--goal', '修两处', '--body', '-', '--dry-run'],
      `工作树 ${join(scratch, 'wt-a')} 和工作树 ${join(scratch, 'wt-b')} 都要改。\n`);
    assert.equal(ambig.status, 0, ambig.stderr);
    assert.match(ambig.stderr, /改代码单未写能改哪里/);

    // 4. 纯发版单（deploy-prod --action 发布）和只读单不拦
    const pureRelease = go(['new', 'scope-pure-rel', '--to', 'gpt', '--auth', 'deploy-prod', '--deploy-target', 'fixture-prod', '--action', '发布', '--goal', '发布正式', '--dry-run']);
    assert.equal(pureRelease.status, 0, pureRelease.stderr);
    const readonly = go(['new', 'scope-readonly', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '只读核对', '--dry-run']);
    assert.equal(readonly.status, 0, readonly.stderr);

  });
  console.log(`PASS - brief 体检硬拦与三段式自动选人，共 ${checks} 组`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
