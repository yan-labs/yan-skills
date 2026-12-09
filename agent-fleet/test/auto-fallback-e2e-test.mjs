import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'handoff-e2e-'));
const src = join(root, 'src'); cpSync(resolve('agent-fleet/src'), src, {recursive:true});
const runs = join(root,'runs'); mkdirSync(runs);
const brief = join(root,'task.brief.md'); writeFileSync(brief, 'fixture');
writeFileSync(join(root,'task.brief.json'), JSON.stringify({task_id:'task-new', attemptId:'attempt',first_attempt_id:'attempt', to:'gemini',model:'apily-neon',review:true}));
const order = join(root,'order.md'); writeFileSync(order, '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n| codex | 正常 | 用户另说 | |\n| apily | 正常 | 用户另说 | |\n');
writeFileSync(join(src,'fleet-go.py'), "import os,sys,json\nopen(os.environ['FLEET_TEST_RECEIPT'],'w').write(json.dumps(sys.argv[1:]))\n");
const cli = join(root,'cli.mjs');
writeFileSync(cli, `import {launchDetached,supervise,waitDetached} from './src/detach.mjs';\nif(process.argv[2]==='__supervise') await supervise(import.meta.filename);\nelse if(process.argv[2]==='execute') { process.send({brief:{ok:false,verdict:'fail',firstRequest402:true,failureSignal:{code:'quota',category:'quota',source:'run-task',raw:'Payment Required',httpStatus:402}},resultText:'402'}); process.disconnect(); }\nelse {let id=await launchDetached(import.meta.filename,['execute'],{cwd:process.env.TEST_ROOT, model:'apily-neon',briefPath:process.env.TEST_BRIEF,name:'fixture',noWait:true}); process.exitCode=await waitDetached(id,{quiet:true,timeout:20});}\n`);
const receipt = join(root,'receipt.json');
const env={...process.env, AGENT_FLEET_RUNS_DIR:runs, AGENT_FLEET_ORDER_FILE:order, TEST_ROOT:root, TEST_BRIEF:brief, FLEET_TEST_RECEIPT:receipt};
const proc=spawnSync(process.execPath,[cli],{env,encoding:'utf8',timeout:30000});
assert.equal(proc.status,0,proc.stderr);
const deadline=Date.now()+15000;
while(!existsSync(receipt)) { if(Date.now()>deadline) throw Error('handoff receipt missing: '+proc.stderr); await new Promise(r=>setTimeout(r,25)); }
const args=JSON.parse(readFileSync(receipt,'utf8')); assert.equal(args[0],'relaunch'); assert.equal(args[args.indexOf('--to')+1],'gpt'); assert(args.includes('--sol'));
console.log('PASS detached SDK failure -> current order -> next executor invocation');
