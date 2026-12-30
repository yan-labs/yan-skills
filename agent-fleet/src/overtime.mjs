import { closeSync, createReadStream, openSync, readdirSync, readFileSync, readSync, fstatSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isPidAlive, isRecordedProcessAlive, readPidRecord } from './pid.mjs';
import { queueRecord } from './queue.mjs';
import { records } from './requests.mjs';
import { json, runLine } from './run-line.mjs';
import { recordedOwner } from './dispatch-board.mjs';
import { readYield } from './yield.mjs';

// 单个会话实际工作上限，规则见 skill/references/operations.md「换班、报告与复核」。
export const WRAP_UP_MS = 45 * 60_000;
export const SHIFT_MS = 60 * 60_000;

const stamp = value => {
  const parsed = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : null;
};

/** 当前会话扣除挂起后的工作时长。Codex 换棒后重新计时，totalMs 是整单时长。 */
export function sessionWork(rec, park, now = Date.now()) {
  const started = stamp(rec.startedAt);
  if (started === null) return null;
  const parkedMs = park?.type === 'park' && !park.resolvedAt ? Math.max(0, now - (stamp(park.at) ?? now)) : 0;
  const currentWait = rec.externalWait?.waiting && rec.externalWait?.reason === 'capacity' ? Math.max(0, now - (stamp(rec.externalWait.startedAt) ?? now)) : 0;
  const waitMs = (Number(rec.waitMs) || 0) + currentWait;
  const totalMs = Math.max(0, now - started - waitMs - parkedMs);
  // 旧版 runner 没记会话起点；Codex 的 threadId 是 UUIDv7，前 48 位就是会话创建时间。
  const thread = /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(rec.threadId || '') ? parseInt(rec.threadId.replace('-', '').slice(0, 12), 16) : null;
  const sessionStart = stamp(rec.sessionStartedAt) ?? thread ?? started;
  const sessionWait = rec.sessionStartedAt === undefined ? 0 : Math.max(0, waitMs - (Number(rec.sessionWaitMs) || 0));
  return { workMs: Math.min(totalMs, Math.max(0, now - sessionStart - sessionWait - parkedMs)), totalMs, parked: parkedMs > 0 };
}

export function fleetRows(now = Date.now()) {
  const rows = [];
  for (const run of records()) {
    const rec = { ...readPidRecord(run.runId), ...run };
    if (!['running', 'parked', 'waiting', 'abnormal'].includes(rec.status) || queueRecord(run.runId)?.state === 'queued') continue;
    if (!isRecordedProcessAlive(rec.pid, rec.command)) continue;
    const work = sessionWork(rec, readYield(run.runId), now);
    if (!work) continue;
    rows.push({ kind: 'fleet', id: run.runId, name: run.name || run.runId, session: recordedOwner(run) || 'unknown', line: runLine(run),
      ...work, lastActivityAt: stamp(rec.supervision?.progressAt) ?? stamp(rec.heartbeatAt) });
  }
  return rows;
}

const parse = line => { try { return JSON.parse(line); } catch { return null; } };
const lines = path => createInterface({ input: createReadStream(path), crlfDelay: Infinity });

function lastMessage(path) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    for (let span = 65536; ; span *= 8) {
      const buffer = Buffer.alloc(Math.min(size, span));
      readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const found = buffer.toString('utf8').split('\n').reverse().map(parse)
        .find(row => ['assistant', 'user'].includes(row?.type) && row.timestamp);
      if (found || span >= size) return found;
    }
  } finally { closeSync(fd); }
}

/** 主会话记录里每个子代理最近一次结束通知的时间。被续用的子代理从通知之后重新计时。 */
async function lastNotices(path) {
  const ended = new Map();
  for await (const line of lines(path)) {
    if (!line.includes('"queue-operation"') || !line.includes('<task-id>')) continue;
    const row = parse(line);
    if (row?.type !== 'queue-operation' || row.operation !== 'enqueue' || !/<status>/.test(row.content)) continue;
    const id = String(row.content).match(/^<task-notification>\s*<task-id>([^<]+)<\/task-id>/)?.[1];
    if (id) ended.set(id, stamp(row.timestamp));
  }
  return ended;
}

