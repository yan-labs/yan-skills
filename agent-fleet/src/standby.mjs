import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { briefMetadata, json } from './run-line.mjs';
import { isDeepStrictEqual } from 'node:util';

const sha = value => createHash('sha256').update(value).digest('hex');
export function watchDir() {
  const runs = process.env.AGENT_FLEET_RUNS_DIR;
  return process.env.FLEET_WATCH_DIR || (runs ? join(runs, '.watch') : join(homedir(), '.agent-fleet/watch'));
}
export const watch = watchDir();
const file = join(watch, 'standby.json');
export const projects = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).filter(p => p.enabled === true) : [];

export async function locked(project, operation, clock = Date.now) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(join(watch, 'standby'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(watch, 'standby', sha(project) + '.db'), { timeout: 5000 });
  try {
    db.exec('CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY, data TEXT); BEGIN IMMEDIATE');
    const now = clock(), s = JSON.parse(db.prepare('SELECT data FROM lease WHERE id=1').get()?.data || '{"log":[]}');
    if (!s.role) change(s, 'main', now, '主对话登记');
    const result = await operation(s, now);
    db.prepare('INSERT OR REPLACE INTO lease VALUES(1,?)').run(JSON.stringify(s));
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
export function change(s, role, now, reason) {
  Object.assign(s, { role, epoch: randomUUID(), seen: now, until: now + 900000, job: null, next: 0, announced: reason === '预告离线' });
  s.log = [...s.log.slice(-9), [now, reason]];
}
export const current = (s, job, now) => s.role === 'standby' && s.job?.id === job.id && s.epoch === job.epoch && now < Math.min(s.until, s.job.until);
export function poll(s, now, { seen, listening, urgent, event, dispatched = 0 }) {
  if (now >= s.until) s.epoch = randomUUID();
  if (s.role === 'main') {
    s.seen = Math.max(s.seen, seen, dispatched, listening ? now : 0);
    s.until = s.seen + (urgent ? 180000 : 900000);
    if (now < s.until) return;
    change(s, 'standby', now, '自动接班');
  } else if (!s.announced && (listening || seen > s.seen)) return change(s, 'main', now, '主对话恢复，已交还');
  if (s.job ? current(s, s.job, now) : now < s.next && event === s.event) return;
  return Object.assign(s, { event, until: now + 960000, job: { id: randomUUID(), epoch: s.epoch, until: now + 150000 } }).job;
}

export function verifiedChecks(p, template, now) {
  if (!template?.checks?.length) return null;
  const handoff = readFileSync(p.handoff, 'utf8'), digest = sha(handoff), checks = [];
  for (const { rule, receipt } of template.checks) {
    const proof = receipt && json(receipt);
    if (!rule?.trim() || !handoff.includes(rule) || proof?.passed !== true || proof.template !== template.name ||
        proof.rule !== rule || proof.handoff !== digest || typeof proof.evidence !== 'string' || !proof.evidence.trim() ||
        !(Date.parse(proof.verifiedAt) <= now && now < Date.parse(proof.expiresAt))) return null;
    checks.push({ rule, evidence: proof.evidence });
  }
  return checks;
}
export const matches = (checks, supplied) => !!checks && isDeepStrictEqual(checks, supplied);
export function requireEpoch(s, now, role = 'main') {
  if (s.role !== role || !s.epoch || process.env.FLEET_EPOCH !== s.epoch || now >= s.until) throw Error('届次失效，当前指挥为' + (s.role === 'main' ? '主对话' : 'Mini 替班'));
}
export async function mainCommand(run, operation, askId, enabled = projects()) {
  const job = process.env.FLEET_STANDBY_JOB, project = enabled.length && (run?.project || briefMetadata(run)?.project);
  const config = enabled.find(p => p.project === project);
  if (!config) return job ? Promise.reject(Error('替班不得跨项目派单')) : operation();
  return locked(config.project, (s, now) => {
    requireEpoch(s, now, job ? 'standby' : 'main');
    if (job) {
      const template = config.templates?.find(t => t.name === run.name);
      if (!run.launch || s.job?.id !== job || s.job.dispatch?.name !== run.name ||
          !matches(verifiedChecks(config, template, now), s.job.dispatch.checks) || !current(s, s.job, Date.now()))
        throw Error('替班派单过期、未登记或证据已变化');
      if (!run.preflight) delete s.job.dispatch;
    } else if (!run.preflight) {
      if (askId && s.sent?.includes(askId)) throw Error('替班已处理此提问，请先看小结。');
      Object.assign(s, { seen: now, until: now + 900000 });
    }
    return operation();
  });
}
