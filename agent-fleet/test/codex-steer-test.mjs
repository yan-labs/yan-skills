import { familyOf, resolveCodexModel } from '../src/model-family.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { runCode, isCompleteHandoff } from '../src/code-runner.mjs';
import { appendInbox, watchInbox } from '../src/inbox.mjs';
import { readPidRecord, processCommand } from '../src/pid.mjs';
import { buildBrief, formatBriefHuman } from '../src/brief.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'fleet-codex-steer-'));
const envKeys = ['AGENT_FLEET_RUNS_DIR', 'FLEET_DETACHED_RUN_ID', 'FLEET_CODEX_BACKEND', 'FLEET_STEER_TEST_MODE', 'FLEET_STEER_TEST_TRACE', 'HTTPS_PROXY', 'FLEET_EXPECTED_PROXY', 'CODEX_HOME', 'FLEET_HANDOFF_ACTIVE_MS', 'FLEET_HANDOFF_REMIND_MS', 'FLEET_CODEX_MEMORIES', 'FLEET_CODEX_EFFORT'];
const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
process.env.HTTPS_PROXY = process.env.FLEET_EXPECTED_PROXY = 'http://127.0.0.1:19876';
const mock = join(scratch, 'codex-mock');
writeFileSync(mock, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2), mode = process.env.FLEET_STEER_TEST_MODE;
const trace = value => fs.appendFileSync(process.env.FLEET_STEER_TEST_TRACE, JSON.stringify(value) + '\n');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
trace({ args });
trace({ nodeProxy: process.env.NODE_USE_ENV_PROXY, proxyInherited: process.env.HTTPS_PROXY === process.env.FLEET_EXPECTED_PROXY });
process.on('SIGINT', () => { trace({ signal: 'SIGINT', backend: args[0] }); process.exit(130); });
if (args[0] === 'app-server') {
  // Consume initialize without replying. Exiting before the first write can
  // produce EPIPE instead of the silent exit this case distinguishes from it.
  if (mode === 'silent-exit') {
    process.stdin.once('data', () => process.exit(2));
    return;
  }
  let starts = 0, threads = 0;
  let stopTicks = false;
  const complete = () => {
    send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { totalTokens: 17 } } } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'commentary', text: '处理中' } } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: '任务完成' } } });
    send({ method: 'turn/completed', params: { turn: { id: 'turn-one', status: 'completed' } } });
  };
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line); trace(req);
    if (req.method === 'initialize' && mode.startsWith('app-fail')) return send({ id: req.id, error: { status: 429, message: 'mock capacity' } });
    if (req.method === 'initialize' && mode.startsWith('init-')) {
      const error = mode === 'init-refusal' ? { code: 'content_policy_violation', status: 429 } :
        mode === 'init-capacity' ? { status: 429 } : { code: -32001 };
      return send({ id: req.id, error: { ...error, message: 'fixture' } });
    }
    if (req.method === 'initialize') send({ id: req.id, result: {} });
    if (req.method === 'thread/archive' || req.method === 'thread/unarchive') {
      if (mode === 'archive-fail' && req.method === 'thread/archive') send({ id: req.id, error: { code: -32000, message: 'mock archive failed' } });
      else if (mode === 'reject-active' && req.method === 'thread/unarchive') {
        const dir = require('node:path').join(process.env.CODEX_HOME, 'sessions', '2026', '11', '27');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(require('node:path').join(dir, 'rollout-2026-11-27T09-00-00-thread-one.jsonl'), '');
        send({ id: req.id, error: { code: -32000, message: 'no archived rollout found' } });
      }
      else send({ id: req.id, result: {} });
    }
    if (req.method === 'thread/resume') {
      if (req.params.threadId === 'invalid-thread') send({id:req.id,error:{code:-32000,message:'session not found'}});
      else send({id:req.id,result:{thread:{id:req.params.threadId}}});
    }
    if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id: mode.startsWith('rollover') ? 'thread-' + (++threads) : 'thread-one' } } });
    if (req.method === 'turn/start') {
      starts++;
      const turnId = mode === 'steer-race-complete' && starts > 1 ? 'turn-two' : 'turn-one';
      const inputText = req.params?.input?.map(part => part.text).join('\n') || '';
      send({ id: req.id, result: { turn: { id: turnId } } });
      send({ method: 'turn/started', params: { turn: { id: turnId } } });
      if (mode === 'steer-race-complete' && starts > 1) {
        setTimeout(() => {
          send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: '收到插话：' + inputText } } });
          send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
        }, 25);
        return;
      }
      if (mode.startsWith('rollover')) {
        if (starts === 1 && (mode === 'rollover-ignore' || mode === 'rollover-ignore-handoff')) {
          // 一直在跑工具、从不自己结束回合，也不理交接提醒
          if (mode === 'rollover-ignore-handoff') {
            const yieldFile = require('node:path').join(process.env.AGENT_FLEET_RUNS_DIR, process.env.FLEET_DETACHED_RUN_ID + '.yield');
            fs.writeFileSync(yieldFile, JSON.stringify({ type: 'handoff', next: '继续验证', text: '现状与证据：已完成\n已定决策：不变\n坑与勿重做：无\n剩余目标：补测\n下一步：跑单测', at: Date.now() }));
          }
          let n = 0;
          const tick = setInterval(() => {
            if (stopTicks) return clearInterval(tick);
            send({method:'item/started',params:{item:{id:'tool-' + (++n),type:'commandExecution'}}});
            send({method:'item/completed',params:{item:{id:'tool-' + n,type:'commandExecution'}}});
          }, 30);
        }
        else if (starts === 1) {
          send({method:'item/started',params:{item:{id:'tool-one',type:'commandExecution'}}});
          send({method:'item/completed',params:{item:{id:'tool-one',type:'commandExecution'}}});
          if (mode === 'rollover-token') {
            setTimeout(() => send({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{totalTokens:180000}}}}), 450);
            setTimeout(complete, 1100);
          } else setTimeout(complete, 400);
        }
        else if (mode === 'rollover-stubborn') setTimeout(() => {
          send({method:'item/started',params:{item:{id:'tool-s-' + starts,type:'commandExecution',command:'echo stubborn-' + starts}}});
          send({method:'item/completed',params:{item:{id:'tool-s-' + starts,type:'commandExecution',command:'echo stubborn-' + starts,aggregatedOutput:'stubborn-out-' + starts}}});
          send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'还有部署在跑，不安全'}}});
          send({method:'turn/completed',params:{turn:{id:'turn-one',status:'completed'}}});
        }, 320);
        else if (mode === 'rollover-defer-window') {
          if (starts === 2) setTimeout(() => {
            send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'还有部署在跑，不安全'}}});
            send({method:'turn/completed',params:{turn:{id:'turn-one',status:'completed'}}});
          }, 25);
          else if (starts === 3) setTimeout(() => {
            send({method:'item/started',params:{item:{id:'tool-d-3',type:'commandExecution',command:'echo step-3'}}});
            send({method:'item/completed',params:{item:{id:'tool-d-3',type:'commandExecution',command:'echo step-3',aggregatedOutput:'step-3-ok'}}});
            send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'继续推进步骤'}}});
            send({method:'turn/completed',params:{turn:{id:'turn-one',status:'completed'}}});
          }, 25);
          else { fs.writeFileSync(process.env.FLEET_ROLLOVER_REPORT, '## 结论\nV1｜已过｜完成\n'); setTimeout(complete, 25); }
        }
        else if (starts === 2 && mode === 'rollover-file') setTimeout(() => {
          const file = process.env.FLEET_ROLLOVER_REPORT + '.checkpoint.md';
          fs.writeFileSync(file, '## 现状与证据\n完成一部分\n## 已定决策\n保留\n## 坑与勿重做\n无\n## 剩余目标\n完成任务\n## 下一步\n执行\n安全点：无进行中的外部写入\n');
          send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:'巡检换班，快照在 ' + file}}});
          send({method:'turn/completed',params:{turn:{id:'turn-one',status:'completed'}}});
        }, 25);
        else if (starts === 2) setTimeout(() => {
          const text = mode === 'rollover-bad' ? '不完整'
            : mode === 'rollover-echo' ? '已到安全换会话阈值。必须包含五个标题：现状与证据、已定决策、坑与勿重做、剩余目标、下一步。只有确认没有进行中的外部写入时才写“安全点：无进行中的外部写入”。'
            : '安全点：无进行中的外部写入\n现状与证据：完成一部分\n已定决策：保留\n坑与勿重做：无\n剩余目标：完成任务\n下一步：执行';
          send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text}}});
          send({method:'turn/completed',params:{turn:{id:'turn-one',status:'completed'}}});
        }, 25);
        else { fs.writeFileSync(process.env.FLEET_ROLLOVER_REPORT, '## 结论\nV1｜已过｜完成\n'); setTimeout(complete, 25); }
      }
      if (mode === 'normal' || mode === 'archive-fail') setTimeout(complete, 25);
      if (mode === 'child-completes') {
        send({method:'turn/started',params:{threadId:'child-thread',turn:{id:'child-turn'}}});
        send({method:'thread/tokenUsage/updated',params:{threadId:'child-thread',tokenUsage:{total:{totalTokens:999999}}}});
        send({method:'item/completed',params:{threadId:'child-thread',item:{type:'agentMessage',phase:'final_answer',text:'子任务结论'}}});
        send({method:'turn/completed',params:{threadId:'child-thread',turn:{id:'child-turn',status:'completed'}}});
        setTimeout(complete,100);
      }
      if (mode === 'failed') setTimeout(() => send({ method: 'turn/completed', params: { turn: { id: 'turn-one', status: 'failed', error: { message: 'mock turn failed' } } } }), 25);
      if (mode === 'reject' || mode === 'crash') {
        const orphan = require('node:child_process').spawn(process.execPath, ['-e', '/* codex-orphan-fixture */ setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        trace({ orphanPid: orphan.pid });
      }
    }
    if (req.method === 'turn/interrupt') {
      stopTicks = true;
      send({ id: req.id, result: {} });
      send({ method: 'turn/completed', params: { turn: { id: 'turn-one', status: 'interrupted' } } });
    }
    if (req.method === 'turn/steer') {
      if (mode === 'crash' || mode === 'crash-empty') process.exit(1);
      if (mode === 'refused-steer') return send({ id: req.id, error: { code: 'content_policy_violation', message: 'fixture refusal' } });
      if (mode === 'steer-race-complete') {
        send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: '第一轮刚好结束' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-one', status: 'completed' } } });
        setTimeout(() => send({ id: req.id, error: { code: -32000, message: 'no active turn' } }), 15);
        return;
      }
      if (['reject', 'reject-missing', 'reject-active', 'reject-auth', 'reject-run-failed'].includes(mode)) send({ id: req.id, error: { code: -32000, message: 'mock steer rejected' } });
      else if (mode === 'reject-turn-failed') {
        send({ id: req.id, error: { code: -32000, message: 'mock steer rejected' } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-one', status: 'failed', error: { message: 'mock genuine failure' } } } });
      }
      else { send({ id: req.id, result: {} }); if (!mode.startsWith('rollover')) setTimeout(complete, 25); }
    }
  });
} else {
  let prompt = '';
  process.stdin.on('data', chunk => { prompt += chunk; });
  process.stdin.on('end', () => {
    trace({ prompt });
    if (args.includes('resume') && (args.includes('invalid-thread') || mode === 'reject-missing')) {
      process.stderr.write('session not found\n'); process.exit(1);
    }
    if (args.includes('resume') && mode === 'reject-auth') {
      process.stderr.write('HTTP 401 authentication failed\n'); process.exit(1);
    }
    const complete = () => {
      fs.writeFileSync(args[args.indexOf('-o') + 1], '任务完成');
      send({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 7 } });
    };
    if (mode === 'exec-starting') {
      trace({ execReady: true });
      setTimeout(() => { send({ type: 'thread.started', thread_id: 'thread-one' }); setTimeout(complete, 150); }, 150);
    } else {
      send({ type: 'thread.started', thread_id: 'thread-one' });
      trace({ execReady: true });
      if (mode === 'exec-failed' && !args.includes('resume')) {
        setTimeout(() => { process.stderr.write('mock genuine failure\n'); process.exit(7); }, 300);
      } else if (mode === 'reject-run-failed' && args.includes('resume')) {
        process.stderr.write('session not found during execution\n'); process.exit(7);
      } else if (mode === 'app-fail-slow' || mode === 'exec-slow' || mode.startsWith('reject-')) setTimeout(complete, 300);
      else complete();
    }
  });
}
`);
chmodSync(mock, 0o755);
// Close the kernel pipe while the server stays alive so the next write fails.
const pipeMock = join(scratch, 'pipe-mock');
writeFileSync(pipeMock, `#!/bin/sh
if [ "$1" = app-server ]; then
  read -r request
  exec 0<&-
  echo '{"id":1,"result":{}}'
  exec sleep 30
