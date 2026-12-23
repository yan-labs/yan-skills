#!/usr/bin/env node
/**
 * similarweb-suite.mjs —— 一个或一批网站的 Similarweb 整套数据：采集、断点续跑、审计，一条命令。
 *
 * 用法：
 *   node similarweb-suite.mjs --domains example.com,example.org --out-dir <目录>
 *   node similarweb-suite.mjs --domains-file sites.txt --out-dir <目录>     # 每行一个域名，# 开头忽略
 *   node similarweb-suite.mjs --audit --out-dir <目录> [--domains …]        # 只审计，不开浏览器
 *   开跑前单独查剩余额度：node tools-share-node.mjs quota --tool similarweb
 *
 * 每站 9 份：performance、channels、audience-geo、landing-pages-{organic,paid,total}、
 * keywords-{total,organic,paid}（全部分页），写到 <目录>/<域名>/<报表>.json。
 * 同一条命令重跑即续跑：完整的跳过，关键词从断开的那一页接着翻。跑完自动审计，写 <目录>/audit.json。
 *
 * 可选：
 *   --only a,b            只采这些；landing-pages、keywords 是组名
 *   --search-type <t>     落地页与关键词的口径：domain（默认）| subdomain
 *   --max-quota <n>       开跑前面板额度已用到 n% 就不开跑（默认 95）；--skip-quota 不查
 *   --node <n>            面板节点
 *   --window <mode>       默认 dedicated
 *   --force               忽略已有结果重采
 *   --json                审计结果打印成 JSON
 *
 * 退出码：0 全部完整；1 有缺项（重跑本命令补）；2 参数错；4 今日额度用完，已停（次日 00:05 后重跑）；
 *         5 面板登录过期、冻结或冷却，已停。
 *
 * 面板共用：启动器按工具加锁，另一个任务在用时本命令排队等待，等满 10 分钟报错退出。
 * 额度粗估：每份报表、每页关键词约 0.17%；小站一套约 2%，几千词的站可到 10%。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFlags, resolveSession, showHelpIfRequested } from './opencli-core.mjs';
import { gotoInTool, launchTool, redactSecrets, TOOLS } from './lib-tools-share.mjs';
import { auditSuite, collectDomain, EXIT, formatAudit, hasRecords, normalizeSuiteDomain, PanelStop, resolveReports } from './lib-similarweb-suite.mjs';

const flags = parseFlags(process.argv.slice(2));
showHelpIfRequested(flags, import.meta.url);
const fail = (code, message) => { console.error(message); process.exit(code); };
const log = (message) => console.error(`[suite ${new Date().toTimeString().slice(0, 8)}] ${redactSecrets(message)}`);

if (typeof flags['out-dir'] !== 'string') fail(EXIT.usage, '缺 --out-dir。用法见 --help');
const outDir = path.resolve(flags['out-dir']);
const searchType = String(flags['search-type'] || 'domain');
// 只审计且没指定口径时，不拿默认口径去否定已有文件。
const auditScope = flags.audit && !flags['search-type'] ? null : searchType;
const runErrors = {};
if (!['domain', 'subdomain'].includes(searchType)) fail(EXIT.usage, '--search-type 只能是 domain 或 subdomain');
let reports;
try { reports = resolveReports(typeof flags.only === 'string' ? flags.only : null); } catch (error) { fail(EXIT.usage, error.message); }

let requested = [];
if (typeof flags['domains-file'] === 'string') requested = readFileSync(flags['domains-file'], 'utf8').split(/\r?\n/);
else if (flags.domains || flags.domain) requested = String(flags.domains || flags.domain).split(',');
else if (flags.audit) {
  try { requested = readdirSync(outDir, { withFileTypes: true }).filter((e) => e.isDirectory() && resolveReports().some((id) => existsSync(path.join(outDir, e.name, `${id}.json`)))).map((e) => e.name); } catch { /* 下面按没有域名处理 */ }
}
const entries = requested.map((value) => value.trim()).filter((value) => value && !value.startsWith('#'));
const invalid = entries.filter((value) => !normalizeSuiteDomain(value));
if (invalid.length) fail(EXIT.usage, `不是域名：${invalid.join(', ')}`);
const domains = [...new Set(entries.map(normalizeSuiteDomain))];
if (!domains.length) fail(EXIT.usage, '没有域名。传 --domains、--domains-file，或对已有目录用 --audit');

