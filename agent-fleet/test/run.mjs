import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detachParts, shortcutChildren, suites } from './suites.mjs';

const all = Object.values(suites).flat();
const contention = 'watch-contention-test.py';
const core = ['smoke-test.mjs', 'brief-check-test.mjs', 'queue-health-test.mjs', 'verdict-test.mjs', 'runner-test.mjs',
  'dispatch-examples.mjs'];

// A branch includes committed work. Also include staged, unstaged, deleted and new files.
// Archives without Git metadata must not report a misleading green diff check.
export function changedFiles(cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
  const remote = git('branch', '-r', '--list', 'origin/main');
  const base = remote ? git('merge-base', 'origin/main', 'HEAD') : 'HEAD';
  return [
    ...git('diff', '--name-only', '--relative', '--no-renames', '-z', base, '--', '.').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z', '--', '.').split('\0'),
  ].filter(Boolean);
}

// Prefer focused checks for entry points whose end-to-end suites are long.
// Include cross-language and indirect dependencies not visible in JS imports.
const related = {
  'agent-fleet': ['control-unit', 'ambition-cli', 'wait-any', 'orphan-jobs'],
  fleet: ['status-cache', 'control-unit'],
  'fleet-go': ['ambition-cli', 'routing', 'dispatch-examples', 'auth-regression'],
  'fleet-watch': ['watch-bounded', 'watch-busy', 'watch-contention', 'watch-durable', 'orphan-jobs'],
  'watch-store': ['watch-contention', 'watch-durable'],
  'github-guard': ['github-guard', 'actions-relay-runtime', 'objective-wait', 'deploy-test-auth', 'resume-robust'],
  'github-probe': ['github-guard', 'actions-relay-runtime', 'objective-wait', 'resume-robust'],
  gh: ['github-guard'],
  'codex-quota': ['reroute', 'routing'],
  'codex-headless': ['refusal-boundary'],
  'queue-reroute': ['reroute'],
  control: ['control-unit', 'dead-run', 'status-index', 'quota-queue', 'orphan-jobs'],
  inbox: ['requests', 'park-async-reply'],
  pid: ['control-unit', 'dead-run'],
  scope: ['requests', 'worktree'],
  signals: ['requests', 'control-unit'],
  'asks-cli': ['requests', 'status-scale'],
  'fleet-runs-archive': ['runs-archive'],
  'fleet-ledger-backfill': ['ledger'],
  'safe-grep': ['redact'],
  'code-runner': ['refusal-boundary', 'park-async-reply', 'auth-regression'],
  'code-continue': ['progress-roots', 'handoff-park', 'auth-regression'],
  detach: ['detach-say', 'dead-run', 'orphan-jobs'],
  patrol: ['patrol-summary', 'patrol-artifact', 'orphan-jobs'],
  queue: ['queue-lock', 'queue-park', 'quota-queue', 'task-admission-e2e', 'auth-regression'],
  'action-vocab.json': ['auth-regression', 'code-continue'],
  yield: ['park-job-wake', 'objective-wait', 'wait-health', 'orphan-jobs'],
  'run-task': ['sdk-402', 'security-unit', 'image-budget', 'auth-regression'],
  'agy-runner': ['agy-default-parallel', 'agy-helium-resume', 'agy-park', 'auth-regression'],
  'live-auth': ['auth-regression'],
  'gemini-api-runner': ['gemini-dual', 'gemini-fallback-e2e'],
  'grok-runner': ['shortcuts'],
  brief: ['brief-gate', 'ambition-cli'],
  'gate-reject': ['brief-gate'],
  'host-lock': ['elastic-heavy'],
  'isolated-env': ['security-unit', 'security-e2e'],
  'project-trust': ['security-unit'],
  'redact-evidence': ['redact', 'security-unit'],
};
const stem = file => basename(file).replace(/\.(mjs|py)$/, '').replaceAll('_', '-').replace(/-test$/, '');

