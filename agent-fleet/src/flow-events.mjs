import { watch } from 'node:fs';
import { isRunStateFile } from './pid.mjs';
import { pendingFor } from './requests.mjs';

const [, , store, runs] = process.argv;
if (store === 'notify') {
  const { deliverDispatchNotice } = await import('./dispatch-notice.mjs');
  const { readFileSync } = await import('node:fs');
  await deliverDispatchNotice(runs, readFileSync(0, 'utf8'));
} else if (store === 'pending') {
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
  watch(store, (_, file) => { if (!file || file === 'changed') changed(); });
  watch(runs, (_, file) => {
    if (!file || isRunStateFile(file) || /\.(job\.json|asks|inbox|asks-expired)$/.test(file)) changed();
  });
  process.stdin.on('end', () => process.exit());
  process.stdin.resume();
  changed();
}
