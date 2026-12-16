import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './progress.mjs';

export function lineName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.trim()) ? value.trim() : undefined;
}

export function json(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function briefMetadata(run) {
  return run?.briefPath?.endsWith('.md') ? json(run.briefPath.replace(/\.md$/, '.json')) : null;
}

function lineFromCommand(command) {
  if (Array.isArray(command)) {
    const index = command.findIndex(value => typeof value === 'string' && (value === '--line' || value.startsWith('--line=')));
    if (index < 0) return undefined;
    return lineName(command[index] === '--line' ? command[index + 1] : command[index].slice(7));
  }
  if (typeof command !== 'string' || !/\bfleet-go(?:['"])?\s+(?:new|relaunch)\b/.test(command)) return undefined;
  return lineName(command.match(/(?:^|\s)--line(?:\s+|=)["']?([\w.-]+)(?=["'\s]|$)/)?.[1]);
}

function lineFromReport(report) {
  const parts = typeof report === 'string' ? report.split('/') : [];
  const index = parts.lastIndexOf('reports');
  if (index < 0) return undefined;
  const first = parts[index + 1];
  const lineIndex = /^\d{4}-\d{2}-\d{2}$/.test(first) ? index + 2 : index + 1;
  return lineIndex < parts.length - 1 ? lineName(parts[lineIndex]) : undefined;
}

export function runLine(run, meta) {
  if (!run) return 'unknown';
  const declared = lineName(run.line) || lineName(run.watchLine);
  if (declared && declared !== 'unknown') return declared;
  meta ??= briefMetadata(run);
  const fromMeta = lineName(meta?.line) || lineName(meta?.watchLine);
  if (fromMeta && fromMeta !== 'unknown') return fromMeta;
  if (run.runId && /^[\w-]+$/.test(run.runId)) {
    const saved = lineName(json(join(runsDir(), run.runId + '.line.json'))?.line);
    if (saved && saved !== 'unknown') return saved;
  }
  const fromCommand = lineFromCommand(run.dispatchCommand ?? meta?.dispatchCommand ?? meta?.dispatch_command);
  if (fromCommand) return fromCommand;
  if (run.briefPath) {
    try {
      const heading = readFileSync(run.briefPath, 'utf8').split(/^## /m, 1)[0];
      const fromBrief = lineName(heading.match(/^(?:业务线|巡检线|Line)[ \t]*[:：][ \t]*`?([\w.-]+)`?[ \t]*$/im)?.[1]);
      if (fromBrief) return fromBrief;
    } catch { /* The original brief may already have been archived. */ }
  }
  return lineFromReport(run.reportPath ?? meta?.report) || 'unknown';
}

// A companion keeps the backfill intact when an older supervisor rewrites
// a live run from memory. Explicit metadata still wins on every read.
export function backfillLines(runs) {
  let written = 0;
  let unknown = 0;
  for (const run of runs) {
    if (!/^[\w-]+$/.test(run.runId) || (lineName(run.line) && run.line !== 'unknown')) continue;
    const line = runLine(run);
    if (line === 'unknown') { unknown++; continue; }
    try {
      writeFileSync(join(runsDir(), run.runId + '.line.json'), JSON.stringify({ line }) + '\n', { flag: 'wx', mode: 0o600 });
      written++;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  return { written, unknown };
}
