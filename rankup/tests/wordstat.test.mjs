// wordstat.mjs 的解析与续跑判据。全程离线。
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWordstatUrl, finishedKeys, parseWordstat, resultKey, toWordstatQuery } from '../scripts/demand/wordstat.mjs';

const cap = (query, mode, extra = {}) => ({ url: buildWordstatUrl(query, mode, '225'), title: 'Wordstat', region: 'Russia', rows: [], text: `Total number of times the query «${query}» was made over the period of 19.11.2026 – 18.12.2026: 14,130`, ...extra });

test('精确形式与地址', () => {
  assert.equal(toWordstatQuery('=купить слона'), '"!купить !слона"');
  assert.equal(toWordstatQuery('купить слона'), 'купить слона');
  assert.match(buildWordstatUrl('a b', 'dynamics', '213'), /regions=213&pageType=dynamics&query=a%20b&words=a%20b&period=monthly$/);
});

test('三种表都能取数，千分位和小数逗号不混', () => {
  const top = parseWordstat(cap('слон', 'top', { rows: [['14,130', 'слон'], ['1 200', 'купить слона']] }), { query: 'слон', mode: 'top' });
  assert.equal(top.total, 14130);
  assert.deepEqual(top.rows[1], { phrase: 'купить слона', count: 1200 });
  const dyn = parseWordstat(cap('слон', 'dynamics', { text: 'Dynamics', rows: [['Period', 'Number of queries', 'Ratio to average'], ['November 2026', '2,345', '0,00012']] }), { query: 'слон', mode: 'dynamics' });
  assert.deepEqual(dyn.rows, [{ period: 'November 2026', count: 2345, ratioToAverage: 0.00012 }]);
  const geo = parseWordstat(cap('слон', 'regions', { rows: [['Region', 'n', '%', 'i'], ['Moscow', '161', '0,00001226', '141,39']] }), { query: 'слон', mode: 'regions' });
  assert.deepEqual(geo.rows, [{ region: 'Moscow', count: 161, sharePercent: 0.00001226, interestIndex: 141.39 }]);
});

test('没人搜、没加载、停在上一个词、验证码，四种情况不混', () => {
  const parse = (c, query = 'слон') => parseWordstat(c, { query, mode: 'top' }).status;
  assert.equal(parse(cap('слон', 'top', { text: '«слон» 19.11.2026 – 18.12.2026: 0\nNo impression data. Please consider rephrasing the query.' })), 'no-data');
  // 走势页没有历史数据时是另一句文案。
  assert.equal(parseWordstat(cap('слон', 'dynamics', { text: 'No data for the selected period. Try changing the query or the period' }), { query: 'слон', mode: 'dynamics' }).status, 'no-data');
  assert.equal(parse(cap('слон', 'top', { text: 'Top queries' })), 'loading');
  assert.equal(parse({ ...cap('кот', 'top', { rows: [['5', 'кот']] }), url: buildWordstatUrl('слон', 'top', '225') }), 'loading');
  assert.equal(parse(cap('слон', 'top', { title: 'Are you not a robot?' })), 'blocked');
  // 查的词里带 captcha 不是遇到了验证码。
  assert.equal(parse(cap('solve captcha', 'top', { rows: [['5', 'recaptcha solver']] }), 'solve captcha'), 'ok');
  assert.equal(parse(cap('solve captcha', 'top', { text: 'Top queries solve captcha' }), 'solve captcha'), 'loading');
  assert.equal(parse({ ...cap('слон', 'top'), url: 'https://wordstat.yandex.ru/showcaptcha?x=1' }), 'blocked');
  assert.equal(parse({ ...cap('слон', 'top'), url: 'https://passport.yandex.ru/auth' }), 'blocked');
});

test('续跑只跳过有结论的，同一个键以最后一行为准', () => {
  const row = (input, status) => ({ input, mode: 'top', region: '225', status });
  const text = [row('a', 'failed'), row('a', 'ok'), row('b', 'failed'), row('c', 'no-data')].map((r) => JSON.stringify(r)).join('\n');
  assert.deepEqual([...finishedKeys(`${text}\n{"input":"d`).keys()], [resultKey(row('a')), resultKey(row('c'))]);
});
