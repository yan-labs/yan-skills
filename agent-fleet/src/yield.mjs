// Durable local yield protocol. Remote watchers publish <runId>.wake.json.
import { readdirSync, appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { constants as osConstants, hostname } from 'node:os';
import { runsDir } from './progress.mjs';
import { appendInbox, consumeReply } from './inbox.mjs';
import { readPidRecord, patchPidRecord, listAllPidRecords, processCommand, signalProcessTree, collectDescendantPids, readPidPpidTable, isRecordedProcessAlive, sameCwd } from './pid.mjs';
import { readArchivedJson } from './runs-archive.mjs';
import { redactEvidence } from './brief.mjs';
import { fleetEvent } from './timeline.mjs';
import { records, reviewAsk, linkedReview } from './requests.mjs';
import { deploymentSpec, observeDeployment } from './deploy-wait.mjs';
import { observePr, prCondition } from './pr-wait.mjs';
import { replacementRun } from './actions-relay.mjs';
import { githubProbe } from './github-probe.mjs';
import { resolveSuccessor, lineage, isLiveRecord } from './manager-guard.mjs';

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
function saveExclusive(path, value) {
  mkdirSync(runsDir(), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 });
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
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
  if (kind === 'gh-run' && !exactActions.test(value)) throw new Error('gh-run 格式：gh-run:https://github.com/组织/仓库/actions/runs/运行ID@40位完整提交SHA。');
}
// All new writers share a stable inode. The helper takes flock on the open file
// description, which remains held by this process until its descriptor closes.
function withYieldLock(id, fn) {
  mkdirSync(runsDir(), { recursive: true });
  const fd = openSync(pathFor(validId(id), 'yield.lock'), 'a+', 0o600);
  try {
    const lock = spawnSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],
      { stdio: ['ignore', 'ignore', 'pipe', fd], timeout: 10000 });
    if (lock.status !== 0 || lock.error) throw new Error('无法取得 yield 锁');
    return fn();
  } finally { closeSync(fd); }
}
// Closing and accepting a handoff must be mutually exclusive across processes.
export function closeYieldHandoff(id) {
  return withYieldLock(id, () => {
    const current = readYield(id);
    if (current?.type === 'handoff' && !current.resolvedAt) return false;
    patchPidRecord(id, { yieldHandoffClosed: true });
    return true;
  });
}
export function writeYield(id, entry) {
  return withYieldLock(id, () => writeYieldLocked(id, entry));
}
function writeYieldLocked(id, entry) {
  validId(id);
  let reviewRequestId;
  if (entry.type === 'park') {
    if (entry.askId && (entry.until !== 'reply' || !/^[\w-]+$/.test(entry.askId) ||
        !readFileSync(pathFor(id, 'asks'), 'utf8').split('\n').some(line => {
          try { return JSON.parse(line).id === entry.askId; } catch { return false; }
        }))) throw new Error('reply 的 --ask 必须是本任务的完整信号 ID。');
    validateCondition(entry.until);
    const bind = condition => {
      if (condition.startsWith('all:') || condition.startsWith('any:')) {
        const index = condition.indexOf(':');
        return condition.slice(0, index + 1) + JSON.stringify(JSON.parse(condition.slice(index + 1)).map(bind));
      }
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
  const supervisor = entry.type === 'handoff' ? readPidRecord(id) : null;
  if (supervisor?.yieldHandoffProtocol === 1 && (supervisor.finished || supervisor.yieldHandoffClosed))
    throw new Error('任务监督器已结束，不能向旧任务提交交接。');
  if (entry.type === 'handoff' && previous?.type === 'park' && previous.result?.status === 'resumed')
    throw new Error('等待已转移到接棒任务，不能向旧任务提交交接。');
  if (entry.type === 'handoff' && previous?.type === 'park' && previous.resolvedAt &&
      (previous.result?.status === 'stopped' || (previous.result?.status === 'timeout' && previous.timeouts >= 2 &&
        previous.auto !== 'manager' && !hasJobCondition(previous.until))))
    throw new Error('等待已停止或超时阻断，不能交接覆盖。');
  // A plan is informational; retain it when the same turn parks or hands off.
  const pendingPlan = previous?.type === 'plan' && !previous.resolvedAt && ['park', 'handoff'].includes(entry.type) ? previous : null;
  if (previous?.type === 'park' && !previous.resolvedAt && entry.type === 'handoff' &&
      supervisor?.yieldHandoffProtocol === 1 && !previous.pendingHandoff) {
    const combined = { ...previous, pendingHandoff: { ...entry, at: Date.now(), yieldId: randomUUID() } };
    save(pathFor(id, 'yield'), combined);
    appendFileSync(pathFor(id, 'log'), fleetEvent('handoff') + '\n');
    return combined;
  }
  if (previous && !previous.resolvedAt && !pendingPlan) throw new Error('已有未处理的 yield。');
  const sameWait = previous?.type === 'park' && previous.until === entry.until;
  const at = Date.now();
  // Default observation windows must cover explicitly scheduled timers.
  // An explicitly supplied timeout remains authoritative.
  const timerTarget = condition => {
    if (/^(all|any):/.test(condition)) {
      const targets = JSON.parse(condition.slice(4)).map(timerTarget).filter(Number.isFinite);
      return targets.length ? (condition.startsWith('all:') ? Math.max(...targets) : Math.min(...targets)) : NaN;
    }
    if (condition.startsWith('after:')) return at + duration(condition.slice(6));
    if (condition.startsWith('at:')) return Date.parse(condition.slice(3));
    return NaN;
  };
  const scheduled = entry.type === 'park' ? timerTarget(entry.until) : NaN;
  const timeoutMs = entry.type === 'park' ? Math.max(duration(entry.timeout),
    entry.timeout == null && Number.isFinite(scheduled) ? scheduled - at + 300000 : 0) : undefined;
  const rec = { ...entry, ...(entry.type === 'handoff' && previous?.type === 'park' && previous.resolvedAt ? { completedWait: previous } : {}), ...(entry.type === 'blocked' && previous?.pendingHandoff ? { pendingHandoff: previous.pendingHandoff } : {}), ...(reviewRequestId !== undefined ? {reviewRequestId} : {}), ...(pendingPlan ? { pendingPlan: pendingPlan.text } : {}), ...(entry.type === 'park' ? { owner: entry.owner || '本单' } : {}),
    sourceId: sameWait ? previous.sourceId : undefined, yieldId: randomUUID(), at,
    timeoutMs, deadlineAt: timeoutMs === undefined ? undefined : at + timeoutMs,
    timeouts: sameWait ? previous.timeouts || 0 : 0 };
  save(pathFor(id, 'yield'), rec);
  saveWaitReceipt(id, rec, null);
  appendFileSync(pathFor(id, 'log'), fleetEvent(entry.type) + '\n');
  return rec;
}
// File watchers are hints. Both runners and the stall check use this fallback.
export function parkInterval(until) {
  return /^(?:file|run|compat-run|job|all|any):/.test(until) || until === 'review' ? 5000 : 30000;
}
// One snapshot per run, independent of status/patrol reads and external API throttling.
export function recordParkCheck(id, entry, checkedAt) {
  save(pathFor(validId(id), 'park-check'), { start: entry.at, yieldId: entry.yieldId, checkedAt });
}
// Old parked workers have no deadlineAt; preserve their original observation window.
export function parkDeadline(entry) {
  return Number.isFinite(entry.deadlineAt) ? entry.deadlineAt : entry.at + entry.timeoutMs;
}
export function hasJobCondition(condition) {
  if (/^(all|any):/.test(condition)) return JSON.parse(condition.slice(4)).some(hasJobCondition);
  return condition.startsWith('job:');
}
// A quiet observation window is expected for queued external work. Extend only
// conditions whose probe distinguishes a missing target from a pending target.
export function renewObjectiveWait(entry, now = Date.now()) {
  if (now < parkDeadline(entry)) return false;
  const objective = condition => {
    if (/^(all|any):/.test(condition))
      return JSON.parse(condition.slice(4)).every(objective);
    return /^(deploy|gh-pr):/.test(condition) ||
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
  return { status: 'timeout', reason: 'timeout', text: '观察窗已超时；核对真实状态。', ...(entry.until === 'reply' ? { reason: 'reply-not-received', text: '观察窗已届满且未收到回复；核对真实依赖，不视为授权或验收通过。' } : {}) };
}
// Keep the last exact wait for handoff even after .yield is overwritten by
// another stage/park. Never serialize shell probe commands or credentials here.
function isExactReceiptCondition(condition) {
  if (typeof condition !== 'string') return false;
  if (/^job:[\w.-]+$/.test(condition) ||
      (condition.startsWith('gh-run:') && exactActions.test(condition.slice(7))) || condition === 'reply') return true;
  if (condition.startsWith('all:') || condition.startsWith('any:')) {
    try {
      const children = JSON.parse(condition.slice(4));
      return Array.isArray(children) && children.length > 0 && children.every(isExactReceiptCondition);
    } catch { return false; }
  }
  return false;
}
export function waitReceipt(entry, result = null) {
  if (entry?.type !== 'park') return null;
  const condition = entry.until;
  if (!isExactReceiptCondition(condition)) return null;
  const status = result?.reason === 'say'
    ? (sayWakeStatus(condition) === 'done' ? 'done' : 'interrupted')
    : result?.status ?? 'pending';
  return { condition, deadlineAt: parkDeadline(entry), sourceId: entry.sourceId ?? null,
    status,
    ...(result?.reason ? { reason: result.reason } : {}), ...(result?.sha ? { sha:result.sha } : {}) };
}
export function readWaitReceipt(id) { return readJSON(pathFor(validId(id), 'wait-receipt.json')); }
function saveWaitReceipt(id, entry, result) {
  const receipt = waitReceipt(entry, result);
  if (receipt) save(pathFor(id, 'wait-receipt.json'), { ...receipt, sourceId: receipt.sourceId || id });
}
export function resolveYield(id, entry, result) {
  return withYieldLock(id, () => {
    const current = readYield(id);
    const same = current && (entry.yieldId ? current.yieldId === entry.yieldId : current.type === entry.type && current.at === entry.at);
    if (!same || current.resolvedAt) return current; // Never resurrect a stale observation.
    saveWaitReceipt(id, current, result);
    const waitResolved = { ...current, resolvedAt: Date.now(), result,
      timeouts: (current.timeouts || 0) + (result.status === 'timeout' ? 1 : 0) };
    const promote = current.type === 'park' && current.pendingHandoff && result.status !== 'stopped' &&
      !(result.status === 'timeout' && current.timeouts >= 1 && current.auto !== 'manager' && !hasJobCondition(current.until));
    const next = promote ? { ...current.pendingHandoff, completedWait: waitResolved } : waitResolved;
    save(pathFor(id, 'yield'), next);
    if (current.until === 'reply' && result.status === 'done') {
      const ids = result.messageIds || [...String(result.text || '').matchAll(/fleet mailbox ack ([a-f0-9]{64})/g)].map(m => m[1]);
      for (const messageId of ids) consumeReply(messageId, id);
    }
    return next;
  });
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
export async function localCondition(condition, { id, entry, cwd, replies = [], signal, readOnly = false }) {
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
  if (condition === 'reply') {
    if (replies.length) return { status: 'done', text: replies.join('\n\n') };
    return null;
  }
  const index = condition.indexOf(':'), kind = condition.slice(0, index), value = condition.slice(index + 1);
  if (kind === 'all' || kind === 'any') {
    const results = await Promise.all(JSON.parse(value).map(c => localCondition(c, { id, entry, cwd, replies, signal, readOnly })));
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
  if (kind === 'job') return observeJob(value, {readOnly});
  if (kind === 'run' || kind === 'compat-run') {
    const exact = readJSON(pathFor(value, 'json')) || readPidRecord(value);
    const matches = !exact ? records().filter(r => r.runId === value || r.name === value || r.runId.startsWith(value)) : [];
    if (matches.length > 1) return { status: 'failed', text: `run:${value} 匹配不唯一，请指定完整 runId。` };
    const rec = exact || matches[0] || readJSON(pathFor(value, 'json')) || readPidRecord(value);
    if (!rec) return null;
    if (['running', 'queued', 'parked', 'waiting'].includes(rec.status) || (!rec.status && !rec.finished)) return null;
    return { status: rec.status === 'done' || (!rec.status && rec.verdict === 'ok') ? 'done' : 'failed', logPath: rec.logPath, resultPath: rec.resultPath, reportPath: rec.reportPath };
  }
  const wake = readJSON(pathFor(id, 'wake.json'));
  const actions = kind === 'gh-run' && value.match(exactActions);
  if (wake?.condition === condition && ['done', 'failed'].includes(wake.status) &&
      wake.at >= entry.at && !actions) return wake;
  if (readOnly) return null; // external conditions are observed by the runtime, not patrol readers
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
    // Leave room for the three bounded gh subprocesses within the two-minute
    // wake target, rather than spending the entire budget between probes.
    if (previous?.start === entry.at && at < (previous.retryAt || previous.at + 45_000)) return null;
    const state = { start: entry.at, at, head: previous?.start === entry.at ? previous.head : value.match(prCondition)[3] };
    save(path, state);
    let headProbe, checkProbe;
    const gh = async (args, verify) => {
      // Cache checks only for this head observation. A verification must follow
      // that check batch, including for a waiter arriving after a force-push.
      const scope = verify ? 'verify:' + checkProbe : args[1] === 'checks' ? 'head:' + headProbe : '';
      const { data, at: observedAt } = await githubProbe(args, { cwd, id, signal, scope });
      if (args[1] === 'checks') checkProbe = observedAt;
      if (args[1] === 'view' && !verify) headProbe = observedAt;
      if (data.headRefOid && !state.head) { state.head = data.headRefOid; save(path, state); }
      return data;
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
      if (error.retryAt) save(path, { ...state, retryAt: error.retryAt });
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
    if (previous && at < (previous.retryAt || previous.at + 120_000)) return null;
    const target = previous?.target || { number, sha };
    // A new park of a previously completed run can follow a manual rerun.
    const ignoreObservation = previous?.ignoreObservation ?? (stored?.terminal ? stored.observedAt : undefined);
    const snapshot = { ...previous, start: entry.at, at, target, ignoreObservation, retryAt: undefined };
    save(probe, snapshot);
    const api = (path, scope) => githubProbe(['api', `repos/${repo.toLowerCase()}/${path}`], { cwd, id, signal, scope });
    try {
      const { data: run, at: observedAt } = await api(`actions/runs/${target.number}`);
      if (observedAt === ignoreObservation) return null;
      if (run.head_sha?.toLowerCase() !== target.sha.toLowerCase())
        return { status: 'failed', reason: 'run-sha-mismatch', sha: run.head_sha };
      const result = actionsTerminal({ ...run, headSha: run.head_sha }, target.sha);
      if (!result) return null;
      if (run.conclusion === 'cancelled' && run.event === 'pull_request' && run.pull_requests?.length === 1) {
        const relay = `relay:${observedAt}`;
        const { data: pr } = await api(`pulls/${run.pull_requests[0].number}`, relay);
        if (pr.state === 'open') {
          const { data: list } = await api(`actions/workflows/${run.workflow_id}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`, relay);
          const next = replacementRun(run, pr, list.workflow_runs);
          if (next) {
            save(probe, { start: entry.at, at, target: { number: next.id, sha: next.head_sha } });
            return null;
          }
          // Allow one observation window for asynchronous workflow registration.
          if (!previous?.cancelSeen || previous.cancelSeen === observedAt) {
            save(probe, { ...snapshot, cancelSeen: observedAt });
            return null;
          }
        }
      }
      const terminal = { ...result, runId: target.number, originalSha: sha };
      save(probe, { ...snapshot, observedAt, terminal });
      return terminal;
    } catch (error) {
      if (signal?.aborted) return null;
      if (error.retryAt) save(probe, { ...snapshot, retryAt: error.retryAt });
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
const JOB_ACTIVE_STATUSES = new Set(['running', 'queued', 'parked', 'waiting', 'starting', 'pending']);
const JOB_SUCCESS_STATUSES = new Set(['done', 'completed', 'succeeded', 'ok']);
function statusOfJob(record) {
  const raw = typeof record?.status === 'string' ? record.status : typeof record?.state === 'string' ? record.state : '';
  return raw.trim().toLowerCase();
}
function hasJobTerminalMarker(record) {
  return Boolean(
    record?.finished === true ||
    record?.finishedAt != null ||
    record?.endedAt != null ||
    record?.code != null ||
    record?.exitCode != null ||
    record?.signal != null ||
    record?.error != null ||
    record?.exitReason != null,
  );
}
let cachedBootAt;
export function currentHost() {
  try {
    const host = hostname();
    return typeof host === 'string' && host.trim() ? host.trim() : null;
  } catch {
    return null;
  }
}
export function currentBootAt() {
  if (cachedBootAt !== undefined) return cachedBootAt;
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync('/proc/stat', 'utf8');
      const match = stat.match(/^btime\s+(\d+)\b/m);
      cachedBootAt = match ? Number(match[1]) : null;
      return cachedBootAt;
    }
    if (process.platform === 'darwin') {
      const cmd = existsSync('/usr/sbin/sysctl') ? '/usr/sbin/sysctl' : 'sysctl';
      const out = spawnSync(cmd, ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2000 }).stdout || '';
      const match = out.match(/\bsec\s*=\s*(\d+)/);
      cachedBootAt = match ? Number(match[1]) : null;
      return cachedBootAt;
    }
  } catch {}
  cachedBootAt = null;
  return cachedBootAt;
}
function isValidBootAt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
function isJobWrapperAlive(jobId, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const cmd = processCommand(pid, { fresh: true });
  if (cmd) return cmd.includes('--job') && cmd.includes(jobId);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
function deadWrapperReason(jobId, rec) {
  const host = currentHost();
  if (!host || typeof rec?.host !== 'string' || rec.host !== host) return null;
  const bootAt = currentBootAt();
  if (isValidBootAt(rec.bootAt) && isValidBootAt(bootAt) && Math.abs(rec.bootAt - bootAt) > 2) {
    return 'host-rebooted';
  }
  if (Number.isInteger(rec.pid) && rec.pid > 0 && !isJobWrapperAlive(jobId, rec.pid)) {
    return 'wrapper-exited';
  }
  return null;
}
export function finalizeJobRecord(previous, outcome = {}, now = Date.now()) {
  const rawCode = outcome.exitCode !== undefined ? outcome.exitCode : outcome.code;
  const exitCode = typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode : null;
  const signal = typeof outcome.signal === 'string' && outcome.signal ? outcome.signal : null;
  const error = typeof outcome.error === 'string' && outcome.error ? outcome.error : undefined;
  const status = outcome.status || (exitCode === 0 && !signal && !error ? 'done' : 'failed');
  let exitReason = typeof outcome.exitReason === 'string' && outcome.exitReason ? outcome.exitReason : undefined;
  if (exitCode === null && !exitReason) {
    exitReason = signal ? `signal:${signal}` : error ? 'spawn-error' : 'unknown-exit';
  }
  const timestamp = Number.isFinite(outcome.endedAt) ? outcome.endedAt
    : Number.isFinite(outcome.finishedAt) ? outcome.finishedAt : now;
  return {
    ...(previous && typeof previous === 'object' ? previous : {}),
    status,
    code: exitCode,
    exitCode,
    signal,
    finishedAt: timestamp,
    endedAt: timestamp,
    ...(error ? { error } : {}),
    ...(exitReason ? { exitReason } : {}),
  };
}
export function observeJob(jobId, {readOnly = false} = {}) {
  const jobPath = pathFor(validId(jobId), 'job.json');
  let rec;
  try {
    rec = readJSON(jobPath);
  } catch (error) {
    if (error instanceof SyntaxError) return { status: 'failed', reason: 'job-corrupt', text: `本地 job:${jobId} 状态文件损坏` };
    throw error;
  }
  if (!rec || typeof rec !== 'object') return { status: 'failed', reason: 'job-missing', text: `找不到本地 job:${jobId}` };
  let rawStatus = statusOfJob(rec);
  if (JOB_ACTIVE_STATUSES.has(rawStatus)) {
    const deadReason = deadWrapperReason(jobId, rec);
    if (deadReason) {
      let fresh;
      try { fresh = readJSON(jobPath); } catch (error) {
        if (error instanceof SyntaxError) return { status: 'failed', reason: 'job-corrupt', text: `本地 job:${jobId} 状态文件损坏` };
        throw error;
      }
      if (!fresh || typeof fresh !== 'object') return { status: 'failed', reason: 'job-missing', text: `找不到本地 job:${jobId}` };
      const freshStatus = statusOfJob(fresh);
      if (!JOB_ACTIVE_STATUSES.has(freshStatus) && (freshStatus || hasJobTerminalMarker(fresh))) {
        rec = fresh;
        rawStatus = freshStatus;
      } else {
        const confirmedReason =
          fresh.host === rec.host && fresh.bootAt === rec.bootAt && fresh.pid === rec.pid
            ? deadReason
            : deadWrapperReason(jobId, fresh);
        if (!confirmedReason) return null;
        rec = finalizeJobRecord(fresh, {
          status: 'failed',
          code: null,
          exitCode: null,
          signal: fresh.signal ?? null,
          exitReason: confirmedReason,
          error: fresh.error || (confirmedReason === 'host-rebooted'
            ? '宿主机已重启，后台作业包装进程已退出且未写终态'
            : '后台作业包装进程已退出且未写终态'),
        });
        if (!readOnly) save(jobPath, rec);
        rawStatus = statusOfJob(rec);
      }
    } else {
      return null;
    }
  } else if (!rawStatus && !hasJobTerminalMarker(rec)) {
    return null;
  }
  const exitCode = rec.exitCode ?? rec.code ?? null;
  const endedAt = rec.endedAt ?? rec.finishedAt ?? null;
  const succeeded = rawStatus ? JOB_SUCCESS_STATUSES.has(rawStatus) : (exitCode === 0 || rec.verdict === 'ok');
  const normalizedStatus = succeeded ? 'done' : 'failed';
  return {
    status: normalizedStatus,
    ...(rawStatus && rawStatus !== normalizedStatus ? { jobStatus: rawStatus } : {}),
    ...(rec.logPath !== undefined ? { logPath: rec.logPath } : {}),
    ...(exitCode !== null ? { exitCode } : {}),
    ...(endedAt !== null ? { endedAt } : {}),
    ...(rec.signal ? { signal: rec.signal } : {}),
    ...(rec.exitReason ? { exitReason: rec.exitReason } : {}),
    ...(rec.error ? { error: rec.error } : {}),
  };
}
const RUN_TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped', 'blocked', 'cancelled', 'canceled', 'timeout']);
const VALID_ID_RE = /^[\w.-]+$/;
const isValidRunOrJobId = id => typeof id === 'string' && VALID_ID_RE.test(id) && id !== '.' && id !== '..';

export function extractJobIdsFromCondition(condition) {
  if (typeof condition !== 'string' || !condition) return [];
  if (condition.startsWith('job:')) {
    const id = condition.slice(4);
    return isValidRunOrJobId(id) ? [id] : [];
  }
  if (condition.startsWith('all:') || condition.startsWith('any:')) {
    try {
      const children = JSON.parse(condition.slice(4));
      if (!Array.isArray(children)) return [];
      return [...new Set(children.flatMap(extractJobIdsFromCondition))];
    } catch {
      return [];
    }
  }
  return [];
}

function verifyJobWrapperCommand(jobId, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const cmd = processCommand(pid, { fresh: true });
  return Boolean(cmd && cmd.includes('--job') && cmd.includes(jobId));
}

function processPgid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).stdout || '';
    const pgid = Number(out.trim());
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

function isSameHostAndBoot(rec) {
  const host = currentHost();
  if (rec?.host && (!host || rec.host !== host)) return false;
  const bootAt = currentBootAt();
  if (isValidBootAt(rec?.bootAt) && isValidBootAt(bootAt) && Math.abs(rec.bootAt - bootAt) > 2) return false;
  return true;
}

function isJobChildVerifiedAlive(rec) {
  if (!Number.isInteger(rec?.childPid) || rec.childPid <= 0) return false;
  if (typeof rec.childCommand !== 'string' || !rec.childCommand) return false;
  try {
    process.kill(rec.childPid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const cmd = processCommand(rec.childPid, { fresh: true });
  return Boolean(cmd && cmd === rec.childCommand);
}

export function isJobProcessAlive(jobId, rec) {
  if (!rec || typeof rec !== 'object' || !isValidRunOrJobId(jobId)) return false;
  if (!isSameHostAndBoot(rec)) return false;
  if (Number.isInteger(rec.pid) && rec.pid > 0 && verifyJobWrapperCommand(jobId, rec.pid)) return true;
  if (isJobChildVerifiedAlive(rec)) return true;
  return false;
}

function readJsonQuiet(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function hasLiveSuccessorFast(runId, dir, filenames) {
  let cur = runId;
  const seen = new Set();
  while (isValidRunOrJobId(cur) && !seen.has(cur)) {
    seen.add(cur);
    const st = readJsonQuiet(join(dir, `${cur}.json`));
    if (!st) break;
    if (cur !== runId && isLiveRecord(st)) return true;
    cur = st.successorRunId;
  }
  const names = filenames ?? (() => { try { return readdirSync(dir); } catch { return []; } })();
  for (const name of names) {
    if (!name.endsWith('.adopted.json') || name.startsWith('.')) continue;
    const adopter = name.slice(0, -'.adopted.json'.length);
    if (!isValidRunOrJobId(adopter) || adopter === runId) continue;
    const st = readJsonQuiet(join(dir, `${adopter}.json`));
    if (st && isLiveRecord(st) && lineage(adopter).includes(runId)) return true;
  }
  return false;
}

export function parentRunTerminalState(runId, { includeArchive = true, filenames } = {}) {
  if (!isValidRunOrJobId(runId)) return null;
  const dir = runsDir();
  const state = readJsonQuiet(join(dir, `${runId}.json`)) || (includeArchive ? readArchivedJson(`${runId}.json`, dir) : null);
  if (state?.detach || typeof state?.status === 'string') {
    if (hasLiveSuccessorFast(runId, dir, filenames)) return null;
    if (RUN_TERMINAL_STATUSES.has(state.status)) {
      return {
        runId,
        name: state.name || null,
        status: state.status,
        finishedAt: state.finishedAt || null,
        cwd: state.cwd || null,
      };
    }
    if (state.status === 'running' && state.pid &&
        !isRecordedProcessAlive(state.pid, state.command) &&
        !(state.childPid && isRecordedProcessAlive(state.childPid, state.childCommand))) {
      return {
        runId,
        name: state.name || null,
        status: 'dead',
        finishedAt: state.heartbeatAt || null,
        cwd: state.cwd || null,
        dead: true,
      };
    }
    return null;
  }
  const queue = readJsonQuiet(join(dir, `${runId}.queue.json`));
  if (queue && typeof queue.state === 'string') {
    if (RUN_TERMINAL_STATUSES.has(queue.state)) {
      return {
        runId,
        name: queue.name || null,
        status: queue.state,
        finishedAt: Number.isFinite(queue.finishedAt) ? new Date(queue.finishedAt).toISOString() : null,
        cwd: queue.cwd || null,
      };
    }
    if (queue.pid && !isRecordedProcessAlive(queue.pid, queue.command)) {
      return {
        runId,
        name: queue.name || null,
        status: 'dead',
        finishedAt: null,
        cwd: queue.cwd || null,
        dead: true,
      };
    }
    return null;
  }
  const pidRec = readPidRecord(runId, { includeArchive });
  if (pidRec) {
    if (pidRec.finished === true) {
      const status = pidRec.verdict === 'ok' ? 'done' : pidRec.verdict === 'stopped' ? 'stopped' : 'failed';
      return {
        runId,
        name: pidRec.name || null,
        status,
        finishedAt: pidRec.finishedAt || null,
        cwd: pidRec.cwd || null,
      };
    }
    if (pidRec.pid && !isRecordedProcessAlive(pidRec.pid, pidRec.command)) {
      return {
        runId,
        name: pidRec.name || null,
        status: 'dead',
        finishedAt: pidRec.heartbeatAt || null,
        cwd: pidRec.cwd || null,
        dead: true,
      };
    }
    return null;
  }
  return null;
}

function extractRunJobRefs(runId) {
  const ids = new Set();
  const dir = runsDir();
  const y = readJsonQuiet(join(dir, `${runId}.yield`));
  if (y?.until) for (const jid of extractJobIdsFromCondition(y.until)) ids.add(jid);
  const receipt = readJsonQuiet(join(dir, `${runId}.wait-receipt.json`));
  if (receipt?.condition) for (const jid of extractJobIdsFromCondition(receipt.condition)) ids.add(jid);
  return ids;
}

function scanActiveJobWaiters(dir, filenames) {
  const waiters = new Map(); // jobId -> Set<runId>
  for (const name of filenames) {
    if (!name.endsWith('.yield') || name.startsWith('.')) continue;
    const runId = name.slice(0, -'.yield'.length);
    if (!isValidRunOrJobId(runId)) continue;
    const y = readJsonQuiet(join(dir, name));
    if (y?.type !== 'park' || y.resolvedAt || typeof y.until !== 'string' || !y.until.includes('job:')) continue;
    if (parentRunTerminalState(runId, { includeArchive: false, filenames })) continue;
    for (const jid of extractJobIdsFromCondition(y.until)) {
      if (!waiters.has(jid)) waiters.set(jid, new Set());
      waiters.get(jid).add(runId);
    }
  }
  return waiters;
}

function scanLegacyJobParents(dir, filenames) {
  const parents = new Map(); // jobId -> { runId, at }
  const recordRef = (jobId, runId, at) => {
    const prev = parents.get(jobId);
    if (!prev || at >= prev.at) parents.set(jobId, { runId, at });
  };
  for (const name of filenames) {
    if (name.startsWith('.')) continue;
    if (name.endsWith('.yield')) {
      const runId = name.slice(0, -'.yield'.length);
      if (!isValidRunOrJobId(runId)) continue;
      const y = readJsonQuiet(join(dir, name));
      if (!y?.until || !String(y.until).includes('job:')) continue;
      const at = Number.isFinite(y.at) ? y.at : 0;
      for (const jid of extractJobIdsFromCondition(y.until)) recordRef(jid, runId, at);
    } else if (name.endsWith('.wait-receipt.json')) {
      const runId = name.slice(0, -'.wait-receipt.json'.length);
      if (!isValidRunOrJobId(runId)) continue;
      const receipt = readJsonQuiet(join(dir, name));
      if (!receipt?.condition || !String(receipt.condition).includes('job:')) continue;
      const at = Number.isFinite(receipt.deadlineAt) ? receipt.deadlineAt : 0;
      for (const jid of extractJobIdsFromCondition(receipt.condition)) recordRef(jid, runId, at);
    }
  }
  const out = new Map();
  for (const [jid, info] of parents) out.set(jid, info.runId);
  return out;
}

export function findJobsForRun(runId) {
  validId(runId);
  const dir = runsDir();
  if (!existsSync(dir)) return [];
  const referenced = extractRunJobRefs(runId);
  const matches = [];
  const seen = new Set();
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    if (!name.endsWith('.job.json') || name.startsWith('.')) continue;
    const jobId = name.slice(0, -'.job.json'.length);
    if (!isValidRunOrJobId(jobId) || seen.has(jobId)) continue;
    const jobPath = join(dir, name);
    const rec = readJsonQuiet(jobPath);
    if (!rec) continue;
    if (rec.parentRunId === runId || (!rec.parentRunId && referenced.has(jobId))) {
      seen.add(jobId);
      matches.push({ jobId, rec, jobPath });
    }
  }
  return matches;
}

export async function stopJob(jobId, { reason = 'parent-stopped', graceMs = 2000, sleepFn = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const id = validId(jobId);
  const jobPath = pathFor(id, 'job.json');
  const rec = readJsonQuiet(jobPath);
  if (!rec) return { jobId: id, signaled: false, exited: true, skipped: 'missing' };
  const host = currentHost();
  if (rec.host && (!host || rec.host !== host)) {
    return { jobId: id, signaled: false, exited: false, skipped: 'foreign-host' };
  }
  const bootAt = currentBootAt();
  if (isValidBootAt(rec.bootAt) && isValidBootAt(bootAt) && Math.abs(rec.bootAt - bootAt) > 2) {
    if (JOB_ACTIVE_STATUSES.has(statusOfJob(rec))) {
      save(jobPath, finalizeJobRecord(rec, { status: 'failed', code: null, exitCode: null, signal: null, exitReason: 'host-rebooted' }));
    }
    return { jobId: id, signaled: false, exited: true };
  }
  const wrapperPid = Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
  const wrapperVerified = Boolean(wrapperPid && verifyJobWrapperCommand(id, wrapperPid));
  const childPid = Number.isInteger(rec.childPid) && rec.childPid > 0 ? rec.childPid : null;
  const childVerified = Boolean(childPid && isJobChildVerifiedAlive(rec));
  if (!wrapperVerified && !childVerified) {
    if (JOB_ACTIVE_STATUSES.has(statusOfJob(rec))) {
      save(jobPath, finalizeJobRecord(rec, { status: 'stopped', code: null, exitCode: null, signal: null, exitReason: reason }));
    }
    return { jobId: id, signaled: false, exited: true };
  }
  const table = readPidPpidTable();
  const descPids = new Set();
  if (wrapperVerified) {
    for (const p of collectDescendantPids(wrapperPid, table)) descPids.add(p);
  }
  if (childVerified) {
    descPids.add(childPid);
    for (const p of collectDescendantPids(childPid, table)) descPids.add(p);
  }
  descPids.delete(process.pid);
  if (wrapperPid) descPids.delete(wrapperPid);
  const descendants = [...descPids].map(pid => ({ pid, command: processCommand(pid, { fresh: true }) })).filter(d => Boolean(d.command));
  const myPgid = processPgid(process.pid);
  const safePgid = wrapperVerified && wrapperPid !== process.pid && processPgid(wrapperPid) === wrapperPid && myPgid !== wrapperPid
    ? wrapperPid : null;

  // Send SIGTERM to wrapper first so a cooperative wrapper can cleanly tear down its child tree,
  // then also signal verified descendants in case the wrapper is from an older runtime or wedged.
  if (wrapperVerified && wrapperPid !== process.pid) {
    try { process.kill(wrapperPid, 'SIGTERM'); } catch {}
  }
  for (const { pid, command } of [...descendants].reverse()) {
    if (processCommand(pid, { fresh: true }) === command) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
  }
  if (safePgid && verifyJobWrapperCommand(id, wrapperPid)) {
    try { process.kill(-safePgid, 'SIGTERM'); } catch {}
  }

  const anyAlive = () => {
    if (wrapperPid && verifyJobWrapperCommand(id, wrapperPid)) return true;
    if (childPid && isJobChildVerifiedAlive(rec)) return true;
    for (const { pid, command } of descendants) {
      if (processCommand(pid, { fresh: true }) === command) return true;
    }
    return false;
  };

  const deadline = Date.now() + Math.max(0, Number(graceMs) || 0);
  while (Date.now() < deadline && anyAlive()) {
    await sleepFn(50);
  }

  let escalated = false;
  if (anyAlive()) {
    escalated = true;
    for (const { pid, command } of [...descendants].reverse()) {
      if (processCommand(pid, { fresh: true }) === command) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    if (childPid && isJobChildVerifiedAlive(rec)) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    const wrapperStillMatches = Boolean(wrapperPid && verifyJobWrapperCommand(id, wrapperPid));
    if (wrapperStillMatches && wrapperPid !== process.pid) {
      try { process.kill(wrapperPid, 'SIGKILL'); } catch {}
    }
    if (safePgid && (wrapperStillMatches || descendants.some(d => processCommand(d.pid, { fresh: true }) === d.command && processPgid(d.pid) === safePgid))) {
      try { process.kill(-safePgid, 'SIGKILL'); } catch {}
    }
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && anyAlive()) {
      await sleepFn(50);
    }
  }

  const exited = !anyAlive();
  const fresh = readJsonQuiet(jobPath) || rec;
  const freshStatus = statusOfJob(fresh);
  if (fresh.readyFd && freshStatus === 'done' && fresh.exitReason === 'ready-signal') {
    save(jobPath, { ...fresh, terminatedAt: Date.now(), stopReason: reason });
  } else if (JOB_ACTIVE_STATUSES.has(freshStatus) || ['wrapper-signal:SIGTERM', 'signal:SIGTERM', 'signal:SIGKILL'].includes(fresh.exitReason)) {
    save(jobPath, finalizeJobRecord(fresh, {
      status: 'stopped',
      code: null,
      exitCode: null,
      signal: escalated ? 'SIGKILL' : (fresh.signal || 'SIGTERM'),
      exitReason: reason,
    }));
  }
  return { jobId: id, signaled: true, escalated, exited };
}

export async function stopJobsForRun(runId, { reason = 'parent-stopped', graceMs = 2000, sleepFn } = {}) {
  const candidates = findJobsForRun(runId);
  if (!candidates.length) return [];
  const live = candidates.filter(c => isJobProcessAlive(c.jobId, c.rec));
  if (!live.length) return [];
  const dir = runsDir();
  let filenames = [];
  try { filenames = readdirSync(dir); } catch {}
  const waiters = scanActiveJobWaiters(dir, filenames);
  const toStop = live.filter(c => {
    const waitingRuns = waiters.get(c.jobId);
    if (!waitingRuns) return true;
    return ![...waitingRuns].some(other => other !== runId);
  });
  if (!toStop.length) return [];
  return Promise.all(toStop.map(c => stopJob(c.jobId, { reason, graceMs, ...(sleepFn ? { sleepFn } : {}) })));
}

export function listOrphanJobs({ cwd, includeArchive = true } = {}) {
  const dir = runsDir();
  if (!existsSync(dir)) return [];
  let filenames;
  try { filenames = readdirSync(dir); } catch { return []; }
  const liveJobs = [];
  for (const name of filenames) {
    if (!name.endsWith('.job.json') || name.startsWith('.')) continue;
    const jobId = name.slice(0, -'.job.json'.length);
    if (!isValidRunOrJobId(jobId)) continue;
    const rec = readJsonQuiet(join(dir, name));
    if (!rec || !isJobProcessAlive(jobId, rec)) continue;
    liveJobs.push({ jobId, rec });
  }
  if (!liveJobs.length) return [];
  const waiters = scanActiveJobWaiters(dir, filenames);
  const needsLegacy = liveJobs.some(j => !j.rec.parentRunId);
  const legacyParents = needsLegacy ? scanLegacyJobParents(dir, filenames) : new Map();
  const orphans = [];
  const now = Date.now();
  for (const { jobId, rec } of liveJobs) {
    const parentRunId = rec.parentRunId || legacyParents.get(jobId) || null;
    if (!parentRunId) continue;
    const parent = parentRunTerminalState(parentRunId, { includeArchive, filenames });
    if (!parent) continue;
    const waitingRuns = waiters.get(jobId);
    if (waitingRuns && waitingRuns.size > 0) continue;
    const effectiveCwd = rec.cwd || parent.cwd || null;
    if (cwd && !(effectiveCwd && sameCwd(effectiveCwd, cwd))) continue;
    orphans.push({
      jobId,
      pid: rec.pid ?? null,
      childPid: rec.childPid ?? null,
      status: statusOfJob(rec) || 'running',
      parentRunId,
      parentName: parent.name,
      parentStatus: parent.status,
      parentFinishedAt: parent.finishedAt,
      startedAt: rec.startedAt ?? null,
      ageMs: Number.isFinite(rec.startedAt) ? Math.max(0, now - rec.startedAt) : null,
      cwd: effectiveCwd,
      command: rec.command ? redactEvidence(rec.command) : null,
      logPath: rec.logPath ?? pathFor(jobId, 'job.log'),
      ownership: rec.parentRunId ? 'explicit' : 'yield-ref',
    });
  }
  orphans.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return orphans;
}

export async function reapOrphanJobs({ graceMs = 2000, sleepFn } = {}) {
  const orphans = listOrphanJobs();
  if (!orphans.length) return [];
  return Promise.all(orphans.map(o => stopJob(o.jobId, {
    reason: `orphan-parent-${o.parentStatus}`,
    graceMs,
    ...(sleepFn ? { sleepFn } : {}),
  })));
}

export function startBackground(command, cwd = process.cwd(), { readyFd = false, parentRunId } = {}) {
  if (!command.length) throw new Error('用法: fleet bg -- <命令> [参数]');
  mkdirSync(runsDir(), { recursive: true });
  const id = `job-${randomUUID()}`, logPath = pathFor(id, 'job.log'), jobPath = pathFor(id, 'job.json');
  const startedAt = Date.now();
  const host = currentHost();
  const bootAt = currentBootAt();
  let ownerRunId = null;
  if (parentRunId !== undefined) {
    ownerRunId = parentRunId ? validId(parentRunId) : null;
  } else {
    const envOwner = process.env.FLEET_SLOT_RUN_ID || process.env.FLEET_DETACHED_RUN_ID || null;
    if (isValidRunOrJobId(envOwner)) ownerRunId = envOwner;
  }
  const commandSummary = redactEvidence(command.join(' ').slice(0, 240));
  const fd = openSync(logPath, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), readyFd ? '--job-ready' : '--job', id, cwd, ...command], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, FLEET_JOB_PARENT_RUN_ID: ownerRunId || '', FLEET_JOB_COMMAND: commandSummary },
    });
  } finally {
    closeSync(fd);
  }
  const initial = {
    status: 'running',
    logPath,
    startedAt,
    cwd,
    command: commandSummary,
    ...(ownerRunId ? { parentRunId: ownerRunId } : {}),
    ...(readyFd ? { readyFd: true } : {}),
    ...(Number.isInteger(child.pid) && child.pid > 0 ? { pid: child.pid, pgid: child.pid } : {}),
    ...(host ? { host } : {}),
    ...(bootAt ? { bootAt } : {}),
  };
  saveExclusive(jobPath, initial);
  child.unref();
  child.on('error', error => {
    const current = readJSON(jobPath);
    if (!current || JOB_ACTIVE_STATUSES.has(statusOfJob(current))) {
      save(jobPath, finalizeJobRecord(current || initial, { error: error.message, exitReason: 'spawn-error' }));
    }
  });
  return { jobId: id, until: `job:${id}`, logPath, ...(ownerRunId ? { parentRunId: ownerRunId } : {}) };
}
if (process.argv[1] === fileURLToPath(import.meta.url) && ['--job', '--job-ready'].includes(process.argv[2])) {
  const readyFd = process.argv[2] === '--job-ready';
  const [, , , id, cwd, ...command] = process.argv;
  const jobPath = pathFor(id, 'job.json');
  const host = currentHost();
  const bootAt = currentBootAt();
  const envOwner = process.env.FLEET_JOB_PARENT_RUN_ID;
  const parentRunId = isValidRunOrJobId(envOwner) ? envOwner : undefined;
  const commandSummary = process.env.FLEET_JOB_COMMAND || redactEvidence(command.join(' ').slice(0, 240));
  const base = {
    ...(readJSON(jobPath) || { logPath: pathFor(id, 'job.log'), startedAt: Date.now() }),
    status: 'running',
    pid: process.pid,
    pgid: process.pid,
    cwd,
    command: commandSummary,
    ...(parentRunId ? { parentRunId } : {}),
    ...(readyFd ? { readyFd: true } : {}),
    ...(host ? { host } : {}),
    ...(bootAt ? { bootAt } : {}),
  };
  save(jobPath, base);
  let finalized = false;
  let shuttingDown = false;
  let child = null;
  const finish = outcome => {
    if (finalized) return;
    finalized = true;
    save(jobPath, finalizeJobRecord(base, outcome));
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const exitCode = 128 + (osConstants.signals[sig] || 15);
      const complete = () => {
        if (!finalized) {
          finish({ signal: sig, exitReason: `wrapper-signal:${sig}` });
        } else if (readyFd) {
          const current = readJSON(jobPath) || base;
          save(jobPath, { ...current, terminatedAt: Date.now(), stopSignal: sig });
        }
        process.exit(exitCode);
      };
      if (!child?.pid) {
        complete();
        return;
      }
      const targetChild = child;
      const targetPid = targetChild.pid;
      const desc = collectDescendantPids(targetPid, readPidPpidTable())
        .map(pid => ({ pid, command: processCommand(pid, { fresh: true }) }))
        .filter(d => Boolean(d.command));
      try { signalProcessTree(targetPid, sig); } catch {}
      const killTimer = setTimeout(() => {
        for (const { pid, command: descCmd } of desc) {
          if (processCommand(pid, { fresh: true }) === descCmd) {
            try { process.kill(pid, 'SIGKILL'); } catch {}
          }
        }
        try { signalProcessTree(targetPid, 'SIGKILL'); } catch {}
        complete();
      }, 1500);
      killTimer.unref?.();
      targetChild.once('exit', () => {
        clearTimeout(killTimer);
        for (const { pid, command: descCmd } of desc) {
          if (processCommand(pid, { fresh: true }) === descCmd) {
            try { process.kill(pid, 'SIGKILL'); } catch {}
          }
        }
        complete();
      });
    });
  }
  process.once('uncaughtException', error => {
    if (child?.pid) try { signalProcessTree(child.pid, 'SIGTERM'); } catch {}
    finish({ error: error?.message || String(error), exitReason: 'wrapper-error' });
    process.exit(1);
  });
  process.once('unhandledRejection', error => {
    if (child?.pid) try { signalProcessTree(child.pid, 'SIGTERM'); } catch {}
    finish({ error: error?.message || String(error), exitReason: 'wrapper-error' });
    process.exit(1);
  });
  child = spawn(command[0], command.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe', ...(readyFd ? ['pipe'] : [])] });
  if (Number.isInteger(child.pid) && child.pid > 0) {
    base.childPid = child.pid;
    const childCmd = processCommand(child.pid, { fresh: true });
    if (childCmd) base.childCommand = childCmd;
    save(jobPath, base);
  }
  child.stdout.on('data', chunk => process.stdout.write(redactEvidence(chunk.toString())));
  child.stderr.on('data', chunk => process.stderr.write(redactEvidence(chunk.toString())));
  if (readyFd) {
    // Match bytes from the start of each line; never treat a truncated suffix
    // or an unfinished line as a readiness signal.
    const ready = Buffer.from('READY');
    let matched = 0;
    let invalid = false;
    child.stdio[3].on('data', chunk => {
      for (const byte of chunk) {
        if (byte === 10) {
          if (!invalid && matched === ready.length) finish({ status: 'done', exitReason: 'ready-signal' });
          matched = 0;
          invalid = false;
        } else if (!invalid) {
          if (matched < ready.length && byte === ready[matched]) matched++;
          else invalid = true;
        }
      }
    });
  }
  const result = await new Promise(resolve => {
    child.once('error', error => resolve({ error: error.message, exitReason: 'spawn-error' }));
    // close waits for all inherited pipes, which long-lived descendants may hold.
    // Keep draining those pipes, but record the direct command's actual exit now.
    child.once('exit', (code, signal) => { child = null; resolve({ code, signal }); });
  });
  if (!shuttingDown) {
    finish(readyFd && !result.error ? { ...result, status: 'failed', exitReason: 'exited-before-ready' } : result);
  }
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
  return existing
    ? normalizeStageState(existing)
    : { anchor, stages: (anchor.match(/^阶段[:：].+$/gm) || []).filter(line => !isIgnoredPlanLine(line)), baton: 1, stage: 0 };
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
