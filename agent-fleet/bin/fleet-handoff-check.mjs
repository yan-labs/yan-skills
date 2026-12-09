#!/usr/bin/env node
// Local transcript only. Report candidate gaps, never claim semantic equivalence.
import { readFileSync } from 'node:fs';
import { redactEvidence } from '../src/brief.mjs';
const [path, anchorPath] = process.argv.slice(2);
if (!path || !anchorPath) { console.error('用法: fleet-handoff-check.mjs <会话.jsonl> <线状态文件>'); process.exit(2); }
const anchor = readFileSync(anchorPath,'utf8').split(/^## 方向锚[^\n]*\n/m)[1]?.split(/^## |^> /m)[0];
if (!anchor) throw Error('缺方向锚');
const user = [], dispatch = new Map();
const ignored = /^(?:\s*(?:【15 分钟巡检】|<system-reminder>|<local-command-|<command-name>|<task-notification>|<context-summary>|<skill|This session is being continued|Message Type:|# AGENTS\.md instructions|【行动共识】))/i;
for (const [i, raw] of readFileSync(path,'utf8').split('\n').entries()) {
  if (!raw.trim()) continue;
  let r; try { r=JSON.parse(raw); } catch { console.error(`无法解析第 ${i+1} 行`); continue; }
  if (r.isMeta || r.isCompactSummary || r.type === 'compact_boundary') continue;
  const m=r.message || r.payload || {};
  const blocks=typeof m.content==='string' ? [{type:'text',text:m.content}] : m.content || [];
  if ((r.type==='user' && m.role==='user') || (r.type==='response_item' && m.type==='message' && m.role==='user')) {
    const text=blocks.filter(b=>['text','input_text'].includes(b.type)).map(b=>b.text).join('\n').trim();
    if (text && !blocks.some(b=>b.type==='tool_result') && !ignored.test(text)) user.push([i+1,text]);
  }
  for (const b of [...blocks, ...(['function_call','custom_tool_call'].includes(m.type) ? [m] : [])]) {
    if (!['tool_use','function_call','custom_tool_call'].includes(b.type)) continue;
    const cmd=JSON.stringify(b.input ?? b.arguments ?? '');
    for (const match of cmd.matchAll(/\bfleet-go\s+(?:new|relaunch)\s+([\w.-]+)/g)) dispatch.set(match[1],i+1);
  }
}
console.log(`用户原话 ${user.length} 条；派单名 ${dispatch.size} 个（静态命令，变量/包装脚本需复核）`);
console.log('## 用户原话未逐字命中锚（语义归属须人工核，不等于已遗漏）');
for (const [i,s] of user) if (!anchor.includes(s)) console.log(`${i}｜${redactEvidence(s.replace(/\s+/g,' ')).slice(0,240)}`);
console.log('## 派单名未归入锚');
for (const [name,i] of dispatch) if (!anchor.includes(name)) console.log(`${i}｜${name}`);
