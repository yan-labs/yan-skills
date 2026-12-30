import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from '../src/progress.mjs';
import { aggregateTasks, readLedger } from '../src/ledger.mjs';
const pairs = process.argv.slice(2);
if (!pairs.length || pairs.length % 2) throw new Error('用法：node bin/neon-autocompact-compare.mjs <开启任务名> <对照任务名> [下一对…]');
const { tasks } = aggregateTasks(readLedger());
const record = run => { try { return JSON.parse(readFileSync(join(runsDir(), run.runId + '.json'), 'utf8')); } catch { return {}; } };
const meta = run => { try { return JSON.parse(readFileSync(record(run).briefPath.replace(/\.md$/, '.json'), 'utf8')); } catch { return {}; } };
const rows = pairs.map((name, index) => {
  const matches = tasks.filter(task => task.name === name);
  if (matches.length !== 1) throw new Error(`任务 ${name} 尚无账本终态或名称有重名`);
  const task = matches[0], on = index % 2 === 0;
  if (task.runs.some(run => run.route !== 'apily-neon' || Boolean(run.neonAutocompact) !== on)) throw new Error(`任务 ${name} 的执行路由或开关与对比分组不符`);
  const reviews = tasks.filter(review => review.isReview && review.reviewOfTaskId === task.taskId);
  const rework = tasks.filter(next => next.runs.some(run => (run.reworkOfTaskId || meta(run).rework_task_id) === task.taskId)).length;
  const usage = task.runs.map(run => { const u = record(run).brief?.usage; return run.neonUsage || (u && { input: u.input_tokens, cached: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens }); });
  // Fixed CNY / million token rates inferred from the 2026-12-29 bill.
  const cost = usage.every(item => item && [item.input, item.output].every(Number.isFinite))
    ? usage.reduce((sum, item) => sum + (item.input + (item.cacheWrite ?? 0)) * 21.60
      + (item.cached ?? 0) * 1.08 + item.output * 108, 0) / 1e6 : null;
  return {
    配对: Math.floor(index / 2) + 1, 任务: name, 压缩: on ? '开' : '关',
    '估算费用（元）': cost?.toFixed(3) ?? '未知', '派单累计用时（秒）': task.totalDurationSec,
    '登记返工数': rework, '复核打回数': reviews.length
      ? reviews.flatMap(review => review.runs).filter(run => run.reviewVerdict === 'fail').length : '无复核记录',
  };
});
console.table(rows);
