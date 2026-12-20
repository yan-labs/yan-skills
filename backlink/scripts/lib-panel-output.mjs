import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { redactSecrets } from './lib-tools-share.mjs';

const MAX_SUMMARY_BYTES = 3000;
export function panelFormat(flags) {
  const format = flags.format ?? 'summary';
  if (format !== 'summary' && format !== 'full') throw new Error('--format must be summary or full');
  return format;
}

export async function makeEvidenceDir(root = '.backlink/evidence', prefix = 'panel') {
  const dir = resolve(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return mkdtemp(join(dir, prefix + '-'));
}

const pick = (object, ...keys) => Object.fromEntries(
  keys.filter((key) => object?.[key] !== undefined).map((key) => [key, object[key]]),
);

function similarwebData(report) {
  const overview = report.overviewSupplemental;
  const interests = report.audienceInterestsSupplemental;
  return {
    metrics: pick(report.metrics, 'totalVisits', 'monthlyVisits', 'globalRank', 'countryRank', 'industryRank',
      'bounceRatePercent', 'pagesPerVisit', 'visitDuration'),
    ...pick(report, 'channels'),
    channelSources: report.channelDetail?.rows,
    countries: report.geo?.rows,
    keywords: report.keywords?.rows,
    keywordCount: report.keywords?.pageReportedKeywordTotal,
    similarSites: report.similarSites?.rows,
    audienceInterests: report.audienceInterests?.rows,
    audienceOverlap: pick(report.audienceOverlap, 'totalUniqueAudience', 'perSiteAvgVisitors'),
    audienceOverlapDetail: report.audienceOverlap?.detail?.rows,
    audienceDemographics: pick(report.audienceDemographics,
      'genderFemalePercent', 'genderMalePercent', 'ageDistribution', 'segment'),
    industryDistribution: interests?.industryDistribution?.industries,
    topicsInDomOrder: interests?.topicCloud?.topics,
    deviceSplit: overview?.deviceSplit?.devices,
    referralSites: overview?.referralSites?.rows,
    referralIndustries: overview?.referralIndustries?.rows,
    outboundDestinations: overview?.outboundDestinations?.rows,
    organicKeywords: overview?.topOrganicKeywords?.keywords,
    paidKeywords: overview?.topPaidKeywords?.keywords,
    geography: overview?.geoTop5?.rows,
    trafficByChannel: overview?.channelSummary?.channels,
    brandShare: pick(overview?.brandVsNonBrand, 'brandPercent', 'nonBrandPercent'),
  };
}

function semrushData(report) {
  const parsed = report.parsed;
  return {
    rollup: report.rollup ?? (['organic-overview', 'backlinks-overview'].includes(report.report) ? parsed : undefined),
    rows: parsed?.rows ?? parsed?.byHost,
    rowCount: parsed?.rows?.length ?? parsed?.rowsVisible,
    ...(!Array.isArray(parsed?.rows) && !parsed?.byHost && !['organic-overview', 'backlinks-overview'].includes(report.report)
      ? pick(parsed, 'volume', 'difficulty', 'kd', 'globalVolume', 'byCountry', 'cpc', 'competition', 'intent') : {}),
    ...pick(parsed, 'totalKeywords'),
  };
}

function hasValue(value) {
  if (value && typeof value === 'object') return Object.values(value).some(hasValue);
  return value !== undefined && value !== null && value !== '' && value !== false;
}

function reportWarnings(report, provider) {
  const warnings = (report.warnings ?? []).map((warning) => typeof warning === 'string'
    ? warning : [warning.code, warning.message].filter(Boolean).join(' — '));
  warnings.push(...(report.completenessBlockers ?? []));
  const parsed = report.parsed;
  for (const [group, columns] of Object.entries(pick(parsed, 'missingColumns', 'suspectColumns', 'partialLossColumns'))) {
    for (const column of columns ?? []) warnings.push(`${group}: ${column.column ?? column}`);
  }
  const scope = report.scopeEvidence?.verdict;
  if (provider === 'semrush' && (scope === 'mismatch' || scope === 'unverified')) {
    warnings.push(`scope_${scope}`);
  }
  if (report.error) warnings.push([report.error.code, report.error.message].filter(Boolean).join(' — '));
  return [...new Set(warnings)];
}

export function panelResult(report, provider) {
  const warnings = reportWarnings(report, provider);
  const data = provider === 'similarweb' ? similarwebData(report) : semrushData(report);
  let status = report.status;
  if (provider === 'semrush' && report.scopeEvidence?.verdict === 'mismatch' && status !== 'unavailable') {
    status = 'scope-mismatch';
  }
  if (!['unavailable', 'scope-mismatch'].includes(status)) {
    if (report.noDataTextObserved || status === 'empty' ||
        report.audienceOverlap?.emptyStateObserved && !report.audienceOverlap?.dataConfirmed ||
        report.audienceDemographics?.emptyStateObserved && !report.audienceDemographics?.dataConfirmed) {
      status = 'empty';
    } else if (!Object.entries(data).some(([key, value]) => key !== 'rowCount' && hasValue(value))) {
      status = 'unavailable';
      warnings.push('no_parsed_data — The report yielded no usable metrics or rows.');
    } else if (warnings.length || ['ok-unverified', 'unverified', 'partial-by-design', 'partial'].includes(status)) {
      status = 'partial';
    }
  }
  const exitCode = status === 'empty' ? 2 : ['ok', 'complete', 'partial'].includes(status) ? 0 : 1;
  return { status, exitCode, warnings, data: exitCode === 0 ? data : undefined };
}

function line(value, max) {
  const text = redactSecrets(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function compactData(value, limit) {
  if (typeof value === 'string') return line(value, 100);
  if (Array.isArray(value)) return value.slice(0, limit).map((item) => compactData(item, limit));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => key !== 'fields' && item != null
      && (typeof item !== 'object' || Object.keys(item).length))
    .map(([key, item]) => [key, compactData(item, limit)]));
}

export function summaryJson(summary) {
  return JSON.stringify(summary) + '\n';
}

const withinBudget = (summary) => Buffer.byteLength(summaryJson(summary)) <= MAX_SUMMARY_BYTES;

export function panelSummary(report, provider, evidenceFile) {
  const { status, warnings, data } = panelResult(report, provider);
  const scope = report.scopeEvidence;
  const firstWarnings = warnings.slice(0, 5).map((warning) => line(warning, 110));
  if (warnings.length > firstWarnings.length) firstWarnings.push(`+${warnings.length - firstWarnings.length} warnings in evidence`);
  const summary = {
    ...pick(report, 'domain', 'report'),
    ...(report.target === undefined ? {} : { target: line(report.target, 160) }),
    status,
    ...(provider === 'similarweb'
      ? {
          window: { requested: report.windowRequested ?? scope?.navRouteWindow?.requested ?? null, actual: report.windowActual ?? null },
          scope: {
            country: scope?.countryLabelObserved ? 'global' : null,
            device: scope?.deviceLabelObserved ? 'total' : null,
          },
          ...pick(report, 'trafficTab'),
        }
      : {
          scope: { db: report.db ?? null, actual: scope?.actual ?? scope?.urlDb ?? null, verdict: scope?.verdict ?? null },
          window: { requested: report.dateRequested ?? null, actual: report.dateActual ?? null },
          ...pick(report, 'pagesCaptured', 'pagesTotal'),
        }),
    warnings: firstWarnings,
    evidenceFile,
  };

  if (!data) return summary;
  for (const limit of [5, 3, 1]) {
    const candidate = { ...summary, data: compactData(data, limit) };
    if (withinBudget(candidate)) return candidate;
  }
  summary.warnings.push('Summary size limit reached. See evidence for additional data.');
  summary.data = {};
  for (const [key, value] of Object.entries(compactData(data, 1))) {
    if (withinBudget({ ...summary, data: { ...summary.data, [key]: value } })) summary.data[key] = value;
  }
  return summary;
}

export async function emitPanelReport(report, provider, { format, out, evidenceDir }) {
  const { exitCode, status, warnings } = panelResult(report, provider);
  const full = { ...report, status, warnings: report.warnings ?? warnings };
  if (!out && format === 'summary') {
    const dir = await makeEvidenceDir(evidenceDir, provider);
    out = join(dir, 'report.json');
  }
  if (out || format === 'full') {
    const json = redactSecrets(JSON.stringify(full, null, 2)) + '\n';
    if (out) await writeFile(out, json, { mode: 0o600 });
    if (format === 'full') process.stdout.write(json);
  }
  if (format === 'summary') process.stdout.write(summaryJson(panelSummary(report, provider, resolve(out))));
  return exitCode;
}
