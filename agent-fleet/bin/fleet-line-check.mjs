#!/usr/bin/env node
// Read-only line reconciliation. No status reconciliation, ask expiration or ledger.
import { readFileSync } from 'node:fs';
import { records } from '../src/requests.mjs';
import { deferredMessages } from '../src/inbox.mjs';
import { health } from '../src/health.mjs';
import { detachedState } from '../src/detach.mjs';
import { redactEvidence } from '../src/brief.mjs';
import { queueAnomalies, formatAnomaly } from '../src/queue-reroute.mjs';
import { listOrphanJobs } from '../src/yield.mjs';

const args = process.argv.slice(2);
const opt = key => args[args.indexOf(key) + 1];
if (!args.includes('--line') || !args.includes('--anchor') || !opt('--line') || !opt('--anchor')) {
  console.error('用法: fleet-line-check.mjs --line <线名> --anchor <状态文件>'); process.exit(2);
}
const line = opt('--line');
const source = readFileSync(opt('--anchor'), 'utf8');
// Stop at the next heading, not at an individual line ending.
const block = source.split(/^## 方向锚[^\n]*\n/m)[1]?.split(/^## |^> /m)[0];
if (!block) throw Error('状态文件缺方向锚');
const names = text => (text || '').split(/[、,，]/).map(s => s.trim()).filter(s => /^[\w.-]+$/.test(s));
const anchors = block.split('\n').filter(s => /^- [ACE]\w*\s/.test(s)).map(raw => {
  const [main, ...fields] = raw.split('｜');
  return {raw, id: main.match(/^- (\S+)/)[1], tasks: names(main.split(' — ')[1]),
    due: fields.find(s => s.startsWith('下次必动时间='))?.split('=')[1],
    closed: fields.some(s => /^(已交付|已移交|用户取消|已落实|已作废)/.test(s)),
    replaced: names(fields.find(s => s.startsWith('已接替='))?.split('=')[1]),
    handled: names(fields.find(s => s.startsWith('已处置='))?.split('=')[1])};
});
const all = records();
// Delivery and receipt are separate: count a persisted reply as answered in
// this report, while retaining its unacknowledged mailbox delivery state.
const replied = new Map();
for (const mail of deferredMessages()) {
  if (mail.state === 'corrupt' || !mail.askId) continue;
  const owner = mail.askOwnerId || mail.runId;
  if (!owner) continue;
  if (!replied.has(owner)) replied.set(owner, new Set());
  replied.get(owner).add(mail.askId);
}
const legacy = args.includes('--legacy-names') ? readFileSync(opt('--legacy-names'),'utf8').split(/\r?\n/).filter(n=>/^[\w.-]+$/.test(n)) : [];
const explicit = new Set([...anchors.flatMap(a => [...a.tasks, ...a.replaced, ...a.handled]), ...legacy]);
const selected = r => r.watchLine === line || (!r.watchLine && explicit.has(r.name));
const ids = new Set(all.filter(selected).map(r => r.taskId).filter(Boolean));
const scoped = all.filter(r => selected(r) || (!r.watchLine && r.taskId && ids.has(r.taskId)))
  .sort((a,b) => String(a.startedAt).localeCompare(String(b.startedAt)));
const replaced = new Set(anchors.flatMap(a => a.replaced));
const handled = new Set(anchors.flatMap(a => [...a.handled, ...(a.closed ? a.tasks : [])]));
const terminal = new Set(['done','failed','stopped','cancelled','canceled','timeout']);
const live = [], todo = [], issues = [], unhealthy = new Set();
for (let i=0; i<scoped.length; i++) {
  const r = scoped[i], state = detachedState(r);
  const label = `${r.name}｜${r.runId}｜${state}`;
  if (terminal.has(state)) {
    if (handled.has(r.name)) continue;
    if (['failed','stopped'].includes(state) && (replaced.has(r.name) ||
        scoped.slice(i+1).some(n => n.name === r.name || (r.taskId && n.taskId === r.taskId)))) continue;
    if (state === 'done' && r.review) continue;
    todo.push(`${label}｜结论去向未登记`); continue; // never enumerate terminal asks
  }
  const h = await health({...r,state}, {readOnly:true,reviewRecords:()=>all});
  const asks = h.pending.filter(a => !replied.get(r.runId)?.has(a.id));
  if (['dead','no-progress','orphan','stale-wait','queue-blocked','queue-stale'].includes(h.category) || (h.category !== 'valid-wait' && h.lastProgressMs >= 3600000)) unhealthy.add(r.name);
  live.push(`${label}｜${h.category}｜未答 ${asks.length}｜距进展 ${Math.floor(h.lastProgressMs/60000)}m`);
  if (state === 'blocked' || ['stale-wait','dead','orphan','no-progress','queue-blocked','queue-stale'].includes(h.category) || asks.length) {
    todo.push(`${label}｜${h.category}｜未答 ${asks.length}`);
    if (asks.length) todo.push('  ' + asks.map(a => `${a.kind}:${a.id}${a.overdue ? '(逾期)' : ''}`).join(' '));
  }
}
for (const a of anchors) {
  if (a.closed) continue;
  const hits = scoped.filter(r => a.tasks.includes(r.name));
  const flags = [];
  if (!hits.length && !/→ [ACE]\d/.test(a.raw)) flags.push('未派/零进展');
  if (!a.due || !Number.isFinite(Date.parse(a.due))) flags.push('缺下次必动时间');
  else if (Date.parse(a.due) <= Date.now()) flags.push('逾期');
  if (hits.length && hits.every(r => unhealthy.has(r.name))) flags.push('零进展/异常');
  if (hits.length && hits.every(r => terminal.has(detachedState(r)))) flags.push('无在途，核去向');
  if (flags.length) issues.push(`🔴 ${a.id}｜${flags.join('、')}｜${a.due || '-'}`);
}
// 排队异常按全机列：自动建的单（如 CI 修复）常不在任何线里，只按线看会漏。
for (const a of queueAnomalies()) issues.push(formatAnomaly(a));
for (const o of listOrphanJobs()) {
  const mins = Number.isFinite(o.ageMs) ? Math.floor(o.ageMs / 60000) : '?';
  issues.push(`🔴 孤儿后台作业｜${o.jobId}｜pid=${o.pid ?? '?'}｜父单=${o.parentName || o.parentRunId}(${o.parentStatus})｜运行 ${mins}m｜${o.command || '-'}`);
}
for (const [title, rows] of [['在途单', live], ['待处置单（含未答 ask）', todo], ['锚项零进展或逾期', issues]]) {
  console.log(`## ${title}\n${rows.length ? rows.map(redactEvidence).join('\n') : '无'}`);
}
if (scoped.some(r => !r.watchLine)) console.error('旧 run 未标 watchLine：按锚/历史回放明确单名及 taskId 兜底；未列名旧单须交班回溯补齐。');
