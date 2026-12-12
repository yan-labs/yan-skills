// Independent, bounded observation: an unavailable target is unknown, not unchanged.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parkInterval } from './yield.mjs';
import { runsDir } from './progress.mjs';
const exec = promisify(execFile);
const grace = 300_000, stagnant = 90 * 60_000;
const actions = /^gh-run:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)@([a-f0-9]{40})$/i;
export async function parkAlert(rec, y, { now = Date.now(), fetchRun, readOnly = false } = {}) {
  if (rec.state !== 'parked' || y?.type !== 'park' || y.resolvedAt || !Number.isFinite(y.at)) return null;
  const condition = y.until || '';
  // Old runtimes have no marker. A previous park, even on the same condition,
  // cannot say anything about this wait. Allow one second of scheduling jitter.
  try {
    const check = JSON.parse(readFileSync(join(runsDir(), rec.runId + '.park-check'), 'utf8'));
    const age = now - check.checkedAt;
    if (check.start === y.at && check.yieldId === y.yieldId && Number.isFinite(check.checkedAt) &&
        age > parkInterval(condition) + 1000)
      return `本轮等待检查已 ${Math.floor(age / 1000)} 秒未更新，请核查探测进度`;
  } catch { /* no matching worker evidence */ }
  if (condition.startsWith('file:')) {
    const path = resolve(rec.cwd || process.cwd(), condition.slice(5));
    try {
      if (now - Math.max(y.at, statSync(path).mtimeMs) >= grace) return '条件已满足但尚未唤醒';
      return null;
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
      return now - y.at >= stagnant ? '文件等待 90 分钟未出现，待核查' : null;
    }
  }
  if (condition.startsWith('job:')) {
    const id = condition.slice(4);
    if (!/^[\w.-]+$/.test(id) || id === '.' || id === '..') return null;
    try {
      const job = JSON.parse(readFileSync(join(runsDir(), `${id}.job.json`), 'utf8'));
      const endedAt = job.endedAt ?? job.finishedAt;
      if (['done','failed','cancelled','canceled','stopped','timeout'].includes(job.status) && Number.isFinite(endedAt) && now - Math.max(y.at, endedAt) >= grace) return '后台作业已终态但尚未唤醒';
    } catch {}
    return null; // 长作业允许无限期运行，不用停靠时间推断停滞。
  }
  if (!condition.startsWith('gh-run:')) return null;
  const match = condition.match(actions);
  if (!match) return '无效 gh-run 条件，无法探测';
  const [, repo, runId, sha] = match;
  const key = createHash('sha256').update(condition).digest('hex');
  const path = join(runsDir(), `${rec.runId}.park-observation-${key}.json`);
  if (readOnly) {
    let previous; try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch {}
    if (previous?.start !== y.at || now - previous.observedAt > 30 * 60_000 || !previous.state) return null;
    if (previous.state === 'completed:cancelled') return null;
    if (previous.state.startsWith('completed:')) return now - previous.changedAt >= grace ? 'Actions 已终态但尚未唤醒' : null;
    return now - previous.changedAt >= stagnant ? 'Actions 状态 90 分钟未变，待核查' : null;
  }
  let run;
  try {
    run = fetchRun ? await fetchRun(repo, runId) : JSON.parse((await exec('gh', ['api', '--cache', '90s', `repos/${repo}/actions/runs/${runId}`], {timeout: 8000})).stdout);
  } catch { return null; }
  if (run.head_sha?.toLowerCase() !== sha.toLowerCase() || !run.status) return null;
  // Cancelled PR runs can have a replacement: let the existing relay resolve it.
  if (run.status === 'completed' && run.conclusion === 'cancelled') return null;
  let previous; try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch {}
  const state = `${run.status}:${run.conclusion || ''}`;
  const changedAt = previous?.start === y.at && previous.state === state && now - previous.observedAt <= 30 * 60_000 ? previous.changedAt : now;
  const observation = { start: y.at, state, changedAt, observedAt: now };
  mkdirSync(runsDir(), { recursive:true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(observation), {mode:0o600}); renameSync(temp,path); } catch { return null; }
  if (run.status === 'completed') return now - changedAt >= grace ? 'Actions 已终态但尚未唤醒' : null;
  return now - changedAt >= stagnant ? 'Actions 状态 90 分钟未变，待核查' : null;
}
