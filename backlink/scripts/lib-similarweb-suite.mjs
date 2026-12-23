/**
 * lib-similarweb-suite.mjs —— Similarweb 单站 9 份报表的「怎么读、什么算读完、怎么审计」。
 *
 * 命令入口是 similarweb-suite.mjs。解析全部复用 lib-similarweb.mjs，这里只管完成判据和流程，
 * 浏览器动作由调用方注入（evalPage / goto），所以能离线测。
 *
 * 完成判据（每一条都对应一次真实误判）：
 *   - 空态文案会在加载途中闪现：至少等 EMPTY_MIN_MS，且连续 3 次一致才算真空。
 *   - 切标签后 URL 先变、表格后换：付费落地页必须有「花费」列；表格内容和上一个标签
 *     一模一样时继续等到 SAME_TABLE_MIN_MS，确实相同才收。
 *   - 标签页不可见时的读数一律不收，只计数。
 *   - 额度用完判据不看已经渲染出数据行的页面：用户搜索词里就有「quota exhausted」这种词。
 *   - 总览的「总访问量」和渠道表的合计是两张表各自的分母，可以差几倍；审计里并列，不互相换算。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  compact, deriveChannelDetailRows, deriveChannels, deriveGeoRows, deriveMetrics,
  deriveOverviewSupplementalBlocks, deriveScopeEvidence, deriveSiteKeywordRows, deriveSiteKeywordStatCards,
  SIMILARWEB_SCROLL_CONTAINER_SELECTOR, SW_GEO_TABLE_CELLS, SW_ROW_MAJOR_TABLE_CELLS, SW_SITE_KEYWORD_STAT_CARDS,
} from './lib-similarweb.mjs';
import { redactSecrets } from './lib-tools-share.mjs';

export const EXIT = { ok: 0, incomplete: 1, usage: 2, quota: 4, blocked: 5 };
export const EMPTY_MIN_MS = 18_000;
export const SAME_TABLE_MIN_MS = 24_000;
export const PARTIAL_METRICS_MIN_MS = 35_000;

export const SUITE_REPORTS = [
  { id: 'performance', kind: 'performance' },
  { id: 'channels', kind: 'channels' },
  { id: 'audience-geo', kind: 'geo' },
  { id: 'landing-pages-organic', kind: 'landing', tab: 'Organic' },
  { id: 'landing-pages-paid', kind: 'landing', tab: 'Paid' },
  { id: 'landing-pages-total', kind: 'landing', tab: 'Total' },
  { id: 'keywords-total', kind: 'keywords', tab: 'Total' },
  { id: 'keywords-organic', kind: 'keywords', tab: 'Organic' },
  { id: 'keywords-paid', kind: 'keywords', tab: 'Paid' },
];
const specOf = (id) => {
  const spec = SUITE_REPORTS.find((r) => r.id === id);
  if (!spec) throw new Error(`unknown report "${id}"; choose from ${SUITE_REPORTS.map((r) => r.id).join(', ')}`);
  return spec;
};

/** `--only` 接受报表名，或 landing-pages / keywords 两个组名。 */
export function resolveReports(only) {
  if (!only) return SUITE_REPORTS.map((r) => r.id);
  const wanted = String(only).split(',').map((s) => s.trim()).filter(Boolean);
  const ids = wanted.flatMap((name) => {
    const group = SUITE_REPORTS.filter((r) => r.tab && r.id.slice(0, r.id.lastIndexOf('-')) === name).map((r) => r.id);
    return group.length ? group : [specOf(name).id];
  });
  return SUITE_REPORTS.map((r) => r.id).filter((id) => ids.includes(id));
}

export function normalizeSuiteDomain(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('#')) return null;
  let host = raw;
  try { host = raw.includes('://') ? new URL(raw).hostname : raw.split('/')[0]; } catch { return null; }
  host = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

