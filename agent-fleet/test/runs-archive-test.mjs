import assert from 'node:assert/strict';
import { archiveServiceLogs } from '../bin/fleet-runs-archive.mjs';
import { openSync, closeSync, readFileSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveDeferredMailItem, archiveRuns, findArchivedFile, restoreArchiveManifest } from '../src/runs-archive.mjs';

const base = mkdtempSync(join(tmpdir(), 'fleet-runs-archive-test-'));
const runs = join(base, 'runs');
const dm = join(runs, 'deferred-mail');
mkdirSync(dm, { recursive: true });

const now = Date.now();
const hour = 3600_000;
const touch = (p, ageMs) => {
  const t = new Date(now - ageMs);
  utimesSync(p, t, t);
};
const touchLink = (p, ageMs) => {
  const t = new Date(now - ageMs);
  lutimesSync(p, t, t);
};
const writeOld = (p, content, ageMs) => {
  writeFileSync(p, content);
  touch(p, ageMs);
};
const j = obj => JSON.stringify(obj) + '\n';

try {
  const log = join(base, 'flow/service.err');
  mkdirSync(join(base, 'flow'));
  const fd = openSync(log, 'a');
  try {
    writeFileSync(fd, 'abcd');
    archiveServiceLogs(base, 5);
    assert.equal(readFileSync(log, 'utf8'), 'abcd');
    archiveServiceLogs(base, 4);
    writeFileSync(fd, 'new');
    assert.equal(readFileSync(log, 'utf8'), 'new');
    const dir = log + '.archive';
    assert.equal(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), 'abcd');
  } finally { closeSync(fd); }

  // 1. Live run (intentionally WITHOUT .queue.json / .pid.json) + transitively referenced run & job + name-based run: dep must NEVER be archived.
  const liveRunId = '2026-12-10T10-00-00-000Z-detach-live0001';
  const refRunId = '2026-12-01T10-00-00-000Z-detach-ref00001';
  const namedRefRunId = '2026-12-01T09-00-00-000Z-detach-named001';
  const refJobId = 'job-referenced-old';
  writeOld(join(runs, `${liveRunId}.json`), j({
    detach: true, runId: liveRunId, taskId: 'task-live', status: 'running',
    pid: process.pid + 999999, resumedFrom: refRunId,
  }), 72 * hour);
  writeOld(join(runs, `${liveRunId}.yield`), j({
    type: 'park', until: `all:${JSON.stringify([`job:${refJobId}`, 'run:named-dep'])}`, say: 'check job and named dep',
  }), 72 * hour);
  writeOld(join(runs, `${liveRunId}.asks`), j({
    id: 'ask-live-1', kind: 'decision', text: 'need decision', at: new Date(now - 2 * hour).toISOString(),
  }), 72 * hour);

  writeOld(join(runs, `${refRunId}.json`), j({
    detach: true, runId: refRunId, status: 'done', finishedAt: new Date(now - 100 * hour).toISOString(),
  }), 100 * hour);
  writeOld(join(runs, `${refRunId}.log`), 'ref log\n', 100 * hour);

  writeOld(join(runs, `${namedRefRunId}.json`), j({
    detach: true, runId: namedRefRunId, name: 'named-dep', status: 'done', finishedAt: new Date(now - 100 * hour).toISOString(),
  }), 100 * hour);

  writeOld(join(runs, `${refJobId}.job.json`), j({ status: 'done', code: 0 }), 72 * hour);
  writeOld(join(runs, `${refJobId}.job.log`), 'ref job log\n', 72 * hour);

  // 1b. Corrupt state JSON must be conservatively protected.
  const corruptRunId = '2026-12-01T08-00-00-000Z-detach-bad00001';
  writeOld(join(runs, `${corruptRunId}.json`), '{broken json', 100 * hour);

  // 2. Old settled run (>= 48h) + companions (including .waiters directory) -> must be archived as a whole bundle.
  const oldRunId = '2026-12-05T10-00-00-000Z-detach-old00001';
  writeOld(join(runs, `${oldRunId}.json`), j({
    detach: true, runId: oldRunId, status: 'done', finishedAt: new Date(now - 72 * hour).toISOString(),
  }), 72 * hour);
  writeOld(join(runs, `${oldRunId}.queue.json`), j({ runId: oldRunId, state: 'done', finishedAt: now - 72 * hour }), 72 * hour);
  writeOld(join(runs, `${oldRunId}.pid.json`), j({ runId: oldRunId, finished: true, finishedAt: new Date(now - 72 * hour).toISOString() }), 72 * hour);
  writeOld(join(runs, `${oldRunId}.log`), 'old run log\n', 72 * hour);
  writeOld(join(runs, `${oldRunId}.result.md`), 'old result\n', 72 * hour);
  mkdirSync(join(runs, `${oldRunId}.waiters`), { recursive: true });
  writeOld(join(runs, `${oldRunId}.waiters`, '.tracking'), j({ at: now - 72 * hour }), 72 * hour);
  touch(join(runs, `${oldRunId}.waiters`), 72 * hour);

  // 3. Old settled job (>= 24h) -> must be archived.
  const oldJobId = 'job-old-settled';
  writeOld(join(runs, `${oldJobId}.job.json`), j({ status: 'done', code: 0 }), 36 * hour);
  writeOld(join(runs, `${oldJobId}.job.log`), 'old job log\n', 36 * hour);

  // 4. Recent settled job (< 24h) & recent settled run (< 48h) -> kept under default age thresholds.
  const recentJobId = 'job-recent-settled';
  writeOld(join(runs, `${recentJobId}.job.json`), j({ status: 'done', code: 0 }), 4 * hour);
  writeOld(join(runs, `${recentJobId}.job.log`), 'recent job log\n', 4 * hour);

  const recentRunId = '2026-12-10T14-00-00-000Z-detach-rec00001';
  writeOld(join(runs, `${recentRunId}.json`), j({
    detach: true, runId: recentRunId, status: 'done', finishedAt: new Date(now - 6 * hour).toISOString(),
  }), 6 * hour);
  writeOld(join(runs, `${recentRunId}.log`), 'recent log\n', 6 * hour);

  // 5. Deferred-mail cases:
  const mailAckOld = 'a'.repeat(64);
  writeOld(join(dm, `${mailAckOld}.json`), j({ id: mailAckOld, runId: oldRunId, taskId: 'task-old', at: new Date(now - 72 * hour).toISOString(), text: 'hi', auth: [], actions: [] }), 72 * hour);
  symlinkSync(oldRunId, join(dm, `${mailAckOld}.claim`));
  symlinkSync(oldRunId, join(dm, `${mailAckOld}.ack`));
  touchLink(join(dm, `${mailAckOld}.claim`), 72 * hour);
  touchLink(join(dm, `${mailAckOld}.ack`), 72 * hour);

  // Old .json + freshly created .claim / .ack MUST be protected by the 5-minute recentGraceMs window!
  const mailFreshClaim = '1'.repeat(64);
  writeOld(join(dm, `${mailFreshClaim}.json`), j({ id: mailFreshClaim, runId: oldRunId, taskId: 'task-old', at: new Date(now - 72 * hour).toISOString(), text: 'just claimed', auth: [], actions: [] }), 72 * hour);
  symlinkSync(oldRunId, join(dm, `${mailFreshClaim}.claim`)); // mtime = now (< 5m)

  const mailFreshAck = '2'.repeat(64);
  writeOld(join(dm, `${mailFreshAck}.json`), j({ id: mailFreshAck, runId: oldRunId, taskId: 'task-old', at: new Date(now - 72 * hour).toISOString(), text: 'just acked', auth: [], actions: [] }), 72 * hour);
  symlinkSync(oldRunId, join(dm, `${mailFreshAck}.claim`));
  touchLink(join(dm, `${mailFreshAck}.claim`), 72 * hour);
  symlinkSync(oldRunId, join(dm, `${mailFreshAck}.ack`)); // mtime = now (< 5m)

  // runs/land and other root-level directories idle for 72h must NEVER be archived as orphans.
  mkdirSync(join(runs, 'land'), { recursive: true });
  writeOld(join(runs, 'land', 'state.json'), j({ lastSha: 'abc' }), 72 * hour);
  touch(join(runs, 'land'), 72 * hour);
  mkdirSync(join(runs, 'custom-dir'), { recursive: true });
  writeOld(join(runs, 'custom-dir', 'keep.txt'), 'keep\n', 72 * hour);
  touch(join(runs, 'custom-dir'), 72 * hour);

  // Acked mail closing an ask on liveRunId -> retained for legacy readers!
  const mailAckLiveAsk = 'b'.repeat(64);
  writeOld(join(dm, `${mailAckLiveAsk}.json`), j({ id: mailAckLiveAsk, runId: liveRunId, taskId: 'task-live', askId: 'ask-live-1', at: new Date(now - 2 * hour).toISOString(), text: 'approved', auth: [], actions: [] }), 2 * hour);
  symlinkSync(liveRunId, join(dm, `${mailAckLiveAsk}.claim`));
  symlinkSync(liveRunId, join(dm, `${mailAckLiveAsk}.ack`));
  touchLink(join(dm, `${mailAckLiveAsk}.claim`), 2 * hour);
  touchLink(join(dm, `${mailAckLiveAsk}.ack`), 2 * hour);

  // Unacked mail for live task -> must NOT be archived.
  const mailUnackedLive = 'c'.repeat(64);
  writeOld(join(dm, `${mailUnackedLive}.json`), j({ id: mailUnackedLive, runId: 'older-baton', taskId: 'task-live', at: new Date(now - 48 * hour).toISOString(), text: 'pending for live task', auth: [], actions: [] }), 48 * hour);

  // Stale unacked mail for dead old task (>= 24h) -> must be archived.
  const mailStaleDead = 'd'.repeat(64);
  writeOld(join(dm, `${mailStaleDead}.json`), j({ id: mailStaleDead, runId: oldRunId, taskId: 'task-old', at: new Date(now - 48 * hour).toISOString(), text: 'stale', auth: [], actions: [] }), 48 * hour);

  // Dry-run first: nothing moves.
  const dry = archiveRuns({ root: runs, now, dryRun: true, procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() } });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.moved.runs, 1);
  assert.equal(dry.moved.jobs, 1);
  assert.equal(dry.moved.deferredMail, 2);
  assert.equal(dry.protected.retainedAckedAsks, 1);
  assert.equal(existsSync(join(runs, `${oldRunId}.json`)), true, 'dry-run must not move files');

  // Real archive run.
  const res = archiveRuns({ root: runs, now, dryRun: false, procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() } });
  assert.ok(res.manifestPath && existsSync(res.manifestPath), 'manifest must be written');
  assert.equal(existsSync(join(runs, `${oldRunId}.json`)), false, 'old run moved out of hot runs/');
  assert.equal(existsSync(join(runs, `${oldRunId}.log`)), false, 'old run companion moved');
  assert.equal(existsSync(join(runs, `${oldRunId}.waiters`)), false, 'old run .waiters dir moved');
  assert.equal(existsSync(join(runs, `${oldJobId}.job.json`)), false, 'old job moved');
  assert.equal(existsSync(join(dm, `${mailAckOld}.json`)), false, 'acked old mail moved');
  assert.equal(lstatSync(join(dm, `${mailAckOld}.ack`), { throwIfNoEntry: false }), undefined, 'acked old mail symlink moved');
  assert.equal(existsSync(join(dm, `${mailStaleDead}.json`)), false, 'stale non-live unacked mail moved');

  // Protected items remain untouched.
  assert.equal(existsSync(join(runs, `${liveRunId}.json`)), true, 'live run preserved');
  assert.equal(existsSync(join(runs, `${refRunId}.json`)), true, 'referenced ancestor run preserved');
  assert.equal(existsSync(join(runs, `${namedRefRunId}.json`)), true, 'name-referenced run preserved');
  assert.equal(existsSync(join(runs, `${corruptRunId}.json`)), true, 'corrupt run preserved');
  assert.equal(existsSync(join(runs, `${refJobId}.job.json`)), true, 'referenced job preserved');
  assert.equal(existsSync(join(runs, `${recentJobId}.job.json`)), true, 'recent job preserved');
  assert.equal(existsSync(join(runs, `${recentRunId}.json`)), true, 'recent run preserved');
  assert.equal(readlinkSync(join(dm, `${mailAckLiveAsk}.ack`)), liveRunId, 'acked ask for retained .asks preserved');
  assert.equal(existsSync(join(dm, `${mailUnackedLive}.json`)), true, 'unacked mail for live task preserved');
  assert.equal(existsSync(join(dm, `${mailFreshClaim}.json`)), true, 'old .json with fresh .claim protected by 5m grace window');
  assert.equal(existsSync(join(dm, `${mailFreshAck}.json`)), true, 'old .json with fresh .ack protected by 5m grace window');
  assert.equal(existsSync(join(runs, 'land', 'state.json')), true, 'runs/land preserved despite 72h idle');
  assert.equal(existsSync(join(runs, 'custom-dir', 'keep.txt')), true, 'unknown root directory preserved despite 72h idle');

  // Archived files (including dangling symlinks!) are discoverable via findArchivedFile().
  const archivedRunPath = findArchivedFile(`${oldRunId}.json`, runs);
  assert.ok(archivedRunPath && existsSync(archivedRunPath), 'findArchivedFile locates archived run');
  const archivedAckLink = findArchivedFile(join('deferred-mail', `${mailAckOld}.ack`), runs);
  assert.ok(archivedAckLink && readlinkSync(archivedAckLink) === oldRunId, 'archived dangling symlink preserved & discoverable');

  // Immediate post-ack archive helper + restore.
  const mailImm = 'e'.repeat(64);
  writeFileSync(join(dm, `${mailImm}.json`), j({ id: mailImm, runId: oldRunId, at: new Date(now).toISOString(), text: 'imm', auth: [], actions: [] }));
  symlinkSync(oldRunId, join(dm, `${mailImm}.claim`));
  symlinkSync(oldRunId, join(dm, `${mailImm}.ack`));
  const imm = archiveDeferredMailItem(mailImm, { root: runs, now });
  assert.ok(imm && imm.moved === 3);
  assert.equal(existsSync(join(dm, `${mailImm}.json`)), false);
  const immRestore = restoreArchiveManifest(imm.manifestPath);
  assert.equal(immRestore.restored, 3);
  assert.equal(readlinkSync(join(dm, `${mailImm}.ack`)), oldRunId);

  // Watermark test: force maxRunsEntries=12 so recentJobId & recentRunId also get archived (> minTerminalAgeMs),
  // while protected runs + runs/land + custom-dir remain preserved (12 total protected top-level entries).
  const wm = archiveRuns({
    root: runs, now, dryRun: false, maxRunsEntries: 12,
    procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() },
  });
  assert.ok(wm.after.runsEntries <= 12, `watermark should reduce runs/ to <= 12, got ${wm.after.runsEntries}`);
  assert.equal(existsSync(join(runs, `${recentJobId}.job.json`)), false, 'watermark archived recent job');
  assert.equal(existsSync(join(runs, `${recentRunId}.json`)), false, 'watermark archived recent run');
  assert.equal(existsSync(join(runs, `${liveRunId}.json`)), true, 'watermark still protects live run');
  assert.equal(existsSync(join(runs, `${refRunId}.json`)), true, 'watermark still protects referenced run');
  assert.equal(existsSync(join(runs, 'land', 'state.json')), true, 'watermark still protects runs/land');
  assert.equal(existsSync(join(runs, 'custom-dir', 'keep.txt')), true, 'watermark still protects unknown root directory');

  // Restore both manifests and verify everything comes back intact!
  const r2 = restoreArchiveManifest(wm.manifestPath);
  assert.ok(r2.restored > 0 && r2.conflicts.length === 0);
  const r1 = restoreArchiveManifest(res.manifestPath);
  assert.equal(r1.conflicts.length, 0);
  assert.equal(r1.restored, res.moved.totalEntries);
  assert.equal(existsSync(join(runs, `${oldRunId}.json`)), true, 'restored old run');
  assert.equal(existsSync(join(runs, `${oldRunId}.waiters`, '.tracking')), true, 'restored .waiters dir');
  assert.equal(existsSync(join(runs, `${oldJobId}.job.json`)), true, 'restored old job');
  assert.equal(existsSync(join(dm, `${mailAckOld}.json`)), true, 'restored acked mail');
  assert.equal(readlinkSync(join(dm, `${mailAckOld}.ack`)), oldRunId, 'restored symlink target');

  // 6. Concurrent ENOENT mid-batch must NOT crash or lose manifest for already-moved items;
  //    unexpected non-ENOENT error mid-batch MUST still flush partial manifest in finally so restore works.
  {
    const raceDir = join(base, 'race-runs');
    const raceDm = join(raceDir, 'deferred-mail');
    mkdirSync(raceDm, { recursive: true });
    const m1 = '3'.repeat(64);
    const m2 = '4'.repeat(64);
    const j1 = 'job-race-1';
    writeOld(join(raceDm, `${m1}.json`), j({ id: m1, runId: 'dead-r', taskId: 'dead-t', at: new Date(now - 72 * hour).toISOString(), text: 'm1', auth: [], actions: [] }), 72 * hour);
    writeOld(join(raceDm, `${m2}.json`), j({ id: m2, runId: 'dead-r', taskId: 'dead-t', at: new Date(now - 72 * hour).toISOString(), text: 'm2', auth: [], actions: [] }), 72 * hour);
    writeOld(join(raceDir, `${j1}.job.json`), j({ status: 'done', code: 0 }), 72 * hour);
    writeOld(join(raceDir, `${j1}.job.log`), 'race job log\n', 72 * hour);

    // Simulate m2 disappearing concurrently right before renameSync -> real ENOENT.
    const enoentRes = archiveRuns({
      root: raceDir,
      archiveDir: join(base, 'race-archive-enoent'),
      now,
      procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() },
      renameImpl(src, dst) {
        if (src.endsWith(`${m2}.json`)) unlinkSync(src); // forces real renameSync ENOENT
        return renameSync(src, dst);
      },
    });
    assert.ok(enoentRes.manifestPath && existsSync(enoentRes.manifestPath), 'ENOENT skipped cleanly and manifest written');
    assert.equal(existsSync(join(raceDm, `${m1}.json`)), false, 'm1 archived');
    assert.equal(existsSync(join(raceDir, `${j1}.job.json`)), false, 'job archived despite earlier ENOENT');
    assert.equal(enoentRes.moved.totalEntries, 3, 'manifest counts only entries actually moved (m1 + job json + job log)');
    const restoredRace = restoreArchiveManifest(enoentRes.manifestPath);
    assert.equal(restoredRace.restored, 3, 'all actually-moved entries restored cleanly');
    assert.equal(existsSync(join(raceDm, `${m1}.json`)), true);
    assert.equal(existsSync(join(raceDir, `${j1}.job.json`)), true);

    // Simulate non-ENOENT error (EACCES) after moving at least 1 item -> finally still flushes manifest!
    const errArchDir = join(base, 'race-archive-err');
    let moveCount = 0;
    assert.throws(() => archiveRuns({
      root: raceDir,
      archiveDir: errArchDir,
      now,
      procSnapshot: { commands: new Map(), liveJobIds: new Set(), liveRunRefs: new Set() },
      renameImpl(src, dst) {
        if (++moveCount === 2) {
          const e = new Error('simulated EACCES');
          e.code = 'EACCES';
          throw e;
        }
        return renameSync(src, dst);
      },
    }), /simulated EACCES/);
    const partialManifests = readdirSync(errArchDir).filter(f => f.startsWith('manifest-') && f.endsWith('.jsonl'));
    assert.equal(partialManifests.length, 1, 'finally must flush manifest even when mid-batch non-ENOENT error throws');
    const restoredPartial = restoreArchiveManifest(join(errArchDir, partialManifests[0]));
    assert.equal(restoredPartial.restored, 1, 'already-moved entry before error is restorable');
    assert.equal(existsSync(join(raceDm, `${m1}.json`)), true, 'restored back to hot runs');
  }

  console.log('runs-archive tests passed');
} finally {
  rmSync(base, { recursive: true, force: true });
}
