import { mainCommand, projects } from './standby.mjs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { boardStore, dispatchBoard, dispositionLabels, ownerName, taskOwner } from './dispatch-board.mjs';
import { redactEvidence } from './redact-evidence.mjs';
import { lineName } from './run-line.mjs';
import { deliverDispatchNotice } from './dispatch-notice.mjs';
import { loadRuntimeEnv } from './env.mjs';
import { fleetRows, renderOvertime, subagentRows } from './overtime.mjs';

function shortDuration(ms) {
  if (ms === null) return '未知';
  const minutes = Math.floor(ms / 60000);
  if (!minutes) return '<1m';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return [days ? days + 'd' : '', hours ? hours + 'h' : '', minutes % 60 ? minutes % 60 + 'm' : ''].join('');
}

function timestamp(value) {
  return value?.replace('T', ' ').replace(/\.\d{3}Z$/, 'Z') || '—';
}

function findTask(rows, id) {
  const exact = rows.find(row => row.id === id || row.runId === id);
  if (exact) return exact;
  const byName = rows.filter(row => row.name === id);
  if (byName.length !== 1) throw new Error(`无法唯一定位派单 ${id}，请使用总表编号。`);
  return byName[0];
}

function sortRows(rows, sort = 'priority') {
  return rows.sort((a, b) => (sort === 'duration' ? (b.durationMs ?? -1) - (a.durationMs ?? -1)
    : Number(b.disposition === 'pending-claim') - Number(a.disposition === 'pending-claim') || Number(b.overdue) - Number(a.overdue) || (a.overdue ? b.phaseMs - a.phaseMs : 0))
    || Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function renderBoard(rows, sort) {
  sortRows(rows, sort);
  console.log('编号\t单名\t执行者\t业务线\t归属\t执行状态\t处置状态\t最后提问\t最后活动\t创建\t结单\t总时长\t本阶段');
  for (const row of rows) {
    const disposition = row.historical ? '历史归档' : dispositionLabels[row.disposition];
    const detail = row.listenerMissing ? '急问未答，主对话无监听' : row.close?.successor || row.close?.reason || row.claimReason;
    const last = row.lastAsk;
    console.log([
      row.id, row.name, row.executor, row.line, row.owner, row.executionStatus,
      `${row.overdue ? '⚠ ' : ''}${disposition}${detail ? `（${detail}）` : ''}`,
      last ? `${timestamp(last.at)} ${last.closed ? '已关闭' : last.replied ? '已回复' : '未回复'}` : '—',
      timestamp(row.lastActivityAt), timestamp(row.createdAt), row.endedAt ? timestamp(row.endedAt) : '',
      `${row.long ? '⚠ ' : ''}${shortDuration(row.durationMs)}`, `${disposition} ${shortDuration(row.phaseMs)}`,
    ].map(value => String(value).replace(/\s+/g, ' ')).join('\t'));
  }
}

function printBoard(rows, sort, json) {
  if (!json) return renderBoard(rows, sort);
  const safe = sortRows(rows, sort).map(({ unanswered, asks, awaitingResume, watchSeat, attention, ownerRunFinished, lastDispatchAt, ...row }) => row);
  console.log(JSON.stringify(safe, null, 2));
}

export async function boardCli(command, args) {
  const common = { line: { type: 'string' }, owner: { type: 'string' }, local: { type: 'boolean' }, help: { type: 'boolean' } };
  const extra = {
    ls: { all: { type: 'boolean' }, disposition: { type: 'string' }, sort: { type: 'string' }, json: { type: 'boolean' } },
    overtime: { json: { type: 'boolean' }, raw: { type: 'boolean' } },
    close: { accepted: { type: 'boolean' }, archived: { type: 'string' }, 'superseded-by': { type: 'string' } },
    claim: { unknown: { type: 'boolean' }, to: { type: 'string' }, takeover: { type: 'string' }, reason: { type: 'string' } },
    wake: { 'dry-run': { type: 'boolean' } },
    heartbeat: { ended: { type: 'boolean' } },
    listening: {},
  };
  const { values: opts, positionals: ids } = parseArgs({ args, options: { ...common, ...extra[command] }, allowPositionals: true });
  if (opts.help) {
    console.log(`fleet ${command} [--line <业务线>] [--owner <会话>]\nfleet ls [--all] [--disposition <处置状态>] [--sort duration] [--json]\nfleet overtime [--json]\nfleet close <编号> --accepted|--archived <原因>|--superseded-by <编号>\nfleet claim <编号...>|--unknown [--line <业务线>] [--reason <原因>|--takeover <原因>]\nfleet claim <编号...> --to <新归属> [--reason <原因>]  把自己名下的单转给另一组\nfleet wake [--owner <会话>] [--line <业务线>] [--dry-run]\nfleet heartbeat [--ended]`);
    return;
  }
  if (command === 'overtime') {
    const rows = [...fleetRows(), ...await subagentRows()].map(row => ({ ...row, machine: process.env.FLEET_MACHINE || 'local' }));
    if (opts.raw) console.log(JSON.stringify(rows));
    else process.exitCode = renderOvertime(rows, opts.json);
    return;
  }
  const actor = taskOwner();
  const line = lineName(opts.line);
  if (opts.line !== undefined && !line) throw new Error('无效业务线。');
  if (opts.owner !== undefined && !ownerName(opts.owner)) throw new Error('无效会话标识。');
  if (command === 'listening') {
    console.log(JSON.stringify({ listening: boardStore('board-listening', { owner: opts.owner || actor }) }));
    return;
  }
  if (command === 'heartbeat') {
    if (actor === 'unknown') throw new Error('缺少派单会话标识。');
    console.log(JSON.stringify(boardStore('board-heartbeat', { owner: actor, ended: Boolean(opts.ended) })));
    return;
  }
  if (command === 'ls') {
    const state = Object.keys(dispositionLabels).find(key => key === opts.disposition || dispositionLabels[key] === opts.disposition);
    if (!state && opts.disposition) throw new Error('无效处置状态。');
    if (opts.sort && !['priority', 'duration'].includes(opts.sort)) throw new Error('排序支持 priority 或 duration。');
    const rows = dispatchBoard({ owner: opts.owner, line, disposition: state, archives: opts.all || state === 'archived', trackOwner: actor, includeListeners: true });
    printBoard(rows, opts.sort, opts.json);
    return;
  }
  const enabled = projects();
  const rows = dispatchBoard({ withProject: enabled.length > 0 });
  if (command === 'wake') {
    if (!opts['dry-run'] && actor !== 'unknown') boardStore('board-heartbeat', { owner: actor });
    const candidates = rows.filter(row => row.stale && row.disposition !== 'pending-claim' && !['unknown', 'auto'].includes(row.owner) &&
      (!opts.owner || row.owner === opts.owner) && (!line || row.line === line));
    for (const row of candidates) {
      const summary = `派单 ${row.name} ${dispositionLabels[row.disposition]}已 ${shortDuration(row.phaseMs)}。运行编号 ${row.runId}。请查看 fleet ls。报告 ${row.reportPath || '待生成'}`;
      if (opts['dry-run']) { console.log(JSON.stringify({ id: row.id, owner: row.owner, summary })); continue; }
      const notice = boardStore('board-notice', { task: row.id, run: row.runId, initial_owner: row.initialOwner,
        phase: row.attention, summary, overdue: true });
      const liveDelivery = notice.queued && await deliverDispatchNotice(notice.owner, summary);
      console.log(JSON.stringify({ id: row.id, ...notice, liveDelivery }));
    }
    return;
  }
  if (actor === 'unknown') throw new Error('当前命令缺少派单会话标识，可用 FLEET_OWNER 为本会话登记名称。');
  let selected;
  let mode;
  let reason;
  let successor;
  if (command === 'close') {
    const modes = [opts.accepted, opts.archived !== undefined, opts['superseded-by'] !== undefined].filter(Boolean);
    if (ids.length !== 1 || modes.length !== 1) throw new Error('结单须指定一个编号和一种处置方式。');
    selected = [findTask(rows, ids[0])];
    mode = opts.accepted ? 'accepted' : opts.archived !== undefined ? 'archived' : 'superseded';
    if (mode === 'archived') {
      if (!opts.archived.trim()) throw new Error('归档须填写原因。');
      reason = redactEvidence(opts.archived).trim();
    }
    if (mode === 'superseded') {
      const next = findTask(rows, opts['superseded-by']);
      if (next.endedAt || next.id === selected[0].id || !(Date.parse(next.createdAt) >= Date.parse(selected[0].createdAt))) {
        throw new Error('替代单须是同时或更晚创建且尚未处置的另一张单。');
      }
      successor = next.id;
    }
  } else {
    if ((!ids.length && !opts.unknown) || (opts.unknown && opts.takeover !== undefined) || (opts.unknown && ids.length)) {
      throw new Error('指定派单编号，或用 --unknown 批量认领无归属单。接手须指定编号与原因。');
    }
    if ((opts.takeover !== undefined && opts.reason !== undefined) || !(opts.takeover ?? opts.reason ?? '默认').trim()) {
      throw new Error('请提供一条有效的认领原因。');
    }
    selected = opts.unknown ? rows.filter(row => !row.endedAt && row.owner === 'unknown' && (!line || line === row.line))
      : [...new Set(ids.map(id => findTask(rows, id)))];
    const text = opts.takeover ?? opts.reason;
    reason = text === undefined ? undefined : redactEvidence(text).trim();
    mode = opts.takeover === undefined ? 'claim' : 'takeover';
    if (opts.to !== undefined) {
      if (opts.unknown || opts.takeover !== undefined) throw new Error('--to 只用于转出自己名下的单，不能和 --unknown、--takeover 同用。');
      mode = 'transfer';
      successor = opts.to;
    }
    if (mode === 'claim' && selected.some(row => row.claimReason && !['auto', 'unknown'].includes(row.owner))) {
      if (selected.length !== 1) throw new Error('失联派单请按编号逐张认领。');
      mode = 'takeover';
    }
  }
  const tasks = selected.map(row => ({
    id: row.id, owner: row.owner, initialOwner: row.initialOwner, executionFinished: row.executionFinished,
    stale: row.stale, phase: row.attention, claimReason: row.claimReason,
    ownerRunFinished: row.ownerRunFinished, lastDispatchAt: row.lastDispatchAt,
  }));
  if (selected.length > 1 && selected.some(r => enabled.some(p => p.project === r.project))) throw Error('启用替班的项目须逐单处置并核对届次。');
  console.log(JSON.stringify(await mainCommand(selected[0], () => boardStore('board-update', { actor, tasks, mode, reason, successor }), undefined, enabled)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    loadRuntimeEnv(fileURLToPath(new URL('../', import.meta.url)), homedir());
    const [command, ...args] = process.argv.slice(2);
    if (command === '__render') printBoard(JSON.parse(readFileSync(0, 'utf8')), args[0], args.includes('--json'));
    else if (command === '__overtime') process.exitCode = renderOvertime(JSON.parse(readFileSync(0, 'utf8')), args.includes('--json'));
    else await boardCli(command, args);
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
