// 调遣令:order show/set/clear、派单闸门(new/relaunch)、额度类失败自动记账(order auto、run 结束钩子、Mini 派单机路径)。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const script = join(root, 'bin/fleet-go');
const temp = mkdtempSync(join(tmpdir(), 'fleet-order-test-'));
const home = join(temp, 'home'), bin = join(temp, 'bin'), repo = join(temp, 'cfg');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(bin); mkdirSync(repo);
const rule = '你是这单的负责人，自己掌握全局';
writeFileSync(join(home, '.claude/CLAUDE.md'), rule);
const calls = join(temp, 'calls.jsonl');
writeFileSync(join(bin, 'fleet'), `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a[0] === 'status') { console.log('[]'); process.exit(0); }\nrequire('fs').appendFileSync(process.env.CALLS, JSON.stringify({args: a})+'\\n'); process.exit(7);\n`, { mode: 0o755 });
const orderFile = join(repo, 'dispatch-order.md');
const seed = `# 调遣令

说明段落,改令时必须原样保留。

| 执行者 | 状态 | 有效至 | 原因与用户原话 |
|---|---|---|---|
| codex | 停用 | 用户另说 | 用户:“别用 codex”|
| openai-api | 正常 | 用户另说 | |
| claude-sub | 优先 | 用户另说 | 用户:“用 subagent 优先做” |
| claude-api | 正常 | 用户另说 | |
| grok | 正常 | 用户另说 | |
| gemini | 正常 | 用户另说 | 仍只做文案 |
| jev | 正常 | 用户另说 | |
| 全局 | 正常 | 用户另说 | |

表后的文字也要保留。
`;
const env = { ...process.env, HOME: home, PATH: bin + ':' + process.env.PATH, CALLS: calls, FLEET_DEFAULT_ON: 'local', AGENT_FLEET_ORDER_FILE: orderFile,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null' };
const sh = (cmd, args, extra = {}) => spawnSync(cmd, args, { encoding: 'utf8', env: { ...env, ...extra }, input: '' });
const go = (args, extra = {}) => spawnSync(script, ['new', 'relaunch'].includes(args[0]) ? [...args, '--on', 'local', '--local-reason', 'test fixture'] : args, { encoding: 'utf8', env: { ...env, ...extra }, input: 't' });
const git = (...args) => sh('git', ['-C', repo, ...args]);
const reset = () => writeFileSync(orderFile, seed);
const resetCodexFree = () => writeFileSync(orderFile, seed.replace('| codex | 停用 | 用户另说 |', '| codex | 正常 | 用户另说 |'));
const calledFleet = () => existsSync(calls) && readFileSync(calls, 'utf8').trim().length > 0;
const clearCalls = () => writeFileSync(calls, '');
const text = () => readFileSync(orderFile, 'utf8');
const row = executor => text().split('\n').find(l => l.startsWith(`| ${executor} |`)) ?? '';
const day = n => new Date(Date.now() + n * 86400000).toISOString();
let checks = 0;
async function test(name, fn) { await fn(); checks++; console.log('PASS - ' + name); }

git('init', '-q'); reset(); clearCalls();
git('add', 'dispatch-order.md'); git('commit', '-q', '-m', 'seed');
writeFileSync(join(repo, 'other.txt'), '别人未提交的改动');

await test('show:列出生效的令、当前优先;过期的令忽略并提示可清理', () => {
  let r = go(['order', 'show']); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /- 停用 codex（有效至 用户另说）/); assert.match(r.stdout, /- 优先 claude-sub/); assert.match(r.stdout, /当前优先：claude-sub/);
  assert.match(r.stdout, /- 正常 gemini：仍只做文案/);
  assert.match(r.stdout, /\[--reason "一句结论"\]/); assert.doesNotMatch(r.stdout, /原话与日期/);
  for (const sub of ['set', 'credits']) {
    const h = go(['order', sub, '--help']); assert.equal(h.status, 0, h.stderr);
    assert.match(h.stdout, /--reason[\s\S]*一句结论/); assert.doesNotMatch(h.stdout, /原话|含日期/);
  }
  const hdr = sh('python3', ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(join(root, 'src'))}); import order; print('|'.join(order.HEADER))`]);
  assert.equal(hdr.status, 0, hdr.stderr); assert.equal(hdr.stdout.trim(), '执行者|状态|有效至|原因');
  writeFileSync(orderFile, seed.replace('| 原因与用户原话 |', '| 原因 |').replace('| grok | 正常 | 用户另说 |', '| grok | 停用 | 2020-01-01T00:00+08:00 |'));
  r = go(['order', 'show']);
  assert.match(r.stdout, /过期忽略 grok 停用.*已到重置时间，已恢复，可清理/); assert.doesNotMatch(r.stdout, /- 停用 grok/);
  reset();
});

await test('context 简版调遣令保留原因栏例外与精确到期时间，过期后隐藏', () => {
  const taipeiMinute = iso => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16) + '+08:00';
  const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const futureUntil = taipeiMinute(day(1));
  const expiredUntil = taipeiMinute(day(-1));
  const buildOrder = claudeUntil => `# 调遣令\n\n| 执行者 | 状态 | 有效至 | 原因 |\n|---|---|---|---|\n` +
    `| codex | 省着用 | 用户另说 | 额度不多，留给独立复核等重要单 |\n` +
    `| claude-api | 停用 | ${claudeUntil} | 自动：额度用完，每月 1 日重置 |\n` +
    `| grok | 停用 | ${expiredUntil} | 自动：已到期应隐藏 |\n` +
    `| gemini-sub | 正常 | 用户另说 | agy Neon 默认/Carbon；12-17 17 点前别派 agy-sonnet/opus |\n` +
    `| 全局 | 正常 | 用户另说 | 每家在途默认 ≤6 |\n`;
  writeFileSync(orderFile, buildOrder(futureUntil));
  const ctx = go(['context']);
  assert.equal(ctx.status, 0, ctx.stderr);
  assert.match(ctx.stdout, new RegExp(`^- 停用 claude-api 有效至 ${escapeRe(futureUntil)}：自动：额度用完，每月 1 日重置$`, 'm'));
  assert.match(ctx.stdout, /^- 省着用 codex：额度不多，留给独立复核等重要单$/m);
  assert.match(ctx.stdout, /^- 正常 gemini-sub：agy Neon 默认\/Carbon；12-17 17 点前别派 agy-sonnet\/opus$/m);
  assert.match(ctx.stdout, /^- 正常 全局：每家在途默认 ≤6$/m);
  assert.doesNotMatch(ctx.stdout, /^- 停用 grok\b/m);
  assert.doesNotMatch(ctx.stdout, /已到期应隐藏/);

  // 停用令到期后在 context 简版中隐藏，不误匹配标题里的当前时间。
  writeFileSync(orderFile, buildOrder(expiredUntil));
  const expiredCtx = go(['context']);
  assert.equal(expiredCtx.status, 0, expiredCtx.stderr);
  assert.doesNotMatch(expiredCtx.stdout, /^- 停用 claude-api\b/m);

  // 精确边界：到期前 1 秒命中对应执行者行，到期整点（即使标题当前时间相同）与到期后 1 分钟均隐藏。
  writeFileSync(orderFile, buildOrder(futureUntil));
  const boundary = sh('python3', ['-I', '-c', `import datetime, json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
import order
p = Path(${JSON.stringify(orderFile)})
until = order.parse_until(${JSON.stringify(futureUntil)})
out = {
    'before': order.show_text(p, now=until - datetime.timedelta(seconds=1), compact=True),
    'exact': order.show_text(p, now=until, compact=True),
    'after': order.show_text(p, now=until + datetime.timedelta(minutes=1), compact=True),
}
print(json.dumps(out, ensure_ascii=False))`]);
  assert.equal(boundary.status, 0, boundary.stderr);
  const res = JSON.parse(boundary.stdout);
  const claudeStopRe = new RegExp(`^- 停用 claude-api 有效至 ${escapeRe(futureUntil)}：`, 'm');
  assert.match(res.before, claudeStopRe);
  assert.doesNotMatch(res.exact, /^- 停用 claude-api\b/m);
  assert.doesNotMatch(res.after, /^- 停用 claude-api\b/m);
  reset();
});

