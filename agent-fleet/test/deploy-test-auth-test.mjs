// deploy-test 授权档：测试机与 TEST 的部署不再被错标成生产，授权块里不出现「部署未授权」的冲突句；生产动作仍要 deploy-prod。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'deploy-test-auth-'));
let checks = 0;
const test = (name, fn) => { fn(); checks++; console.log('PASS - ' + name); };
try {
  const home = join(scratch, 'home'), repo = join(scratch, 'repo');
  mkdirSync(join(home, '.agents'), { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: join(scratch, 'runs'), FLEET_DEFAULT_ON: 'local' };
  for (const key of ['FLEET_STRICT', 'FLEET_BRIEF_GATE', 'FLEET_RUN_ID', 'FLEET_PARENT']) delete env[key];
  const entry = `## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n分支: feat/evchain\n`;
  const preview = (name, action, body, auth) => spawnSync(join(root, 'bin/fleet-go'),
    ['new', name, '--to', 'gpt', '--goal', '验证候选版本', '--dry-run', '--action', action, ...(auth ? ['--auth', auth] : []),
      '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], { env, input: body, encoding: 'utf8', timeout: 60000 });
  const CONFLICT = /未另授权则不做|不含 git 提交\/推送、部署与线上写入/;

  test('deploy-test 生成结构化三条授权，不带「部署未授权」的冲突句', () => {
    for (const auth of ['deploy-test', 'local-commit,deploy-test', 'local,deploy-test']) {
      const r = preview('dt-block', '改代码 / 本地提交 / 推送 / 部署', entry + '把候选版本部署到 GCP 测试机 03，连现有 TEST 数据验证。\n', auth);
      assert.equal(r.status, 0, auth + r.stderr);
      assert.match(r.stdout, /测试环境部署授权（`deploy-test`/);
      assert.match(r.stdout, /\n1\. 允许：[^\n]*测试机[^\n]*\n2\. 身份与数据：[^\n]*TEST 身份[^\n]*\n3\. 不含：[^\n]*生产与预发[^\n]*覆盖共享 TEST/);
      assert.doesNotMatch(r.stdout, CONFLICT, auth);
      assert.doesNotMatch(r.stdout, /发布全流程授权/);
      assert.doesNotMatch(r.stdout, /本地开发授权（`local/, '已被 deploy-test 包含，不再叠 local 系授权块');
    }
  });

  test('带测试机动作的 brief 选 deploy-test 不报错；没给授权时提示的是 deploy-test 而不是 deploy-prod', () => {
    for (const action of ['部署到 GCP 测试机', '改代码 / 部署到 GCP 测试机 03', '部署']) {
      const r = preview('dt-ok', action, entry + '目标环境：GCP 测试机 03。部署候选版本后用测试账号编辑保存，不动生产。\n', 'deploy-test');
      assert.equal(r.status, 0, action + r.stderr);
      assert.doesNotMatch(r.stderr, /动作行缺少授权|动作行含未知/);
    }
    const missing = preview('dt-missing', '部署到 GCP 测试机', entry, 'local-commit');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /动作行缺少授权，请补 --auth [a-z,-]*deploy-test/);
    assert.doesNotMatch(missing.stderr, /请补 --auth [a-z,-]*deploy-prod/);
    assert.match(missing.stderr, /请核对 --auth deploy-test/);
    const testEnv = preview('dt-test-env', '部署', entry + '部署到 TEST 环境验证。\n', 'local-commit');
    assert.match(testEnv.stderr, /请补 --auth [a-z,-]*deploy-test/);
  });

  test('生产动作仍要求 deploy-prod：deploy-test 不能用来发生产或预发', () => {
    for (const line of ['部署到生产环境', '验证后发布到线上', '部署到预发 staging']) {
      const r = preview('dt-prod', '部署', entry + line + '\n', 'deploy-test');
      assert.equal(r.status, 1, line + r.stderr);
      assert.match(r.stderr, /动作行缺少授权，请补 --auth [a-z,-]*deploy-prod/, line);
    }
    const bare = preview('dt-bare', '部署', entry, 'local-commit');
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /请补 --auth [a-z,-]*deploy-prod/, '没写清环境又没有测试档授权时，按生产要求');
    const prod = preview('dt-prod-ok', '部署', entry + '部署到生产环境\n回滚条件：冒烟失败\n', 'deploy-prod');
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stdout, /发布全流程授权（`deploy-prod`/);
  });
  console.log(`PASS - deploy-test 授权档，共 ${checks} 组`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
