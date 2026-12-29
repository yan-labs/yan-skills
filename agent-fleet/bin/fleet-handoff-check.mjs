#!/usr/bin/env node
// Local transcript only. Report candidate gaps, never claim semantic equivalence.
import { readFileSync } from 'node:fs';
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
