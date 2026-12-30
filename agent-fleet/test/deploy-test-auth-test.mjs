// deploy-test 授权档：部署授权只认 --deploy-target <登记 id>，与项目登记的 id 完全相等、一单一个；
// 正文里的「目标环境」文字不参与授权。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  test('deploy-test 限定唯一登记目标、测试身份和共享环境权限', () => {
    for (const auth of ['deploy-test', 'local-commit,deploy-test', 'local,deploy-test']) {
      const r = preview('dt-block', { auth, target: 'gcp-test-03', body: '把候选版本部署上去，连现有 TEST 数据验证。\n' });
      assert.equal(r.status, 0, auth + r.stderr);
      const grant = r.stdout.split('\n').find(line => line.startsWith('测试环境部署授权'));
      for (const text of ['可编辑、提交、推功能分支', '仅部署登记目标并回读', '用受管 TEST 身份和数据',
        '禁生产、预发及直接推环境分支', '禁合入环境分支或覆盖共享 TEST 他人版本', '共享 TEST 仅按合测试分支并走流水线发布']) {
        assert.ok(grant?.includes(text), text);
      }
      assert.match(r.stdout, /\n部署目标: gcp-test-03\n（本单唯一的部署目标，项目登记 id；GCP 测试机 03。正文别处提到的环境不构成授权）/);
      assert.equal((r.stdout.match(/^部署目标: /gm) || []).length, 1, '一单一个目标');
      assert.doesNotMatch(r.stdout, /未另授权则不做|不含 git 提交\/推送、部署与线上写入|发布全流程授权|本地开发授权（`local/, auth);
    }
  });

  test('部署授权必须指定目标，其他 brief 组合仍按原规则处理', () => {
    for (const env of modes) {
      for (const target of ['gcp-test-03', 'fu-test']) {
        const r = preview('dt-ok', { auth: 'deploy-test', target, env, body: '部署候选版本后用测试账号编辑保存。\n' });
        assert.equal(r.status, 0, target + JSON.stringify(env) + r.stderr);
      }
      // 已传 --deploy-target 时保留现有派单行为，正文不自行赋权。
      assert.equal(preview('dt-miss-test', { auth: 'local-commit', action: '改代码 / 本地提交', target: 'gcp-test-03', env }).status, 0);
      assert.equal(preview('dt-miss-none', { auth: 'local-commit', action: '改代码 / 本地提交', env }).status, 0);
      refused(preview('dt-none', { auth: 'deploy-test', env, body: '部署目标: fu-test\n' }),
        /deploy-test 缺少 --deploy-target.*bin-test-flow、fu-test、fu-test-flow、gcp-test-03.*加 --deploy-target/, '正文中的目标不能代替参数');
      assert.equal(preview('dt-unreg', { auth: 'deploy-test', target: 'unregistered-target', env }).status, 0);
      assert.equal(preview('dt-prod-id', { auth: 'deploy-test', target: 'fu-prod', env }).status, 0);
      assert.equal(preview('dt-stray', { auth: 'deploy-test', target: 'gcp-test-03', env, body: '目标环境: 生产\n部署候选版本。\n' }).status, 0);
      assert.equal(preview('dt-merge-wrong', { auth: 'deploy-test', target: 'fu-test-flow', env, body: '验证后把 PR 合入 master。\n' }).status, 0);
    }
    const prod = preview('dt-prod', { auth: 'deploy-prod', target: 'fu-prod', body: '回滚条件：冒烟失败\n' });
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-prod\n/);
    refused(preview('dt-prod-plain', { auth: 'deploy-prod' }),
      /deploy-prod 缺少 --deploy-target.*可选 id：fu-prod。/, '只有一个生产目标也要显式选择');
  });

  test('缺部署目标时 new、amend --auth、relaunch 在落盘或启动前拒绝测试与生产任务', () => {
    const bin = join(scratch, 'fake-launch'), calls = join(scratch, 'fleet-calls');
    mkdirSync(bin);
    writeFileSync(join(bin, 'fleet'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nif [ "$1" = status ]; then echo '[]'; else exit 79; fi\n`);
    chmodSync(join(bin, 'fleet'), 0o755);
    const env = { PATH: bin + ':' + process.env.PATH };
    for (const [tier, ids, target] of [
      ['test', 'bin-test-flow、fu-test、fu-test-flow、gcp-test-03', 'fu-test'],
      ['prod', 'fu-prod', 'fu-prod'],
    ]) {
      const name = 'dt-missing-' + tier;
      const auth = 'deploy-' + tier;
      const missing = new RegExp(`--auth ${auth} 缺少 --deploy-target.*可选 id：${ids}。`);
      refused(preview(name, { auth, mode: '--no-launch', env }), missing, 'new');
      assert.equal(preview(name, { auth: 'local', action: '改代码', mode: '--no-launch', env }).status, 0, '同名可用，未落盘');
      const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
      const brief = join(dir, name + '.brief.md'), metadata = join(dir, name + '.brief.json');
      const oldBrief = readFileSync(brief, 'utf8'), oldMeta = readFileSync(metadata, 'utf8');
      const amend = (...args) => go(['amend', name, '修改部署目标', ...args], '', env);
      refused(amend('--auth', auth), missing, 'amend --auth');
      assert.equal(readFileSync(brief, 'utf8'), oldBrief);
      assert.equal(readFileSync(metadata, 'utf8'), oldMeta);
      assert.equal(existsSync(join(dir, name + '.brief.history.md')), false);

      assert.equal(amend('--auth', auth, '--deploy-target', target).status, 0);
      assert.equal(amend('--auth', auth).status, 0, '同档沿用已经选定的目标');
      const otherTier = tier === 'test' ? 'prod' : 'test';
      refused(amend('--auth', 'deploy-' + otherTier), /缺少 --deploy-target/, '换部署档不继承旧目标');
      const legacy = JSON.parse(readFileSync(metadata, 'utf8'));
      delete legacy.deploy_target;
      writeFileSync(metadata, JSON.stringify(legacy));
      writeFileSync(calls, '');
      const resume = () => go(['relaunch', name, '--keep-brief', '--on', 'local', '--local-reason', 'test'], '', env);
      const result = resume();
      refused(result, missing, 'relaunch 旧任务');
      assert.match(result.stderr, new RegExp(`fleet-go amend ${name} .* --deploy-target`));
      assert.equal(readFileSync(calls, 'utf8'), '', '拒绝前不查询任务状态或启动执行者');
      assert.equal(amend('--deploy-target', target).status, 0, '旧任务可以补目标');
      const launched = resume();
      assert.equal(launched.status, 79, '补齐目标的任务可正常重派到模拟执行者：' + launched.stderr);
    }
  });

  test('登记了 mergeBranch 的测试目标：授权块自动写出对应测试分支与 merge-test-pr 说明；没登记的目标不含合入', () => {
    for (const env of modes) {
      for (const [target, branch] of [['fu-test-flow', 'test'], ['bin-test-flow', 'test-oversea']]) {
        const r = preview('dt-flow', { auth: 'deploy-test', target, env, body: `候选版本经 PR 合入 ${branch} 后走流水线。\n` });
        assert.equal(r.status, 0, target + r.stderr);
        for (const text of ['仅可向 `' + branch + '` 开 PR', 'fleet-go merge-test-pr dt-flow <PR> --head <完整SHA>',
          '走团队流水线发分支头', '禁直发及直接 `gh pr merge`', '禁生产、预发及直接推环境分支']) {
          assert.ok(r.stdout.includes(text), target + ': ' + text);
        }
        assert.match(r.stdout, new RegExp('\\n部署目标: ' + target + '\\n'));
        assert.doesNotMatch(r.stdout, /\{MERGE_BRANCH\}|\{NAME\}|不含：[^\n]*；合入环境分支；/, '没有未替换的占位符，也不再同时写「不含合入环境分支」');
      }
      const plain = preview('dt-noflow', { auth: 'deploy-test', target: 'fu-test', env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.match(plain.stdout, /禁合入环境分支或覆盖共享 TEST 他人版本/);
      assert.doesNotMatch(plain.stdout, /merge-test-pr|触发团队流水线/);
    }
  });

  test('amend 换部署目标与授权块：不设拦截，直接更新目标与授权块', () => {
    const made = preview('dt-merge-move', { auth: 'deploy-test', target: 'fu-test-flow', body: '发布候选版本并冒烟。\n', mode: '--no-launch' });
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const moved = go(['amend', 'dt-merge-move', '更新测试环境', '--auth', 'deploy-test', '--deploy-target', 'bin-test-flow', '--on', 'local', '--local-reason', 'test']);
    assert.equal(moved.status, 0, moved.stderr);
    const movedText = readFileSync(join(dir, 'dt-merge-move.brief.md'), 'utf8');
    assert.ok(movedText.includes('仅可向 `test-oversea` 开 PR') && movedText.includes('\n部署目标: bin-test-flow\n'));
    assert.doesNotMatch(movedText, /`test`|fu-test-flow/, '旧目标和旧分支不留在 brief 里');
    // 单独传 --deploy-target 不带 --auth 同样放行并更新。
    const targetOnly = go(['amend', 'dt-merge-move', '仅换目标', '--deploy-target', 'fu-test', '--on', 'local', '--local-reason', 'test']);
    assert.equal(targetOnly.status, 0, targetOnly.stderr);
    assert.match(readFileSync(join(dir, 'dt-merge-move.brief.md'), 'utf8'), /\n部署目标: fu-test\n/);
  });

  test('执行前核验 PR base：merge-test-pr 只在 PR 的 base 是登记的测试分支、头是候选提交时才合并', () => {
    const bin = join(scratch, 'fake-bin'), calls = join(scratch, 'gh-calls.log');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> "${calls}"\nif [ "$2" = "view" ]; then [ -n "$FAKE_VIEW_FAIL" ] && { echo "not found" >&2; exit 1; }; printf '{"baseRefName":"%s","headRefOid":"%s","state":"%s"}' "$FAKE_BASE" "$FAKE_HEAD" "\${FAKE_STATE:-OPEN}"; exit 0; fi\nexit 0\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const sha = 'a'.repeat(40), other = 'b'.repeat(40);
    // 仓库只从本单登记的仓库 origin 定：这里登记的入口仓库 origin 是 acme/app。
    const git = (...args) => assert.equal(spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).status, 0, args.join(' '));
    git('init', '-q'); git('remote', 'add', 'origin', 'git@github.com:Acme/App.git');
    for (const [name, target] of [['mt-flow', 'fu-test-flow'], ['mt-plain', 'fu-test']])
      assert.equal(preview(name, { auth: 'deploy-test', target, body: '发布候选版本。\n', mode: '--no-launch' }).status, 0);
    assert.equal(preview('mt-prod', { auth: 'deploy-prod', target: 'fu-prod', body: '回滚条件：冒烟失败\n', mode: '--no-launch' }).status, 0);
    const merge = (name, fake, args = ['12', '--head', sha]) => { writeFileSync(calls, ''); return go(['merge-test-pr', name, ...args], '', { PATH: bin + ':' + process.env.PATH, FAKE_BASE: 'test', FAKE_HEAD: sha, ...fake }); };
    const merged = () => readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('pr merge'));
    // 正例：base 是登记的 test，头是候选提交。
    const ok = merge('mt-flow', {});
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(merged(), [`pr merge 12 --merge --match-head-commit ${sha} -R acme/app`]);
    assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [`pr view 12 --json baseRefName,headRefOid,state -R acme/app`, `pr merge 12 --merge --match-head-commit ${sha} -R acme/app`], '读和合并两次调用都固定同一个仓库');
    for (const same of ['acme/app', 'https://github.com/Acme/App.git']) assert.equal(merge('mt-flow', {}, ['12', '--head', sha, '--repo', same]).status, 0, same);
    // 反例：调用方给的 --repo 和登记仓库不一致（别的项目也有 test 分支）；登记仓库读不出 origin：都不调用 gh。
    for (const wrongRepo of ['acme/other', 'evil/app', 'https://github.com/acme/app-fork']) {
      const r = merge('mt-flow', {}, ['12', '--head', sha, '--repo', wrongRepo]);
      assert.equal(r.status, 1, wrongRepo + r.stderr); assert.match(r.stderr, /未合并。可合并：acme\/app。/, wrongRepo);
      assert.equal(readFileSync(calls, 'utf8'), '', wrongRepo + '：没有调用 gh');
    }
    git('remote', 'remove', 'origin');
    const noOrigin = merge('mt-flow', {});
    assert.equal(noOrigin.status, 1, noOrigin.stderr); assert.match(noOrigin.stderr, /读不出 mt-flow 登记的仓库（[^）]+）的 GitHub origin，未合并/);
    assert.equal(readFileSync(calls, 'utf8'), '', '读不出 origin：没有调用 gh');
    git('remote', 'add', 'origin', 'https://github.com/acme/app');
    assert.match(ok.stdout, /已核验：acme\/app 的 PR #12 的 base 是 test，头是候选提交/);
    // 反例：base 不是登记的那条（哪怕是另一条内置测试分支）、头不一致、PR 已关、读不到 PR：都不合并。
    for (const [fake, pattern] of [[{ FAKE_BASE: 'master' }, /PR #12 的 base 是 master，本单只放行合入 test：未合并/], [{ FAKE_BASE: 'test-oversea' }, /base 是 test-oversea，本单只放行合入 test：未合并/],
      [{ FAKE_HEAD: other }, /和候选提交 a{40} 不一致：未合并/], [{ FAKE_STATE: 'MERGED' }, /不是打开状态（MERGED），未合并/], [{ FAKE_VIEW_FAIL: '1' }, /读不到 PR #12，未合并/]]) {
      const r = merge('mt-flow', fake);
      assert.equal(r.status, 1, JSON.stringify(fake) + r.stderr); assert.match(r.stderr, pattern, JSON.stringify(fake));
      assert.deepEqual(merged(), [], JSON.stringify(fake) + '：没有执行合并');
    }
    // 反例：目标没登记 mergeBranch、不是 deploy-test 单、SHA 不完整：连 PR 都不去读。
    for (const [name, args, pattern] of [['mt-plain', undefined, /部署目标 fu-test 没有登记可合入的测试分支/], ['mt-prod', undefined, /没有 deploy-test 授权，不能用这条命令合并/], ['mt-flow', ['12', '--head', 'abc123'], /--head 要写候选提交的完整 40 位 SHA/]]) {
      const r = merge(name, {}, args);
      assert.equal(r.status, 1, name + r.stderr); assert.match(r.stderr, pattern, name);
      assert.equal(readFileSync(calls, 'utf8'), '', name + '：没有调用 gh');
    }

    test('子模块受管合并支持 GitHub 与相对 URL，保留状态、目标分支、候选提交核验', () => {
      const modules = join(repo, '.gitmodules');
      writeFileSync(modules, [
        '[submodule "qa"]\n\tpath = services/qa\n\turl = ../QA.git',
        '[submodule "api"]\n\tpath = api\n\turl = https://github.com/Acme/fe-api.git',
        '[submodule "other-owner"]\n\tpath = external lib\n\turl = ../../other/lib.git',
        '[submodule "bogus"]\n\tpath = absent\n\turl = git@github.com:evil/absent.git',
        '[submodule "local"]\n\tpath = vendor/local\n\turl = evil/local',
        '[submodule "bad-relative"]\n\tpath = vendor/bad\n\turl = ../../git@github.com:evil/bad.git',
      ].join('\n') + '\n');
      git('add', '.gitmodules');
      for (const path of ['services/qa', 'api', 'external lib', 'vendor/local', 'vendor/bad']) {
        git('update-index', '--add', '--cacheinfo', `160000,${sha},${path}`);
      }
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Register submodules');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      // A checkout could have dirty metadata or a local submodule remote override.
      writeFileSync(modules, readFileSync(modules, 'utf8').replace('../QA.git', 'git@github.com:evil/dirty.git'));
      git('config', 'submodule.qa.url', 'git@github.com:evil/override.git');

      for (const slug of ['acme/qa', 'acme/fe-api', 'other/lib']) {
        const result = merge('mt-flow', {}, ['12', '--head', sha, '--repo', slug]);
        assert.equal(result.status, 0, slug + result.stderr);
        assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [
          `pr view 12 --json baseRefName,headRefOid,state -R ${slug}`,
          `pr merge 12 --merge --match-head-commit ${sha} -R ${slug}`,
        ]);
      }
      const child = ['12', '--head', sha, '--repo', 'acme/qa'];
      for (const [fake, error] of [
        [{ FAKE_BASE: 'test-oversea' }, /本单只放行合入 test/],
        [{ FAKE_HEAD: other }, /和候选提交 a{40} 不一致/],
        [{ FAKE_STATE: 'CLOSED' }, /不是打开状态（CLOSED）/],
        [{ FAKE_VIEW_FAIL: '1' }, /读不到 PR #12/],
      ]) {
        assert.match(merge('mt-flow', fake, child).stderr, error);
        assert.deepEqual(merged(), []);
      }
      for (const slug of ['evil/absent', 'evil/local', 'evil/bad', 'evil/dirty', 'evil/override', 'acme/unregistered']) {
        const result = merge('mt-flow', {}, ['12', '--head', sha, '--repo', slug]);
        refused(result, /可合并：acme\/app、acme\/fe-api、acme\/qa、other\/lib。/, slug);
        assert.equal(readFileSync(calls, 'utf8'), '', slug);
      }
      assert.equal(merge('mt-flow', {}).status, 0, '有子模块也仍默认根仓');

      writeFileSync(modules, readFileSync(modules, 'utf8').replace('evil/dirty.git', 'evil/unmerged.git'));
      git('add', '.gitmodules');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Change submodule on local branch');
      const result = merge('mt-flow', {}, ['12', '--head', sha, '--repo', 'evil/unmerged']);
      refused(result, /可合并：acme\/app、acme\/fe-api、acme\/qa、other\/lib。/, '本地提交不能扩大允许的仓库');
      assert.equal(readFileSync(calls, 'utf8'), '', '无 GitHub 调用');
      assert.equal(merge('mt-flow', {}, child).status, 0, '沿用 origin 默认分支中的登记');
    });
  });

  test('amend 换部署目标与授权块：照常更新落盘', () => {
    const made = preview('dt-amend', { auth: 'deploy-test', target: 'gcp-test-03', body: '部署候选版本。\n', mode: '--no-launch' });
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'dt-amend.brief.md');
    assert.equal(JSON.parse(readFileSync(join(dir, 'dt-amend.brief.json'), 'utf8')).deploy_target, 'gcp-test-03');
    const amend = (...args) => go(['amend', 'dt-amend', ...args, '--on', 'local', '--local-reason', 'test']);
    assert.equal(amend('候选版本换成最新提交，目标不变').status, 0);
    assert.match(readFileSync(file, 'utf8'), /\n部署目标: gcp-test-03\n/);
    const moved = amend('改到 TEST 验证', '--auth', 'deploy-test', '--deploy-target', 'fu-test');
    assert.equal(moved.status, 0, moved.stderr);
    const after = readFileSync(file, 'utf8');
    assert.match(after, /\n部署目标: fu-test\n/); assert.doesNotMatch(after, /部署目标: gcp-test-03/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'dt-amend.brief.json'), 'utf8')).deploy_target, 'fu-test');
  });

  test('deploy-test 与 deploy-prod 并用：自动按 deploy-prod 生成一致授权块并给一行提示', () => {
    const prodBody = '先经 PR 合入 test 验证 TEST，再合入 master 发布生产。\n回滚条件：冒烟失败\n';
    for (const env of modes) {
      for (const auth of ['deploy-test,deploy-prod', 'deploy-prod,deploy-test', 'local-commit,deploy-test,deploy-prod', 'deploy-test,deploy-prod,paid']) {
        const r = preview('dt-both', { auth, target: 'fu-prod', env, body: prodBody });
        assert.equal(r.status, 0, auth + JSON.stringify(env) + r.stderr);
        assert.match(r.stderr, /^提示：deploy-prod 已覆盖 TEST 发布，自动按 deploy-prod 生成授权块。$/m, auth);
        assert.match(r.stdout, /发布全流程授权（`deploy-prod`/);
        assert.doesNotMatch(r.stdout, /测试环境部署授权|deploy-test|只放行合入登记的那一条内置测试分支|不含：生产与预发/, auth);
        if (auth.includes('paid')) assert.match(r.stdout, /付费验证授权（`paid`）/);
        if (!env.FLEET_STRICT) {
          assert.match(r.stdout, new RegExp('^授权块：deploy-prod' + (auth.includes('paid') ? ',paid' : '') + '$', 'm'), auth);
        }
      }
      const withProd = preview('dt-both-prod', { auth: 'deploy-test,deploy-prod', target: 'fu-prod', env, body: prodBody });
      assert.equal(withProd.status, 0, withProd.stderr);
      assert.match(withProd.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-prod\n/);
      assert.doesNotMatch(withProd.stdout, /测试环境部署授权|deploy-test/);
      const withTest = preview('dt-both-test', { auth: 'deploy-test,deploy-prod', target: 'fu-test-flow', env, body: prodBody });
      assert.equal(withTest.status, 0, withTest.stderr);
      assert.match(withTest.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-test-flow\n/);
      assert.doesNotMatch(withTest.stdout, /测试环境部署授权|deploy-test|merge-test-pr/);
    }
    // --no-launch 元数据 auth 归一化为 ['deploy-prod']；amend --auth deploy-test,deploy-prod 同样一致重写并提示。
    const saved = preview('dt-both-save', { auth: 'deploy-test,deploy-prod', target: 'fu-prod', body: prodBody, mode: '--no-launch' });
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stderr, /提示：deploy-prod 已覆盖 TEST 发布，自动按 deploy-prod 生成授权块。/);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'dt-both-save.brief.json'), 'utf8')).auth, ['deploy-prod']);
    const mergedByTestCmd = go(['merge-test-pr', 'dt-both-save', '12', '--head', 'a'.repeat(40)]);
    assert.equal(mergedByTestCmd.status, 1);
    assert.match(mergedByTestCmd.stderr, /没有 deploy-test 授权，不能用这条命令合并/);
    const amended = go(['amend', 'dt-amend', '升级为含生产发布，先合入 test 再合入 master', '--auth', 'deploy-test,deploy-prod', '--deploy-target', 'fu-prod', '--on', 'local', '--local-reason', 'test']);
    assert.equal(amended.status, 0, amended.stderr);
    assert.match(amended.stderr, /提示：deploy-prod 已覆盖 TEST 发布，自动按 deploy-prod 生成授权块。/);
    const amendedText = readFileSync(join(dir, 'dt-amend.brief.md'), 'utf8');
    assert.match(amendedText, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-prod\n/);
    assert.doesNotMatch(amendedText, /测试环境部署授权|deploy-test/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'dt-amend.brief.json'), 'utf8')).auth, ['deploy-prod']);
  });
  console.log(`PASS - deploy-test 授权档，共 ${checks} 组`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
