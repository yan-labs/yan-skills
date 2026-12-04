// The launchd watch sends only run IDs. Closing its pipe ends this dispatcher.
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parkProfile, parkResult, readState, recoveryEnv } from './detach.mjs';
import { runsDir } from './progress.mjs';

const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs', import.meta.url));
const launching = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  for (const id of JSON.parse(line)) {
    if (!/^[\w-]+$/.test(id) || launching.has(id)) continue;
    try {
      const rec = readState(id);
      if (rec?.status !== 'parked' || !rec.parkRelease) continue;
      const env = recoveryEnv(rec.parkRelease);
      if (parkProfile(env) === rec.parkRelease.profile && !(await parkResult(rec))) continue;
      const fd = openSync(join(runsDir(), id + '.log'), 'a');
      try {
        const worker = spawn(process.execPath, [cli, '__wake', id, String(rec.parkRelease.parkedAt)], {
          env, detached: true, stdio: ['ignore', fd, fd]
        });
        launching.set(id, worker);
        worker.once('error', () => launching.delete(id));
        worker.once('exit', () => launching.delete(id));
        worker.unref();
      } finally { closeSync(fd); }
    } catch (error) {
      console.error(`[park] ${id} scan failed (${error.code || error.name})`);
    }
  }
}
