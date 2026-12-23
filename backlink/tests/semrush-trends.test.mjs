// semrush-trends 的判据、目标核对与续跑。全程离线。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildTrendsUrl, collectTrends, evaluateTrends, trendsRecordProblems } from '../scripts/semrush-trends.mjs';

const ORIGIN = 'https://sem.example.test';
const D = 'example.com';
const cap = (report, extra = {}) => ({ url: buildTrendsUrl(ORIGIN, report, '7'), vis: 'visible', lid: '7', activeDomain: D, placeholders: 0, tables: [], text: `${D}\n2026年11月`, ...extra });
const table = (rows) => [{ headers: ['国家', '访问量'], rows }];
const state = (report, c, elapsedMs = 60_000) => evaluateTrends(report, c, { domain: D, lid: '7', elapsedMs }).state;
const SUMMARY = `${D}\n2026年11月\n摘要\n访问量\n访问量\n1.6万\n↑4%\n80%\n20%\n跳出率\n跳出率\n30%\n流量趋势`;

test('读到别人的列表、限额、提示行、图表页分别认出来', () => {
  assert.equal(state('countries', cap('countries', { tables: table([['某国', '10']]) })), 'data');
  assert.equal(state('countries', cap('countries', { activeDomain: 'example.org', tables: table([['某国', '10']]) })), 'wrong-target');
  assert.equal(state('countries', cap('countries', { lid: '8', tables: table([['某国', '10']]) })), 'wrong-target');
  assert.equal(state('countries', cap('countries', { activeDomain: '', tables: table([['某国', '10']]) })), 'loading');
  assert.equal(state('countries', cap('countries', { vis: 'hidden', tables: table([['某国', '10']]) })), 'loading');
  assert.equal(state('countries', cap('countries', { text: '已达到每日报告限额' })), 'quota');
  assert.equal(state('organic-search', cap('organic-search', { text: 'daily report limit reached', tables: table([['daily report limit reached', '1']]) })), 'data');
  // 「未找到任何数据」会占一行，不是数据；也不能刚打开就下结论。
  const none = cap('countries', { text: `${D}\n未找到任何数据`, tables: table([['未找到任何数据', '']]) });
  assert.equal(state('countries', none, 3_000), 'loading');
  assert.equal(state('countries', none), 'no-table');
  assert.equal(state('referral', cap('referral')), 'no-table');
  assert.equal(state('countries', cap('countries')), 'loading');
  assert.equal(evaluateTrends('traffic-overview', cap('traffic-overview', { text: SUMMARY }), { domain: D, lid: '7' }).summary.visits, 16000);
});

test('建列表、翻页、续跑', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'trends-'));
  let clock = 0; let url = ''; let page = 1; let navigations = 0;
  const evalPage = async (js) => {
    if (js.includes('开始新分析')) return { ok: true, lid: '7' };
    if (js.includes('clicked: true')) { if (page >= 2) return { clicked: false }; page += 1; return { clicked: true }; }
    if (js.includes('activeDomain')) {
      const report = new URL(url).pathname.split('/').at(-2);
      return cap(report, { text: SUMMARY, tables: table([[`${report}-${page}`, '10']]) });
    }
    return { ok: 1 };
  };
  const go = () => collectTrends({
    domain: D, outDir: dir, origin: ORIGIN, reports: ['traffic-overview', 'top-pages'], evalPage,
    goto: async (next) => { url = next; page = 1; navigations += 1; }, now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  try {
    assert.deepEqual((await go()).errors, {});
    const pages = JSON.parse(readFileSync(path.join(dir, D, 'top-pages.json'), 'utf8'));
    assert.deepEqual(pages.tables[0].rows.map((r) => r[0]), ['top-pages-1', 'top-pages-2']);
    assert.deepEqual(trendsRecordProblems('top-pages', pages), []);
    const before = navigations;
    await go();
    assert.equal(navigations, before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
