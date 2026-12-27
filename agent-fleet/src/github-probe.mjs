import { executorEnv } from './env.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const guard = fileURLToPath(new URL('./github-guard.py', import.meta.url));

export async function githubProbe(args, { cwd, id, signal, scope = '', notBefore = 0 } = {}) {
  try {
    const { stdout } = await exec('python3', [guard, '--probe', scope, ...args], {
      cwd, signal, timeout: 25_000,
      env: { ...executorEnv(['GH_TOKEN', 'GITHUB_TOKEN']), GH_HOST: 'github.com', FLEET_GH_CALLER: id || '',
        FLEET_GH_NOT_BEFORE_MS: String(notBefore) },
    });
    return JSON.parse(stdout);
  } catch (error) {
    const deferred = error.code === 75 && error.stderr?.match(/^fleet-github-deferred (\d+) [a-z-]+/);
    if (deferred) error.retryAt = Number(deferred[1]);
    if (args[0] === 'pr' && args[1] === 'checks' && [1, 8].includes(error.code) && error.stdout?.trim()) {
      return JSON.parse(error.stdout);
    }
    throw error;
  }
}