export function quickTests(paths) {
  const selected = new Set(core);
  for (const path of paths) {
    if (path.startsWith('test/')) {
      const relative = path.slice(5);
      if (shortcutChildren.includes(relative)) selected.add('shortcuts-test.mjs');
      if (all.includes(relative)) {
        selected.add(relative);
        continue;
      }
      for (const file of all) {
        const source = readFileSync(join('test', file), 'utf8');
        if (source.includes('./' + relative) || source.includes(path)) selected.add(file);
      }
      continue;
    }
    if (path.startsWith('skill/templates/')) selected.add('brief-gate-test.mjs');
    if (!/^(src|bin|shims)\//.test(path)) continue;
    const name = stem(path);
    const targets = Object.hasOwn(related, name) ? related[name] : [name];
    const byName = all.filter(file => targets.includes(stem(file)));
    if (byName.length) {
      for (const file of byName) selected.add(file);
      continue;
    }
    for (const file of all) {
      if (readFileSync(join('test', file), 'utf8').includes(path)) {
        selected.add(file);
      }
    }
  }
  return [...selected];
}

export function command(task) {
  const [file, part] = task.split('#');
  const args = file.endsWith('.py') ? ['python3'] : [process.execPath];
  if (['openai-park-test.mjs', 'agy-park-test.mjs'].includes(file)) args.push('--test');
  if (file === 'shortcuts-test.mjs') return [...args, join('test', file), '--separate'];
  return [...args, join('test', file), ...(part ? [part] : [])];
}

async function runFile(file, temp) {
  const start = performance.now();
  // Reuse compiled modules across the many short-lived CLIs, never across runs.
  const env = { ...process.env, TMPDIR: temp, NODE_COMPILE_CACHE: join(temp, 'node-cache'),
    PYTHONPYCACHEPREFIX: join(temp, 'py-cache'), NODE_NO_WARNINGS: '1',
    PATH: resolve('bin') + ':' + process.env.PATH, GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main',
    GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Test',
    GIT_CONFIG_KEY_2: 'user.email', GIT_CONFIG_VALUE_2: 'test@example.invalid' };
  if (file === contention) env.FLEET_CONTENTION_SECONDS = '30';
  const child = spawn(process.execPath, ['test/assert-helper.mjs', '--isolated', ...command(file)], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
  }
  const code = await new Promise(resolve => {
    child.once('error', err => { output += err.message; });
    child.once('close', resolve);
  });
  const seconds = ((performance.now() - start) / 1000).toFixed(2);
  console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${file} ${seconds}s`);
  if (code !== 0) console.error(output);
  else if (file === 'dispatch-examples.mjs') {
    for (const warning of output.match(/^WARN .*$/gm) ?? []) console.warn(warning);
  } else if (file === contention) console.log(output.trim());
  return code === 0;
}

// Longest suites start first. A worker pulls its next file as soon as it is free.
const long = ['fleet-go-test.mjs', 'code-continue-test.mjs', 'codex-steer-test.mjs',
  ...detachParts.map(part => 'detach-test.mjs#' + part),
  'security-e2e-test.mjs', 'brief-gate-test.mjs', 'ambition-cli-test.mjs',
  'openai-park-test.mjs', 'child-park-test.mjs', 'agy-default-parallel-test.mjs',
  'agy-park-test.mjs', 'resume-robust-test.mjs', 'review-record-test.py',
  'control-unit-test.mjs', 'detach-say-test.mjs', 'watch-durable-test.py'];

export function schedule(files) {
  const tasks = files.flatMap(file => {
    if (file === 'detach-test.mjs') return detachParts.map(part => file + '#' + part);
    if (file === 'shortcuts-test.mjs') return [file, ...shortcutChildren];
    return file;
  });
  return [...long.filter(task => tasks.includes(task)), ...tasks.filter(task => !long.includes(task))];
}

export async function run(tasks, jobs, execute = runFile) {
  // The wake test measures a real 2s deadline. Keep it apart from both the
  // nested launch burst and the 20-client contention test.
  const serial = ['park-job-wake-test.mjs', contention, 'worktree-test.py',
    'status-scale-test.mjs', 'disabled-route-failover-test.mjs', 'neon-concurrency-cap-test.mjs'];
  const pending = tasks.filter(task => !serial.includes(task));
  const failed = [];
  const temp = mkdtempSync(join(os.tmpdir(), 'ft-'));
  async function worker() {
    while (pending.length) {
      const file = pending.shift();
      try {
        if (!await execute(file, temp)) failed.push(file);
      } catch (error) {
        console.error('FAIL', file, error);
        failed.push(file);
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(jobs, pending.length) }, worker));
    pending.push(...serial.filter(task => tasks.includes(task)));
    await worker();
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  return failed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  const files = mode === 'quick' ? quickTests(changedFiles()) : mode === 'all' ? all : suites[mode];
  if (!Array.isArray(files) || !files.length) throw new Error('Unknown or empty test suite: ' + mode);
  // Some files also spawn many CLI processes. Bound contention on shared hosts.
  const tasks = schedule(files);
  const cpus = os.availableParallelism?.() ?? os.cpus().length;
  const jobs = Math.max(1, Math.min(tasks.length, cpus, 10));
  console.log(`${mode}: ${files.length} files, ${tasks.length} tasks, ${jobs} workers`);
  const failed = await run(tasks, jobs);
  console.log(`${tasks.length - failed.length}/${tasks.length} passed in ${(performance.now() / 1000).toFixed(2)}s`);
  if (failed.length) {
    console.error('Failed:', failed.join(', '));
    process.exitCode = 1;
  }
}
