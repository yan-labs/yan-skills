// run 因额度类原因失败结束时，把源头结构化 failureSignal 交给 order.py 自动写「停用 + 重置时间」进调遣令。
// 绝不扫描 logPath、resultPath、stderr 或模型正文；只认 runner 写入的结构化 failureSignal.code === 'quota'。
// Mini 上的 run 由派单机（mini.py）负责记，避免写到 Mini 的副本。记账失败只告警，不影响任务本身。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runsDir } from './progress.mjs';
import { extractFailureSignal } from './failure-signal.mjs';

export function quotaEvidence(rec) {
  const signal = extractFailureSignal(rec);
  return (signal?.code === 'quota' || signal?.code === 'channel-unavailable') ? (signal.raw || '') : '';
}

export function recordQuotaOrder(rec, row) {
  try {
    if (process.env.FLEET_MACHINE === 'mini') return;
    if (rec?.verdict === 'ok' || rec?.status === 'stopped' || row?.outcome === 'complete' || row?.outcome === 'handoff') return;
    const signal = extractFailureSignal(rec);
    if (!signal || (signal.code !== 'quota' && signal.code !== 'channel-unavailable')) return;
    let codexQuota = null;
    try { codexQuota = JSON.parse(readFileSync(join(runsDir(), 'codex-quota.json'), 'utf8')); } catch { /* 没有就不用 */ }
    const input = JSON.stringify({
      runId: rec.runId,
      name: row?.name ?? rec.name,
      route: rec.route ?? rec.model,
      finishedAt: rec.finishedAt,
      failureSignal: signal,
      codexQuota,
    });
    const result = spawnSync('python3', [fileURLToPath(new URL('./order.py', import.meta.url)), 'auto'], { input, timeout: 40000, stdio: ['pipe', 'ignore', 'inherit'] });
    if (result.status !== 0) console.error('警告：额度调遣令自动记账失败或超时。');
  } catch { console.error('警告：额度调遣令自动记账失败。'); }
}
