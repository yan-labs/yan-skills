// deploy-test 授权档：部署授权只认 --deploy-target <登记 id>，与项目登记的 id 完全相等、一单一个；
// 正文里的「目标环境」文字不参与授权，只核一致性。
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

  test('登记了 mergeBranch 的测试目标：只放行「PR 合入这一条内置测试分支 + 团队流水线」，合并走会核验的命令；没登记的目标照旧不含合入', () => {
    for (const env of modes) {
      for (const [target, branch] of [['fu-test-flow', 'test'], ['bin-test-flow', 'test-oversea']]) {
        const r = preview('dt-flow', { auth: 'deploy-test', target, env, body: `候选版本经 PR 合入 ${branch} 后走流水线。\n` });
        assert.equal(r.status, 0, target + r.stderr);
        assert.ok(r.stdout.includes('功能分支开 PR（base 是 `' + branch + '`），用 `fleet-go merge-test-pr dt-flow <PR 号> --head <候选提交完整 SHA>` 合并，再触发团队流水线部署 `' + branch + '` 的分支头'), target);
        assert.ok(r.stdout.includes('不直接运行 `gh pr merge`'), target);
        assert.ok(r.stdout.includes('合入 `' + branch + '` 之外的任何环境分支；直接推送任何环境分支（含 `' + branch + '`）；本地构建直发和其他不经团队流水线的部署'), target);
        assert.match(r.stdout, new RegExp('\\n部署目标: ' + target + '\\n'));
        assert.doesNotMatch(r.stdout, /\{MERGE_BRANCH\}|\{NAME\}|不含：[^\n]*；合入环境分支；/, '没有未替换的占位符，也不再同时写「不含合入环境分支」');
      }
      const plain = preview('dt-noflow', { auth: 'deploy-test', target: 'fu-test', env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.match(plain.stdout, /3\. 不含：[^\n]*；合入环境分支；覆盖共享 TEST 上他人正在运行的版本/);
      assert.doesNotMatch(plain.stdout, /merge-test-pr|触发团队流水线/);
    }
  });

  test('mergeBranch 只能是代码里写死的测试分支：登记成 master、example-product 或别的名字、给生产目标声明，登记本身无效', () => {
    const reg = join(scratch, 'bad-reg');
    mkdirSync(join(reg, '.agent-fleet'), { recursive: true }); mkdirSync(join(reg, 'src'), { recursive: true });
    const tryReg = (entry, auth) => {
      writeFileSync(join(reg, '.agent-fleet/project.json'), JSON.stringify({ deployTargets: { x: entry } }));
      return go(['new', 'dt-reg', '--to', 'gpt', '--goal', '验证候选版本', '--dry-run', '--action', '改代码 / 本地提交 / 推送 / 部署', '--auth', auth, '--deploy-target', 'x',
        '--project', reg, '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], `## 入口\n仓库: ${reg}\n可写路径: ${reg}/src\n分支: feat/x\n`);
    };
    const invalid = /部署目标「x」的 mergeBranch 无效：只能给 tier 为 "test" 的目标声明，且只能是内置的测试分支 test、test-oversea、ai-dev、ai-dev-oversea 之一/;
    for (const branch of ['master', 'example-product', 'main', 'example-product-oversea', 'test2', 'Test', 'test ', 'feat/x', '', null, ['test'], 'test; git push -f'])
      refused(tryReg({ tier: 'test', mergeBranch: branch }, 'deploy-test'), invalid, JSON.stringify(branch));
    refused(tryReg({ tier: 'prod', mergeBranch: 'test' }, 'deploy-prod'), invalid, '生产目标不能声明');
    for (const branch of ['test', 'test-oversea', 'ai-dev', 'ai-dev-oversea']) {
      const ok = tryReg({ tier: 'test', mergeBranch: branch }, 'deploy-test');
      assert.equal(ok.status, 0, branch + ok.stderr);
      assert.ok(ok.stdout.includes('（base 是 `' + branch + '`）'), branch);
    }
  });

  test('正文明确要合入的分支与登记不一致：new 和 amend 都拒；背景引用、否定、功能分支不算', () => {
    const wrong = /brief 要求合入「(master|example-product|test|main)」，(而本单登记的测试分支是 (test|test-oversea)|而部署目标 \S+ 没有登记可合入的测试分支)。deploy-test 只放行合入登记的那一条内置测试分支/;
    for (const env of modes) {
      // 登记的是 test，正文却要合入别的分支。
      for (const line of ['验证后把 PR 合入 master。', '开 PR：gh pr create --base example-product', '合并到 `master` 分支再发', '最后 merge into main', '合入生产分支 example-product'])
        refused(preview('dt-merge-wrong', { auth: 'deploy-test', target: 'fu-test-flow', env, body: line + '\n' }), wrong, line);
      // 登记的是 test-oversea，正文要合入 test：也不一致。
      refused(preview('dt-merge-cross', { auth: 'deploy-test', target: 'bin-test-flow', env, body: '合入 test 后走流水线。\n' }), wrong, '另一条测试分支');
      // 目标没登记 mergeBranch，正文却要合入环境分支。
      refused(preview('dt-merge-noreg', { auth: 'deploy-test', target: 'fu-test', env, body: '把候选合入 test，再走流水线。\n' }), wrong, '没登记却要合入');
      // 目标写在 --goal 里一样拦。
      const viaGoal = go(['new', 'dt-merge-goal', '--to', 'gpt', '--goal', '修好后合入 master', '--dry-run', '--action', '改代码 / 本地提交 / 推送 / 部署', '--auth', 'deploy-test', '--deploy-target', 'fu-test-flow',
        '--project', repo, '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], entry, env);
      refused(viaGoal, wrong, '--goal');
      // 不算动作的：背景引用、否定、功能分支、与登记一致的合入。
      for (const line of ['基线是已合入 master 的 #89。', '不要合入 master，也不要直接推送。', '之前已经把它合进 example-product 了，这次只发 TEST。', '先把改动合并到 feat/search 分支。', '候选版本经 PR 合入 test 后走流水线。', '禁止直接合入 master 或 example-product。']) {
        const ok = preview('dt-merge-ok', { auth: 'deploy-test', target: 'fu-test-flow', env, body: line + '\n' });
        assert.equal(ok.status, 0, line + ok.stderr);
      }
    }
    // amend：修订里要求合入别的分支，被拒且不落盘。
    const made = preview('dt-merge-amend', { auth: 'deploy-test', target: 'fu-test-flow', body: '候选版本经 PR 合入 test 后走流水线。\n', mode: '--no-launch' });
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'dt-merge-amend.brief.md'), before = readFileSync(file, 'utf8');
    const amend = message => go(['amend', 'dt-merge-amend', message, '--on', 'local', '--local-reason', 'test']);
    for (const message of ['改一下：验证后合入 master', '顺便把 PR 的 base 换掉：--base example-product']) {
      const r = amend(message);
      assert.equal(r.status, 1, message + r.stderr);
      assert.match(r.stderr, wrong, message);
      assert.equal(readFileSync(file, 'utf8'), before, '被拦的修订不落盘');
    }
    assert.equal(amend('背景补充：master 上已合入的 #89 不用再管，照旧合入 test').status, 0);
    // amend 换目标：检查的是写入前的最终 brief。原正文还写着「合入 test」，新目标登记的是 test-oversea，两个目的分支打架，拒且不落盘。
    const meta = file.replace(/\.md$/, '.json'), kept = readFileSync(file, 'utf8'), keptMeta = readFileSync(meta, 'utf8');
    const retarget = (name, target, message = '更新测试环境') => go(['amend', name, message, '--auth', 'deploy-test', '--deploy-target', target, '--on', 'local', '--local-reason', 'test']);
    for (const target of ['bin-test-flow', 'fu-test']) {
      const r = retarget('dt-merge-amend', target);
      assert.equal(r.status, 1, target + r.stderr);
      assert.match(r.stderr, /brief 要求合入「test」，(而本单登记的测试分支是 test-oversea|而部署目标 fu-test 没有登记可合入的测试分支)。[^\n]*开新单重写正文/, target);
      assert.equal(readFileSync(file, 'utf8'), kept, target + '：brief 不变'); assert.equal(readFileSync(meta, 'utf8'), keptMeta, target + '：元数据不变');
    }
    // 原正文没写合入哪条分支的，换目标照常：授权块跟着换成新目标的分支，brief 里只剩一个目的分支。
    assert.equal(preview('dt-merge-move', { auth: 'deploy-test', target: 'fu-test-flow', body: '发布候选版本并冒烟。\n', mode: '--no-launch' }).status, 0);
    const moved = retarget('dt-merge-move', 'bin-test-flow');
    assert.equal(moved.status, 0, moved.stderr);
    const movedText = readFileSync(join(dir, 'dt-merge-move.brief.md'), 'utf8');
    assert.ok(movedText.includes('（base 是 `test-oversea`）') && movedText.includes('\n部署目标: bin-test-flow\n'));
    assert.doesNotMatch(movedText, /`test`|fu-test-flow/, '旧目标和旧分支不留在 brief 里');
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
      assert.equal(r.status, 1, wrongRepo + r.stderr); assert.match(r.stderr, /和本单登记的仓库 acme\/app（[^）]+ 的 origin）不一致，未合并/, wrongRepo);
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

  test('deploy-test 与 deploy-prod 并用：自动按 deploy-prod 生成一致授权块并给一行提示，不报错且不放宽任何授权', () => {
    const prodBody = '先经 PR 合入 test 验证 TEST，再合入 master 发布生产。\n回滚条件：冒烟失败\n';
    for (const env of modes) {
      for (const auth of ['deploy-test,deploy-prod', 'deploy-prod,deploy-test', 'local-commit,deploy-test,deploy-prod', 'deploy-test,deploy-prod,paid']) {
        const r = preview('dt-both', { auth, env, body: prodBody });
        assert.equal(r.status, 0, auth + JSON.stringify(env) + r.stderr);
        assert.match(r.stderr, /^提示：deploy-prod 已覆盖 TEST 发布，自动按 deploy-prod 生成授权块。$/m, auth);
        assert.match(r.stdout, /发布全流程授权（`deploy-prod`/);
        assert.doesNotMatch(r.stdout, /测试环境部署授权|deploy-test|只放行合入登记的那一条内置测试分支|不含：生产与预发/, auth);
        if (auth.includes('paid')) assert.match(r.stdout, /付费验证授权（`paid`）/);
        if (!env.FLEET_STRICT) {
          assert.match(r.stdout, new RegExp('^授权块：deploy-prod' + (auth.includes('paid') ? ',paid' : '') + '$', 'm'), auth);
        }
      }
      // 带登记目标（prod 或 test）同样一致放行；未登记目标或正文目标不一致仍拒绝（不放宽）。
      const withProd = preview('dt-both-prod', { auth: 'deploy-test,deploy-prod', target: 'fu-prod', env, body: prodBody });
      assert.equal(withProd.status, 0, withProd.stderr);
      assert.match(withProd.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-prod\n/);
      assert.doesNotMatch(withProd.stdout, /测试环境部署授权|deploy-test/);
      const withTest = preview('dt-both-test', { auth: 'deploy-test,deploy-prod', target: 'fu-test-flow', env, body: prodBody });
      assert.equal(withTest.status, 0, withTest.stderr);
      assert.match(withTest.stdout, /发布全流程授权（`deploy-prod`[\s\S]*\n部署目标: fu-test-flow\n/);
      assert.doesNotMatch(withTest.stdout, /测试环境部署授权|deploy-test|merge-test-pr/);
      refused(preview('dt-both-unreg', { auth: 'deploy-test,deploy-prod', target: 'nowhere', env, body: prodBody }), /不是本项目登记的部署目标/, '并用时未登记目标仍拒');
      refused(preview('dt-both-stray', { auth: 'deploy-test,deploy-prod', target: 'fu-prod', env, body: '目标环境: 别的环境\n' + prodBody }), /和 --deploy-target fu-prod 不一致/, '并用时正文目标不一致仍拒');
    }
    // --no-launch 元数据 auth 归一化为 ['deploy-prod']；amend --auth deploy-test,deploy-prod 同样一致重写并提示。
    const saved = preview('dt-both-save', { auth: 'deploy-test,deploy-prod', body: prodBody, mode: '--no-launch' });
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