export function buildSuiteUrl(origin, domain, id, { window = '28d', searchType = 'domain' } = {}) {
  const spec = specOf(id);
  const base = String(origin).replace(/\/+$/, '');
  const key = encodeURIComponent(domain);
  if (spec.kind === 'performance') return `${base}/#/digitalsuite/websiteanalysis/overview/website-performance/*/999/${window}?webSource=Total&key=${key}`;
  if (spec.kind === 'channels') return `${base}/#/digitalsuite/websiteanalysis/traffic-overview/marketing-channels/999/${window}/?webSource=Total&key=${key}`;
  if (spec.kind === 'geo') return `${base}/#/digitalsuite/websiteanalysis/website-audience/*/999/${window}?webSource=Total&selectedTab=geography&key=${key}`;
  const filter = encodeURIComponent(JSON.stringify([{ url: domain, searchType }]));
  const route = spec.kind === 'landing' ? 'landing-pages-v2' : 'website-keyword-v2';
  return `${base}/#/organicsearch/pageAnalysis/${route}/*/999/${window}?key=${key}&pageFilter=${filter}&webSource=Total&selectedPageTab=${spec.tab}`
    + (spec.kind === 'keywords' ? '&comparedDuration=' : '');
}

const SITE_EMPTY = /没有此网站的数据|没有足够的数据来显示|我们没有足够的数据|还没有关于该网站的数据|We don't have enough data for this website|No data for this website|not enough data to show/i;
const REPORT_EMPTY = /没有此网站的数据|没有足够的数据|没有可用的数据|未找到匹配内容|未找到与该搜索匹配的内容|抱歉，未找到|没有结果|暂无数据|No data to display|Not enough data|No results found|We don't have enough data/i;
const QUOTA = /今日配额已经?耗尽|已达到每日报告限额|API\s*今日配额\s*100%|daily report limit reached|reached your daily.{0,30}limit/i;
const PAGE_ERROR = /出问题了|出错了|请稍后重试|Something went wrong/i;
const ZERO_KEYWORDS = /关键词\s*\(0\)|(?:^|\n)\s*0\s*关键词|Keywords\s*\(0\)/i;

const linesOf = (text) => String(text || '').split(/\n+/).map((l) => l.trim()).filter(Boolean);
const rowCountOf = (cap) => (cap?.cells?.rows?.length || 0) + (cap?.table?.rows?.length || 0);

/** 额度用完。只在页面没有数据行时看文案；被踢回面板首页同样算。 */
export function isQuotaCapture(cap) {
  let host = '';
  try { host = new URL(cap?.url || '').hostname; } catch { /* 正文判据兜着 */ }
  if (/^dash\./i.test(host)) return true;
  return rowCountOf(cap) === 0 && QUOTA.test(String(cap?.bodyText || ''));
}

