// similarweb-suite 的完成判据、续跑与审计。全程离线：浏览器由假页面代替，时钟是假的。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  auditSuite, buildSuiteUrl, collectDomain, evaluateCapture, isQuotaCapture, normalizeSuiteDomain, readRecord, recordProblems, resolveReports,
} from '../scripts/lib-similarweb-suite.mjs';

const ORIGIN = 'https://sim.example.test';
const D = 'example.com';
const page = (id, extra = {}) => ({ url: buildSuiteUrl(ORIGIN, D, id), visibilityState: 'visible', hidden: false, loading: false, bodyText: `${D}\n正在显示这个网站的数据，占位文字够长才不会被当成白屏`, ...extra });
const LANDING = ['URL', '点击量', '变动'];
const landing = (id, rows, paid = false) => page(id, { table: { headers: paid ? [...LANDING, '花费'] : LANDING, rows } });
const KW_HEAD = ['', '关键词\n(3)', '意图', '点击量', '变动', '规模', '平均体量', 'KD', 'CPC', '零点击', '热门网址', '#URL', '变动', '排位', '变动'];
const kwRow = (word) => ['1', word, '', '10', '-', '1', '100', '20', '$1', '10%', `${D}/a`, '1', '-', '3', '-'];
const PERF = `${D}\n总访问量\n12,345\n跳出率\n40.5%\n访问持续时间\n00:01:02\n页面数/访问\n2.5`;

test('组名展开、域名规范化、注释行忽略', () => {
  assert.deepEqual(resolveReports('keywords'), ['keywords-total', 'keywords-organic', 'keywords-paid']);
  assert.equal(resolveReports().length, 9);
  assert.throws(() => resolveReports('nope'), /unknown report/);
  assert.equal(normalizeSuiteDomain('https://www.Example.com/a?b=1'), D);
  assert.equal(normalizeSuiteDomain('# 说明'), null);
});

test('额度判据：已经有数据行时，搜索词里的 quota 字样不算额度用完', () => {
  const text = `${D}\nAPI 今日配额 100%`;
  assert.equal(isQuotaCapture(page('keywords-total', { bodyText: text })), true);
  assert.equal(isQuotaCapture(page('keywords-total', { bodyText: text, cells: { headers: KW_HEAD, rows: [kwRow('daily report limit reached')] } })), false);
  assert.equal(isQuotaCapture(page('channels', { url: 'https://dash.example.test/home' })), true);
});

test('空态文案早于 18 秒不算数；隐藏标签页、别的域名、没切过去的标签都继续等', () => {
  const cap = page('landing-pages-organic', { bodyText: `${D}\n抱歉，未找到` });
  assert.equal(evaluateCapture('landing-pages-organic', cap, { domain: D, elapsedMs: 5_000 }).state, 'loading');
  assert.equal(evaluateCapture('landing-pages-organic', cap, { domain: D, elapsedMs: 20_000 }).state, 'empty');
  assert.equal(evaluateCapture('landing-pages-organic', { ...cap, visibilityState: 'hidden' }, { domain: D, elapsedMs: 20_000 }).state, 'loading');
  assert.equal(evaluateCapture('landing-pages-organic', cap, { domain: 'example.org', elapsedMs: 20_000 }).state, 'loading');
  assert.equal(evaluateCapture('landing-pages-paid', cap, { domain: D, elapsedMs: 20_000 }).state, 'loading');
});

test('付费落地页必须有花费列；内容和上一个标签一样时先等', () => {
  const rows = [[`${D}/a`, '10', '-']];
  assert.equal(evaluateCapture('landing-pages-paid', landing('landing-pages-paid', rows), { domain: D }).state, 'loading');
  assert.equal(evaluateCapture('landing-pages-paid', landing('landing-pages-paid', rows, true), { domain: D }).state, 'data');
  const cap = landing('landing-pages-total', rows);
  const previousTable = JSON.stringify([1, rows, rows[0]]);
  assert.equal(evaluateCapture('landing-pages-total', cap, { domain: D, elapsedMs: 5_000, previousTable }).state, 'loading');
  assert.equal(evaluateCapture('landing-pages-total', cap, { domain: D, elapsedMs: 30_000, previousTable }).state, 'data');
});

test('总览三项没齐时先等，35 秒后缺一项才收', () => {
  const partial = page('performance', { bodyText: PERF.replace('跳出率\n40.5%\n', '') });
  assert.equal(evaluateCapture('performance', page('performance', { bodyText: PERF }), { domain: D }).state, 'data');
  assert.equal(evaluateCapture('performance', partial, { domain: D, elapsedMs: 10_000 }).state, 'loading');
  assert.equal(evaluateCapture('performance', partial, { domain: D, elapsedMs: 36_000 }).state, 'data');
});

