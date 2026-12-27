#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { constants, copyFileSync, fstatSync, lstatSync, mkdirSync, realpathSync, truncateSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { redactEvidence } from '../src/brief.mjs';
import { archiveRuns, restoreArchiveManifest } from '../src/runs-archive.mjs';
import { boardStore } from '../src/dispatch-board.mjs';

// launchd keeps the original file descriptors open. Rotate in place from
// the existing locked archive job, and retry busy logs on the next sweep.
export function archiveServiceLogs(root, limit = 16 * 1024 * 1024) {
  for (const name of ['watch/supervisor.log', 'watch/supervisor.err', 'flow/service.log', 'flow/service.err', 'alerts/watch.log']) {
    const path = join(root, name);
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (!before?.isFile() || before.size < limit) continue;
    const dir = path + '.archive';
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const snapshot = join(dir, String(Date.now()));
    copyFileSync(path, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const after = lstatSync(path);
    if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      unlinkSync(snapshot);
      continue;
    }
    truncateSync(path);
  }
}

function numberFlag(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const val = Number(args[i + 1]);
  if (!Number.isFinite(val) || val < 0) throw new Error(`${flag} 需要非负数字`);
  return val;
}

function stringFlag(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${flag} 缺少参数`);
  return args[i + 1];
}

const HELP = `fleet-runs-archive — 归档已结束的旧 run、job 与已回执延迟信件（只移不删，留可还原清单）

用法:
  fleet-runs-archive [--dry-run] [--json] [--quiet] [--no-lock]
                     [--job-hours N] [--run-hours N] [--mail-hours N]
                     [--max-runs N] [--max-deferred N] [--archive-dir DIR]
  fleet-runs-archive --run <runId> [--dry-run] [--json]
  fleet-runs-archive --restore <manifest.jsonl> [--dry-run] [--json]
`;

export async function runCli(args = process.argv.slice(2)) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return null;
  }
  const dryRun = args.includes('--dry-run');
  const json = args.includes('--json');
  const quiet = args.includes('--quiet');
  const restore = stringFlag(args, '--restore');
  const targets = args.filter(arg => arg === '--run' || arg.startsWith('--run='));
  if (targets.length > 1 || (targets.length && restore)) throw new Error('--run 只接受一个完整运行编号。');
  const runId = targets[0]?.startsWith('--run=') ? targets[0].slice(6) : stringFlag(args, '--run');
  if (targets.length && !runId) throw new Error('--run 缺少完整运行编号。');

  let result;
  if (restore) {
    result = restoreArchiveManifest(restore, { dryRun });
  } else {
    const opts = { dryRun, runId, readDispatchBook: () => boardStore('board-read') };
    const jobHours = numberFlag(args, '--job-hours');
    const runHours = numberFlag(args, '--run-hours');
    const mailHours = numberFlag(args, '--mail-hours');
    const maxRuns = numberFlag(args, '--max-runs');
    const maxDeferred = numberFlag(args, '--max-deferred');
    const archiveDir = stringFlag(args, '--archive-dir');
    if (jobHours !== undefined) opts.jobMaxAgeMs = jobHours * 3600_000;
    if (runHours !== undefined) opts.runMaxAgeMs = runHours * 3600_000;
    if (mailHours !== undefined) opts.staleMailMaxAgeMs = mailHours * 3600_000;
    if (maxRuns !== undefined) opts.maxRunsEntries = maxRuns;
    if (maxDeferred !== undefined) opts.maxDeferredMailEntries = maxDeferred;
    if (archiveDir !== undefined) opts.archiveDir = archiveDir;
    result = archiveRuns(opts);
  }

  if (quiet) return result;
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.alreadyArchived) {
    console.log(`run ${runId} 已归档。`);
  } else if (restore) {
    console.log(
      `runs-archive restore${dryRun ? ' (dry-run)' : ''}: restored=${result.restored} skipped=${result.skipped} conflicts=${result.conflicts.length}`,
    );
  } else {
    console.log(
      `runs-archive${dryRun ? ' (dry-run)' : ''}: runs ${result.before.runsEntries}->${result.after.runsEntries}, ` +
      `deferred-mail ${result.before.deferredMailEntries}->${result.after.deferredMailEntries}, ` +
      `moved runs=${result.moved.runs}(${result.moved.runFiles}f) jobs=${result.moved.jobs}(${result.moved.jobFiles}f) ` +
      `mail=${result.moved.deferredMail}(${result.moved.deferredMailFiles}f) orphans=${result.moved.orphans}` +
      `${result.manifestPath ? ` manifest=${result.manifestPath}` : ''}`,
    );
  }
  return result;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let locked = false;
  try { locked = fstatSync(Number(process.env.FLEET_RUNS_ARCHIVE_LEASE_FD)).isFile(); } catch {}
  if (locked || args.includes('--dry-run') || args.includes('--no-lock') || args.includes('--help') || args.includes('-h')) {
    try {
      await runCli(args);
      if (locked && args.length === 1 && args[0] === '--quiet' && !process.env.AGENT_FLEET_RUNS_DIR)
        archiveServiceLogs(join(homedir(), '.agent-fleet'));
    } catch (error) {
      console.error(`fleet-runs-archive: ${redactEvidence(error.message)}`);
      process.exitCode = 1;
    }
  } else {
    const helper = fileURLToPath(new URL('../src/host-lock.py', import.meta.url));
    const guard = spawn('python3', [helper, 'runs-archive', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit' });
    process.exitCode = await new Promise(resolve => {
      guard.once('error', error => { console.error(error.message); resolve(1); });
      guard.once('close', code => resolve(code ?? 1));
    });
  }
}
