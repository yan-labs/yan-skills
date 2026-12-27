#!/usr/bin/env node
/**
 * semrush-trends.mjs —— 一个或一批网站的 Semrush「流量与市场」（.Trends）子报表，可断点续跑。
 *
 * 用法：
 *   node semrush-trends.mjs --domains example.com,example.org --out-dir <目录>
 *   node semrush-trends.mjs --domain example.com --out-dir <目录> --reports countries,top-pages
 *
 * 默认六张：traffic-overview、sources-destinations、countries、top-pages、organic-search、paid-search。
 * 其它 .Trends 路由名（ai-traffic、demographics、audience-overlap、subfolders-subdomains …）也能传。
 * 写到 <目录>/<域名>/<报表>.json；已完整的跳过，--force 重采。
 *
 * 可选：--top-pages-max <n> 主要页面最多翻几页（默认 4，每页约 50–100 行）、--node、--window。
 * 退出码：0 全部完整；1 有缺项（重跑本命令补）；2 参数错；4 每日报告限额用完，已停；5 面板登录过期，已停。
 *
 * 为什么不用 `?q=域名` 深链：2026-12 起它时好时坏，常落到上一个人的列表或空白页（query-dropped）。
 * 本命令先在页面上新建一个分析列表拿到 `lid`，之后每张报表都带 `lid`，并核对页头当前域名；
 * 对不上就不收。域名对应的 lid 存在 <目录>/<域名>/_lid.json，重跑复用。
 *
 * 读数口径：
 *   - `status: "no-table"` 只说明这张报表当前没有数据表。图表型路由的数字在 `text` 里，不等于没有流量。
 *   - 按根域名统计；子域名会被面板并回根域名，页头域名对不上时本命令报错而不是给根域名的数。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFlags, resolveSession, showHelpIfRequested } from './opencli-core.mjs';
import { gotoInTool, launchTool, redactSecrets, TOOLS } from './lib-tools-share.mjs';
import { DEEP_DOM_JS } from './lib-deep-dom.mjs';
import { resolveWindowStrategy } from './lib-automation-window.mjs';
import { normalizeSuiteDomain } from './lib-similarweb-suite.mjs';
import { DEFAULT_WINDOW, normalizeDomain, parseTrafficSummary } from './semrush-traffic.mjs';

export const DEFAULT_TRENDS_REPORTS = ['traffic-overview', 'sources-destinations', 'countries', 'top-pages', 'organic-search', 'paid-search'];
const EXIT = { ok: 0, incomplete: 1, usage: 2, quota: 4, blocked: 5 };
const QUOTA = /已达到每日报告限额|已达到每日\s*Semrush\s*限额|daily report limit reached|reached your daily limit/i;
const EMPTY = /我们未能找到|未找到任何数据|Nothing found|We couldn't find any data|No data available|数据不足|暂无数据/i;
const EMPTY_MIN_MS = 15_000;
/** 这几张本来就没有数据表，只有图：文字稳定下来就收，不等一张不会出现的表。 */
const CHART_ONLY = new Set(['referral', 'paid-search', 'organic-social', 'paid-social', 'email', 'display-ads', 'socioeconomics', 'daily-trends', 'behavior']);

export function buildTrendsUrl(origin, report, lid) {
  if (!/^[a-z-]+$/.test(report)) throw new Error(`报表名不对：${report}`);
  return `${String(origin).replace(/\/+$/, '')}/analytics/traffic/${report}/?searchType=domain${lid ? `&lid=${lid}` : ''}`;
}

/** 空表也会有一行「未找到任何数据」，那是提示不是数据。 */
const realTables = (tables) => (tables || []).map((t) => ({ headers: t.headers, rows: t.rows.filter((row) => row.some((c) => c && !EMPTY.test(c))) }))
  .filter((t) => t.rows.length);

/**
 * 一次读数能说明什么：quota / wrong-target / loading / data / no-table。
 * 有数据行就不看限额文案：关键词表里真会出现「limit reached」这类搜索词。
 */
