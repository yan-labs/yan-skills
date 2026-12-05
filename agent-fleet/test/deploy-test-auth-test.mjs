// deploy-test 授权档：测试机与 TEST 的部署不再被错标成生产，授权块里不出现「部署未授权」的冲突句；
// 目标环境只读结构化字段：生产、预发一律要 deploy-prod，没写或认不出的环境拒绝。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'dt-auth-'));
let checks = 0;
const test = (name, fn) => { fn(); checks++; console.log('PASS - ' + name); };
try {
  const home = join(scratch, 'home'), repo = join(scratch, 'repo');
  mkdirSync(join(home, '.agents'), { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true });
  const base = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: join(scratch, 'runs'), FLEET_DEFAULT_ON: 'local' };
  for (const key of ['FLEET_STRICT', 'FLEET_BRIEF_GATE', 'FLEET_RUN_ID', 'FLEET_PARENT']) delete base[key];
  const entry = (target = '') => `## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n分支: feat/evchain\n` + (target ? `目标环境: ${target}\n` : '');
  const go = (args, body = '', env = {}) => spawnSync(join(root, 'bin/fleet-go'), args, { env: { ...base, ...env }, input: body, encoding: 'utf8', timeout: 60000 });
  const preview = (name, action, body, auth, env = {}, mode = '--dry-run') => go(
    ['new', name, '--to', 'gpt', '--goal', '验证候选版本', mode, '--action', action, ...(auth ? ['--auth', auth] : []),
      '--workspace', 'local', '--on', 'local', '--local-reason', 'test'], body, env);
  const CONFLICT = /未另授权则不做|不含 git 提交\/推送、部署与线上写入/;

  test('deploy-test 生成结构化三条授权，范围限定到指定的 GCP 测试机或本项目 TEST，不带「部署未授权」的冲突句', () => {
    for (const auth of ['deploy-test', 'local-commit,deploy-test', 'local,deploy-test']) {
      const r = preview('dt-block', '改代码 / 本地提交 / 推送 / 部署', entry('GCP 测试机 03') + '把候选版本部署上去，连现有 TEST 数据验证。\n', auth);
      assert.equal(r.status, 0, auth + r.stderr);
      assert.match(r.stdout, /测试环境部署授权（`deploy-test`/);
      assert.match(r.stdout, /\n1\. 允许：[^\n]*「目标环境」写明的那一台 GCP 测试机，或本项目的 TEST 环境[^\n]*\n2\. 身份与数据：[^\n]*TEST 身份[^\n]*\n3\. 不含：[^\n]*生产与预发[^\n]*其他测试机[^\n]*覆盖共享 TEST/);
      assert.doesNotMatch(r.stdout, /如 GCP 测试机|任意|等测试机/, '不把 GCP 测试机写成举例');
      assert.doesNotMatch(r.stdout, CONFLICT, auth);
      assert.doesNotMatch(r.stdout, /发布全流程授权/);
      assert.doesNotMatch(r.stdout, /本地开发授权（`local/, '已被 deploy-test 包含，不再叠 local 系授权块');
    }
  });

  test('写明目标环境是 GCP 测试机或本项目 TEST 时选 deploy-test 不报错；宽松与严格模式一致', () => {
    for (const env of [{}, { FLEET_STRICT: '1' }]) {
      for (const [action, target] of [['部署到 GCP 测试机', ''], ['改代码 / 部署到 GCP 测试机 03', ''], ['部署', 'GCP 测试机 03'], ['部署', 'TEST'], ['部署', 'test 环境'], ['部署', '本项目 TEST 环境（连现有数据）'], ['部署', 'gcp 测试机 03、TEST']]) {
        const r = preview('dt-ok', action, entry(target) + '部署候选版本后用测试账号编辑保存，不动生产。\n', 'deploy-test', env);
        assert.equal(r.status, 0, JSON.stringify([action, target, env]) + r.stderr);
        assert.doesNotMatch(r.stderr, /动作行缺少授权|动作行含未知/);
      }
    }
    const missing = preview('dt-missing', '部署到 GCP 测试机', entry(), 'local-commit');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /动作行缺少授权，请补 --auth [a-z,-]*deploy-test/);
    assert.doesNotMatch(missing.stderr, /请补 --auth [a-z,-]*deploy-prod/);
  });

  test('生产、预发一律要求 deploy-prod：分行写、多目标、大小写都拦得住', () => {
    const blocked = (name, action, body, pattern, env = {}) => {
      const r = preview(name, action, body, 'deploy-test', env);
      assert.equal(r.status, 1, name + r.stdout.slice(0, 200) + r.stderr);
      assert.match(r.stderr, pattern, name);
      assert.equal(r.stdout, '', name + '：被拦时不输出 brief');
    };
    const needProd = /动作行缺少授权，请补 --auth [a-z,-]*deploy-prod（目标环境含生产或预发/;
    for (const env of [{}, { FLEET_STRICT: '1' }]) {
      // 分行：目标环境和部署动词不在同一行（复审复现的原样）。
      blocked('dt-split', '部署', entry() + '目标环境：生产\n部署候选版本。\n', needProd, env);
      blocked('dt-split-list', '部署', entry() + '- 目标环境：预发\n\n部署候选版本。\n', needProd, env);
      // 多目标：一行里混着测试和生产，或两处字段互相矛盾。
      blocked('dt-multi', '部署', entry('GCP 测试机 03、生产'), needProd, env);
      blocked('dt-multi-fields', '部署', entry('TEST') + '部署候选版本。\n目标环境: 生产\n', needProd, env);
      blocked('dt-multi-action', '部署到生产', entry('TEST'), needProd, env);
      // 大小写。
      for (const target of ['PROD', 'Production', 'prod', 'Staging', 'ALPHA', 'pre-release']) blocked('dt-case', '部署', entry(target), needProd, env);
      // 字段之外正文明说往生产部署，也拦。
      for (const line of ['部署到生产环境', '验证后发布到线上', '部署到预发 staging']) blocked('dt-prose', '部署', entry('TEST') + line + '\n', /请补 --auth [a-z,-]*deploy-prod/, env);
    }
  });

  test('deploy-test 没写目标环境、或环境不是 GCP 测试机和本项目 TEST：拒绝', () => {
    for (const env of [{}, { FLEET_STRICT: '1' }]) {
      const none = preview('dt-none', '部署', entry() + '部署候选版本。\n', 'deploy-test', env);
      assert.equal(none.status, 1);
      assert.match(none.stderr, /deploy-test 需要写明目标环境，没写不能部署[\s\S]*目标环境: GCP 测试机 <编号>/);
      for (const target of ['阿里云测试机', '客户测试环境', '测试机', 'UAT', '别的项目 TEST 库']) {
        const r = preview('dt-other', '部署', entry(target), 'deploy-test', env);
        assert.equal(r.status, 1, target + r.stderr);
        assert.match(r.stderr, /不在 deploy-test 范围内：它只覆盖已指定的 GCP 测试机和本项目 TEST/, target);
      }
    }
    // 动作行没写部署，但带着 deploy-test 授权、目标字段写了生产：同样拦。
    const quiet = preview('dt-quiet', '改代码 / 本地提交', entry('生产'), 'deploy-test');
    assert.equal(quiet.status, 1, quiet.stderr);
    assert.match(quiet.stderr, /请补 --auth [a-z,-]*deploy-prod（目标环境含生产或预发/);
    const bare = preview('dt-bare', '部署', entry(), 'local-commit');
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /请补 --auth [a-z,-]*deploy-prod/, '没写清环境又没有部署授权时，按生产要求');
    const prod = preview('dt-prod-ok', '部署', entry('生产') + '回滚条件：冒烟失败\n', 'deploy-prod');
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stdout, /发布全流程授权（`deploy-prod`/);
  });

  test('amend 入口同样核对：已派的 deploy-test 单不能靠修订把目标改成生产', () => {
    const made = preview('dt-amend', '部署', entry('GCP 测试机 03') + '部署候选版本。\n', 'deploy-test', {}, '--no-launch');
    assert.equal(made.status, 0, made.stderr);
    const dir = join(home, '.agent-fleet/reports', readdirSync(join(home, '.agent-fleet/reports')).sort().pop());
    const file = join(dir, 'dt-amend.brief.md'), before = readFileSync(file, 'utf8');
    const amend = message => go(['amend', 'dt-amend', message, '--on', 'local', '--local-reason', 'test']);
    const widened = amend('目标环境: 生产\n改为部署到生产验证');
    assert.equal(widened.status, 1, widened.stderr);
    assert.match(widened.stderr, /请补 --auth [a-z,-]*deploy-prod（目标环境含生产或预发/);
    assert.equal(readFileSync(file, 'utf8'), before, '被拦的修订不落盘');
    assert.equal(amend('候选版本换成最新提交，目标不变').status, 0);
  });
  console.log(`PASS - deploy-test 授权档，共 ${checks} 组`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
