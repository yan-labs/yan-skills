import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractFirstJson,
  isOpencliEnvelope,
  stripOpencliNoise,
  unwrapOpencliEval,
  unwrapOpencliJson,
} from '../scripts/lib-opencli-envelope.mjs';
import {
  parseBingRecommendations,
  unwrapBingEval,
} from '../scripts/bing-recommendations.mjs';

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');

test('unwrapOpencliJson 解包 OpenCLI 2.0 信封、透传 1.x JSON、在 ok:false 时抛错', () => {
  assert.deepEqual(
    unwrapOpencliJson('{"ok":true,"data":{"content":"hello","entries":[{"ref":1}]}}'),
    { content: 'hello', entries: [{ ref: 1 }] },
  );
  assert.deepEqual(
    unwrapOpencliJson('{"ok":true,"data":[{"session":"s1"}]}'),
    [{ session: 's1' }],
  );
  assert.equal(unwrapOpencliJson('{"ok":true,"data":null}'), null);
  assert.deepEqual(
    unwrapOpencliJson('{"entries":[{"url":"https://example.com/","status":200}]}'),
    { entries: [{ url: 'https://example.com/', status: 200 }] },
  );
  assert.deepEqual(
    unwrapOpencliJson('{"ok":true,"data":{"entries":[]}}\n  Update available 2.1.0\n  Run: npm i -g @jackwener/opencli'),
    { entries: [] },
  );
  assert.throws(
    () => unwrapOpencliJson('{"ok":false,"error":{"code":"session_not_found","message":"No active session"}}'),
    /No active session/,
  );
  assert.equal(isOpencliEnvelope({ ok: true, data: 1 }), true);
  assert.equal(isOpencliEnvelope({ ok: true }), false);
  assert.equal(stripOpencliNoise('{"a":1}\n  Update available\n'), '{"a":1}');
  assert.deepEqual(extractFirstJson('prefix {"a":[1,2]} suffix'), { a: [1, 2] });
});

test('unwrapOpencliEval 兼容 2.0 JSON 字符串二次解包、原始值与 1.x 纯文本', () => {
  const payload = { text: 'Recommendations\nNo data available', sites: ['https://www.bing.com/webmasters/seoreports?siteUrl=https://example.org/'], index: [] };
  const v2Envelope = JSON.stringify({ ok: true, data: JSON.stringify(payload) });
  assert.deepEqual(unwrapOpencliEval(v2Envelope, { parseJson: true }), payload);
  assert.deepEqual(unwrapBingEval(v2Envelope), payload);

  const v2InnerText = JSON.stringify({ ok: true, data: JSON.stringify('IndexNow\nURLs submitted: 12') });
  assert.equal(unwrapBingEval(v2InnerText), 'IndexNow\nURLs submitted: 12');

  assert.equal(unwrapOpencliEval(JSON.stringify({ ok: true, data: 'line1\nline2' })), 'line1\nline2');
  assert.equal(unwrapOpencliEval(JSON.stringify({ ok: true, data: true })), 'true');
  assert.equal(unwrapOpencliEval(JSON.stringify({ ok: true, data: { found: true } })), '{"found":true}');
  assert.equal(unwrapOpencliEval(JSON.stringify({ ok: true, data: null })), '');
  assert.equal(unwrapOpencliEval('plain text output'), 'plain text output');
  assert.equal(unwrapOpencliEval(JSON.stringify({ ok: true, data: '全部来源' }), { parseJson: true }), '全部来源');
  assert.throws(
    () => unwrapOpencliEval('{"ok":false,"error":{"message":"eval failed"}}'),
    /eval failed/,
  );
});

test('parseBingRecommendations 兼容中文界面、英文界面、无数据与无权限状态', () => {
  const zh = parseBingRecommendations('example.org', {
    text: [
      '高严重性', '2',
      '中严重性', '5',
      '低严重性', '0',
      'SEO/GEO 错误类型',
      '严重性', '页数',
      '缺少元描述', '高', '2',
      '标题过长', '中等', '5',
      '2 多行',
    ].join('\n'),
    sites: ['https://www.bing.com/webmasters/seoreports?siteUrl=https://example.org/'],
  });
  assert.equal(zh.member, true);
  assert.deepEqual(zh.counts, { high: '2', medium: '5', low: '0' });
  assert.deepEqual(zh.issues, [
    { type: '缺少元描述', severity: '高', pages: '2' },
    { type: '标题过长', severity: '中等', pages: '5' },
  ]);

  const en = parseBingRecommendations('example.org', {
    text: [
      'High severity', '1',
      'Moderate severity', '3',
      'Low severity', '-',
      'SEO/GEO Error Type',
      'Severity', 'Pages',
      'Missing meta description', 'High', '1',
      '1 more rows',
    ].join('\n'),
    sites: ['https://www.bing.com/webmasters/seoreports?siteUrl=https://example.org/'],
  });
  assert.equal(en.member, true);
  assert.deepEqual(en.counts, { high: '1', medium: '3', low: '-' });
  assert.deepEqual(en.issues, [{ type: 'Missing meta description', severity: 'High', pages: '1' }]);

  const noData = parseBingRecommendations('example.org', {
    text: 'Recommendations\nNo data available',
    sites: ['https://www.bing.com/webmasters/seoreports?siteUrl=https://example.org/'],
  });
  assert.equal(noData.member, true);
  assert.deepEqual(noData.counts, { high: null, medium: null, low: null });
  assert.deepEqual(noData.issues, []);

  const denied = parseBingRecommendations('example.org', {
    text: "You don't have access to this site",
    sites: [],
  });
  assert.equal(denied.member, false);
});

test('bing-recommendations.mjs 经符号链接目录调用 --help 正常输出并退出 0', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rankup-bing-symlink-'));
  const linkDir = join(tmp, 'scripts-link');
  symlinkSync(SCRIPTS_DIR, linkDir);
  try {
    const r = spawnSync(process.execPath, [join(linkDir, 'bing-recommendations.mjs'), '--help'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.match(r.stdout, /Usage: node bing-recommendations\.mjs/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('同目录已适配 OpenCLI 2.0 的脚本均通过语法检查并接入信封解包与 --session', () => {
  const adapted = [
    'bing-recommendations.mjs',
    'clarity-recordings-readback.mjs',
    'ga4-attribution-probe.mjs',
    'ga4-report-readback.mjs',
    'gsc-remove-urls.mjs',
    'gsc-request-indexing.mjs',
    'yandex-setup.mjs',
    'anyway-checkout-sessions.mjs',
    'google-oauth-client.mjs',
    'naver-setup.mjs',
    'seo-webcafe.mjs',
    'site-onboard.mjs',
    'spaceship-cart.mjs',
    'webcafe-transport.mjs',
    'ahrefs-site-audit.mjs',
  ];
  for (const name of adapted) {
    const file = join(SCRIPTS_DIR, name);
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 10000 });
    assert.equal(check.status, 0, `${name} syntax check failed: ${check.stderr}`);
    const src = readFileSync(file, 'utf8');
    assert.match(src, /lib-opencli-envelope\.mjs/, `${name} should import lib-opencli-envelope.mjs`);
    assert.match(src, /--session/, `${name} should use --session for OpenCLI 2.0`);
  }
});
