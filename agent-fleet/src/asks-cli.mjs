// Keep queries on the read-only fast path, without loading the executor.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeEnv } from './env.mjs';
import { duration } from './duration.mjs';
import { records, repliedAskIds } from './requests.mjs';
import { boardStore, dispatchBoard, recordedOwner, taskOwner } from './dispatch-board.mjs';
import { findArchivedFile } from './runs-archive.mjs';
import { redactEvidence } from './redact-evidence.mjs';
import { runsDir } from './progress.mjs';
import { dirname } from 'node:path';
import { backfillLines, json as readJson, lineName } from './run-line.mjs';

export function asksCli(args) {
  if (args[0] === 'close') {
    const [, run, ask, flag, reason, ...remaining] = args;
    if (![run, ask].every(value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) ||
        flag !== '--reason' || !reason?.trim() || remaining.some(value => value !== '--local')) {
      throw new Error('用法：fleet asks close <runId> <askId> --reason <原因> [--local]');
    }
    const active = join(runsDir(), run + '.json');
    const path = readJson(active) ? active : findArchivedFile(run + '.json');
    const state = path && readJson(path);
    if (!state?.detach || state.runId !== run) throw new Error('找不到这个完整运行编号。');
    const task = state.taskId || run;
    const row = dispatchBoard().find(item => item.id === task);
    console.log(JSON.stringify(boardStore('board-close-ask', { actor: taskOwner(), task,
      initial_owner: row?.initialOwner || recordedOwner(state) || 'unknown', root: dirname(path),
      run, ask, reason: redactEvidence(reason).trim() })));
    return;
  }
  let line;
  let olderThan;
  let json = false;
  let backfill = false;
  for (let i = 0; i < args.length; i++) {
    const inline = args[i].match(/^--(line|older-than)=(.*)$/);
    if (inline) args.splice(i, 1, '--' + inline[1], inline[2]);
    switch (args[i]) {
      case '--pending':
      case '--local':
        break;
      case '--json':
        json = true;
        break;
      case '--line':
        line = lineName(args[++i]);
        if (!line) throw new Error('请提供有效的 --line 业务线名。');
        break;
      case '--older-than':
        if (!args[i + 1]) throw new Error('请提供 --older-than 时长，如 15m。');
        olderThan = duration(args[++i]);
        break;
      case '--backfill-lines':
        backfill = true;
        break;
      case '--help':
        console.log('fleet asks --pending [--line 业务线] [--older-than 15m] [--json]\nfleet asks --backfill-lines [--local]\nfleet asks close <runId> <askId> --reason <原因>');
        return;
      default:
        throw new Error(`未知的 asks 参数：${args[i]}`);
    }
  }
  if (backfill) {
    if (line || olderThan) throw new Error('--backfill-lines 应单独运行。');
    console.log(JSON.stringify(backfillLines(records())));
    return;
  }
  const scoped = line !== undefined || olderThan !== undefined;
  const delivered = scoped ? null : repliedAskIds();
  const visible = dispatchBoard({ line, archives: false }).flatMap(task => {
    const rows = task.unanswered.filter(ask => ask.ageMs >= (olderThan ?? 0));
    if (delivered && !task.lastAsk?.closed && !task.endedAt && !task.executionFinished && task.recentAsk &&
        delivered.get(task.recentAsk.runId)?.has(task.recentAsk.id)) {
      rows.push({ ...task.recentAsk, ageMs: Date.now() - Date.parse(task.recentAsk.at), status: 'awaiting-resume' });
    }
    return rows.map(ask => ({ ...ask, line: task.line, name: task.name, owner: task.owner,
      summary: ask.text.replace(/\s+/g, ' ').trim().slice(0, 180),
      status: ask.status || (ask.ageMs >= 900000 ? 'overdue' : 'pending') }));
  }).sort((a, b) => Number(b.kind === 'challenge') - Number(a.kind === 'challenge') || b.ageMs - a.ageMs);
  if (json || !scoped) {
    console.log(JSON.stringify(visible, null, 2));
    return;
  }
  for (const row of visible) {
    console.log(`${row.line}  ${row.name}  ${Math.floor(row.ageMs / 60000)} 分钟  ${row.kind}  ${row.summary}  (${row.runId}, ask ${row.id})`);
  }
  if (!visible.length) console.log('没有符合条件的未答提问。');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    loadRuntimeEnv(fileURLToPath(new URL('../', import.meta.url)), homedir());
    asksCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