fi
exec "$(dirname "$0")/codex-mock" "$@"
`, { mode: 0o755 });
process.env.AGENT_FLEET_RUNS_DIR = scratch;

let scenarioNumber = 0;
async function scenario(mode, { backend, say, stop, resume, review = false, low = false, high = false, xhigh = false, max = false, sol = false, luna = false, astra = false, fast = undefined, noFast = false, grant = '', waitFor = 'turn/start' } = {}) {
  const runId = `codex-${++scenarioNumber}-${mode}-${review ? 'review' : 'code'}`;
  process.env.FLEET_DETACHED_RUN_ID = runId;
  // runCode runs in-process here, so register the worker the supervisor would own.
  writeFileSync(join(scratch, `${runId}.json`), JSON.stringify({
    runId, detach: true, status: 'running', childPid: process.pid,
  }));
  process.env.FLEET_STEER_TEST_MODE = mode;
  process.env.FLEET_STEER_TEST_TRACE = join(scratch, `${runId}.trace`);
  if (backend) process.env.FLEET_CODEX_BACKEND = backend;
  else delete process.env.FLEET_CODEX_BACKEND;
  process.env.FLEET_ROLLOVER_REPORT = join(scratch, `${runId}.report`);
  if (mode.startsWith('rollover')) writeFileSync(process.env.FLEET_ROLLOVER_REPORT, '## 结论\nV1｜未过｜未完成\n');
  const rolloverBrief = mode.startsWith('rollover') ? `\n## 验收\nV1 完成任务｜owner：本单\n` : '';
  const pending = runCode({ noContinue: !mode.startsWith('rollover'), reportPath: mode.startsWith('rollover') ? process.env.FLEET_ROLLOVER_REPORT : undefined, prompt: '归类：(a) Codex 编码\nREPORT: /tmp/report\n原任务规则' + rolloverBrief + (grant ? '\n' + grant : ''), cwd: scratch, codexBin: mode === 'pipe-closed' ? pipeMock : mock, resume, review, low, high, xhigh, max, sol, luna, astra, fast, noFast });
  if (say || stop) {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (existsSync(process.env.FLEET_STEER_TEST_TRACE) && readFileSync(process.env.FLEET_STEER_TEST_TRACE, 'utf8').includes(waitFor)) break;
      await delay(10);
    }
    assert(readFileSync(process.env.FLEET_STEER_TEST_TRACE, 'utf8').includes(waitFor), '等待当前 turn 后才插话');
    appendInbox(runId, { type: stop ? 'stop' : 'say', text: say || '' });
  }
  const result = await pending;
  const trace = readFileSync(process.env.FLEET_STEER_TEST_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  return { result, trace, record: readPidRecord(runId) };
}