export function evaluateTrends(report, cap, { domain, lid, elapsedMs = 0 }) {
  const text = String(cap?.text || '');
  const tables = realTables(cap?.tables);
  if (!tables.length && QUOTA.test(text)) return { state: 'quota' };
  if (!cap || cap.vis !== 'visible') return { state: 'loading' };
  if (cap.activeDomain && (cap.activeDomain !== domain || (cap.lid && lid && cap.lid !== String(lid)))) return { state: 'wrong-target' };
  // 页头域名还没挂出来，就还不能证明这页是谁的。
  if (!cap.activeDomain || !new URL(cap.url).pathname.includes(`/analytics/traffic/${report}`)) return { state: 'loading' };
  if (cap.placeholders > 0 && elapsedMs < 45_000) return { state: 'loading' };
  if (report === 'traffic-overview') {
    const summary = parseTrafficSummary(text);
    if (summary && summary.visits !== null) return { state: 'data', summary, print: JSON.stringify([summary, tables]) };
  } else if (tables.length) return { state: 'data', print: JSON.stringify(tables) };
  if (elapsedMs >= EMPTY_MIN_MS && EMPTY.test(text)) return { state: 'no-table', print: 'EMPTY' };
  if (elapsedMs >= EMPTY_MIN_MS && CHART_ONLY.has(report)) return { state: 'no-table', print: text };
  return { state: 'loading' };
}

export function trendsRecordProblems(report, record) {
  if (!record) return ['missing'];
  const problems = [];
  if (record.status !== 'complete' && record.status !== 'no-table') problems.push(record.status || 'not-finished');
  if (record.activeDomain !== record.domain) problems.push('wrong-target');
  if (record.status === 'complete' && report === 'traffic-overview' && record.summary?.visits == null) problems.push('no-visits');
  if (record.status === 'complete' && report !== 'traffic-overview' && !record.tables?.some((t) => t.rows.length)) problems.push('no-rows');
  return problems;
}

const ACTIVE = `(() => {
  const a = [...document.querySelectorAll('[data-testid="edit-area"] [data-testid="text"]')].map((e) => (e.innerText || '').trim().toLowerCase()).filter(Boolean);
  if (a.length) return a;
  return [...document.querySelectorAll('[data-testid="target-tag-list"] [data-testid="target-tag-main"]')].map((e) => (e.innerText || '').trim().toLowerCase()).filter(Boolean);
})()`;
const LID = `((location.href.match(/[?&]lid=(\\d+)/) || [])[1] || '')`;
const READ_JS = `(() => {
  ${DEEP_DOM_JS}
  const clean = (e) => (e.innerText || '').replace(/\\s+/g, ' ').trim();
  const root = document.body || document.documentElement;
  const active = ${ACTIVE};
  const tables = [];
  for (const g of deepQueryAll(root, '[role=grid], [role=table], table').slice(0, 8)) {
    const headers = deepQueryAll(g, '[role=columnheader], th').map(clean).filter(Boolean);
    const rows = deepQueryAll(g, '[role=row], tr').map((r) => deepQueryAll(r, '[role=gridcell], [role=cell], td').map(clean)).filter((c) => c.length);
    if (rows.length) tables.push({ headers, rows });
  }
  return JSON.stringify({ url: location.href, vis: document.visibilityState, lid: ${LID}, activeDomain: active.length === 1 ? active[0] : (active.length ? active.join(',') : ''),
    placeholders: deepQueryAll(root, '[aria-busy=true], [role=progressbar]').length, tables, text: deepTextSample(root, { maxChars: 60000 }) });
})()`;
const SCROLL_JS = (ratio) => `(() => { window.scrollTo(0, Math.round(document.body.scrollHeight * ${ratio})); return JSON.stringify({ ok: 1 }); })()`;
const NEXT_JS = `(() => { ${DEEP_DOM_JS}
  for (const b of deepQueryAll(document.body, 'button, a')) {
    const label = ((b.innerText || '').trim() + ' ' + (b.getAttribute('aria-label') || '')).trim();
    if (/(?:^|\\s)(?:Next|下一页)(?:\\s|$)/.test(label) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') { b.click(); return JSON.stringify({ clicked: true }); }
  }
  return JSON.stringify({ clicked: false });
})()`;
/** 新建分析列表：菜单「未命名列表 → 开始新分析」，填域名，保存，等到有 lid 且页头只有这个域名。 */
const CREATE_JS = (domain) => `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const initialLid = ${LID};
  const isVis = (e) => e && e.offsetParent !== null && getComputedStyle(e).visibility !== 'hidden';
  const byText = (sel, re) => [...document.querySelectorAll(sel)].find((e) => isVis(e) && re.test((e.innerText || '').trim()) && !e.disabled);
  const inputSelector = 'input[placeholder="输入域名、子域名或子文件夹"], input[aria-label="Input target"]';
  const addSelector = 'input[placeholder="添加域名"], input[aria-label="添加域名"], input[aria-label="Add domain"], input[placeholder*="域名"], input[placeholder*="domain" i]';
  const findInput = (sel) => [...document.querySelectorAll(sel)].find(isVis);
  let input, list;
  for (let i = 0; i <= 40; i += 1) {
    input = findInput(inputSelector);
    list = byText('button', /^(?:Untitled list|未命名列表|Unsaved|未保存)$/i);
    if (input || list || findInput(addSelector)) break;
    if (i < 40) await wait(500);
  }
  if (!input && list) {
    list.click(); await wait(1400);
    const fresh = byText('button, a, [role=menuitem], [role=option], div', /^(?:开始新分析|Start new analysis|Create new list|新建列表)$/i);
    if (fresh) { fresh.click(); await wait(2500); }
  }
  input = findInput(inputSelector);
  const inline = !input;
  if (inline) {
    const clear = [...document.querySelectorAll('button[aria-label="Clear"], button[aria-label="清除"]')].find(isVis);
    if (clear) { clear.click(); await wait(800); }
    else for (const remove of [...document.querySelectorAll('button[data-testid="target-tag-remove"]')].filter(isVis)) { remove.click(); await wait(500); }
    input = findInput(addSelector);
  }
  if (!input) return JSON.stringify({ ok: false, error: '找不到域名输入框' });
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(domain)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true })); await wait(800);
  for (const type of inline ? ['keydown', 'keypress', 'keyup'] : ['keydown']) input.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  await wait(1000);
  const save = byText('button', /^(?:保存更改|分析|创建|应用|Save changes|Analyze|Create|Apply)$/i);
  if (save) save.click();
  else if (!inline) return JSON.stringify({ ok: false, error: '找不到可点的保存或分析按钮' });
  for (let i = 0; i < 10; i += 1) {
    await wait(2000);
    const lid = ${LID}; const active = ${ACTIVE};
    if (lid && lid !== initialLid && active.length === 1 && active[0] === ${JSON.stringify(domain)}) return JSON.stringify({ ok: true, lid });
  }
  return JSON.stringify({ ok: false, error: '等不到新列表', lid: ${LID}, active: ${ACTIVE} });
})()`;

