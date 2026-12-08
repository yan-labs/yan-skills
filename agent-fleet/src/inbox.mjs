// 运行中插话收件箱: ~/.agent-fleet/runs/<run-id>.inbox 是 JSONL,
// 每行 {type:"say"|"stop", text, at, grace?}。
// 按字节偏移读新行; fs.watch + 1 秒轮询兜底,避免漏事件。

import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, watch, writeFileSync, mkdirSync, readdirSync, readFileSync, linkSync, unlinkSync, fsyncSync, symlinkSync, readlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { redactEvidence } from './brief.mjs';
import { join } from 'node:path';

import { records } from './requests.mjs';
import { isLiveRecord } from './manager-guard.mjs';
import { runsDir } from './progress.mjs';

export function inboxPath(runId) {
  return join(runsDir(), `${runId}.inbox`);
}

// Terminal deliveries without a live, verified recipient are retained, never
// automatically injected as execution instructions. A separate directory keeps
// these receipts out of the old run inbox and its implicit reply semantics.
export function deferMessage({ runId, taskId, baton, askId, askOwnerId, candidateSha, auth, actions, text, nonce }) {
  const dir = join(runsDir(), 'deferred-mail');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safe = redactEvidence(text);
  const id = createHash('sha256').update(JSON.stringify([runId, taskId ?? null, askId ?? null, candidateSha ?? null, safe, ...(nonce ? [nonce] : [])])).digest('hex');
  const target = join(dir, id + '.json');
  const temp = join(dir, randomUUID() + '.tmp');
  const record = { id, runId, taskId: taskId ?? null, baton: baton ?? null, askId: askId ?? null,
    ...(askOwnerId && askOwnerId !== runId ? { askOwnerId } : {}),
    candidateSha: candidateSha ?? null, auth: Array.isArray(auth) ? auth : [], actions: Array.isArray(actions) ? actions : [], text: safe, at: new Date().toISOString(), state: 'unclaimed', waitReceiptVersion: 1 };
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(record) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    try { linkSync(temp, target); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const dirFd = openSync(dir, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally { unlinkSync(temp); }
  return JSON.parse(readFileSync(target, 'utf8'));
}
function owner(path) {
  try { return readlinkSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function mark(path, runId) {
  try { symlinkSync(runId, path); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  const fd = openSync(join(path, '..'), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}

export function acknowledgeMail(id, runId) {
  if (!/^[a-f0-9]{64}$/.test(id) || !runId) throw new Error('需要消息 ID 和当前棒');
  const base = join(runsDir(), 'deferred-mail', id);
  if (owner(base + '.claim') !== runId) throw new Error('当前棒未认领该消息');
  mark(base + '.ack', runId);
}

export function unconsumedReplies(runId, askId) {
  if (!askId) return [];
  return deferredMessages().filter(row => row.waitReceiptVersion === 1 && row.state === 'acknowledged' &&
    row.claimedBy === runId && row.askId === askId && !owner(join(runsDir(), 'deferred-mail', row.id + '.wait')));
}

export function consumeReply(id, runId) {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const base = join(runsDir(), 'deferred-mail', id);
  if (owner(base + '.claim') === runId) mark(base + '.wait', runId);
}

function frozenQueueScope(runId) {
  try {
    const rec = JSON.parse(readFileSync(join(runsDir(), runId + '.queue.json'), 'utf8'));
    if (!Object.hasOwn(rec, 'object')) return undefined;
    const obj = rec.object;
    return JSON.stringify(obj ? [obj.repo, [...obj.writes].sort(), obj.environment || '', obj.window || ''] : null);
  } catch { return undefined; }
}

export function claimMail(runId, onEntry, getRecords = records, alive = isLiveRecord, delivered = null) {
  if (!existsSync(join(runsDir(), 'deferred-mail'))) return;
  const targetPath = join(runsDir(), runId + '.json');
  let identity;
  try { identity = JSON.parse(readFileSync(targetPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!identity.taskId) return;
  const pending = deferredMessages().filter(row => (row.taskId === identity.taskId || !row.taskId) &&
    (row.state === 'unclaimed' || (delivered && row.state === 'awaiting-receipt' && !delivered.has(row.id))));
  if (!pending.length) return;
  const all = getRecords();
  const target = all.find(row => row.runId === runId);
  if (!target?.taskId || !alive(target)) return;
  const line = all.filter(row => row.taskId === target.taskId && alive(row));
  if (line.length !== 1) return;
  const grants = values => JSON.stringify([...(values || [])].sort());
  const matchesRecipient = (rec, row) => rec.cwd && rec.cwd === target.cwd &&
    Boolean(rec.review) === Boolean(target.review) &&
    (!rec.review || (rec.forTaskId && rec.forTaskId === target.forTaskId &&
      rec.reviewRequestId && rec.reviewRequestId === target.reviewRequestId && /^[a-f0-9]{40}$/.test(row.candidateSha || ''))) &&
    (rec.candidateSha || null) === row.candidateSha &&
    grants(rec.auth) === grants(row.auth) && grants(rec.actions) === grants(row.actions);
  for (const row of pending) {
    let source = all.find(item => item.runId === row.runId);
    const sameRun = source?.runId === runId;
    if (!source || (!sameRun && alive(source)) || !matchesRecipient(source,row) || !matchesRecipient(target,row)) continue;
    if (!row.taskId) {
      if (source.taskId) continue;
      const scope = frozenQueueScope(runId);
      if (scope === undefined) continue;
      const seen = new Set();
      while (source && source.runId !== runId) {
        if (seen.has(source.runId) || alive(source) || (source.taskId && source.taskId !== target.taskId) ||
            !matchesRecipient(source,row) || frozenQueueScope(source.runId) !== scope) break;
        seen.add(source.runId);
        source = all.find(item => item.runId === source.successorRunId);
      }
      if (source?.runId !== runId) continue;
    } else if (source.taskId !== target.taskId ||
        JSON.stringify(source.scopeObject ?? null) !== JSON.stringify(target.scopeObject ?? null)) continue;
    const claim = join(runsDir(), 'deferred-mail', row.id + '.claim');
    if (row.claimedBy && row.claimedBy !== runId) {
      const prior = all.find(item => item.runId === row.claimedBy);
      if (!prior || alive(prior) || prior.taskId !== target.taskId ||
          !matchesRecipient(prior, row) || JSON.stringify(prior.scopeObject ?? null) !== JSON.stringify(target.scopeObject ?? null)) continue;
      // Only a dead, same-scope predecessor can release an unacknowledged claim.
      if (owner(claim) !== row.claimedBy) continue;
      unlinkSync(claim);
    }
    if (owner(claim) !== runId && !mark(claim, runId)) continue;
    if (owner(join(runsDir(), 'deferred-mail', row.id + '.ack'))) continue;
    delivered?.add(row.id);
    onEntry({type:'say', text: (sameRun ? '本棒' : '旧棒 ' + row.runId) + ' 的持久消息。先运行 fleet mailbox ack ' + row.id +
      ' 登记收件。涉及外部动作先核对远端回执，保持原授权和验收门禁。\n' + row.text, at:row.at});
  }
}

export function deferredMessages(now = Date.now()) {
  const dir = join(runsDir(), 'deferred-mail');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
    try {
      const row = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (row.id + '.json' !== name || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at)) || typeof row.text !== 'string' ||
          !Array.isArray(row.auth) || !Array.isArray(row.actions)) throw new Error('invalid record');
      const ageMs = Math.max(0, now - Date.parse(row.at));
      const base = join(dir, row.id);
      const claimedBy = owner(base + '.claim');
      const state = owner(base + '.ack') ? 'acknowledged' : claimedBy ? 'awaiting-receipt' : 'unclaimed';
      return { ...row, claimedBy, state, ageMs, overdue: state !== 'acknowledged' && ageMs >= 900000 };
    } catch {
      return {id:name.slice(0,-5), state:'corrupt', overdue:true, at:'', warning:'信箱记录损坏，已保留原件'};
    }
  }).sort((a,b) => a.at.localeCompare(b.at));
}

/** 解析一行 JSONL。空行、非法 JSON、未知 type 都返回 null。 */
export function parseInboxLine(line) {
  const s = String(line ?? '').trim();
  if (!s) return null;
  let obj;
  try {
    obj = JSON.parse(s);
  } catch {
    return null;
  }
  if (!['say', 'stop', 'ask', 'mail'].includes(obj?.type)) return null;
  const graceRaw = obj.grace;
  const grace = graceRaw === undefined || graceRaw === null ? undefined : Number(graceRaw);
  return {
    type: obj.type,
    ...(obj.type === 'ask' ? { id: obj.id, runId: obj.runId, kind: obj.kind } : {}),
    text: typeof obj.text === 'string' ? obj.text : '',
    at: typeof obj.at === 'string' ? obj.at : null,
    ...(Number.isFinite(grace) ? { grace } : {}),
  };
}

export function ensureInbox(runId) {
  const path = inboxPath(runId);
  closeSync(openSync(path, 'a', 0o600));
  return path;
}

/** 追加一条收件箱记录。调用方(say/stop 子命令)用。 */
export function appendInbox(runId, entry) {
  ensureInbox(runId);
  let identity;
  try { identity = JSON.parse(readFileSync(join(runsDir(), runId + '.json'), 'utf8')); } catch { /* legacy inbox */ }
  if (entry.type === 'say' && identity?.detach && identity.taskId && !entry.auditOnly) {
    const mail = deferMessage({ runId, taskId: identity.taskId, candidateSha: identity.candidateSha,
      auth: identity.auth, actions: identity.actions, baton: identity.baton,
      askId: entry.askId, askOwnerId: entry.askOwnerId, text: entry.text, nonce: randomUUID() });
    const rec = { type:'mail', messageId:mail.id, at:entry.at ?? new Date().toISOString() };
    appendFileSync(inboxPath(runId), `${JSON.stringify(rec)}\n`);
    return rec;
  }
  const rec = {
    type: entry.type,
    ...(entry.type === 'ask' ? { id: entry.id, runId: entry.runId, kind: entry.kind } : {}),
    ...(entry.askId ? { askId: entry.askId } : {}),
    text: entry.text ?? '',
    at: entry.at ?? new Date().toISOString(),
  };
  if (entry.grace != null) rec.grace = entry.grace;
  appendFileSync(inboxPath(runId), `${JSON.stringify(rec)}\n`);
  return rec;
}

/**
 * 按偏移读新行。partial 行留在 leftover 里等下次。
 * @returns {{ offset: number, leftover: string, entries: object[] }}
 */
export function readInboxSince(path, offset = 0, leftover = '') {
  if (!existsSync(path)) return { offset, leftover, entries: [] };
  const size = statSync(path).size;
  let nextOffset = offset;
  if (size < nextOffset) {
    nextOffset = 0;
    leftover = '';
  }
  if (size === nextOffset) return { offset: nextOffset, leftover, entries: [] };

  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - nextOffset);
    const n = readSync(fd, buf, 0, buf.length, nextOffset);
    nextOffset += n;
    const chunk = leftover + buf.subarray(0, n).toString('utf8');
    const parts = chunk.split('\n');
    const nextLeftover = parts.pop() ?? '';
    const entries = [];
    for (const line of parts) {
      const entry = parseInboxLine(line);
      if (entry) entries.push(entry);
    }
    return { offset: nextOffset, leftover: nextLeftover, entries };
  } finally {
    closeSync(fd);
  }
}

/**
 * 监听收件箱。返回 { stop, pump, hasBuffered }。
 * pump 可手动调用(result 到达时先排空再决定关不关输入流)。
 */
export function watchInbox(runId, onEntry, { pollMs = 1000 } = {}) {
  const path = ensureInbox(runId);
  let offset = 0;
  let leftover = '';
  let stopped = false;
  const deliveredMail = new Set();

  let lastMailCheck = -Infinity;
  const pump = () => {
    if (stopped) return [];
    if (Date.now() - lastMailCheck >= 15000) {
      lastMailCheck = Date.now();
      claimMail(runId, onEntry, records, isLiveRecord, deliveredMail);
    }
    const result = readInboxSince(path, offset, leftover);
    offset = result.offset;
    leftover = result.leftover;
    for (const entry of result.entries) {
      if (entry.type === 'mail') {
        lastMailCheck = Date.now();
        claimMail(runId, onEntry, records, isLiveRecord, deliveredMail);
      } else onEntry(entry);
    }
    return result.entries;
  };

  pump();

  let watcher = null;
  try {
    watcher = watch(path, () => {
      pump();
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }

  const timer = setInterval(() => pump(), pollMs);
  timer.unref?.();

  return {
    pump,
    recheckUnacknowledged() {
      deliveredMail.clear();
      lastMailCheck = -Infinity;
      return pump();
    },
    hasBuffered() {
      return leftover.includes('\n');
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** query() streaming input 用的 SDKUserMessage。插话用 priority:'now' 折进当前 turn。 */
export function createUserMessage(text, { priority } = {}) {
  return {
    type: 'user',
    message: { role: 'user', content: String(text ?? '') },
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
  };
}

/**
 * 可推入后续 user 消息的 AsyncIterable。
 * close() 后 iterator 结束,query() 才会在没有更多输入时退出。
 */
export function createPromptStream(initialPrompt) {
  const queue = [createUserMessage(initialPrompt)];
  const waiters = [];
  let closed = false;

  const resolveWaiter = (result) => {
    const waiter = waiters.shift();
    if (waiter) waiter(result);
  };

  return {
    get pendingCount() {
      return queue.length;
    },
    get closed() {
      return closed;
    },
    push(text, { priority = 'now' } = {}) {
      if (closed) return false;
      const msg = createUserMessage(text, { priority });
      if (waiters.length) resolveWaiter({ value: msg, done: false });
      else queue.push(msg);
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      while (waiters.length) resolveWaiter({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
}
