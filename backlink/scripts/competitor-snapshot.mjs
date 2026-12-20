#!/usr/bin/env node
/**
 * Read a competitor's seven Similarweb and Semrush reports in sequence.
 * --domain <domain>  Competitor domain.
 * --db <country>     Semrush organic country database (default: ru).
 * --out <file>       Full JSON. Defaults to a unique .backlink/evidence/ directory.
 * Exit codes: 0 complete or partial with usable reports, 2 all reports empty, 1 failed.
 */
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeEvidenceDir, summaryJson } from './lib-panel-output.mjs';
import { acquireToolsShareBrowserLocks, redactSecrets } from './lib-tools-share.mjs';
import { parseFlags, required, resolveSession, showHelpIfRequested } from './opencli-core.mjs';

const run = promisify(execFile);
const GROUPS = {
  similarweb: ['performance', 'channels', 'audience-geo', 'site-keywords'],
  semrush: ['organic-overview', 'organic-pages', 'backlinks-overview'],
};
const COUNT = Object.values(GROUPS).flat().length;
const SCRIPT = { similarweb: 'similarweb-query.mjs', semrush: 'semrush-report.mjs' };

function select(object, keys) {
  return Object.fromEntries(keys.filter((key) => object?.[key] != null).map((key) => [key, object[key]]));
}

function snapshotData(report, data) {
  if (!data) return undefined;
  switch (report) {
    case 'performance':
      return select(data.metrics, ['totalVisits', 'monthlyVisits', 'globalRank', 'bounceRatePercent', 'pagesPerVisit', 'visitDuration']);
    case 'channels':
      return select(data.channels, ['totalFromChannels', 'sharePercent']);
    case 'audience-geo':
      return { countries: data.countries?.slice(0, 3).map((row) => select(row, ['country', 'trafficSharePercent'])) };
    case 'site-keywords':
      return { keywordCount: data.keywordCount, keywords: data.keywords?.slice(0, 2).map((row) => select(row, ['keyword', 'clicks'])) };
    case 'organic-pages':
      return { rowCount: data.rowCount, rows: data.rows?.slice(0, 2).map((row) => select(row, ['url', 'traffic', 'keywords'])) };
    default:
      return data.rollup;
  }
}

function unavailable(code) {
  return { status: 'unavailable', warnings: [code] };
}

export async function collectSnapshot({ checkPressure, readReport, lockTool }) {
  const reports = {};
  for (const [tool, names] of Object.entries(GROUPS)) {
    const pressure = await checkPressure(tool);
    let locks;
    let warning = pressure.warning;
    if (pressure.ok) {
      try { locks = await lockTool(tool); }
      catch { warning = 'tool_lock_unavailable'; }
    }
    try {
      for (const [index, report] of names.entries()) {
        try {
          reports[report] = locks
            ? await readReport(tool, report, { close: !pressure.hasSession && index === names.length - 1 })
            : { summary: unavailable(warning), pressure: pressure.evidence };
        } catch {
          reports[report] = { summary: unavailable('report_process_failed') };
        }
      }
    } finally {
      await locks?.release();
    }
  }
  return reports;
}

