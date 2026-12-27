import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentQueueEnv, loadRuntimeEnv, queueChildEnv } from '../src/env.mjs';
const root = mkdtempSync(join(tmpdir(), 'fleet-env-'));
const pkg = join(root, 'pkg'), home = join(root, 'home');
mkdirSync(pkg); mkdirSync(join(home, '.agent-fleet'), {recursive:true});
writeFileSync(join(pkg, '.env'), 'FLEET_CODE_CAPACITY=16\nFLEET_TEST_DEFAULT=package\nFLEET_TEST_SHELL=package\n');
writeFileSync(join(home, '.agent-fleet', '.env'), 'FLEET_CODE_CAPACITY=32\nFLEET_TEST_SHELL=user\n');
const runs = join(root, 'runs');
mkdirSync(runs);
process.env.AGENT_FLEET_RUNS_DIR = runs;
const { registerAndAdmit, acquireSlot, setSlotState } = await import('../src/queue.mjs');
const { processCommand } = await import('../src/pid.mjs');
const oldCapacity = process.env.FLEET_CODE_CAPACITY;
delete process.env.FLEET_CODE_CAPACITY;
process.env.FLEET_TEST_SHELL = 'shell';
loadRuntimeEnv(pkg, home);
assert.equal(process.env.FLEET_CODE_CAPACITY, '32');
assert.equal(process.env.FLEET_TEST_DEFAULT, 'package');
assert.equal(process.env.FLEET_TEST_SHELL, 'shell');
assert.equal(queueChildEnv().FLEET_CODE_CAPACITY, undefined);
const envPath = join(home, '.agent-fleet', '.env');
writeFileSync(envPath, 'FLEET_CODE_CAPACITY=1\n');
const legacy = { detach: true, status: 'running', model: 'mock', pid: process.ppid, command: processCommand(process.ppid) };
writeFileSync(join(runs, 'supervisor-only.json'), JSON.stringify(legacy));
writeFileSync(join(runs, 'parked.json'), JSON.stringify({ ...legacy, childPid: process.ppid }));
writeFileSync(join(runs, 'parked.yield'), JSON.stringify({ type: 'park' }));
writeFileSync(join(runs, 'waiting.json'), JSON.stringify({ ...legacy, childPid: process.ppid, externalWait: { waiting: true } }));
writeFileSync(join(runs, 'legacy-active.json'), JSON.stringify({ ...legacy, childPid: process.ppid }));
assert.equal((await registerAndAdmit({ runId: 'new', model: 'mock' })).admitted, false);
assert.equal(await acquireSlot('new'), false);
writeFileSync(envPath, 'FLEET_CODE_CAPACITY=2\n');
assert.equal(await acquireSlot('new'), true);
await setSlotState('new', 'done');
writeFileSync(envPath, '');
assert.equal(currentQueueEnv().FLEET_CODE_CAPACITY, '16');
process.env.FLEET_CODE_CAPACITY = '8';
assert.equal(currentQueueEnv().FLEET_CODE_CAPACITY, '8');
assert.equal(queueChildEnv().FLEET_CODE_CAPACITY, '8');
if (oldCapacity === undefined) delete process.env.FLEET_CODE_CAPACITY; else process.env.FLEET_CODE_CAPACITY = oldCapacity;
delete process.env.FLEET_TEST_DEFAULT; delete process.env.FLEET_TEST_SHELL;
// Use the real runner and a local stand-in for the Codex binary. Record presence only.
process.env.HOME = home;
process.env.FLEET_NO_ARCHIVE_SWEEP = '1';
const keys = ['ANTHROPIC_CREDIT_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'BAILIAN_API_KEY',
  'OPENAI_CREDIT_API_KEY', 'KOLLAB_API_KEY', 'CLOUDSWAY_CONSOLE_PASSWORD', 'APILY_GCP_VERTEX_SERVICE_ACCOUNT_JSON'];