await test('set/clear:只改一行、其余原文保留、只提交这一个文件;未知执行者与状态报错', () => {
  const before = git('rev-list', '--count', 'HEAD').stdout.trim();
  let r = go(['order', 'set', 'grok', '省着用', '--until', '+3d', '--reason', '测试理由：“grok 省着用|只做视频”']); assert.equal(r.status, 0, r.stderr);
  assert.match(row('grok'), /^\| grok \| 省着用 \| 20\d\d-\d\d-\d\dT\d\d:\d\d[+-]\d\d:\d\d \| 测试理由：“grok 省着用\\\|只做视频” \|$/);
  assert.ok(text().includes('说明段落,改令时必须原样保留。') && text().includes('表后的文字也要保留。'));
  assert.equal(text().split('\n').filter(l => l.startsWith('| ')).length, 9);
  assert.equal(Number(git('rev-list', '--count', 'HEAD').stdout.trim()), Number(before) + 1);
  assert.equal(git('show', '--name-only', '--format=', 'HEAD').stdout.trim(), 'dispatch-order.md');
  assert.match(git('status', '--porcelain').stdout, /other\.txt/);
  r = go(['order', 'set', 'gpt', '停用']); assert.equal(r.status, 0, r.stderr); assert.match(row('codex'), /^\| codex \| 停用 \| 用户另说 \|/);
  r = go(['order', 'clear', 'grok']); assert.equal(r.status, 0, r.stderr); assert.match(row('grok'), /^\| grok \| 正常 \| 用户另说 \|\s*\|$/);
  const afterClear = go(['order', 'show']).stdout;
  assert.doesNotMatch(afterClear, /已清除|- 正常 grok：/);
  assert.match(afterClear, /- 正常：.*grok/);
  assert.equal(go(['order', 'set', 'nobody', '停用']).status, 1);
  assert.equal(go(['order', 'set', 'grok', '停用', '--until', '明天']).status, 1);
  assert.equal(go(['order', 'set', 'grok', '睡觉']).status, 2);
  reset();
});

