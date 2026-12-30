// 运行中插话收件箱: ~/.agent-fleet/runs/<run-id>.inbox 是 JSONL,
// 每行 {type:"say"|"stop", text, at, grace?}。
// 按字节偏移读新行; fs.watch + 1 秒轮询兜底,避免漏事件。

import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, watch, writeFileSync, mkdirSync, readdirSync, readFileSync, linkSync, unlinkSync, fsyncSync, symlinkSync, readlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { redactEvidence } from './redact-evidence.mjs';
import { join, resolve } from 'node:path';

import { records } from './requests.mjs';
import { isLiveRecord } from './manager-guard.mjs';
import { runsDir } from './progress.mjs';
import { queueRecord } from './queue.mjs';
import { archiveDeferredMailItem, findArchivedFile } from './runs-archive.mjs';

export function inboxPath(runId) {
  return join(runsDir(), `${runId}.inbox`);
}

// Terminal deliveries without a live, verified recipient are retained, never
// automatically injected as execution instructions. A separate directory keeps
// these receipts out of the old run inbox and its implicit reply semantics.
export function deferMessage({ runId, taskId, baton, askId, askOwnerId, candidateSha, auth, actions, text, nonce, echoWatch }) {
  const dir = join(runsDir(), 'deferred-mail');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safe = redactEvidence(text);
  const id = createHash('sha256').update(JSON.stringify([runId, taskId ?? null, askId ?? null, candidateSha ?? null, safe, ...(nonce ? [nonce] : [])])).digest('hex');
  const target = join(dir, id + '.json');
  const temp = join(dir, randomUUID() + '.tmp');
  const record = { id, runId, taskId: taskId ?? null, baton: baton ?? null, askId: askId ?? null,
    ...(askOwnerId && askOwnerId !== runId ? { askOwnerId } : {}),
    candidateSha: candidateSha ?? null, auth: Array.isArray(auth) ? auth : [], actions: Array.isArray(actions) ? actions : [], text: safe, at: new Date().toISOString(), state: 'unclaimed', waitReceiptVersion: 1, ...(echoWatch ? { echoWatch: true } : {}) };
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
  const claimOwner = owner(base + '.claim');
  if (claimOwner !== runId) {
    // Idempotent if this run already acknowledged & archived the message.
    const archivedAck = findArchivedFile(join('deferred-mail', `${id}.ack`));
    if (archivedAck && owner(archivedAck) === runId) return;
    throw new Error('当前棒未认领该消息');
  }
  mark(base + '.ack', runId);
  // Immediately archive acknowledged mail that is not closing an ask (ask-bearing
  // acks remain until periodic runs-archive moves them with their .asks file, so
  // legacy pendingFor() readers stay 100% compatible).
  if (process.env.FLEET_DEFERRED_ARCHIVE_ON_ACK !== '0') {
    try {
      const row = JSON.parse(readFileSync(base + '.json', 'utf8'));
      if (row && !row.askId) {
        archiveDeferredMailItem(id);
      }
    } catch { /* non-fatal: periodic runs-archive will sweep it */ }
  }
}

export function consumeReply(id, runId) {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const base = join(runsDir(), 'deferred-mail', id);
  if (owner(base + '.claim') === runId) mark(base + '.wait', runId);
}

const deferredFileCache = new Map(); // fullPath -> { sig, row }

