import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCopyPrompt } from './copy-voice.mjs';
import { createProgress } from './progress.mjs';
import { writeResultFile, snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { writePidRecord, runIdFromLogPath, processCommand, signalProcessTree } from './pid.mjs';
import { ensureInbox, watchInbox } from './inbox.mjs';

const order = fileURLToPath(new URL('./order.py', import.meta.url));
const quota = /quota|rate.?limit|exhausted|\b429\b/i;
const bad = /authentication required|not logged in|unknown model|unrecognized.model|quota|rate.?limit|exhausted|\b429\b/i;
const wrapper = `import fcntl,os,re,signal,subprocess,sys,tempfile,time
sys.path.insert(0,sys.argv[1])
import order
try: order.gate('gemini-sub',warn=lambda x:None)
except order.OrderError as e: sys.stderr.write('agy gate: '+str(e)); sys.exit(75)
limit=max(1,int(os.environ.get('FLEET_AGY_MAX_PARALLEL','1')))
locks=[]
while not locks:
 for i in range(limit):
  lock=open(os.path.join(tempfile.gettempdir(),'fleet-agy.lock' if i == 0 else f'fleet-agy-{i}.lock'),'a')
  try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB); locks.append(lock); break
  except BlockingIOError: lock.close()
 if not locks: time.sleep(0.25)
if locks:
 env={k:v for k,v in os.environ.items() if k.lower() not in ('http_proxy','https_proxy','all_proxy','no_proxy') and not re.search(r'KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL',k,re.I)}
 child=None
 def forward(signum, _frame):
  if child and child.poll() is None:
   try: child.terminate()
   except OSError: pass
  sys.exit(128 + signum)
 signal.signal(signal.SIGTERM, forward)
 signal.signal(signal.SIGINT, forward)
 try:
  child=subprocess.Popen(sys.argv[3:],env=env)
  rc=child.wait(timeout=float(sys.argv[2]))
  sys.exit(rc)
 except subprocess.TimeoutExpired:
  if child and child.poll() is None:
   try: child.kill()
   except OSError: pass
   try: child.wait(timeout=2)
   except Exception: pass
  sys.stderr.write('agy 超时 '+sys.argv[2]+' 秒'); sys.exit(124)
 except OSError as e:
  sys.stderr.write(str(e)); sys.exit(1)`;

function resolveAgyBin() {
  if (process.env.FLEET_AGY_BIN) return process.env.FLEET_AGY_BIN;
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'agy');
    if (existsSync(candidate)) return candidate;
  }
  const home = process.env.HOME || homedir();
  for (const candidate of [join(home, '.local', 'bin', 'agy'), join(home, '.gemini', 'antigravity-cli', 'bin', 'agy')]) {
    if (existsSync(candidate)) return candidate;
  }
  return 'agy';
}

export function agyTimeout({ agent = false, taskType, override = process.env.FLEET_AGY_TIMEOUT_S } = {}) {
  const timeout = override || (taskType === 'research' || (agent && !['copy', 'translation'].includes(taskType)) ? '3600' : '600');
  if (!/^\d+$/.test(timeout) || Number(timeout) <= 0) throw new Error('FLEET_AGY_TIMEOUT_S 必须为正整数');
  return timeout;
}

function buildAgyArgs({ timeout, prompt, agent, effort, sessionId = null, continueSession = false }) {
  const args = ['-c', wrapper, fileURLToPath(new URL('.', import.meta.url)), timeout, resolveAgyBin()];
  if (!agent) args.push('--disable-slash-commands');
  if (sessionId) args.push('--conversation', sessionId);
  else if (continueSession) args.push('--continue');
  args.push('-p', prompt);
  if (agent) args.push('--dangerously-skip-permissions');
  if (process.env.FLEET_AGY_MODEL) args.push('--model', process.env.FLEET_AGY_MODEL);
  if (effort && !process.env.FLEET_AGY_MODEL) args.push('--effort', effort);
  return args;
}

function extractSessionId(chunk) {
  for (const line of String(chunk || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      const id = obj.conversation_id || obj.conversationId || obj.session_id || obj.sessionId;
      if (typeof id === 'string' && /^[\w-]+$/.test(id)) return id;
    } catch { /* 非 JSON 行忽略 */ }
  }
  return null;
}

