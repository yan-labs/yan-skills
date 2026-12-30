#!/usr/bin/env node
// Local transcript only. Report candidate gaps, never claim semantic equivalence.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { records } from '../src/requests.mjs';
function readClosedReadOnly() {
  const wdir = process.env.FLEET_WATCH_DIR || (process.env.AGENT_FLEET_RUNS_DIR ? join(process.env.AGENT_FLEET_RUNS_DIR, '.watch') : join(homedir(), '.agent-fleet', 'watch'));
  const dbPath = join(wdir, 'mailbox.sqlite3');
  if (!existsSync(dbPath)) return {};
  const py = 'import json,sqlite3,sys,pathlib; p=pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro"; c=sqlite3.connect(p,uri=True,timeout=5); print(json.dumps({r[0]:{"disposition":r[1],"at":r[2]} for r in c.execute("SELECT task,disposition,at FROM dispatch_closed")}))';
  const r = spawnSync('python3', ['-c', py, dbPath], { encoding: 'utf8', timeout: 5000 });
  try { return r.status === 0 ? JSON.parse(r.stdout) : {}; } catch { return {}; }
}
if (process.argv[2] === '--stale') {
  const files = process.argv.slice(3);
  if (!files.length) { console.error('用法: fleet-handoff-check.mjs --stale <文件...>'); process.exit(2); }
  const closed = readClosedReadOnly(), openNames = new Set(), closedByName = new Map();
  const noteClosed = (name, row) => { if (name && row?.disposition && (!closedByName.has(name) || (row.at || 0) >= (closedByName.get(name).at || 0))) closedByName.set(name, row); };
  for (const [id, row] of Object.entries(closed)) {
    noteClosed(id, row);
    const m = id.match(/^task-\d{8}-(.+)-[0-9a-f]{8}$/);
    if (m) noteClosed(m[1], row);
  }
  for (const r of records()) closed[r.taskId || r.runId] ? noteClosed(r.name, closed[r.taskId || r.runId]) : r.name && openNames.add(r.name);
  const findings = [];
  for (const file of files) {
    const seen = new Set();
    const report = (ln, kind, target) => { if (!seen.has(`${ln}:${kind}:${target}`)) { seen.add(`${ln}:${kind}:${target}`); findings.push(`过期指向｜${file}:${ln}｜${kind}｜${target}`); } };
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      const ln = i + 1;
      for (const m of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const target = m[1].split(/[?#]/)[0].trim();
        if (!target || /^(?:https?:|mailto:)/i.test(target) || /[*?<>{}$]/.test(target)) continue;
        if (!existsSync(target.startsWith('~/') ? join(homedir(), target.slice(2)) : resolve(dirname(file), target))) report(ln, '相对链接不存在', target);
      }
      for (const m of line.matchAll(/(^|[\s`('（【：:，、；=])(~\/[A-Za-z0-9._/@*+-]+)/g)) {
        const before = line.slice(0, m.index + m[1].length), raw = m[2].replace(/[.,;:)`]+$/, '');
        if (!/[*?<>{}$]/.test(raw) && !/(?:ubuntu|root|admin|ec2-user|[\w.-]+@[\w.-]+)\s+`?$/i.test(before) && !/:\s*$/.test(before.replace(/`$/, '')) && !existsSync(join(homedir(), raw.slice(2)))) report(ln, '路径不存在', raw);
      }
      for (const m of line.matchAll(/(^|[\s`('（【：:，、；=])(\/(?:Users|tmp|private\/tmp)\/[A-Za-z0-9._/*+-]+)/g)) {
        const raw = m[2].replace(/[.,;:)`]+$/, '');
        if (!/[*?<>{}$]/.test(raw) && !existsSync(raw)) report(ln, '路径不存在', raw);
      }
      const stoppedLine = /^\s*(?:\d+\.\s*|-\s*)?(?:\*\*|##\s*)?(?:停下|已停)/.test(line);
      const pausedLine = /^\s*(?:\d+\.\s*|-\s*)?(?:\*\*|##\s*)?(?:待续|挂起待续)/.test(line);
      const stripped = line.replace(/\[[^\]]+\]\([^)]+\)/g, ' ').replace(/(?:~|\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9._@*+-]+)+/g, ' ')
        .replace(/\b[A-Za-z0-9._-]+\.(?:md|tsv|csv|json|jsonl|sh|py|mjs|js|ts|txt|yaml|yml|log|before|after)\b/gi, ' ');
      for (const m of stripped.matchAll(/(?<![A-Za-z0-9_./-])([a-z][a-z0-9_-]{3,})(?![A-Za-z0-9_./-])/g)) {
        const name = m[1], info = closedByName.get(name), before = stripped.slice(0, m.index), after = stripped.slice(m.index + name.length);
        if (!info || openNames.has(name) || stoppedLine || (info.disposition === 'archived' && pausedLine)) continue;
        if (/(?:工作树|worktree|分支|branch|目录|镜像|容器|仓库)\s*`?$/i.test(before)) continue;
        if (/(?:已签|已验收|已结单|已归档|已停|已作废)[（(\s`]*$/.test(before) || /^[）)\s`]*(?:已签|已验收|已结单|已归档|已停|已作废)/.test(after)) continue;
        report(ln, `单已结单(${info.disposition})`, name);
      }
    }
  }
  console.log(findings.length ? findings.join('\n') : `无过期指向｜已核 ${files.length} 个文件`);
  process.exit(findings.length ? 1 : 0);
}
if (process.argv[2] === '--size') {
  // 上限见 skill/references/managers.md「交班文件就是组织目录」。
  const files = process.argv.slice(3);
  if (!files.length) { console.error('用法: fleet-handoff-check.mjs --size <文件...>'); process.exit(2); }
  let over = false;
  for (const file of files) {
    const limit = /(?:^|\/)groups\/[^/]+$/.test(file) ? 1500 : 3000;
    const count = [...readFileSync(file, 'utf8').trim()].length;
    if (count > limit) over = true;
    console.log(`${count > limit ? '超限' : '合格'}｜${count}/${limit} 字｜${file}`);
  }
  process.exit(over ? 1 : 0);
}
const [path, anchorPath, mode] = process.argv.slice(2);
if (!path || !anchorPath) { console.error('用法: fleet-handoff-check.mjs <会话.jsonl> <线状态文件>'); process.exit(2); }
const anchor = readFileSync(anchorPath,'utf8').split(/^## 方向锚[^\n]*\n/m)[1]?.split(/^## |^> /m)[0];
if (!anchor) throw Error('缺方向锚');
const user = [], inherited = [], dispatch = new Map(), dynamic = new Set(); let commands=0;
const ignored = /^(?:\s*(?:【(?:15|30) 分钟巡检】|<system-reminder>|<local-command-|<command-name>|<task-notification>|<context-summary>|<skill|This session is being continued|Message Type:|# AGENTS\.md instructions|【行动共识】))/i;
for (const [i, raw] of readFileSync(path,'utf8').split('\n').entries()) {
  if (!raw.trim()) continue;
  let r; try { r=JSON.parse(raw); } catch { console.error(`无法解析第 ${i+1} 行`); continue; }
  if (r.isMeta || r.isCompactSummary || r.isSidechain || r.type === 'compact_boundary') continue;
  const m=r.message || r.payload || {};
  const blocks=typeof m.content==='string' ? [{type:'text',text:m.content}] : m.content || [];
  if ((r.type==='user' && m.role==='user') || (r.type==='response_item' && m.type==='message' && m.role==='user')) {
    const text=blocks.filter(b=>['text','input_text'].includes(b.type)).map(b=>b.text).join('\n').trim();
    if (text && r.turnOrigin === 'host_synthetic' && /^Background \(from the session that started this one\):/.test(text)) inherited.push(i+1);
    if (text && (!r.turnOrigin || r.turnOrigin === 'human') && (!r.origin?.kind || r.origin.kind === 'human') && r.promptSource !== 'system' && !blocks.some(b=>b.type==='tool_result') && !ignored.test(text)) user.push([i+1,text]);
  }
  for (const b of [...blocks, ...(['function_call','custom_tool_call'].includes(m.type) ? [m] : [])]) {
    if (!['tool_use','function_call','custom_tool_call'].includes(b.type)) continue;
    const payload=b.input ?? b.arguments ?? '';
    const cmd=typeof payload==='string' ? payload : payload.command || payload.cmd || JSON.stringify(payload);
    for (const match of cmd.matchAll(/\bfleet-go\s+(?:new|relaunch)\s+([^\s;|&<>]+)/g)) {
      commands++;
      const name=match[1].replace(/^['"]|['"]$/g,'');
      if (/^[\w.-]+$/.test(name) && !name.startsWith('-')) dispatch.set(name,[...(dispatch.get(name)||[]),i+1]); else dynamic.add(i+1);
    }
  }
}
if (mode === '--names-only') { console.log([...dispatch.keys()].join('\n')); process.exit(0); }
console.log(`用户原话 ${user.length} 条；派单名 ${dispatch.size} 个（命令 ${commands} 次，动态候选 ${dynamic.size} 行）`);
console.log('## 用户原话未逐字命中锚（语义归属须人工核，不等于已遗漏）');
for (const [i,s] of user) if (!anchor.includes(s)) console.log(`${i}｜原话未逐字命中（${s.length} 字；在原 JSONL 核语义，不输出可能含秘密的原文）`);
console.log('## 派单名未归入锚');
const tokens = new Set(anchor.match(/[\w.-]+/g) || []);
for (const [name,lines] of dispatch) if (!tokens.has(name)) console.log(`${[...new Set(lines)].join(',')}｜${name}`);
if (inherited.length) console.log('继承的初始说明行（不计用户原话，需对 A 项）：'+inherited.join('、'));
if (dynamic.size) console.log('动态派单候选行：'+[...dynamic].join('、'));
