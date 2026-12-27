import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { briefMetadata, json } from './run-line.mjs';
import { readLedger } from './ledger.mjs';
import { records } from './requests.mjs';
import { redactEvidence } from './brief.mjs';

export function anchorPath(anchor, run) {
  if (anchor || process.env.FLEET_ANCHOR) return anchor || process.env.FLEET_ANCHOR;
  const root = run?.project || briefMetadata(run)?.project || run?.cwd || process.cwd();
  const path = json(resolve(root, '.agent-fleet/project.json'))?.scheduleAnchor;
  if (typeof path === 'string' && path.trim()) return resolve(root, path);
}

export const section = (source, title) => source.split(new RegExp('^## '+title+'[^\\n]*\\n','m'))[1]?.split(/^## |^> /m)[0];
const cells = line => line.trim().replace(/^\||\|$/g,'').split('|').map(s => s.trim().replace(/^(?:[-—]+|无)$/, ''));
const active = r => ['running','queued','waiting','parked','blocked','abnormal'].includes(r?.status);
const done = r => r?.status === 'done' && (!r.verdict || r.verdict === 'ok') &&
  (!r.outcome || r.outcome === 'complete') && (!r.reviewVerdict || r.reviewVerdict === 'pass');

export function schedule(source, { runs = records, ledger = readLedger, ended } = {}) {
  const block = section(source, '排期表(?=[ \\t]*\\r?\\n)');
  if (block == null) return [];
  const [header, ...lines] = block.split('\n').filter(l => l.includes('|'));
  const hint = '排期表需要七列，请按事项、还缺什么、谁在补、排到几点、因为什么、什么情况作废、占哪台机器补齐。';
  if (cells(header || '').map(s => s.split(/[（(]/)[0].trim()).join('|') !== '事项|还缺什么|谁在补|排到几点|因为什么|什么情况作废|占哪台机器') return [hint];
  const out = [], rows = [], latest = new Map();
  for (const line of lines) {
    if (/^[| :\t-]+$/.test(line)) continue;
    const fields = cells(line);
    const [item, need, who, time, why, cancel, host] = fields;
    if (!item || fields.length !== 7) { out.push((item || '未命名事项')+'：'+hint); continue; }
    const names = who.split(/[,，、]/).map(s => s.trim()).filter(Boolean);
    rows.push({item, need, names, time, why, cancel, host});
    for (const name of names) latest.set(name, null);
  }
  if (ended && !ended.some(r => latest.has(r.name))) return out.map(redactEvidence);
  if (latest.size) {
    const add = r => {
      const old = latest.get(r.name);
      if (latest.has(r.name) && (!old || (r.startedAt || '') > (old.startedAt || ''))) latest.set(r.name, r);
    };
    for (const r of ledger(undefined, latest)) add(r);
    for (const r of runs()) add(r);
    for (const r of ended || []) add(r);
  }
  const busy = new Set(), released = new Set();
  const triggered = names => ended?.some(r => names.includes(r.name));
  for (const {host, names} of rows) {
    if (!host.startsWith('运行中')) continue;
    const machine = host.replace(/^运行中[：: ]*/, '');
    if (names.some(n => latest.get(n)?.status === 'running')) busy.add(machine);
    else if (machine && triggered(names)) released.add(machine);
  }
  for (const {item, need, names, time, why, cancel, host} of rows) {
    if (ended && (host.startsWith('运行中') || (!triggered(names) && !released.has(host)))) continue;
    const issues = [], pending = [];
    const fixed = time.startsWith('固定');
    if (time && (!why || !cancel)) issues.push('排到'+time+'，请补'+[!why && '原因', !cancel && '作废条件'].filter(Boolean).join('和'));
    if (need && !names.length) issues.push('还缺'+need+'，没人补，请派单');
    for (const name of names) {
      const r = latest.get(name);
      if (done(r)) continue;
      pending.push(name);
      if (!r) issues.push(name+' 不存在，请核对单名');
      else if (!active(r)) issues.push(name+(r.status === 'stopped' ? ' 已停' : ' 已结束但未通过')+'，请重新安排');
    }
    const ready = !pending.length && (!need || names.length);
    if (ended && !triggered(names) && (!ready || fixed || busy.has(host))) continue;
    if (ended && !pending.length && busy.has(host)) issues.push(host+'表内有单运行，先核对占用');
    if (ended) issues.unshift('等这张单的事：'+item+'；'+(pending.length ? '还缺'+(need || '')+'（'+pending.join('、')+'）' :
      fixed ? '单子已齐，仍须遵守'+time : busy.has(host) ? '前置单已齐' : released.has(host) ? '前置单已齐，请核实机器是否释放' : '条件已齐，可以做了'));
    if (ready && !fixed && !host.startsWith('运行中')) {
      if (time && !ended) issues.push('条件已齐，仍排到'+time+'，请重算时间');
      if (host && !busy.has(host)) issues.push(host+'表内未见占用，请核实能否开工');
    }
    if (issues.length) out.push((ended ? '' : item+'：')+issues.join('；')+(why ? '；原因：'+why : '')+(cancel ? '；作废条件：'+cancel : '')+'。');
  }
  return (out.length || ended ? out : ['没有白等']).map(redactEvidence);
}

export function notifySchedule(events, anchor) {
  const groups = new Map();
  let history, live;
  try {
    for (const run of events) {
      const path = anchorPath(anchor, run);
      if (!path) continue;
      if (!groups.has(path)) groups.set(path, []);
      groups.get(path).push(run);
    }
    const ledger = (_, names) => history ??= readLedger(undefined, groups.size === 1 ? names : undefined);
    const runs = () => live ??= records();
    const prefix = process.env.FLEET_WAIT_PROBE ? '排期提醒 >>' : '';
    for (const [path, ended] of groups) {
      let source;
      try { source = readFileSync(path, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const msg of schedule(source, { ended, ledger, runs })) console.error(prefix + msg);
    }
  } catch (error) { console.error('排期表读取失败，请核对交班文件。', error.code || ''); }
}