for (const key of keys) delete process.env[key];
writeFileSync(envPath, keys.map(key => key + '=fixture').join('\n'));
loadRuntimeEnv(pkg, home);
assert.ok(keys.every(key => Object.hasOwn(process.env, key)));
// Pulse can be inherited without ever appearing in Fleet's .env.
process.env.PULSE_KEY = 'fixture';
process.env.ZDOTDIR = home;
process.env.UV_CACHE_DIR = join(home, '.cache/uv');
mkdirSync(join(home, 'bin/wt-shims'), {recursive: true});
for (const tool of ['gh', 'git', 'pnpm']) {
  writeFileSync(join(home, 'bin/wt-shims', tool), '#!/bin/sh\nexit 0\n', {mode: 0o755});
}
writeFileSync(join(home, '.zshenv'), 'export GEMINI_API_KEY=fixture PULSE_KEY=fixture\n');
const probe = join(root, 'codex.cjs');
writeFileSync(probe, `#!${process.execPath}
const keys = ${JSON.stringify(keys)};
const check = () => keys.map(key => Object.hasOwn(process.env, key));
const child = require('node:child_process').execFileSync(process.execPath, ['-e',
  'const keys=' + JSON.stringify(keys) + '; console.log(JSON.stringify((' + check + ')()))']);
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
assert.ok(!('PULSE_KEY' in process.env));
assert.ok(process.argv.includes('shell_environment_policy.set.ZDOTDIR=' + JSON.stringify(process.env.ZDOTDIR)));
const shells = [['bash', '-lc']];
if (require('node:fs').existsSync('/bin/zsh')) shells.push(['zsh', '-c'], ['zsh', '-lc']);
for (const [shell, mode] of shells) {
  const command = 'set -e; command -v node; command -v pnpm; ' +
    'test "$(command -v gh)" = "$HOME/bin/wt-shims/gh"; ' +
    'test "$(command -v git)" = "$HOME/bin/wt-shims/git"; node';
  execFileSync(shell, [mode, command + ' ' + JSON.stringify(__dirname + '/shell.cjs')]);
}
require('node:fs').writeFileSync(__dirname + '/presence.json', JSON.stringify([check(), JSON.parse(child)]));
`, { mode: 0o755 });
writeFileSync(join(root, 'shell.cjs'), `
const absent = () => !('GEMINI_API_KEY' in process.env || 'PULSE_KEY' in process.env);
require('node:assert/strict').ok(absent());
require('node:assert/strict').equal(process.env.UV_CACHE_DIR, process.env.HOME + '/.cache/uv');
require('node:child_process').execFileSync(process.execPath, ['-e', 'if (!(' + absent + ')()) process.exit(1)']);
`);
const { runCode, launchArchiveSweep } = await import('../src/code-runner.mjs');
await runCode({ prompt: 'local probe', cwd: root, codexBin: probe, noContinue: true });
const presence = JSON.parse(readFileSync(join(root, 'presence.json')));
assert.deepEqual(presence, [keys.map(() => false), keys.map(() => false)]);
const { localCondition } = await import('../src/yield.mjs');
const { connect } = await import('../bin/fleet-archive-sweep.mjs');
const isolated = env => keys.every(key => !Object.hasOwn(env, key)) && !!env.PATH && !!env.HOME;
const checkEnv = `const keys = ${JSON.stringify(keys)}; const ok = (${isolated})(process.env);`;
const result = await localCondition(`cmd:"${process.execPath}" -e '${checkEnv} process.exit(ok ? 0 : 1)'`,
  { id: 'env-probe', entry: {}, cwd: root });
assert.equal(result.status, 'done');
const { githubProbe } = await import('../src/github-probe.mjs');
const previousPath = process.env.PATH;
writeFileSync(join(root, 'python3'), `#!${process.execPath}
${checkEnv}
console.log(JSON.stringify(ok));
`, { mode: 0o755 });
process.env.PATH = root + ':' + previousPath;
try { assert.equal(await githubProbe(['--version'], { cwd: root }), true); }
finally { process.env.PATH = previousPath; }
let sweepEnv;
launchArchiveSweep({ env: { ...process.env, FLEET_NO_ARCHIVE_SWEEP: '0' },
  spawnChild(_file, _args, options) {
    sweepEnv = options.env;
    return { on() {}, unref() {} };
  } });
assert.ok(isolated(sweepEnv));
const server = join(root, 'archive.cjs');
writeFileSync(server, `#!${process.execPath}
${checkEnv}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id } = JSON.parse(line);
  if (id) console.log(JSON.stringify({ id, result: ok }));
});
`, { mode: 0o755 });
const previousBin = process.env.FLEET_CODEX_BIN;
process.env.FLEET_CODEX_BIN = server;
const client = await connect();
try { assert.equal(await client.rpc('probe', {}), true); }
finally {
  client.close();
  if (previousBin === undefined) delete process.env.FLEET_CODEX_BIN;
  else process.env.FLEET_CODEX_BIN = previousBin;
}
const { resolveModel, loadModelsConfig } = await import('../src/config.mjs');
const { buildIsolatedEnv } = await import('../src/isolated-env.mjs');
process.env.ANTHROPIC_WORKSPACE_ID = 'wrkspc_mockmockmockmockmockmock';
const claude = buildIsolatedEnv(resolveModel('claude-sonnet', loadModelsConfig()));
execFileSync(process.execPath, ['-e', "process.exit(Object.hasOwn(process.env, 'ANTHROPIC_API_KEY') ? 0 : 1)"], { env: claude });
assert.ok(keys.every(key => !Object.hasOwn(claude, key)));
console.log('PASS Codex worker and child isolated, Claude receives its SDK credential');
rmSync(root,{recursive:true,force:true});
console.log('PASS shell > user config > package defaults and queued legacy capacity refresh');