function dirSignature(dir) {
  try {
    const st = statSync(dir, { bigint: true });
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export function claimMail(runId, onEntry, getRecords = records, alive = isLiveRecord, delivered = null, onMail = null) {
  if (!existsSync(join(runsDir(), 'deferred-mail'))) return { skippedPending: false };
  const targetPath = join(runsDir(), runId + '.json');
  let identity;
  try { identity = JSON.parse(readFileSync(targetPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { skippedPending: true }; throw error; }
  if (!identity.taskId) return { skippedPending: false };
  const pending = deferredMessages(Date.now(), { unackedOnly: true }).filter(row => (row.taskId === identity.taskId || !row.taskId) &&
    (row.state === 'unclaimed' || (delivered && row.state === 'awaiting-receipt' && !delivered.has(row.id))));
  if (!pending.length) return { skippedPending: false };
  const all = getRecords();
  const target = all.find(row => row.runId === runId);
  if (!target?.taskId || !alive(target)) return { skippedPending: true };
  const line = all.filter(row => row.taskId === target.taskId && alive(row));
  if (line.length !== 1) return { skippedPending: true };
  const grants = values => JSON.stringify([...(values || [])].sort());
  const matchesRecipient = (rec, row) => rec.cwd && rec.cwd === target.cwd &&
    Boolean(rec.review) === Boolean(target.review) &&
    (!rec.review || (rec.forTaskId && rec.forTaskId === target.forTaskId &&
      rec.reviewRequestId && rec.reviewRequestId === target.reviewRequestId && /^[a-f0-9]{40}$/.test(row.candidateSha || ''))) &&
    (rec.candidateSha || null) === row.candidateSha &&
    grants(rec.auth) === grants(row.auth) && grants(rec.actions) === grants(row.actions);
  let skippedPending = false;
  for (const row of pending) {
    let source = all.find(item => item.runId === row.runId);
    const sameRun = source?.runId === runId;
    if (!source || (!sameRun && alive(source)) || !matchesRecipient(source,row) || !matchesRecipient(target,row)) { skippedPending = true; continue; }
    const onChain = (origin) => {
      const seen = new Set();
      let current = origin;
      while (current && current.runId !== runId) {
        if (seen.has(current.runId) || alive(current) || current.taskId !== target.taskId ||
            !matchesRecipient(current, row) ||
            JSON.stringify(current.scopeObject ?? null) !== JSON.stringify(target.scopeObject ?? null)) return false;
        seen.add(current.runId);
        current = all.find(item => item.runId === current.successorRunId);
      }
      return current?.runId === runId;
    };
    if (!sameRun && (!row.taskId || row.taskId !== target.taskId || !onChain(source))) { skippedPending = true; continue; }
    if (sameRun && row.taskId && row.taskId !== target.taskId) { skippedPending = true; continue; }
    const claim = join(runsDir(), 'deferred-mail', row.id + '.claim');
    if (row.claimedBy && row.claimedBy !== runId) {
      const prior = all.find(item => item.runId === row.claimedBy);
      if (!prior || alive(prior) || prior.taskId !== target.taskId ||
          !matchesRecipient(prior, row) || !onChain(prior)) { skippedPending = true; continue; }
      // Only a dead, same-scope predecessor can release an unacknowledged claim.
      if (owner(claim) !== row.claimedBy) { skippedPending = true; continue; }
      unlinkSync(claim);
    }
    if (owner(claim) !== runId && !mark(claim, runId)) { skippedPending = true; continue; }
    if (owner(join(runsDir(), 'deferred-mail', row.id + '.ack'))) continue;
    delivered?.add(row.id);
    // GUI runners can acknowledge delivery locally without asking the model to run shell commands.
    if (onMail) {
      onMail({ messageId: row.id, text: row.text });
      continue;
    }
    onEntry({type:'say', text: (sameRun ? '本棒' : '旧棒 ' + row.runId) + ' 的持久消息。先运行 fleet mailbox ack ' + row.id +
      ' 登记收件。涉及外部动作先核对远端回执，保持原授权和验收门禁。\n' + row.text, at:row.at, askId:row.askId});
  }
  return { skippedPending };
}

export function deferredMessages(now = Date.now(), { acknowledgedOnly = false, unackedOnly = false } = {}) {
  const dir = resolve(join(runsDir(), 'deferred-mail'));
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir);
  const ackSet = new Set();
  const claimSet = new Set();
  const jsonNames = [];
  for (const name of names) {
    if (name.length === 68 && name.endsWith('.ack') && /^[a-f0-9]{64}\.ack$/.test(name)) {
      ackSet.add(name.slice(0, 64));
    } else if (name.length === 70 && name.endsWith('.claim') && /^[a-f0-9]{64}\.claim$/.test(name)) {
      claimSet.add(name.slice(0, 64));
    } else if (name.length === 69 && name.endsWith('.json') && /^[a-f0-9]{64}\.json$/.test(name)) {
      jsonNames.push(name);
    }
  }
  const dirPrefix = dir + '/';
  if (deferredFileCache.size > 4096) deferredFileCache.clear();
  const out = [];
  for (const name of jsonNames) {
    const id = name.slice(0, 64);
    const hasAck = ackSet.has(id);
    if (acknowledgedOnly && !hasAck) continue;
    if (unackedOnly && hasAck) continue;
    const fullPath = dirPrefix + name;
    try {
      const st = statSync(fullPath, { bigint: true });
      const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      let cached = deferredFileCache.get(fullPath);
      if (!cached || cached.sig !== sig) {
        const row = JSON.parse(readFileSync(fullPath, 'utf8'));
        if (row.id + '.json' !== name || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at)) || typeof row.text !== 'string' ||
            !Array.isArray(row.auth) || !Array.isArray(row.actions)) throw new Error('invalid record');
        cached = { sig, row, parsedAt: Date.parse(row.at) };
        deferredFileCache.set(fullPath, cached);
      }
      const { row, parsedAt } = cached;
      const ageMs = Math.max(0, now - parsedAt);
      const base = join(dir, row.id);
      const claimedBy = claimSet.has(id) ? owner(base + '.claim') : null;
      const ackedBy = hasAck ? owner(base + '.ack') : null;
      const state = ackedBy ? 'acknowledged' : claimedBy ? 'awaiting-receipt' : 'unclaimed';
      out.push({ ...row, claimedBy, state, ageMs, overdue: state !== 'acknowledged' && ageMs >= 900000 });
    } catch {
      deferredFileCache.delete(fullPath);
      out.push({id, state:'corrupt', overdue:true, at:'', warning:'信箱记录损坏，已保留原件'});
    }
  }
  return out.sort((a,b) => a.at.localeCompare(b.at));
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
    ...(obj.type === 'say' && typeof obj.askId === 'string' ? { askId: obj.askId } : {}),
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
    const qState = identity.status === 'running' ? queueRecord(runId)?.state : null;
    const state = entry.state || (['queued', 'parked', 'waiting'].includes(qState) ? qState : identity.status);
    const echoWatch = /(?:^|[-:])neon(?:$|[-:])/i.test(identity.model || '') && state === 'running' && !identity.agyQueue?.waiting;
    const text = echoWatch ? entry.text + '\n先用一句话复述这条，并运行上面的 fleet mailbox ack 确认命令，再继续。' : entry.text;
    const mail = deferMessage({ runId, taskId: identity.taskId, candidateSha: identity.candidateSha,
      auth: identity.auth, actions: identity.actions, baton: identity.baton,
      askId: entry.askId, askOwnerId: entry.askOwnerId, text, echoWatch, nonce: randomUUID() });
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
export function watchInbox(runId, onEntry, { pollMs = 5000, onMail = null } = {}) {
  const path = ensureInbox(runId);
  const deferredDir = join(runsDir(), 'deferred-mail');
  let offset = 0;
  let leftover = '';
  let stopped = false;
  let parked = false;
  const deliveredMail = new Set();

  let lastMailCheck = -Infinity;
  let lastMailDirSig = undefined; // undefined = never checked yet
  const checkDeferredMail = (force = false) => {
    const now = Date.now();
    if (!force && now - lastMailCheck < 15000) return;
    lastMailCheck = now;
    const sig = dirSignature(deferredDir);
    if (!force && sig === lastMailDirSig) return;
    if (sig === null) {
      lastMailDirSig = null;
      return;
    }
    const result = claimMail(runId, onEntry, records, isLiveRecord, deliveredMail, onMail);
    lastMailDirSig = result?.skippedPending ? undefined : sig;
  };

  const pump = ({ forceMail = false } = {}) => {
    if (stopped) return [];
    checkDeferredMail(forceMail);
    const result = readInboxSince(path, offset, leftover);
    offset = result.offset;
    leftover = result.leftover;
    for (const entry of result.entries) {
      if (entry.type === 'mail') {
        lastMailDirSig = undefined;
        checkDeferredMail(true);
      } else onEntry(entry);
    }
    return result.entries;
  };

  pump({ forceMail: true });

  let watcher = null;
  const attachWatcher = () => {
    if (stopped) return;
    try {
      watcher?.close();
    } catch { /* ignore */ }
    watcher = null;
    try {
      // Watch only this run's .inbox file (not all of runsDir()) so log writes
      // from other concurrent runs never wake this process. Re-attach on rename.
      watcher = watch(path, (eventType) => {
        pump();
        if (eventType === 'rename' && !stopped) {
          ensureInbox(runId);
          attachWatcher();
        }
      });
      watcher.on('error', () => {
        try { watcher?.close(); } catch {}
        watcher = null;
      });
      watcher.unref?.();
      // On Darwin kqueue, EVFILT_VNODE registers on the next event-loop poll;
      // one post-registration pump closes the micro-window for same-tick writes.
      const settle = setTimeout(() => { if (!stopped) pump(); }, 25);
      settle.unref?.();
    } catch {
      watcher = null;
    }
  };
  attachWatcher();

  let timer = null;
  const startTimer = () => {
    if (stopped || parked || timer) return;
    timer = setInterval(() => pump(), pollMs);
    timer.unref?.();
  };
  const stopTimer = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };
  startTimer();

  return {
    pump,
    setParked(nextParked) {
      parked = Boolean(nextParked);
      if (parked) stopTimer();
      else startTimer();
    },
    recheckUnacknowledged() {
      deliveredMail.clear();
      lastMailCheck = -Infinity;
      lastMailDirSig = undefined;
      return pump({ forceMail: true });
    },
    hasBuffered() {
      return leftover.includes('\n');
    },
    stop() {
      if (stopped) return;
      stopped = true;
      stopTimer();
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      watcher = null;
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
