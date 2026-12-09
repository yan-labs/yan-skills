#!/usr/bin/env node
// Read Bing Webmaster Recommendations as JSON. Usage: node bing-recommendations.mjs <host> [host...]
// Requires OpenCLI 2.0+ and a Chrome profile logged into Bing Webmaster Tools. Opens one dedicated session per host, sequentially.
// Bing numbers are error counts, not issue-type counts; '-' and loading/missing data remain unknown. Supports Chinese & English UI.
// Validated: 2026-12-10. Only reads pages; sessions are closed in finally.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unwrapOpencliEval } from './lib-opencli-envelope.mjs';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function unwrapBingEval(raw) {
  return unwrapOpencliEval(raw, { parseJson: true, label: 'opencli eval' });
}

export function parseBingRecommendations(host, data) {
  const text = String(data?.text ?? '');
  const sites = Array.isArray(data?.sites) ? data.sites : [];
  const member = /用户无权访问此网站|You (?:do not|don't) have access to this site/i.test(text)
    ? false
    : sites.some((u) => {
        try {
          return new URL(new URL(u).searchParams.get('siteUrl')).hostname === host;
        } catch {
          return false;
        }
      })
      ? true
      : null;

  const counts = Object.fromEntries(
    [
      ['high', '(?:高严重性|High severity)'],
      ['medium', '(?:中严重性|(?:Medium|Moderate) severity)'],
      ['low', '(?:低严重性|Low severity)'],
    ].map(([k, label]) => [k, text.match(new RegExp(`${label}\\n([^\\n]+)`, 'i'))?.[1] ?? null]),
  );

  const zhSegment = text.split('SEO/GEO 错误类型\n')[1]?.split(/\n\d+ 多行/)[0] ?? '';
  const enSegment = text.split(/(?:SEO\/GEO|SEO) Error Type\n/i)[1]?.split(/\n\d+ more rows/i)[0] ?? '';
  const segment = zhSegment || enSegment;
  const lines = segment
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !['严重性', '', '页数', 'Severity', 'Pages'].includes(s));

  const issues = [];
  for (let i = 0; i + 2 < lines.length; i++) {
    if (/^(高|中等|低|High|Moderate|Medium|Low)$/i.test(lines[i + 1])) {
      issues.push({ type: lines[i], severity: lines[i + 1], pages: lines[i + 2] });
      i += 2;
    }
  }
  return { host, member, counts, issues, raw: text };
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node bing-recommendations.mjs <host> [host...]\nReads Bing Webmaster Recommendations & IndexNow status via OpenCLI (read-only).');
    process.exit(0);
  }
  const hosts = argv.filter((a) => !a.startsWith('-'));
  if (!hosts.length) {
    console.error('Usage: node bing-recommendations.mjs <host> [host...]');
    process.exit(1);
  }
  const run = (...args) =>
    execFileSync('opencli', args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });

  for (const input of hosts) {
    const host = new URL(input.includes('://') ? input : `https://${input}`).hostname;
    const session = `bing-recs-${host.replace(/[^a-z0-9]/g, '-')}-${process.pid}x`;
    try {
      run(
        'browser',
        '--session',
        session,
        '--window',
        'dedicated',
        'open',
        `https://www.bing.com/webmasters/seoreports?siteUrl=${encodeURIComponent(`https://${host}/`)}`,
      );
      sleep(3500);
      const raw = run(
        'browser',
        '--session',
        session,
        'eval',
        `JSON.stringify({text:document.body.innerText,sites:[...document.querySelectorAll('a[href*="seoreports?siteUrl="]')].map(a=>a.href),index:[...document.querySelectorAll('a')].filter(a=>a.innerText.trim()==='IndexNow').map(a=>a.href)})`,
      );
      const data = unwrapBingEval(raw);
      if (!data || typeof data !== 'object') {
        throw new Error(`Unexpected eval payload: ${String(raw).slice(0, 200)}`);
      }
      const parsed = parseBingRecommendations(host, data);
      let indexnow = null;
      if (parsed.member && data.index?.[0]) {
        run('browser', '--session', session, 'open', data.index[0]);
        sleep(2500);
        indexnow = unwrapBingEval(
          run('browser', '--session', session, 'eval', 'JSON.stringify(document.body.innerText)'),
        );
      }
      console.log(
        JSON.stringify({
          host: parsed.host,
          member: parsed.member,
          counts: parsed.counts,
          issues: parsed.issues,
          indexnow,
          raw: parsed.raw,
        }),
      );
    } catch (e) {
      console.log(JSON.stringify({ host, error: String(e.message || e) }));
    } finally {
      try {
        run('browser', '--session', session, 'close');
      } catch {}
    }
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) main();
