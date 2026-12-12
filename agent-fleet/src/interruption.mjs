import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { networkRetryDelays } from './failure-signal.mjs';

// Count consecutive interruptions across both provider and worker exits. Only
// inspect durable progress at a retry boundary, never on a timer or log line.
export function interruptionRetries({ cwd, reportPath, supervisor = false }) {
  const delays = networkRetryDelays();
  const worker = !supervisor && process.connected && process.env.FLEET_DETACHED_RUN_ID;
  // A launcher can run outside the task checkout. Both processes must
  // fingerprint the same files or a worker restart will look like progress.
  const inherited = worker && process.env.FLEET_INTERRUPTIONS
    ? JSON.parse(process.env.FLEET_INTERRUPTIONS) : null;
  if (inherited) ({ cwd, reportPath } = inherited);
  let state = inherited?.state ?? { used: 0 };
  function update(value) {
    state = value;
    if (worker && process.connected) process.send({ interruptions: state });
  }
  return {
    get used() { return state.used; },
    workerEnv() { return JSON.stringify({ cwd, reportPath, state }); },
    update,
    reset() { if (state.used) update({ used: 0 }); },
    next() {
      const hash = createHash('sha256');
      const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, timeout: 2000 });
      if (head.status === 0) hash.update(head.stdout);
      if (reportPath) {
        for (const path of [reportPath, reportPath.replace(/\.md$/i, '') + '.checkpoint.md']) {
          try { hash.update(readFileSync(resolve(cwd, path))); } catch { /* no artifact yet */ }
        }
      }
      const progress = hash.digest('hex');
      const used = state.progress === progress ? state.used : 0;
      if (used >= delays.length) throw new Error('连续中断且无新进展，已用完退避重试次数，保留原会话。');
      update({ used: used + 1, progress });
      return delays[used];
    },
  };
}