/** 登录过期与冻结/冷却是两个错误码，都不是重跑能解决的。 */
const PANEL_LOCKED = new Set(['TOOLS_SHARE_BLOCKED', 'TOOLS_SHARE_DASHBOARD_AUTH_REQUIRED']);

export class TrendsStop extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

/** 采一个域名。浏览器动作由调用方注入，便于离线测。 */
export async function collectTrends({
  domain, outDir, origin, reports, evalPage, goto, force = false, topPagesMax = 4, ensureVisible = async () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, timeoutMs = 75_000, log = () => {},
}) {
  const dir = path.join(outDir, domain);
  mkdirSync(dir, { recursive: true });
  const fileOf = (id) => path.join(dir, `${id}.json`);
  const read = (id) => { try { return JSON.parse(readFileSync(fileOf(id), 'utf8')); } catch { return null; } };
  const write = (id, value) => {
    writeFileSync(`${fileOf(id)}.tmp`, `${redactSecrets(JSON.stringify(value, null, 2))}\n`);
    renameSync(`${fileOf(id)}.tmp`, fileOf(id));
  };
  const errors = {};
  const todo = reports.filter((id) => force || trendsRecordProblems(id, read(id)).length);
  for (const id of reports.filter((name) => !todo.includes(name))) log(`${domain} ${id}: 已有完整结果，跳过`);
  if (!todo.length) return { domain, errors };

  async function createLid() {
    let last;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await ensureVisible();
      await goto(buildTrendsUrl(origin, 'traffic-overview'));
      last = await evalPage(CREATE_JS(domain), 90_000);
      if (last?.ok) { write('_lid', { domain, lid: last.lid }); return last.lid; }
      log(`${domain}: 建列表第 ${attempt} 次没成（${last?.error}）`);
    }
    const cap = await evalPage(READ_JS).catch(() => null);
    if (QUOTA.test(cap?.text || '')) throw new TrendsStop('quota', '面板每日报告限额已用完');
    throw new Error(`建不出分析列表：${last?.error}`);
  }
  let lid = read('_lid')?.lid || await createLid();

  async function settle(id, reject = null) {
    const startedAt = now();
    let print = null; let repeats = 0; let last = null;
    while (now() - startedAt < timeoutMs) {
      last = await evalPage(READ_JS);
      const seen = evaluateTrends(id, last, { domain, lid, elapsedMs: now() - startedAt });
      if (seen.state === 'quota') throw new TrendsStop('quota', `${domain} ${id}: 面板每日报告限额已用完`);
      if (seen.state === 'wrong-target') throw Object.assign(new Error(`页头域名是 ${last.activeDomain}，不是 ${domain}`), { wrongTarget: true });
      if (last?.vis !== 'visible') await ensureVisible();
      if (seen.state === 'loading' || seen.print === reject) { print = null; repeats = 0; } else {
        repeats = seen.print === print ? repeats + 1 : 1;
        print = seen.print;
        if (repeats >= (seen.state === 'data' ? 2 : 3)) return { ...seen, cap: last };
      }
      await sleep(2_500);
    }
    write(`_timeout-${id}`, { domain, id, ...last });
    // 页头一直没有域名：多半是存下来的旧列表失效了，按目标不对处理，换新列表重试。
    throw Object.assign(new Error(`${Math.round(timeoutMs / 1000)} 秒内没读稳（现场 _timeout-${id}.json）`), { wrongTarget: !last?.activeDomain });
  }

  async function collectOne(id) {
    await ensureVisible();
    await goto(buildTrendsUrl(origin, id, lid));
    for (const ratio of [0.5, 1, 0]) { await evalPage(SCROLL_JS(ratio)); await sleep(1_200); }
    const got = await settle(id);
    const record = {
      status: got.state === 'data' ? 'complete' : 'no-table', domain, report: id, lid, activeDomain: got.cap.activeDomain,
      period: got.cap.text.match(/\d{4}年\d{1,2}月/)?.[0] || got.cap.text.match(/\b[A-Z][a-z]{2,8} \d{4}\b/)?.[0] || null,
      capturedAt: new Date(now()).toISOString(), url: got.cap.url, ...(got.summary ? { summary: got.summary } : {}),
      tables: realTables(got.cap.tables), text: got.cap.text,
    };
    if (id === 'top-pages' && got.state === 'data') {
      record.pagesCaptured = 1;
      let previous = got.print;
      while (record.pagesCaptured < topPagesMax && (await evalPage(NEXT_JS))?.clicked) {
        // 点了「下一页」但表没换，说明已到末页或没加载出来：如实停在这一页，不重复收。
        const next = await settle(id, previous).catch((error) => { if (error instanceof TrendsStop) throw error; return null; });
        if (!realTables(next?.cap?.tables).length) { record.paginationStopped = `第 ${record.pagesCaptured + 1} 页没读出来`; break; }
        record.tables[0].rows.push(...realTables(next.cap.tables)[0].rows);
        previous = next.print;
        record.pagesCaptured += 1;
      }
    }
    write(id, record);
  }

  for (const id of todo) {
    try {
      try { await collectOne(id); } catch (error) {
        // 旧 lid 过期或被人改过：换一个新列表再试一次。
        if (!error.wrongTarget) throw error;
        log(`${domain} ${id}: ${error.message}，换新列表重试`);
        lid = await createLid();
        await collectOne(id);
      }
      log(`${domain} ${id}: ${read(id).status === 'no-table' ? '没有数据表' : '完成'}`);
    } catch (error) {
      if (error instanceof TrendsStop || PANEL_LOCKED.has(error?.code)) throw error;
      errors[id] = redactSecrets(error?.message || String(error));
      log(`${domain} ${id}: 失败 ${errors[id]}`);
    }
  }
  return { domain, errors };
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  showHelpIfRequested(flags, import.meta.url);
  const fail = (message) => { console.error(message); process.exit(EXIT.usage); };
  const log = (message) => console.error(`[trends ${new Date().toTimeString().slice(0, 8)}] ${redactSecrets(message)}`);
  if (typeof flags['out-dir'] !== 'string') fail('缺 --out-dir。用法见 --help');
  const outDir = path.resolve(flags['out-dir']);
  const entries = (typeof flags['domains-file'] === 'string' ? readFileSync(flags['domains-file'], 'utf8').split(/\r?\n/) : String(flags.domains || flags.domain || '').split(','))
    .map((v) => v.trim()).filter((v) => v && !v.startsWith('#'));
  const invalid = entries.filter((v) => !normalizeSuiteDomain(v));
  if (!entries.length || invalid.length) fail(invalid.length ? `不是域名：${invalid.join(', ')}` : '没有域名。传 --domains 或 --domains-file');
  const domains = [...new Set(entries.map(normalizeDomain))];
  const reports = typeof flags.reports === 'string' ? flags.reports.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_TRENDS_REPORTS;
  if (reports.some((id) => !/^[a-z-]+$/.test(id))) fail(`报表名不对：${reports.join(',')}`);

  // 重采失败会留下旧文件，要标出来，不能当成这次采到的。
  const runErrors = {};
  const recordOf = (domain, id) => { try { return JSON.parse(readFileSync(path.join(outDir, domain, `${id}.json`), 'utf8')); } catch { return null; } };
  const results = () => domains.flatMap((domain) => reports.map((id) => {
    const record = recordOf(domain, id);
    return { domain, report: id, status: record?.status ?? 'missing', rows: record?.tables?.[0]?.rows?.length ?? 0, visits: record?.summary?.visits, problems: [...trendsRecordProblems(id, record), ...(runErrors[domain]?.[id] ? [`本次没采到：${runErrors[domain][id]}`] : [])] };
  }));
  let exitCode = EXIT.ok;
  let launched;
  if (flags.force || results().some((r) => r.problems.length)) {
    const strategy = resolveWindowStrategy({ windowFlag: flags.window, fallbackWindowMode: DEFAULT_WINDOW });
    try {
      launched = await launchTool({
        session: resolveSession(flags, 'semrush-trends', 'semrush'), tool: 'semrush', node: flags.node, window: strategy.launchWindow,
        fallbackWindow: strategy.fallbackWindowMode, automationDisplay: flags['automation-display'], wait: 7, timeout: 60,
      });
      for (const [index, domain] of domains.entries()) {
        log(`${index + 1}/${domains.length} ${domain}`);
        try {
          const done = await collectTrends({
            domain, outDir, origin: `https://${TOOLS.semrush.origin}`, reports, log, force: Boolean(flags.force), topPagesMax: Number(flags['top-pages-max'] || 4),
            evalPage: launched.evalPage, goto: (url) => gotoInTool(launched.evalPage, url, 6, { allowRedirect: true }),
            ensureVisible: async () => { await launched.automationWindow?.ensureVisible('trends'); },
          });
          runErrors[domain] = done.errors;
        } catch (error) {
          if (error instanceof TrendsStop || PANEL_LOCKED.has(error?.code)) throw error;
          runErrors[domain] = Object.fromEntries(reports.map((id) => [id, error.message]));
          log(`${domain}: 失败 ${error.message}`);
        }
      }
    } catch (error) {
      exitCode = error?.kind === 'quota' ? EXIT.quota : PANEL_LOCKED.has(error?.code) ? EXIT.blocked : EXIT.incomplete;
      log(`已停：${error?.message || error}`);
    } finally {
      try { await launched?.closeBrowserSession?.(); } catch (error) { log(`标签页没关成：${error.message}`); }
      await launched?.releaseBrowserLocks?.();
    }
  }
  const rows = results();
  if (flags.json) console.log(JSON.stringify(rows, null, 2));
  else for (const r of rows) console.log(`${r.problems.length ? '✗' : '✓'} ${r.domain}  ${r.report}  ${r.status === 'no-table' ? '没有数据表（数字可能在图里，看 text）' : `${r.rows} 行`}${r.visits != null ? `  访问量=${r.visits}` : ''}${r.problems.length ? `  问题：${r.problems.join('; ')}` : ''}`);
  process.exitCode = exitCode || (rows.some((r) => r.problems.length) ? EXIT.incomplete : EXIT.ok);
}

const invokedAsScript = process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedAsScript) await main();