export function snapshotSummary(domain, db, reports, evidenceFile) {
  const summaries = Object.values(reports).map((record) => record.summary);
  const usable = summaries.filter(({ status }) => ['complete', 'ok', 'partial'].includes(status)).length;
  const status = summaries.length === COUNT && summaries.every(({ status }) => ['complete', 'ok', 'empty'].includes(status))
    ? (usable ? 'complete' : 'empty') : usable ? 'partial' : 'unavailable';
  const summary = {
    domain, db, status, evidenceFile,
    reports: Object.fromEntries(Object.entries(reports).map(([report, { summary: row }]) => [report, {
      status: row.status,
      window: (row.window?.actual ?? row.window?.requested)?.slice(0, 60),
      ...(row.scope?.verdict ? { scope: row.scope.verdict } : {}),
      ...(row.warnings?.length ? { warning: row.warnings[0].split(/ — |\(/)[0].slice(0, 70), warningCount: row.warnings.length } : {}),
      data: snapshotData(report, row.data),
    }])),
  };
  for (const row of Object.values(summary.reports)) {
    if (Buffer.byteLength(summaryJson(summary)) <= 3000) break;
    if (row.data?.rows?.length > 1) row.data.rows.length = 1;
    if (row.data?.keywords?.length > 1) row.data.keywords.length = 1;
  }
  for (const row of Object.values(summary.reports)) {
    if (Buffer.byteLength(summaryJson(summary)) <= 3000) break;
    if (row.warningCount) delete row.warning;
  }
  if (Buffer.byteLength(summaryJson(summary)) > 3000) {
    summary.dataOmitted = true;
    for (const row of Object.values(summary.reports).reverse()) {
      if (Buffer.byteLength(summaryJson(summary)) <= 3000) break;
      delete row.data;
    }
  }
  return { summary, exitCode: status === 'empty' ? 2 : usable ? 0 : 1 };
}

function pressurePath() {
  return [
    fileURLToPath(new URL('../../opencli/scripts/pressure.mjs', import.meta.url)),
    join(homedir(), '.agents/skills/opencli/scripts/pressure.mjs'),
    join(homedir(), '.codex/skills/opencli/scripts/pressure.mjs'),
  ].find(existsSync);
}

async function checkPressure(tool) {
  const script = pressurePath();
  if (!script) return { ok: false, warning: 'pressure_check_missing' };
  try {
    const { stdout } = await run(process.execPath, [script, '--tool', tool, '--json']);
    const evidence = JSON.parse(stdout);
    const session = resolveSession({}, 'competitor-snapshot', tool);
    return { ok: evidence.verdict === 'go', hasSession: evidence.tabs.entries.some((entry) => entry.session === session), evidence };
  } catch (error) {
    const warning = { 2: 'pressure_wait', 3: 'pressure_stale_lock', 4: 'pressure_unknown' }[error.code] ?? 'pressure_check_failed';
    let evidence;
    try { evidence = JSON.parse(error.stdout); } catch { /* Pressure checker did not return JSON. */ }
    return { ok: false, warning, evidence };
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  showHelpIfRequested(flags, import.meta.url);
  if (flags.session || flags['allow-parallel-session']) throw new Error('The snapshot uses fixed quota-site sessions.');
  const input = required(flags, 'domain').trim();
  const domain = (input.includes('://') ? new URL(input).hostname : input).toLowerCase().replace(/^www\.|\.$/g, '');
  const db = String(flags.db ?? 'ru').toLowerCase();
  if (!/^[a-z]{2}$/.test(db)) throw new Error('--db must be a two-letter Semrush database code.');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) throw new Error('--domain must be a domain name.');

  const dir = await makeEvidenceDir(undefined, 'competitor');
  const readReport = async (tool, report, { close }) => {
    const out = join(dir, report + '.json');
    const args = [
      fileURLToPath(new URL(SCRIPT[tool], import.meta.url)),
      '--report', report, '--domain', domain, '--out', out,
    ];
    if (tool === 'similarweb' && !close) args.push('--keep-open');
    if (tool === 'semrush' && close) args.push('--close');
    if (report.startsWith('organic-')) args.push('--db', db);

    let stdout;
    try {
      ({ stdout } = await run(process.execPath, args, {
        env: { ...process.env, BACKLINK_SNAPSHOT_LOCK_PID: String(process.pid) },
      }));
    } catch (error) {
      stdout = error.stdout;
    }
    return {
      summary: stdout?.trim() ? JSON.parse(stdout) : unavailable('report_process_failed'),
      full: await readFile(out, 'utf8').then(JSON.parse).catch(() => null),
    };
  };
  const reports = await collectSnapshot({
    checkPressure,
    readReport,
    lockTool: (tool) => acquireToolsShareBrowserLocks(resolveSession({}, 'competitor-snapshot', tool), tool, { timeoutMs: 0 }),
  });
  const evidenceFile = typeof flags.out === 'string' ? resolve(flags.out) : join(dir, 'snapshot.json');
  const { summary, exitCode } = snapshotSummary(domain, db, reports, evidenceFile);
  await writeFile(evidenceFile, redactSecrets(JSON.stringify({ ...summary, reports }, null, 2)) + '\n', { mode: 0o600 });
  process.stdout.write(summaryJson(summary));
  process.exitCode = exitCode;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
