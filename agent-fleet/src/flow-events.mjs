import { readFileSync, watch } from 'node:fs';
import { isRunStateFile } from './pid.mjs';
import { pendingFor } from './requests.mjs';

const [, , store, runs] = process.argv;
if (store === 'pending') {
  console.log(JSON.stringify(pendingFor(runs)));
} else {
  // Subscribe before announcing readiness. Coalesce bursts without polling.
  let timer;
  const changed = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      process.stdout.write('\n');
    }, 30);
  };
  let subscription;
  function configure() {
    let plans;
    try {
      plans = JSON.parse(readFileSync(store + '/plans.json', 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (Object.values(plans?.lines || {}).some(group => group.slots > 0)) {
      subscription ??= watch(runs, (_, file) => {
        if (!file || isRunStateFile(file) || /\.(job\.json|asks|inbox|asks-expired)$/.test(file)) changed();
      });
    } else {
      subscription?.close();
      subscription = undefined;
    }
    changed();
  }
  watch(store, (_, file) => { if (!file || file === 'changed') configure(); });
  process.stdin.on('end', () => process.exit());
  process.stdin.resume();
  configure();
}
