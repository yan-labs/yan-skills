import assert from 'node:assert/strict';
import { spawnSync as rawSpawnSync } from 'node:child_process';
function spawnSync(cmd, args, opts) {
  if (cmd === script && ['new', 'relaunch', 'amend'].includes(args[0])) {
    args = [...args];
    // Existing fixtures exercise local worktree behavior; GCP default has a
    // separate entry-point test below.
    // Unrelated launch fixtures run outside Git and need an explicit writable directory.
    if (args[0] === 'new' && !args.some(x => ['--write','--worktree','--batch','--rework-of'].includes(x))
        && !/可写路径[：:]/.test(opts.input || '')) args.push('--write', fixtureWrites);
    if (args[0] === 'new' && !args.includes('--workspace')) args.push('--workspace', 'local');
    if (!args.includes('--on')) args.push('--on', 'local');
    if (args[args.indexOf('--on') + 1] === 'local' && !args.includes('--local-reason')) args.push('--local-reason', 'test fixture');
  }
  return rawSpawnSync(cmd, args, opts);
}
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildRow, LedgerIndex } from '../src/ledger.mjs';
import { taskIdentity } from '../src/queue.mjs';
const root = resolve(import.meta.dirname ?? new URL('..', import.meta.url).pathname, import.meta.dirname ? '..' : '.');
const script = join(root, 'bin/fleet-go');
const temp = mkdtempSync(join(tmpdir(), 'fleet-go-test-'));
// The parent also holds worktrees. Claiming it would block unrelated prune tests.
const fixtureWrites = join(temp, 'fixture-writes');
mkdirSync(fixtureWrites);
const home = join(temp, 'home');
const bin = join(temp, 'bin');
mkdirSync(join(home, '.claude'), { recursive: true });
// 调遣令全部正常的夹具,免得「文件不存在」警告混进被断言的 stderr;调遣令本身的行为见 order-test.mjs。
mkdirSync(join(home, '.agents'), { recursive: true });
writeFileSync(join(home, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
mkdirSync(bin);
const rule = '你是这单的负责人，自己掌握全局';
writeFileSync(join(home, '.claude/CLAUDE.md'), "禁止单纯转发，允许分发子步骤：不能把整个任务原样甩给另一个 agent 后只回'已启动/等结果'就结束当轮；可以拆出边界清晰的子步骤交给更便宜的 agent 做，但你必须自己掌握全局、消化并验证子任务结果，最终给出真正的结论作为你的最终答案");
const calls = join(temp, 'calls.jsonl');
const states = join(temp, 'states.json');
writeFileSync(states, '[]');
writeFileSync(join(bin, 'fleet'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args, pid:process.pid, cwd:process.cwd(), watchLine:process.env.FLEET_LINE})+'\\n');
if(args[0]==='status' && process.env.STATUS_FAIL) { console.error('fleet status: '+process.env.STATUS_FAIL); process.exit(1); }
if(args[0]==='status') { const rows=JSON.parse(fs.readFileSync(process.env.STATES,'utf8')); console.log(JSON.stringify(args.includes('--running')?rows.filter(r=>['running','parked'].includes(r.status)):rows)); }
if(args[0]==='stop') fs.writeFileSync(process.env.STATES,JSON.stringify(JSON.parse(fs.readFileSync(process.env.STATES,'utf8')).map(r=>r.runId===args[1]?{...r,status:'stopped'}:r)));
if(args[0]==='say' && process.env.SAY_FAIL) process.exit(1);
if(args[0]==='code' && process.env.QUEUE_RESULT) {
  (async()=>{
    const {registerQueue,acquireSlot,queueRecord}=await import(${JSON.stringify(new URL('../src/queue.mjs',import.meta.url).href)});
    await registerQueue({runId:'blocker',model:'test-runner'});
    if(!await acquireSlot('blocker')) throw Error('blocker must occupy the only slot');
    await registerQueue({runId:'restarted',name:args[args.indexOf('--name')+1],briefPath:args[1],model:'test-runner'});
    const admitted=await acquireSlot('restarted');
    fs.writeFileSync(process.env.QUEUE_RESULT,JSON.stringify({admitted,row:queueRecord('restarted')}));
    process.exit(7);
  })().catch(e=>{console.error(e);process.exit(1)});
} else if(['code','openai','copy','bulk','grok-cli','haiku','sonnet','opus','fable','judge'].includes(args[0])) {
  if (!args.includes('runtime-retry')) {
    const runs=process.env.AGENT_FLEET_RUNS_DIR || process.env.HOME+'/.agent-fleet/runs';
    fs.mkdirSync(runs,{recursive:true});
    fs.writeFileSync(runs+'/fixture-'+process.pid+'.queue.json',JSON.stringify({briefPath:args[1],createdAt:Date.now()}));
  }
  process.exit(7);
}
`, { mode: 0o755 });
writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nif [ -n "${RESIDUAL:-}" ]; then\n printf "%s\\n" "$RESIDUAL"\n exit 0\nfi\nexit 1\n', { mode: 0o755 });
const env = { ...process.env, FLEET_STRICT: '1', FLEET_DEFAULT_ON: 'local', HOME: home, PATH: bin + ':' + process.env.PATH, CALLS: calls, STATES: states };
const run = (args, extra={}) => spawnSync(script, ['new','lint'].includes(args[0]) ? [...args, '--no-lint'] : args, { encoding:'utf8', env:{...env,...extra}, input:'' });
const history = () => existsSync(calls) ? readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const reset = () => writeFileSync(calls, '');
let checks = 0;
function test(name, fn) { fn(); checks++; console.log('PASS - '+name); }
try {
  test('精简样板指向单一规则文件，--no-ambition 保留为无操作兼容参数', () => {
    for (const to of ['gpt', 'grok', 'gemini']) {
      const r = run(['new', 'ambition-' + to, '--to', to, '--goal', '性能优化', '--dry-run']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /references\/operations\.md/);
      assert.match(r.stderr, /前置四步清单/);
    }
    const r = run(['new', 'mechanical', '--to', 'gpt', '--goal', '机械操作', '--no-ambition', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /--no-ambition 已取消豁免/);
    assert.doesNotMatch(r.stderr, /将执行：[^\n]*--no-ambition/);
  });
  test('status 忽略无 runId 和损坏的本地 JSON',()=> {
    const runs=join(temp,'status-local-runs'); mkdirSync(runs);
    writeFileSync(join(runs,'quota.json'),JSON.stringify({status:'done'}));
    writeFileSync(join(runs,'broken.json'),'{');
    writeFileSync(join(runs,'valid.json'),JSON.stringify({runId:'valid-run',status:'done'}));
    const r=run(['status','--all'],{AGENT_FLEET_RUNS_DIR:runs});
    assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/valid-run/);
    reset();
  });
  let brief;
  test('dry-run 必需元素及顺序、精简样板、无文件或派发', () => {
    const r=run(['new','--to','gpt','one','--goal','独有目标','--dry-run','--write','/tmp/project','--read','/tmp/source']);
    assert.equal(r.status,0,r.stderr); brief=r.stdout;
    let previous=-1;
    for(const text of ['归类：','REPORT:','本地开发授权（`local`）','references/operations.md','## 目标','## 允许范围']) {
      const i=brief.indexOf(text); assert.ok(i>previous,text); previous=i;
    }
    assert.doesNotMatch(brief,/^对象: /m);
    assert.match(r.stderr,/将执行：fleet code .*--name one --report /);
    assert.match(r.stderr,/--wake-on-ask/);
    const closed = run(['new','no-wake','--to','gpt','--goal','关闭提前返回','--dry-run'], { FLEET_NO_WAKE_ON_ASK: '1' });
    assert.equal(closed.status, 0, closed.stderr);
    assert.match(closed.stderr, /将执行：fleet code /);
    assert.doesNotMatch(closed.stderr, /--wake-on-ask/);
    assert.doesNotMatch(brief,/NODE_USE_ENV_PROXY=1/);
    assert.match(r.stderr,/样板字符数.*样板占比/);
    const guide = brief.match(/先读 (\S+operations\.md)/)?.[1];
    assert.ok(guide && existsSync(guide));
    assert.match(readFileSync(guide, 'utf8'), /结论.*完成.*部分完成.*受阻.*需裁定/);
    assert.doesNotMatch(brief,/规则回执/);
    assert.equal(history().length,0);
    assert.ok(!existsSync(join(home,'.agent-fleet/reports')));
    assert.match(brief, /禁转派[，；]/);
    assert.doesNotMatch(brief, /可派子步骤/);
    const orchestrator = run(['new','orchestrator','--to','gpt','--type','orchestrate','--goal','x','--dry-run']);
    assert.equal(orchestrator.status,0,orchestrator.stderr);
    assert.match(orchestrator.stdout,/可派子步骤/);
    assert.doesNotMatch(orchestrator.stdout,/禁转派；/);
  });
  test('Codex 停用报错退出不改派与额度耗尽提示：停用拒派，--override-order 放行，仅额度满时提示不拦截', () => {
    const orderFile=join(temp,'fallback-order.md'), runs=join(temp,'fallback-runs'); mkdirSync(runs);
    const setOrder=(reason, api='正常')=>writeFileSync(orderFile, `| codex | 停用 | 用户另说 | ${reason} |\n| openai-api | ${api} | 用户另说 | |\n`);
    const extra={AGENT_FLEET_ORDER_FILE:orderFile, AGENT_FLEET_RUNS_DIR:runs};
    setOrder('自动：额度用尽');
    let r=run(['new','fallback','--to','gpt','--sol','--fast','--goal','x','--dry-run'],extra);
    assert.equal(r.status,1,r.stderr); assert.match(r.stderr,/调遣令把 codex 设为「停用」/); assert.doesNotMatch(r.stderr,/改派到/);
    setOrder('手动停用'); r=run(['new','manual','--to','gpt','--goal','x','--dry-run'],extra); assert.equal(r.status,1,r.stderr); assert.match(r.stderr,/调遣令把 codex 设为「停用」/);
    r=run(['new','manual-override','--to','gpt','--override-order','测试放行','--goal','x','--dry-run'],extra); assert.equal(r.status,0,r.stderr); assert.match(r.stderr,/将执行：fleet code /);
    writeFileSync(orderFile,'| codex | 正常 | 用户另说 | |\n| openai-api | 正常 | 用户另说 | |\n');
    writeFileSync(join(runs,'codex-quota.json'),JSON.stringify({usedPercent:100,resetsAt:Date.now()/1000+3600}));
    r=run(['new','quota','--to','gpt','--goal','x','--dry-run'],extra); assert.equal(r.status,0,r.stderr); assert.match(r.stderr,/Codex 订阅额度显示已耗尽（等 Codex 额度到 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}）/);
    r=run(['new','review-quota','--to','gpt','--review','--goal','x','--dry-run'],extra); assert.equal(r.status,0,r.stderr); assert.match(r.stderr,/Codex 订阅额度显示已耗尽（等 Codex 额度到 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}）/); reset();
    // 积分开关有效：额度快照满也不再提示耗尽；关掉后恢复提示
    const credits=join(runs,'.codex-credits.json');
    writeFileSync(credits,JSON.stringify({enabled:true,until:new Date(Date.now()+3600e3).toISOString(),reason:'测试'}));
    r=run(['new','credits-quota','--to','gpt','--goal','x','--dry-run'],extra); assert.equal(r.status,0,r.stderr); assert.doesNotMatch(r.stderr,/Codex 订阅额度显示已耗尽/);
    writeFileSync(credits,JSON.stringify({enabled:false}));
    r=run(['new','credits-off','--to','gpt','--goal','x','--dry-run'],extra); assert.equal(r.status,0,r.stderr); assert.match(r.stderr,/Codex 订阅额度显示已耗尽/); reset();
  });
  // 使用输出的 REPORT 路径，避免日期 locale 与时区差异。
  const report = brief.match(/^REPORT: (.+)$/m)[1];
  const path = report.replace(/\.md$/,'.brief.md');
  test('line: explicit > env, missing only warns, local launch and relaunch retain metadata', () => {
    for (const [name, flags, envLine, expected] of [
      ['line-explicit',['--line','main-thread'],'other','main-thread'],
      ['line-env',[],'environment-thread','environment-thread'],
      ['line-missing',[],'',null]
    ]) {
      reset();
      const r=run(['new',name,'--to','gpt','--goal','line test',...flags],{FLEET_LINE:envLine});
      assert.equal(r.status,7,r.stderr); // fixture runner, no real task
      const launch=history().find(x=>x.args[0]==='code');
      assert.equal(launch.watchLine,expected||'');
      assert.equal(JSON.parse(readFileSync(launch.args[1].replace(/\.md$/,'.json'),'utf8')).watchLine,expected);
      if (!expected) assert.match(r.stderr,/未指定 --line \/ FLEET_LINE/);
      else assert.doesNotMatch(r.stderr,/未指定 --line \/ FLEET_LINE/);
    }
    reset();
    const again=run(['relaunch','line-explicit'],{FLEET_LINE:'different'});
    assert.equal(again.status,7,again.stderr);
    assert.equal(history().find(x=>x.args[0]==='code').watchLine,'main-thread');
  });
  test('启动器运行时失败后允许同名重试并记录退出码', () => {
    const args=['new','runtime-retry','--to','gpt','--goal','retry'];
    assert.equal(run(args).status,7);
    const metaPath=join(home,'.agent-fleet/reports',report.split('/').at(-2),'runtime-retry.brief.json');
    assert.equal(JSON.parse(readFileSync(metaPath,'utf8')).launch_exit,7);
    assert.equal(run(args).status,7);
  });
  test('new 前台启动、参数正确、退出码透传', () => {
    const r=run(['new','--to','gpt','one','--goal','独有目标']);
    assert.equal(r.status,7,r.stderr);
    assert.notEqual(history().at(-1).pid,r.pid);
    assert.deepEqual(history().at(-1).args,['code',path,'--name','one','--report',report,'--terra','--codex-default-effort','high','--no-fast','--wake-on-ask']);
    assert.ok(existsSync(path));
    const metadata=JSON.parse(readFileSync(path.replace(/\.md$/,'.json'),'utf8'));
    assert.equal(metadata.tier,'terra');
    assert.equal(metadata.terra,true);
    assert.equal(metadata.fast,false);
    assert.equal(metadata['no-fast'],false);
    assert.deepEqual(metadata.auth,['local']);
    assert.deepEqual(metadata.actions,[]);
  });
  test('项目派单经验在 new 和 relaunch 中按优先级注入', () => {
    const project=join(temp,'lessons-project'), repo=join(project,'nested');
    mkdirSync(join(project,'.rankup/infra'),{recursive:true}); mkdirSync(repo,{recursive:true});
    const primary=join(realpathSync(project),'.rankup/infra/13-dispatch-kit.md'), fallback=join(realpathSync(project),'.rankup/dispatch.md');
    writeFileSync(primary,'经验'); writeFileSync(fallback,'备用');
    const body=join(temp,'lessons-body.md'); writeFileSync(body,`## 入口\n仓库: ${repo}\n`);
    let r=run(['new','lessons','--to','gpt','--action','只读','--body',body,'--no-launch']);
    assert.equal(r.status,0,r.stderr); assert.ok(r.stdout.includes(primary));
    const file=join(path.slice(0,path.lastIndexOf('/')),'lessons.brief.md');
    assert.ok(readFileSync(file,'utf8').includes(`## 已知坑\n项目派单经验：${primary}（派单前先读）`));
    rmSync(primary); r=run(['relaunch','lessons']); assert.equal(r.status,7,r.stderr); assert.ok(r.stdout.includes(fallback));
    const updated=readFileSync(file,'utf8'); assert.ok(updated.includes(fallback)); assert.ok(!updated.includes(primary));
    rmSync(fallback); r=run(['relaunch','lessons']); assert.equal(r.status,7,r.stderr); assert.doesNotMatch(r.stdout,/项目派单经验：/); assert.doesNotMatch(readFileSync(file,'utf8'),/项目派单经验：/);
  });
  test('场景显式选择、自动唯一/歧义、默认值、验收环境和跳过', () => {
    const project = join(temp, 'scene-project');
    const repo = join(project, 'service');
    const folder = join(project, '.rankup/dispatch-scenes');
    mkdirSync(folder, { recursive: true });
    mkdirSync(repo);
    writeFileSync(join(project, '.rankup/dispatch.md'), '通用派单经验');
    const scene = (name, keywords, auth, action, tier) => writeFileSync(join(folder, name + '.md'),
      `---\n${JSON.stringify({ description: name + ' 说明', keywords, auth, action, tier,
        writes: ['<worktree>'], acceptance: ['检查证据'] })}\n---\n${name} 专用入口\n`);
    scene('api', ['api TEST 发布'], 'local-commit,deploy-prod', '部署', 'sol');
    scene('editor', ['编辑器对齐'], 'local-commit', '改代码', 'astra');
    mkdirSync(join(project, '.agent-fleet'));
    writeFileSync(join(project, '.agent-fleet/project.json'), JSON.stringify({
      deployTargets: { 'fixture-prod': { tier: 'prod' } },
    }));
    const file = join(temp, 'scene-body.md');
    const writeBody = extra => writeFileSync(file, `## 入口\n仓库: ${repo}\n可写路径: ${repo}\n\n${extra}`);
    writeBody('## 验收目标\n编辑器对齐');
    const preview = (...args) => run(['new', 'scenes-preview', '--to', 'gpt', '--dry-run', '--body', file, ...args]);
    const listing = run(['scenes', '--project', project]);
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /api\s+api 说明/);
    const missingTarget = preview('--scene', 'api');
    assert.equal(missingTarget.status, 1);
    assert.match(missingTarget.stderr, /deploy-prod 缺少 --deploy-target.*可选 id：fixture-prod。/);
    let r = preview('--scene', 'api', '--deploy-target', 'fixture-prod');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /references\/operations\.md[\s\S]*## 派单场景 · api[\s\S]*检查证据/);
    assert.match(r.stdout, /动作: 部署/);
    assert.match(r.stdout, /发布全流程/);
    assert.match(r.stderr, /模型：terra/);
    assert.doesNotMatch(r.stdout, /项目派单经验：|editor 专用入口/);
    r = preview();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /已自动带场景 editor/);
    assert.match(r.stderr, /模型：terra \/ .*/);
    assert.match(r.stdout, /动作: 改代码/);
    r = preview('--goal', 'API TEST 发布');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /api, editor.*--scene none/);
    r = preview('--scene', 'api,editor', '--auth', 'local', '--action', '只读', '--sol');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /api 专用入口[\s\S]*editor 专用入口/);
    assert.match(r.stdout, /动作: 只读/);
    assert.doesNotMatch(r.stdout, /发布全流程|允许在本地分支提交/);
    assert.match(r.stderr, /模型：sol/);
    r = preview('--scene', 'none');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /项目派单经验：/);
    assert.doesNotMatch(r.stdout, /派单场景 ·/);
    writeFileSync(file, `## 入口\n仓库: ${repo}\n可写路径: ${repo}、${project}\n`);
    r = preview('--scene', 'editor');
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /^对象: /m);
    assert.ok(r.stdout.includes(repo) && r.stdout.includes(project));
    // 已删除 example-product 硬编码项目规则回退，仅 project.json briefGates 生效。
    writeBody('');
    writeFileSync(join(project, 'AGENTS.md'), '# example-project / example-product 项目规则\n');
    r = preview('--scene', 'editor');
    assert.equal(r.status, 0, r.stderr);
    // 收尾项 3：readonly-review 按 --review / --auth 判断，编码单正文出现「复核」字样不自动挂 readonly-review
    const rvProject = join(temp, 'review-scene-project');
    mkdirSync(join(rvProject, '.agent-fleet/scenes'), { recursive: true });
    writeFileSync(join(rvProject, '.agent-fleet/scenes/readonly-review.md'), '---\n' + JSON.stringify({
      description: '只读复核', keywords: ['只读复核', 'diff 复核', '独立复核'], auth: 'review,readonly-web', action: '只读', acceptance: ['逐条列必修']
    }) + '\n---\n只读审 diff。');
    const rvBody = join(temp, 'rv-body.md');
    writeFileSync(rvBody, `## 入口\n仓库: ${rvProject}\n可写路径: ${rvProject}\n## 目标\n按上次独立复核与 diff 复核意见修 bug\n`);
    r = run(['new', 'code-mentions-review', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码 / 本地提交', '--body', rvBody, '--project', rvProject, '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /派单场景 · readonly-review/, '非复核单正文含复核字样不得自动挂 readonly-review');
    r = run(['new', 'real-review', '--to', 'gpt', '--review', '--goal', '核对改动', '--body', rvBody, '--project', rvProject, '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /派单场景 · readonly-review/, '带 --review 时自动挂 readonly-review');
    r = run(['new', 'auth-review', '--to', 'gemini', '--auth', 'review', '--action', '只读', '--goal', '核对改动', '--body', rvBody, '--project', rvProject, '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /派单场景 · readonly-review/, '带 --auth review 时自动挂 readonly-review');
    // 收尾项 1：显式传 --pitfalls 时给出精简不再渲染提示
    r = run(['new', 'pitfalls-hint', '--to', 'gpt', '--pitfalls', 'node-proxy', '--body', rvBody, '--project', rvProject, '--scene', 'none', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /--pitfalls 块已精简不再渲染/);
  });
  test('上下文映射和显式 skill 注入指针并拒绝无效路径', () => {
    const project = join(temp, 'mapped-project'), layer = join(project, '.agent-fleet');
    mkdirSync(layer, { recursive: true });
    mkdirSync(join(home, '.agents/skills/example'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/example/SKILL.md'), 'skill body');
    writeFileSync(join(project, 'README.md'), 'document body');
    writeFileSync(join(layer, 'context-map.json'), JSON.stringify({skills:['example'], documents:['README.md']}));
    const body = join(temp, 'mapped-body.md');
    writeFileSync(body, `## 入口\n仓库: ${project}\n可写路径: ${project}\n`);
    const args = ['new', 'mapped', '--to', 'gpt', '--body', body, '--project', project, '--scene', 'none', '--skill', 'example', '--dry-run'];
    let result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(join(home, '.agents/skills/example/SKILL.md')));
    assert.ok(result.stdout.includes(join(project, 'README.md')));
    assert.doesNotMatch(result.stdout, /skill body|document body/);
    result = run([...args, '--skill', '../bad']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Skill 名称无效/);
    // 验证全局 context-map.json 规则与 deploy-prod 自动合并 local/local-commit
    mkdirSync(join(home, '.agent-fleet'), { recursive: true });
    mkdirSync(join(home, '.agents/skills/macmini'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/macmini/SKILL.md'), 'macmini skill');
    writeFileSync(join(home, '.agent-fleet/context-map.json'), JSON.stringify({ rules: [{ match: 'mapped-project', skills: ['macmini'], documents: [] }] }));
    result = run(['new', 'mapped-global', '--to', 'gpt', '--auth', 'local,local-commit,deploy-prod', '--deploy-target', 'fixture-prod', '--body', body, '--project', project, '--scene', 'none', '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(join(home, '.agents/skills/macmini/SKILL.md')), '全局 context-map 生效');
    assert.match(result.stdout, /发布全流程授权（`deploy-prod`/, 'deploy-prod 授权块存在');
    assert.doesNotMatch(result.stdout, /本地开发授权（`local/, 'deploy-prod 自动合并冗余 local/local-commit');
  });
  test('context、项目总则、声明闸门、新旧场景、doctor 与两代报告', () => {
    const project = join(temp, 'layers-project');
    const layer = join(project, '.agent-fleet');
    const old = join(project, '.rankup/dispatch-scenes');
    mkdirSync(old, { recursive: true });
    mkdirSync(join(layer, 'scenes'), { recursive: true });
    const scene = (dir, name, description) => writeFileSync(join(dir, name + '.md'),
      '---\n' + JSON.stringify({ description, keywords: [], acceptance: [] }) + '\n---\n内容\n');
    scene(old, 'old-scene', '旧目录条目');
    scene(old, 'new-scene', '已被覆盖');
    scene(join(layer, 'scenes'), 'new-scene', '新目录条目');
    for (let i = 0; i < 19; i++) scene(join(layer, 'scenes'), 'extra-' + i, '场景');
    const global = join(home, '.agent-fleet');
    mkdirSync(global, { recursive: true });
    writeFileSync(join(global, 'README.md'), '全局规则夹具');
    const reportMarker = '项目规则夹具';
    writeFileSync(join(layer, 'README.md'), [reportMarker, ...Array(59).fill('普通文字'), '截断标记'].join('\n'));
    writeFileSync(join(layer, 'project.json'), JSON.stringify({ briefGates: [
      { when: { action: '改代码' }, section: '现场', fields: ['入口.地址'], hint: '填写真实入口' }
    ] }));
    const r = run(['context', '--project', join(layer, 'scenes')]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /调遣令[\s\S]*全局规则夹具[\s\S]*项目规则夹具[\s\S]*新目录条目[\s\S]*旧目录条目[\s\S]*优先级/);
    assert.doesNotMatch(r.stdout, /已被覆盖|截断标记/);
    assert.match(r.stderr, /迁到/);
    const body = join(temp, 'layers-body.md');
    const newArgs = ['new', 'layers-report', '--to', 'gpt', '--body', body, '--scene', 'new-scene', '--action', '改代码'];
    writeFileSync(body, `## 入口\n仓库: ${project}\n可写路径: ${layer}\n## 现场\n入口X地址: 无效`);
    let out = run([...newArgs, '--dry-run']);
    assert.equal(out.status, 0, out.stderr);
    writeFileSync(body, `## 入口\n仓库: ${project}\n可写路径: ${layer}\n## 现场\n- 入口.地址: 夹具`);
    out = run([...newArgs, '--no-launch']);
    assert.equal(out.status, 0, out.stderr);
    const brief = out.stdout.match(/已生成：(.+)/)[1];
    const meta = JSON.parse(readFileSync(brief.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(meta.scenes, ['new-scene']);
    assert.ok(readFileSync(brief, 'utf8').includes(join(layer, 'README.md')));
    assert.doesNotMatch(readFileSync(brief, 'utf8'), /项目规则夹具/);
    assert.doesNotMatch(readFileSync(brief, 'utf8'), /截断标记/);
    writeFileSync(meta.report, '新报告\n第二行\n');
    assert.equal(run(['read', 'layers-report', '--head', '1']).stdout, '新报告\n');
    const oldReport = join(home, '.agent-reports/2001-02-03');
    mkdirSync(oldReport, { recursive: true });
    writeFileSync(join(oldReport, 'legacy.brief.md'), '旧 brief');
    writeFileSync(join(oldReport, 'legacy.brief.json'), JSON.stringify({ to: 'gpt', report: join(oldReport, 'legacy.md') }));
    writeFileSync(join(oldReport, 'legacy.md'), '旧报告');
    assert.equal(run(['read', 'legacy']).stdout, '旧报告');
    const envFile = join(layer, '.env');
    const git = (...args) => spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0);
    writeFileSync(envFile, 'FIXTURE=1');
    const secret = 'sk-' + 'x'.repeat(24);
    writeFileSync(join(global, 'lessons.md'), [
      '- 用户 10-12 说过', '- 10-13', '- 10-14', '- 这条派单规则一律在进入任务时执行',
      '- 这条派单规则一律在进入任务前执行', '“' + '原话'.repeat(25) + '”', secret,
    ].join('\n'));
    const ago = new Date(Date.now() - 91 * 86400 * 1000);
    for (const file of [join(old, 'old-scene.md'), join(layer, 'scenes/new-scene.md')]) utimesSync(file, ago, ago);
    writeFileSync(join(global, 'ledger.jsonl'), JSON.stringify({ project, scenes: ['new-scene'], startedAt: new Date().toISOString() }));
    writeFileSync(join(global, 'dispatch-order.md'), '| codex | 停用 | 2000-01-01 | fixture |\n');
    const doctorEnv = { AGENT_FLEET_LEDGER: join(global, 'ledger.jsonl'), FLEET_MINI_BIN: '/missing/fleet', FLEET_MINI_MM: '/missing/mm' };
    const doctor = run(['doctor', '--project', project], doctorEnv);
    assert.equal(doctor.status, 0, doctor.stderr);
    for (const message of ['疑似原话', '日期密度', '超过 60 行', '近似重复', '补充「适用」',
      '超过 20 个', '候选删除场景 old-scene', '过期调遣令', '未被 Git 忽略', '疑似密钥', 'Skill agent-fleet']) {
      assert.ok(doctor.stdout.includes(message), message);
    }
    assert.ok(!doctor.stdout.includes(secret) && !doctor.stderr.includes(secret));
    assert.doesNotMatch(doctor.stdout, /候选删除场景 new-scene/);
    writeFileSync(join(project, '.gitignore'), '/.agent-fleet/.env\n');
    assert.doesNotMatch(run(['doctor', '--project', project], doctorEnv).stdout, /未被 Git 忽略/);
  });
  test('已移除多仓聚合根预检拦截，入口与 --write 均可直接放行', () => {
    const workspace = join(temp, 'aggregate-workspace');
    const repo = join(workspace, 'aggregate-repo');
    const service = join(workspace, 'service');
    const docs = join(repo, 'docs');
    mkdirSync(docs, { recursive: true });
    mkdirSync(service);
    const body = join(temp, 'scope-body.md');
    const preview = (path, ...extra) => {
      writeFileSync(body, `## 入口\n仓库: ${repo}\n可写路径: ${path}\n`);
      return run(['new', 'scope-preview', '--to', 'gpt', '--sol', '--action', '改代码', '--dry-run', '--body', body, ...extra]);
    };
    assert.equal(preview(repo).status, 0);
    assert.equal(preview(docs, '--write', workspace).status, 0);
    assert.equal(preview(docs, '--read', workspace).status, 0);
    assert.equal(preview(service).status, 0);
  });
  test('只读授权和动作身份写入元信息，重派可沿用', () => {
    writeFileSync(join(temp,'read-entry.md'), '## 入口\n仓库: /tmp\n');
    const r=run(['new','prodwatch-read','--to','gpt','--auth','review','--action','只读','--goal','readonly','--body',join(temp,'read-entry.md'),'--no-launch']);
    assert.equal(r.status,0,r.stderr);
    const dir=path.slice(0,path.lastIndexOf('/'));
    const meta=JSON.parse(readFileSync(join(dir,'prodwatch-read.brief.json'),'utf8'));
    assert.deepEqual(meta.auth,['review']);assert.deepEqual(meta.actions,['只读']);
  });
  test('只读任务 amend --restart 改写后同步最新动作，满槽不再免槽', () => {
    const body=join(temp,'amend-entry.md');
    writeFileSync(body,`## 入口\n仓库: ${temp}\n可写路径: ${temp}/project`);
    const created=run(['new','prodwatch-amend','--to','gpt','--auth','local,review','--action','只读','--goal','amend queue regression','--body',body,'--no-launch']);
    assert.equal(created.status,0,created.stderr);
    const briefPath=join(path.slice(0,path.lastIndexOf('/')),'prodwatch-amend.brief.md');
    const queueEnv={AGENT_FLEET_RUNS_DIR:join(temp,'amend-runs'),FLEET_SLOT_CAPACITY:'1',QUEUE_RESULT:join(temp,'admission.json')};
    let result=run(['relaunch','prodwatch-amend'],queueEnv);
    assert.equal(result.status,7,result.stderr);
    assert.equal(JSON.parse(readFileSync(queueEnv.QUEUE_RESULT,'utf8')).admitted,true,'original readonly bypasses full slot');
    writeFileSync(states,JSON.stringify([{runId:'fake-reader',name:'prodwatch-amend',briefPath,status:'running'}]));
    reset();
    result=run(['amend','prodwatch-amend','动作: 改代码\n现在执行写代码任务','--restart'],queueEnv);
    assert.equal(result.status,7,result.stderr);
    assert.deepEqual(history().map(c=>c.args[0]),['status','stop','status','status','code']);
    assert.deepEqual(JSON.parse(readFileSync(briefPath.replace(/\.md$/,'.json'),'utf8')).actions,['改代码']);
    const admission=JSON.parse(readFileSync(queueEnv.QUEUE_RESULT,'utf8'));
    assert.equal(admission.admitted,false,'writing restart must wait for coding slot');
    assert.equal(admission.row.readonly,false);assert.equal(admission.row.state,'queued');
    for (const [message, readonly] of [
      ['动作: 只读\n现在只做复核', true],
      ['动作: 改代码\n现在执行写代码任务', false],
    ]) {
      writeFileSync(states,JSON.stringify([{runId:'fake-restarted',name:'prodwatch-amend',briefPath,status:'running'}]));
      const restarted=run(['amend','prodwatch-amend',message,'--restart'],queueEnv);
      assert.equal(restarted.status,7,restarted.stderr);
      assert.deepEqual(JSON.parse(readFileSync(briefPath.replace(/\.md$/,'.json'),'utf8')).actions,[readonly?'只读':'改代码']);
      const next=JSON.parse(readFileSync(queueEnv.QUEUE_RESULT,'utf8'));
      assert.equal(next.admitted,readonly,'repeated historical write must wait for coding slot');
      assert.equal(next.row.readonly,readonly);
      assert.equal(next.row.state,readonly?'running':'queued');
    }
    { const amended=readFileSync(briefPath,'utf8'); assert.equal((amended.match(/## 当前有效口径（/g)||[]).length,1,'续做口径只有一节'); assert.doesNotMatch(amended,/较早补充|## 最新补充/,'旧口径不留在正文'); }
    writeFileSync(states,'[]');
    const metadata=JSON.parse(readFileSync(briefPath.replace(/\.md$/,'.json'),'utf8'));
    metadata.actions=['只读'];writeFileSync(briefPath.replace(/\.md$/,'.json'),JSON.stringify(metadata));
    assert.equal(run(['amend','prodwatch-amend','动作: 改代码\n现在执行写代码任务']).status,0);
    assert.deepEqual(JSON.parse(readFileSync(briefPath.replace(/\.md$/,'.json'),'utf8')).actions,['改代码']);
  });
  const original=readFileSync(path,'utf8');
  test('同名拒绝覆盖', () => {
    const r=run(['new','--to','gpt','one','--goal','覆盖']); assert.equal(r.status,1); assert.match(r.stderr,/amend/); assert.equal(readFileSync(path,'utf8'),original);
    assert.match(r.stderr,/fleet-go relaunch one\n/); assert.match(r.stderr,/one-2/);
  });
  test('amend 用单节「当前有效口径」覆盖旧口径、历史归档、不重复、不吞后面的正文', () => {
    for(const message of ['第一处要求','第二处要求','第二处要求']) assert.equal(run(['amend','one',message]).status,0);
    const revised=readFileSync(path,'utf8');
    const historyFile = path.replace(/\.brief\.md$/, '.brief.history.md');
    assert.ok(existsSync(historyFile), 'amend 生成 history 归档');
    assert.match(readFileSync(historyFile,'utf8'), /第一处要求/);
    assert.match(revised,/## 当前有效口径（[^\n]+）\n第二处要求\n\n（本节是最新的业务口径[^\n]+不扩大授权块，不解除安全边界、生产闸门和已经作出的拒绝[^\n]+\.brief\.history\.md）\n/);
    assert.doesNotMatch(revised, /冲突时以本节为准/, '修订口径不能声称压过授权');
    assert.doesNotMatch(revised,/第一处要求/,'被覆盖的旧口径只在归档里');
    assert.equal((revised.match(/## 当前有效口径（/g)||[]).length, 1);
    assert.equal(revised.replace(/\n## 当前有效口径（[^\n]+）\n[\s\S]*?\.brief\.history\.md）\n\n/,''),original,'覆盖只换口径节，其余正文一字不动');
    assert.equal(run(['lint',path]).status,0);
  });
  const state=()=>writeFileSync(states,JSON.stringify([{runId:'fake-run',name:'one',briefPath:path,status:'running',duration:'3m',launchDetached:true}]));
  test('say 发送给运行 run、不 stop 或重派', () => {
    writeFileSync(states,JSON.stringify([{runId:'fake-run',name:'one',status:'parked'}]));
    reset(); assert.equal(run(['amend','one','插话','--say']).status,0);
    assert.deepEqual(history().map(c=>c.args[0]),['status','say']);
    assert.deepEqual(history().at(-1).args,['say','fake-run','插话']);
  });
  test('say 不支持时保留修订、不杀不重派', () => {
    state(); reset(); const r=run(['amend','one','Codex插话','--say'],{SAY_FAIL:'1'});
    assert.equal(r.status,1); assert.match(r.stderr,/未 stop、未重派/); assert.match(readFileSync(path,'utf8'),/Codex插话/);
    assert.deepEqual(history().map(c=>c.args[0]),['status','say']);
  });
  test('parked restart 先停再核验，不并发重派', () => {
    writeFileSync(states, JSON.stringify([{runId:'parked-one',name:'one',briefPath:path,status:'parked'}]));
    reset();
    const r=run(['amend','one','挂起重启','--restart']);
    assert.equal(r.status,7,r.stderr);
    assert.deepEqual(history().map(c=>c.args[0]),['status','stop','status','status','code']);
    assert.equal(history()[1].args[1],'parked-one');
  });
  test('restart 先 stop、核验退出、再执行', () => {
    state(); reset(); const r=run(['amend','one','重启','--restart']); assert.equal(r.status,7,r.stderr);
    assert.deepEqual(history().map(c=>c.args[0]),['status','stop','status','status','code']);
  });
  test('relaunch 默认续同任务最近一棒，显式新开或换执行者仍可用', () => {
    const taskId = JSON.parse(readFileSync(path.replace(/\.md$/, '.json'))).task_id;
    const record = {name:'one',briefPath:path,status:'failed',taskId,sessionId:'s1'};
    writeFileSync(states, JSON.stringify([
      {...record,runId:'old',startedAt:'1'}, {...record,runId:'latest-match',startedAt:'2'},
      {...record,runId:'foreign',taskId:'other',startedAt:'3'},
    ]));
    reset();
    const r=run(['relaunch','one','--no-wait']);
    assert.equal(r.status,0,r.stderr);
    const args=history().at(-1).args;
    assert.deepEqual(args.slice(0,2),['resume','latest-match']);
    assert.ok(args.includes('--no-wait') && !args.includes('--wake-on-ask'));
    assert.equal(run(['relaunch','one','--new-session']).status,7);
    assert.equal(history().at(-1).args[0],'code');
    assert.equal(run(['relaunch','one','--to','gpt']).status,7);
    assert.equal(history().at(-1).args[0],'code');
    writeFileSync(states,'[]');
  });
  test('relaunch 旧任务只按 brief 精确匹配，归档后仍按原 runId 续跑', () => {
    const root=join(temp,'archive-fixture');
    const archive=join(root,'runs-archive-old');
    mkdirSync(archive,{recursive:true});
    const row={runId:'archived',detach:true,name:'one',briefPath:path,status:'failed'};
    writeFileSync(join(archive,'archived.json'), JSON.stringify(row));
    writeFileSync(states,JSON.stringify([{...row,runId:'unrelated',briefPath:'/other/one.brief.md'}]));
    const r=run(['relaunch','one'],{AGENT_FLEET_RUNS_DIR:join(root,'runs')});
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(history().at(-1).args.slice(0,2),['resume','archived']);
    assert.ok(history().at(-1).args.includes('--wake-on-ask'));
    writeFileSync(states,'[]');
  });
  test('ambiguous dead park requires explicit --new-session', () => {
    writeFileSync(states,JSON.stringify([{runId:'dead-park',name:'one',status:'abnormal'}]));
    const isolatedRuns=join(temp,'park-runs'); mkdirSync(isolatedRuns);
    writeFileSync(join(isolatedRuns,'dead-park.yield'),JSON.stringify({type:'park',until:'reply'}));
    reset();
    const ambiguous=run(['relaunch','one','--keep-brief'],{AGENT_FLEET_RUNS_DIR:isolatedRuns});
    assert.equal(ambiguous.status,1);
    assert.match(ambiguous.stderr,/--new-session/);
    const result=run(['relaunch','one','--keep-brief','--new-session'],{AGENT_FLEET_RUNS_DIR:isolatedRuns});
    assert.equal(result.status,7,result.stderr);
    assert.equal(history().at(-1).args[0],'code');
    writeFileSync(states,'[]');
  });
  test('修订路径不参与必需路径，重派前置失败恢复文件', () => {
    writeFileSync(states,'[]');
    const missing='/tmp/'+'not-on-mini.git';
    const r=run(['amend','one','远端机器路径 '+missing,'--say']);
    assert.equal(r.status,7,r.stderr);
    const jsonPath=path.replace(/\.md$/,'.json');
    assert(!JSON.parse(readFileSync(jsonPath,'utf8')).paths.includes(missing));
    const python=`import importlib.util,sys
from unittest.mock import patch
sys.path.insert(0, __import__('os').path.dirname(sys.argv[1]))
spec=importlib.util.spec_from_file_location('fg',sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a=m.build_parser().parse_args(['amend',sys.argv[2],'远端 /tmp/not-on-mini.git','--say','--on','mini'])
def dry_preflight(meta, paths):
 assert '/tmp/not-on-mini.git' not in paths
 return None
with patch.object(m,'running',return_value=[]), patch.object(m.mini,'find',return_value=None), patch.object(m.mini,'available',return_value=True), patch.object(m,'checked'), patch.object(m.mini,'preflight',side_effect=dry_preflight), patch.object(m.mini,'launch',return_value=0):
 try: m.amend(a)
 except SystemExit as e: assert e.code == 0
before=[__import__('pathlib').Path(sys.argv[2]).read_bytes(), __import__('pathlib').Path(sys.argv[2]).with_suffix('.json').read_bytes()]
a=m.build_parser().parse_args(['amend',sys.argv[2],'校验失败','--say','--on','mini'])
with patch.object(m,'running',return_value=[]), patch.object(m.mini,'find',return_value=None), patch.object(m.mini,'available',return_value=True), patch.object(m,'checked'), patch.object(m.mini,'preflight',return_value='Mini 缺少路径'):
 try: m.amend(a)
 except ValueError as e: assert 'Mini 缺少路径' in str(e)
 else: raise AssertionError('expected failure')
assert before == [__import__('pathlib').Path(sys.argv[2]).read_bytes(), __import__('pathlib').Path(sys.argv[2]).with_suffix('.json').read_bytes()]
`;
    const failed=rawSpawnSync('python3',['-c',python,join(root,'src/fleet-go.py'),path],{encoding:'utf8',env});
    assert.equal(failed.status,0,failed.stderr);
  });
  test('Mini 本机显式指定 --on mini 给出正确提示', () => {
    const python=`import importlib.util,sys
from unittest.mock import patch
sys.path.insert(0, __import__('os').path.dirname(sys.argv[1]))
spec=importlib.util.spec_from_file_location('fg',sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with patch.dict(m.mini.os.environ, {'FLEET_MINI_HOSTNAME':'remote-host'}), patch.object(m.mini.socket,'gethostname',return_value='remote-host.local'), patch.object(sys,'argv',['fleet-go','amend','one','--say','x','--on','mini']):
 try: m.main()
 except ValueError as e: assert '已在 Mini 上' in str(e) and '--on local' in str(e)
 else: raise AssertionError('expected failure')
`;
    const r=rawSpawnSync('python3',['-c',python,join(root,'src/fleet-go.py')],{encoding:'utf8',env});
    assert.equal(r.status,0,r.stderr);
  });
  test('没有运行 run 时 --say 直接按修订后 brief relaunch', () => {
    writeFileSync(states,'[]'); reset(); const r=run(['amend','one','离线修订','--say']); assert.equal(r.status,7,r.stderr); assert.match(r.stdout,/直接 relaunch/);
    assert.ok(history().some(c=>c.args[0]==='code'));
  });
  test('--restart 找不到运行 run 仍清楚提示', () => {
    writeFileSync(states,'[]'); const r=run(['amend','one','离线重启','--restart']); assert.equal(r.status,1); assert.match(r.stderr,/找不到唯一运行/);
  });
  test('lint 自动补全归类/REPORT，密钥字面量脱敏不拦截且不回显', () => {
    const bad=join(temp,'bad.md'); writeFileSync(bad,'没有必需项');
    let r=spawnSync(script,['lint',bad,'--on','local'],{encoding:'utf8',env}); assert.equal(r.status,0,r.stderr);
    assert.match(readFileSync(bad,'utf8'),/^归类：.*理由：.*\nREPORT: \//);
    assert.equal(run(['lint',path]).status,0);
    for(const secret of ['sk-'+'x'.repeat(24),'Bearer '+'x'.repeat(24)]) {
      writeFileSync(bad,original+'\n'+secret); r=run(['lint',bad]); assert.equal(r.status,0,secret);
      assert.match(r.stderr,/已自动替换为 \[REDACTED\]/);
      assert.ok(!r.stderr.includes(secret) && !readFileSync(bad,'utf8').includes(secret));
      assert.ok(readFileSync(bad,'utf8').includes('[REDACTED]'));
    }
  });
  test('local-commit+deploy-prod 合派时推送与合入已授权', () => {
    const r=run(['new','commit-deploy','--to','gpt','--auth','local-commit,deploy-prod','--deploy-target','fixture-prod','--goal','修复并上线','--dry-run']);
    assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/推分支开 PR/); assert.doesNotMatch(r.stdout,/本地开发授权/);
  });
  test('deliverables 可重复并写入验收段', () => {
    const r = run(['new', 'deliverables', '--to', 'gpt', '--goal', '测试', '--deliverables', '报告：report.md（上限 4 KB）', '--deliverables', '代码：src/a.mjs（上限 100 行）', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## 验收与报告\n产物清单：\n- 报告：report.md（上限 4 KB）\n- 代码：src\/a.mjs（上限 100 行）/);
  });
  test('local-commit 授权与禁止、验收一致，可叠加且不改变 local 默认行为', () => {
    for (const auth of ['local-commit','local-commit,readonly-web','local,local-commit','local-commit,paid']) {
      const r=run(['new','commit-check','--to','gpt','--auth',auth,'--budget','$1，失败不重试','--goal','修复卡片并本地提交','--dry-run']);
      assert.equal(r.status,0,r.stderr);
      assert.match(r.stdout,/可在授权分支本地提交并报告哈希/);
      assert.match(r.stdout,/推送、合入环境分支、部署、线上写入和付费须另有授权/);
      assert.doesNotMatch(r.stdout,/不做 git 写操作|不含 git 提交|无提交/);
      if (auth.includes('readonly-web')) assert.match(r.stdout,/只读授权（`readonly-web`）/);
      if (auth.includes('paid')) assert.match(r.stdout,/付费验证授权（`paid`）/);
    }
    const local=run(['new','local-check','--to','gpt','--goal','修复卡片','--dry-run']);
    assert.equal(local.status,0,local.stderr);
    assert.match(local.stdout,/本单不做 git 提交、推送、部署、线上写入/);
  });
  test('lint 补全格式并将参数错误的预览拒绝记账', () => {
    const file=join(temp,'normalize.md');
    writeFileSync(file, original.replace(/^归类：[^\n]*\n/m,'').replace(/^REPORT: [^\n]*\n/m,''));
    let r=spawnSync(script,['lint',file,'--on','local'],{encoding:'utf8',env});
    assert.equal(r.status,0,r.stderr);
    assert.match(readFileSync(file,'utf8'),/^归类：.*理由：.*\nREPORT: \//);
    const ledger=join(temp,'preview-rejects.jsonl');
    r=run(['new','preview-reject','--to','gpt','--goal','检查','--auth','bogus','--dry-run'],{AGENT_FLEET_GATE_REJECTS:ledger});
    assert.equal(r.status,1); assert.equal(JSON.parse(readFileSync(ledger,'utf8').trim()).preview,true);
    r=run(['new','invalid name','--to','gpt','--goal','检查','--dry-run'],{AGENT_FLEET_GATE_REJECTS:ledger});
    assert.equal(r.status,1); assert.equal(JSON.parse(readFileSync(ledger,'utf8').trim().split('\n').at(-1)).preview,true);
    r=run(['new','arg-error','--to','gpt','--bogus','--dry-run'],{AGENT_FLEET_GATE_REJECTS:ledger});
    assert.notEqual(r.status,0); assert.equal(JSON.parse(readFileSync(ledger,'utf8').trim().split('\n').at(-1)).preview,true);
  });
  test('无仓库只读实际在空目录启动', () => {
    reset();
    const r=run(['new','no-repo-read','--to','gpt','--goal','联网调研','--action','只读']);
    assert.equal(r.status,7,r.stderr);
    const call=history().find(c=>c.args[0]==='code');
    assert.ok(call && call.cwd.includes('fleet-readonly-')); assert.ok(existsSync(call.cwd));
  });
  test('动作规范化、入口与授权：无 brief 预检拦截，密钥自动脱敏', () => {
    const strict = (action, body, opts=[]) => spawnSync(script,['new','strict','--to','gpt','--on','local','--goal','检查任务' ,'--dry-run',...(action ? ['--action',action] : []),...opts],{encoding:'utf8',env,input:body});
    const entry = '## 入口\n仓库：/tmp\n可写路径：/tmp/example\n';
    const readEntry = '## 入口\n仓库：/tmp\n';
    let r = strict('只读',readEntry); assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/动作: 只读/);
    assert.equal(strict('改代码',entry).status,0);
    for (const sep of ['/', '、', ',', '，', ';', '；', ' ', '和']) {
      const r = strict('只读' + sep + '改代码', entry);
      assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /动作: 只读 \/ 改代码/);
    }
    let noRepo = strict('只读', ''); assert.equal(noRepo.status, 0, noRepo.stderr); assert.match(noRepo.stderr, /空的临时工作目录/);
    // 缺仓库、相对路径、自然语言动作等仍放行；缺写入范围的改代码单与缺授权组合由门禁拦截。
    for (const [action, body, opts] of [
      ['只读、错字', entry, []],
      ['未知动作', entry, []],
      ['只读', '## 入口\n仓库：relative', []],
      ['只读', '## 入口\n仓库：/no-such-fake-repository', []],
      ['改代码', entry, ['--auth', 'review']],
      ['付费', entry, []],
      ['', '', []],
    ]) {
      r = strict(action, body, opts);
      assert.equal(r.status, 0, action + ': ' + r.stderr);
      assert.doesNotMatch(r.stderr, /brief 体检|入口仓库|入口没写分支|正文未写分支|缺少动作行|动作行缺少授权/);
    }
    for (const [action, body, opts, pat] of [
      ['推送 / 部署', entry, ['--auth', 'local'], /部署需/],
      ['发布', entry, ['--auth', 'local-commit'], /部署需/],
      ['上线', entry, ['--auth', 'local-commit'], /部署需/],
    ]) {
      r = strict(action, body, opts);
      assert.equal(r.status, 1, action + ' 应被拦截，实际: ' + r.stderr);
      assert.match(r.stderr, pat);
    }
    for (const body of ['', readEntry]) {
      r = rawSpawnSync(script, ['new', 'strict-noscope', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--workspace', 'local', '--goal', '检查任务', '--dry-run', '--action', '改代码'], { encoding: 'utf8', env, input: body });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /改代码单未写能改哪里/);
    }
    r = strict('只读', '## 入口\n仓库：/tmp\n自己找 token=abcdefghijklmnopqrstuv');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /已自动替换为 \[REDACTED\]/);
    assert.doesNotMatch(r.stdout + r.stderr, /abcdefghijklmnopqrstuv/);
    assert.match(r.stdout, /token=\[REDACTED\]/);
  });
  test('同名任务防冲突与自动重命名，非拦截行为保持一致', () => {
    const entry = `## 入口\n仓库: ${temp}\n可写路径: ${temp}\n`;
    const preview = (name, action, body = entry, strict = false, extra = []) =>
      spawnSync(script, ['new', name, '--to', 'gpt', '--goal', '整理代码', '--dry-run', '--action', action, ...extra],
        {encoding:'utf8', env:{...env,FLEET_STRICT:strict ? '1' : ''}, input:body});
    for (const [name, action] of [['write-lite','改代码'], ['free-action','修正类型']]) {
      const r = preview(name, action);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /可写路径:/);
      assert.equal(preview(name, action, entry, true).status, 0);
    }
    const prior = 'prior-lite';
    assert.equal(run(['new',prior,'--to','gpt','--goal','旧任务','--action','只读','--no-launch']).status,0);
    writeFileSync(states, JSON.stringify([{name:prior,status:'done'}]));
    const reused = preview(prior,'改代码');
    assert.equal(reused.status,0,reused.stderr);
    assert.match(reused.stderr, /本次改用 prior-lite-2/);
    writeFileSync(states, JSON.stringify([{name:prior,status:'running'}]));
    reset();
    assert.match(preview(prior,'改代码').stderr, /同名任务仍未结束/);
    const statusCalls = history().filter(c => c.args[0] === 'status');
    assert.ok(statusCalls.length > 0 && statusCalls.every(c => c.args[c.args.indexOf('--name') + 1] === prior), '判同名只查该任务名，不取全量状态');
    const refused = spawnSync(script, ['new', prior, '--to', 'gpt', '--goal', '整理代码', '--dry-run', '--action', '改代码'], {encoding:'utf8', env:{...env, FLEET_STRICT:'', STATUS_FAIL:'扫描 runs 超过 60 秒未完成；可用 FLEET_STATUS_TIMEOUT_SECONDS 调大'}, input:entry});
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /fleet status 失败.*FLEET_STATUS_TIMEOUT_SECONDS/s, '失败原因带出超时说明');
    writeFileSync(states, '[]');

    const fake = 'abcdefghijklmnopqrstuv';
    const secret = preview('secret-lite','修正类型',entry + 'token=' + fake);
    assert.equal(secret.status,0,secret.stderr);
    assert.doesNotMatch(secret.stdout+secret.stderr, new RegExp(fake));
    assert.match(secret.stdout, /token=\[REDACTED\]/);
  });
  test('只读 TEST 项目场景和项目规则中的授权说明静默通过', () => {
    const project = join(temp, 'readonly-project');
    const layer = join(project, '.agent-fleet');
    mkdirSync(join(layer, 'scenes'), {recursive:true});
    writeFileSync(join(layer, 'README.md'), '生产部署需授权，付费验证需授权。');
    writeFileSync(join(layer, 'scenes', 'test-ui.md'), '---\n' + JSON.stringify({description:'TEST 验收', keywords:['TEST'], acceptance:[]}) + '\n---\n只读截图；付费验证需授权。\n');
    const body = `## 入口\n仓库: ${project}\n`;
    const args = ['new','readonly-scene','--to','gpt','--review','--auth','review','--action','只读验收 / 截图','--goal','TEST 验收对话页实色 header','--project',project,'--dry-run'];
    const r = spawnSync(script,args,{encoding:'utf8',env:{...env,FLEET_STRICT:''},input:body});
    assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout,/派单场景 · test-ui/);
    assert.match(r.stdout,/## 开工前先看/);
    assert.doesNotMatch(r.stderr,/命中/);
  });
  test('amend say 不拦截敏感词或动作调整', () => {
    const name='amend-sensitive';
    assert.equal(run(['new',name,'--to','gpt','--goal','修复','--action','只读','--no-launch'],{FLEET_STRICT:''}).status,0);
    const file=join(path.slice(0,path.lastIndexOf('/')),name+'.brief.md');
    writeFileSync(file,readFileSync(file,'utf8')+'\n## 旧内容\n删除测试数据\n');
    writeFileSync(states, JSON.stringify([{name,status:'running',runId:'amend-sensitive-run'}]));
    const r=run(['amend',name,'只描述缺陷','--say'],{FLEET_STRICT:''});
    assert.equal(r.status,0,r.stderr);
    const described=run(['amend',name,'删除测试数据','--say','--action','部署'],{FLEET_STRICT:''});
    assert.equal(described.status,0,described.stderr);
    assert.doesNotMatch(described.stderr,/命中「删除」/);
    writeFileSync(states,'[]');
  });
  test('豁免样板的任务重派及修订授权动作', () => {
    const body=join(temp,'dx-entry.md');
    writeFileSync(body,`## 入口\n仓库: ${temp}\n可写路径: ${temp}/project\n`);
    let r=run(['new','dx','--to','gpt','--on','local','--auth','local','--action','改代码','--body',body,'--no-launch']);
    assert.equal(r.status,0,r.stderr);
    const file=join(path.slice(0,path.lastIndexOf('/')),'dx.brief.md'), metaFile=file.replace(/\.md$/,'.json');
    writeFileSync(file,readFileSync(file,'utf8').replace(/^归类：.*$/m,'特殊单'));
    assert.equal(run(['relaunch','dx']).status,7);
    assert.equal(run(['amend','dx','继续','--say']).status,7);
    r=run(['amend','dx','补授权','--action','改代码 / 推送','--auth','local-commit,deploy-prod','--deploy-target','fixture-prod']);
    assert.equal(r.status,0,r.stderr);
    const meta=JSON.parse(readFileSync(metaFile,'utf8'));
    assert.deepEqual(meta.auth,['deploy-prod'],'deploy-prod 已含本地提交'); assert.deepEqual(meta.actions,['改代码','推送']); assert.equal(meta.no_lint,true);
    assert.match(readFileSync(file,'utf8'),/动作: 改代码 \/ 推送/);
    assert.equal(run(['relaunch','dx','--after','prior']).status,7);
    assert.equal(JSON.parse(readFileSync(metaFile,'utf8')).after,'prior');
    r=run(['amend','dx','换回本地授权','--auth','local']); assert.equal(r.status,0,r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(metaFile,'utf8')).auth,['local']);
  });
  test('编码工作区默认值随实验开关变化，显式 GCP 不降级', () => {
    const body=join(temp,'gcp-default-entry.md');
    writeFileSync(body,`## 入口\n仓库: ${temp}\n可写路径: ${temp}/project\n`);
    const create=(name, extra=[], overrides={}) => rawSpawnSync(script,['new',name,'--to','gpt','--on','local','--local-reason','test fixture',
      '--auth','local','--action','改代码','--body',body,'--no-launch','--no-lint',...extra], {encoding:'utf8',env:{...env,...overrides},input:''});
    const workspace=(name)=>JSON.parse(readFileSync(join(path.slice(0,path.lastIndexOf('/')),`${name}.brief.json`),'utf8')).workspace;
    let result=create('gcp-off',[],{FLEET_GCP_WORKSPACE_EXPERIMENTAL:'0'});
    assert.equal(result.status,0,result.stderr); assert.equal(workspace('gcp-off'),'local');
    result=create('gcp-on',[],{FLEET_GCP_WORKSPACE_EXPERIMENTAL:'1'});
    assert.equal(result.status,0,result.stderr); assert.equal(workspace('gcp-on'),'local');
    for (const flag of ['0', '1']) {
      result=create('gcp-explicit',['--workspace','gcp'],{FLEET_GCP_WORKSPACE_EXPERIMENTAL:flag});
      assert.equal(result.status,1); assert.match(result.stderr,/--workspace gcp 已退役/);
      const cliRej = rawSpawnSync(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'code', 'test', '--workspace', 'gcp', '--attach'],
        { encoding: 'utf8', env: { ...env, FLEET_GCP_WORKSPACE_EXPERIMENTAL: flag } });
      assert.equal(cliRej.status, 1); assert.match(cliRej.stderr, /--workspace gcp 已退役/);
    }
  });
  test('密钥自动脱敏为 [REDACTED] 且不拦截，摘要、长文件名和路径不误伤', () => {
    const normal=[
      '镜像 digest：sha256:'+ 'a1'.repeat(32),
      '文件：fleet-task-'+'long-name-'.repeat(8)+'report.md',
      '检查 fleet-task-'+'x'.repeat(40)+'.md 文件',
      '路径：/tmp/sk-'+'x'.repeat(40)+'/report.md',
      '路径：/tmp/exports/'+'a'.repeat(64)+'/fleet-task-report.md',
    ].join('\n');
    const preview=spawnSync(script,['new','normal-check','--to','gpt','--dry-run','--no-lint'],{encoding:'utf8',env,input:normal});
    assert.equal(preview.status,0,preview.stderr);
    assert.doesNotMatch(preview.stdout,/\[REDACTED\]/);
    assert.doesNotMatch(preview.stderr,/检测到疑似密钥/);
    const bad=join(temp,'secret-check.md');
    const cases=[
      ['aws-access-key-id','AKIA'+'A1'.repeat(8)],
      ['bearer-token','Bearer '+'x'.repeat(24)],
      ['bearer-token','Bearer\n'+'x'.repeat(24)],
      ['private-key','-----BEGIN RSA PRIVATE KEY-----'],
      ['credential-assignment','key='+ 'aB3z9X'.repeat(6)],
      ['sk-token','sk-'+ 'x'.repeat(24)],
      ['sk-token','密钥：sk-'+ 'x'.repeat(24)+'.'],
    ];
    for (const [ruleName,value] of cases) {
      writeFileSync(bad,original+'\n说明\n'+value);
      const r=run(['lint',bad]);
      assert.equal(r.status,0,ruleName+': '+r.stderr);
      assert.match(r.stderr,/已自动替换为 \[REDACTED\]/,ruleName);
      assert.ok(!r.stderr.includes(value),ruleName);
      const saved=readFileSync(bad,'utf8');
      assert.ok(!saved.includes(value) && saved.includes('[REDACTED]'),ruleName);
      const dry=spawnSync(script,['new','sec-dry','--to','gpt','--dry-run'],{encoding:'utf8',env,input:'说明\n'+value});
      assert.equal(dry.status,0,ruleName+': '+dry.stderr);
      assert.match(dry.stderr,/已自动替换为 \[REDACTED\]/,ruleName);
      assert.ok(!dry.stdout.includes(value) && !dry.stderr.includes(value) && dry.stdout.includes('[REDACTED]'),ruleName);
    }
  });
  test('body 文件、stdin、授权叠加、paid 预算可选、默认报告和 no-launch', () => {
    const body=join(temp,'body.md'); writeFileSync(body,'## 独有正文\n只处理本目标');
    let r=run(['new','--to','gpt','body','--body',body,'--auth','local,readonly-web','--no-launch']); assert.equal(r.status,0,r.stderr);
    for (const auth of ['paid', 'paid,local']) {
      r=run(['new','--to','gpt','paid','--goal','付费','--auth',auth,'--dry-run']);
      assert.equal(r.status,0,r.stderr);
      assert.match(r.stdout,/付费验证授权（`paid`）：允许当前目标必需的付费/);
      assert.doesNotMatch(r.stdout,/\$5|## 预算与重试限制|付费由主线程另行授权|\{BUDGET\}/);
      const preview=join(temp,'paid-preview.md'); writeFileSync(preview,r.stdout);
      assert.equal(run(['lint',preview]).status,0);
    }
    r=run(['new','--to','gpt','paid','--goal','付费','--auth','paid','--budget','$2，重试 1 次','--dry-run']); assert.equal(r.status,0); assert.match(r.stdout,/## 预算与重试限制\n\$2，重试 1 次/);
    assert.equal(r.stdout.split('$2，重试 1 次').length-1,1);
    r=spawnSync(script,['new','--to','gpt','stdin','--dry-run','--no-lint'],{encoding:'utf8',env,input:'## stdin 独有正文'}); assert.equal(r.status,0); assert.match(r.stdout,/stdin 独有正文/);
  });
  test('五产品、各档及选项映射，必填产品与旧参数拒绝', () => {
    for(const [to,cmd] of Object.entries({gpt:'code',openai:'openai','claude-api':'sonnet',grok:'grok-cli',gemini:'copy',jev:'judge'})) {
      const r=run(['new',to,'--to',to,'--goal','是否满足判断条件','--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.ok(r.stderr.includes('fleet '+cmd+' '));
      assert.match(r.stdout,/归类：/); assert.match(r.stdout,/REPORT: /); assert.match(r.stdout,/references\/operations\.md/);
    }
    const blocked = run(['new','owner','--to','claude-api','--tier','fable','--goal','x','--dry-run']);
    assert.equal(blocked.status,0); assert.ok(blocked.stderr.includes('fleet fable '));
    for(const tier of ['haiku','sonnet','opus']) {
      const r=run(['new','tier','--to','claude-api','--tier',tier,'--goal','任务','--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.ok(r.stderr.includes('fleet '+tier+' '));
    }
    for(const [to,opts,entry] of [['gpt',['--review','--low'],'code'],['grok',['--review','--model','grok-code','--subagents','--type','orchestrate'],'grok-cli'],['gemini',['--bulk'],'bulk']]) {
      const r=run(['new','opts','--to',to,...opts,'--goal','任务','--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.ok(r.stderr.includes('fleet '+entry+' '));
      for(const opt of opts.filter(x=>x.startsWith('--')&&!['--bulk','--type'].includes(x))) assert.ok(r.stderr.includes(opt));
    }
    const autoDefault = run(['new','auto-default','--goal','任务','--dry-run']);
    assert.equal(autoDefault.status, 0, autoDefault.stderr);
    assert.match(autoDefault.stderr, /选人：默认执行自动选 Apily Neon（Apily 接口）/);
    assert.ok(autoDefault.stderr.includes('fleet copy ') && autoDefault.stderr.includes('--model apily-neon'));
    const old=run(['new','old','--kind','code']); assert.equal(old.status,1); assert.match(old.stderr,/--to/); assert.match(old.stderr,/修改后重跑：fleet-go new/);
    assert.equal(run(['new','bad','--to','gpt','--tier','opus','--goal','任务','--dry-run']).status,1);
  });
  test('GPT 默认 Terra 普通模式、停派 Luna 自动升 Sol、--no-fast 及 relaunch/amend 兼容', () => {
    const normal = run(['new','normal-mode','--to','gpt','--dry-run']);
    assert.equal(normal.status, 0, normal.stderr);
    assert(normal.stderr.includes('--terra') && !normal.stderr.includes('--fast'));
    assert.match(normal.stderr, /模型：terra \/ .* \/ effort high/);
    assert.match(normal.stderr, /（Terra）/);
    const solPreview = run(['new','sol-preview','--to','gpt','--sol','--goal','x','--dry-run']);
    assert.equal(solPreview.status, 0, solPreview.stderr);
    assert(solPreview.stderr.includes('--sol') && !solPreview.stderr.includes('--fast') && !solPreview.stderr.includes('--astra'));
    assert.match(solPreview.stderr, /模型：sol \/ .* \/ effort medium/);
    assert.match(solPreview.stderr, /（Sol）/);
    const unknownTier = run(['new','unknown-tier','--to','gpt','--legacy-tier','--goal','x','--dry-run']);
    assert.equal(unknownTier.status, 2);
    assert.match(unknownTier.stderr, /unrecognized arguments: --legacy-tier/);
    const patrolPreview = spawnSync(script, ['new','patrol-preview','--to','gpt','--on','local','--local-reason','test fixture','--scene','snapshot-patrol','--goal','巡检','--body','-','--dry-run'], { encoding: 'utf8', env, input: '## 入口\n仓库: /tmp\n时间窗: 10:00–10:15\n' });
    assert.equal(patrolPreview.status, 0, patrolPreview.stderr);
    assert(patrolPreview.stderr.includes('--terra') && !patrolPreview.stderr.includes('--fast') && !patrolPreview.stderr.includes('--astra'));
    assert.match(patrolPreview.stderr, /模型：terra \/ .* \/ effort high/);
    assert.match(patrolPreview.stdout, /对齐主要方向[\s\S]*清点后台[\s\S]*先跑 `fleet ls`[\s\S]*待认领[\s\S]*留言[\s\S]*复盘对话[\s\S]*每条用户消息[\s\S]*缺一步或缺完整记录即未完成[\s\S]*清授权卡点[\s\S]*主会话自己定/);
    const noFastPreview = run(['new','no-fast-preview','--to','gpt','--no-fast','--goal','x','--dry-run']);
    assert.equal(noFastPreview.status, 0, noFastPreview.stderr);
    assert(noFastPreview.stderr.includes('--terra') && noFastPreview.stderr.includes('--no-fast') && !noFastPreview.stderr.includes('--fast '));
    assert.match(noFastPreview.stderr, /模型：terra/);
    assert.equal(run(['new','fast-conflict','--to','gpt','--fast','--no-fast','--goal','x','--dry-run']).status, 1);
    const solLow = run(['new','sol-low-mode','--to','gpt','--sol','--low','--goal','x','--no-launch']);
    assert.equal(solLow.status, 0, solLow.stderr);
    const solLowPath = join(home,'.agent-fleet/reports', report.split('/').at(-2), 'sol-low-mode.brief.md');
    const solLowMetaPath = solLowPath.replace(/\.md$/,'.json');
    const savedSolLow = JSON.parse(readFileSync(solLowMetaPath,'utf8'));
    assert.equal(savedSolLow.tier, 'sol');
    assert.equal(savedSolLow.sol, true);
    assert.equal(savedSolLow.astra, false);
    assert.equal(savedSolLow.fast, false);
    // 模拟已退役旧档位 brief（保存的未知 tier 且未设 no-fast）：relaunch 归入 Sol 普通模式
    const legacyMeta = { ...savedSolLow, tier: 'legacy', sol: false, astra: false };
    delete legacyMeta.fast;
    delete legacyMeta['no-fast'];
    writeFileSync(solLowMetaPath, JSON.stringify(legacyMeta));
    writeFileSync(states,'[]'); reset();
    const upgradedRelaunch = run(['relaunch','sol-low-mode']);
    assert.equal(upgradedRelaunch.status, 7, upgradedRelaunch.stderr);
    assert(history().at(-1).args.includes('--sol'));
    assert(!history().at(-1).args.includes('--astra'));
    assert(!history().at(-1).args.includes('--fast'));
    assert(history().at(-1).args.includes('--low'));
    assert.equal(JSON.parse(readFileSync(solLowMetaPath,'utf8')).tier, 'sol');
    assert.equal(JSON.parse(readFileSync(solLowMetaPath,'utf8')).reroute_reason, null);
    // 模拟已退役旧档位 brief 通过 amend --say 续做：同样归入 Sol 普通模式
    writeFileSync(solLowMetaPath, JSON.stringify(legacyMeta));
    reset();
    const upgradedAmend = run(['amend','sol-low-mode','继续','--say']);
    assert.equal(upgradedAmend.status, 7, upgradedAmend.stderr);
    assert(history().at(-1).args.includes('--sol'));
    assert(!history().at(-1).args.includes('--fast'));
    const noFast = run(['new','no-fast-mode','--to','gpt','--sol','--no-fast','--goal','x','--no-launch']);
    assert.equal(noFast.status, 0, noFast.stderr);
    for (const args of [['relaunch','no-fast-mode'], ['amend','no-fast-mode','继续','--say']]) {
      reset(); assert.equal(run(args).status, 7);
      assert(history().at(-1).args.includes('--sol'));
      assert(history().at(-1).args.includes('--no-fast'));
      assert(!history().at(-1).args.includes('--fast'));
    }
    reset(); assert.equal(run(['relaunch','no-fast-mode','--fast']).status, 7);
    assert(history().at(-1).args.includes('--fast'));
    assert(!history().at(-1).args.includes('--no-fast'));
    reset(); assert.equal(run(['amend','no-fast-mode','关闭fast','--no-fast','--say']).status, 7);
    assert(history().at(-1).args.includes('--no-fast'));
    assert(!history().at(-1).args.includes('--fast'));
    const fast = run(['new','fast-mode','--to','gpt','--sol','--fast','--goal','x','--no-launch']);
    assert.equal(fast.status, 0, fast.stderr);
    for (const args of [['relaunch','fast-mode'], ['amend','fast-mode','继续','--say']]) {
      reset(); assert.equal(run(args).status, 7); assert(history().at(-1).args.includes('--sol') && history().at(-1).args.includes('--fast'));
    }
    const solFast = run(['new','sol-fast','--to','gpt','--fast','--goal','x','--dry-run']);
    assert.equal(solFast.status, 0);
    assert.equal(run(['new','compat','--to','gpt','--no-fast','--goal','x','--dry-run']).status, 0);
    for (const to of ['openai','claude-api','grok','gemini','jev']) {
      for (const flag of ['--terra','--sol','--astra','--no-fast']) {
        const bad = run(['new','bad-gpt-flag','--to',to,flag,'--goal','x','--dry-run']);
        assert.equal(bad.status, 1); assert.match(bad.stderr, new RegExp(`${flag}.*--to gpt`));
      }
    }
    const review = run(['new','review-default','--to','gpt','--review','--goal','x','--dry-run']);
    assert.equal(review.status, 0);
    assert(review.stderr.includes('--sol') && review.stderr.includes('--review') && !review.stderr.includes('--fast'));
    const reviewSol = run(['new','review-sol','--to','gpt','--sol','--review','--goal','x','--dry-run']);
    assert.equal(reviewSol.status, 0);
    assert(reviewSol.stderr.includes('--sol') && reviewSol.stderr.includes('--review') && !reviewSol.stderr.includes('--fast') && !reviewSol.stderr.includes('--astra'));
    reset();
    assert.equal(run(['relaunch','sol-low-mode','--to','claude-api']).status, 7);
    assert(!history().at(-1).args.includes('--sol') && !history().at(-1).args.includes('--astra') && !history().at(-1).args.includes('--fast') && !history().at(-1).args.includes('--no-fast'));
    reset();
    assert.equal(run(['relaunch','sol-low-mode','--to','gpt']).status, 7);
    assert(history().at(-1).args.includes('--terra') && !history().at(-1).args.includes('--fast'));
  });
  test('默认 Terra、已停派 Luna 升 Sol、旧任务迁移及互斥', () => {
    const dir=path.slice(0,path.lastIndexOf('/'));
    for (const [name,flags,tier,wantFast] of [['default-tier',[],'terra',false],['terra-tier',['--terra'],'terra',false],['sol-tier',['--sol'],'sol',false],['luna-tier',['--luna'],'sol',false],['astra-tier',['--astra'],'astra',false],['explicit-fast',['--fast'],'terra',true],['persistent-tier',['--persistent'],'astra',false]]) {
      const preview=run(['new',name,'--to','gpt',...flags,'--goal','x','--dry-run']);
      assert.equal(preview.status,0,preview.stderr);
      assert(preview.stderr.includes('--'+tier));
      assert.equal(preview.stderr.includes('--fast'), wantFast);
      assert.equal(run(['new',name,'--to','gpt',...flags,'--goal','x','--no-launch']).status,0);
      const saved = JSON.parse(readFileSync(join(dir,name+'.brief.json'),'utf8'));
      assert.equal(saved.tier,tier);
      assert.equal(saved.fast,wantFast);
    }
    const legacy=join(dir,'default-tier.brief.json'); const old=JSON.parse(readFileSync(legacy,'utf8')); delete old.tier; delete old.terra; old.astra=false; old.sol=false; old.luna=false; writeFileSync(legacy,JSON.stringify(old));
    assert.equal(run(['amend','default-tier','升级旧档']).status,0); assert.equal(JSON.parse(readFileSync(legacy,'utf8')).tier,'sol');
    delete old.tier; delete old.terra; old.astra=false; old.sol=false; writeFileSync(legacy,JSON.stringify(old));
    reset(); assert.equal(run(['relaunch','default-tier']).status,7); assert(history().at(-1).args.includes('--sol')); assert.equal(JSON.parse(readFileSync(legacy,'utf8')).tier,'sol');
    for (const action of ['relaunch','amend']) {
      const cmd=action==='relaunch'?[action,'default-tier']:[action,'default-tier','切换'];
      for (const option of ['--terra','--astra','--luna']) assert.equal(run([...cmd,'--sol',option]).status,1);
      assert.equal(run([...cmd,'--sol']).status,action==='relaunch'?7:0);
      assert.equal(JSON.parse(readFileSync(legacy,'utf8')).tier,'sol');
      assert.equal(run([...cmd,'--terra']).status,action==='relaunch'?7:0);
      assert.equal(JSON.parse(readFileSync(legacy,'utf8')).tier,'terra');
      reset(); assert.equal(run(['relaunch','default-tier']).status,7);
      assert(history().at(-1).args.includes('--terra'));
    }
    for (const option of ['--terra','--astra','--luna']) assert.equal(run(['new','bad-tier','--to','gpt','--sol',option,'--goal','x','--dry-run']).status,1);
  });
  test('astra 新建、重派、修订与互斥', () => {
    const preview = run(['new','astra-preview','--to','gpt','--astra','--goal','x','--dry-run']);
    assert.equal(preview.status,0,preview.stderr); assert.match(preview.stderr,/gpt-[\d.]+-astra \/ effort medium/); assert.match(preview.stdout,/references\/operations\.md/);
    for (const option of ['--sol','--luna']) assert.equal(run(['new','astra-bad','--to','gpt','--astra',option,'--goal','x','--dry-run']).status,1);
    for (const action of ['relaunch','amend']) {
      const cmd = action === 'relaunch' ? [action,'default-tier'] : [action,'default-tier','切换'];
      assert.equal(run([...cmd,'--astra','--sol']).status,1);
      reset(); assert.equal(run([...cmd,'--astra']).status, action === 'relaunch' ? 7 : 0);
    }
    reset();
    const relaunched = run(['relaunch','default-tier']);
    assert.equal(relaunched.status,7,relaunched.stderr);
    assert(history().at(-1).args.includes('--astra'));
  });
  test('luna 停派：自动升 Sol 普通模式、允许 GPT --xhigh 并拒绝 --max、旧 Luna 记录重派清掉 max', () => {
    const lunaNew = run(['new','luna-mode','--to','gpt','--luna','--low','--goal','x','--no-launch']);
    assert.equal(lunaNew.status, 0, lunaNew.stderr);
    assert.match(lunaNew.stderr, /已停派 Luna，改用 Sol/);
    const metaPath = join(home,'.agent-fleet/reports', report.split('/').at(-2), 'luna-mode.brief.json');
    const saved = JSON.parse(readFileSync(metaPath,'utf8'));
    assert.equal(saved.tier, 'sol');
    assert.equal(saved.luna, false);
    assert.equal(saved.sol, true);
    assert.equal(saved.low, true);
    assert.equal(saved.fast, false);
    for (const args of [['relaunch','luna-mode'], ['amend','luna-mode','继续','--say']]) {
      reset(); assert.equal(run(args).status, 7); assert(history().at(-1).args.includes('--sol')); assert(history().at(-1).args.includes('--low')); assert(!history().at(-1).args.includes('--fast'));
    }
    for (const option of ['--sol','--astra']) {
      const r = run(['new','bad-luna','--to','gpt','--luna',option,'--goal','x','--dry-run']);
      assert.equal(r.status,1); assert.match(r.stderr,/不能同用/);
    }
    const gptXhigh = run(['new','gpt-xhigh','--to','gpt','--sol','--xhigh','--goal','x','--dry-run']);
    assert.equal(gptXhigh.status, 0, gptXhigh.stderr);
    assert.match(gptXhigh.stderr, /将执行：fleet code [^\n]*--sol[^\n]*--xhigh/);
    for (const opts of [['--max'], ['--luna','--max'], ['--low','--high'], ['--high','--xhigh']]) {
      assert.equal(run(['new','bad-effort','--to','gpt',...opts,'--goal','x','--dry-run']).status,1);
    }
    // 旧 Luna + max brief 通过 relaunch / amend 自动升 Sol 普通模式 并清掉 max
    writeFileSync(metaPath, JSON.stringify({ ...saved, tier: 'luna', luna: true, sol: false, max: true, xhigh: false, low: false, fast: false, 'no-fast': false }));
    reset();
    const legacyLunaRelaunch = run(['relaunch','luna-mode']);
    assert.equal(legacyLunaRelaunch.status, 7, legacyLunaRelaunch.stderr);
    assert.match(legacyLunaRelaunch.stderr, /旧单档位 Luna 已停派，自动升为 Sol/);
    assert(history().at(-1).args.includes('--sol') && !history().at(-1).args.includes('--fast'));
    assert(!history().at(-1).args.includes('--luna') && !history().at(-1).args.includes('--max'));
    assert.equal(JSON.parse(readFileSync(metaPath,'utf8')).max, false);
  });
  test('显式模型和推理档位覆盖并保存旧值（已停派档位均落 Sol）', () => {
    for (const action of ['relaunch', 'amend']) {
      const name = 'switch-' + action;
      const metaPath = join(home,'.agent-fleet/reports', report.split('/').at(-2), name + '.brief.json');
      const invoke = (...flags) => action === 'relaunch' ? run([action,name,...flags]) : run([action,name,'切换档位',...flags,'--say']);
      assert.equal(run(['new',name,'--to','gpt','--sol','--low','--goal','x','--no-launch']).status,0);
      reset(); let r = invoke('--astra','--high'); assert.equal(r.status,7,r.stderr);
      let meta = JSON.parse(readFileSync(metaPath,'utf8'));
      assert.equal(meta.astra,true); assert.equal(meta.sol,false); assert.equal(meta.high,true); assert.equal(meta.low,false);
      assert(history().at(-1).args.includes('--astra')); assert(!history().at(-1).args.includes('--sol'));
      reset(); r = invoke('--sol','--low'); assert.equal(r.status,7,r.stderr);
      meta = JSON.parse(readFileSync(metaPath,'utf8'));
      assert.equal(meta.sol,true); assert.equal(meta.astra,false); assert.equal(meta.low,true); assert.equal(meta.high,false);
      assert(history().at(-1).args.includes('--sol')); assert(!history().at(-1).args.includes('--astra'));
      reset(); assert.equal(run(['relaunch',name]).status,7); assert(history().at(-1).args.includes('--sol'));
      assert.equal(invoke('--astra','--luna').status,1);
      assert.equal(invoke('--low','--high').status,1);
    }
  });
  test('relaunch --to/--tier 改执行者、保留 brief/name/report，拒绝运行中的重复派发', () => {
    writeFileSync(states,'[]'); reset();
    const current=readFileSync(path,'utf8');
    let r=run(['relaunch','one','--to','claude-api','--tier','opus']); assert.equal(r.status,7,r.stderr);
    assert.deepEqual(history().at(-1).args,['opus',path,'--name','one','--report',report,'--wake-on-ask']);
    assert.equal(readFileSync(path,'utf8'),current);
    const meta=JSON.parse(readFileSync(path.replace(/\.md$/,'.json'),'utf8')); assert.equal(meta.to,'claude-api'); assert.equal(meta.tier,'opus');
    reset(); r=run(['relaunch','one']); assert.equal(r.status,7,r.stderr); assert.equal(history().at(-1).args[0],'opus');
    assert.equal(run(['relaunch','one','--to','gpt','--tier','haiku']).status,1);
    r=run(['relaunch','one','--tier','fable']); assert.equal(r.status,7); assert.equal(history().at(-1).args[0], 'fable');
    meta.tier='fable'; writeFileSync(path.replace(/\.md$/,'.json'),JSON.stringify(meta));
    r=run(['relaunch','one']); assert.equal(r.status,7); assert.equal(history().at(-1).args[0], 'fable');
    meta.tier='opus'; writeFileSync(path.replace(/\.md$/,'.json'),JSON.stringify(meta));
    state(); reset(); r=run(['relaunch','one','--to','grok']); assert.equal(r.status,1); assert.deepEqual(history().map(c=>c.args[0]),['status']);
    writeFileSync(states,'[]');
  });
  test('Carbon 只读与 brief 使用 agent，文案和 bulk 保持 copy', () => {
    for (const opts of [['--type','research'], ['--stage','brief']]) {
      const r=run(['new','agy-read','--to','gemini','--model','agy','--auth','review','--action','只读','--goal','核对事实',...opts,'--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.match(r.stderr,/--agent-mode/);
    }
    const p = run(['new','agy-project','--to','gemini','--model','agy','--auth','review','--action','只读','--goal','核对事实','--project',temp,'--dry-run']);
    assert.equal(p.status,0,p.stderr); assert.match(p.stderr,/--agent-mode/); assert.ok(p.stderr.includes('--cwd'));
    for (const opts of [['--type','copy'], ['--type','translation'], ['--bulk']]) {
      const r=run(['new','agy-copy','--to','gemini','--model','agy','--goal','文案',...opts,'--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.doesNotMatch(r.stderr,/--agent-mode/);
    }
  });
  test('Gemini new/relaunch 允许复核代码、临时脚本及 expect-changes', () => {
    for (const goal of ['复核代码并运行测试', '实现 UI', '修改 src/a.mjs 文件', 'write code']) {
      reset(); const r = run(['new','gemini-check','--to','gemini','--goal',goal,'--dry-run']);
      assert.equal(r.status,0,r.stderr); assert.equal(history().length,0);
    }
    assert.equal(run(['new','gemini-check','--to','gemini','--goal','运行小测试','--expect-changes','--dry-run']).status,0);
    reset(); const rDef = run(['relaunch','one','--to','gemini']);
    assert.equal(rDef.status,7,rDef.stderr); assert.ok(history().at(-1).args.includes('apily-neon'));
    reset(); const r = run(['relaunch','one','--to','gemini','--model','agy']);
    assert.equal(r.status,7,r.stderr); assert.ok(history().at(-1).args.includes('--agent-mode'));
    const gemDef = run(['new', 'gemini-default-xhigh', '--to', 'gemini', '--type', 'copy', '--goal', '默认高思考档位', '--no-launch']);
    assert.equal(gemDef.status, 0, gemDef.stderr);
    reset(); assert.equal(run(['relaunch', 'gemini-default-xhigh']).status, 7);
    assert(history().at(-1).args.includes('--xhigh'));
    for (const flag of ['--low', '--high', '--xhigh']) {
      const g = run(['new', 'gemini-' + flag.slice(2), '--to', 'gemini', '--type', 'copy', flag, '--goal', '测试思考档位', '--no-launch']);
      assert.equal(g.status, 0, g.stderr);
      reset(); assert.equal(run(['relaunch', 'gemini-' + flag.slice(2)]).status, 7);
      assert(history().at(-1).args.includes(flag));
    }
    reset(); assert.equal(run(['relaunch', 'gemini-low', '--xhigh']).status, 7);
    assert(history().at(-1).args.includes('--xhigh') && !history().at(-1).args.includes('--low'));
    reset(); assert.equal(run(['amend', 'gemini-low', '切到高档', '--high', '--say']).status, 7);
    assert(history().at(-1).args.includes('--high') && !history().at(-1).args.includes('--xhigh'));
    for (const bad of [['--low', '--high'], ['--high', '--xhigh'], ['--low', '--xhigh'], ['--max']]) {
      assert.equal(run(['new', 'bad-gemini', '--to', 'gemini', ...bad, '--goal', '冲突', '--dry-run']).status, 1);
      assert.equal(run(['relaunch', 'gemini-low', ...bad]).status, 1);
    }
  });
  test('图片六项、视频工具与隐私错误要求、JEV问题元信息', () => {
    for(const to of ['gpt','grok','claude-api','gemini','jev']) {
      const r=run(['new','image','--to',to,'--make','image','--goal','生成猫','--dry-run']); assert.equal(r.status,0,r.stderr);
      for(const item of ['/tmp/image/','~/.agents/skills/imagegen/SKILL.md','不留占位图']) assert.ok(r.stdout.includes(item),item);
    }
    const r=run(['new','video','--to','grok','--make','video','--goal','视频','--dry-run']); assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/references\/operations\.md/); assert.match(r.stdout,/reference_to_video/);
    assert.equal(run(['new','bad-video','--to','gpt','--make','video','--goal','视频','--dry-run']).status,1);
    const j=run(['new','decision','--to','jev','--goal','判断是否符合条件','--no-launch']); assert.equal(j.status,0,j.stderr);
    const jp=j.stdout.match(/已生成：(.+)/)[1]; const meta=JSON.parse(readFileSync(jp.replace(/\.md$/,'.json'),'utf8'));
    assert.equal(meta.to,'jev'); assert.deepEqual(JSON.parse(readFileSync(meta.questions,'utf8')),{decision:{type:'noul',instructions:'判断是否符合条件'}});
    reset(); writeFileSync(states,'[]'); assert.equal(run(['relaunch','decision']).status,7);
    assert.deepEqual(history().at(-1).args,['judge',jp,meta.questions,'--name','decision','--report',meta.report,'--wake-on-ask']);
  });
  test('显式 Sol 在多入口预览中保留指定档位', () => {
    const repos=[join(temp,'repo-a'),join(temp,'repo-b')];
    for(const repo of repos) mkdirSync(join(repo,'.git'),{recursive:true});
    const invoke=(goal,entry,writes=[],useAstra=false)=>spawnSync(script,['new','route','--to','gpt','--on','local','--goal',goal,'--action','改代码','--dry-run',...(useAstra?['--astra']:['--sol']),...(writes.length?['--write',...writes]:[])],{encoding:'utf8',env,input:entry});
    const entry=`## 入口\n仓库: ${repos[0]}\n可写路径: ${repos[0]}/src\n`;
    for(const [goal,body,writes] of [
      ['修复按钮',entry,[repos[0]+'/src',repos[1]+'/src']],
      ['打通登录',entry,[]],
      ['接入存储',entry,[]],
      ['跨服务同步',entry,[]],
      ['修复按钮',entry,[]],
    ]) {
      const r=invoke(goal,body,writes); assert.equal(r.status,0,r.stderr);
      assert.match(r.stderr,/模型：sol \/ .*/);
    }
    assert.equal(invoke('跨服务同步',entry,[repos[0],repos[1]],true).status,0);
  });
  test('relaunch 显式选 Astra，旧未知档位与旧 Luna 升 Sol', () => {
    writeFileSync(states,'[]');
    const entry=`## 入口\n仓库: ${temp}/repo-a\n可写路径: ${temp}/repo-a/src\n未知入口\n`;
    const created=spawnSync(script,['new','route-relaunch','--to','gpt','--on','local','--goal','修复按钮','--action','改代码','--sol','--no-launch'],{encoding:'utf8',env,input:entry});
    assert.equal(created.status,0,created.stderr);
    reset();
    const withAstra=run(['relaunch','route-relaunch','--astra']);
    assert.equal(withAstra.status,7,withAstra.stderr);
    assert(history().at(-1).args.includes('--astra') && !history().at(-1).args.includes('--sol'));
    const metaPath=join(home,'.agent-fleet/reports',report.split('/').at(-2),'route-relaunch.brief.json');
    const meta=JSON.parse(readFileSync(metaPath,'utf8'));meta.tier='legacy';meta.astra=false;writeFileSync(metaPath,JSON.stringify(meta));
    reset();
    const fromLegacy = run(['relaunch','route-relaunch']);
    assert.equal(fromLegacy.status,7,fromLegacy.stderr);
    assert(history().at(-1).args.includes('--sol') && !history().at(-1).args.includes('--astra'));
    reset();
    const withLuna = run(['relaunch','route-relaunch','--luna']);
    assert.equal(withLuna.status,7,withLuna.stderr);
    assert.match(withLuna.stderr,/已停派 Luna，改用 Sol/);
    assert(history().at(-1).args.includes('--sol') && !history().at(-1).args.includes('--luna'));
    const cross=spawnSync(script,['new','route-cross','--to','gpt','--on','local','--goal','接入存储','--action','改代码','--write',temp+'/repo-a/other','--sol','--no-launch'],{encoding:'utf8',env,input:entry.replace('未知入口','具体文件: src/store.ts')});
    assert.equal(cross.status,0,cross.stderr);
    reset();
    const crossAstra=run(['relaunch','route-cross','--astra']);
    assert.equal(crossAstra.status,7,crossAstra.stderr);
    assert(history().at(-1).args.includes('--astra'));
  });
  test('batch 先打印重叠矩阵，拒绝无 after 冲突、循环；允许串行及无重叠批次', () => {
    const body=join(temp,'batch-body.md');
    writeFileSync(body,`## 入口\n仓库: ${temp}\n`);
    const manifest=join(temp,'batch.json');
    const job=(name,path,after)=>[name,'--to','gpt','--on','local','--local-reason','test fixture','--goal',name,'--body',body,'--write',path,'--no-lint',...(after?['--after',after]:[])];
    writeFileSync(manifest,JSON.stringify([job('batch-a',temp+'/a'),job('batch-b',temp+'/a/src')]));
    reset(); let r=run(['batch',manifest,'--dry-run']);
    assert.equal(r.status,1,r.stderr);assert.match(r.stdout,/重叠矩阵/);assert.match(r.stdout,/batch-a - X/);assert.equal(history().length,0);
    writeFileSync(manifest,JSON.stringify([job('batch-a',temp+'/a'),job('batch-b',temp+'/a/src','batch-a').concat('--terra')]));
    r=run(['batch',manifest,'--dry-run']);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/X/);assert.equal(history().length,0);
    r=run(['batch',manifest]);assert.equal(r.status,1,r.stderr); // fake fleet deliberately exits 7
    assert.deepEqual(history().filter(c=>c.args[0]==='code').map(c=>c.args[c.args.indexOf('--name')+1]),['batch-a','batch-b']);
    const aMeta=JSON.parse(readFileSync(join(home,'.agent-fleet/reports',report.split('/').at(-2),'batch-b.brief.json'),'utf8'));
    assert.equal(aMeta.after,'batch-a');assert.equal(aMeta.tier,'terra');assert.deepEqual(aMeta.object.writes,[temp+'/a/src']);
    writeFileSync(manifest,JSON.stringify([job('cycle-a',temp+'/a','cycle-b'),job('cycle-b',temp+'/a','cycle-a')]));
    assert.match(run(['batch',manifest,'--dry-run']).stderr,/循环依赖/);
    const repo=join(temp,'batch-repo'); mkdirSync(repo, {recursive:true});
    spawnSync('git',['init',repo]);
    writeFileSync(body,`## 入口\n仓库: ${repo}\n`);
    writeFileSync(manifest,JSON.stringify([job('tree-a',repo+'/src').concat('--worktree'),job('tree-b',repo+'/src').concat('--worktree')]));
    r=run(['batch',manifest,'--dry-run']); assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/tree-a - \./);
    writeFileSync(manifest,JSON.stringify([job('tree-c',temp+'/shared').concat('--worktree'),job('tree-d',temp+'/shared').concat('--worktree')]));
    r=run(['batch',manifest,'--dry-run']); assert.equal(r.status,1); assert.match(r.stdout,/tree-c - X/);
    writeFileSync(manifest,JSON.stringify([job('disjoint-a',temp+'/a'),job('disjoint-b',temp+'/ab')]));
    assert.equal(run(['batch',manifest,'--dry-run']).status,0);
  });
  test('team 转发底层入口', () => { reset(); assert.equal(run(['team']).status,0); assert.deepEqual(history().at(-1).args,['team']); });
  test('status 提醒 launchDetached 与 wait',()=> {
    state(); const r=run(['status']); assert.equal(r.status,0); assert.match(r.stdout,/⚠/); assert.match(r.stdout,/fleet wait fake-run/);
  });
  test('status 一次 ssh 批量取 Mini：默认非终态加最近 1 小时，--all 全部，失败说明原因',()=> {
    state();
    const records=join(home,'.agent-fleet/mini-runs'); mkdirSync(records,{recursive:true});
    const miniHome=join(temp,'mini-home'), runs=join(miniHome,'.agent-fleet/runs'), miniBin=join(temp,'mini-bin'), counter=join(temp,'mm-count');
    mkdirSync(runs,{recursive:true}); mkdirSync(miniBin,{recursive:true});
    const ago=m=>new Date(Date.now()-m*60000).toISOString();
    const add=(id)=>writeFileSync(join(records,id+'.json'),JSON.stringify({id,name:id,brief:'/b/'+id}));
    const listed=[{runId:'mini-live',status:'running',startedAt:ago(90)},{runId:'mini-listed-old',status:'done',startedAt:ago(300),finishedAt:ago(200)}];
    writeFileSync(join(miniHome,'listed.json'),JSON.stringify(listed));
    writeFileSync(join(miniBin,'fleet'),'#!/bin/sh\ncat "$MINI_LISTED"\n',{mode:0o755});
    writeFileSync(join(runs,'mini-file-recent.json'),JSON.stringify({runId:'mini-file-recent',status:'failed',startedAt:ago(30),finishedAt:ago(5)}));
    writeFileSync(join(runs,'mini-file-old.json'),JSON.stringify({runId:'mini-file-old',status:'done',startedAt:ago(900),finishedAt:ago(800)}));
    for (const id of ['mini-live','mini-listed-old','mini-file-recent','mini-file-old','mini-gone']) add(id);
    for (let i=0;i<300;i++) add('mini-bulk-'+i);
    for (let i=0;i<300;i++) writeFileSync(join(runs,`mini-bulk-${i}.json`),JSON.stringify({runId:'mini-bulk-'+i,status:'done',startedAt:ago(2000),finishedAt:ago(1900)}));
    const mm=join(bin,'fake-mm');
    // The suite runner isolates the board by default. Use the fake HOME and Mini
    // transport for status; checkout write protection blocks the pending-asks path.
    const opts={FLEET_MACHINE:'fixture-client',AGENT_FLEET_RUNS_DIR:'',FLEET_WATCH_DIR:'',
      FLEET_MINI_MM:mm,FLEET_MINI_BIN:miniBin,FLEET_MINI_STATUS_TIMEOUT:'3',MINI_LISTED:join(miniHome,'listed.json'),MM_COUNT:counter};
    const field=(r,id)=>r.stdout.split('\n').some(l=>l.includes(id));
    try {
      // 假 mm 在 Mini 家目录里本地执行整条命令，并记录调用次数。
      writeFileSync(mm,`#!/bin/sh\necho x >> "$MM_COUNT"\nHOME=${miniHome} exec /bin/sh -c "$1"\n`,{mode:0o755});
      let start=Date.now(), r=run(['status'],opts); assert.equal(r.status,0,r.stderr); assert.ok(Date.now()-start<2000);
      assert.equal(readFileSync(counter,'utf8').trim().split('\n').length,1); // 源码检出禁止访问远端派单库，只查询批量状态
      assert.doesNotMatch(r.stderr,/Mini 状态未取到/); assert.match(r.stdout,/fake-run/);
      assert.ok(field(r,'mini-live')&&field(r,'mini-file-recent')&&!field(r,'mini-gone')); // 默认隐藏缺失记录
      assert.ok(!field(r,'mini-listed-old')&&!field(r,'mini-file-old')&&!field(r,'mini-bulk-1'));
      assert.match(r.stdout,/mini-live running .* mini$/m);
      rmSync(counter);
      r=run(['status','--all'],opts); assert.equal(r.status,0,r.stderr);
      assert.equal(readFileSync(counter,'utf8').trim().split('\n').length,1);
      for (const id of ['mini-live','mini-listed-old','mini-file-recent','mini-file-old','mini-bulk-1','mini-bulk-299']) assert.ok(field(r,id),id);
      assert.match(r.stdout,/mini-gone missing .* mini$/m);
      // 超时：保留本机结果并说明原因。
      writeFileSync(mm,'#!/bin/sh\nsleep 30 &\nexit 0\n',{mode:0o755});
      for (const args of [['status'],['status','--all']]) {
        start=Date.now(); r=spawnSync(script,args,{encoding:'utf8',env:{...env,...opts,FLEET_MINI_STATUS_TIMEOUT:'0.5'},timeout:3000});
        assert.equal(r.status,0,r.stderr); assert.ok(Date.now()-start<3000);
        assert.match(r.stdout,/fake-run/); assert.match(r.stderr,/Mini 状态未取到：超时/); assert.match(r.stdout,/mini-gone unreachable .* mini$/m);
      }
      // 连接失败：说明原因，不打印远端输出。
      writeFileSync(mm,'#!/bin/sh\necho secret-detail >&2\nexit 255\n',{mode:0o755});
      r=run(['status'],opts); assert.equal(r.status,0,r.stderr);
      assert.match(r.stderr,/Mini 状态未取到：连接失败/); assert.doesNotMatch(r.stderr,/secret-detail/); assert.match(r.stdout,/fake-run/);
      assert.match(r.stdout,/mini-gone unreachable .* mini$/m);
    } finally { rmSync(records,{recursive:true,force:true}); }
  });
  test('源码不包含真实后台化调用', () => {
    const shell=readFileSync(script,'utf8'); assert.doesNotMatch(shell,/&|nohup|setsid|disown/);
    const python=readFileSync(join(root,'src/fleet-go.py'),'utf8');
    assert.doesNotMatch(python,/subprocess\.(?:Popen|run)\([^\n]*(?:shell\s*=\s*True|start_new_session|nohup|setsid|disown)/);
    assert.doesNotMatch(python,/os\.(?:fork|setsid|system)\(/);
    assert.match(python,/os\.execvp\('fleet'/);
  });
  test('worktree relaunch 复用、收尾后提示重建并续做', () => {
    const remote=join(temp,'wt-remote'), repo=join(temp,'wt-repo');
    const git=(...args)=>{const r=spawnSync('git',args,{encoding:'utf8'}); assert.equal(r.status,0,r.stderr);};
    git('init','--bare',remote); git('clone',remote,repo);
    git('-C',repo,'config','user.email','test@example.invalid'); git('-C',repo,'config','user.name','test');
    git('-C',repo,'commit','--allow-empty','-m','initial'); git('-C',repo,'push','-u','origin','HEAD');
    const r=run(['new','wt-test','--to','gpt','--on','local','--goal','test','--write',repo,'--worktree','--no-launch']);
    assert.equal(r.status,0,r.stderr);
    const bp=join(home,'.agent-fleet/reports',new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'}),'wt-test.brief.md');
    const body=readFileSync(bp,'utf8'); const meta=JSON.parse(readFileSync(bp.replace(/\.md$/,'.json'),'utf8'));
    assert.ok(body.includes(meta.worktree.path)); assert.ok(body.includes(meta.worktree.branch)); assert.ok(body.includes('origin/')); assert.ok(body.includes('worktree remove')); assert.ok(body.includes('branch -D'));
    assert.equal(meta.object.writes[0],meta.worktree.path);
    const again=run(['relaunch','wt-test','--worktree']); assert.equal(again.status,7,again.stderr);
    assert.equal(JSON.parse(readFileSync(bp.replace(/\.md$/,'.json'),'utf8')).worktree.path,meta.worktree.path);
    const pruned = run(['worktree', 'prune', 'wt-test']);
    assert.equal(pruned.status, 0, pruned.stderr);
    assert.ok(!existsSync(meta.worktree.path));
    const oldBrief = readFileSync(bp, 'utf8');
    let follow = run(['amend', 'wt-test', '续做一项', '--say']);
    assert.equal(follow.status, 1);
    assert.match(follow.stderr, /worktree recreate/);
    assert.equal(readFileSync(bp, 'utf8'), oldBrief);
    let rebuilt = run(['worktree', 'recreate', 'wt-test']);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.ok(existsSync(meta.worktree.path));
    assert.ok(readFileSync(bp, 'utf8').includes(meta.worktree.branch + '-2'));
    follow = run(['amend', 'wt-test', '续做一项', '--say']);
    assert.equal(follow.status, 7, follow.stderr);
    assert.match(readFileSync(bp, 'utf8'), /续做一项/);
    rebuilt = run(['worktree', 'recreate', 'wt-test']);
    assert.equal(rebuilt.status, 1);
    assert.match(rebuilt.stderr, /路径已存在/);

    const manual = join(temp, 'wt-ops', 'manual-tree');
    const manualBody = join(temp, 'manual-tree.md');
    writeFileSync(manualBody, `## 入口\n仓库: ${repo}\n可写路径: ${manual}\n`);
    const handMade = run(['new', 'manual-tree', '--to', 'gpt', '--body', manualBody, '--no-launch']);
    assert.equal(handMade.status, 0, handMade.stderr);
    follow = run(['amend', 'manual-tree', '继续修文档', '--say']);
    assert.equal(follow.status, 1);
    assert.match(follow.stderr, /worktree recreate.*--base/);
    rebuilt = run(['worktree', 'recreate', 'manual-tree', '--base', meta.worktree.base]);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.ok(existsSync(manual));
    follow = run(['amend', 'manual-tree', '继续修文档', '--say']);
    assert.equal(follow.status, 7, follow.stderr);
  });
  test('relaunch 按改过的 --body 更新正文并保留修订；旧单不能自动换就大声拒绝', () => {
    const bodyFile=join(temp,'refresh.body.md'); writeFileSync(bodyFile,'旧正文 A\n');
    let r=run(['new','refresh','--to','gpt','--auth','local','--goal','g','--body',bodyFile,'--no-launch']); assert.equal(r.status,0,r.stderr);
    const bp=r.stdout.match(/已生成：(.+)/)[1].trim();
    assert.equal(run(['amend','refresh','修订甲']).status,0);
    writeFileSync(bodyFile,'新正文 B\n仓库: /tmp\n');
    reset(); r=run(['relaunch','refresh']); assert.equal(r.status,7,r.stderr); assert.match(r.stdout,/已按 .*refresh\.body\.md 更新 brief 正文/);
    const text=readFileSync(bp,'utf8'); assert.match(text,/新正文 B/); assert.doesNotMatch(text,/旧正文 A/); assert.match(text,/当前有效口径（[^\n]+）\n修订甲/); assert.equal(JSON.parse(readFileSync(bp.replace(/\.md$/,'.json'),'utf8')).object.repo, '/tmp');
    assert.equal(history().at(-1).args[0],'code');
    r=run(['relaunch','refresh']); assert.equal(r.status,7); assert.doesNotMatch(r.stdout,/更新 brief 正文/);
    // 换班重派：缺执行规则指针的旧 brief 自动补上，已有的不重复。
    writeFileSync(bp,readFileSync(bp,'utf8').replace(/禁转派[^\n]*/,'')); assert.doesNotMatch(readFileSync(bp,'utf8'),/references\/operations\.md/);
    r=run(['relaunch','refresh']); assert.equal(r.status,7,r.stderr); assert.equal((readFileSync(bp,'utf8').match(/references\/operations\.md/g)||[]).length,1);
    writeFileSync(bp, readFileSync(bp,'utf8').replace('新正文 B', '已手改正文'));
    writeFileSync(bodyFile,'下一版正文');
    const bodyFuture = new Date(Date.now() + 1000);
    utimesSync(bodyFile, bodyFuture, bodyFuture);
    r=run(['relaunch','refresh']); assert.equal(r.status,1); assert.match(r.stderr,/无法自动换进/);
    assert.match(r.stderr, /--keep-brief/);
    r=run(['relaunch','refresh','--keep-brief']); assert.equal(r.status,7,r.stderr);
    assert.match(readFileSync(bp,'utf8'), /已手改正文/);
    // 旧任务：没有正文快照，同目录 <name>.body.md 比 brief 新时拒绝并给出下一步命令。
    const meta=JSON.parse(readFileSync(bp.replace(/\.md$/,'.json'),'utf8')); delete meta.body; delete meta.body_text;
    writeFileSync(bp.replace(/\.md$/,'.json'),JSON.stringify(meta)); const legacyBody=bp.replace(/\.brief\.md$/,'.body.md');
    writeFileSync(legacyBody,'改过的正文'); const later=new Date(Date.now()+5000); utimesSync(legacyBody,later,later);
    r=run(['relaunch','refresh']); assert.equal(r.status,1); assert.match(r.stderr,/比 brief 新/); assert.match(r.stderr,/--keep-brief/);
    utimesSync(bp,new Date(Date.now()+10000),new Date(Date.now()+10000)); assert.equal(run(['relaunch','refresh']).status,7);
    rmSync(legacyBody);
  });
  test('跨日期重名给出可复制的路径命令，路径可直接 relaunch', () => {
    const bp=join(home,'.agent-fleet/reports',new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'}),'refresh.brief.md');
    const old=join(home,'.agent-reports','2000-01-01'); mkdirSync(old,{recursive:true});
    writeFileSync(join(old,'refresh.brief.md'),readFileSync(bp,'utf8')); writeFileSync(join(old,'refresh.brief.json'),readFileSync(bp.replace(/\.md$/,'.json'),'utf8'));
    let r=run(['relaunch','refresh']); assert.equal(r.status,1); assert.ok(r.stderr.includes('fleet-go relaunch '+bp),r.stderr);
    reset(); r=run(['relaunch',bp]); assert.equal(r.status,7,r.stderr); assert.ok(history().at(-1).args.includes('refresh'));
    rmSync(old,{recursive:true,force:true});
  });
  test('worktree 以入口仓库为准：cwd 和 --write 不在 git 仓库也能建', () => {
    const remote=join(temp,'wt2-remote'), repo=join(temp,'wt2-repo'), outside=join(temp,'wt2-out'); mkdirSync(outside);
    const git=(...args)=>{const r=spawnSync('git',args,{encoding:'utf8'}); assert.equal(r.status,0,r.stderr);};
    git('init','--bare',remote); git('clone',remote,repo);
    git('-C',repo,'config','user.email','test@example.invalid'); git('-C',repo,'config','user.name','test');
    git('-C',repo,'commit','--allow-empty','-m','initial'); git('-C',repo,'push','-u','origin','HEAD');
    const r=spawnSync(script,['new','wt-entry','--to','gpt','--on','local','--goal','t','--write',outside,'--worktree','--no-launch','--no-lint'],{encoding:'utf8',env,cwd:outside,input:`## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n`});
    assert.equal(r.status,0,r.stderr);
    const bp=join(home,'.agent-fleet/reports',new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'}),'wt-entry.brief.md');
    const meta=JSON.parse(readFileSync(bp.replace(/\.md$/,'.json'),'utf8')); const text=readFileSync(bp,'utf8');
    assert.ok(existsSync(meta.worktree.path)); assert.match(meta.worktree.path,/\.agent-fleet\/worktrees\/wt2-repo\/wt-entry$/);
    assert.ok(text.includes('仓库: '+meta.worktree.path)); assert.ok(text.includes('可写路径: '+meta.worktree.path+'/src'));
    assert.deepEqual(meta.worktree.writes,['src']);
  });
  test('参数/hook/队列拒绝落账，队列拒绝后同命令换正文可用，报告目录与巡检时窗不撞', () => {
    const orderFile = join(temp, 'gate-order.md'), rejects = join(temp, 'gate-rejects.jsonl');
    const runs = join(temp, 'gate-runs'), scripts = join(temp, 'gate-bin');
    mkdirSync(scripts); mkdirSync(runs);
    writeFileSync(orderFile, '| 全局 | 正常 | 用户另说 | |\n');
    const fixture = { ...env, AGENT_FLEET_ORDER_FILE: orderFile, AGENT_FLEET_GATE_REJECTS: rejects,
      AGENT_FLEET_RUNS_DIR: runs, PATH: scripts + ':' + env.PATH };
    const invoke = (args, input = '') => spawnSync(script, args, { encoding: 'utf8', env: fixture, input });
    const badInput = invoke(['new','reject-input','--to','gpt','--goal','x','--auth','bogus']);
    assert.equal(badInput.status,1); assert.match(badInput.stderr,/未知授权块/);
    const hook = rawSpawnSync('python3',[join(root,'hooks/check-fleet-launch.py')], { encoding:'utf8',env:fixture,
      input:JSON.stringify({tool_input:{command:'fleet-go new reject-hook --to gpt --goal x'}}) });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, undefined);
    assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /run_in_background/);
    writeFileSync(join(scripts,'fleet'), `#!${process.execPath}
(async()=>{
  const {registerQueue,setSlotState}=await import(${JSON.stringify(new URL('../src/queue.mjs',import.meta.url).href)});
  const {readFileSync}=require('node:fs');
  const briefPath=process.argv[3], name=process.argv[process.argv.indexOf('--name')+1];
  const meta=JSON.parse(readFileSync(briefPath.replace(/\\.md$/,'.json')));
  if(meta.paths.some(p=>p.endsWith('/optional-missing'))) throw Error('instruction path became required');
  await registerQueue({runId:meta.attemptId,name,briefPath,model:'test'});
  await setSlotState(meta.attemptId,'done');
})().catch(e=>{console.error(e.message);process.exit(1)});
`, {mode:0o755});
    const body = join(temp,'retry-body.md');
    const shared = join(home,'.agent-fleet/reports');
    const repo = join(temp,'wt2-repo');
    const base = `## 入口\n仓库: ${repo}\n可写路径: ${shared}\n可选目录 \`${repo}/optional-missing\`\n`;
    writeFileSync(body, base);
    const retry = ['new','retry-same','--to','gpt','--goal','goal','--body',body,'--after','prerequisite'];
    const rejected = invoke(retry); assert.equal(rejected.status,1,rejected.stderr); assert.match(rejected.stderr,/找不到前置单/);
    assert.equal(invoke(['new','prerequisite','--to','gpt','--goal','prerequisite'],base).status,0);
    writeFileSync(body, base + '修订正文明细');
    const retried = invoke(retry); assert.equal(retried.status,0,retried.stderr);
    const score = invoke(['score','--fault-window','--since','2000-01-01','--until','2999-01-01']);
    assert.equal(score.status,0,score.stderr);
    for(const metric of ['判定与 outcome','无进展续做停机','部分完成','涉及报告路径','示例 dry-run','快照巡检部分完成']) assert.ok(score.stdout.includes(metric));
    const rows = readFileSync(rejects,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(row=>row.stage),['lint','queue']);
    assert.equal(new Set(rows.map(row=>row.attemptId)).size,2);
    const cmd = name => ['new',name,'--to','gpt','--scene','snapshot-patrol','--goal','固定巡检'];
    const one = invoke(cmd('snapshot-one'), base + '时间窗: 08:00–08:15\n');
    const two = invoke(cmd('snapshot-two'), base + '时间窗: 08:15–08:30\n');
    assert.equal(one.status,0,one.stderr); assert.equal(two.status,0,two.stderr);
    const same = invoke(cmd('snapshot-duplicate'),base+'时间窗: 08:15–08:30\n');
    assert.equal(same.status,1); assert.match(same.stderr,/fleet say/);
    const preview = invoke(['new','preview-worktree','--to','gpt','--worktree','--dry-run','--goal','x'],base);
    assert.equal(preview.status,0,preview.stderr);
    assert.match(preview.stderr,/将准备工作树/); assert.match(preview.stderr,/样板占比/);
    assert.ok(!existsSync(join(home,'.agent-fleet/worktrees/wt2-repo/preview-worktree')));
    for (const [role, flags] of Object.entries({
      sol: ['--sol'], astra: ['--astra'], luna: ['--luna'],
      review: ['--review', '--sol'], orchestrator: ['--type', 'orchestrate', '--sol'],
    })) {
      const render = invoke(['new', 'preview-' + role, '--to', 'gpt', '--dry-run', '--goal', 'x', ...flags], base);
      assert.equal(render.status, 0, render.stderr);
      assert.match(render.stdout, /references\/operations\.md/);
      if (role === 'orchestrator') assert.match(render.stdout, /可派子步骤/);
      else assert.match(render.stdout, /禁转派，用户无法动手/);
      if (role === 'review') assert.match(render.stdout, /可放行 \/ 不可放行（注明必修数）/);
    }
  });
  test('参数错误输出可复制修正命令且 Mini 本机自动识别', () => {
    const rawRun = (args, extra = {}) => rawSpawnSync(script, args, { encoding: 'utf8', env: { ...env, ...extra }, input: '' });
    // 1. 已在 Mini 上显式指定 --on mini -> 输出可复制修正命令
    const onMiniExplicit = rawRun(['new', 'mini-explicit', '--to', 'gpt', '--on', 'mini', '--goal', '核对路由', '--no-lint'], { FLEET_MACHINE: 'mini' });
    assert.equal(onMiniExplicit.status, 1);
    assert.match(onMiniExplicit.stderr, /已在 Mini 上/);
    assert.match(onMiniExplicit.stderr, /可复制修正命令：fleet-go new mini-explicit --to gpt --on local --goal '核对路由' --no-lint --local-reason '已在Mini本机运行'/);

    // 2. --body 非文件（含超长正文触发 ENAMETOOLONG）-> 替换成 --body - 且不回显非法内容
    const badBody = rawRun(['new', 'bad-body-case', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--body', 'not-a-file-body', '--no-lint']);
    assert.equal(badBody.status, 1);
    assert.match(badBody.stderr, /--body 不是文件路径/);
    assert.match(badBody.stderr, /可复制修正命令：fleet-go new bad-body-case --to gpt --on local --local-reason test --body - --no-lint <<'BRIEF'/);
    assert.doesNotMatch(badBody.stderr, /not-a-file-body/);
    const longBody = rawRun(['new', 'long-body-case', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--body', 'x'.repeat(1200), '--no-lint']);
    assert.equal(longBody.status, 1);
    assert.match(longBody.stderr, /--body 不是文件路径/);
    assert.match(longBody.stderr, /可复制修正命令：fleet-go new long-body-case .*--body - .*<<'BRIEF'/);

    // 3. 同名 brief 已存在 -> 给出新名字的可复制修正命令
    const dupBrief = rawRun(['new', 'one', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--goal', '覆盖', '--no-lint']);
    assert.equal(dupBrief.status, 1);
    assert.match(dupBrief.stderr, /同名 brief 已存在/);
    assert.match(dupBrief.stderr, /可复制修正命令：fleet-go new one-2 --to gpt --on local --local-reason test --goal '覆盖' --no-lint/);

    // 4. --on local 不带 --local-reason 照常放行
    const missingReason = rawRun(['new', 'no-reason-case', '--to', 'gpt', '--on', 'local', '--goal', '本机运行', '--dry-run']);
    assert.equal(missingReason.status, 0, missingReason.stderr);

    // 5. 未知授权块 -> 给出最小权限的可复制修正命令
    const badAuth = rawRun(['new', 'bad-auth-case', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--auth', 'bogus', '--goal', '测试', '--dry-run', '--no-lint']);
    assert.equal(badAuth.status, 1);
    assert.match(badAuth.stderr, /未知授权块：bogus/);
    assert.match(badAuth.stderr, /可复制修正命令：fleet-go new bad-auth-case --to gpt --on local --local-reason test --auth local --goal '测试' --dry-run --no-lint/);

    // 6. 指定报告已存在 -> 给出新报告路径的可复制修正命令
    const existingReport = join(temp, 'occupied-report.md');
    writeFileSync(existingReport, '# existing\n');
    const occupied = rawRun(['new', 'occupied-report-task', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--report', existingReport, '--goal', '测试', '--no-launch', '--no-lint']);
    assert.equal(occupied.status, 1);
    assert.match(occupied.stderr, /指定报告已存在/);
    assert.ok(occupied.stderr.includes(`可复制修正命令：fleet-go new occupied-report-task --to gpt --on local --local-reason test --report ${join(temp, 'occupied-report-2.md')}`), occupied.stderr);

    // 7. 未知场景 -> 给出 --scene none 的可复制修正命令
    const badScene = rawRun(['new', 'bad-scene-case', '--to', 'gpt', '--on', 'local', '--local-reason', 'test', '--scene', 'no-such-scene', '--goal', '测试', '--dry-run', '--no-lint']);
    assert.equal(badScene.status, 1);
    assert.match(badScene.stderr, /未知场景：no-such-scene/);
    assert.match(badScene.stderr, /可复制修正命令：fleet-go new bad-scene-case --to gpt --on local --local-reason test --scene none --goal '测试' --dry-run --no-lint/);

    // 8. 已在 Mini 本机运行（未传 --on）-> 自动识别本机并填好执行位置，不拦截部署动作
    const autoMini = rawRun(['new', 'mini-auto-detect', '--write', fixtureWrites, '--to', 'gpt', '--goal', '在Mini自动识别', '--no-launch', '--no-lint'], { FLEET_MACHINE: 'mini' });
    assert.equal(autoMini.status, 0, autoMini.stderr);
    assert.match(autoMini.stderr, /检测到已在 Mini 本机运行，自动使用 --on local（不放宽授权）/);
    const autoBrief = autoMini.stdout.match(/已生成：(.+)/)[1].trim();
    const autoMeta = JSON.parse(readFileSync(autoBrief.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(autoMeta.on, 'local');
    assert.equal(autoMeta.local_reason, '已在 Mini 本机运行');
    assert.doesNotMatch(readFileSync(autoBrief, 'utf8'), /本机执行偏差：已在 Mini 本机运行/);
    const autoMiniDeploy = rawSpawnSync(script, ['new', 'mini-auto-auth-check', '--to', 'gpt', '--action', '部署', '--goal', '上线', '--dry-run', '--no-lint'], { encoding: 'utf8', env: { ...env, FLEET_MACHINE: 'mini' }, input: '## 入口\n仓库: /tmp\n可写路径: /tmp/example\n' });
    assert.equal(autoMiniDeploy.status, 1, autoMiniDeploy.stderr);
    const autoMiniSkipped = rawSpawnSync(script, ['new', 'mini-auto-auth-check', '--to', 'gpt', '--action', '部署', '--goal', '上线', '--dry-run', '--no-lint'], { encoding: 'utf8', env: { ...env, FLEET_MACHINE: 'mini', FLEET_GATE_SKIP: '测试' }, input: '## 入口\n仓库: /tmp\n可写路径: /tmp/example\n' });
    assert.equal(autoMiniSkipped.status, 0, autoMiniSkipped.stderr);
  });
  test('内建 review-panel 场景自动补只读授权且不自动误匹配普通派单', () => {
    const panel = run(['new', 'search-panel-usage', '--to', 'grok', '--scene', 'review-panel', '--goal', '评审团视角①：search-prod', '--body', '-', '--dry-run'], '## 入口\n仓库: /tmp\n当前卡点：索引器恢复协议反复返工\n');
    assert.equal(panel.status, 0, panel.stderr);
    assert.match(panel.stdout, /## 派单场景 · review-panel/);
    assert.match(panel.stdout, /只读授权（`review`）/);
    assert.match(panel.stdout, /动作: 只读/);
    assert.match(panel.stdout, /严守减法原则/);
    assert.doesNotMatch(panel.stdout, /复核核完全部范围再下结论/);
    const ordinary = run(['new', 'ordinary-work', '--to', 'gpt', '--goal', '评审团讨论后的普通修改', '--body', '-', '--dry-run'], '动作: 改代码\n## 入口\n仓库: /tmp\n可写路径: /tmp/app\n');
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.doesNotMatch(ordinary.stdout, /## 派单场景 · review-panel/);
  });
  test('relaunch 继承上一轮 stages.json 引用供续做读取阶段进度', () => {
    const isolatedRuns = join(temp, 'stage-relaunch-runs');
    mkdirSync(isolatedRuns, { recursive: true });
    writeFileSync(join(isolatedRuns, 'prev-stage-run.stages.json'), JSON.stringify({
      anchor: 'old',
      stages: ['1. 第一阶段', '2. 第二阶段'],
      stage: 0,
      baton: 1,
    }));
    writeFileSync(join(isolatedRuns, 'prev-wait-run.wait-receipt.json'), JSON.stringify({condition:'job:fixture', status:'pending'}));
    writeFileSync(join(isolatedRuns, 'foreign-wait-run.wait-receipt.json'), JSON.stringify({condition:'job:foreign', status:'pending'}));
    const originalMeta = JSON.parse(readFileSync(path.replace(/\.md$/, '.json'), 'utf8'));
    writeFileSync(states, JSON.stringify([
      { runId: 'foreign-wait-run', name: 'one', briefPath: '/different/one.brief.md', taskId:'foreign-task', status: 'stopped', startedAt: '2026-12-03T10:00:00Z' },
      { runId: 'prev-wait-run', name: 'one', briefPath: path, taskId:originalMeta.task_id, status: 'stopped', startedAt: '2026-12-02T10:00:00Z' },
      { runId: 'prev-stage-run', name: 'one', status: 'stopped', startedAt: '2026-12-01T10:00:00Z' }
    ]));
    reset();
    const r = run(['relaunch', 'one'], { AGENT_FLEET_RUNS_DIR: isolatedRuns });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(history().at(-1).args.slice(0,2), ['resume','prev-wait-run']);
    const meta = JSON.parse(readFileSync(path.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(meta.previous_stages_run_id, 'prev-stage-run');
    assert.equal(meta.previous_wait_run_id, 'prev-wait-run');
    writeFileSync(path.replace(/\.md$/, '.json'), JSON.stringify({ ...meta, to: 'gpt', tier: 'astra', model: null, astra: true, sol: false }));
    const migrated = run(['relaunch', 'one'], { AGENT_FLEET_RUNS_DIR: isolatedRuns });
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.deepEqual(history().at(-1).args.slice(0,2), ['resume','prev-wait-run']);
    assert.ok(!history().at(-1).args.includes('--sol'));
    assert.equal(JSON.parse(readFileSync(path.replace(/\.md$/, '.json'), 'utf8')).tier, 'astra');
    const persistent = run(['relaunch', 'one', '--persistent', '--new-session'], { AGENT_FLEET_RUNS_DIR: isolatedRuns });
    assert.equal(persistent.status, 7, persistent.stderr);
    assert.equal(history().at(-1).args[0], 'code');
    assert.ok(history().at(-1).args.includes('--astra'));
    assert.ok(history().at(-1).args.includes('--persistent'));
    writeFileSync(path.replace(/\.md$/, '.json'), JSON.stringify(meta));
    writeFileSync(states, '[]');
  });
  test('worktree 统一根目录命名、run 登记、prune --all 与 migrate dry-run/apply', () => {
    const wtRoot = join(temp, 'custom-wt-root');
    const remote = join(temp, 'lc-remote.git'), repo = join(temp, 'lc-repo');
    const git = (...args) => { const r = rawSpawnSync('git', args, { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git('init', '--bare', remote); git('clone', remote, repo);
    git('-C', repo, 'config', 'user.email', 'test@example.invalid'); git('-C', repo, 'config', 'user.name', 'test');
    git('-C', repo, 'commit', '--allow-empty', '-m', 'init'); git('-C', repo, 'push', '-u', 'origin', 'HEAD');

    const r1 = spawnSync(script, ['new', 'lc-clean', '--to', 'gpt', '--on', 'local', '--goal', 'test', '--write', repo, '--worktree', '--no-launch'], { encoding: 'utf8', env: { ...env, FLEET_WORKTREE_ROOT: wtRoot } });
    assert.equal(r1.status, 0, r1.stderr);
    const bp1 = join(home, '.agent-fleet/reports', new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }), 'lc-clean.brief.md');
    const meta1 = JSON.parse(readFileSync(bp1.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(realpathSync(meta1.worktree.path), realpathSync(join(wtRoot, 'lc-repo', 'lc-clean')));

    // taskIdentity automatically registers worktree into run/queue record
    const ident = taskIdentity({ briefPath: bp1 });
    assert.equal(ident.worktree.path, meta1.worktree.path);
    assert.equal(ident.worktree.branch, meta1.worktree.branch);
    assert.equal(ident.worktreeLocation, 'local');

    // Second task has an unpushed commit -> must be kept by prune --all
    const r2 = spawnSync(script, ['new', 'lc-unmerged', '--to', 'gpt', '--on', 'local', '--goal', 'test', '--write', repo, '--worktree', '--no-launch'], { encoding: 'utf8', env: { ...env, FLEET_WORKTREE_ROOT: wtRoot } });
    assert.equal(r2.status, 0, r2.stderr);
    const bp2 = join(home, '.agent-fleet/reports', new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }), 'lc-unmerged.brief.md');
    const meta2 = JSON.parse(readFileSync(bp2.replace(/\.md$/, '.json'), 'utf8'));
    git('-C', meta2.worktree.path, 'commit', '--allow-empty', '-m', 'unpushed');

    // Bare `worktree prune` without task name or --all must REFUSE (never bulk delete!)
    const barePrune = rawSpawnSync(script, ['worktree', 'prune'], { encoding: 'utf8', env });
    assert.notEqual(barePrune.status, 0);
    assert.match(barePrune.stderr, /需要指定任务名|显式使用 --all/);
    assert.ok(existsSync(meta1.worktree.path));
    assert.ok(existsSync(meta2.worktree.path));

    // `worktree prune --all` defaults to dry-run (without --apply it deletes nothing!)
    const defaultAll = rawSpawnSync(script, ['worktree', 'prune', '--all', '--no-fetch', '--json'], { encoding: 'utf8', env });
    assert.equal(defaultAll.status, 0, defaultAll.stderr);
    const defaultParsed = JSON.parse(defaultAll.stdout);
    assert.equal(defaultParsed.dryRun, true);
    assert.equal(defaultParsed.apply, false);
    assert.ok(defaultParsed.reclaimed.some(x => x.name === 'lc-clean'));
    assert.ok(defaultParsed.kept.some(x => x.name === 'lc-unmerged' && x.reasons.join(' ').includes('未合回')));
    assert.ok(existsSync(meta1.worktree.path));

    // `--apply --dry-run` together: --dry-run still wins
    const bothFlags = rawSpawnSync(script, ['worktree', 'prune', '--all', '--apply', '--dry-run', '--no-fetch', '--json'], { encoding: 'utf8', env });
    assert.equal(bothFlags.status, 0, bothFlags.stderr);
    assert.equal(JSON.parse(bothFlags.stdout).dryRun, true);
    assert.ok(existsSync(meta1.worktree.path));

    // Explicit `worktree prune --all --apply` actually removes only the safe worktree
    const applyAll = rawSpawnSync(script, ['worktree', 'prune', '--all', '--apply', '--no-fetch', '--json'], { encoding: 'utf8', env });
    assert.equal(applyAll.status, 0, applyAll.stderr);
    const applyParsed = JSON.parse(applyAll.stdout);
    assert.equal(applyParsed.dryRun, false);
    assert.equal(applyParsed.apply, true);
    assert.ok(!existsSync(meta1.worktree.path));
    assert.ok(existsSync(meta2.worktree.path));

    // Legacy worktree migrate: detached outside managed root is kept by default; recent safe branch kept by 24h gate, aged safe branch removable
    const detWt = join(temp, 'legacy-det');
    const headSha = git('-C', repo, 'rev-parse', 'HEAD');
    git('-C', repo, 'worktree', 'add', '--detach', detWt, headSha);
    const safeLegacy = join(temp, 'legacy-safe-branch');
    git('-C', repo, 'worktree', 'add', '-b', 'fleet/legacy-safe', safeLegacy, 'origin/main');

    // Default migrate (24h gate + dry-run): both recent safeLegacy and external detWt kept
    const migDefault = rawSpawnSync(script, ['worktree', 'migrate', repo, '--no-fetch', '--json'], { encoding: 'utf8', env });
    assert.equal(migDefault.status, 0, migDefault.stderr);
    const migDefaultData = JSON.parse(migDefault.stdout);
    assert.equal(migDefaultData.summary.safeRemove, 0);
    assert.equal(migDefaultData.summary.appliedRemove, 0);
    assert.ok(migDefaultData.kept.some(x => realpathSync(x.path) === realpathSync(detWt) && x.reasons.join(' ').includes('detached HEAD 默认保留')));
    assert.ok(migDefaultData.kept.some(x => realpathSync(x.path) === realpathSync(safeLegacy) && x.reasons.join(' ').includes('最近 24h 内有改动')));

    // With --min-age-hours 0 dry-run: safeLegacy is marked removable, external detWt STILL kept!
    const migDry = rawSpawnSync(script, ['worktree', 'migrate', repo, '--no-fetch', '--min-age-hours', '0', '--json'], { encoding: 'utf8', env });
    assert.equal(migDry.status, 0, migDry.stderr);
    const migDryData = JSON.parse(migDry.stdout);
    assert.equal(migDryData.summary.safeRemove, 1);
    assert.equal(migDryData.summary.appliedRemove, 0);
    assert.ok(existsSync(safeLegacy));
    assert.ok(existsSync(detWt));

    // With --apply --min-age-hours 0: only safeLegacy removed, external detWt & meta2 preserved
    const migApply = rawSpawnSync(script, ['worktree', 'migrate', repo, '--apply', '--no-fetch', '--min-age-hours', '0', '--json'], { encoding: 'utf8', env });
    assert.equal(migApply.status, 0, migApply.stderr);
    const migApplyData = JSON.parse(migApply.stdout);
    assert.equal(migApplyData.summary.appliedRemove, 1);
    assert.ok(!existsSync(safeLegacy));
    assert.ok(existsSync(detWt));
    assert.ok(existsSync(meta2.worktree.path));
  });
  test('动作含提交/推送/发布但授权为 local（含默认授权）时硬拦不落盘，支持 FLEET_GATE_SKIP 且不误报', () => {
    const gateRe = /缺授权或动作声明/;
    const entry = '## 入口\n仓库: /tmp\n可写路径: /tmp/example\n';
    const preview = (name, extraArgs, input = entry, extraEnv = {}) =>
      spawnSync(script, ['new', name, '--to', 'gpt', '--goal', '检查授权拦截', '--scene', 'none', '--dry-run', ...extraArgs],
        { encoding: 'utf8', env: { ...env, ...extraEnv }, input });

    // 1. 该拦的：--auth local + --action 或正文「动作:」含提交/推送/发布/部署
    for (const [label, extraArgs, input, expected] of [
      ['无仓库时叠加 paid 仍只含 local', ['--auth', 'local,paid', '--action', '提交 推送'], entry, /缺许可/],
      ['--action 提交 推送', ['--auth', 'local', '--action', '提交 推送'], entry, /缺许可/],
      ['--action 改代码 / 本地提交', ['--auth', 'local', '--action', '改代码 / 本地提交'], entry, /提交缺许可/],
      ['--action 提交和推送', ['--auth', 'local', '--action', '提交和推送'], entry, /缺许可/],
      ['--action 发布', ['--auth', 'local', '--action', '发布'], entry, /部署需/],
      ['--action 部署', ['--auth', 'local', '--action', '部署'], entry, /部署需/],
      ['--action 上线', ['--auth', 'local', '--action', '上线'], entry, /部署需/],
      ['--action git commit / push / deploy', ['--auth', 'local', '--action', 'git commit / push / deploy'], entry, /部署需/],
      ['正文 动作: 改代码 提交 推送', ['--auth', 'local', '--body', '-'], '动作: 改代码 提交 推送\n' + entry, /缺许可/],
      ['正文全角冒号 动作：发布', ['--auth', 'local', '--body', '-'], '动作：发布\n' + entry, /部署需/],
    ]) {
      const r = preview('hint-hit', extraArgs, input);
      assert.equal(r.status, 1, `${label} 应被拦，实际 status=${r.status} stderr:\n${r.stderr}`);
      assert.match(r.stderr, gateRe, `${label} 应报缺授权`);
      assert.match(r.stderr, expected, `${label} 命中动作类别`);
      assert.match(r.stderr, /FLEET_GATE_SKIP/, `${label} 应给出跳过出口`);
    }
    // --no-launch 被拦时绝不生成 brief 文件；带 FLEET_GATE_SKIP 时放行且保留原 auth=['local']
    const blockedNoLaunch = spawnSync(script, ['new', 'hint-blocked-local', '--to', 'gpt', '--auth', 'local', '--action', '提交 推送', '--goal', '落盘校验', '--scene', 'none', '--no-launch'],
      { encoding: 'utf8', env, input: entry });
    assert.equal(blockedNoLaunch.status, 1, blockedNoLaunch.stderr);
    assert.equal(blockedNoLaunch.stdout.trim(), '', '被拦不应生成 brief');

    const savedLocal = spawnSync(script, ['new', 'hint-saved-local', '--to', 'gpt', '--auth', 'local', '--action', '提交 推送', '--goal', '落盘校验', '--scene', 'none', '--no-launch'],
      { encoding: 'utf8', env: { ...env, FLEET_GATE_SKIP: '本地演练' }, input: entry });
    assert.equal(savedLocal.status, 0, savedLocal.stderr);
    assert.match(savedLocal.stderr, /已按 FLEET_GATE_SKIP 跳过缺授权拦截/);
    const savedBrief = savedLocal.stdout.match(/已生成：(.+)/)[1].trim();
    assert.deepEqual(JSON.parse(readFileSync(savedBrief.replace(/\.md$/, '.json'), 'utf8')).auth, ['local']);

    // 2. 不该拦的：非提交/推送/发布动作（含否定写法）或授权已含对应能力
    for (const [label, extraArgs, input] of [
      ['local + 只读', ['--auth', 'local', '--action', '只读'], entry],
      ['local + 改代码', ['--auth', 'local', '--action', '改代码'], entry],
      ['local + 本地修改', ['--auth', 'local', '--action', '本地修改'], entry],
      ['local + 改代码 / 本地修改', ['--auth', 'local', '--action', '改代码 / 本地修改'], entry],
      ['local + 括号否定', ['--auth', 'local', '--action', '改代码（不提交、不推送）'], entry],
      ['local + 否定前缀', ['--auth', 'local', '--action', '改代码 / 不提交 / 不推送 / 不发布 / 暂不提交'], entry],
      ['local + 否定连词', ['--auth', 'local', '--action', '改代码 / 不提交和推送'], entry],
      ['local + 付费', ['--auth', 'local', '--action', '付费'], entry],
      ['local + 空动作', ['--auth', 'local'], entry],
      ['local + 正文本地修改', ['--auth', 'local', '--body', '-'], '动作: 改代码 / 本地修改\n' + entry],
      ['local-commit + 提交推送', ['--auth', 'local-commit', '--action', '改代码 / 本地提交 / 推送'], entry],
      ['local,local-commit 归一', ['--auth', 'local,local-commit', '--action', '提交 推送'], entry],
      ['deploy-test + 提交推送发布', ['--auth', 'deploy-test', '--deploy-target', 'fixture-test', '--action', '改代码 / 本地提交 / 推送 / 部署'], entry],
      ['local,deploy-test 归一', ['--auth', 'local,deploy-test', '--deploy-target', 'fixture-test', '--action', '提交 推送'], entry],
      ['deploy-prod + 提交推送发布', ['--auth', 'deploy-prod', '--deploy-target', 'fixture-prod', '--action', '改代码 / 本地提交 / 推送 / 发布'], entry],
      ['local,deploy-prod 归一', ['--auth', 'local,deploy-prod', '--deploy-target', 'fixture-prod', '--action', '提交 推送'], entry],
      ['local-commit,deploy-prod', ['--auth', 'local-commit,deploy-prod', '--deploy-target', 'fixture-prod', '--action', '提交 推送 发布'], entry],
      ['review 授权 + 提交', ['--auth', 'review', '--action', '提交'], entry],
    ]) {
      const r = preview('hint-miss', extraArgs, input);
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, gateRe, `${label} 不应误拦，实际 stderr:\n${r.stderr}`);
    }

    // 3. 默认授权（省略 --auth 即 local）同样拦截并可跳过
    const defHitCli = preview('hint-default-cli', ['--action', '提交 推送']);
    assert.equal(defHitCli.status, 1, defHitCli.stderr);
    assert.match(defHitCli.stderr, gateRe);

    const defHitBody = preview('hint-default-body', ['--body', '-'], '动作: 改代码 / 本地提交 / 推送\n' + entry);
    assert.equal(defHitBody.status, 1, defHitBody.stderr);
    assert.match(defHitBody.stderr, gateRe);

    const defMiss = preview('hint-default-miss', ['--action', '改代码 / 本地修改']);
    assert.equal(defMiss.status, 0, defMiss.stderr);
    assert.match(defMiss.stdout, /本地开发授权（`local`）/);

    const nonStrict = spawnSync(script, ['new', 'hint-nonstrict', '--to', 'gpt', '--action', '提交 推送', '--goal', '常规环境检查', '--scene', 'none', '--dry-run'],
      { encoding: 'utf8', env: { ...env, FLEET_STRICT: '' }, input: entry });
    assert.equal(nonStrict.status, 1, nonStrict.stderr);
    assert.match(nonStrict.stderr, gateRe);
  });
  test('前置四步检测：dry-run 顶部列四步清单，缺段打一行提示并写入台账元数据，不拦截', () => {
    const preview = (name, bodyText) =>
      spawnSync(script, ['new', name, '--to', 'gpt', '--goal', '测前置流程', '--scene', 'none', '--body', '-', '--dry-run'],
        { encoding: 'utf8', env, input: bodyText });
    // 1. 全缺：顶部四步清单 4 个 [✗]，打一行缺段提示，退出 0 不拦截
    const missAll = preview('pf-miss-all', '## 背景\n只写了背景。\n## 入口\n仓库: /tmp\n');
    assert.equal(missAll.status, 0, missAll.stderr);
    assert.ok(missAll.stderr.trimStart().startsWith('前置四步清单'), `dry-run 顶部应先列四步清单，实际：\n${missAll.stderr}`);
    assert.equal((missAll.stderr.match(/\[✗\]/g) || []).length, 4);
    assert.match(missAll.stderr, /提示：brief 缺前置流程（需求分析、拆解、抽象、许愿目标），已记台账「前置流程：缺」；不拦截继续派发。/);

    // 2. 仅写许愿目标：1 个 [✓] + 3 个 [✗]，提示只列缺失 3 段
    const partial = preview('pf-partial', '## 许愿目标\n1. 耗时降到 1/100（先测基线）。\n');
    assert.equal(partial.status, 0, partial.stderr);
    assert.equal((partial.stderr.match(/\[✓\]/g) || []).length, 1);
    assert.equal((partial.stderr.match(/\[✗\]/g) || []).length, 3);
    assert.match(partial.stderr, /提示：brief 缺前置流程（需求分析、拆解、抽象），已记台账「前置流程：缺」；不拦截继续派发。/);

    // 3. 四段齐全（分写 & 合写「拆解与抽象」）：4 个 [✓]，无缺失提示
    const full4 = '## 需求分析\n受益人：用户；回报：效率 100 倍。\n## 拆解\n步骤 A→B。\n## 抽象\n根因：手工重复。\n## 许愿目标\n1. 耗时降到 1/100（先测基线）。\n';
    const okSeparate = preview('pf-ok-sep', full4);
    assert.equal(okSeparate.status, 0, okSeparate.stderr);
    assert.equal((okSeparate.stderr.match(/\[✓\]/g) || []).length, 4);
    assert.doesNotMatch(okSeparate.stderr, /brief 缺前置流程/);

    const combined = '## 需求分析\n受益人：用户；回报：100 倍。\n## 拆解与抽象\n根因：缺统一入口。\n## 许愿目标（硬性要求，必须做到）\n1. 耗时降到 1/100（先测基线）。\n';
    const okCombined = preview('pf-ok-comb', combined);
    assert.equal(okCombined.status, 0, okCombined.stderr);
    assert.equal((okCombined.stderr.match(/\[✓\]/g) || []).length, 4);
    assert.doesNotMatch(okCombined.stderr, /brief 缺前置流程/);

    // 4. 空标题、围栏内标题、样板「许愿式高目标」不误算通过
    const fakeBody = '## 需求分析\n## 拆解\n```md\n## 抽象\n假内容\n```\n## 许愿式高目标\n样板标题不算。\n';
    const fakeRes = preview('pf-fake', fakeBody);
    assert.equal(fakeRes.status, 0, fakeRes.stderr);
    assert.match(fakeRes.stderr, /提示：brief 缺前置流程（需求分析、抽象、许愿目标），已记台账「前置流程：缺」；不拦截继续派发。/);

    // 5. --no-launch 落盘元数据记录 preflow 与 preflow_missing（不打印 dry-run 四步清单）
    const saveMiss = spawnSync(script, ['new', 'pf-save-miss', '--to', 'gpt', '--goal', '落盘缺段', '--scene', 'none', '--body', '-', '--no-launch'],
      { encoding: 'utf8', env, input: '## 背景\n普通任务\n' });
    assert.equal(saveMiss.status, 0, saveMiss.stderr);
    assert.doesNotMatch(saveMiss.stderr, /前置四步清单/);
    assert.match(saveMiss.stderr, /已记台账「前置流程：缺」/);
    const missBrief = saveMiss.stdout.match(/已生成：(.+)/)[1].trim();
    const missMeta = JSON.parse(readFileSync(missBrief.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(missMeta.preflow, '前置流程：缺');
    assert.deepEqual(missMeta.preflow_missing, ['需求分析', '拆解', '抽象', '许愿目标']);

    const saveOk = spawnSync(script, ['new', 'pf-save-ok', '--to', 'gpt', '--goal', '落盘齐全', '--scene', 'none', '--body', '-', '--no-launch'],
      { encoding: 'utf8', env, input: full4 });
    assert.equal(saveOk.status, 0, saveOk.stderr);
    assert.doesNotMatch(saveOk.stderr, /brief 缺前置流程/);
    const okBrief = saveOk.stdout.match(/已生成：(.+)/)[1].trim();
    const okMeta = JSON.parse(readFileSync(okBrief.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(okMeta.preflow, '前置流程：全');
    assert.deepEqual(okMeta.preflow_missing, []);
  });
  test('VERIFY 有具体命令和负向预期才消提示，缺项写入台账', () => {
    const cases = [
      ['blank', '## VERIFY\n', true],
      ['word', '## VERIFY\n断言、反例\n', true],
      ['heading', '## VERIFY\n~~~md\n### assert.equal(result, 0)，反例必须失败\n~~~\n', true],
      ['positive', '## VERIFY\n执行 `pnpm test`，退出 0。\n', true],
      ['both', '## VERIFY\n执行 `pnpm test`，退出 0。\n越权样本应拒绝提交，退出非零。\n', false],
    ];
    for (const [label, input, missing] of cases) {
      const r = spawnSync(script, ['new', 'verify-' + label, '--to', 'gpt', '--auth', 'local-commit',
        '--action', '实现', '--goal', '验证退化', '--body', '-', '--no-launch'], { encoding: 'utf8', env, input });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr.includes('正文 VERIFY 缺'), missing, label);
      const briefPath = r.stdout.match(/已生成：(.+)/)[1].trim();
      const row = buildRow({ runId: label, briefPath, startedAt: new Date().toISOString() }, new LedgerIndex());
      assert.equal(row.verifyMissing, missing, label);
    }
  });
  test('按实际 cwd 去掉 Codex 自动加载规则，按任务口径挂文档并消软链重复', () => {
    const repo = join(temp, 'context-topic-fixture');
    mkdirSync(join(repo, '.agent-fleet'), { recursive: true });
    mkdirSync(join(repo, '.rankup/infra'), { recursive: true });
    for (const path of ['AGENTS.md', 'project-notes.md', '.rankup/infra/dev-workflow.md',
      '.rankup/infra/alerts.md', '.rankup/decisions.md']) writeFileSync(join(repo, path), 'fixture');
    symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
    writeFileSync(join(repo, '.agent-fleet/context-map.json'), JSON.stringify({ documents: ['project-notes.md', 'CLAUDE.md'] }));
    const input = `## 入口\n仓库: ${repo}\n`;
    const preview = (cwd, goal, to = 'gpt', extraEnv = {}) => spawnSync(script, ['new', 'context-preview', '--to', to,
      '--goal', goal, '--body', '-', '--dry-run', '--no-lint'], { encoding: 'utf8', env: { ...env, ...extraEnv }, cwd, input });
    const inspection = preview(repo, '读仓库');
    assert.equal(inspection.status, 0, inspection.stderr);
    assert.match(inspection.stdout, /project-notes\.md/);
    assert.doesNotMatch(inspection.stdout, /(?:AGENTS|CLAUDE|dev-workflow|alerts|decisions)\.md/);
    for (const scoped of [preview(temp, '读仓库'), preview(repo, '读仓库', 'gemini')]) {
      assert.equal(scoped.status, 0, scoped.stderr);
      assert.match(scoped.stdout, /AGENTS\.md/);
      assert.doesNotMatch(scoped.stdout, /CLAUDE\.md/);
    }
    const incident = preview(repo, '处理告警并部署，核对已定决策', 'gpt', { FLEET_GATE_SKIP: '测试上下文' });
    assert.equal(incident.status, 0, incident.stderr);
    for (const path of ['dev-workflow', 'alerts', 'decisions']) assert.ok(incident.stdout.includes(path + '.md'));
    writeFileSync(join(repo, 'AGENTS.override.md'), 'override fixture');
    assert.match(preview(repo, '读仓库').stdout, /AGENTS\.md/);
  });
  test('Codex 默认与回退，持久档重派和非法组合', () => {
    const args = ['new', 'effort-policy', '--to', 'gpt', '--goal', '检查推理档'];
    assert.match(run([...args, '--dry-run'], { FLEET_CODEX_EFFORT: '' }).stderr, /模型：terra .*effort high/);
    assert.match(run([...args, '--dry-run'], { FLEET_CODEX_EFFORT: 'high' }).stderr, /effort high/);
    assert.match(run([...args, '--medium', '--dry-run'], { FLEET_CODEX_EFFORT: 'high' }).stderr, /effort medium/);
    for (const [flags, tier, effort] of [
      [['--level', 'L3'], 'sol', 'high'],
      [['--type', 'debug'], 'sol', 'high'],
      [['--auth', 'review', '--action', '只读'], 'terra', 'high'],
      [['--review', '--level', 'L4'], 'sol', 'medium'],
      [['--for', 'missing-maker'], 'sol', 'medium'],
      [['--type', 'review'], 'sol', 'medium'],
      [['--type', 'incident', '--terra', '--low'], 'terra', 'low'],
      [['--review', '--astra', '--xhigh'], 'astra', 'xhigh'],
    ]) {
      const result = run([...args, ...flags, '--dry-run'], { FLEET_CODEX_EFFORT: '' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, new RegExp(`模型：${tier} .*effort ${effort}`));
    }
    const configuredReview = run([...args, '--review', '--dry-run'], { FLEET_CODEX_EFFORT: 'high' });
    assert.match(configuredReview.stderr, /effort high/);
    const dotenv = join(home, '.agent-fleet', '.env');
    mkdirSync(join(home, '.agent-fleet'), { recursive: true });
    writeFileSync(dotenv, 'FLEET_CODEX_EFFORT=high\n');
    try {
      for (const [flags, override, expected] of [
        [[], undefined, 'high'],
        [['--medium'], undefined, 'medium'],
        [[], 'xhigh', 'xhigh'],
      ]) {
        const result = run([...args, ...flags, '--dry-run'], { FLEET_CODEX_EFFORT: override });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, new RegExp(`effort ${expected}`));
      }
    } finally {
      rmSync(dotenv);
    }
    for (const flags of [['--sol', '--persistent'], ['--persistent', '--medium']]) {
      const r = run([...args, ...flags, '--dry-run']);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /仅支持 Astra|不能同用/);
    }
    for (const flag of ['--medium', '--persistent']) {
      const r = run(['new', 'effort-noncodex', '--to', 'gemini', flag, '--goal', '检查推理档', '--dry-run']);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /仅用于 --to gpt/);
    }
    const saved = run([...args, '--persistent', '--no-launch']);
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stderr, /可自动执行的 VERIFY/);
    reset();
    assert.equal(run(['relaunch', 'effort-policy', '--new-session']).status, 7);
    assert.ok(history().at(-1).args.includes('--astra'));
    assert.ok(history().at(-1).args.includes('--persistent'));
    assert.equal(run(['relaunch', 'effort-policy', '--persistent', '--new-session']).status, 7);
    assert.ok(history().at(-1).args.includes('--astra'));
    assert.ok(history().at(-1).args.includes('--persistent'));
    reset();
    assert.equal(run(['relaunch', 'effort-policy', '--sol', '--medium', '--new-session']).status, 7);
    assert.ok(history().at(-1).args.includes('--medium'));
    assert.ok(!history().at(-1).args.includes('--persistent'));
  });
  test('复核授权回归：只读、组合收窄、规则入口与隐式项目', () => {
    // 1. 只读与单独 paid 新建/重派刷新不产生可写路径；4 种组合授权收窄后旧档/目标/旧路径一并消失。
    const proj = join(temp, 'slim-r3-proj');
    mkdirSync(join(proj, '.agent-fleet'), { recursive: true });
    writeFileSync(join(proj, '.agent-fleet/handbook.md'), '# 项目手册\n测试隐式加载\n');
    writeFileSync(join(proj, '.agent-fleet/project.json'), JSON.stringify({
      deployTargets: { 't1': { tier: 'test', label: '测试机' }, 'p1': { tier: 'prod', label: '生产环境' } },
    }));
    const roBody = join(temp, 'ro-refresh-body.md');
    writeFileSync(roBody, '核对配置第一版\n');
    const roNew = spawnSync(script, ['new', 'ro-r3', '--to', 'gpt', '--auth', 'review', '--body', roBody, '--no-launch', '--no-lint'], { encoding: 'utf8', env, cwd: proj });
    assert.equal(roNew.status, 0, roNew.stderr);
    const roBp = roNew.stdout.match(/已生成：(.+)/)[1].trim();
    const roTxt = readFileSync(roBp, 'utf8');
    assert.doesNotMatch(roTxt, /可写路径/);
    assert.match(roTxt, /禁 git 写入、部署、付费及远程写入/);
    assert.ok(roTxt.includes(join(proj, '.agent-fleet/handbook.md')), '当前目录隐式匹配项目手册');
    writeFileSync(roBody, '核对配置第二版\n');
    const roRelaunch = spawnSync(script, ['relaunch', 'ro-r3', '--on', 'local', '--local-reason', 'test'], { encoding: 'utf8', env, cwd: proj });
    assert.equal(roRelaunch.status, 7, roRelaunch.stderr);
    assert.match(readFileSync(roBp, 'utf8'), /核对配置第二版/);
    assert.doesNotMatch(readFileSync(roBp, 'utf8'), /可写路径/, '重派刷新不得为只读单注入可写路径');

    const paidOnly = run(['new', 'paid-r3', '--to', 'gpt', '--auth', 'paid', '--goal', '付费校验', '--dry-run']);
    assert.equal(paidOnly.status, 0, paidOnly.stderr);
    assert.doesNotMatch(paidOnly.stdout, /可写路径/, '单独 paid 不授项目写权');
    assert.match(paidOnly.stdout, /优先复用已有结果，失败先查因再换策/);

    for (const [idx, [combo, extra]] of [
      ['local-commit,paid', ['--write', proj]],
      ['paid,local-commit', ['--write', proj]],
      ['deploy-test,paid', ['--project', proj, '--deploy-target', 't1', '--write', proj]],
      ['deploy-prod,paid', ['--project', proj, '--deploy-target', 'p1', '--write', proj]],
    ].entries()) {
      const name = `narrow-r3-${idx}`;
      const cr = run(['new', name, '--to', 'gpt', '--auth', combo, '--goal', '组合收窄', '--no-launch', ...extra]);
      assert.equal(cr.status, 0, combo + cr.stderr);
      const cbp = cr.stdout.match(/已生成：(.+)/)[1].trim();
      const am = run(['amend', name, '收窄为只读', '--auth', 'review', '--action', '只读']);
      assert.equal(am.status, 0, combo + am.stderr);
      const after = readFileSync(cbp, 'utf8');
      assert.match(after, /只读授权（`review`）/);
      for (const stale of ['付费验证授权', '本地开发授权', '测试环境部署授权', '发布全流程授权', '部署目标:', '可写路径:']) {
        assert.ok(!after.includes(stale), `${combo} 收窄后不应残留 ${stale}`);
      }
      assert.ok(!after.split(/\r?\n/).includes(`- ${proj}`), combo + ' 收窄后不应残留独立项目路径');
      const cmeta = JSON.parse(readFileSync(cbp.replace(/\.md$/, '.json'), 'utf8'));
      assert.deepEqual(cmeta.auth, ['review']);
      assert.deepEqual(cmeta.writes, []);
    }

    // 2. 必读入口为绝对路径且可从空目录打开；5 项安全动作直达 brief。
    const emptyDir = join(temp, 'empty-r3'); mkdirSync(emptyDir);
    const lc = spawnSync(script, ['new', 'safe-r3', '--to', 'gpt', '--auth', 'local-commit', '--goal', '安全检查', '--dry-run'], { encoding: 'utf8', env, cwd: emptyDir });
    assert.equal(lc.status, 0, lc.stderr);
    const opsRef = lc.stdout.match(/先读 (\S+operations\.md)/)?.[1];
    assert.ok(opsRef && opsRef.startsWith('/') && existsSync(opsRef), `必读入口须为可读绝对路径：${opsRef}`);
    for (const token of ['改前 git status', '/tmp/safe-r3/']) {
      assert.ok(lc.stdout.includes(token), `安全动作缺失：${token}`);
    }

    // 3. 生产部署授权可预览。
    const prod = run(['new', 'prod-r3', '--to', 'gpt', '--auth', 'deploy-prod', '--project', proj, '--deploy-target', 'p1', '--goal', '发布', '--dry-run']);
    assert.equal(prod.status, 0, prod.stderr);
    // 4. 只读复核可预览。
    const roAct = run(['new', 'ro-act-r3', '--to', 'gpt', '--auth', 'review', '--action', '只读', '--goal', '独立复核', '--dry-run']);
    assert.equal(roAct.status, 0, roAct.stderr);
  });
  test('有效授权单一真源：只读三类预览、改动作、权限往返保单文件上限、文件重派与重名标题隔离', () => {
    const proj = join(temp, 'slim-r4-proj');
    mkdirSync(join(proj, '.agent-fleet'), { recursive: true });
    writeFileSync(join(proj, '.agent-fleet/project.json'), JSON.stringify({
      deployTargets: { t1: { tier: 'test', label: '测试机' }, p1: { tier: 'prod', label: '生产环境' } },
    }));
    writeFileSync(join(proj, 'a.txt'), 'hello\n');
    const nonStrictEnv = { ...env, FLEET_STRICT: '' };
    const runNs = (args, input = '') => spawnSync(script, args, { encoding: 'utf8', env: nonStrictEnv, input });
    const forbiddenWriteTokens = [
      '本地开发授权', '允许在指定工作区修改文件', '允许在本地分支提交',
      '测试环境部署授权', '发布全流程授权', '付费验证授权', '部署目标:', '可写路径:',
    ];

    // 1. 三类预览 + 扩展组合：只读动作/复核配可写档时，正文与元数据统一走有效授权，绝不出现相反许可。
    for (const [label, args, expectAuth] of [
      ['仅 --action 只读（默认 local）', ['new', 'r4-p1', '--to', 'gpt', '--action', '只读', '--goal', '检查', '--dry-run'], 'review'],
      ['--review 配 local-commit', ['new', 'r4-p2', '--to', 'gpt', '--review', '--auth', 'local-commit', '--goal', '复核', '--dry-run'], 'review'],
      ['--action 只读 配 deploy-test + t1', ['new', 'r4-p3', '--to', 'gpt', '--action', '只读', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--goal', '检查', '--dry-run'], 'review'],
      ['--action 只读 配 deploy-prod,paid + p1', ['new', 'r4-p4', '--to', 'gpt', '--action', '只读', '--auth', 'deploy-prod,paid', '--project', proj, '--deploy-target', 'p1', '--goal', '检查', '--dry-run'], 'review'],
      ['--action 只读 配 local-commit,readonly-web', ['new', 'r4-p5', '--to', 'gpt', '--action', '只读', '--auth', 'local-commit,readonly-web', '--goal', '检查', '--dry-run'], 'readonly-web'],
    ]) {
      const r = runNs(args);
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`只读授权（\`${expectAuth}\`）`), `${label} 应渲染有效只读授权`);
      assert.match(r.stdout, /禁 git 写入、部署、付费及远程写入/, label);
      for (const bad of forbiddenWriteTokens) {
        assert.ok(!r.stdout.includes(bad), `${label} 不应含相反许可 ${bad}`);
      }
      assert.doesNotMatch(r.stdout, /^授权块：/m, `${label} 不应残留 deploy 授权块前缀`);
    }
    // 落盘元数据同样由有效授权派生，且天生只读单后续仅改动作到改代码不得越权升级回 deploy-test。
    const bornRo = runNs(['new', 'r4-born-ro', '--to', 'gpt', '--action', '只读', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--write', join(proj, 'a.txt'), '--goal', '只读检查', '--no-launch']);
    assert.equal(bornRo.status, 0, bornRo.stderr);
    const bornRoBp = bornRo.stdout.match(/已生成：(.+)/)[1].trim();
    const bornRoMeta = JSON.parse(readFileSync(bornRoBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(bornRoMeta.auth, ['review']);
    assert.equal(bornRoMeta.deploy_target, null);
    assert.deepEqual(bornRoMeta.writes, []);
    const bornRoTxt = readFileSync(bornRoBp, 'utf8');
    for (const bad of forbiddenWriteTokens) assert.ok(!bornRoTxt.includes(bad), `落盘天生只读单不应含 ${bad}`);
    assert.equal(runNs(['amend', 'r4-born-ro', '改为改代码动作', '--action', '改代码']).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(bornRoBp.replace(/\.md$/, '.json'), 'utf8')).auth, ['review'], '天生只读单仅改动作不得自行升级回写/部署权限');

    // 正文声明「动作: 只读」配 local-commit 同样生效。
    const bodyRo = runNs(['new', 'r4-body-ro', '--to', 'gpt', '--auth', 'local-commit', '--body', '-', '--dry-run'], `动作: 只读\n## 入口\n仓库: ${proj}\n可写路径: ${proj}/a.txt\n`);
    assert.equal(bodyRo.status, 0, bodyRo.stderr);
    assert.match(bodyRo.stdout, /只读授权（`review`）/);
    for (const bad of forbiddenWriteTokens) assert.ok(!bodyRo.stdout.includes(bad), `正文只读不应含 ${bad}`);

    // 2. 原本可提交/可部署的单仅 amend --action 只读：正文、部署目标、路径、元数据全量收窄。
    const dtTask = runNs(['new', 'r4-dt-narrow', '--to', 'gpt', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--action', '部署', '--write', join(proj, 'a.txt'), '--goal', '测试部署', '--no-launch']);
    assert.equal(dtTask.status, 0, dtTask.stderr);
    const dtBp = dtTask.stdout.match(/已生成：(.+)/)[1].trim();
    const dtNarrow = runNs(['amend', 'r4-dt-narrow', '先改只读排查', '--action', '只读']);
    assert.equal(dtNarrow.status, 0, dtNarrow.stderr);
    const dtAfter = readFileSync(dtBp, 'utf8');
    assert.match(dtAfter, /只读授权（`review`）/);
    for (const bad of [...forbiddenWriteTokens, `- ${join(proj, 'a.txt')}`]) {
      assert.ok(!dtAfter.includes(bad), `deploy-test 仅改动作只读后不应残留 ${bad}`);
    }
    const dtMeta = JSON.parse(readFileSync(dtBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(dtMeta.auth, ['review']);
    assert.equal(dtMeta.deploy_target, null);
    assert.deepEqual(dtMeta.writes, []);
    const dtMergeRefused = runNs(['merge-test-pr', 'r4-dt-narrow', '1', '--head', 'a'.repeat(40)]);
    assert.equal(dtMergeRefused.status, 1);
    assert.match(dtMergeRefused.stderr, /没有 deploy-test 授权/);

    // 3. 权限往返（改代码 → 只读 → 改代码 → 改正文重派）：单文件写路径上限 a.txt 不得扩大为整个仓库。
    const rtBody = join(temp, 'r4-roundtrip.body.md');
    writeFileSync(rtBody, `## 入口\n仓库: ${proj}\n\n第一版说明\n`);
    const rtNew = runNs(['new', 'r4-rt', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码', '--write', join(proj, 'a.txt'), '--body', rtBody, '--no-launch']);
    assert.equal(rtNew.status, 0, rtNew.stderr);
    const rtBp = rtNew.stdout.match(/已生成：(.+)/)[1].trim();
    assert.equal(runNs(['amend', 'r4-rt', '先只读', '--action', '只读']).status, 0);
    const rtRoTxt = readFileSync(rtBp, 'utf8');
    assert.match(rtRoTxt, /只读授权（`review`）/);
    for (const bad of [...forbiddenWriteTokens, `- ${join(proj, 'a.txt')}`]) {
      assert.ok(!rtRoTxt.includes(bad), `往返只读态不应含 ${bad}`);
    }
    assert.equal(runNs(['amend', 'r4-rt', '改回改代码', '--action', '改代码']).status, 0);
    const rtBackTxt = readFileSync(rtBp, 'utf8');
    assert.match(rtBackTxt, /本地开发授权（`local-commit`）/);
    assert.ok(rtBackTxt.includes(`可写路径: ${join(proj, 'a.txt')}`), '往返改回改代码后入口应恢复单文件上限');
    assert.ok(!new RegExp(`可写路径: ${proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\n|$)`).test(rtBackTxt), '入口可写路径不得扩大成整个仓库');
    assert.ok(rtBackTxt.includes(`- ${join(proj, 'a.txt')}`), '工具允许范围应恢复单文件上限');
    const rtBackMeta = JSON.parse(readFileSync(rtBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(rtBackMeta.auth, ['local-commit']);
    assert.deepEqual(rtBackMeta.writes, [join(proj, 'a.txt')]);
    writeFileSync(rtBody, `## 入口\n仓库: ${proj}\n\n第二版说明\n`);
    const rtRel = runNs(['relaunch', 'r4-rt']);
    assert.equal(rtRel.status, 7, rtRel.stderr);
    const rtRelTxt = readFileSync(rtBp, 'utf8');
    assert.match(rtRelTxt, /第二版说明/);
    assert.ok(rtRelTxt.includes(`可写路径: ${join(proj, 'a.txt')}`), '改正文重派后仍须保持单文件上限');
    assert.ok(!new RegExp(`可写路径: ${proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\n|$)`).test(rtRelTxt), '改正文重派后入口不得扩大成整个仓库');
    assert.ok(rtRelTxt.includes(`- ${join(proj, 'a.txt')}`), '改正文重派后允许范围仍保单文件上限');
    const rtRelMeta = JSON.parse(readFileSync(rtBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(rtRelMeta.writes, [join(proj, 'a.txt')]);
    assert.deepEqual(rtRelMeta.object.writes, [join(proj, 'a.txt')]);

    // 显式 --auth review 收窄后，仅改动作到改代码不越权；显式再授 local-commit 时仍保留单文件上限。
    assert.equal(runNs(['amend', 'r4-rt', '显式收窄', '--auth', 'review', '--action', '只读']).status, 0);
    assert.equal(runNs(['amend', 'r4-rt', '仅改动作', '--action', '改代码']).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(rtBp.replace(/\.md$/, '.json'), 'utf8')).auth, ['review']);
    assert.equal(runNs(['amend', 'r4-rt', '显式恢复', '--auth', 'local-commit', '--action', '改代码']).status, 0);
    assert.ok(readFileSync(rtBp, 'utf8').includes(`可写路径: ${join(proj, 'a.txt')}`));
    assert.deepEqual(JSON.parse(readFileSync(rtBp.replace(/\.md$/, '.json'), 'utf8')).writes, [join(proj, 'a.txt')]);

    // 4. 文件重派：正文里把「动作: 改代码」改成「动作: 只读」后 relaunch，有效授权/部署目标/路径同步收窄。
    const fileActBody = join(temp, 'r4-file-action.body.md');
    writeFileSync(fileActBody, `动作: 部署\n## 入口\n仓库: ${proj}\n可写路径: ${join(proj, 'a.txt')}\n\n第一版\n`);
    const faNew = runNs(['new', 'r4-file-act', '--to', 'gpt', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--write', join(proj, 'a.txt'), '--body', fileActBody, '--no-launch']);
    assert.equal(faNew.status, 0, faNew.stderr);
    const faBp = faNew.stdout.match(/已生成：(.+)/)[1].trim();
    writeFileSync(fileActBody, `动作: 只读\n## 入口\n仓库: ${proj}\n可写路径: ${join(proj, 'a.txt')}\n\n第二版改为只读\n`);
    const faRel = runNs(['relaunch', 'r4-file-act']);
    assert.equal(faRel.status, 7, faRel.stderr);
    const faTxt = readFileSync(faBp, 'utf8');
    assert.match(faTxt, /第二版改为只读/);
    assert.match(faTxt, /只读授权（`review`）/);
    for (const bad of [...forbiddenWriteTokens, `- ${join(proj, 'a.txt')}`]) {
      assert.ok(!faTxt.includes(bad), `文件重派切只读后不应残留 ${bad}`);
    }
    const faMeta = JSON.parse(readFileSync(faBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.deepEqual(faMeta.auth, ['review']);
    assert.equal(faMeta.deploy_target, null);
    assert.deepEqual(faMeta.writes, []);

    // 5. 正文自带同名「## 授权与边界」与「## 允许范围」标题：只替换工具生成区域并同步正文快照，刷新成功。
    const dupBody = join(temp, 'r4-dup-headings.body.md');
    writeFileSync(dupBody, `## 授权与边界\n正文自带授权说明\n\n## 允许范围\n正文自带允许范围说明\n\n## 入口\n仓库: ${proj}\n`);
    const dupNew = runNs(['new', 'r4-dup', '--to', 'gpt', '--auth', 'local-commit', '--action', '改代码', '--write', join(proj, 'a.txt'), '--body', dupBody, '--no-launch']);
    assert.equal(dupNew.status, 0, dupNew.stderr);
    const dupBp = dupNew.stdout.match(/已生成：(.+)/)[1].trim();
    const dupAm = runNs(['amend', 'r4-dup', '收窄为只读', '--auth', 'review', '--action', '只读']);
    assert.equal(dupAm.status, 0, dupAm.stderr);
    const dupTxt = readFileSync(dupBp, 'utf8');
    assert.match(dupTxt, /只读授权（`review`）/, '外层工具授权块必须收窄为只读');
    assert.doesNotMatch(dupTxt, /本地开发授权（`local-commit`）|允许在本地分支提交/, '外层旧提交许可不得残留');
    assert.ok(dupTxt.includes('## 授权与边界\n正文自带授权说明'), '正文自带「## 授权与边界」不得被误覆盖');
    assert.ok(dupTxt.includes('## 允许范围\n正文自带允许范围说明'), '正文自带「## 允许范围」不得被误覆盖');
    assert.ok(!dupTxt.includes(`- ${join(proj, 'a.txt')}`), '底部工具生成的「## 允许范围」必须收窄掉项目写路径');
    assert.doesNotMatch(dupTxt, /可写路径:/, '入口可写路径必须移除');
    writeFileSync(dupBody, `## 授权与边界\n正文自带授权说明（第二版）\n\n## 允许范围\n正文自带允许范围说明（第二版）\n\n## 入口\n仓库: ${proj}\n`);
    const dupRel = runNs(['relaunch', 'r4-dup']);
    assert.equal(dupRel.status, 7, dupRel.stderr);
    const dupRelTxt = readFileSync(dupBp, 'utf8');
    assert.match(dupRelTxt, /正文自带授权说明（第二版）/);
    assert.match(dupRelTxt, /正文自带允许范围说明（第二版）/);
    assert.match(dupRelTxt, /只读授权（`review`）/);
    assert.ok(!dupRelTxt.includes(`- ${join(proj, 'a.txt')}`));
  });
  test('显式动作修订独立于正文持久生效：保留/删除/改回动作三类重派与 9 组对照及纯正文沿用', () => {
    const proj = join(temp, 'slim-r5-proj');
    mkdirSync(join(proj, '.agent-fleet'), { recursive: true });
    writeFileSync(join(proj, '.agent-fleet/project.json'), JSON.stringify({
      deployTargets: { t1: { tier: 'test', label: '测试机' }, p1: { tier: 'prod', label: '生产环境' } },
    }));
    const singleFile = join(proj, 'a.txt');
    writeFileSync(singleFile, 'hello\n');
    const nonStrictEnv = { ...env, FLEET_STRICT: '' };
    const runNs = (args, input = '') => spawnSync(script, args, { encoding: 'utf8', env: nonStrictEnv, input });
    const combos = [
      {
        key: 'lc', auth: 'local-commit', expectAuth: ['local-commit'], expectTarget: null,
        action: '改代码', expectActions: ['改代码'], extra: [],
        bad: ['本地开发授权', '允许在本地分支提交', '可写路径:', `- ${singleFile}`],
        good: ['本地开发授权（`local-commit`）', `可写路径: ${singleFile}`, `- ${singleFile}`],
      },
      {
        key: 'dt', auth: 'deploy-test', expectAuth: ['deploy-test'], expectTarget: 't1',
        action: '部署', expectActions: ['部署'], extra: ['--project', proj, '--deploy-target', 't1'],
        bad: ['测试环境部署授权', '部署目标:', '可写路径:', `- ${singleFile}`],
        good: ['测试环境部署授权（`deploy-test`', '部署目标: t1', `可写路径: ${singleFile}`, `- ${singleFile}`],
      },
      {
        key: 'dp', auth: 'deploy-prod,paid', expectAuth: ['deploy-prod', 'paid'], expectTarget: 'p1',
        action: '部署 / 付费', expectActions: ['部署', '付费'], extra: ['--project', proj, '--deploy-target', 'p1'],
        bad: ['发布全流程授权', '付费验证授权', '部署目标:', '可写路径:', `- ${singleFile}`],
        good: ['发布全流程授权（`deploy-prod`', '付费验证授权（`paid`）', '部署目标: p1', `可写路径: ${singleFile}`, `- ${singleFile}`],
      },
    ];
    const assertReadonlyClean = (bp, combo, label) => {
      const txt = readFileSync(bp, 'utf8');
      const meta = JSON.parse(readFileSync(bp.replace(/\.md$/, '.json'), 'utf8'));
      assert.match(txt, /只读授权（`review`）/, `${label} 须保持只读授权`);
      assert.deepEqual(txt.match(/^动作[ \t]*[:：].*$/gm), ['动作: 只读'], `${label} 须有且仅有唯一只读动作行`);
      for (const bad of combo.bad) {
        assert.ok(!txt.includes(bad), `${label} 不得恢复或残留 ${bad}`);
      }
      assert.deepEqual(meta.auth, ['review'], `${label} meta.auth`);
      assert.equal(meta.deploy_target, null, `${label} meta.deploy_target`);
      assert.deepEqual(meta.writes, [], `${label} meta.writes`);
      assert.deepEqual(meta.object.writes, [], `${label} meta.object.writes`);
      assert.deepEqual(meta.actions, ['只读'], `${label} meta.actions`);
    };

    // 1. 复审 3/3 必现用例 + 明确改回动作重派：local-commit / deploy-test / deploy-prod,paid
    for (const c of combos) {
      const id = `r5-del-${c.key}`;
      const bodyFile = join(temp, `${id}.body.md`);
      writeFileSync(bodyFile, `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第一版说明\n`);
      const created = runNs(['new', id, '--to', 'gpt', '--auth', c.auth, ...c.extra, '--write', singleFile, '--body', bodyFile, '--no-launch']);
      assert.equal(created.status, 0, created.stderr);
      const bp = created.stdout.match(/已生成：(.+)/)[1].trim();
      assert.equal(runNs(['amend', id, '先收窄只读排查', '--action', '只读']).status, 0);
      assertReadonlyClean(bp, c, `${id} amend 后`);

      // 重派 A：改写正文并删除动作行，必须维持只读授权、清零部署目标与路径并同步元数据。
      writeFileSync(bodyFile, `## 入口\n仓库: ${proj}\n\n第二版（删除动作行）\n`);
      const relDel = runNs(['relaunch', id]);
      assert.equal(relDel.status, 7, relDel.stderr);
      assert.match(readFileSync(bp, 'utf8'), /第二版（删除动作行）/);
      assertReadonlyClean(bp, c, `${id} 删除动作行重派`);
      if (c.key === 'dt') {
        const refused = runNs(['merge-test-pr', id, '1', '--head', 'b'.repeat(40)]);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /没有 deploy-test 授权/);
      }

      // 连续一次普通 amend（不含 --action）覆盖「当前有效口径」后再删动作行重派，只读修订不得丢失。
      assert.equal(runNs(['amend', id, '补充一条只读排查项']).status, 0);
      writeFileSync(bodyFile, `## 入口\n仓库: ${proj}\n\n第三版（普通 amend 后删除动作行）\n`);
      const relAfterPlainAmend = runNs(['relaunch', id]);
      assert.equal(relAfterPlainAmend.status, 7, relAfterPlainAmend.stderr);
      assertReadonlyClean(bp, c, `${id} 普通 amend 后删动作行重派`);

      // 重派 B：明确改回原动作后，再分别省略动作行和保留动作行重派，授权/目标/单文件上限/元数据完整恢复。
      const restored = runNs(['amend', id, '明确改回原动作', '--action', c.action]);
      assert.equal(restored.status, 0, restored.stderr);
      for (const [tag, bodyContent] of [
        ['改回后省略动作行', `## 入口\n仓库: ${proj}\n\n第四版（改回后省略动作行）\n`],
        ['改回后保留动作行', `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第五版（改回后保留动作行）\n`],
      ]) {
        writeFileSync(bodyFile, bodyContent);
        const relBack = runNs(['relaunch', id]);
        assert.equal(relBack.status, 7, `${id} ${tag}: ${relBack.stderr}`);
        const txtBack = readFileSync(bp, 'utf8');
        const metaBack = JSON.parse(readFileSync(bp.replace(/\.md$/, '.json'), 'utf8'));
        assert.ok(!txtBack.includes('只读授权（`review`）'), `${id} ${tag} 不应残留只读授权`);
        for (const good of c.good) {
          assert.ok(txtBack.includes(good), `${id} ${tag} 应恢复 ${good}`);
        }
        assert.ok(!new RegExp(`可写路径: ${proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\n|$)`).test(txtBack), `${id} ${tag} 写路径不得扩成整仓`);
        assert.deepEqual(metaBack.auth, c.expectAuth, `${id} ${tag} meta.auth`);
        assert.equal(metaBack.deploy_target, c.expectTarget, `${id} ${tag} meta.deploy_target`);
        assert.deepEqual(metaBack.writes, [singleFile], `${id} ${tag} meta.writes`);
        assert.deepEqual(metaBack.object.writes, [singleFile], `${id} ${tag} meta.object.writes`);
        assert.deepEqual(metaBack.actions, c.expectActions, `${id} ${tag} meta.actions`);
      }
    }

    // 2. 9 个对照组：保留动作行 / 动作原在命令行 / 收窄时同时 --auth review × 3 种组合
    for (const mode of ['keep-action', 'cli-action', 'auth-review']) {
      for (const c of combos) {
        const id = `r5-ctrl-${mode}-${c.key}`;
        const bodyFile = join(temp, `${id}.body.md`);
        const newArgs = ['new', id, '--to', 'gpt', '--auth', c.auth, ...c.extra, '--write', singleFile, '--body', bodyFile, '--no-launch'];
        if (mode === 'cli-action') {
          writeFileSync(bodyFile, `## 入口\n仓库: ${proj}\n\n第一版\n`);
          newArgs.push('--action', c.action);
        } else {
          writeFileSync(bodyFile, `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第一版\n`);
        }
        const created = runNs(newArgs);
        assert.equal(created.status, 0, created.stderr);
        const bp = created.stdout.match(/已生成：(.+)/)[1].trim();
        const amArgs = ['amend', id, '收窄只读', '--action', '只读'];
        if (mode === 'auth-review') amArgs.push('--auth', 'review');
        assert.equal(runNs(amArgs).status, 0);
        writeFileSync(
          bodyFile,
          mode === 'keep-action'
            ? `动作: ${c.action}\n## 入口\n仓库: ${proj}\n\n第二版（保留动作行）\n`
            : `## 入口\n仓库: ${proj}\n\n第二版（省略动作行）\n`,
        );
        const rel = runNs(['relaunch', id]);
        assert.equal(rel.status, 7, rel.stderr);
        assertReadonlyClean(bp, c, `对照组 ${id}`);
      }
    }

    // 3. 纯正文驱动（未走 amend --action）：正文改只读重派 → 删动作行重派沿用只读不回落 → 正文写回部署恢复。
    const bodyOnlyFile = join(temp, 'r5-body-only.body.md');
    writeFileSync(bodyOnlyFile, `动作: 部署\n## 入口\n仓库: ${proj}\n\n第一版\n`);
    const boNew = runNs(['new', 'r5-body-only', '--to', 'gpt', '--auth', 'deploy-test', '--project', proj, '--deploy-target', 't1', '--write', singleFile, '--body', bodyOnlyFile, '--no-launch']);
    assert.equal(boNew.status, 0, boNew.stderr);
    const boBp = boNew.stdout.match(/已生成：(.+)/)[1].trim();
    writeFileSync(bodyOnlyFile, `动作: 只读\n## 入口\n仓库: ${proj}\n\n第二版切只读\n`);
    assert.equal(runNs(['relaunch', 'r5-body-only']).status, 7);
    assertReadonlyClean(boBp, combos[1], '纯正文切只读');
    writeFileSync(bodyOnlyFile, `## 入口\n仓库: ${proj}\n\n第三版省略动作行\n`);
    assert.equal(runNs(['relaunch', 'r5-body-only']).status, 7);
    assertReadonlyClean(boBp, combos[1], '纯正文省略动作行沿用最近只读');
    writeFileSync(bodyOnlyFile, `动作: 部署\n## 入口\n仓库: ${proj}\n\n第四版正文写回部署\n`);
    assert.equal(runNs(['relaunch', 'r5-body-only']).status, 7);
    const boBackTxt = readFileSync(boBp, 'utf8');
    const boBackMeta = JSON.parse(readFileSync(boBp.replace(/\.md$/, '.json'), 'utf8'));
    assert.match(boBackTxt, /测试环境部署授权（`deploy-test`/);
    assert.ok(boBackTxt.includes('部署目标: t1'));
    assert.ok(boBackTxt.includes(`可写路径: ${singleFile}`));
    assert.deepEqual(boBackTxt.match(/^动作[ \t]*[:：].*$/gm), ['动作: 部署']);
    assert.deepEqual(boBackMeta.auth, ['deploy-test']);
    assert.equal(boBackMeta.deploy_target, 't1');
    assert.deepEqual(boBackMeta.writes, [singleFile]);
    assert.deepEqual(boBackMeta.actions, ['部署']);
  });
  test('首次允许的 fleet-go new 提醒巡检一次，说明文字和已有 CronCreate 不误判', () => {
    const hook = join(root, 'hooks/check-fleet-launch.py');
    const marker = join(temp, 'patrol-reminded');
    const transcript = join(home, 'session.jsonl');
    writeFileSync(transcript, JSON.stringify({type:'user',message:{content:'普通对话'}}) + '\n');
    const runHook = (command, extra = {}) => rawSpawnSync('python3', [hook], {
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: extra.session || 'sess-patrol',
        transcript_path: extra.transcript === undefined ? transcript : extra.transcript,
        tool_name: 'Bash',
        tool_input: { command, run_in_background: extra.background !== false },
      }),
      env: { ...env, HOME: home, FLEET_PATROL_REMIND_DIR: marker },
    });
    const foreground = runHook('fleet-go new reject-hook --to claude --goal x', { background: false, session: 'sess-deny' });
    assert.equal(foreground.status, 0, foreground.stderr);
    const foregroundOut = JSON.parse(foreground.stdout).hookSpecificOutput;
    assert.equal(foregroundOut.permissionDecision, undefined);
    assert.match(foregroundOut.additionalContext, /run_in_background/);
    assert.match(foregroundOut.additionalContext, /【15 分钟巡检】/);
    assert.equal(existsSync(join(marker, 'sess-deny')), true);
    const first = runHook('fleet-go new wake-hook --to claude --goal x');
    const reminded = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
    assert.match(reminded, /【15 分钟巡检】/);
    assert.match(reminded, /7,22,37,52/);
    assert.match(reminded, /①对齐主要方向.*②清点后台.*CronList.*ListAgents.*fleet ls.*③复盘对话.*逐条核对.*④清授权卡点.*不再问用户.*少一步即未完成/);
    assert.equal(JSON.parse(first.stdout).hookSpecificOutput.permissionDecision, undefined);
    assert.equal(existsSync(join(marker, 'sess-patrol')), true);
    const second = runHook('fleet-go new wake-hook-2 --to claude --goal x');
    assert.equal(second.stdout, '');
    const prose = join(home, 'docs.jsonl');
    writeFileSync(prose, '说明里写着【15 分钟巡检】和 7,22,37,52，这不是已挂上的巡检\n');
    const still = runHook('fleet-go new wake-hook-docs --to claude --goal x', { session: 'sess-docs', transcript: prose });
    assert.match(JSON.parse(still.stdout).hookSpecificOutput.additionalContext, /【15 分钟巡检】/);
    const patrolled = join(home, 'already.jsonl');
    writeFileSync(patrolled, JSON.stringify({type:'tool_use',name:'CronCreate',input:{cron:'7,22,37,52 * * * *',prompt:'【15 分钟巡检】看在途单'}}) + '\n');
    const skipped = runHook('fleet-go new wake-hook-3 --to claude --goal x', { session: 'sess-has', transcript: patrolled });
    assert.equal(skipped.stdout, '');
    assert.equal(existsSync(join(marker, 'sess-has')), true);
    const relaunch = runHook('fleet-go relaunch wake-hook', { session: 'sess-relaunch' });
    assert.equal(relaunch.stdout, '');
    const dry = runHook('fleet-go new wake-hook \\\n  --dry-run', { session: 'sess-dry' });
    assert.equal(dry.stdout, '');
    assert.equal(existsSync(join(marker, 'sess-dry')), false);
  });
  test('hook 额度闸门保持拦截，坏输入不拦截', () => {
    const hook = join(root, 'hooks/check-fleet-launch.py');
    const rollout = join(home, '.codex/sessions/2026/12/16/rollout-quota.jsonl');
    mkdirSync(join(home, '.codex/sessions/2026/12/16'), { recursive: true });
    const broken = rawSpawnSync('python3', [hook], { encoding: 'utf8', input: '{', env: { ...env, HOME: home } });
    assert.equal(broken.status, 0);
    assert.equal(broken.stdout, '');
    writeFileSync(rollout, '{"primary":{"used_percent":96.2,"window_minutes":10080,"resets_at":9999999999}}\n');
    const blocked = rawSpawnSync('python3', [hook], {
      encoding: 'utf8',
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'fleet-go new quota-hook --to gpt --goal x', run_in_background: true } }),
      env: { ...env, HOME: home },
    });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /Codex 周额度已用 96%/);
    assert.equal(blocked.stdout, '');
    writeFileSync(rollout, '{"primary":{"used_percent":10,"window_minutes":10080,"resets_at":9999999999}}\n');
    const open = rawSpawnSync('python3', [hook], {
      encoding: 'utf8',
      input: JSON.stringify({ tool_name: 'Bash', session_id: 'sess-quota-open', tool_input: { command: 'fleet code brief.md', run_in_background: true } }),
      env: { ...env, HOME: home, FLEET_PATROL_REMIND_DIR: join(temp, 'quota-reminded') },
    });
    assert.equal(open.status, 0, open.stderr);
    assert.equal(open.stdout, '');
  });
  console.log(`fleet-go：${checks} 组通过。`);
} finally { rmSync(temp,{recursive:true,force:true}); }
