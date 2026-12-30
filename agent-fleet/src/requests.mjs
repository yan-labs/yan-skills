import { deferredMessages } from './inbox.mjs';
import { isOrphan } from './waiters.mjs';
import { existsSync, readFileSync, readdirSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './progress.mjs';
import { redactEvidence, createEvidenceRedactor } from './redact-evidence.mjs';
import { isRunStateFile } from './pid.mjs';
import { indexedRecords } from './status-index.mjs';

function json(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }
export function requestLines(path) { try { return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); } catch { return []; } }
// Cache parsed records and directory listing by dir mtime, while still stat-ing
// every candidate so in-place updates and deletions remain visible.
const recordCache = new Map();
let cachedDir = { root: null, sig: null, paths: [] };
export function records() {
  const root = runsDir();
  if (!existsSync(root)) { recordCache.clear(); cachedDir = { root: null, sig: null, paths: [] }; return []; }
  let dirSig = null;
  try {
    const st = statSync(root, { bigint: true });
    dirSig = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch { /* fallback to readdir */ }
  let paths;
  if (dirSig && cachedDir.root === root && cachedDir.sig === dirSig) {
    paths = cachedDir.paths;
  } else {
    paths = readdirSync(root).filter(isRunStateFile).map(n => join(root, n));
    cachedDir = { root, sig: dirSig, paths };
    const present = new Set(paths);
    for (const path of recordCache.keys()) if (!present.has(path)) recordCache.delete(path);
  }
  return paths.flatMap(path => {
    try {
      const st = statSync(path);
      const signature = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      let cached = recordCache.get(path);
      if (!cached || cached.signature !== signature) {
        const value = json(path);
        cached = { signature, value: value?.detach && value.runId ? value : null };
        recordCache.set(path, cached);
      }
      const r = cached.value;
      return r?.detach && r.runId ? [r] : [];
    } catch { recordCache.delete(path); return []; }
  });
}
// Review matching only needs runId/start time/brief path, so reuse the persistent
// status projection; full records() remains available to yield/manager callers.
export function reviewRecords(names) {
  const root = runsDir();
  if (!existsSync(root)) return [];
  return indexedRecords((names ?? readdirSync(root)).filter(isRunStateFile), n => {
    try {
      const r = JSON.parse(readFileSync(join(root,n),'utf8'));
      return r?.detach && r.runId ? r : null;
    } catch { return undefined; } // don't mask a malformed run in the shared status index
  }, 'detached', { active: true });
}
export function reviewAsk(id, requestId) {
  const reviews = requestLines(join(runsDir(), id + '.asks')).filter(a => a.kind === 'review');
  return requestId === undefined ? reviews.at(-1) : reviews.find(a => a.id === requestId);
}
function reviewKey(taskId, askId, sha) { return JSON.stringify([taskId, askId, sha]); }
function reviewIndex(rows) {
  const index = new Map();
  for (const r of rows) {
    if (!r.review || !r.forTaskId || !r.reviewRequestId || !r.candidateSha) continue;
    const k = reviewKey(r.forTaskId, r.reviewRequestId, r.candidateSha);
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(r);
  }
  return index;
}
export function linkedReview(ask, maker, reviewRecords = records, readMeta = json) {
  const heads = (ask.review?.ranges || []).map(range => range.split('..').at(-1)?.toLowerCase());
  const sha = heads[0] || maker?.candidateSha;
  if (!ask.id || !maker?.taskId || !/^[a-f0-9]{40}$/.test(sha || '') ||
      heads.some(head => head !== sha) || (maker.candidateSha && maker.candidateSha !== sha)) return null;
  const source = typeof reviewRecords === 'function' ? reviewRecords() : reviewRecords;
  const candidates = source instanceof Map ? source.get(reviewKey(maker.taskId, ask.id, sha)) ?? [] : source;
  const at = Date.parse(ask.at);
  return candidates.filter(r => r.review && r.forTaskId === maker.taskId && r.reviewRequestId === ask.id && r.candidateSha === sha && Date.parse(r.startedAt) >= at)
    .sort((a,b) => String(a.startedAt).localeCompare(String(b.startedAt)))[0] || null;
}
// Acknowledgments are indexed by both the delivery run and the original ask
// owner. Build this snapshot once per aggregate query; standalone readers
// still take a fresh snapshot.
function acknowledgedByRun() {
  const index = new Map();
  for (const mail of deferredMessages(Date.now(), { acknowledgedOnly: true })) {
    if (mail.state !== 'acknowledged') continue;
    for (const id of new Set([mail.runId, mail.askOwnerId])) {
      if (!id) continue;
      if (!index.has(id)) index.set(id, new Set());
      index.get(id).add(mail.askId);
    }
  }
  return index;
}
export function pendingFor(id, getReviewRecords = reviewRecords, readMeta = json, getAcknowledged = acknowledgedByRun, redact = redactEvidence, root = runsDir()) {
  const asks = requestLines(join(root, `${id}.asks`)).filter(a => a && a.kind !== 'progress');
  if (!asks.length) return [];
  const expired = new Set(requestLines(join(root, `${id}.asks-expired`)).map(x => x.id));
  let maker;
  const replies = new Set(requestLines(join(root, `${id}.inbox`)).filter(r => r.type === 'say').map(r => r.askId));
  if (asks.some(a => a.id && !expired.has(a.id) && !replies.has(a.id))) {
    for (const askId of getAcknowledged().get(id) || []) replies.add(askId);
  }
  let candidates;
  return asks.filter(a => {
    if (!a.id || !a.at || expired.has(a.id)) return false;
    if (a.kind === 'review') {
      if (replies.has(a.id)) return false;
      return !linkedReview(a, maker ??= json(join(root, `${id}.json`)), () => candidates ??= getReviewRecords(), readMeta);
    }
    return !replies.has(a.id);
  }).map(a => ({ ...a, text: redact(a.text || '') }));
}
// Batch readers share one acknowledgment/review snapshot for the entire
// command, not across commands. This also removes the same quadratic scan
// from full status, which annotates every run with its pending requests.
export function createPendingReader(getReviewRecords = reviewRecords) {
  let candidates, acknowledgments;
  const meta = new Map();
  const redact = createEvidenceRedactor();
  const readMeta = path => {
    if (!meta.has(path)) meta.set(path, json(path));
    return meta.get(path);
  };
  return (id, root) => pendingFor(id, () => candidates ??= reviewIndex(getReviewRecords()), readMeta, () => acknowledgments ??= acknowledgedByRun(), redact, root);
}
export function allPending() {
  if (!existsSync(runsDir())) return [];
  const names = readdirSync(runsDir());
  const pending = createPendingReader(() => reviewRecords(names));
  return names.filter(n => n.endsWith('.asks')).flatMap(n => pending(n.slice(0, -5)))
    .sort((a, b) => Number(b.kind === 'challenge') - Number(a.kind === 'challenge') || String(a.at).localeCompare(String(b.at)));
}

// 已投递的答复（未认领、待回执、已回执都算）和「未答」分开。
// 投递过就不该再把 wait --any 立刻叫醒；收件箱仍要等执行者认领，pendingFor 保持原语义。
export function repliedAskIds(getDeferred = deferredMessages) {
  const byRun = new Map();
  const add = (runId, askId) => {
    if (!runId || !askId) return;
    let set = byRun.get(runId);
    if (!set) byRun.set(runId, set = new Set());
    set.add(askId);
  };
  for (const mail of getDeferred()) {
    if (mail.state === 'corrupt' || !mail.askId) continue;
    add(mail.runId, mail.askId);
    if (mail.askOwnerId && mail.askOwnerId !== mail.runId) add(mail.askOwnerId, mail.askId);
  }
  return byRun;
}

export const askOverdueMs = (ask, { ordinaryMs, urgentMs } = {}) => ask?.urgent
  ? (urgentMs ?? (Number(process.env.FLEET_ASK_URGENT_OVERDUE_MS) || 180_000))
  : (ordinaryMs ?? (Number(process.env.FLEET_ASK_OVERDUE_MS) || 600_000));
export const isAskOverdue = (ask, now = Date.now(), opts) => {
  const at = typeof ask?.at === 'number' ? ask.at : Date.parse(ask?.at);
  return Number.isFinite(at) && now - at >= askOverdueMs(ask, opts);
};

export function pendingRows() {
  const replied = repliedAskIds(), now = Date.now();
  return allPending().map(a => {
    const ageMs = Math.max(0, now - Date.parse(a.at));
    const awaiting = replied.get(a.runId)?.has(a.id);
    return { ...a, ageMs, status: awaiting ? 'awaiting-resume' : (isAskOverdue(a, now) ? 'overdue' : 'pending') };
  });
}

export function expireAsks(olderMs, now = Date.now()) {
  const expired = [];
  for (const a of allPending()) {
    const run = json(join(runsDir(), `${a.runId}.json`));
    const terminal = r => r && !['running','queued','parked','waiting','abnormal'].includes(r.status);
    if (now - Date.parse(a.at) < olderMs || !(terminal(run) || isOrphan(run, now))) continue;
    appendFileSync(join(runsDir(), `${a.runId}.asks-expired`), JSON.stringify({id:a.id, at:new Date(now).toISOString(), status:'expired'}) + '\n', {mode:0o600});
    expired.push(a);
  }
  return expired;
}