/** 假面板：两页关键词、其余各一张表；`quotaAt` 指定第几次翻页时额度用完。 */
function fakePanel({ quotaAt = Infinity, total = 3 } = {}) {
  const words = { Total: [['a', 'b'], ['c']], Organic: [['a', 'b'], ['c']], Paid: [['a', 'b'], ['c']] };
  const head = KW_HEAD.map((h) => h.replace('(3)', `(${total})`));
  const s = { url: '', page: 1, turns: 0, visits: [] };
  const read = () => {
    const id = resolveReports().find((name) => s.url === buildSuiteUrl(ORIGIN, D, name));
    if (id === 'performance') return page(id, { bodyText: PERF });
    if (id === 'channels') return page(id, { bodyText: `${D}\nDirect\n6,000\nReferrals\n3,000\nEmail\n1,000` });
    if (id === 'audience-geo') return page(id, { table: { headers: ['', '国家/地区\n(1)', '流量份额', '变动', '国家/地区排名', '访问持续时间', '页面数/访问'], rows: [['1', '某国', '92.85%', '-', '#8,652', '00:04:28', '4.66']] } });
    if (id.startsWith('landing')) return landing(id, [[`${D}/${id}`, '10', '-']], id.endsWith('paid'));
    if (s.turns >= quotaAt) return page(id, { bodyText: `${D}\nAPI 今日配额 100%` });
    const tab = id.slice('keywords-'.length).replace(/^./, (c) => c.toUpperCase());
    return page(id, { cells: { headers: head, rows: words[tab][s.page - 1].map(kwRow), pagerText: `${s.page} / 2` }, pagerTitle: `${s.page}/2`, pagerValue: String(s.page), targets: [] });
  };
  return {
    s,
    goto: async (url) => { s.url = url; s.page = 1; s.visits.push(url); },
    evalPage: async (js) => {
      if (js.includes("via: 'next'")) { s.turns += 1; s.page = 2; return { ok: true }; }
      return js.includes('bodyText') ? read() : { ok: true };
    },
  };
}

async function run(dir, panel, extra = {}) {
  let clock = 0;
  return collectDomain({ domain: D, outDir: dir, origin: ORIGIN, evalPage: panel.evalPage, goto: panel.goto, now: () => clock, sleep: async (ms) => { clock += ms; }, ...extra });
}

test('整套跑完审计通过；再跑一遍不发一次请求；额度中断后从断开的那页接着翻', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sw-suite-'));
  try {
    await assert.rejects(run(dir, fakePanel({ quotaAt: 1 })), (error) => error.kind === 'quota');
    const half = readRecord(dir, D, 'keywords-total');
    assert.equal(half.ok, false);
    assert.deepEqual(half.pagesCaptured, [1]);
    assert.equal(auditSuite({ outDir: dir, domains: [D] }).pass, false);

    assert.deepEqual((await run(dir, fakePanel())).errors, {});
    const words = readRecord(dir, D, 'keywords-total').rows.map((r) => r.keyword);
    assert.deepEqual(words, ['a', 'b', 'c']);
    const audit = auditSuite({ outDir: dir, domains: [D] });
    assert.equal(audit.pass, true, JSON.stringify(audit.detail));
    assert.equal(audit.keywordPages, 6);
    assert.match(audit.detail[0].warnings.join(), /两个分母/);

    // 换口径后旧的落地页和关键词不能算数；重采失败留下的旧文件也不能算这次采到的。
    const other = auditSuite({ outDir: dir, domains: [D], searchType: 'subdomain' });
    assert.equal(other.pass, false);
    assert.equal(other.filesPassed, 3);
    assert.equal(auditSuite({ outDir: dir, domains: [D], runErrors: { [D]: { channels: 'timeout' } } }).pass, false);

    const again = fakePanel();
    await run(dir, again);
    assert.equal(again.s.visits.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('断点的关键词总数变了就整表重抓，不拼两个时间段', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sw-suite-'));
  try {
    mkdirSync(path.join(dir, D));
    writeFileSync(path.join(dir, D, 'keywords-total.json'), JSON.stringify({ ok: false, searchType: 'domain', windowActual: null, pageReportedKeywordTotal: 99, totalPages: 2, pagesCaptured: [2], rows: [{ page: 2, rankOnPage: 1, keyword: '旧' }] }));
    await run(dir, fakePanel(), { reports: ['keywords-total'] });
    assert.deepEqual(readRecord(dir, D, 'keywords-total').rows.map((r) => r.keyword), ['a', 'b', 'c']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('审计：少一页、隐藏时读到的、付费表其实是自然表，都不通过', () => {
  const base = { ok: true, noDataTextObserved: false, hiddenReads: 0 };
  assert.deepEqual(recordProblems('keywords-total', { ...base, rows: [{ keyword: 'a' }], pageReportedKeywordTotal: 3, totalPages: 2, pagesCaptured: [1] }), ['pages 1/2', 'rows 1/3']);
  assert.deepEqual(recordProblems('performance', null), ['missing']);
  assert.ok(recordProblems('performance', { ...base, hiddenReads: 1, metrics: { totalVisits: 1, bounceRatePercent: 1, visitDuration: '00:00:01' } }).includes('read-while-hidden'));
  assert.ok(recordProblems('landing-pages-paid', { ...base, headers: LANDING, rows: [['x']] }).includes('wrong-tab-table'));
});

test('命令不绕过启动器直接开浏览器', () => {
  const source = readFileSync(new URL('../scripts/similarweb-suite.mjs', import.meta.url), 'utf8');
  assert.match(source, /launchTool\(/);
  assert.doesNotMatch(source, /opencli\(\[/);
});
