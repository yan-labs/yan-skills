import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'fleet-overtime-'));
const runs = join(root, 'runs');
const home = join(root, 'home');
const project = join(home, '.claude/projects/-work');
const sessions = join(home, '.claude/sessions');
for (const dir of [runs, project, sessions]) mkdirSync(dir, { recursive: true });
process.env.AGENT_FLEET_RUNS_DIR = runs;
const { sessionWork, subagentRows, overtimeLevel, renderOvertime } = await import('../src/overtime.mjs');
const now = Date.now();
const iso = minutes => new Date(now - minutes * 60_000).toISOString();
const min = ms => Math.round(ms / 60_000);

function agent(session, id, records, meta = {}) {
  const dir = join(project, session, 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: '名称 ' + id, ...meta }));
  writeFileSync(join(dir, `agent-${id}.jsonl`), records.map(([type, at, stop, text = 'SECRET-BODY']) =>
    JSON.stringify({ type, timestamp: iso(at), message: { stop_reason: stop, content: [{ type: 'text', text }] } })).join('\n') + '\n');
}
const notice = (id, at) => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at),
  content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>` });

try {
  // fleet 单：扣除已结束和进行中的挂起；换棒后只算新会话。
  assert.equal(min(sessionWork({ startedAt: iso(200), waitMs: 100 * 60_000 }, { type: 'park', at: now - 50 * 60_000 }, now).workMs), 50);
  const baton = sessionWork({ startedAt: iso(300), waitMs: 60 * 60_000, sessionStartedAt: now - 80 * 60_000, sessionWaitMs: 40 * 60_000 }, null, now);
  assert.deepEqual([min(baton.workMs), min(baton.totalMs)], [60, 240]);
  const hex = (now - 30 * 60_000).toString(16).padStart(12, '0');
  assert.equal(min(sessionWork({ startedAt: iso(300), threadId: `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000000` }, null, now).workMs), 30);
  assert.deepEqual([44, 45, 59, 60].map(m => overtimeLevel({ workMs: m * 60_000 })), [null, 'wrap-up', 'wrap-up', 'shift']);
  assert.equal(overtimeLevel({ workMs: 70 * 60_000, parked: true }), 'parked');

  const output = [];
  const log = console.log;
  try { console.log = line => output.push(line); assert.equal(renderOvertime([{ workMs: 3 * 60_000, parked: true }]), 0); } finally { console.log = log; }
  assert.match(output[0], /工作满 45 分钟后挂起 0｜运行中共 1，其中挂起 1（时长已扣除挂起）/);

  writeFileSync(join(sessions, '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'live', name: '主会话', startedAt: now - 500 * 60_000 }));
  writeFileSync(join(sessions, '2.json'), JSON.stringify({ pid: 99999999, sessionId: 'dead', startedAt: now - 500 * 60_000 }));
  agent('live', 'long', [['user', 170], ['assistant', 2, 'tool_use', 'x'.repeat(200_000)]]);
  agent('live', 'done', [['user', 170], ['assistant', 20, 'end_turn']], { finished: true });
  agent('live', 'stopped', [['user', 170], ['assistant', 20, 'tool_use']]);
  agent('live', 'resumed', [['user', 300], ['assistant', 200, 'end_turn'], ['user', 50], ['assistant', 1, 'tool_use']], { finished: true });
  agent('live', 'idle', [['user', 90], ['assistant', 80, 'end_turn']]);
  agent('live', 'before-restart', [['user', 900], ['assistant', 800, 'tool_use']]);
  agent('dead', 'orphan', [['user', 170], ['assistant', 2, 'tool_use']]);
  writeFileSync(join(project, 'live.jsonl'), [notice('done', 19), notice('stopped', 19), notice('resumed', 199)].join('\n') + '\n');
  const rows = await subagentRows(now, join(home, '.claude'));
  assert.deepEqual(rows.map(row => [row.id, min(row.workMs), min(row.totalMs), overtimeLevel(row)]).sort(),
    [['idle', 90, 90, 'shift'], ['long', 170, 170, 'shift'], ['resumed', 50, 300, 'wrap-up']]);

  const fleet = fileURLToPath(new URL('../bin/fleet', import.meta.url));
  const run = () => spawnSync(fleet, ['overtime'], { cwd: home, env: { ...process.env, HOME: home, FLEET_WATCH_DIR: join(root, 'watch') }, encoding: 'utf8' });
  const over = run();
  assert.equal(over.status, 3, over.stderr);
  assert.match(over.stdout.split('\n')[0], /必须换班（满 60 分钟）2｜提醒收口（满 45 分钟）1/);
  assert.match(over.stdout, /主会话（live）/);
  assert.doesNotMatch(over.stdout, /SECRET-BODY/);
  rmSync(join(sessions, '1.json'));
  const clear = run();
  assert.equal(clear.status, 0, clear.stderr);
  assert.match(clear.stdout, /必须换班（满 60 分钟）0/);
  console.log('Overtime check passed.');
} finally { rmSync(root, { recursive: true, force: true }); }