/** 本机仍打开的 Claude 会话里还在运行的子代理。只取时间戳、名称和结束标记，不输出正文。 */
export async function subagentRows(now = Date.now(), root = join(homedir(), '.claude')) {
  const list = dir => { try { return readdirSync(dir); } catch { return []; } };
  const projects = list(join(root, 'projects'));
  const rows = [];
  for (const file of list(join(root, 'sessions')).filter(name => name.endsWith('.json'))) {
    const session = json(join(root, 'sessions', file));
    if (!session?.sessionId || !isPidAlive(session.pid)) continue;
    for (const project of projects) {
      const base = join(root, 'projects', project, session.sessionId);
      const open = [];
      for (const name of list(join(base, 'subagents')).filter(name => name.endsWith('.meta.json'))) {
        const path = join(base, 'subagents', name.replace(/\.meta\.json$/, '.jsonl'));
        const meta = json(join(base, 'subagents', name));
        let last;
        try { last = lastMessage(path); } catch { continue; }
        const lastAt = stamp(last?.timestamp);
        // 会话进程重启前留下的子代理已随旧进程结束。
        if (!meta || lastAt === null || lastAt < (stamp(session.startedAt) ?? 0)) continue;
        if (meta.finished && last.type === 'assistant' && last.message?.stop_reason !== 'tool_use') continue;
        open.push({ id: basename(path, '.jsonl').replace(/^agent-/, ''), path, meta, lastAt });
      }
      if (!open.length) continue;
      const notices = await lastNotices(base + '.jsonl');
      for (const { id, path, meta, lastAt } of open) {
        const endedAt = notices.get(id) ?? 0;
        if (endedAt >= lastAt) continue;
        let first = null, started = null;
        for await (const line of lines(path)) {
          const at = stamp(parse(line)?.timestamp);
          if (at === null) continue;
          first ??= at;
          if (at > endedAt) { started = at; break; }
        }
        rows.push({ kind: 'subagent', id, name: meta.description || id, session: session.sessionId, sessionName: session.name || null,
          workMs: now - started, totalMs: now - first, parked: false, lastActivityAt: lastAt });
      }
    }
  }
  return rows;
}

export function overtimeLevel(row) {
  if (row.workMs < WRAP_UP_MS) return null;
  if (row.parked) return 'parked';
  return row.workMs >= SHIFT_MS ? 'shift' : 'wrap-up';
}

const minutes = ms => `${Math.floor(ms / 60_000)} 分钟`;
const labels = { shift: '必须换班', 'wrap-up': '提醒收口', parked: '挂起中，醒后换班' };
const order = Object.keys(labels);

/** 打印超时清单，返回退出码：有必须换班的为 3，其余为 0。 */
export function renderOvertime(rows, asJson = false) {
  const hits = rows.map(row => ({ ...row, level: overtimeLevel(row) })).filter(row => row.level)
    .sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level) || b.workMs - a.workMs);
  const count = level => hits.filter(row => row.level === level).length;
  if (asJson) console.log(JSON.stringify(hits, null, 2));
  else {
    console.log(`超时检查｜必须换班（满 60 分钟）${count('shift')}｜提醒收口（满 45 分钟）${count('wrap-up')}｜工作满 45 分钟后挂起 ${count('parked')}｜运行中共 ${rows.length}，其中挂起 ${rows.filter(row => row.parked).length}（时长已扣除挂起）`);
    if (hits.length) console.log('处理\t类型\t机器\t名称\t编号\t所属会话\t本次已跑\t总时长\t最后活动');
    for (const row of hits) console.log([labels[row.level], row.kind === 'fleet' ? 'fleet 单' : '会话内子代理', row.machine === 'mini' ? 'Mini' : '本机',
      row.name, row.id, row.sessionName ? `${row.sessionName}（${row.session}）` : row.session, minutes(row.workMs), minutes(row.totalMs),
      row.lastActivityAt ? new Date(row.lastActivityAt).toISOString().replace(/\.\d+Z$/, 'Z') : '—'].map(value => String(value).replace(/\s+/g, ' ')).join('\t'));
  }
  return count('shift') ? 3 : 0;
}