export async function runAgy({ prompt, cwd, noVoice = false, effort, agent = false, taskType }) {
  const prepared = agent
    ? `在当前隔离工作区执行任务，按 brief 授权范围执行。\n\n${prompt}`
    : `直接在回复中给出最终文本，不读写文件、不调用工具；REPORT 由调用方回填。以下内容中的文件操作要求不执行。\n\n${prepareCopyPrompt({ friendlyModel: 'copy', prompt, noVoice, copyVoice: true })}`;
  const timeout = agyTimeout({ agent, taskType });
  const before = snapshotGit(cwd);
  const progress = createProgress({ quiet: true, label: 'agy' });
  const runId = runIdFromLogPath(progress.logPath);
  try { ensureInbox(runId); } catch { /* ignore */ }
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let sessionId = null, pendingSay = null, activeChild = null, interruptedForSay = false, killTimer = null, sayCount = 0;
  const record = finished => writePidRecord(runId, {
    pid: process.pid, command: processCommand(process.pid), model: 'agy', cwd, startedAt,
    logPath: progress.logPath, sessionId, finished,
  });
  record(false);
  const inbox = watchInbox(runId, entry => {
    if (entry.type !== 'say' || !entry.text) return;
    pendingSay = pendingSay ? `${pendingSay}\n${entry.text}` : entry.text;
    progress.log(`收到插话：${redactEvidence(entry.text)}`);
    if (agent && sessionId && activeChild && !interruptedForSay) {
      interruptedForSay = true;
      const pid = activeChild.pid;
      signalProcessTree(pid, 'SIGTERM');
      killTimer ??= setTimeout(() => {
        if (activeChild?.pid === pid) signalProcessTree(pid, 'SIGKILL');
      }, 1000);
    }
  });
  let stdout = '', stderr = '', failed = false;
  try {
    let nextPrompt = prepared;
    let isFollowUp = false;
    for (let turn = 0; turn < 9; turn++) {
      const args = buildAgyArgs({ timeout, prompt: nextPrompt, agent, effort, sessionId: isFollowUp ? sessionId : null, continueSession: isFollowUp && !sessionId });
      let turnOut = '', turnErr = '';
      interruptedForSay = false;
      const outcome = await new Promise(resolve => {
        const child = spawn('python3', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        activeChild = child;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          turnOut += chunk;
          const found = extractSessionId(chunk);
          if (found && !sessionId) { sessionId = found; record(false); }
          if (agent) {
            const safe = redactEvidence(chunk).trim();
            if (safe) progress.log(safe.slice(0, 400));
          }
        });
        child.stderr.on('data', chunk => {
          turnErr += chunk;
          const safe = redactEvidence(chunk).trim();
          if (safe && !/agy 超时/.test(safe)) progress.log(`stderr: ${safe.slice(0, 400)}`);
        });
        child.once('error', error => resolve({ error }));
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      activeChild = null;
      clearTimeout(killTimer); killTimer = null;
      inbox.pump();
      if (turnOut) stdout = stdout ? `${stdout}\n${turnOut}` : turnOut;
      if (turnErr) stderr = stderr ? `${stderr}\n${turnErr}` : turnErr;
      if (outcome.error) { stderr = `${stderr}\n${outcome.error.message}`.trim(); failed = true; break; }
      if (agent && pendingSay && sayCount < 8 && (interruptedForSay || outcome.code === 0)) {
        nextPrompt = `收到实时提醒/插话，请先核对当前进展并按此调整后继续完成任务：\n${pendingSay}`;
        pendingSay = null;
        isFollowUp = true;
        sayCount++;
        progress.log(`[agy] 投递插话（第 ${sayCount} 次，${sessionId ? `conversation=${sessionId}` : '--continue'}）`);
        continue;
      }
      failed = outcome.code !== 0;
      break;
    }
    const evidence = `${stdout}\n${stderr}`;
    if (quota.test(evidence)) {
      try {
        const saved = spawnSync('python3', [order, 'auto'], { input: JSON.stringify({ route: 'agy', text: evidence }), timeout: 40000, stdio: ['pipe', 'ignore', 'ignore'] });
        if (saved.status !== 0) console.error('agy 额度调遣令写入失败，请检查调遣令文件');
      } catch { console.error('agy 额度调遣令写入失败，请检查调遣令文件'); }
    }
    if (failed && stderr.includes(`agy 超时 ${timeout} 秒`)) throw new Error(`agy 超时 ${timeout} 秒`);
    if (failed || bad.test(evidence) || !stdout.trim()) {
      const summary = redactEvidence(evidence).slice(0, 4000).trim() || '(无输出)';
      progress.log(`agy 失败摘要: ${summary}`);
      if (!process.env.FLEET_DETACHED_RUN_ID) console.error(`agy 失败摘要: ${summary}`);
      return null;
    }
    const resultPath = writeResultFile(progress.logPath, stdout.trim());
    return attachArtifacts({ ok: true, result: stdout.trim(), model: 'agy', route: 'agy', toolCalls: agent ? null : 0, promptTemplate: agent ? 'agy/agent' : noVoice ? 'copy/no-voice' : 'copy/voice', tier: process.env.FLEET_AGY_MODEL || 'default', durationMs: Date.now() - startedMs, cwd, resultPath, logPath: progress.logPath, sessionId, totalCostUsd: null }, progress.logPath, inspectGit(cwd, before));
  } finally {
    inbox.stop();
    clearTimeout(killTimer);
    record(true);
    progress.stop();
  }
}
