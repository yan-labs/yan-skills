// deploy-test 授权档：部署授权只认 --deploy-target <登记 id>，与项目登记的 id 完全相等、一单一个；
// 正文里的「目标环境」文字不参与授权，只核一致性。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'dt-auth-'));
let checks = 0;
const test = (name, fn) => { fn(); checks++; console.log('PASS - ' + name); };
try {
  const home = join(scratch, 'home'), repo = join(scratch, 'repo');
  mkdirSync(join(home, '.agents'), { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(join(repo, '.agent-fleet'));
  writeFileSync(join(repo, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: {
    'gcp-test-03': { tier: 'test', label: 'GCP 测试机 03' }, 'fu-test': { tier: 'test', label: '本项目 TEST' }, 'fu-prod': { tier: 'prod', label: '生产' },
    'fu-test-flow': { tier: 'test', label: '本项目 TEST（按流程发）', mergeBranch: 'test' }, 'bin-test-flow': { tier: 'test', label: 'Bin TEST（按流程发）', mergeBranch: 'test-oversea' } } }));
  const base = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: join(scratch, 'runs'), FLEET_DEFAULT_ON: 'local' };
  for (const key of ['FLEET_STRICT', 'FLEET_BRIEF_GATE', 'FLEET_RUN_ID', 'FLEET_PARENT']) delete base[key];
  const entry = `## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n分支: feat/evchain\n`;
  const go = (args, body = '', env = {}) => spawnSync(join(root, 'bin/fleet-go'), args, { env: { ...base, ...env }, input: body, encoding: 'utf8', timeout: 60000 });
  const preview = (name, { action = '改代码 / 本地提交 / 推送 / 部署', body = '', auth, target, env = {}, mode = '--dry-run' } = {}) => go(
    ['new', name, '--to', 'gpt', '--goal', '验证候选版本', mode, '--action', action, ...(auth ? ['--auth', auth] : []), ...(target !== undefined ? ['--deploy-target', target] : []),
      '--project', repo, '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], entry + body, env);
  const modes = [{}, { FLEET_STRICT: '1' }];
  const refused = (r, pattern, label) => { assert.equal(r.status, 1, label + r.stdout.slice(0, 200) + r.stderr); assert.match(r.stderr, pattern, label); assert.equal(r.stdout, '', label + '：被拦时不输出 brief'); };

  test('deploy-test 生成结构化三条授权和一行登记的部署目标，不带「部署未授权」的冲突句', () => {
    for (const auth of ['deploy-test', 'local-commit,deploy-test', 'local,deploy-test']) {
      const r = preview('dt-block', { auth, target: 'gcp-test-03', body: '把候选版本部署上去，连现有 TEST 数据验证。\n' });
      assert.equal(r.status, 0, auth + r.stderr);
      assert.match(r.stdout, /\n1\. 允许：[^\n]*下方「部署目标」一行给出的那一个登记目标[^\n]*\n2\. 身份与数据：[^\n]*TEST 身份[^\n]*\n3\. 不含：[^\n]*生产与预发[^\n]*「部署目标」之外的任何机器和环境[^\n]*覆盖共享 TEST/);
      assert.match(r.stdout, /\n部署目标: gcp-test-03\n（本单唯一的部署目标，项目登记 id；GCP 测试机 03。正文别处提到的环境不构成授权）/);
      assert.equal((r.stdout.match(/^部署目标: /gm) || []).length, 1, '一单一个目标');
      assert.doesNotMatch(r.stdout, /未另授权则不做|不含 git 提交\/推送、部署与线上写入|发布全流程授权|本地开发授权（`local/, auth);
    }
  });

  test('登记为测试环境的目标配 deploy-test 放行；宽松与严格模式一致；缺授权时按登记档位提示', () => {
    for (const env of modes) for (const target of ['gcp-test-03', 'fu-test']) {
      const r = preview('dt-ok', { auth: 'deploy-test', target, env, body: '部署候选版本后用测试账号编辑保存。\n' });
      assert.equal(r.status, 0, target + JSON.stringify(env) + r.stderr);
    }
    refused(preview('dt-miss-test', { auth: 'local-commit', target: 'gcp-test-03' }), /请补 --auth [a-z,-]*deploy-test（部署目标 gcp-test-03 登记为测试环境）/, '测试目标缺授权');
    refused(preview('dt-miss-none', { auth: 'local-commit' }), /请补 --auth [a-z,-]*deploy-prod（没有登记为测试环境的 --deploy-target/, '没给目标缺授权');
    const prod = preview('dt-prod', { auth: 'deploy-prod', target: 'fu-prod', body: '回滚条件：冒烟失败\n' });
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-prod\n/);
    assert.equal(preview('dt-prod-plain', { auth: 'deploy-prod', body: '回滚条件：冒烟失败\n' }).status, 0, 'deploy-prod 是最高档，不带目标的既有用法不变');
  });

  test('deploy-test 没有登记目标、id 不完全相等、多目标、目标登记为生产：一律拒绝', () => {
    for (const env of modes) {
      refused(preview('dt-none', { auth: 'deploy-test', env }), /deploy-test 必须带 --deploy-target <登记 id>/, '没给目标');
      for (const target of ['GCP 测试机 03', 'gcp-test', 'gcp-test-03 ', 'GCP-TEST-03', 'gcp-test-03,fu-test', 'gcp-test-03、fu-prod', 'fu-test（顺便发生产）', '生产', ''])
        refused(preview('dt-unreg', { auth: 'deploy-test', target, env }), /不是本项目登记的部署目标（须与登记 id 完全相等，一单一个）。已登记：gcp-test-03（test）、fu-test（test）、fu-prod（prod）、fu-test-flow（test）、bin-test-flow（test）/, JSON.stringify(target));
      refused(preview('dt-prod-id', { auth: 'deploy-test', target: 'fu-prod', env }), /请补 --auth [a-z,-]*deploy-prod（部署目标 fu-prod 登记为生产或预发；deploy-test 不覆盖）/, '生产目标配测试授权');
      refused(preview('dt-prod-unreg', { auth: 'deploy-prod', target: 'nowhere', env }), /不是本项目登记的部署目标/, 'deploy-prod 给了目标也必须是登记的');
    }
  });

  test('正文文字不参与授权：与登记 id 不一字不差就拒绝；正文别处提到的环境改变不了授权范围', () => {
    for (const env of modes) {
      for (const line of ['目标环境: 生产', '目标环境：GCP 测试机 03', '- 部署目标: gcp-test-03、生产', '部署环境: gcp-test-03（顺便也发生产）', '目标环境: PROD', '目标环境:'])
        refused(preview('dt-stray', { auth: 'deploy-test', target: 'gcp-test-03', env, body: line + '\n部署候选版本。\n' }), /正文里的部署目标写的是「[^\n]*」，和 --deploy-target gcp-test-03 不一致。正文文字不参与授权/, line);
      refused(preview('dt-stray-none', { auth: 'deploy-test', env, body: '目标环境: gcp-test-03\n' }), /但本单没有 --deploy-target|deploy-test 必须带 --deploy-target/, '只在正文写目标');
      const same = preview('dt-same', { auth: 'deploy-test', target: 'gcp-test-03', env, body: '目标环境: gcp-test-03\n' });
      assert.equal(same.status, 0, same.stderr);
      // 正文散文提到生产：不参与授权，授权块仍只给登记的那一个目标。
      const prose = preview('dt-prose', { auth: 'deploy-test', target: 'gcp-test-03', env, body: '验证通过后别人会另行发布到生产。\n' });
      assert.equal(prose.status, 0, prose.stderr);
      assert.match(prose.stdout, /\n部署目标: gcp-test-03\n/);
      assert.match(prose.stdout, /3\. 不含：生产与预发环境的任何部署或写入/);
    }
  });

  test('部署授权只查本项目的登记：用户级登记里有、项目没登记的目标，严格与宽松模式都拒绝', () => {
    // 隔离的 HOME 里登记 other-test；一个项目登记为空，另一个项目根本没有登记文件。
    mkdirSync(join(home, '.agent-fleet'), { recursive: true });
    writeFileSync(join(home, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: { 'other-test': { tier: 'test', label: '别的项目的测试机' } } }));
    const empty = join(scratch, 'empty-project'), bare = join(scratch, 'bare-project');
    mkdirSync(join(empty, '.agent-fleet'), { recursive: true }); mkdirSync(join(empty, 'src')); mkdirSync(join(bare, '.rankup'), { recursive: true }); mkdirSync(join(bare, 'src'));
    writeFileSync(join(empty, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: {} }));
    try {
      for (const env of modes) {
        for (const project of [empty, bare]) {
          const r = go(['new', 'dt-cross', '--to', 'gpt', '--goal', '验证候选版本', '--dry-run', '--action', '改代码 / 本地提交 / 推送 / 部署', '--auth', 'deploy-test', '--deploy-target', 'other-test',
            '--project', project, '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], `## 入口\n仓库: ${project}\n可写路径: ${project}/src\n分支: feat/x\n`, env);
          refused(r, /--deploy-target「other-test」不是本项目登记的部署目标（须与登记 id 完全相等，一单一个）。已登记：无。/, project + JSON.stringify(env));
        }
        // 本项目登记过的目标不受用户级登记影响；用户级的 other-test 在本项目同样不认。
        assert.equal(preview('dt-own', { auth: 'deploy-test', target: 'gcp-test-03', env }).status, 0);
        refused(preview('dt-own-other', { auth: 'deploy-test', target: 'other-test', env }), /不是本项目登记的部署目标[^\n]*已登记：gcp-test-03（test）、fu-test（test）、fu-prod（prod）、fu-test-flow（test）、bin-test-flow（test）。/, '本项目不认用户级登记');
      }
    } finally { rmSync(join(home, '.agent-fleet/project.json'), { force: true }); }
  });

  test('登记了 mergeBranch 的测试目标：只放行「PR 合入这一个分支 + 团队流水线」；没登记的目标、别的分支、直推、本地直发仍禁止', () => {
    for (const env of modes) {
      // 正例：授权块写明唯一的发布路径和唯一的分支。
      for (const [target, branch] of [['fu-test-flow', 'test'], ['bin-test-flow', 'test-oversea']]) {
        const r = preview('dt-flow', { auth: 'deploy-test', target, env, body: '候选版本经 PR 合入测试分支后走流水线。\n' });
        assert.equal(r.status, 0, target + r.stderr);
        assert.ok(r.stdout.includes('用 `gh pr merge --match-head-commit <候选提交>` 合入分支 `' + branch + '`，再触发团队流水线部署该分支头'), target);
        assert.ok(r.stdout.includes('合入 `' + branch + '` 之外的任何环境分支；直接推送任何环境分支（含 `' + branch + '`）；本地构建直发和其他不经团队流水线的部署'), target);
        assert.match(r.stdout, new RegExp('\\n部署目标: ' + target + '\\n'));
        assert.doesNotMatch(r.stdout, /\{MERGE_BRANCH\}|不含：[^\n]*；合入环境分支；/, '没有未替换的占位符，也不再同时写「不含合入环境分支」');
        assert.equal((r.stdout.match(/gh pr merge --match-head-commit/g) || []).length, 1, '只放行一个分支');
        const other = branch === 'test' ? 'test-oversea' : 'test';
        assert.ok(!r.stdout.includes('合入分支 `' + other + '`'), '另一个测试分支不在授权里');
      }
      // 反例：没声明 mergeBranch 的目标，授权块照旧不含合入环境分支，也没有合并命令。
      const plain = preview('dt-noflow', { auth: 'deploy-test', target: 'fu-test', env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.match(plain.stdout, /3\. 不含：[^\n]*；合入环境分支；覆盖共享 TEST 上他人正在运行的版本/);
      assert.doesNotMatch(plain.stdout, /gh pr merge|触发团队流水线/);
    }
    // 反例：mergeBranch 只能给测试目标声明；生产目标带它、或值不是分支名，登记本身就无效。
    const strictReg = join(scratch, 'bad-reg');
    for (const bad of [{ tier: 'prod', mergeBranch: 'master' }, { tier: 'test', mergeBranch: 'test; git push -f' }, { tier: 'test', mergeBranch: ['test', 'master'] }]) {
      mkdirSync(join(strictReg, '.agent-fleet'), { recursive: true }); mkdirSync(join(strictReg, 'src'), { recursive: true });
      writeFileSync(join(strictReg, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: { x: bad } }));
      const r = go(['new', 'dt-badreg', '--to', 'gpt', '--goal', '验证候选版本', '--dry-run', '--action', '改代码 / 本地提交 / 推送 / 部署', '--auth', bad.tier === 'prod' ? 'deploy-prod' : 'deploy-test', '--deploy-target', 'x',
        '--project', strictReg, '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], `## 入口\n仓库: ${strictReg}\n可写路径: ${strictReg}/src\n分支: feat/x\n`);
      refused(r, /部署目标「x」的 mergeBranch 无效：只能给 tier 为 "test" 的目标声明，值是一个分支名/, JSON.stringify(bad));
    }
  });

  test('amend 同一道闸：修订里写别的目标被拒且不落盘；换目标必须连授权一起给，仍按登记核对', () => {
    const made = preview('dt-amend', { auth: 'deploy-test', target: 'gcp-test-03', body: '部署候选版本。\n', mode: '--no-launch' });
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'dt-amend.brief.md'), history = join(dir, 'dt-amend.brief.history.md'), before = readFileSync(file, 'utf8');
    assert.equal(JSON.parse(readFileSync(join(dir, 'dt-amend.brief.json'), 'utf8')).deploy_target, 'gcp-test-03');
    const amend = (...args) => go(['amend', 'dt-amend', ...args, '--on', 'local', '--local-reason', 'test']);
    const widened = amend('目标环境: 生产\n改为部署到生产验证');
    assert.equal(widened.status, 1, widened.stderr);
    assert.match(widened.stderr, /和 --deploy-target gcp-test-03 不一致/);
    assert.equal(readFileSync(file, 'utf8'), before, '被拦的修订不落盘');
    assert.equal(existsSync(history), false, '被拦的修订也不写归档');
    for (const [args, pattern] of [[['换到生产', '--auth', 'deploy-test', '--deploy-target', 'fu-prod'], /请补 --auth [a-z,-]*deploy-prod/], [['换台机器', '--deploy-target', 'fu-test'], /改部署目标要同时给 --auth/],
      [['换台机器', '--auth', 'deploy-test', '--deploy-target', '别的测试机'], /不是本项目登记的部署目标/]]) {
      const r = amend(...args);
      assert.equal(r.status, 1, args.join(' ') + r.stderr); assert.match(r.stderr, pattern, args.join(' '));
      assert.equal(readFileSync(file, 'utf8'), before, args.join(' '));
    }
    assert.equal(amend('候选版本换成最新提交，目标不变').status, 0);
    assert.match(readFileSync(file, 'utf8'), /\n部署目标: gcp-test-03\n/);
    const moved = amend('改到 TEST 验证', '--auth', 'deploy-test', '--deploy-target', 'fu-test');
    assert.equal(moved.status, 0, moved.stderr);
    const after = readFileSync(file, 'utf8');
    assert.match(after, /\n部署目标: fu-test\n/); assert.doesNotMatch(after, /部署目标: gcp-test-03/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'dt-amend.brief.json'), 'utf8')).deploy_target, 'fu-test');
  });
  console.log(`PASS - deploy-test 授权档，共 ${checks} 组`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
