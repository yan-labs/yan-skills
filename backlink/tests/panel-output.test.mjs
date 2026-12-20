import test from 'node:test';
import assert from 'node:assert/strict';
import { panelResult, panelSummary, summaryJson } from '../scripts/lib-panel-output.mjs';
import { deriveSimilarSitesRows } from '../scripts/lib-similarweb.mjs';
import { collectSnapshot, snapshotSummary } from '../scripts/competitor-snapshot.mjs';

test('warned data exits successfully, a confirmed empty page and a failed fetch differ', () => {
  const warned = { report: 'performance', status: 'ok-unverified', metrics: { totalVisits: 72905 },
    warnings: [{ code: 'page_hidden', message: 'First line\nSecond line' }] };
  assert.equal(panelResult(warned, 'similarweb').exitCode, 0);
  const summary = panelSummary(warned, 'similarweb', '/path/report.json');
  assert.equal(summary.status, 'partial');
  assert.deepEqual(summary.warnings, ['page_hidden — First line Second line']);
  assert.equal(summary.data.metrics.totalVisits, 72905);
  assert.equal(panelResult({ ...warned, noDataTextObserved: true }, 'similarweb').exitCode, 2);
  assert.equal(panelResult({ report: 'similar-sites', status: 'ok', similarSites: { rows: [] } }, 'similarweb').exitCode, 1);
  assert.equal(panelResult({ ...warned, status: 'unavailable' }, 'similarweb').exitCode, 1);
});

test('Semrush scope mismatch suppresses metrics and incomplete pagination with rows is partial', () => {
  const report = { status: 'unverified', report: 'organic-pages', parsed: { rows: [{ url: 'example.com/', traffic: 0 }] },
    completenessBlockers: ['pagination-incomplete'] };
  const partial = panelResult(report, 'semrush');
  assert.equal(partial.exitCode, 0);
  assert.equal(partial.status, 'partial');
  const mismatch = panelResult({ ...report, scopeEvidence: { verdict: 'mismatch' } }, 'semrush');
  assert.equal(mismatch.exitCode, 1);
  assert.equal(mismatch.data, undefined);
});

test('summary bounds UTF-8 bytes and drops raw evidence and positional cells', () => {
  const report = { status: 'complete', report: 'organic-pages', rawText: 'evidence text',
    rawPages: ['evidence page'], parsed: { rows: Array.from({ length: 50 }, () => ({
      url: `example.com/${'字'.repeat(500)}`, traffic: 0, fields: ['positional'],
    })) } };
  const encoded = summaryJson(panelSummary(report, 'semrush', '/path/report.json'));
  assert.ok(Buffer.byteLength(encoded) <= 3000);
  assert.doesNotMatch(encoded, /evidence text|rawText|rawPages|positional/);
  assert.equal(JSON.parse(encoded).data.rowCount, 50);
  assert.equal(JSON.parse(encoded).data.rows[0].traffic, 0);
});

test('Similarweb similarity is extracted by named columns', () => {
  assert.deepEqual(deriveSimilarSitesRows({ headers: ['相似度', '网站 (3)'], rows: [['64%', 'example.com'], ['—', '']]}),
    { rows: [{ domain: 'example.com', similarity: 64 }] });
});

test('snapshot is serial, keeps going after a failed report, and closes only a new session', async () => {
  const calls = [];
  let active = false;
  const reports = await collectSnapshot({
    checkPressure: async (tool) => {
      assert.equal(active, false);
      calls.push(tool);
      return { ok: true, hasSession: tool === 'semrush' };
    },
    lockTool: async (tool) => {
      calls.push('lock ' + tool);
      return { release: async () => calls.push('release ' + tool) };
    },
    readReport: async (tool, report, { close }) => {
      assert.equal(active, false);
      active = true;
      await Promise.resolve();
      active = false;
      calls.push([report, close]);
      if (report === 'channels') throw new Error('node unavailable');
      return { summary: { status: 'ok' } };
    },
  });
  assert.deepEqual(calls, [
    'similarweb', 'lock similarweb', ['performance', false], ['channels', false], ['audience-geo', false], ['site-keywords', true], 'release similarweb',
    'semrush', 'lock semrush', ['organic-overview', false], ['organic-pages', false], ['backlinks-overview', false], 'release semrush',
  ]);
  const { summary, exitCode } = snapshotSummary('example.com', 'ru', reports, '/path/snapshot.json');
  assert.equal(exitCode, 0);
  assert.equal(summary.status, 'partial');
  assert.equal(summary.reports.channels.status, 'unavailable');
  assert.equal(summary.reports['backlinks-overview'].status, 'ok');
});

test('snapshot respects pressure and distinguishes all-empty from no usable reports after failure', async () => {
  const readReport = async (tool) => {
    assert.equal(tool, 'semrush');
    return { summary: { status: 'empty' } };
  };
  const reports = await collectSnapshot({
    checkPressure: async (tool) => ({ ok: tool === 'semrush', warning: 'pressure_wait' }),
    readReport,
    lockTool: async () => ({ release: async () => {} }),
  });
  assert.equal(snapshotSummary('example.com', 'ru', reports, '/path/snapshot.json').exitCode, 1);
  assert.equal(reports.performance.summary.warnings[0], 'pressure_wait');
  for (const report of Object.values(reports)) report.summary = { status: 'empty' };
  assert.equal(snapshotSummary('example.com', 'ru', reports, '/path/snapshot.json').exitCode, 2);
});
