// Durable local yield protocol. Remote watchers publish <runId>.wake.json.
import { readdirSync, appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runsDir } from './progress.mjs';
import { appendInbox } from './inbox.mjs';
import { readPidRecord, listAllPidRecords } from './pid.mjs';
import { redactEvidence } from './brief.mjs';
import { fleetEvent } from './timeline.mjs';
import { records, reviewAsk, linkedReview } from './requests.mjs';
import { deploymentSpec, observeDeployment } from './deploy-wait.mjs';
import { observePr, prCondition } from './pr-wait.mjs';
import { replacementRun } from './actions-relay.mjs';
import { resolveSuccessor } from './manager-guard.mjs';

const pathFor = (id, suffix) => join(runsDir(), `${id}.${suffix}`);
const validId = id => {
  if (!id || !/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error('需要有效 runId（在执行器内运行或指定 --run）。');
  return id;
};
export function currentRun(flags = {}) { return validId(flags.run || process.env.FLEET_SLOT_RUN_ID || process.env.FLEET_DETACHED_RUN_ID); }
export function readJSON(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function save(path, value) {
  mkdirSync(runsDir(), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 }); renameSync(temp, path);
}
function pushReceipt(id, repo, branch, sha) {
  const key = createHash('sha256').update(JSON.stringify([repo.toLowerCase(), branch, sha])).digest('hex');
  return pathFor(validId(id), 'push-' + key + '.json');
}

export function pushPrHead(id, repo, branch, cwd = process.cwd()) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !branch ||
      spawnSync('git', ['check-ref-format', 'refs/heads/' + branch], {cwd}).status !== 0)
    throw Error('push-head 需要 GitHub owner/repo 和目标分支');
  const head = spawnSync('git', ['rev-parse','--verify','HEAD^{commit}'], {cwd, encoding:'utf8'});
  const sha = head.stdout?.trim();
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw Error('无法核实本地 HEAD');
  const receipt = pushReceipt(id, repo, branch, sha);
  const pending = receipt + '.' + process.pid + '.pending';
  save(pending, {repo, branch, sha});
  try {
    const result = spawnSync('git', ['push','--porcelain','https://github.com/' + repo + '.git',
      sha + ':refs/heads/' + branch], {cwd, encoding:'utf8'});
    if (result.status !== 0) throw Error('分支推送未成功');
    const changed = result.stdout.split('\n').some(line => {
      const [flag, ref] = line.split('\t');
      return [' ', '*'].includes(flag) && ref === sha + ':refs/heads/' + branch;
    });
    if (changed) save(pushReceipt(id, repo, branch, sha), {repo, branch, sha});
    return {repo, branch, sha, changed};
  } finally {
    rmSync(pending, {force:true});
  }
}