try {
  const deliveries = [];
  const inbox = watchInbox('inbox-check', entry => deliveries.push(entry), { pollMs: 20 });
  appendInbox('inbox-check', { type: 'say', text: '新指令' });
  inbox.pump(); inbox.pump(); inbox.stop();
  assert.deepEqual(deliveries.map(entry => entry.text), ['新指令']);

  // F1 纯函数单测：拒绝提示词原文复述、顿号罗列、否定安全点与空标题
  assert.equal(isCompleteHandoff('已到安全换会话阈值。必须包含五个标题：现状与证据、已定决策、坑与勿重做、剩余目标、下一步。只有确认没有进行中的外部写入时才写“安全点：无进行中的外部写入”；否则写明未完成操作，不得声称安全。'), false, '复述提示原文不算完整交接');
  assert.equal(isCompleteHandoff('不能写安全点：无进行中的外部写入，因为部署还在跑。\n现状与证据、已定决策、坑与勿重做、剩余目标、下一步都还没写完'), false, '否定安全点与顿号罗列不算完整交接');
  assert.equal(isCompleteHandoff('## 现状与证据\n## 已定决策\n## 坑与勿重做\n## 剩余目标\n## 下一步\n安全点：无进行中的外部写入'), false, '空标题无实质内容不算完整交接');
  assert.equal(isCompleteHandoff('现状与证据：---\n已定决策：...\n坑与勿重做：。\n剩余目标：*\n下一步：-\n安全点：无进行中的外部写入'), false, '纯标点不算实质内容');
  assert.equal(isCompleteHandoff('## 现状与证据\n已完成单测\n## 已定决策\n保留原分支\n## 坑与勿重做\n无\n## 剩余目标\n收尾\n## 下一步\n写报告\n安全点：无进行中的外部写入'), true, 'Markdown 标题格式通过');
  assert.equal(isCompleteHandoff('- **现状与证据**：已完成单测\n- **已定决策**：保留原分支\n- **坑与勿重做**：无新坑\n- **剩余目标**：收尾\n- **下一步**：写报告\n- **安全点**：无进行中的外部写入'), true, '加粗列表格式通过');

  const tokenRollover = await scenario('rollover-token');
  assert.equal(tokenRollover.trace.filter(x => x.method === 'thread/start').length, 2, '令牌越线提前唤醒，不等下次监督采样');
  process.env.FLEET_HANDOFF_ACTIVE_MS = '1';
  const rollover = await scenario('rollover');
  assert.equal(rollover.trace.filter(x => x.method === 'thread/start').length, 2);
  assert.equal(rollover.trace.filter(x => x.method === 'turn/start').length, 3);
  assert.match(JSON.stringify(rollover.trace.filter(x => x.method === 'turn/start')[2]), /剩余目标/);
  assert.ok(rollover.result.sessionStartedAt > Date.parse(rollover.result.startedAt ?? 0) && rollover.result.sessionWaitMs === 0, '换会话后重新计时');
  const rolloverFile = await scenario('rollover-file');
  assert.equal(rolloverFile.trace.filter(x => x.method === 'thread/start').length, 2, '交接单写在本单 checkpoint 文件里也能换会话');
  assert.match(JSON.stringify(rolloverFile.trace.filter(x => x.method === 'turn/start')[2]), /剩余目标/);
  const rolloverEcho = await scenario('rollover-echo');
  assert.equal(rolloverEcho.trace.filter(x => x.method === 'thread/start').length, 1, '复述提示原文不得换会话');
  assert.equal(rolloverEcho.result.handoffDeferrals, 1);
  const rolloverBad = await scenario('rollover-bad');
  assert.equal(rolloverBad.trace.filter(x => x.method === 'thread/start').length, 1, '交接不完整时不换会话');
  assert.equal(rolloverBad.result.handoffError, undefined, '一次不完整只暂缓、不停单');
  assert.equal(rolloverBad.result.handoffDeferrals, 1);
  assert.match(JSON.stringify(rolloverBad.trace.filter(x => x.method === 'turn/start')[2]), /交接暂缓.*在途等待用 fleet park/);
  // F2：暂缓后在 FLEET_HANDOFF_REMIND_MS 冷却期内不立刻再次进交接
  process.env.FLEET_HANDOFF_REMIND_MS = '5000';
  const deferredWindow = await scenario('rollover-defer-window');
  delete process.env.FLEET_HANDOFF_REMIND_MS;
  assert.equal(deferredWindow.trace.filter(x => x.method === 'thread/start').length, 1);
  assert.equal(deferredWindow.result.handoffDeferrals, 1, '冷却期内不应立刻再次进入交接');
  assert.match(JSON.stringify(deferredWindow.trace.filter(x => x.method === 'turn/start')[3]), /继续完成本任务/, '暂缓后下一回合结束应正常续做而非立即交接');
  // F2：冷却期满后再次触发交接，连续三次不安全才停单
  process.env.FLEET_HANDOFF_REMIND_MS = '40';
  const stubborn = await scenario('rollover-stubborn');
  delete process.env.FLEET_HANDOFF_REMIND_MS;
  assert.equal(stubborn.trace.filter(x => x.method === 'thread/start').length, 1);
  assert.ok(/连续三次/.test(stubborn.result.handoffError || ''), `冷却期满连续三次不安全时应报 handoffError：${stubborn.result.handoffError} / ${stubborn.result.continueStop}`);
  assert.equal(stubborn.result.handoffDeferrals, 3);
  process.env.FLEET_HANDOFF_REMIND_MS = '60';
  const ignored = await scenario('rollover-ignore');
  const ignoredHandoff = await scenario('rollover-ignore-handoff');
  delete process.env.FLEET_HANDOFF_REMIND_MS;
  assert.ok(ignored.trace.filter(x => x.method === 'turn/steer').length >= 3, '先提醒三次');
  assert.equal(ignored.trace.filter(x => x.method === 'turn/interrupt').length, 1, '提醒无效后在工具间隙中断一次');
  assert.equal(ignored.trace.filter(x => x.method === 'thread/start').length, 2, '交接后换新会话');
  assert.match(JSON.stringify(ignored.trace.filter(x => x.method === 'turn/start')[1]), /只在回复里输出交接/);
  assert.match(readFileSync(ignored.result.logPath, 'utf8'), /交接提醒三次未响应/);
  assert.equal(ignoredHandoff.trace.filter(x => x.method === 'thread/start').length, 2, '已调 fleet handoff 中断后换新会话');
  const handoffLog = readFileSync(ignoredHandoff.result.logPath, 'utf8');
  assert.match(handoffLog, /执行者已调用 fleet handoff/);
  assert.doesNotMatch(handoffLog, /交接提醒三次未响应/, '已调 fleet handoff 不得再写三次未响应');
  delete process.env.FLEET_HANDOFF_ACTIVE_MS;
  const childCompletes = await scenario('child-completes');
  assert.equal(childCompletes.result.result,'任务完成','child final cannot replace root result');
  assert.equal(childCompletes.result.numTurns,1,'child turn is not counted as our turn');
  assert.equal(childCompletes.result.usage.total.totalTokens,17,'child tokens cannot trigger our handoff');
  assert.equal(childCompletes.result.ok,true);
  delete process.env.FLEET_CODEX_MEMORIES;
  delete process.env.FLEET_CODEX_EFFORT;
  const normal = await scenario('normal', { low: true });
  assert.equal(normal.result.ok, true);
  assert.equal(normal.result.backend, 'codex-app-server');
  assert.equal(normal.result.result, '任务完成');
  assert.equal(normal.result.numTurns, 1);
  assert(readFileSync(normal.result.logPath, 'utf8').trim().split('\n').map(JSON.parse).length > 1, 'app 日志保持 JSONL 行边界');
  assert.equal(normal.result.usage.total.totalTokens, 17);
  const expectedDefault = resolveCodexModel('terra');
  const threadStart = normal.trace.find(entry => entry.method === 'thread/start');
  assert.deepEqual([threadStart.params.cwd, threadStart.params.model, threadStart.params.sandbox, threadStart.params.approvalPolicy], [scratch, expectedDefault, 'danger-full-access', 'never']);
  assert.equal(threadStart.params.serviceTier, undefined);
  assert.equal(normal.result.serviceTier, null);
  const defaultExec = await scenario('normal', { backend: 'exec' });
  assert(!defaultExec.trace.find(entry => entry.args?.[0] === 'exec').args.includes('service_tier="priority"'));
  const noFastApp = await scenario('normal', { noFast: true });
  assert.equal('serviceTier' in noFastApp.trace.find(entry => entry.method === 'thread/start').params, false);
  assert.equal(noFastApp.result.serviceTier, null);
  const noFastExec = await scenario('normal', { backend: 'exec', noFast: true });
  assert(!noFastExec.trace.find(entry => entry.args?.[0] === 'exec').args.some(arg => arg.startsWith('service_tier=')));
  for (const run of [normal, defaultExec]) {
    const args = run.trace.find(entry => entry.args).args;
    assert(args.includes('mcp_servers.node_repl.enabled=false'));
    assert(args.includes('mcp_servers.computer-use.enabled=false'));
    assert(args.includes('features.computer_use=false'));
    assert(args.includes('memories.use_memories=false'));
    assert(args.includes('memories.generate_memories=false'));
  }
  assert(defaultExec.trace.find(entry => entry.args?.[0] === 'exec').args.includes('model_reasoning_effort=high'));
  process.env.FLEET_CODEX_MEMORIES = '1';
  for (const backend of [undefined, 'exec']) {
    const optedIn = await scenario('normal', { backend });
    assert(!optedIn.trace.find(entry => entry.args).args.some(arg => arg.startsWith('memories.')));
    assert.equal(optedIn.record.tier, 'high');
  }
  delete process.env.FLEET_CODEX_MEMORIES;
  const gui = await scenario('normal', { grant: '允许范围：可使用本机已登录 Chrome 验收页面。' });
  assert(!gui.trace.find(entry => entry.args).args.includes('mcp_servers.node_repl.enabled=false'));
  const denied = await scenario('normal', { grant: '允许范围：只读检查，不允许浏览器操作。' });
  assert(denied.trace.find(entry => entry.args).args.includes('mcp_servers.node_repl.enabled=false'));
  const solFastApp = await scenario('normal', { sol: true, fast: true, low: true });
  const solFastStart = solFastApp.trace.find(entry => entry.method === 'thread/start').params;
  assert.equal(familyOf(solFastStart.model), 'sol');
  assert.equal(solFastStart.serviceTier, 'priority');
  assert.equal(solFastApp.trace.find(entry => entry.method === 'turn/start').params.effort, 'low');
  const solFastExec = await scenario('app-fail', { sol: true, fast: true });
  const solFastResume = await scenario('normal', { sol: true, fast: true, resume: 'thread-one' });
  for (const run of [solFastApp, solFastExec, solFastResume]) {
    assert.equal(run.result.ok, true);
    assert.equal(run.record.sol, true);
    assert.equal(run.record.astra, false);
    assert.equal(familyOf(run.record.model), 'sol');
    assert.equal(run.record.serviceTier, 'priority');
    assert.match(readFileSync(run.result.resultPath, 'utf8'), /model: gpt-[\d.]+-sol\nservice_tier: priority/);
    assert.match(formatBriefHuman(buildBrief(run.result)), /service_tier: priority/);
    const args = run.trace.find(entry => entry.args?.[0] === 'exec')?.args;
    if (args) {
      assert.equal(familyOf(args[args.indexOf('-m') + 1]), 'sol');
      assert(args.includes('service_tier="priority"'));
    }
  }
  for (const mode of ['normal', 'app-fail']) {
    const run = await scenario(mode, { sol: true });
    assert.equal(familyOf(run.record.model), 'sol');
    assert.equal(run.record.sol, true);
    assert.equal(run.record.astra, false);
    assert.equal(run.record.serviceTier, null);
    const start = run.trace.find(entry => entry.method === 'thread/start');
    if (start) assert.equal(start.params.serviceTier, undefined);
    const exec = run.trace.find(entry => entry.args?.[0] === 'exec');
    if (exec) assert(!exec.args.includes('service_tier="priority"'));
  }
  for (const mode of ['normal', 'app-fail']) {
    const run = await scenario(mode, { sol: true, noFast: true });
    assert.equal(familyOf(run.record.model), 'sol');
    assert.equal(run.record.serviceTier, null);
    const start = run.trace.find(entry => entry.method === 'thread/start');
    if (start) assert.equal('serviceTier' in start.params, false);
    const exec = run.trace.find(entry => entry.args?.[0] === 'exec');
    if (exec) assert(!exec.args.some(arg => arg.startsWith('service_tier=')));
  }
  for (const mode of ['normal', 'app-fail']) {
    const run = await scenario(mode, { luna: true });
    assert.equal(familyOf(run.result.model), 'sol');
    assert.equal(familyOf(buildBrief({ ...run.result, ok: false }).failureReport.executor), 'sol');
    assert.equal(run.result.serviceTier, null);
    assert.equal(run.record.luna, false);
    assert.equal(run.record.sol, true);
    const start = run.trace.find(entry => entry.method === 'thread/start');
    if (start) { assert.equal(familyOf(start.params.model), 'sol'); assert.equal(start.params.serviceTier, undefined); assert.equal(run.trace.find(entry => entry.method === 'turn/start').params.effort, 'medium'); }
    const exec = run.trace.find(entry => entry.args?.[0] === 'exec');
    if (exec) { assert(exec.args.some(arg => familyOf(arg) === 'sol')); assert(exec.args.includes('model_reasoning_effort=medium')); assert(!exec.args.includes('service_tier="priority"')); }
  }
  const lunaNoFast = await scenario('normal', { luna: true, noFast: true, low: true });
  assert.equal('serviceTier' in lunaNoFast.trace.find(entry => entry.method === 'thread/start').params, false);
  assert.equal(lunaNoFast.trace.find(entry => entry.method === 'turn/start').params.effort, 'low');
  const lunaResume = await scenario('normal', { luna: true, resume: 'thread-one' });
  assert.equal(familyOf(lunaResume.record.model), 'sol');
  assert.equal(lunaResume.record.serviceTier, null);
  await assert.rejects(runCode({ prompt: 'x', luna: true, astra: true }), /不能同用/);
  const lunaHigh = await scenario('normal', { luna: true, high: true });
  assert.equal(lunaHigh.trace.find(entry => entry.method === 'turn/start').params.effort, 'high');
  assert.equal(lunaHigh.record.high, true);
  const solXhigh = await scenario('normal', { sol: true, xhigh: true });
  assert.equal(solXhigh.trace.find(entry => entry.method === 'turn/start').params.effort, 'xhigh');
  assert.equal(solXhigh.record.xhigh, true);
  for (const options of [{ low: true, high: true }, { luna: true, low: true, xhigh: true }, { luna: true, high: true, xhigh: true }, { luna: true, low: true, max: true }, { luna: true, high: true, max: true }, { luna: true, xhigh: true, max: true }]) await assert.rejects(runCode({ prompt: 'x', ...options }), /不能同用/);
  await assert.rejects(runCode({ prompt: 'x', max: true }), /Luna 已停派/);
  await assert.rejects(runCode({ prompt: 'x', luna: true, max: true }), /Luna 已停派/);
  for (const tiers of [{ terra: true, sol: true }, { terra: true, astra: true },
    { sol: true, astra: true }, { sol: true, luna: true }]) {
    await assert.rejects(runCode({ prompt: 'x', ...tiers }), /不能同用/);
  }
  await assert.rejects(runCode({ prompt: 'x', fast: true, noFast: true }), /--fast.*--no-fast/);
  const initial = normal.trace.find(entry => entry.method === 'turn/start');
  assert.equal(initial.params.effort, 'low');
  assert.match(initial.params.input[0].text, /^【行动共识】/);
  assert.match(initial.params.input[0].text, /归类：\(a\) Codex 编码\nREPORT: \/tmp\/report\n原任务规则$/);
  assert.equal(normal.record.threadId, 'thread-one');
  assert.equal(normal.record.backend, 'codex-app-server');
  assert.equal(normal.record.finished, true);
  assert.equal(normal.record.activeTurnId, null);
  assert.equal(normal.trace.find(entry => entry.method === 'thread/archive').params.threadId, 'thread-one');
  assert(normal.trace.findIndex(entry => entry.method === 'thread/archive') < normal.trace.findIndex(entry => entry.signal === 'SIGINT'));
  const archiveFail = await scenario('archive-fail');
  assert.equal(archiveFail.result.ok, true);
  assert.equal(buildBrief(archiveFail.result).verdict, 'ok');
  assert.match(archiveFail.result.fallbacks.join('\n'), /thread\/archive failed: mock archive failed/);
  assert.match(archiveFail.record.fallbacks.join('\n'), /mock archive failed/);

  for (const terminal of [await scenario('failed'), await scenario('stop', { stop: true })]) {
    assert.equal(terminal.result.ok, false);
    assert.equal(terminal.trace.find(entry => entry.method === 'thread/archive').params.threadId, 'thread-one');
  }
  const steered = await scenario('steer', { say: '只写到 3 并停止' });
  const steer = steered.trace.find(entry => entry.method === 'turn/steer');
  assert.equal(steer.params.threadId, 'thread-one');
  assert.equal(steer.params.expectedTurnId, 'turn-one');
  assert.match(steer.params.input[0].text, /^【途中纠偏，不重启】[^\n]*\n只写到 3 并停止$/);
  assert.equal(steered.result.steerCount, 1);
  assert.equal(steered.result.numTurns, 1);
  assert.equal(steered.result.resumeCount, 0);
  assert.equal(steered.result.ok, true);

  const raceComplete = await scenario('steer-race-complete', { say: '回合边界插话' });
  assert.equal(raceComplete.result.ok, true, '插话撞回合结束时不得判失败');
  assert.equal(raceComplete.result.backend, 'codex-app-server', '竞态插话留在同服务下一轮，不退回 exec');
  assert.equal(raceComplete.result.numTurns, 2, '插话必须在下一轮投递');
  assert.equal(raceComplete.trace.filter(entry => entry.method === 'turn/steer').length, 1);
  const raceStarts = raceComplete.trace.filter(entry => entry.method === 'turn/start');
  assert.equal(raceStarts.length, 2);
  assert.equal(raceStarts[1].params.threadId, 'thread-one');
  assert.match(raceStarts[1].params.input[0].text, /回合边界插话/);
  const raceArchives = raceComplete.trace.map((entry, idx) => ({ entry, idx })).filter(({ entry }) => entry.method === 'thread/archive');
  const secondStartIdx = raceComplete.trace.findLastIndex(entry => entry.method === 'turn/start');
  assert.equal(raceArchives.length, 1, '竞态中途不得提前归档线程');
  assert(raceArchives[0].idx > secondStartIdx, '线程只能在下一轮插话完成后归档');
  assert.equal(raceComplete.trace.filter(entry => entry.method === 'thread/unarchive').length, 0);
  assert.equal(raceComplete.trace.filter(entry => entry.args?.[0] === 'exec').length, 0);
  assert.match(readFileSync(raceComplete.result.resultPath, 'utf8'), /收到插话：【途中纠偏，不重启】[^\n]*\n回合边界插话/);
  assert.equal(buildBrief(raceComplete.result).verdict, 'ok');

  for (const mode of ['reject', 'refused-steer', 'reject-turn-failed', 'crash', 'crash-empty']) {
    const run = await scenario(mode, { say: '保留原判' });
    assert.equal(run.result.ok, false, mode);
    assert.equal(run.trace.filter(entry => entry.method === 'turn/steer').length, 1, mode);
    assert.equal(run.trace.filter(entry => entry.method === 'turn/start').length, 1, mode);
    assert.equal(run.trace.filter(entry => entry.args?.[0] === 'exec').length, 0, mode);
    if (mode === 'refused-steer') assert.equal(run.result.failureSignal.code, 'refusal');
    if (mode === 'reject') assert.match(run.result.error, /mock steer rejected/);
    if (mode === 'crash-empty') {
      assert.equal(run.result.resumeBlocked, true, 'crash-empty 必须标记 resumeBlocked');
      assert(run.trace.some(entry => entry.method === 'thread/archive'), 'crash-empty 异常退出后必须归档线程');
      assert.match(run.result.fallbacks.join('\n'), /无法确认旧工具.*--restart/);
    }
    if (mode === 'reject' || mode === 'crash') {
      const orphan = run.trace.find(entry => entry.orphanPid);
      assert(orphan?.orphanPid, `${mode} 必须记录残留工具进程 PID`);
      assert(!processCommand(orphan.orphanPid).includes('codex-orphan-fixture'), `${mode} 必须清理残留工具进程`);
    }
  }

  for (const mode of ['app-fail-slow', 'exec-slow', 'exec-starting']) {
    const deferred = await scenario(mode, { backend: mode === 'app-fail-slow' ? undefined : 'exec', say: '回合结束后收到我', waitFor: 'execReady' });
    assert.equal(deferred.result.ok, true);
    assert.equal(deferred.result.numTurns, 2);
    assert.equal(deferred.result.resumeCount, 1);
    assert(!deferred.trace.some(entry => entry.signal === 'SIGINT' && entry.backend === 'exec'), 'exec 插话不杀进程');
    assert.match(deferred.trace.filter(entry => entry.prompt).at(-1).prompt, /^【途中纠偏，不重启】[^\n]*\n回合结束后收到我$/);
    assert.equal(buildBrief(deferred.result).verdict, 'ok');
  }
  const missingResume = await scenario('reject-missing', { backend: 'exec', waitFor: 'execReady', say: '旧线程不见也要执行这句' });
  assert.equal(missingResume.result.ok, true);
  assert.equal(buildBrief(missingResume.result).verdict, 'ok');
  const missingPrompts = missingResume.trace.filter(entry => entry.prompt).map(entry => entry.prompt);
  assert.equal(missingPrompts.length, 3);
  assert.match(missingPrompts[2], /原任务规则/);
  assert.match(missingPrompts[2], /旧线程不见也要执行这句/);
  assert(!missingResume.trace.filter(entry => entry.args?.[0] === 'exec').at(-1).args.includes('resume'));

  const genuineFailure = await scenario('exec-failed', { backend: 'exec', say: '不能覆盖真实失败', waitFor: 'execReady' });
  assert.equal(genuineFailure.result.ok, false);
  assert.equal(buildBrief(genuineFailure.result).verdict, 'fail');
  assert.equal(genuineFailure.result.progress.exitCode, 7);
  assert.equal(genuineFailure.trace.filter(entry => entry.args?.[0] === 'exec').length, 1);
  assert(!genuineFailure.trace.some(entry => entry.signal === 'SIGINT'));
  assert.match(readFileSync(genuineFailure.result.logPath, 'utf8'), /未投递插话保留在 inbox/);
  for (const mode of ['reject-auth', 'reject-run-failed']) {
    const failedResume = await scenario(mode, { backend: 'exec', waitFor: 'execReady', say: '不能重放真实错误' });
    assert.equal(failedResume.result.ok, false);
    assert.equal(buildBrief(failedResume.result).verdict, 'fail');
    assert.equal(failedResume.trace.filter(entry => entry.args?.[0] === 'exec').length, 2);
  }
  process.env.CODEX_HOME = join(scratch, 'codex-home');
  const found = await scenario('reject-active', { backend: 'exec', resume: 'thread-one' });
  assert.equal(found.result.ok, true);
  assert.match(readFileSync(found.result.logPath, 'utf8'), /已在 sessions 找到 threadId/);
  const active = await scenario('exec-slow', { backend: 'exec', say: '活动 rollout 无需解归档', waitFor: 'execReady' });
  assert.equal(active.result.ok, true);
  assert(!active.trace.some(entry => entry.method === 'thread/unarchive'));
  if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = saved.CODEX_HOME;

  for (const [mode, retries] of [['silent-exit', 0], ['pipe-closed', 1], ['init-refusal', 0], ['init-unknown', 0], ['init-capacity', 1]]) {
    const run = await scenario(mode);
    assert.equal(run.trace.filter(entry => entry.args?.[0] === 'exec').length, retries, mode);
    if (mode === 'silent-exit') assert.match(run.result.error, /exit 2/);
    if (mode === 'init-refusal') assert.equal(run.result.failureSignal.code, 'refusal');
  }
  const appFail = await scenario('app-fail');
  assert.equal(appFail.result.ok, true);
  assert.equal(appFail.result.backend, 'codex-exec');
  assert.equal(appFail.trace.filter(entry => entry.args).length, 2);
  assert.match(appFail.result.fallbacks.join('\n'), /app-server unavailable/);

  const exec = await scenario('normal', { backend: 'exec' });
  assert.equal(exec.result.ok, true);
  assert.equal(exec.trace[0].args[0], 'exec');
  assert.equal(exec.result.result, normal.result.result);
  assert.equal(exec.result.numTurns, 1);
  assert(exec.trace[0].args.includes('danger-full-access'));
  for (const result of [normal.result, steered.result, appFail.result, exec.result]) {
    const brief = buildBrief(result);
    assert.equal(brief.ok, true);
    assert.equal(brief.verdict, 'ok');
    assert.equal(brief.resultPath, result.resultPath);
    assert.equal(brief.logPath, result.logPath);
    assert.match(formatBriefHuman(brief), /ok: true  verdict: ok/);
  }

  const continued = await scenario('normal', { resume: 'thread-one' });
  assert.equal(continued.result.ok, true);
  assert.equal(continued.trace.find(entry => entry.method === 'thread/resume').params.threadId, 'thread-one');
  assert.equal(continued.trace.filter(entry => entry.method).at(-1).method, 'thread/archive');

  const continuedExec = await scenario('normal', { backend: 'exec', resume: 'thread-one' });
  assert.equal(continuedExec.result.ok, true);
  assert.doesNotMatch(continuedExec.trace.find(entry => entry.prompt).prompt, /【行动共识】/);

  const invalid = await scenario('normal', { resume: 'invalid-thread' });
  assert.equal(invalid.result.ok, false);
  assert.match(invalid.result.error, /session not found/);
  assert(!invalid.trace.some(entry => entry.args?.[0] === 'exec'));
  assert.equal(buildBrief(invalid.result).verdict, 'fail');

  const invalidExec = await scenario('normal', { backend: 'exec', resume: 'invalid-thread' });
  assert.equal(invalidExec.result.ok, false);
  assert.match(buildBrief(invalidExec.result).error, /原会话.*session not found/);
  assert.equal(invalidExec.trace.filter(entry => entry.args?.[0] === 'exec').length, 1);

  const review = await scenario('normal', { review: true });
  assert.equal(review.result.ok, true);
  assert.equal(review.result.model, resolveCodexModel('sol'));
  assert.equal(review.result.serviceTier, null);
  assert.equal(review.result.backend, 'codex-app-server');
  assert.equal(review.trace.find(entry => entry.method === 'thread/start').params.sandbox, 'danger-full-access');
  assert.equal(review.trace.find(entry => entry.method === 'thread/start').params.approvalPolicy, 'never');
  assert.match(review.trace.find(entry => entry.method === 'turn/start').params.input[0].text, /临时文件仅写本单指定目录/);
  const reviewSol = await scenario('normal', { review: true, sol: true });
  assert.equal(familyOf(reviewSol.result.model), 'sol');
  const reviewExec = await scenario('normal', { review: true, backend: 'exec' });
  assert.equal(review.trace.find(entry => entry.method === 'turn/start').params.effort, 'medium');
  assert(reviewExec.trace.find(entry => entry.args?.[0] === 'exec').args.includes('model_reasoning_effort=medium'));
  const reviewFallback = await scenario('app-fail', { review: true });
  const reviewResume = await scenario('normal', { review: true, resume: 'thread-one' });
  for (const run of [review, reviewExec, reviewFallback, reviewResume]) {
    assert.equal(run.result.ok, true);
    for (const { args } of run.trace.filter(entry => entry.args?.[0] === 'exec')) {
      assert.equal(args[args.indexOf('--sandbox') + 1], 'danger-full-access');
      assert(!args.includes('read-only'));
    }
    assert.equal(buildBrief(run.result).verdict, 'ok', 'review 不按项目 dirty 状态判 suspect');
    assert(run.trace.some(entry => entry.nodeProxy === '1' && entry.proxyInherited), '保留宿主代理环境并开启 Node 代理支持');
  }
  console.log('PASS - Codex app-server/steer、SIGINT + resume、exec 兜底、元数据及简报桩测试');
} finally {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(scratch, { recursive: true, force: true });
}
