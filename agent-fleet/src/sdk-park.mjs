import { parkEvents, nextTimerAt } from './park-events.mjs';
import { acquireSlot, queueRecord, setSlotState } from './queue.mjs';
import { localCondition, resolveYield, writeYield, parkDeadline, renewObjectiveWait, hasJobCondition, sayWakeStatus, parkTimeoutResult } from './yield.mjs';

// At an SDK turn boundary, Fleet owns the wait. Don't start another query or
// deliver a wake prompt until the slot is back in running.
export async function parkSdkTurn({ runId, entry, cwd, idle, pump, messages, stopping, inbox }) {
  const parkedAt = Date.now();
  // File/job/run/composite conditions wake immediately via parkEvents file watchers;
  // 5s fallback covers dropped events without busy-polling.
  const interval = /^(?:file|run|compat-run|job|all|any):/.test(entry.until) ? 5000 : entry.until === 'review' ? 5000 : 30000;
  const stopped = () => {
    resolveYield(runId, entry, { status: 'stopped' });
    return { waitedMs: Date.now() - parkedAt };
  };
  const events = parkEvents(entry, runId, cwd);
  let result;
  try {
    await setSlotState(runId, 'parked');
    inbox?.setParked?.(true);
    while (!stopping()) {
      events.changed();
      pump();
      if (stopping()) break;
      if (messages.length) {
        result = messages.some(message => message.type === 'ask')
          ? { status: 'ask', text: '先处理子任务求助，再决定是否继续等待原条件。' }
          : { status: sayWakeStatus(entry.until), reason: 'say' };
        break;
      }
      const checkedAt = Date.now();
      renewObjectiveWait(entry, checkedAt);
      const deadline = parkDeadline(entry);
      result = await idle(Math.max(0, deadline - checkedAt), signal =>
        localCondition(entry.until, { id: entry.sourceId || runId, entry, cwd, signal }));
      pump();
      if (stopping()) break;
      if (messages.length) continue; // a reply during a probe takes precedence
      if (result || (Date.now() >= deadline && !renewObjectiveWait(entry))) break;
      const ms = Math.max(0, Math.min(checkedAt + interval, nextTimerAt(entry, checkedAt), deadline) - Date.now());
      await idle(ms, signal => events.wait(ms, signal));
    }
  } finally {
    inbox?.setParked?.(false);
    events.close();
  }
  if (stopping()) return stopped();
  result ??= parkTimeoutResult(entry);
  if (result.status === 'timeout' && entry.timeouts >= 1 && entry.auto !== 'manager' && !hasJobCondition(entry.until)) {
    resolveYield(runId, entry, result);
    const blocked = writeYield(runId, { type: 'blocked', need: 'input', what: `同条件第二次超时：${entry.until}`,
      tried: '本地条件等待两次', who: '派单主会话', external: true });
    return { blocked, waitedMs: Date.now() - parkedAt };
  }
  await setSlotState(runId, 'queued');
  while (!stopping()) {
    if (await acquireSlot(runId)) break;
    if (queueRecord(runId)?.state !== 'queued') throw new Error('SDK park 唤醒时槽位已失效。');
    await idle(1000 + Math.random() * 250);
  }
  if (stopping()) return stopped();
  pump();
  if (stopping()) return stopped();
  const replies = messages.splice(0).map(message => message.text);
  if (result.reason === 'say') result.text = replies.join('\n\n');
  resolveYield(runId, entry, result); // allow the resumed turn to park again
  return { waitedMs: Date.now() - parkedAt,
    prompt: `${entry.say}\n条件：${entry.until}\n终态：${JSON.stringify(result)}${replies.length && result.reason !== 'say' ? '\n答复：' + replies.join('\n\n') : ''}` };
}