export function readYield(id) { return readJSON(pathFor(validId(id), 'yield')); }
export function duration(value = '2h') {
  const match = String(value).match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!match || Number(match[1]) <= 0) throw new Error('时长应为正数，支持 ms/s/m/h。');
  return Number(match[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[match[2] || 's']);
}
const exactActions = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)@([a-f0-9]{40})$/i;
export function actionsTerminal(run, sha) {
  if (run.headSha?.toLowerCase() !== sha.toLowerCase() || run.status !== 'completed') return null;
  return { status: run.conclusion === 'success' ? 'done' : 'failed', conclusion: run.conclusion, sha };
}
export function validateCondition(condition) {
  if (condition === 'reply' || condition === 'review') return;
  const index = String(condition).indexOf(':');
  const kind = condition.slice(0, index), value = condition.slice(index + 1);
  if (index < 1 || !value) throw new Error('缺少有效 --until 条件。');
  if (kind === 'all' || kind === 'any') {
    const children = JSON.parse(value);
    if (!Array.isArray(children) || !children.length) throw new Error('all:/any: 后须为非空条件 JSON 数组。');
    children.forEach(validateCondition); return;
  }
  if (!['file', 'run', 'compat-run', 'job', 'after', 'at', 'cmd', 'gh-run', 'gh-pr', 'deploy', 'land', 'lock'].includes(kind)) throw new Error(`不支持条件 ${kind}`);
  if (kind === 'deploy') deploymentSpec(value);
  if (kind === 'gh-pr' && !prCondition.test(value)) throw new Error('gh-pr 需要 PR URL，可附 @SHA 和 #检查名。');
  if (kind === 'after') duration(value);
  if (kind === 'at' && !Number.isFinite(Date.parse(value))) throw new Error('at: 需要有效时间。');
  if (kind === 'run' || kind === 'compat-run' || kind === 'job') validId(value);
  if (kind === 'gh-run' && value.includes('@') && !exactActions.test(value)) throw new Error('gh-run 需要 GitHub Actions URL@完整提交 SHA。');
}
export function writeYield(id, entry) {
  validId(id);
  let reviewRequestId;
  if (entry.type === 'park') {
    validateCondition(entry.until);
    const bind = condition => {
      if (condition.startsWith('all:') || condition.startsWith('any:')) {
        const index = condition.indexOf(':');
        return condition.slice(0, index + 1) + JSON.stringify(JSON.parse(condition.slice(index + 1)).map(bind));
      }
      if (condition.startsWith('job:') && !readJSON(pathFor(condition.slice(4), 'job.json'))) throw new Error('找不到等待目标；请使用 fleet bg 返回的 job:<id>。');
      if (condition === 'review') {
        if (!readJSON(pathFor(id, 'json')) && !readPidRecord(id)) throw new Error('找不到当前作业，review 需要有效 --run <runId>。');
        if (reviewRequestId === undefined) reviewRequestId = reviewAsk(id)?.id || null;
      }
      if (!condition.startsWith('run:')) return condition;
      const name = condition.slice(4), seen = new Map();
      // 完整 runId 直接命中状态文件时不扫全量记录（总管自动挂起可能一次等十几个子单）。
      if (/^[\w.-]+$/.test(name) && readJSON(pathFor(name, 'json'))?.runId === name) return condition;
      for (const r of [...listAllPidRecords(), ...records()]) if (r.runId) seen.set(r.runId, r);
      const all = [...seen.values()], exact = all.find(r => r.runId === name);
      const candidates = all.filter(r => r.name === name || r.name?.match(new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-[0-9]+$')))
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const match = exact || candidates[0];
      if (!match) throw new Error(`找不到 run:${name}；请用 fleet status 查看真实作业名或完整 runId。`);
      return `run:${match.runId}`;
    };
    const bound = bind(entry.until);
    if (bound !== entry.until) entry = { ...entry, until: bound, requestedUntil: entry.until };
    if (!entry.say?.trim()) throw new Error('park 需要 --say，说明醒来做什么。');
  } else if (entry.type === 'plan') {
    if (!entry.text?.trim()) throw new Error('plan 需要阶段范围和完成条件。');
    if (!parsePlanStages(entry.text).length) {
      throw new Error('plan 未解析到有效阶段行（标题行、空行和说明行不算阶段）；请用「1. …」「- …」或「阶段 1：…」逐行列出各阶段范围和完成条件。');
    }
  } else if (entry.type === 'handoff') {
    if (!entry.next?.trim() || !entry.text?.trim() || Buffer.byteLength(entry.text + entry.next) > 2048) throw new Error('handoff 需要 --next 和五项交接正文（≤2KB）。');
  } else if (entry.type === 'blocked') {
    if (!['auth', 'input', 'access'].includes(entry.need) || !entry.what?.trim() || !entry.tried?.trim() || !entry.who?.trim())
      throw new Error('blocked 需要 --need auth|input|access --what --tried --who。');
  } else throw new Error('无效 yield 类型。');
  const previous = readYield(id);
  // A plan is informational; retain it when the same turn requests a park.
  const pendingPlan = previous?.type === 'plan' && !previous.resolvedAt && entry.type === 'park' ? previous : null;
  if (previous && !previous.resolvedAt && !pendingPlan) throw new Error('已有未处理的 yield。');
  const sameWait = previous?.type === 'park' && previous.until === entry.until;
  const at = Date.now();
  const timeoutMs = entry.type === 'park' ? duration(entry.timeout) : undefined;
  const rec = { ...entry, ...(reviewRequestId !== undefined ? {reviewRequestId} : {}), ...(pendingPlan ? { pendingPlan: pendingPlan.text } : {}), ...(entry.type === 'park' ? { owner: entry.owner || '本单' } : {}),
    sourceId: sameWait ? previous.sourceId : undefined, at,
    timeoutMs, deadlineAt: timeoutMs === undefined ? undefined : at + timeoutMs,
    timeouts: sameWait ? previous.timeouts || 0 : 0 };
  save(pathFor(id, 'yield'), rec);
  saveWaitReceipt(id, rec, null);
  appendFileSync(pathFor(id, 'log'), fleetEvent(entry.type) + '\n');
  return rec;
}
// Old parked workers have no deadlineAt; preserve their original observation window.
export function parkDeadline(entry) {
  return Number.isFinite(entry.deadlineAt) ? entry.deadlineAt : entry.at + entry.timeoutMs;
}
// A quiet observation window is expected for queued external work. Extend only
// conditions whose probe distinguishes a missing target from a pending target.
export function renewObjectiveWait(entry, now = Date.now()) {
  if (now < parkDeadline(entry)) return false;
  const objective = condition => {
    if (/^(all|any):/.test(condition))
      return JSON.parse(condition.slice(4)).every(objective);
    return /^(job|deploy|gh-pr):/.test(condition) ||
      (condition.startsWith('gh-run:') && exactActions.test(condition.slice(7)));
  };
  if (!objective(entry.until)) return false;
  entry.deadlineAt = now + entry.timeoutMs;
  return true;
}
export function sayWakeStatus(condition) {
  if (condition === 'reply') return 'done';
  if (condition?.startsWith('any:')) {
    const branches = JSON.parse(condition.slice(4));
    if (branches.some(branch => sayWakeStatus(branch) === 'done')) return 'done';
  }
  return 'interrupted';
}
export function parkTimeoutResult(entry) {
  return { status: 'timeout', ...(entry.until === 'reply' ? { reason: 'reply-not-received', text: '观察窗已届满且未收到回复；核对真实依赖，不视为授权或验收通过。' } : {}) };
}
// Keep the last exact wait for handoff even after .yield is overwritten by
// another stage/park. Never serialize shell probe commands or credentials here.
export function waitReceipt(entry, result = null) {
  if (entry?.type !== 'park') return null;
  const condition = entry.until;
  if (!(typeof condition === 'string' && (/^job:[\w.-]+$/.test(condition) ||
      (condition.startsWith('gh-run:') && exactActions.test(condition.slice(7))) || condition === 'reply'))) return null;
  return { condition, deadlineAt: parkDeadline(entry), sourceId: entry.sourceId ?? null,
    status: result?.reason === 'say' && condition !== 'reply' ? 'interrupted' : result?.status ?? 'pending',
    ...(result?.reason ? { reason: result.reason } : {}), ...(result?.sha ? { sha:result.sha } : {}) };
}
export function readWaitReceipt(id) { return readJSON(pathFor(validId(id), 'wait-receipt.json')); }
function saveWaitReceipt(id, entry, result) {
  const receipt = waitReceipt(entry, result);
  if (receipt) save(pathFor(id, 'wait-receipt.json'), { ...receipt, sourceId: receipt.sourceId || id });
}
export function resolveYield(id, entry, result) {
  saveWaitReceipt(id, entry, result);
  save(pathFor(id, 'yield'), { ...entry, resolvedAt: Date.now(), result,
    timeouts: (entry.timeouts || 0) + (result.status === 'timeout' ? 1 : 0) });
}
export function watchRequest(action, data) {
  const store = fileURLToPath(new URL('./watch-store.py', import.meta.url));
  const limit = Number(process.env.FLEET_WATCH_TIMEOUT_SECONDS ?? '95');
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('FLEET_WATCH_TIMEOUT_SECONDS must be positive');
  const result = spawnSync('python3', [store, '--request'], {
    input: JSON.stringify([action, data]), encoding: 'utf8', timeout: Math.min((limit + 5) * 1000, 2147483647), killSignal: 'SIGTERM',
  });
  if (result.error) throw result.error;
  if (result.status === 124 || result.signal) throw new Error('Mini 信箱查询超时或被取消（FLEET_WATCH_TIMEOUT_SECONDS）');
  let reply;
  try { reply = JSON.parse(result.stdout); }
  catch { throw new Error('Mini 信箱未返回有效结果'); }
  if (result.status !== 0) throw new Error(reply.error || 'Mini 信箱写入失败');
  return reply;
}

export function dispatchSession() {
  return process.env.FLEET_DISPATCH_SESSION || process.env.CODEX_THREAD_ID || null;
}

export function watchBinding(rec) {
  const metadata = rec.briefPath && readJSON(rec.briefPath.replace(/\.md$/, '.json'));
  return {
    seat: rec.watchSeat || (process.env.FLEET_LINE ? undefined : process.env.FLEET_SEAT) || metadata?.watch_seat || undefined,
    line: rec.watchLine || rec.dispatchSession || process.env.FLEET_LINE || metadata?.dispatch_session || dispatchSession(),
    cwd: rec.cwd || process.cwd(),
    parent: rec.parentRunId || process.env.FLEET_PARENT_RUN_ID || undefined,
    repo: metadata?.object?.repo,
  };
}

export function ask(id, { kind = 'help', text, wait = false, timeout, review } = {}) {
  validId(id);
  if (!['help', 'shared', 'decision', 'review', 'resource', 'challenge'].includes(kind) || !text?.trim()) throw new Error('ask 需要 --kind help|shared|decision|challenge 和问题。');
  const rec = { type: 'ask', id: randomUUID(), runId: id, kind, text: redactEvidence(text), ...(review ? { review: { repo: redactEvidence(review.repo), ranges: review.ranges.map(redactEvidence), focus: redactEvidence(review.focus) } } : {}), at: new Date().toISOString() };
  // Install the reply wait before publishing the question so a fast say cannot race it.
  const park = wait && writeYield(id, { type: 'park', until: 'reply', timeout: timeout || '30m', say: `答复后继续：${text}` });
  const state = readJSON(pathFor(id, 'json')) || readJSON(pathFor(id, 'queue.json')) || {};
  const binding = watchBinding(state);
  try {
    watchRequest('ask', { ...rec, text: redactEvidence(text), binding });
  } catch (error) {
    if (park) resolveYield(id, park, { status: 'ask-failed' });
    throw error;
  }
  mkdirSync(runsDir(), { recursive: true });
  appendFileSync(pathFor(id, 'asks'), JSON.stringify(rec) + '\n', { mode: 0o600 });
  // 父单已结束并被新棒接管时，求助投给新棒。
  const parent = binding.parent && resolveSuccessor(validId(binding.parent));
  if (parent) appendInbox(validId(parent), rec);
  appendFileSync(pathFor(id, 'log'), fleetEvent('ask') + '\n');
  return rec;
}
export async function localCondition(condition, { id, entry, cwd, replies = [], signal }) {
  if (signal?.aborted) return null;
  if (condition === 'review') {
    const maker = readJSON(pathFor(id, 'json')) || readPidRecord(id);
    if (!entry.reviewRequestId) return null;
    const request = reviewAsk(id, entry.reviewRequestId);
    if (!request) return null;
    const associated = linkedReview(request, maker);
    if (associated && !['running','queued','parked','waiting'].includes(associated.status)) return { status: associated.status === 'done' ? 'done' : 'failed', runId: associated.runId, reportPath: associated.reportPath || associated.resultPath };
    if (associated) return null;
    return null;
  }
  if (condition === 'reply') return replies.length ? { status: 'done', text: replies.join('\n\n') } : null;
  const index = condition.indexOf(':'), kind = condition.slice(0, index), value = condition.slice(index + 1);
  if (kind === 'all' || kind === 'any') {
    const results = await Promise.all(JSON.parse(value).map(c => localCondition(c, { id, entry, cwd, replies, signal })));
    if (kind === 'any') {
      if (results.some(r => r?.status === 'done')) return { status: 'done', results };
      return results.find(r => r && r.status !== 'done') || null;
    }
    const failed = results.find(r => r && r.status !== 'done');
    if (failed) return failed;
    return results.every(Boolean) ? { status: 'done', results } : null;
  }
  if (kind === 'file') return existsSync(resolve(cwd, value)) ? { status: 'done', path: value } : null;
  if (kind === 'after' || kind === 'at') return Date.now() >= (kind === 'after' ? entry.at + duration(value) : Date.parse(value)) ? { status: 'done' } : null;
  if (kind === 'run' || kind === 'compat-run' || kind === 'job') {
    const exact = kind !== 'job' ? readJSON(pathFor(value, 'json')) || readPidRecord(value) : null;
    const matches = kind !== 'job' && !exact ? records().filter(r => r.runId === value || r.name === value || r.runId.startsWith(value)) : [];
    if (matches.length > 1) return { status: 'failed', text: `run:${value} 匹配不唯一，请指定完整 runId。` };
    const rec = exact || matches[0] || readJSON(pathFor(value, kind === 'job' ? 'job.json' : 'json')) || (kind !== 'job' ? readPidRecord(value) : null);
    if (!rec) return kind !== 'job' ? null : { status: 'failed', text: `找不到本地 job:${value}` };
    if (['running', 'queued', 'parked', 'waiting'].includes(rec.status) || (!rec.status && !rec.finished)) return null;
    return { status: rec.status === 'done' || (!rec.status && rec.verdict === 'ok') ? 'done' : 'failed', logPath: rec.logPath, resultPath: rec.resultPath, reportPath: rec.reportPath };
  }
  const wake = readJSON(pathFor(id, 'wake.json'));
  const actions = kind === 'gh-run' && value.match(exactActions);
  if (wake?.condition === condition && ['done', 'failed'].includes(wake.status) &&
      wake.at >= entry.at && !actions) return wake;
  const probeKey = () => `probe-${createHash('sha256').update(condition).digest('hex')}`;
  if (kind === 'deploy') {
    const path = pathFor(id, probeKey() + '.json');
    const at = Date.now();
    if (at - (readJSON(path)?.at ?? 0) < 120_000) return null;
    save(path, { at });
    try {
      return await observeDeployment(deploymentSpec(value), async (cmd, args) => {
        const { stdout } = await promisify(execFile)(cmd, args, { cwd, timeout: 30_000, signal });
        return JSON.parse(stdout);
      });
    } catch (error) {
      if (/NotFound|returned error: 404/.test(error.stderr || '')) return { status:'failed', reason:'deploy-target-unavailable' };
      return null;
    }
  }
  if (kind === 'gh-pr' && prCondition.test(value)) {
    const path = pathFor(id, probeKey() + '.json');
    const previous = readJSON(path);
    const at = Date.now();
    if (previous?.start === entry.at && at - previous.at < 120_000) return null;
    const state = { start: entry.at, at, head: previous?.start === entry.at ? previous.head : value.match(prCondition)[3] };
    save(path, state);
    const gh = async args => {
      try {
        const { stdout } = await promisify(execFile)('gh', args, { cwd, timeout: 30_000, signal });
        const data = JSON.parse(stdout);
        if (data.headRefOid && !state.head) { state.head = data.headRefOid; save(path, state); }
        return data;
      } catch (error) {
        if ([1, 8].includes(error.code) && error.stdout?.trim().startsWith('[')) return JSON.parse(error.stdout);
        throw error;
      }
    };
    try {
      const result = await observePr(value.match(prCondition), state.head, gh, (repo, branch, sha) => {
        const receipt = pushReceipt(id, repo, branch, sha);
        if (existsSync(receipt)) return true;
        const prefix = receipt.slice(runsDir().length + 1) + '.';
        return readdirSync(runsDir()).some(name => name.startsWith(prefix) && name.endsWith('.pending')) ? 'pending' : false;
      });
      if (result.status) return result;
      save(path, { ...state, head: result.head });
    } catch (error) {
      if (/HTTP 404|Could not resolve to a PullRequest/.test(error.stderr || ''))
        return { status: 'failed', reason: 'pr-unavailable' };
    }
    return null;
  }
  if (actions) {
    const [, repo, number, sha] = actions;
    const probe = pathFor(id, probeKey() + '.json');
    const stored = readJSON(probe);
    const previous = stored?.start === entry.at ? stored : null;
    if (previous?.terminal) return previous.terminal;
    const at = Date.now();
    if (previous && at - previous.at < 120_000) return null;
    const target = previous?.target || { number, sha };
    const snapshot = { ...previous, start: entry.at, at, target };
    save(probe, snapshot);
    const api = async path => {
      const { stdout } = await promisify(execFile)('python3', [fileURLToPath(new URL('./gh-probe.py', import.meta.url)), runsDir(), `repos/${repo}/${path}`], { cwd, timeout: 30_000, signal });
      return JSON.parse(stdout);
    };
    try {
      const run = await api(`actions/runs/${target.number}`);
      if (run.head_sha?.toLowerCase() !== target.sha.toLowerCase())
        return { status: 'failed', reason: 'run-sha-mismatch', sha: run.head_sha };
      const result = actionsTerminal({ ...run, headSha: run.head_sha }, target.sha);
      if (!result) return null;
      if (run.conclusion === 'cancelled' && run.event === 'pull_request' && run.pull_requests?.length === 1) {
        const pr = await api(`pulls/${run.pull_requests[0].number}`);
        if (pr.state === 'open') {
          const list = await api(`actions/workflows/${run.workflow_id}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`);
          const next = replacementRun(run, pr, list.workflow_runs);
          if (next) {
            save(probe, { start: entry.at, at, target: { number: next.id, sha: next.head_sha } });
            return null;
          }
          // Allow one observation window for asynchronous workflow registration.
          if (!previous?.cancelSeen) {
            save(probe, { ...snapshot, cancelSeen: true });
            return null;
          }
        }
      }
      const terminal = { ...result, runId: target.number, originalSha: sha };
      save(probe, { ...snapshot, terminal });
      return terminal;
    } catch (error) {
      if (signal?.aborted) return null;
      if (/HTTP 404\b/.test(error.stderr || ''))
        return { status: 'failed', reason: 'run-unavailable', text: 'GitHub 返回 404，运行已删除或不可见。' };
      if (!error.code && !error.killed && !(error instanceof SyntaxError)) throw error;
      return null;
    }
  }
  if (kind === 'cmd') {
    // The runner polls at 250ms, but command probes never run more than once per two minutes.
    const key = probeKey(), path = pathFor(id, key + '.json');
    const previous = readJSON(path);
    if (previous && Date.now() - previous.at < 120000) return null;
    save(path, { at: Date.now() });
    const logPath = pathFor(id, key + '.log');
    try {
      const output = await promisify(execFile)('/bin/sh', ['-c', value], { cwd, timeout: 30000, signal });
      writeFileSync(logPath, redactEvidence(output.stdout + output.stderr), { mode: 0o600 });
      return { status: 'done', logPath };
    } catch (error) {
      if (signal?.aborted) return null;
      writeFileSync(logPath, redactEvidence((error.stdout || '') + (error.stderr || '')), { mode: 0o600 });
      return { status: 'failed', text: `cmd 退出 ${error.code}`, logPath };
    }
  }
  if (kind === 'land') {
    // Registration, not park time, owns the result: a batch may finish before park.
    const registration = readJSON(pathFor(id, 'land.json'))?.[condition];
    return registration?.result || null;
  }
  return null;
}
export function startBackground(command, cwd = process.cwd()) {
  if (!command.length) throw new Error('用法: fleet bg -- <命令> [参数]');
  mkdirSync(runsDir(), { recursive: true });
  const id = `job-${randomUUID()}`, logPath = pathFor(id, 'job.log');
  save(pathFor(id, 'job.json'), { status: 'running', logPath, startedAt: Date.now() });
  const fd = openSync(logPath, 'a', 0o600);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--job', id, cwd, ...command], { detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd); child.unref();
  child.on('error', error => save(pathFor(id, 'job.json'), { status: 'failed', logPath, error: error.message }));
  return { jobId: id, until: `job:${id}`, logPath };
}
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--job') {
  const [, , , id, cwd, ...command] = process.argv;
  const previous = readJSON(pathFor(id, 'job.json'));
  const child = spawn(command[0], command.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => process.stdout.write(redactEvidence(chunk.toString())));
  child.stderr.on('data', chunk => process.stderr.write(redactEvidence(chunk.toString())));
  const result = await new Promise(resolve => {
    child.once('error', error => resolve({ error: error.message }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  save(pathFor(id, 'job.json'), { ...previous, ...result, status: result.code === 0 ? 'done' : 'failed', finishedAt: Date.now() });
}

const PLAN_HEADING_RE = /^#{1,6}(?:\s|$)/;
const PLAN_DECORATION_RE = /^(?:(?:[-*_]\s*){3,}|={3,}|`{3,}|~{3,}|>|\|?(?:\s*:?-{3,}:?\s*\|)+\s*)$/;
const PLAN_TABLE_HEADER_RE = /^\|?\s*(?:阶段|编号|序号|stage|phase|step|#)\s*\|/i;
const PLAN_META_PREFIX_RE = /^(?:说明|备注|附注|注|注意|注意事项|背景|总?目标|原则|约束|规则|硬?边界|前提|假设|风险|提示|范围说明|交付说明|计划说明|阶段说明|适用范围|通用约束|通用规则|执行约束|执行原则|各阶段|每阶段|以下为|本单(?:共|分|计划|预计)|计划如下|阶段如下|阶段计划|执行计划|note|notes|background|goal|overview|summary|constraints?|rules?)(?:[：:，,\s]|$)/i;
const PLAN_STAGE_PREFIX_RE = /^(?:[-*+]\s+(?:\[[ xX]\]\s+)?)?(?:\*\*|__)?(?:阶段\s*(?:(?:\d+|[一二三四五六七八九十]+)(?:\*\*|__)?\s*[：:｜|.\-、\s]|[：:｜|])|第\s*(?:\d+|[一二三四五六七八九十]+)\s*阶段(?:\*\*|__)?\s*[：:｜|.\-、\s]|(?:stage|phase|step)\s*\d+(?:\*\*|__)?\s*[:：｜|.\-、\s]|[PS]\d+(?:\*\*|__)?\s*[:：｜|.\-、])\s*(?:\*\*|__)?\s*\S/i;
const PLAN_ORDERED_ITEM_RE = /^(?:\*\*|__)?(?:\d+[.、)）]\s*|[（(]\d+[）)]\s*|\d{1,2}\s+|[A-Z][.、)）]\s+)(?:\[[ xX]\]\s+)?\S/;
const PLAN_BULLET_ITEM_RE = /^[-*+]\s+(?:\[[ xX]\]\s+)?\S/;

function stripPlanDecorators(line) {
  return String(line ?? '')
    .trim()
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)/, '$1')
    .trim();
}

export function isIgnoredPlanLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return true;
  if (PLAN_HEADING_RE.test(trimmed)) return true;
  if (PLAN_DECORATION_RE.test(trimmed)) return true;
  if (PLAN_TABLE_HEADER_RE.test(trimmed)) return true;
  if (/[：:]$/.test(trimmed)) return true;
  const core = stripPlanDecorators(trimmed);
  if (!core) return true;
  return PLAN_META_PREFIX_RE.test(core);
}

function selectPlanStageEntries(rawLines) {
  const tier1 = [];
  const tier2 = [];
  const plain = [];
  for (let index = 0; index < rawLines.length; index++) {
    const raw = String(rawLines[index] ?? '');
    const trimmed = raw.trim();
    if (!trimmed || isIgnoredPlanLine(trimmed)) continue;
    const indent = raw.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const cells = trimmed.slice(1, -1).split('|').map(c => c.trim()).filter(Boolean);
      if (cells.length >= 2 && /^(?:阶段\s*(?:\d+|[一二三四五六七八九十]+)|\d+|(?:stage|phase|step)\s*\d+|[PS]\d+|[A-Z])$/i.test(cells[0])) {
        tier1.push({ index, text: cells.join('：') });
      }
      continue;
    }
    if (indent < 2 && (PLAN_STAGE_PREFIX_RE.test(trimmed) || PLAN_ORDERED_ITEM_RE.test(trimmed))) {
      tier1.push({ index, text: trimmed });
    } else if (indent < 2 && PLAN_BULLET_ITEM_RE.test(trimmed)) {
      tier2.push({ index, text: trimmed });
    } else if (indent === 0) {
      plain.push({ index, text: trimmed });
    }
  }
  if (tier1.length) return tier1;
  if (tier2.length) return tier2;
  return plain;
}

/** 解析阶段计划：忽略标题行、空行、分隔线与说明行，仅提取计划约定的阶段行。 */
export function parsePlanStages(text) {
  return selectPlanStageEntries(String(text ?? '').split(/\r?\n/)).map(entry => entry.text);
}

/** 清理历史 stages.json 里混入的标题行、空行与说明行，并按比例保持阶段指针。 */
export function normalizeStageState(state) {
  if (!state || !Array.isArray(state.stages)) return state;
  const raw = state.stages;
  const oldStage = Number.isInteger(state.stage) && state.stage >= 0 ? state.stage : 0;
  const selected = selectPlanStageEntries(raw);
  const kept = selected.map(entry => entry.text);
  const adjustedStage = selected.filter(entry => entry.index < oldStage).length;
  return { ...state, stages: kept, stage: Math.min(adjustedStage, kept.length) };
}

// The original brief and ordered revisions are retained verbatim, never summarized.
export function stageState(id, anchor) {
  const existing = readJSON(pathFor(validId(id), 'stages.json'));
  const state = existing
    ? normalizeStageState(existing)
    : { anchor, stages: (anchor.match(/^阶段[:：].+$/gm) || []).filter(line => !isIgnoredPlanLine(line)), baton: 1, stage: 0 };
  save(pathFor(id, 'stages.json'), state);
  return state;
}
export function saveStages(id, state) { save(pathFor(validId(id), 'stages.json'), state); }
export async function alignStage(state, text, kind, judge, { details = false } = {}) {
  try {
    const result = await judge(JSON.parse(redactEvidence({
      state: { anchor: state.anchor, stage: state.stages[state.stage], text, kind },
      questions: { aligned: { type: 'choice',
        instructions: '对照不变锚和本阶段条件。交接须含已完成及证据、决定及理由、未决与外部事项、坑与勿重做、下一步；复述须含目标、阶段边界、不做什么。偏离或缺项选 reject。',
        criteria: { pass: '完整且对齐', reject: '偏离或缺项' } },
        ...(details ? { completed: { type: 'choice',
          instructions: '仅依据交接中明确的完成证据核对当前阶段全部完成条件；阶段内换棒、仍有阶段内待办或证据不足选 reject。',
          criteria: { pass: '本阶段完成条件已由证据确认', reject: '本阶段未完成或未确认' } } } : {}) }
    })));
    const answer = result.answers?.aligned;
    const aligned = Boolean(result.ok && answer?.choice === 'pass' && answer.confidence >= 0.55);
    const completion = result.answers?.completed;
    return details ? { aligned, completed: Boolean(aligned && completion?.choice === 'pass' && completion.confidence >= 0.55) } : aligned;
  } catch { return details ? { aligned: false, completed: false } : false; }
}
