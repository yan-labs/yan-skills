// 总管守护：本单（含它接管的旧棒）还有在途子单或未答求助时，回合结束不收尾、不判失败，
// 改为自动挂起等子单；新棒用 adopt 接管旧棒的在途子单，子单之后的求助改投新棒。
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runsDir } from './progress.mjs';
import { records, pendingFor } from './requests.mjs';
import { appendInbox, inboxPath } from './inbox.mjs';
import { isRecordedProcessAlive } from './pid.mjs';

export const LIVE_STATUSES = ['running', 'queued', 'parked', 'waiting'];
const MAX_DEPTH = 8;
const validId = id => typeof id === 'string' && /^[\w.-]+$/.test(id) && id !== '.' && id !== '..';
const pathFor = (id, suffix) => join(runsDir(), `${id}.${suffix}`);
function json(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }
function lines(path) {
  try { return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  catch { return []; }
}
function save(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

/** 记录写着在途且监督进程或执行进程确实还活着；进程都不在的僵尸记录不算在途，免得总管永远等。 */
export function isLiveRecord(rec, isAlive = isRecordedProcessAlive) {
  if (!LIVE_STATUSES.includes(rec?.status)) return false;
  return isAlive(rec.pid, rec.command) || Boolean(rec.childPid && isAlive(rec.childPid, rec.childCommand));
}

export function adoptedRuns(id) {
  if (!validId(id)) return [];
  const runs = json(pathFor(id, 'adopted.json'))?.runs;
  return Array.isArray(runs) ? runs.filter(validId) : [];
}

/** 本单及其递归接管的旧棒。 */
export function lineage(id) {
  const seen = new Set();
  const walk = (current, depth) => {
    if (!validId(current) || seen.has(current) || depth > MAX_DEPTH) return;
    seen.add(current);
    for (const old of adoptedRuns(current)) walk(old, depth + 1);
  };
  walk(id, 0);
  return [...seen];
}

export function liveChildren(id, { all = records(), isAlive } = {}) {
  const owners = new Set(lineage(id));
  return all.filter(r => r.runId !== id && owners.has(r.parentRunId) && isLiveRecord(r, isAlive))
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}

/**
 * 本单此刻不能收尾的原因：在途子单、子单发来还没答复的求助、本单自己发出还没收到答复的求助。
 * 都没有时返回 null。
 */
export function managerHold(id, { all = records(), isAlive } = {}) {
  if (!validId(id)) return null;
  const chain = lineage(id);
  const owners = new Set(chain);
  // 只有派过子单或接管过旧棒的单才算总管；普通单的非阻塞求助不拦收尾，要等就用 ask --wait。
  const manager = chain.length > 1 || all.some(r => r.runId !== id && owners.has(r.parentRunId));
  if (!manager) return null;
  const children = liveChildren(id, { all, isAlive });
  const childAsks = children.flatMap(child => pendingFor(child.runId).filter(a => a.kind !== 'review'));
  // 接管链上旧棒发出、还没答复的求助也算本单待答复（保留原信号所有者 runId）。
  const seen = new Set();
  const ownAsks = chain.flatMap(owner => pendingFor(owner).filter(a => a.kind !== 'review'))
    .filter(a => !seen.has(a.id) && seen.add(a.id));
  if (!children.length && !childAsks.length && !ownAsks.length) return null;
  return { children, childAsks, ownAsks };
}

const sameDir = (a, b) => Boolean(a && b) && resolve(a).replace(/\/+$/, '') === resolve(b).replace(/\/+$/, '');
const label = rec => rec.name ? `${rec.name}（${rec.runId}）` : rec.runId;
const listOf = (items, format, limit = 12) => items.slice(0, limit).map(format).join('、') + (items.length > limit ? ` 等 ${items.length} 个` : '');

export function describeHold(hold) {
  const parts = [];
  if (hold.children.length) parts.push(`在途子单 ${hold.children.length} 个：${listOf(hold.children, label)}`);
  if (hold.childAsks.length) parts.push(`子单未答求助 ${hold.childAsks.length} 条：${listOf(hold.childAsks, a => `${a.runId} 的 ${a.kind}（信号 ${a.id}）`, 6)}`);
  if (hold.ownAsks.length) parts.push(`本单发出待答复 ${hold.ownAsks.length} 条：${listOf(hold.ownAsks, a => `${a.kind}（信号 ${a.id}）`, 6)}`);
  return parts.join('；');
}

/** 子单求助未答时先回到原会话处理，不挂起。 */
export function childAskPrompt(hold) {
  const asks = hold.childAsks.slice(0, 8).map(a => `- ${a.runId}（${a.kind}，信号 ${a.id}）：${String(a.text || '').slice(0, 400)}`).join('\n');
  return `本单仍是在途子单的总管，以下子单求助还没有正式答复：\n${asks}\n逐条核实后用 fleet say <子单runId> "<答复>" --ask <信号ID> 答复并关闭；然后继续总管职责，需要等待时用 fleet park，不要以最终答复结束回合。`;
}

/** 自动挂起：任一在途子单出终态、收到插话或答复、或到时即醒。 */
export function autoParkEntry(hold, timeout = process.env.FLEET_MANAGER_PARK_TIMEOUT || '30m') {
  const conditions = hold.children.map(child => `run:${child.runId}`);
  const until = !conditions.length ? 'reply' : conditions.length === 1 ? conditions[0] : `any:${JSON.stringify(conditions)}`;
  const say = `总管自动挂起已醒（子单出终态、收到答复或到时）。挂起时：${describeHold(hold)}。先用 fleet status 和子单报告核对这些子单的真实终态，验收已结束的子单、答复未答求助，再按 brief 继续总管职责；仍需等待时用 fleet park，不要以最终答复结束回合。`;
  return { type: 'park', until, timeout, say, auto: 'manager', owner: '本单' };
}

/** 从已结束的旧棒沿 successorRunId 找到仍在跑的新棒；找不到就返回原 id。 */
export function resolveSuccessor(id, { isAlive } = {}) {
  let current = id;
  for (let depth = 0; validId(current) && depth < MAX_DEPTH; depth++) {
    const rec = json(pathFor(current, 'json'));
    // 状态仍写 running 但进程已死的旧棒同样转投。
    if (!rec?.successorRunId || !validId(rec.successorRunId) || isLiveRecord(rec, isAlive)) return current;
    current = rec.successorRunId;
  }
  return validId(current) ? current : id;
}

/** 同名重派（relaunch、amend --restart）时，上一棒已结束且留有在途子单或未答求助，就自动接管它。 */
export function previousSameName(currentId, name, { all = records(), isAlive } = {}) {
  if (!name) return null;
  const current = all.find(x => x.runId === currentId);
  if (!current?.cwd) return null;
  // 共享 runs 目录里不同项目可能重名：只认同一工作目录、非复核的上一棒。
  const prev = all.filter(r => r.name === name && r.runId !== currentId && !r.review && sameDir(r.cwd, current.cwd) && !isLiveRecord(r, isAlive) && String(r.startedAt) < String(current.startedAt || '\uffff'))
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  if (!prev) return null;
  const children = all.some(r => lineage(prev.runId).includes(r.parentRunId) && isLiveRecord(r, isAlive));
  return children || pendingFor(prev.runId).length ? prev.runId : null;
}

/**
 * 新棒接管已结束的旧棒：旧棒记录写 successorRunId（子单之后的求助与派单方的答复都改投新棒），
 * 新棒记下接管关系（总管守护把旧棒的在途子单算作本单子单），旧棒子单还没答复的求助补投到新棒收件箱。
 */
export function adopt(currentId, oldIds, { all = records(), isAlive } = {}) {
  if (!validId(currentId)) throw new Error('需要有效的当前 runId（在执行器内运行或指定 --run）。');
  const ids = [...new Set((Array.isArray(oldIds) ? oldIds : [oldIds]).flatMap(v => String(v || '').split(',')).map(v => v.trim()).filter(Boolean))];
  if (!ids.length) throw new Error('用法: fleet adopt <旧棒runId>[,<旧棒runId>...]');
  const adopted = new Set(adoptedRuns(currentId));
  const delivered = new Set(lines(inboxPath(currentId)).filter(e => e.type === 'ask' && e.id).map(e => e.id));
  const summary = { runId: currentId, adopted: [], children: [], redelivered: [], oldAsks: [] };
  for (const ref of ids) {
    // 可写完整 runId，也可写任务名（取同名最近一棒）。
    const here = all.find(r => r.runId === currentId)?.cwd;
    const named = all.filter(r => r.name === ref && r.runId !== currentId && !r.review && (!here || sameDir(r.cwd, here)));
    const oldId = json(pathFor(ref, 'json'))?.runId ? ref
      : named.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0]?.runId || ref;
    if (!validId(oldId) || oldId === currentId) throw new Error(`无效旧棒 runId：${ref}`);
    if (lineage(oldId).includes(currentId)) throw new Error(`${oldId} 已由本单接管链覆盖，不能反向接管。`);
    const rec = json(pathFor(oldId, 'json'));
    if (!rec?.runId) throw new Error(`找不到旧棒 ${oldId} 的状态记录。`);
    if (isLiveRecord(rec, isAlive)) throw new Error(`旧棒 ${oldId} 仍在运行；先 fleet stop 或等它结束再接管。`);
    const prior = rec.successorRunId && rec.successorRunId !== currentId ? json(pathFor(rec.successorRunId, 'json')) : null;
    if (prior && isLiveRecord(prior, isAlive)) throw new Error(`旧棒 ${oldId} 已由在跑的 ${rec.successorRunId} 接管。`);
    save(pathFor(oldId, 'json'), { ...rec, successorRunId: currentId, adoptedAt: new Date().toISOString() });
    adopted.add(oldId);
    summary.adopted.push(oldId);
    summary.oldAsks.push(...pendingFor(oldId).map(a => ({ id: a.id, kind: a.kind, at: a.at })));
  }
  save(pathFor(currentId, 'adopted.json'), { runs: [...adopted], at: new Date().toISOString() });
  const owners = new Set(summary.adopted.flatMap(lineage));
  for (const child of all.filter(r => owners.has(r.parentRunId) && isLiveRecord(r, isAlive))) {
    summary.children.push(child.runId);
    for (const ask of pendingFor(child.runId)) {
      if (delivered.has(ask.id)) continue;
      appendInbox(currentId, { ...ask, type: 'ask' });
      delivered.add(ask.id);
      summary.redelivered.push(ask.id);
    }
  }
  appendFileSync(pathFor(currentId, 'log'), `[agent-fleet] 接管旧棒 ${summary.adopted.join(',')}：在途子单 ${summary.children.length} 个，补投求助 ${summary.redelivered.length} 条\n`);
  return summary;
}