function finishWithAudit() {
  const audit = auditSuite({ outDir, domains, reports, searchType: auditScope, runErrors });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'audit.json'), `${JSON.stringify({ auditedAt: new Date().toISOString(), reports, ...audit }, null, 2)}\n`);
  console.log(flags.json ? JSON.stringify(audit, null, 2) : formatAudit(audit));
  return audit.pass ? EXIT.ok : EXIT.incomplete;
}

if (flags.audit) process.exit(finishWithAudit());
if (!flags.force && domains.every((domain) => hasRecords(outDir, domain)) && auditSuite({ outDir, domains, reports, searchType: auditScope, runErrors }).pass) {
  log('全部已有完整结果，没有要采的');
  process.exit(finishWithAudit());
}

if (!flags['skip-quota']) {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./tools-share-node.mjs', import.meta.url)), 'quota', '--tool', 'similarweb'], { encoding: 'utf8', timeout: 12 * 60_000 });
  let used = null;
  try { used = JSON.parse(child.stdout).usedPercent; } catch { /* 读不到额度不拦，跑到一半用完会自己停 */ }
  if (used === null) log(`读不到面板额度，继续跑：${String(child.stderr || '').trim().split('\n').at(-1)?.slice(0, 200) || '无输出'}`);
  else {
    log(`面板今日额度已用 ${used}%`);
    if (used >= 100 || used >= Number(flags['max-quota'] || 95)) fail(EXIT.quota, `面板今日额度已用 ${used}%，不开跑；次日 00:05 后重跑同一条命令`);
  }
}

/** 登录过期与冻结/冷却是两个错误码，都不是重跑能解决的。 */
const PANEL_LOCKED = new Set(['TOOLS_SHARE_BLOCKED', 'TOOLS_SHARE_DASHBOARD_AUTH_REQUIRED']);
let exitCode = EXIT.ok;
let launched;
try {
  launched = await launchTool({
    session: resolveSession(flags, 'similarweb-suite', 'similarweb'), tool: 'similarweb', node: flags.node,
    window: String(flags.window || 'dedicated'), fallbackWindow: 'dedicated', automationDisplay: flags['automation-display'] || 'off',
    wait: 5, timeout: 60,
  });
  const origin = `https://${TOOLS.similarweb.origin}`;
  for (const [index, domain] of domains.entries()) {
    log(`${index + 1}/${domains.length} ${domain}`);
    const done = await collectDomain({
      domain, outDir, origin, reports, searchType, force: Boolean(flags.force), log, evalPage: launched.evalPage,
      goto: (url) => gotoInTool(launched.evalPage, url, 8, { allowRedirect: true }),
      ensureVisible: async () => { await launched.automationWindow?.ensureVisible('suite'); },
    });
    runErrors[domain] = done.errors;
  }
} catch (error) {
  const message = redactSecrets(error?.message || String(error));
  if (error instanceof PanelStop) exitCode = error.kind === 'quota' ? EXIT.quota : EXIT.blocked;
  else if (PANEL_LOCKED.has(error?.code)) exitCode = EXIT.blocked;
  else exitCode = /配额已经?耗尽|今日额度/.test(message) ? EXIT.quota : EXIT.incomplete;
  log(`已停：${message}`);
} finally {
  // 关掉自己的标签页再放锁，下一个任务才不会接到别人的页面。
  try { await launched?.closeBrowserSession?.(); } catch (error) { log(`标签页没关成：${error.message}`); }
  await launched?.releaseBrowserLocks?.();
}
const auditCode = finishWithAudit();
process.exitCode = exitCode || auditCode;