await test('调遣令停用拒绝显式点名不改派，--override-order 保留原通道并提示', () => {
  clearCalls();
  let r = go(['new', 'g1', '--to', 'gpt', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /调遣令把 codex 设为「停用」.*别用 codex/s);
  assert.doesNotMatch(r.stderr, /改派到|将执行：/);
  r = go(['new', 'g1', '--to', 'gpt', '--goal', 'x', '--dry-run', '--no-lint', '--override-order', '兼容参数']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /提示：调遣令把 codex 设为「停用」.*别用 codex/s);
  assert.match(r.stderr, /将执行：fleet code /);
  r = go(['new', 'g1', '--to', 'grok', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /调遣令|已停用/);
});

await test('调遣令提示：省着用只提示不拦截、全局停用拒绝显式点名、过期恢复静默；apily-* 独立通道，停用报错不落 agy', () => {
  writeFileSync(orderFile, seed.replace('| grok | 正常 | 用户另说 | |', '| grok | 省着用 | 用户另说 | 只给视频和 X |'));
  let r = go(['new', 'g2', '--to', 'grok', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /提示：调遣令把 grok 设为「省着用」.*只给视频和 X/);
  r = go(['new', 'g2', '--to', 'gemini', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0); assert.doesNotMatch(r.stderr, /调遣令|已停用/);
  // gemini 与 gemini-sub 同时停用时，显式指定 apily-neon 走独立通道 apily，既不拦也不误报 gemini 停用提示。
  writeFileSync(orderFile, seed.replace('| gemini | 正常 | 用户另说 | 仍只做文案 |', '| gemini | 停用 | 用户另说 | 用 Apily 额度，不用 agy |\n| gemini-sub | 停用 | 用户另说 | 不用 agy |'));
  r = go(['new', 'g2-neon', '--to', 'gemini', '--model', 'apily-neon', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /调遣令|已停用/);
  // apily 自身停用时点名 apily-neon 必须报错退出，绝不落 agy；传 --override-order 时保留原通道并提示。
  writeFileSync(orderFile, seed.replace('| gemini | 正常 | 用户另说 | 仍只做文案 |', '| apily | 停用 | 用户另说 | 网关维护 |'));
  r = go(['new', 'g2-gw-stop', '--to', 'gemini', '--model', 'apily-neon', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /调遣令把 apily 设为「停用」.*网关维护/); assert.doesNotMatch(r.stderr, /改派到 agy|将执行：/);
  r = go(['new', 'g2-gw-stop', '--to', 'gemini', '--model', 'apily-neon', '--override-order', '测试网关', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /提示：调遣令把 apily 设为「停用」.*网关维护/); assert.match(r.stderr, /--model apily-neon/);
  writeFileSync(orderFile, seed.replace('| 全局 | 正常 | 用户另说 | |', '| 全局 | 停用 | 用户另说 | 冻结所有派单 |'));
  r = go(['new', 'g2', '--to', 'gemini', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /调遣令把 全局 设为「停用」.*冻结所有派单/);
  r = go(['new', 'g2', '--to', 'gemini', '--override-order', '紧急放行', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /提示：调遣令把 全局 设为「停用」.*冻结所有派单/);
  writeFileSync(orderFile, seed.replace('| codex | 停用 | 用户另说 |', '| codex | 停用 | 2020-01-01T00:00+08:00 |'));
  r = go(['new', 'g2', '--to', 'gpt', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /调遣令|已停用/);
  reset();
});

await test('调遣令：文件缺失或无法解析只警告不阻断', () => {
  writeFileSync(orderFile, '没有表格，只有一句话\n');
  let r = go(['new', 'g3', '--to', 'gpt', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /警告：调遣令读取失败.*照常派单/);
  r = go(['new', 'g3', '--to', 'gpt', '--goal', 'x', '--dry-run', '--no-lint'], { AGENT_FLEET_ORDER_FILE: join(temp, 'absent.md') });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /警告：调遣令文件不存在.*照常派单/);
  r = go(['order', 'show'], { AGENT_FLEET_ORDER_FILE: join(temp, 'absent.md') }); assert.equal(r.status, 0); assert.match(r.stdout, /文件不存在/);
  reset();
});

await test('relaunch 对停用执行者报错退出不改派，--override-order 放行原通道', () => {
  clearCalls();
  let r = go(['new', 'rl', '--to', 'grok', '--goal', '核对调遣令', '--action', '只读', '--no-launch', '--no-lint']); assert.equal(r.status, 0, r.stderr);
  r = go(['relaunch', 'rl', '--to', 'gpt']); assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /调遣令把 codex 设为「停用」/); assert.ok(!calledFleet());
  r = go(['relaunch', 'rl', '--to', 'gpt', '--override-order', '紧急放行']); assert.equal(r.status, 7, r.stderr); assert.match(r.stderr, /提示：调遣令把 codex 设为「停用」/); assert.ok(calledFleet());
});

const grokText = 'API error (status 402 Payment Required): Grok Build usage balance exhausted';
const quotaSig = (raw, extra = {}) => ({ category: 'quota', code: 'quota', raw, source: 'test-runner', ...extra });
await test('脱敏:Bearer、api_key=、sk- 开头和长随机串都被遮掉', () => {
  const r = sh('python3', ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(join(root, 'src'))}); import order; print(order.scrub('Authorization: Bearer abc.def-123 api_key=sk-secret-value-123456 token: zzzz1234 sk-abcdefgh12345 ${'A'.repeat(40)}'))`]);
  assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout, /abc\.def|secret-value|zzzz1234|abcdefgh|AAAAAAAA/); assert.match(r.stdout, /REDACTED/);
});
const auto = (info, extra = {}) => spawnSync(script, ['order', 'auto'], { encoding: 'utf8', env: { ...env, ...extra }, input: JSON.stringify(info) });

await test('自动记账:Grok 结构化 quota failureSignal → 停用到估计的重置时间，原因带 run 名/时间/脱敏摘要/估计标记', () => {
  const r = auto({ runId: 'r-grok', name: 'fix-card', route: 'grok-cli:grok-4.7', finishedAt: '2026-11-13T06:05:00Z', failureSignal: quotaSig(grokText, { httpStatus: 402 }) });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /已记入调遣令：grok 停用/);
  const line = row('grok');
  assert.match(line, /^\| grok \| 停用 \| 20\d\d-\d\d-\d\dT/); assert.match(line, /自动：fix-card 2026-11-13 \d\d:05 报/); assert.match(line, /usage balance exhausted/); assert.match(line, /重置时间估计：按周重置估计/);
  const until = Date.parse(line.split(' | ')[2]); assert.ok(until > Date.now() + 6 * 86400000 && until < Date.now() + 8 * 86400000);
  assert.match(git('log', '-1', '--format=%s').stdout, /^chore\(order\): 自动停用 grok 至 /);
  assert.equal(git('show', '--name-only', '--format=', 'HEAD').stdout.trim(), 'dispatch-order.md');
  // 同一个 run 再报一次不重复提交
  const count = git('rev-list', '--count', 'HEAD').stdout.trim();
  assert.match(auto({ runId: 'r-grok', name: 'fix-card', route: 'grok-cli:grok-4.7', finishedAt: '2026-11-13T06:05:00Z', failureSignal: quotaSig(grokText, { httpStatus: 402 }) }).stdout, /未改/);
  assert.equal(git('rev-list', '--count', 'HEAD').stdout.trim(), count);
  const show = go(['order', 'show']).stdout; assert.match(show, /- 停用 grok（有效至 20\d\d-/);
  // 到重置时间后:show 提示恢复、闸门放行
  writeFileSync(orderFile, text().replace(/\| grok \| 停用 \| [^|]+\|/, '| grok | 停用 | 2020-01-01T00:00+08:00 |'));
  assert.match(go(['order', 'show']).stdout, /过期忽略 grok 停用.*已到重置时间，已恢复，可清理/);
  const gate = go(['new', 'ag', '--to', 'grok', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(gate.status, 0, gate.stderr); assert.doesNotMatch(gate.stderr, /调遣令/);
  reset();
});

await test('自动记账:resetAt / retryAfterSec / resetsAt / Retry-After / 用量记录取准确时间;Claude 402 取下月初;OpenAI 无自动重置', () => {
  const at = Math.floor(Date.now() / 1000) + 3 * 86400;
  resetCodexFree();
  auto({ runId: 'r1', name: 'c1', route: 'gpt-6.2-sol', failureSignal: quotaSig(`You've hit your usage limit. {"rateLimits":{"primary":{"usedPercent":100,"resetsAt":${at}}}}`) });
  assert.equal(Date.parse(row('codex').split(' | ')[2]) / 1000, Math.floor(at / 60) * 60); assert.match(row('codex'), /重置时间取自错误信息里的重置字段/); assert.doesNotMatch(row('codex'), /估计/);
  auto({ runId: 'r6', name: 'o2', route: 'openai-gpt-sol', failureSignal: quotaSig('rate_limit insufficient_quota Retry-After: 7200') });
  const retry = Date.parse(row('openai-api').split(' | ')[2]); assert.ok(retry > Date.now() + 7000_000 && retry < Date.now() + 7400_000); assert.match(row('openai-api'), /重置时间取自错误信息里的重置字段/);
  resetCodexFree();
  auto({ runId: 'r2', name: 'c2', route: 'gpt-6-luna', failureSignal: quotaSig('usage limit reached'), codexQuota: { usedPercent: 100, resetsAt: at + 3600 } });
  assert.equal(Date.parse(row('codex').split(' | ')[2]) / 1000, Math.floor((at + 3600) / 60) * 60); assert.match(row('codex'), /Codex 用量记录 resetsAt/);
  reset();
  auto({ runId: 'r3', name: 'a1', route: 'claude-sonnet', failureSignal: quotaSig('Credit balance is too low') });
  const now = new Date(), nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  assert.equal(Date.parse(row('claude-api').split(' | ')[2]), nextMonth); assert.match(row('claude-api'), /^\| claude-api \| 停用 \|.*重置时间估计：按每月 1 日/);
  reset();
  auto({ runId: 'r4', name: 'o1', route: 'openai-gpt-sol', failureSignal: quotaSig('{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}') });
  assert.match(row('openai-api'), /^\| openai-api \| 停用 \| 用户另说 \|/); assert.match(row('openai-api'), /没有自动重置/);
  reset();
  auto({ runId: 'r5', name: 'g1', route: 'apily-neon', finishedAt: '2026-11-13T06:05:00Z', failureSignal: quotaSig('HTTP 402 usage budget exceeded', { httpStatus: 402 }) });
  const hour = Date.parse(row('apily').split(' | ')[2]);
  assert.ok(hour % 3600000 === 0 && hour > Date.now() && hour <= Date.now() + 3600000); assert.match(row('apily'), /^\| apily \| 停用 \|.*按网关下一整点/);
  reset();
});

await test('百炼渠道（bailian）：独立通道，不受 gemini/gemini-sub 停用影响，不被强加 xhigh；自身停用按点名派发并提示；额度类失败记到 bailian', () => {
  writeFileSync(orderFile, seed.replace('| gemini | 正常 | 用户另说 | 仍只做文案 |', '| gemini | 停用 | 用户另说 | 不用 agy |\n| gemini-sub | 停用 | 用户另说 | 不用 agy |'));
  for (const model of ['bailian-qwen4-max', 'bailian-deepseek-flash']) {
    const r = go(['new', 'bl-dry', '--to', 'gemini', '--model', model, '--goal', 'x', '--dry-run', '--no-lint']);
    assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /调遣令|已停用/);
    const planned = r.stderr.match(/将执行：.*/)?.[0] ?? '';
    assert.match(planned, new RegExp(`fleet copy .*--model ${model}`)); assert.doesNotMatch(planned, /--xhigh|--agent-mode/);
    const high = go(['new', 'bl-dry', '--to', 'gemini', '--model', model, '--high', '--goal', 'x', '--dry-run', '--no-lint']);
    assert.equal(high.status, 0, high.stderr); assert.match(high.stderr.match(/将执行：.*/)?.[0] ?? '', /--high/);
  }
  writeFileSync(orderFile, seed.replace('| gemini | 正常 | 用户另说 | 仍只做文案 |', '| bailian | 停用 | 用户另说 | 百炼维护 |'));
  let r = go(['new', 'bl-stop', '--to', 'gemini', '--model', 'bailian-qwen4-max', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /调遣令把 bailian 设为「停用」.*百炼维护/);
  r = go(['new', 'bl-stop', '--to', 'gemini', '--model', 'bailian-qwen4-max', '--override-order', '测试百炼', '--goal', 'x', '--dry-run', '--no-lint']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /提示：调遣令把 bailian 设为「停用」.*百炼维护/);
  r = go(['new', 'bl-stop', '--to', 'gemini', '--goal', 'x', '--dry-run', '--no-lint']); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /bailian/);
  reset();
  auto({ runId: 'bl1', name: 'bl1', route: 'bailian-deepseek-flash', finishedAt: '2026-11-13T06:05:00Z', failureSignal: quotaSig('HTTP 402 usage budget exceeded', { httpStatus: 402 }) });
  const hour = Date.parse(row('bailian').split(' | ')[2]);
  assert.ok(hour % 3600000 === 0 && hour > Date.now() && hour <= Date.now() + 3600000); assert.match(row('bailian'), /^\| bailian \| 停用 \|.*按网关下一整点/);
  reset();
});

await test('自动记账:无结构化信号/非 quota/瞬时限流/并发 429 不记;人工停用不被覆盖;人工省着用被升级且保留原令', () => {
  const before = text();
  // 纯自由文本（无 failureSignal）即使含 402/usage limit/quota 也绝不记账
  assert.match(auto({ runId: 'n0', name: 'n0', route: 'grok-cli:grok-4.7', text: grokText }).stdout, /不是额度类/);
  assert.match(auto({ runId: 'n0b', name: 'n0b', route: 'agy', text: '[agent-fleet 6s] agy 额度类失败：error: RESOURCE_EXHAUSTED (code 429)' }).stdout, /不是额度类/);
  assert.match(auto({ runId: 'n1', name: 'n1', route: 'apily-neon', failureSignal: { category: 'quota', code: 'capacity', raw: 'HTTP 429 workspace concurrent request limit', source: 'run-task' } }).stdout, /不是额度类/);
  assert.match(auto({ runId: 'n2', name: 'n2', route: 'grok-cli:grok-4.7', failureSignal: { category: 'unknown', code: 'unknown', raw: '测试失败：expected 402 files, got 3', source: 'grok-runner' } }).stdout, /不是额度类/);
  assert.match(auto({ runId: 'n3', name: 'n3', route: 'openai-gpt-sol', failureSignal: quotaSig('insufficient_quota retry-after: 30', { retryAfterSec: 30 }) }).stdout, /不是额度类/);
  assert.match(auto({ runId: 'n4', name: 'n4', route: 'mock', failureSignal: quotaSig('usage limit') }).stdout, /不是额度类/);
  assert.equal(text(), before);
  assert.match(auto({ runId: 'n5', name: 'n5', route: 'gpt-6.1-sol', failureSignal: quotaSig('usage limit reached') }).stdout, /未改/); // codex 人工停用
  assert.equal(text(), before);
  writeFileSync(orderFile, seed.replace('| grok | 正常 | 用户另说 | |', '| grok | 省着用 | 用户另说 | 只给视频 |'));
  assert.match(auto({ runId: 'n6', name: 'n6', route: 'grok-cli:grok-4.7', failureSignal: quotaSig(grokText) }).stdout, /已记入/);
  assert.match(row('grok'), /^\| grok \| 停用 .*原令：省着用（只给视频），重置后请重新确认 \|$/);
  reset();
});

await test('Codex 积分开关：on/off/show、order show 列出开关、到期自动失效；省略 --until 取额度重置时间；打开时只清自动停用令；积分开着仍报额度失败自动关闭', () => {
  const creditsFile = join(temp, 'codex-credits.json'), runs = join(temp, 'credits-runs');
  mkdirSync(runs, { recursive: true });
  const x = { AGENT_FLEET_CODEX_CREDITS_FILE: creditsFile, AGENT_FLEET_RUNS_DIR: runs };
  const credits = (...args) => go(['order', 'credits', ...args], x);
  const state = () => JSON.parse(readFileSync(creditsFile, 'utf8'));
  rmSync(creditsFile, { force: true });
  assert.match(credits('show').stdout, /Codex 积分开关：关/);
  assert.doesNotMatch(go(['order', 'show'], x).stdout, /积分开关/);
  // 人工停用令（seed 里的 codex 停用）打开开关时不动
  let r = credits('on', '--until', '+2d', '--reason', '用户 2026-12-14：额度满但有积分');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Codex 积分开关已打开，有效至 20\d\d-/); assert.doesNotMatch(r.stdout, /已清除/);
  assert.equal(state().enabled, true); assert.match(state().reason, /额度满但有积分/);
  assert.ok(Date.parse(state().until) > Date.now() + 1.9 * 86400000 && Date.parse(state().until) < Date.now() + 2.1 * 86400000);
  assert.match(row('codex'), /^\| codex \| 停用 \| 用户另说 \| 用户:“别用 codex”/);
  assert.match(go(['order', 'show'], x).stdout, /- Codex 积分开关：开（有效至 20\d\d-.*）：订阅额度显示满也照常派 Codex；用户 2026-12-14：额度满但有积分/);
  assert.match(credits('show').stdout, /Codex 积分开关：开，有效至 20\d\d-/);
  r = credits('off', '--reason', '测试关闭'); assert.equal(r.status, 0, r.stderr);
  assert.equal(state().enabled, false); assert.match(credits('show').stdout, /关/); assert.doesNotMatch(go(['order', 'show'], x).stdout, /积分开关/);
  // 已过期的开关等同没开；解析不了的有效期也当没开
  writeFileSync(creditsFile, JSON.stringify({ enabled: true, until: '2020-01-01T00:00+08:00', reason: 'old' }));
  assert.match(credits('show').stdout, /关/);
  writeFileSync(creditsFile, JSON.stringify({ enabled: true, until: '明天', reason: 'bad' }));
  assert.match(credits('show').stdout, /关/);
  writeFileSync(creditsFile, '{坏的');
  assert.match(credits('show').stdout, /关/);
  assert.equal(credits('on', '--until', '2020-01-01').status, 1);
  assert.equal(credits('on', '--until', '明天').status, 1);
  // 省略 --until：有额度重置时间就取它，没有就 +7d
  rmSync(creditsFile, { force: true });
  const resetAt = Math.floor(Date.now() / 1000) + 3 * 86400;
  writeFileSync(join(runs, 'codex-quota.json'), JSON.stringify({ usedPercent: 100, resetsAt: resetAt, updatedAt: Date.now() }));
  assert.equal(credits('on').status, 0);
  assert.equal(Date.parse(state().until) / 1000, Math.floor(resetAt / 60) * 60);
  rmSync(join(runs, 'codex-quota.json'));
  assert.equal(credits('on').status, 0);
  assert.ok(Date.parse(state().until) > Date.now() + 6.9 * 86400000 && Date.parse(state().until) < Date.now() + 7.1 * 86400000);
  assert.equal(credits('on', '--until', '用户另说').status, 0); assert.equal(state().until, null);
  assert.match(credits('show').stdout, /有效至 用户另说/);
  // 自动写下的 Codex 停用令被积分取代，打开时清掉
  resetCodexFree();
  assert.match(auto({ runId: 'cr0', name: 'cr0', route: 'gpt-6.1-sol', finishedAt: '2026-12-01T00:00:00Z', failureSignal: quotaSig('usage limit reached') }, x).stdout, /已记入/);
  assert.match(row('codex'), /^\| codex \| 停用 \|.*自动：cr0/);
  r = credits('on', '--until', '+1d', '--reason', '积分'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已清除自动写下的 Codex 停用令/); assert.match(row('codex'), /^\| codex \| 正常 \| 用户另说 \|\s*\|$/);
  // 开关打开之前就结束的额度失败不关开关；开关之后的真失败关掉开关并照常写停用令
  assert.match(auto({ runId: 'cr1', name: 'cr1', route: 'gpt-6.1-sol', finishedAt: '2020-01-01T00:00:00Z', failureSignal: quotaSig('usage limit reached') }, x).stdout, /已记入/);
  assert.equal(state().enabled, true);
  resetCodexFree();
  r = auto({ runId: 'cr2', name: 'cr2', route: 'gpt-6.1-sol', finishedAt: new Date(Date.now() + 5000).toISOString(), failureSignal: quotaSig('usage limit reached') }, x);
  assert.match(r.stdout, /已记入调遣令：codex 停用.*Codex 积分开关已自动关闭/);
  assert.equal(state().enabled, false); assert.match(state().reason, /自动关闭：积分开着仍报额度失败（cr2/);
  assert.match(row('codex'), /^\| codex \| 停用 \|.*自动：cr2/);
  // 其他执行者的额度失败不动开关
  credits('on', '--until', '+1d');
  assert.match(auto({ runId: 'cr3', name: 'cr3', route: 'grok-cli:grok-4.7', finishedAt: new Date(Date.now() + 5000).toISOString(), failureSignal: quotaSig(grokText, { httpStatus: 402 }) }, x).stdout, /已记入/);
  assert.equal(state().enabled, true);
  reset();
});

await test('run 结束钩子:ledger 写入结构化 quota 失败时自动记调遣令;无结构化信号不扫日志;Mini 上的 run 不在此处记', async () => {
  const keys = ['AGENT_FLEET_LEDGER', 'AGENT_FLEET_ORDER_FILE', 'HOME', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CONFIG_GLOBAL'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { ...Object.fromEntries(keys.filter(k => env[k]).map(k => [k, env[k]])), AGENT_FLEET_LEDGER: join(temp, 'ledger.jsonl') });
  try {
    const { recordRun } = await import('../src/ledger.mjs');
    const log = join(temp, 'run.log'); writeFileSync(log, 'Error: Internal error: API error (status 402 Payment Required): Grok Build usage balance exhausted\n');
    // 仅有日志里 402、无结构化 failureSignal → 不误记调遣令
    const recNoSig = { runId: 'h-nosig', name: 'hook-nosig', detach: true, status: 'failed', verdict: 'fail', model: 'grok-cli:grok-4.7', startedAt: '2026-11-13T05:00:00Z', finishedAt: '2026-11-13T05:01:00Z', logPath: log, error: 'Grok 退出码 1' };
    delete process.env.FLEET_MACHINE; recordRun(recNoSig);
    assert.match(row('grok'), /\| 正常 \|/);
    // 带结构化 quota failureSignal → 记账；Mini 上不记
    const rec = { ...recNoSig, runId: 'h1', name: 'hook-run', failureSignal: quotaSig(grokText, { httpStatus: 402 }) };
    process.env.FLEET_MACHINE = 'mini'; recordRun({ ...rec, runId: 'h0' });
    assert.match(row('grok'), /\| 正常 \|/);
    delete process.env.FLEET_MACHINE; recordRun(rec);
    assert.match(row('grok'), /^\| grok \| 停用 \| 20\d\d-.*自动：hook-run 2026-11-13 \d\d:01 报/);
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    delete process.env.FLEET_MACHINE;
  }
  reset();
});

await test('派单机路径:Mini run 失败结束,mini.record_quota_order 只读 Mini 结构化 failureSignal 后记账', () => {
  const py = `import sys, json, subprocess
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
import mini
# 无结构化 failureSignal（即使 Mini 有日志文本）→ 不记账
mini.call = lambda script, payload, timeout=30, kill_group=False: subprocess.CompletedProcess([], 0, stdout=json.dumps({'failureSignal': None, 'codexQuota': None}), stderr='')
mini.record_quota_order({'id': 'm0', 'name': 'mini-nosig'}, {'verdict': 'fail', 'status': 'failed', 'model': 'grok-cli:grok-4.7', 'resultPath': '/x/m0.result.md', 'finishedAt': '2026-11-13T05:01:00Z'})
# 有结构化 quota failureSignal → 记账
mini.call = lambda script, payload, timeout=30, kill_group=False: subprocess.CompletedProcess([], 0, stdout=json.dumps({'failureSignal': {'category': 'quota', 'code': 'quota', 'raw': 'API error (status 402 Payment Required): Grok Build usage balance exhausted', 'source': 'grok-runner', 'httpStatus': 402}, 'codexQuota': None}), stderr='')
mini.record_quota_order({'id': 'm1', 'name': 'mini-job'}, {'verdict': 'fail', 'status': 'failed', 'model': 'grok-cli:grok-4.7', 'resultPath': '/x/m1.result.md', 'finishedAt': '2026-11-13T05:01:00Z'})
mini.call = lambda *a, **k: (_ for _ in ()).throw(OSError('boom'))
mini.record_quota_order({'id': 'm2', 'name': 'x'}, {'verdict': 'fail', 'status': 'failed', 'model': 'grok-cli:grok-4.7', 'resultPath': '/x/m2.result.md'})
mini.record_quota_order({'id': 'm3', 'name': 'ok'}, {'verdict': 'ok', 'status': 'done', 'model': 'grok-cli:grok-4.7'})`;
  const r = sh('python3', ['-I', '-c', py]); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Mini 额度调遣令自动记账失败/);
  assert.doesNotMatch(r.stderr, /boom/);
  assert.match(row('grok'), /^\| grok \| 停用 .*自动：mini-job 2026-11-13 \d\d:01 报/);
  reset();
});

await test('默认新旧路径与软链 Git 同步：show 快进、set/clear/auto 推送、失败重试及本地回退', async () => {
  const userDir = join(home, '.agent-fleet');
  const oldDir = join(home, '.agents');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(oldDir, { recursive: true });
  const legacy = join(oldDir, 'dispatch-order.md');
  writeFileSync(legacy, seed.replace('仍只做文案', '旧路径独有'));
  const automatic = { AGENT_FLEET_ORDER_FILE: '' };
  assert.match(go(['order', 'show'], automatic).stdout, /旧路径独有/);

  const remote = join(temp, 'remote.git'), peer = join(temp, 'peer');
  const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  rmSync(join(repo, 'other.txt')); // 前面已验证本地模式不会提交无关文件，软链同步从干净仓开始。
  ok(git('commit', '--allow-empty', '-am', 'reset fixture'));
  ok(sh('git', ['init', '--bare', remote]));
  const branch = ok(git('branch', '--show-current'));
  ok(git('remote', 'add', 'origin', remote));
  ok(git('push', '-u', 'origin', branch));
  ok(sh('git', ['clone', '-b', branch, remote, peer]));
  const cfg = join(userDir, 'dispatch-order.md');
  symlinkSync(orderFile, cfg);
  const updatePeer = (before, after) => {
    ok(sh('git', ['-C', peer, 'pull', '--ff-only']));
    const file = join(peer, 'dispatch-order.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace(before, after));
    ok(sh('git', ['-C', peer, 'commit', '-am', 'peer change']));
    ok(sh('git', ['-C', peer, 'push']));
  };
  updatePeer('仍只做文案', '远端先改');
  assert.match(go(['order', 'show'], automatic).stdout, /远端先改/);
  assert.doesNotMatch(go(['order', 'show'], automatic).stdout, /旧路径独有/);
  updatePeer('远端先改', '保留远端改动');

  const gitHook = join(repo, '.git/hooks/pre-push');
  const concurrent = join(temp, 'concurrent.sh');
  writeFileSync(concurrent, `#!/bin/sh
set -e
git -C "$FLEET_TEST_PEER" pull --ff-only
printf '\n并发远端说明\n' >> "$FLEET_TEST_PEER/dispatch-order.md"
git -C "$FLEET_TEST_PEER" commit -am 'concurrent change'
git -C "$FLEET_TEST_PEER" push
`);
  writeFileSync(gitHook, '#!/bin/sh\nif [ ! -f .git/retry-marker ]; then touch .git/retry-marker; sh "$FLEET_TEST_SCRIPT" && exit 1; exit 2; fi\n', { mode: 0o755 });
  const set = go(['order', 'set', 'codex', '正常', '--reason', '手动恢复'], { ...automatic, FLEET_TEST_PEER: peer, FLEET_TEST_SCRIPT: concurrent });
  assert.equal(set.status, 0, set.stderr);
  assert.doesNotMatch(set.stderr, /未同步/);
  assert.match(text(), /保留远端改动/);
  assert.match(text(), /并发远端说明/);
  const remoteHead = () => ok(sh('git', ['--git-dir', remote, 'rev-parse', branch]));
  const head = () => ok(git('rev-parse', 'HEAD'));
  assert.equal(remoteHead(), head());
  await test('未跟踪的系统文件、编辑器文件和残留临时文件不阻塞写入，也不被覆盖或推送', () => {
    const files = ['.DS_Store', '.dispatch-order.md.swp', 'dispatch-order.md.tmp', 'other.txt'];
    for (const file of files) writeFileSync(join(repo, file), '保留 ' + file);
    const tracked = ok(git('ls-files'));
    const synced = result => {
      ok(result);
      assert.doesNotMatch(result.stderr, /未同步/);
      assert.equal(remoteHead(), head());
      assert.equal(ok(git('ls-tree', '--name-only', 'HEAD')), tracked);
      for (const file of files) assert.equal(readFileSync(join(repo, file), 'utf8'), '保留 ' + file);
    };
    synced(go(['order', 'set', 'codex', '优先'], automatic));
    assert.match(row('codex'), /优先/);
    synced(go(['order', 'clear', 'codex'], automatic));
    assert.match(row('codex'), /正常/);
    synced(auto({ name: 'sync-quota', route: 'grok-cli', failureSignal: quotaSig('usage balance exhausted') }, automatic));
    assert.match(row('grok'), /自动：sync-quota/);
    for (const file of files) rmSync(join(repo, file));
    assert.equal(ok(git('status', '--porcelain')), '');
  });
  writeFileSync(gitHook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const failed = go(['order', 'set', 'codex', '省着用'], automatic);
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /本地生效，未同步/);
  assert.match(row('codex'), /省着用/);
  assert.notEqual(remoteHead(), head());

  // 上次推送失败后另一台机器也改令，下一次写入应收敛，且两端内容都在。
  rmSync(gitHook);
  updatePeer('保留远端改动', '离线期间远端又改了');
  const recovered = go(['order', 'set', 'jev', '优先'], automatic);
  ok(recovered);
  assert.doesNotMatch(recovered.stderr, /未同步/);
  assert.match(text(), /离线期间远端又改了/);
  assert.match(row('codex'), /省着用/);
  assert.match(row('jev'), /优先/);
  assert.equal(remoteHead(), head());
  assert.equal(ok(git('worktree', 'list', '--porcelain')).split('worktree ').length, 2);
  assert.equal(ok(git('status', '--porcelain', '-uno')), '');

  await test('提交被钩子阻断后，下一次写入带上未提交的令并同步', () => {
    const hook = join(repo, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const before = head();
    const blocked = go(['order', 'set', 'gemini', '停用', '--reason', '离线期间远端又改了'], automatic);
    ok(blocked);
    assert.match(blocked.stderr, /未同步/);
    assert.equal(head(), before);
    assert.match(ok(git('status', '--porcelain')), /dispatch-order.md/);
    rmSync(hook);
    const next = go(['order', 'set', 'claude-api', '优先'], automatic);
    ok(next);
    assert.doesNotMatch(next.stderr, /未同步/);
    assert.match(row('gemini'), /停用/);
    assert.match(row('claude-api'), /优先/);
    assert.equal(ok(git('status', '--porcelain')), '');
    assert.equal(remoteHead(), head());
  });

  // 人工停用让自动记账没有新内容，也要送达上次离线时的调遣令。
  writeFileSync(gitHook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  ok(go(['order', 'set', 'grok', '停用', '--reason', '人工停用'], automatic));
  assert.notEqual(remoteHead(), head());
  rmSync(gitHook);
  updatePeer('离线期间远端又改了', '另一端更新');
  const skipped = spawnSync(script, ['order', 'auto'], { encoding: 'utf8', env: { ...env, ...automatic },
    input: JSON.stringify({ name: 'sync-existing', route: 'grok-cli', failureSignal: quotaSig('usage balance exhausted') }) });
  ok(skipped);
  assert.match(row('grok'), /人工停用/);
  assert.match(text(), /另一端更新/);
  assert.equal(remoteHead(), head());

  await test('自动记账无新令也补交草稿，远端不可达时本地保存，重连后恢复', () => {
    const info = { name: 'auto-recover', route: 'grok-cli', failureSignal: quotaSig('usage balance exhausted') };
    writeFileSync(orderFile, text().replace('人工停用', '人工停用草稿'));
    const unchanged = auto(info, automatic);
    ok(unchanged);
    assert.match(unchanged.stdout, /未改/);
    assert.match(row('grok'), /人工停用草稿/);
    assert.equal(ok(git('status', '--porcelain')), '');
    assert.equal(remoteHead(), head());
    ok(git('remote', 'set-url', 'origin', join(temp, 'missing.git')));
    const started = Date.now();
    const offline = go(['order', 'clear', 'claude-api'], automatic);
    const elapsed = Date.now() - started;
    ok(offline);
    console.log('不可达远端写入耗时 ' + elapsed + ' ms');
    assert.ok(elapsed < 10000);
    assert.match(offline.stderr, /本地生效，未同步/);
    assert.match(row('claude-api'), /正常/);
    assert.notEqual(remoteHead(), head());
    ok(git('remote', 'set-url', 'origin', remote));
    ok(auto(info, automatic));
    assert.equal(remoteHead(), head());
    const marker = join(repo, '.git/MERGE_HEAD');
    writeFileSync(marker, head() + '\n');
    const refused = auto(info, automatic);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /未完成的 Git 操作/);
    rmSync(marker);
    assert.equal(remoteHead(), head());
  });

  // 同一执行者以更新的指令为准。时间相同、内容不同则保留双方，明确告警。
  const offlineChange = (state, localTime, peerTime) => {
    ok(sh('git', ['-C', peer, 'pull', '--ff-only']));
    const before = row('codex');
    const line = value => `| codex | ${value} | 用户另说 | |`;
    writeFileSync(orderFile, text().replace(before, line('停用').replace('另说 | |', '另说 | 私人原因 |')));
    const dated = (cwd, at, name) => ok(sh('git', ['-C', cwd, 'commit', '-am', 'chore(order): codex ' + name],
      { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }));
    dated(repo, localTime, '停用');
    const file = join(peer, 'dispatch-order.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace(before, line(state)));
    dated(peer, peerTime, state);
    ok(sh('git', ['-C', peer, 'push']));
  };
  const early = '2026-01-01T00:00:00Z', late = '2026-01-01T00:01:00Z';
  offlineChange('优先', early, late);
  const newer = go(['order', 'clear', 'jev'], automatic);
  ok(newer);
  assert.doesNotMatch(newer.stderr, /未同步/);
  assert.match(row('codex'), /优先/);
  const body = ok(git('log', '-1', '--merges', '--format=%b'));
  for (const notice of [newer.stderr, body]) {
    assert.match(notice, /codex：替代本地 [a-f0-9]{12} 的「停用」，保留「优先」/);
    assert.doesNotMatch(notice, /私人原因/);
  }
  assert.equal(remoteHead(), head());
  // 本地有其他人未推的提交时，仍允许本机记令，但不替他人发布。
  const isolated = join(temp, 'foreign-ahead');
  ok(sh('git', ['clone', '-b', branch, remote, isolated]));
  const isolatedLink = join(temp, 'foreign-order.md');
  symlinkSync(join(isolated, 'dispatch-order.md'), isolatedLink);
  writeFileSync(join(isolated, 'notes.md'), 'unpublished');
  ok(sh('git', ['-C', isolated, 'add', 'notes.md']));
  ok(sh('git', ['-C', isolated, 'commit', '-m', 'unrelated']));
  const foreign = go(['order', 'set', 'jev', '优先'], { AGENT_FLEET_ORDER_FILE: isolatedLink });
  ok(foreign);
  assert.match(foreign.stderr, /未同步/);
  assert.equal(remoteHead(), head());
  assert.equal(readFileSync(join(isolated, 'notes.md'), 'utf8'), 'unpublished');

  const localDraft = readFileSync(isolatedLink, 'utf8') + '本机未提交内容';
  writeFileSync(isolatedLink, localDraft);
  // notes.md 已提交到本地分支，工作区和暂存区的改动都必须阻止写入。
  const notes = join(isolated, 'notes.md');
  writeFileSync(notes, '他人改动');
  for (const staged of [false, true]) {
    if (staged) ok(sh('git', ['-C', isolated, 'add', 'notes.md']));
    const dirty = go(['order', 'clear', 'jev'], { AGENT_FLEET_ORDER_FILE: isolatedLink });
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /未提交改动/);
    assert.equal(readFileSync(notes, 'utf8'), '他人改动');
    assert.equal(ok(sh('git', ['-C', isolated, 'show', ':notes.md'])), staged ? '他人改动' : 'unpublished');
  }
  assert.equal(readFileSync(isolatedLink, 'utf8'), localDraft);
  assert.equal(remoteHead(), head());

  offlineChange('正常', late, late);
  const peerTip = remoteHead();
  const tie = go(['order', 'set', 'jev', '优先'], automatic);
  ok(tie);
  assert.match(tie.stderr, /未同步/);
  assert.equal(remoteHead(), peerTip);
  assert.match(row('codex'), /停用/);
  assert.equal(ok(git('status', '--porcelain', '-uno')), '');
});

console.log(`\n调遣令测试全部通过(${checks} 组)。`);
