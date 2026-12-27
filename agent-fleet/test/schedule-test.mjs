import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { schedule } from '../src/schedule.mjs';

const header = `## 排期表
|事项|还缺什么|谁在补（单名，多个用逗号）|排到几点|因为什么|什么情况作废|占哪台机器|
|---|---|---|---|---|---|---|
`;
const done = {name:'audit',status:'done',verdict:'ok',outcome:'complete'};
const check = (row, extra={}) => schedule(header+row, { ledger:()=>[done], runs:()=>[], ...extra }).join('\n');
assert.deepEqual(schedule('## 方向锚', {ledger:assert.fail,runs:assert.fail}), []);
assert.equal(check('|长连接|预发|audit|固定 02:30|会断线|改为无损|国内|'), '没有白等');
assert.match(check('|长连接|预发|audit|固定 02:30|||国内|'), /补原因和作废条件/);
assert.match(check('|缺列|预发|'), /七列/);
assert.match(check('|换钥|预发||||||'), /没人补/);
assert.match(check('|网页|审查|typo|||||'), /typo 不存在/);
const web = '|网页|审查|audit|明早|机器忙|机器释放|国内|';
assert.match(check(web), /条件已齐.*表内未见占用.*机器释放/);
assert.match(check(web,{ledger:()=>[{...done, reviewVerdict:'fail'}]}), /未通过/);
assert.match(check(web,{runs:()=>[{...done, startedAt:'2026',status:'stopped'}]}), /已停/);
const runs = ()=>[{name:'roll',status:'running'}];
assert.doesNotMatch(check(web+'\n|发布|观察|roll||||运行中：国内|',{runs}), /未见占用/);
assert.match(check(web+'\n|发布|观察|roll||||运行中：国内|',{ended:[{...done,name:'roll'}]}), /网页.*核实机器是否释放/);
assert.match(check(web.replace('audit','audit，roll'), {runs, ended:[done]}), /等这张单的事：网页；还缺.*roll/);
assert.equal(check(web, {ended:[{name:'other'}],ledger:assert.fail}), '');
const dir = mkdtempSync(join(tmpdir(),'schedule-'));
try {
  mkdirSync(join(dir,'.agent-fleet'));
  writeFileSync(join(dir,'.agent-fleet/project.json'),JSON.stringify({scheduleAnchor:'handoff.md'}));
  writeFileSync(join(dir,'handoff.md'),header+web);
  writeFileSync(join(dir,'audit.json'),JSON.stringify({...done,runId:'audit',detach:true,line:'demo',dispatchOwner:'demo-owner',project:dir,startedAt:new Date().toISOString(),finishedAt:new Date().toISOString()}));
  const cli = fileURLToPath(new URL('../bin/agent-fleet.mjs',import.meta.url));
  const env = {...process.env,HOME:dir,FLEET_WATCH_DIR:join(dir,'watch'),FLEET_OWNER:'demo-owner',FLEET_SLOT_RUN_ID:'',FLEET_DETACHED_RUN_ID:'',AGENT_FLEET_RUNS_DIR:dir,FLEET_ANCHOR:'',AGENT_FLEET_LEDGER:join(dir,'ledger')};
  for (const args of [['--any','audit'],['audit'],['--line','demo','--interval','0','--anchor='+join(dir,'handoff.md')]]) {
    const res = spawnSync(process.execPath,[cli,'wait',...args,'--timeout','3'],{env,encoding:'utf8',timeout:8000});
    assert.match(res.stderr,/等这张单的事：网页；条件已齐，可以做了/);
    if (args.length>1) assert.equal(JSON.parse(res.stdout).event,'terminal');
  }
} finally { rmSync(dir,{recursive:true,force:true}); }
console.log('排期检查和终态提醒通过');
