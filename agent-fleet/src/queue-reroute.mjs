// 排队单自动改道的 JS 入口；判定与改派都在 reroute.py，规则见 skill/references/operations.md。
import { spawnSync } from 'node:child_process';
import { currentQueueEnv } from './env.mjs';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./reroute.py', import.meta.url));
export const REROUTE_CHECK_MS = Number(process.env.FLEET_REROUTE_CHECK_MS) || 60_000;

function call(args, timeout) {
  const res = spawnSync('python3', [script, ...args], { env: currentQueueEnv(), encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  return res;
}

/** 排队中的单是否排在不可用执行者上：返回 {source, reason, candidate|null, skipped} 或 null。读不到就当可用。 */
export function decideReroute(runId) {
  if (process.env.FLEET_REROUTE === '0') return null;
  const res = call(['decide', runId], 30_000);
  if (res.status !== 0 || !res.stdout.trim()) return null;
  try { return JSON.parse(res.stdout); } catch { return null; }
}

export function confirmReroute(runId, candidate) {
  return call(['confirm', runId, candidate.name], 30_000).status === 0;
}

/** 巡检用：全机 queued 单中排队超 15 分钟或排在不可用执行者上的单。脚本失败时返回 [{error}] 让巡检照样报出来。 */
export function queueAnomalies() {
  const res = call(['scan'], 60_000);
  if (res.status !== 0) return [{ error: `排队扫描失败：${(res.stderr || res.error?.message || '').trim().slice(0, 200)}` }];
  try { return JSON.parse(res.stdout || '[]'); } catch { return [{ error: '排队扫描输出无法解析' }]; }
}

export function formatAnomaly(a) {
  if (a.error) return `🔴 全机排队｜${a.error}`;
  const why = a.blocked ? `排在不可用执行者 ${a.source}：${a.blocked}；${a.candidate ? `应改派 ${a.candidate}` : `无可用候选（${(a.skipped || []).join('；') || '无 brief'}）`}` : '排队超 15 分钟';
  return `🔴 全机排队｜${a.name || '-'}｜${a.runId}｜${a.model || '?'}｜已排 ${Math.floor(a.queuedMs / 60000)}m｜${why}`;
}
