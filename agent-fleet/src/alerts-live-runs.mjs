// Read Fleet's process identities without reconciling runs or writing a status cache.
import { listDetached } from './detach.mjs';
import { isLiveRecord } from './manager-guard.mjs';
import { listAllPidRecords, prefetchProcessCommands, withProcessSnapshot } from './pid.mjs';

const detached = listDetached();
const detachedIds = new Set(detached.map(run => run.runId));
const foreground = listAllPidRecords()
  .filter(run => !run.finished && !detachedIds.has(run.runId) && !detachedIds.has(run.slotRunId))
  .map(run => ({ ...run, status: run.agyQueue?.waiting ? 'queued' : 'running' }));
const now = Date.now();
const candidates = [...detached, ...foreground].filter(run => {
  const heartbeat = Date.parse(run.heartbeatAt);
  return (Number.isFinite(heartbeat) ? now - heartbeat < 90_000 : !run.detach)
    && ['running', 'queued', 'parked', 'waiting'].includes(run.status);
});
const live = withProcessSnapshot(() => {
  prefetchProcessCommands(candidates.flatMap(run => [run.pid, run.childPid]));
  return candidates.filter(run => isLiveRecord(run)).map(run => ({
    runId: run.runId,
    name: run.name,
    status: run.externalWait?.waiting ? 'parked' : run.agyQueue?.waiting ? 'queued' : run.status,
    briefPath: run.briefPath,
    scopeObject: run.scopeObject,
  }));
});
process.stdout.write(JSON.stringify(live));
