import { boardStore, recordedOwner } from './dispatch-board.mjs';
import { records } from './requests.mjs';
import { redactEvidence } from './redact-evidence.mjs';

export async function deliverDispatchNotice(owner, summary) {
  if (!owner || ['auto', 'unknown'].includes(owner)) return false;
  const targets = records().filter(run => ['running', 'queued', 'parked', 'waiting'].includes(run.status) &&
    [run.runId, run.sessionId, run.threadId].includes(owner));
  if (targets.length !== 1) return false;
  try {
    const { deliverSay } = await import('./control.mjs');
    return Boolean(deliverSay(targets[0].runId, summary, { urgent: true }).delivered);
  } catch {
    return false; // The dispatcher's mailbox remains available on reconnect.
  }
}

export function publishDispatchEvent(run, kind, ask) {
  if (!run?.runId || run.dispatchRejected || (kind === 'terminal' && (!run.finishedAt ||
      ['starting', 'running', 'queued', 'parked', 'waiting', 'abnormal', 'unreachable'].includes(run.status) ||
      (run.autoFallbackPending && run.autoFallback?.state !== 'finished' && run.autoFallback?.active)))) return;
  const owner = recordedOwner(run) || 'unknown';
  if (owner === 'unknown' && !run.taskId) return;
  const task = run.taskId || run.runId;
  const phase = kind === 'ask' ? `ask:${ask.id}` : `terminal:${run.runId}`;
  const name = run.name || run.runId;
  const failure = run.failureSignal;
  const refusalDetail = failure?.code === 'refusal' && failure.codexErrorCode
    ? `，Codex 拒绝（${failure.codexErrorCode}）`
    : '';
  const detail = kind === 'ask' ? `提问 ${ask.id}（${ask.kind}） ${String(ask.text || '').replace(/\s+/g, ' ').slice(0, 180)}`
    : `执行已结束（${run.status}）${refusalDetail}，做完待验收`;
  const executor = run.route || run.model;
  const summary = redactEvidence(`派单 ${name} ${detail}。${executor ? `执行者 ${executor}。` : ''}运行编号 ${run.runId}。报告 ${run.reportPath || run.resultPath || '待生成'}`);
  try {
    const notice = boardStore('board-notice', { task, run: run.runId, initial_owner: owner, phase, summary });
    if (notice.queued) void deliverDispatchNotice(notice.owner, summary);
  } catch (error) {
    process.stderr.write(`[agent-fleet] 派单通知入箱失败（${kind}，${run.runId}）：${redactEvidence(error.message)}\n`);
  }
}