const decoded = (url) => { try { return decodeURIComponent(String(url || '')).toLowerCase(); } catch { return String(url || '').toLowerCase(); } };
export const boundToDomain = (url, domain) => decoded(url).split(/[?&#]/).some((part) => part === `key=${domain}`);
export const onTab = (url, tab) => decoded(url).split(/[?&#]/).includes(`selectedpagetab=${tab.toLowerCase()}`);

const LOADING = { state: 'loading' };
const data = (payload, print) => ({ state: 'data', payload, print: JSON.stringify(print) });

/**
 * 一次读数能说明什么：loading（继续等）/ data / empty。
 * 只看这一次读数和已等待时长；「连续几次一致」由 settle() 管。
 */
export function evaluateCapture(id, cap, { domain, elapsedMs = 0, previousTable = null } = {}) {
  const spec = specOf(id);
  const text = String(cap?.bodyText || '');
  if (!cap || cap.loading || cap.hidden || cap.visibilityState !== 'visible') return LOADING;
  if (!boundToDomain(cap.url, domain) || !text.toLowerCase().includes(domain)) return LOADING;
  if (spec.tab && !onTab(cap.url, spec.tab)) return LOADING;
  const empty = (re) => (elapsedMs >= EMPTY_MIN_MS && re.test(text) ? { state: 'empty', print: 'EMPTY' } : LOADING);

  if (spec.kind === 'performance') {
    const metrics = compact(deriveMetrics(linesOf(text)));
    const engagement = [metrics.bounceRatePercent, metrics.visitDuration].filter((v) => v != null).length;
    if (metrics.totalVisits != null && (engagement === 2 || (elapsedMs >= PARTIAL_METRICS_MIN_MS && engagement === 1))) return data({ metrics }, metrics);
    return metrics.totalVisits == null ? empty(SITE_EMPTY) : LOADING;
  }
  if (spec.kind === 'channels') {
    const channels = deriveChannels(linesOf(text));
    const detail = deriveChannelDetailRows(cap.table);
    if (channels?.totalFromChannels != null || Object.keys(channels?.sharePercent || {}).length >= 3 || detail?.rows?.length) {
      return data({ channels, detail }, { channels, n: detail?.rows?.length || 0, first: detail?.rows?.[0] });
    }
    return empty(REPORT_EMPTY);
  }
  if (spec.kind === 'geo') {
    const geo = deriveGeoRows(cap.table);
    return geo?.rows?.length ? data({ geo }, geo.rows) : empty(REPORT_EMPTY);
  }
  if (spec.kind === 'landing') {
    const { headers = [], rows = [] } = cap.table || {};
    const head = headers.join('|');
    if (rows.length) {
      if (!/URL|点击量|Clicks/i.test(head) || (spec.tab === 'Paid') !== /花费|Spend/i.test(head)) return LOADING;
      const print = tablePrint(rows);
      if (print === previousTable && elapsedMs < SAME_TABLE_MIN_MS) return LOADING;
      return data({ headers, rows }, { headers, rows });
    }
    return empty(new RegExp(`${REPORT_EMPTY.source}|URL\\s*\\(0\\)`, 'i'));
  }
  const parsed = deriveSiteKeywordRows(cap.cells);
  if (parsed?.rows?.length) return data({ parsed }, parsed.rows);
  return empty(new RegExp(`${REPORT_EMPTY.source}|${ZERO_KEYWORDS.source}`, 'i'));
}

/** 表格身份：切标签后用来认「这还是上一张表」。 */
export const tablePrint = (rows) => JSON.stringify([rows.length, rows.slice(0, 3), rows.at(-1)]);

// ---------- 页内读取 ----------

const PAGE_STATE = `
  let referrer = ''; try { referrer = document.referrer || ''; } catch {}
  const state = {
    url: location.href, title: document.title, referrer,
    visibilityState: document.visibilityState, hidden: document.hidden,
    loading: Boolean(document.querySelector('.ant-spin-spinning, [aria-busy="true"]')),
  };`;

/** 表格提取失败时的兜底：只有 1-2 行的小表，表头列和数据列各占一半。 */
const READ_TABLE_JS = `(() => {${PAGE_STATE}
  let table = ${SW_GEO_TABLE_CELLS};
  if (!table) {
    const all = [...document.querySelectorAll('.swReactTable-column')];
    if (all.length >= 4 && all.length % 2 === 0) {
      const half = all.length / 2;
      const headers = all.slice(0, half).map((c) => (c.children[0]?.innerText || c.innerText || '').trim());
      const columns = all.slice(half).map((c) => [...c.children].map((x) => (x.innerText || '').trim()));
      const rows = [];
      for (let i = 0; i < Math.min(...columns.map((c) => c.length)); i += 1) {
        const row = columns.map((c) => c[i]);
        if (row.some(Boolean)) rows.push(row);
      }
      if (headers.some(Boolean) && rows.length) table = { headers, rows, dirHints: rows.map(() => headers.map(() => null)), columnDepthMismatch: false, smallTableFallback: true };
    }
  }
  const links = [...document.querySelectorAll('[class*="TableCell"] a[href]')].slice(0, 250)
    .map((a) => ({ text: (a.innerText || '').trim().slice(0, 160), href: a.getAttribute('href') }));
  const pager = document.querySelector('.ant-pagination, [class*="TableWrapperFooter"], [class*="Pagination"]')?.innerText?.replace(/\\s+/g, ' ') || null;
  return JSON.stringify({ ...state, table, links, pager, bodyText: (document.body?.innerText || '').slice(0, 60000) });
})()`;

const readKeywordsJs = (domain) => `(() => {${PAGE_STATE}
  const panel = location.hostname.split('.').slice(-2).join('.');
  const targets = [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')].map((tr) => {
    const links = [...tr.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') || '');
    return links.find((h) => h.toLowerCase().includes(${JSON.stringify(domain)}))
      || links.find((h) => /^https?:/i.test(h) && !h.includes(panel) && !/similarweb\\.com|google\\.com\\/search/i.test(h)) || null;
  });
  const pager = document.querySelector('.ant-pagination-simple-pager');
  return JSON.stringify({ ...state, cells: ${SW_ROW_MAJOR_TABLE_CELLS}, statCards: ${SW_SITE_KEYWORD_STAT_CARDS}, targets,
    pagerTitle: pager?.getAttribute('title') || null, pagerValue: pager?.querySelector('input')?.value || null,
    bodyText: (document.body?.innerText || '').slice(0, 15000) });
})()`;

const SCROLL_JS = (ratio) => `(() => {
  const el = document.querySelector(${JSON.stringify(SIMILARWEB_SCROLL_CONTAINER_SELECTOR)}) || document.scrollingElement;
  if (el) { el.scrollTop = Math.round(Math.max(0, el.scrollHeight - el.clientHeight) * ${ratio}); el.dispatchEvent(new Event('scroll', { bubbles: true })); }
  return JSON.stringify({ ok: Boolean(el) });
})()`;
const RELOAD_JS = '(() => { location.reload(); return JSON.stringify({ reload: 1 }); })()';

/** 翻到指定页：相邻页点「下一页」，点不动或跨页就改页码框。 */
const gotoPageJs = (target, adjacent) => `(() => {
  const next = document.querySelector('.ant-pagination-next');
  if (${adjacent} && next && next.getAttribute('aria-disabled') !== 'true' && !next.classList.contains('ant-pagination-disabled')) {
    (next.querySelector('button') || next).click();
    return JSON.stringify({ ok: true, via: 'next' });
  }
  const input = document.querySelector('.ant-pagination-simple-pager input');
  if (!input) return JSON.stringify({ ok: false });
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(String(target))});
  for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
  for (const type of ['keydown', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  return JSON.stringify({ ok: true, via: 'input' });
})()`;

// ---------- 落盘 ----------

export const recordPath = (outDir, domain, id) => path.join(outDir, domain, `${id}.json`);
export function readRecord(outDir, domain, id) {
  try { return JSON.parse(readFileSync(recordPath(outDir, domain, id), 'utf8')); } catch { return null; }
}
function writeRecord(outDir, domain, id, record) {
  const file = recordPath(outDir, domain, id);
  mkdirSync(path.dirname(file), { recursive: true });
  // 先写临时文件再改名：中断时不会留下半份 JSON 冒充断点。
  writeFileSync(`${file}.tmp`, `${redactSecrets(JSON.stringify(record, null, 2))}\n`);
  renameSync(`${file}.tmp`, file);
}

/**
 * 一份报表算不算完整。续跑跳过和审计共用这一份判据，不会出现「跳过了但审计不过」。
 * 返回问题列表，空数组 = 完整。
 */
export function recordProblems(id, record) {
  const spec = specOf(id);
  if (!record) return ['missing'];
  const problems = [];
  if (record.ok !== true) problems.push('not-finished');
  if (record.acceptedHidden ?? record.hiddenReads) problems.push('read-while-hidden');
  const empty = record.noDataTextObserved === true;
  if (record.noDataTextObserved == null) problems.push('empty-state-unknown');
  if (!empty && spec.kind === 'performance') {
    for (const key of ['totalVisits', 'bounceRatePercent', 'visitDuration']) if (record.metrics?.[key] == null) problems.push(`no-${key}`);
  }
  if (!empty && spec.kind === 'channels' && record.channels?.totalFromChannels == null && !record.detail?.rows?.length) problems.push('no-channel-data');
  if (!empty && spec.kind === 'geo' && !record.geo?.rows?.length) problems.push('no-country-rows');
  if (spec.kind === 'landing') {
    if (record.landedUrl && !onTab(record.landedUrl, spec.tab)) problems.push('wrong-tab-url');
    if (!empty && !record.rows?.length) problems.push('no-rows');
    if (record.rows?.length && (spec.tab === 'Paid') !== /花费|Spend/i.test((record.headers || []).join('|'))) problems.push('wrong-tab-table');
  }
  if (spec.kind === 'keywords' && !empty) {
    const pages = record.pagesCaptured?.length || 0;
    const rows = record.rows?.length || 0;
    if (!rows) problems.push('no-rows');
    if (!record.totalPages || pages !== record.totalPages) problems.push(`pages ${pages}/${record.totalPages ?? '?'}`);
    if (record.pageReportedKeywordTotal != null && rows !== record.pageReportedKeywordTotal) problems.push(`rows ${rows}/${record.pageReportedKeywordTotal}`);
  }
  return problems;
}

/** 落地页和关键词分根域名 / 子域名两种口径；同一目录换了口径，旧记录不能冒充新口径。 */
export const scopeDiffers = (id, record, searchType) => Boolean(searchType && record && specOf(id).tab && (record.searchType ?? 'domain') !== searchType);

/**
 * 付费/自然落地页是空的，但关键词表里同一渠道有词 —— 多半是加载途中的假空态。
 * 单独复采过一次仍为空才接受。
 */
export function suspiciousEmpties(records) {
  return ['organic', 'paid', 'total'].map((tab) => `landing-pages-${tab}`).filter((id) => {
    const record = records[id];
    const words = records[id.replace('landing-pages', 'keywords')];
    return record?.noDataTextObserved === true && !record.emptyRechecked && (words?.rows?.length || 0) > 0;
  });
}

// ---------- 采集 ----------

export class PanelStop extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

/**
 * 采一个域名。已完整的报表跳过；额度用完抛 PanelStop('quota')，由命令立即停下整批。
 * 单份报表失败只记错误，其余照采。
 */
export async function collectDomain({
  domain, outDir, origin, evalPage, goto, reports = resolveReports(), searchType = 'domain', force = false,
  ensureVisible = async () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now,
  timeoutMs = 85_000, log = () => {},
}) {
  const errors = {};
  const tables = {};

  async function navigate(id, window) {
    await ensureVisible();
    try {
      return await goto(buildSuiteUrl(origin, domain, id, { window, searchType }));
    } catch (error) {
      if (error?.code !== 'TOOLS_SHARE_BLOCKED') throw error;
      const cap = await evalPage(READ_TABLE_JS).catch(() => null);
      let quota = isQuotaCapture(cap);
      try { quota ||= QUOTA.test(decodeURIComponent(cap?.url || '')); } catch { /* 保持 blocked */ }
      throw new PanelStop(quota ? 'quota' : 'blocked', `${domain} ${id}: ${error.message}`);
    }
  }

  /** 读到连续一致为止：数据 2 次，空态 3 次。白屏或错误页最多重载 2 次。 */
  async function settle(id, { js, expectPage = null, rejectPrint = null, scroll = false, previousTable = null, startedAt = now() }) {
    let print = null;
    let repeats = 0;
    let hiddenReads = 0;
    let reloads = 0;
    let badSince = null;
    let scrolled = !scroll;
    let emptySince = now();
    let last = null;
    while (now() - startedAt < timeoutMs) {
      const cap = await evalPage(js);
      last = cap;
      if (isQuotaCapture(cap)) throw new PanelStop('quota', `${domain} ${id}: 面板今日额度已用完`);
      if (cap?.hidden || cap?.visibilityState !== 'visible') { hiddenReads += 1; await ensureVisible(); }
      const text = String(cap?.bodyText || '');
      if (text.length < 30 || (rowCountOf(cap) === 0 && PAGE_ERROR.test(text) && !REPORT_EMPTY.test(text))) {
        badSince ??= now();
        if (now() - badSince > 12_000 && reloads < 2) {
          reloads += 1; badSince = null; print = null; repeats = 0;
          log(`${domain} ${id}: 白屏或错误页，重载 ${reloads}/2`);
          await evalPage(RELOAD_JS);
          await sleep(10_000);
          emptySince = now();
          continue;
        }
      } else badSince = null;
      if (!scrolled && text.length > 200 && !cap.loading) {
        for (const ratio of [0.5, 1, 0]) { await evalPage(SCROLL_JS(ratio)); await sleep(900); }
        scrolled = true;
        continue;
      }
      let seen = evaluateCapture(id, cap, { domain, elapsedMs: now() - emptySince, previousTable });
      if (seen.state === 'data' && expectPage) {
        const page = Number(cap.pagerValue || seen.payload.parsed.currentPage || 1);
        if (expectPage !== 'any' && page !== expectPage && (seen.payload.parsed.totalPages || 1) > 1) seen = LOADING;
        else seen.page = page;
      }
      if (seen.state === 'empty' && typeof expectPage === 'number' && expectPage > 1) seen = LOADING;
      if (seen.state === 'loading' || seen.print === rejectPrint) { print = null; repeats = 0; } else {
        repeats = seen.print === print ? repeats + 1 : 1;
        print = seen.print;
        if (repeats >= (seen.state === 'empty' ? 3 : 2)) return { ...seen, cap, hiddenReads, reloads };
      }
      await sleep(2_000);
    }
    const debug = { domain, id, expectPage, url: last?.url, loading: last?.loading, visibilityState: last?.visibilityState, hiddenReads, reloads, headers: last?.table?.headers, rows: rowCountOf(last), bodyText: String(last?.bodyText || '').slice(0, 6000) };
    writeRecord(outDir, domain, `_timeout-${id}`, debug);
    throw new Error(`timeout: ${id}${expectPage ? ` 第 ${expectPage} 页` : ''} 在 ${Math.round(timeoutMs / 1000)} 秒内没读稳（现场 _timeout-${id}.json）`);
  }

  const envelope = (id, got, window) => {
    const scope = deriveScopeEvidence(linesOf(got.cap.bodyText), { requestedWindowSeg: window, countryApplicable: specOf(id).kind !== 'geo' });
    return {
      ok: true, domain, report: id, searchType, windowRequested: window, windowActual: scope.windowLabel, scopeEvidence: scope,
      capturedAt: new Date(now()).toISOString(), landedUrl: got.cap.url, visibilityState: got.cap.visibilityState,
      hiddenReads: got.hiddenReads, acceptedHidden: 0, reloads: got.reloads, noDataTextObserved: got.state === 'empty',
    };
  };

  async function collectSingle(id, extra = {}) {
    const spec = specOf(id);
    let window = '28d';
    const read = async () => {
      const startedAt = now();
      await navigate(id, window);
      return settle(id, { js: READ_TABLE_JS, scroll: true, startedAt, previousTable: spec.kind === 'landing' ? tables.landing : null });
    };
    let got = await read();
    // 小站常常没有 28 天的国家分布，6 个月才有；窗口如实写进记录。
    if (spec.kind === 'geo' && got.state === 'empty') { window = '6m'; got = await read(); }
    const record = { ...envelope(id, got, window), ...extra };
    if (spec.kind === 'performance') Object.assign(record, { metrics: got.payload?.metrics || {}, supplemental: got.payload ? deriveOverviewSupplementalBlocks(linesOf(got.cap.bodyText)) : null });
    if (spec.kind === 'channels') Object.assign(record, { channels: got.payload?.channels || {}, detail: got.payload?.detail || null });
    if (spec.kind === 'geo') Object.assign(record, { geo: got.payload?.geo || { rows: [] } });
    if (spec.kind === 'landing') {
      Object.assign(record, { tab: spec.tab, headers: got.payload?.headers || [], rows: got.payload?.rows || [], pager: got.cap.pager, links: got.cap.links || [] });
      if (record.rows.length) tables.landing = tablePrint(record.rows);
    }
    writeRecord(outDir, domain, id, { ...record, rawTable: got.cap.table, bodyText: got.cap.bodyText });
  }

  async function collectKeywords(id) {
    const js = readKeywordsJs(domain);
    const startedAt = now();
    await navigate(id, '28d');
    const saved = force ? null : readRecord(outDir, domain, id);
    const resumable = saved && saved.ok !== true && saved.pagesCaptured?.length > 0 && !scopeDiffers(id, saved, searchType);
    let got = await settle(id, { js, expectPage: resumable ? 'any' : 1, startedAt });
    const first = envelope(id, got, '28d');
    if (got.state === 'empty') {
      writeRecord(outDir, domain, id, { ...first, tab: specOf(id).tab, pageReportedKeywordTotal: 0, totalPages: 0, pagesCaptured: [], rows: [], bodyText: got.cap.bodyText.slice(0, 4000) });
      return;
    }
    const live = got.payload.parsed;
    const totalPages = live.totalPages || Number(String(got.cap.pagerTitle || '').match(/\/\s*(\d+)/)?.[1]) || 1;
    let state = {
      ...first, ok: false, tab: specOf(id).tab, statCards: deriveSiteKeywordStatCards(got.cap.statCards),
      pageReportedKeywordTotal: live.pageReportedKeywordTotal ?? null, totalPages, pagesCaptured: [], rows: [],
    };
    // 断点只在口径没变时接着用：跨天后窗口或总数变了，拼起来就是两个时间段的混合表。
    if (resumable && saved.windowActual === state.windowActual && saved.totalPages === totalPages
      && saved.pageReportedKeywordTotal === state.pageReportedKeywordTotal) {
      state = { ...saved, hiddenReads: (saved.hiddenReads || 0) + got.hiddenReads };
      log(`${domain} ${id}: 从断点继续，已有 ${state.pagesCaptured.length}/${totalPages} 页`);
    }
    const add = (page, read) => {
      if (state.pagesCaptured.includes(page)) return;
      state.rows.push(...read.payload.parsed.rows.map((row, i) => ({ page, rankOnPage: i + 1, ...row, topUrlFull: read.cap.targets?.[i] || null })));
      state.pagesCaptured.push(page);
      state.capturedAt = new Date(now()).toISOString();
      writeRecord(outDir, domain, id, state);
    };
    add(got.page, got);
    let current = got.page;
    for (let page = 1; page <= totalPages; page += 1) {
      if (state.pagesCaptured.includes(page)) continue;
      const moved = await evalPage(gotoPageJs(page, page === current + 1));
      if (!moved?.ok) throw new Error(`${id} 翻不到第 ${page} 页`);
      got = await settle(id, { js, expectPage: page, rejectPrint: got.print });
      state.hiddenReads += got.hiddenReads;
      add(page, got);
      current = page;
      log(`${domain} ${id}: ${state.pagesCaptured.length}/${totalPages} 页`);
    }
    state.rows.sort((a, b) => a.page - b.page || a.rankOnPage - b.rankOnPage);
    state.ok = true;
    writeRecord(outDir, domain, id, state);
  }

  const attempt = async (id, run) => {
    try {
      await run();
      const problems = recordProblems(id, readRecord(outDir, domain, id));
      if (problems.length) errors[id] = problems.join('; '); else delete errors[id];
      log(`${domain} ${id}: ${problems.length ? `不完整（${errors[id]}）` : '完成'}`);
    } catch (error) {
      if (error instanceof PanelStop) throw error;
      errors[id] = redactSecrets(error?.message || String(error));
      log(`${domain} ${id}: 失败 ${errors[id]}`);
    }
  };

  for (const id of reports) {
    const saved = readRecord(outDir, domain, id);
    if (!force && saved && !recordProblems(id, saved).length && !scopeDiffers(id, saved, searchType)) {
      if (specOf(id).kind === 'landing' && saved.rows?.length) tables.landing = tablePrint(saved.rows);
      log(`${domain} ${id}: 已有完整结果，跳过`);
      continue;
    }
    await attempt(id, () => (specOf(id).kind === 'keywords' ? collectKeywords(id) : collectSingle(id)));
  }
  const records = Object.fromEntries(SUITE_REPORTS.map((r) => [r.id, readRecord(outDir, domain, r.id)]));
  for (const id of suspiciousEmpties(records).filter((name) => reports.includes(name))) {
    log(`${domain} ${id}: 为空，但同渠道关键词有数据，复采一次`);
    await attempt(id, () => collectSingle(id, { emptyRechecked: true }));
  }
  return { domain, errors };
}

// ---------- 审计 ----------

/**
 * 只读磁盘，不开浏览器。`pass` 可直接当验收依据；warnings 是要写进结论的口径说明，不影响通过。
 * `runErrors` 是本次采集失败的报表：重采失败会留下旧文件，不标出来就会把旧数据当成新数据交出去。
 */
export function auditSuite({ outDir, domains, reports = resolveReports(), searchType = null, runErrors = {} }) {
  const sites = domains.map((domain) => {
    const records = Object.fromEntries(reports.map((id) => [id, readRecord(outDir, domain, id)]));
    const files = reports.map((id) => {
      const record = records[id];
      const problems = recordProblems(id, record);
      if (scopeDiffers(id, record, searchType)) problems.push(`search-type-is-${record.searchType ?? 'domain'}`);
      if (runErrors[domain]?.[id] && !problems.length) problems.push(`recollect-failed-old-file-kept: ${runErrors[domain][id]}`);
      return {
        report: id, pass: !problems.length, problems, empty: record?.noDataTextObserved === true, window: record?.windowActual ?? null,
        rows: record?.rows?.length ?? record?.geo?.rows?.length ?? record?.detail?.rows?.length ?? null,
        ...(specOf(id).kind === 'keywords' ? { pages: record?.pagesCaptured?.length ?? 0, totalPages: record?.totalPages ?? null, uniqueKeywords: new Set((record?.rows || []).map((r) => r.keyword)).size } : {}),
      };
    });
    const failRow = (id, problem) => { const file = files.find((f) => f.report === id); if (file) { file.pass = false; file.problems.push(problem); } };
    const print = (id) => (records[id]?.rows?.length ? tablePrint(records[id].rows) : null);
    if (print('landing-pages-paid') && print('landing-pages-paid') === print('landing-pages-organic')) failRow('landing-pages-paid', 'same-table-as-organic');
    for (const id of suspiciousEmpties(records)) failRow(id, 'empty-but-keywords-exist');

    const warnings = [];
    const visits = records.performance?.metrics?.totalVisits ?? null;
    const channelTotal = records.channels?.channels?.totalFromChannels ?? null;
    if (visits && channelTotal && Math.abs(visits - channelTotal) / visits > 0.1) {
      warnings.push(`总览访问量 ${visits} 与渠道表合计 ${channelTotal} 是两个分母，渠道占比不能乘总览访问量`);
    }
    const windows = [...new Set(files.filter((f) => f.window && !f.empty).map((f) => f.window))];
    if (windows.length > 1) warnings.push(`各报表时间窗口不同：${windows.join(' / ')}`);
    return { domain, pass: files.every((f) => f.pass), totalVisits: visits, channelTotal, files, warnings };
  });
  const files = sites.flatMap((site) => site.files);
  return {
    pass: sites.length > 0 && sites.every((site) => site.pass),
    sites: sites.length, sitesPassed: sites.filter((site) => site.pass).length,
    files: files.length, filesPassed: files.filter((file) => file.pass).length,
    keywordPages: files.reduce((sum, file) => sum + (file.pages || 0), 0),
    detail: sites,
  };
}

export function formatAudit(audit) {
  const lines = [`${audit.pass ? '通过' : '不通过'}：${audit.sitesPassed}/${audit.sites} 个站，${audit.filesPassed}/${audit.files} 份报表，关键词 ${audit.keywordPages} 页`];
  for (const site of audit.detail) {
    lines.push(`\n${site.domain}  ${site.pass ? '通过' : '不通过'}  总览访问量=${site.totalVisits ?? '无'}  渠道合计=${site.channelTotal ?? '无'}`);
    for (const file of site.files) {
      const size = file.empty ? '面板确认无数据' : `${file.rows ?? '-'} 行${file.totalPages != null ? `，${file.pages}/${file.totalPages} 页` : ''}`;
      lines.push(`  ${file.pass ? '✓' : '✗'} ${file.report.padEnd(22)} ${size}  ${file.window || ''}${file.problems.length ? `  问题：${file.problems.join('; ')}` : ''}`);
    }
    for (const warning of site.warnings) lines.push(`  ! ${warning}`);
  }
  return lines.join('\n');
}

export const hasRecords = (outDir, domain) => existsSync(path.join(outDir, domain));
