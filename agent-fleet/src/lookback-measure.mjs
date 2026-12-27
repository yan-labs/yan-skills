// Only the selected scalar crosses back into watch. Never forward script diagnostics.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { executorEnv } from './env.mjs';

const { root, name, argv, extra, field, timeout } = JSON.parse(readFileSync(0, 'utf8'));
// A removed or changed registration must not run under an earlier approval.
const config = JSON.parse(readFileSync(root + '/.agent-fleet/project.json', 'utf8'));
if (JSON.stringify(config.measures?.[name]) !== JSON.stringify(argv.slice(0, argv.length - extra))) process.exit(1);
const result = spawnSync(argv[0], argv.slice(1), {
  cwd: root, env: executorEnv(), timeout: timeout * 1000, encoding: 'utf8',
  killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
});
if (result.error?.code === 'ETIMEDOUT') process.exit(124);
if (result.error || result.status !== 0) process.exit(1);
if (!field) {
  const scalar = result.stdout.trim();
  if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(scalar)) process.exit(1);
  process.stdout.write(scalar);
} else {
  let value = JSON.parse(result.stdout);
  for (const key of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) process.exit(1);
    value = value[key];
  }
  if (!Number.isFinite(value)) process.exit(1);
  console.log(value);
}
