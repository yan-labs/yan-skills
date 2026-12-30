import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runsDir } from './progress.mjs';
import { snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { processCommand, signalProcessTree, writePidRecord, writeRunResult } from './pid.mjs';
import { watchInbox } from './inbox.mjs';
import { observeStep } from './rescue.mjs';
import { executorEnv } from './env.mjs';

export const OPENCODE_MODEL = 'opencode:gpullm/deepseek';
export function checkOpenCodeExpiry(now = Date.now()) {
  if (now >= Date.parse('2027-01-02T11:45:00+08:00')) throw new Error('OpenCode 自建 DeepSeek 已于 2027-01-02 11:45（台北时间）到期停用，模型机器已计划删除。');
}

export async function runOpenCode({ prompt, cwd = process.cwd(), resume, opencodeBin = process.env.FLEET_OPENCODE_BIN || (existsSync('/opt/homebrew/bin/opencode') ? '/opt/homebrew/bin/opencode' : 'opencode') }) {
  checkOpenCodeExpiry();
  const workdir = resolve(cwd), startedAt = Date.now();
  mkdirSync(runsDir(), { recursive: true });
  const runId = process.env.FLEET_DETACHED_RUN_ID || `${new Date().toISOString().replace(/[:.]/g, '-')}-opencode`;
  const base = join(runsDir(), runId), logPath = `${base}.log`, resultPath = `${base}.result.md`;
  const before = snapshotGit(workdir);
  let sessionId = resume || null, child, pending = null, result = '', error = null, toolCalls = 0;
  const record = finished => {
    writePidRecord(runId, { pid: process.pid, command: processCommand(process.pid), model: OPENCODE_MODEL, route: OPENCODE_MODEL, cwd: workdir, startedAt: new Date(startedAt).toISOString(), logPath, finished, sessionId, toolCalls });
    process.send?.({ opencodeMetadata: { sessionId, toolCalls, route: OPENCODE_MODEL } });
  };
  const inbox = watchInbox(runId, entry => {
    if (entry.type !== 'say') return;
    pending = pending ? `${pending}\n${entry.text}` : entry.text;
    if (child && sessionId) signalProcessTree(child.pid, 'SIGTERM');
  });
  record(false);
  try {
    let next = prompt;
    do {
      const args = ['run', '--standalone', '--auto', '--format', 'json', '--model', 'gpullm/deepseek'];
      if (sessionId) args.push('--session', sessionId);
      args.push(`工作目录：${workdir}\n所有新建和修改的文件只能在此目录内，报告路径除外。\n\n${next}`);
      child = spawn(opencodeBin, args, { cwd: workdir, env: executorEnv([]), stdio: ['ignore', 'pipe', 'pipe'] });
      process.send?.({ providerPid: child.pid });
      let buffer = '', parseError = null, segmentText = '', reportedError = null;
      const parse = line => {
        if (!line.trim()) return;
        let event;
        try { event = JSON.parse(line); } catch { parseError = 'OpenCode 输出包含非法 JSON'; return; }
        if (event.sessionID && !sessionId) { sessionId = event.sessionID; record(false); }
        if (event.type === 'step_start') observeStep('开始生成');
        if (event.type === 'text' && typeof event.part?.text === 'string') {
          segmentText += event.part.text; result += event.part.text;
          appendFileSync(logPath, redactEvidence(event.part.text)); observeStep('执行者输出');
        } else if (event.type === 'tool_use') {
          toolCalls++; observeStep('工具完成'); record(false);
        } else if (event.type === 'error') reportedError = event.error?.message || 'OpenCode 报错';
      };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { buffer += chunk; const lines = buffer.split('\n'); buffer = lines.pop(); lines.forEach(parse); });
      child.stderr.on('data', chunk => appendFileSync(logPath, redactEvidence(chunk)));
      const outcome = await new Promise(done => { child.once('error', e => done({ error: e.message })); child.once('close', (code, signal) => done({ code, signal })); });
      parse(buffer); child = null; inbox.pump();
      if (pending && sessionId) { next = pending; pending = null; result += '\n\n'; continue; }
      error = reportedError || outcome.error || (outcome.code !== 0 ? `OpenCode 退出：${outcome.code ?? outcome.signal}` : parseError || (!segmentText.trim() ? 'OpenCode 没有返回正文' : null));
      break;
    } while (true);
  } catch (e) { error = e.message; }
  finally { inbox.stop(); if (error) error = redactEvidence(error); writeRunResult(resultPath, result.trim()); record(true); }
  return attachArtifacts({ ok: !error, error, result: result.trim(), model: OPENCODE_MODEL, route: OPENCODE_MODEL, cwd: workdir, sessionId, toolCalls, durationMs: Date.now() - startedAt, resultPath, logPath }, logPath, inspectGit(workdir, before));
}
