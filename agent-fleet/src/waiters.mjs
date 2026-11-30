import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './progress.mjs';

const dirFor = id => {
  if (!/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('无效 runId');
  return join(runsDir(), `${id}.waiters`);
};
export function ensureTracking(id, now = Date.now()) {
  const dir = dirFor(id); mkdirSync(dir, {recursive:true, mode:0o700});
  try { writeFileSync(join(dir, '.tracking'), JSON.stringify({at:now})+'\n', {mode:0o600, flag:'wx'}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
export function heartbeatWaiter(id, session, now = Date.now()) {
  const dir = dirFor(id); mkdirSync(dir, {recursive:true, mode:0o700});
  const path = join(dir, String(process.pid)), temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify({pid:process.pid, session:session || null, at:now})+'\n', {mode:0o600});
  renameSync(temp,path);
}
export function isOrphan(rec, now = Date.now(), interval = 1800000) {
  if (!rec?.dispatchSession) return false;
  let latest = Number(rec.waiterTrackingStartedAt) || 0;
  try { latest = Math.max(latest, Number(JSON.parse(readFileSync(join(dirFor(rec.runId), '.tracking'), 'utf8')).at) || 0); } catch {}
  try {
    for (const name of readdirSync(dirFor(rec.runId))) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const heartbeat = JSON.parse(readFileSync(join(dirFor(rec.runId), name),'utf8'));
        if (Number.isFinite(heartbeat.at) && heartbeat.at <= now) latest = Math.max(latest,heartbeat.at);
      } catch {}
    }
  } catch {}
  return Boolean(latest && now-latest >= interval);
}
