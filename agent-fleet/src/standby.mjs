// Mini is the only clock and writer. Never hold a write transaction while a model thinks.
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { briefMetadata, json } from './run-line.mjs';

export const watch = process.env.FLEET_WATCH_DIR || (process.env.AGENT_FLEET_RUNS_DIR
  ? join(process.env.AGENT_FLEET_RUNS_DIR, '.watch') : join(homedir(), '.agent-fleet/watch'));
const file = join(watch, 'standby.json');
export function projects() {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')).filter(p => p.enabled === true);
}
export function projectOf(run) {
  return run?.project || briefMetadata(run)?.project;
}

export async function locked(project, operation, clock = Date.now) {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = join(watch, 'standby');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, createHash('sha256').update(project).digest('hex') + '.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY, data TEXT); BEGIN IMMEDIATE');
    const now = clock();
    const row = db.prepare('SELECT data FROM lease WHERE id=1').get();
    const state = row ? JSON.parse(row.data) : { role: 'main', epoch: randomUUID(), seen: now, until: now + 900000, log: [] };
    const result = await operation(state, now);
    state.log = state.log.slice(-50);
    db.prepare('INSERT OR REPLACE INTO lease VALUES(1,?)').run(JSON.stringify(state));
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function change(s, role, now, reason) {
  Object.assign(s, { role, epoch: randomUUID(), seen: now, until: now + 900000,
    job: null, next: 0, announced: reason === '预告离线' });
  s.log.push([now, reason]);
}

export function poll(s, now, { seen, listening, urgent, event }) {
  if (s.role === 'main') {
    const expired = now >= s.until;
    s.seen = Math.max(s.seen, seen, listening ? now : 0);
    s.until = s.seen + (urgent ? 180000 : 900000);
    if (now < s.until) {
      if (expired) s.epoch = randomUUID();
      return;
    }
    change(s, 'standby', now, '自动接班');
  } else if (!s.announced && (listening || seen > s.seen)) {
    change(s, 'main', now, '主对话恢复活动，已交还');
    return;
  }
  if (now >= s.until) {
    s.epoch = randomUUID();
    s.next = 0;
  }
  if (s.job && now < s.job.until) return;
  if (s.job) {
    s.log.push([now, '短会话过期，旧结果作废']);
    s.job = null;
    s.next = 0;
  }
  if (now < s.next && event === s.event) return;
  s.event = event;
  s.until = now + 960000;
  s.job = { id: randomUUID(), epoch: s.epoch, until: now + 150000 };
  return s.job;
}

export function current(s, job, now) {
  return s.role === 'standby' && s.epoch === job.epoch && s.job?.id === job.id &&
    now < s.until && now < s.job.until;
}

// The model cannot choose the evidence source or omit a condition from the template.
export function verifiedChecks(p, template, now) {
  if (!template?.checks?.length) return null;
  const handoff = readFileSync(p.handoff, 'utf8');
  const digest = createHash('sha256').update(handoff).digest('hex');
  const checks = [];
  for (const { rule, receipt } of template.checks) {
    const proof = receipt && json(receipt);
    if (!rule?.trim() || !handoff.includes(rule) || proof?.passed !== true ||
        proof.template !== template.name || proof.rule !== rule || proof.handoff !== digest ||
        !(Date.parse(proof.verifiedAt) <= now && now < Date.parse(proof.expiresAt)) ||
        typeof proof.evidence !== 'string' || !proof.evidence.trim()) return null;
    checks.push({ rule, evidence: proof.evidence });
  }
  return checks;
}

export function matches(checks, supplied) {
  return !!checks && Array.isArray(supplied) && checks.length === supplied.length &&
    checks.every(({ rule, evidence }, i) => supplied[i]?.rule === rule && supplied[i]?.evidence === evidence);
}

export async function mainCommand(run, operation, askId) {
  const entries = projects();
  if (!entries.length && !process.env.FLEET_STANDBY_JOB) return operation();
  const project = projectOf(run);
  const config = entries.find(p => p.project === project);
  if (!config) {
    if (process.env.FLEET_STANDBY_JOB) throw Error('替班不得跨项目派单');
    return operation();
  }
  return locked(project, async (s, now) => {
    if (process.env.FLEET_STANDBY_JOB && run?.launch) {
      requireEpoch(s, now, 'standby');
      if (!s.job || !current(s, s.job, now) || s.job.id !== process.env.FLEET_STANDBY_JOB ||
          !s.job.dispatch || s.job.dispatch.name !== run.name) throw Error('替班派单已过期或未登记，拒绝执行');
      const template = config.templates?.find(t => t.name === run.name);
      if (!matches(verifiedChecks(config, template, now), s.job.dispatch.checks) ||
          !current(s, s.job, Date.now())) throw Error('前置、禁止项或证据已变化，暂停派单');
      if (!run.preflight) delete s.job.dispatch;
      return operation();
    }
    requireEpoch(s, now);
    if (askId && s.sent?.includes(askId)) throw Error('替班已处理此提问，请先看小结。');
    if (!run?.preflight) {
      s.seen = now;
      s.until = now + 900000;
    }
    return operation();
  });
}

export function requireEpoch(s, now, role = 'main') {
  if (s.role !== role || !s.epoch || process.env.FLEET_EPOCH !== s.epoch || now >= s.until) {
    throw Error('届次缺失、过期或已交接，拒绝执行。当前指挥：' +
      (now >= s.until ? '租约已过期' : s.role === 'main' ? '主对话' : 'Mini 替班') + '。请先看 fleet standby status。');
  }
}
