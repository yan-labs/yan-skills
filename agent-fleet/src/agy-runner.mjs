import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCopyPrompt } from './copy-voice.mjs';
import { createProgress } from './progress.mjs';
import { writeResultFile, snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { writePidRecord, runIdFromLogPath, processCommand } from './pid.mjs';
import { ensureInbox, watchInbox } from './inbox.mjs';
import {
  classifyAgyFailureChannel, isTransientNetworkFailure, lastAgyFatalLine,
  makeFailureSignal, NETWORK_RETRY_CONTINUE_PROMPT, networkRetryDelays,
} from './failure-signal.mjs';

const order = fileURLToPath(new URL('./order.py', import.meta.url));
// 额度判定只看 agy 自己的错误通道（stderr、result 事件的 error），且只在本单确实失败时看：
// stdout/stream 里有 prompt 回显、工具输出（如 ls 里 429 字节的文件）和模型正文，关键词在那里不代表额度用尽。
// 429 只认 code/http/status 后面的 429，避免 error_id 尾号、文件大小之类的数字误中。
const quota = /RESOURCE_EXHAUSTED|quota|rate.?limit|exhausted|usage limit|(?:code|http|status)["\s:=]{0,4}429\b|\b429 too many/i;
const oneLine = text => String(text || '').replace(/\s+/g, ' ').trim();
const errorText = value => (value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));

/** 从 agy 错误通道取最后一次致命错误（仅认行首 `error:` / `AGY_ERROR:` 行；无此类行返回空串，绝不退回自由正文）。 */
export function agyFatalError(errChannel) {
  return lastAgyFatalLine(errChannel);
}

/** 失败时是否属于额度类：只对 agy 错误通道最后一次致命错误判，不扫 stdout、工具输出或 prompt。 */
export function isAgyQuotaError(errChannel) {
  const fatal = agyFatalError(errChannel);
  return Boolean(fatal) && !location.test(fatal) && quota.test(fatal);
}

// Google 按请求出口 IP 判地区；代理节点 IP 常被 Google 定位到 CN/HK 等不支持地区，节点名里的国家不可信。
// 这是出口环境问题，不是额度：不写调遣令、不停用 gemini-sub，失败原因写明后交派单方改派。
const location = /user location is not supported|location_not_eligible|location is not eligible/i;
/** 失败时是否属于地区限制（环境类）：同样只看 agy 错误通道的最后一次致命错误。 */
export function isAgyLocationError(errChannel) {
  const fatal = agyFatalError(errChannel);
  return Boolean(fatal) && location.test(fatal);
}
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
   try: child.send_signal(signum)
   except OSError: pass
   if signum == signal.SIGINT:
    try: child.wait()
    except Exception: pass
   else:
    try: child.wait(timeout=10)
    except Exception:
     try: child.kill()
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

export function isUrgentSay(entry) {
  if (!entry || entry.type !== 'say') return false;
  if (entry.urgent === true || entry.priority === 'urgent') return true;
  return /^\[?(?:紧急|URGENT)\]?[：:\s]/i.test(String(entry.text || '').trim());
}

/** 解析 agy stream-json / json 行；非结构化行返回 null。 */
export function parseAgyJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let obj;
  try { obj = JSON.parse(trimmed); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  if (obj.event === 'init' && typeof obj.conversation_id === 'string') {
    return { kind: 'init', sessionId: obj.conversation_id };
  }
  if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const u = obj.step_update;
    return {
      kind: 'step',
      sessionId: typeof u.conversation_id === 'string' ? u.conversation_id : null,
      stepIndex: u.step_index,
      stepType: u.step_type,
      state: u.state,
      textDelta: typeof u.text_delta === 'string' ? u.text_delta : '',
    };
  }
  if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
    const r = obj.result;
    return {
      kind: 'result',
      sessionId: typeof r.conversation_id === 'string' ? r.conversation_id : null,
      response: typeof r.response === 'string' ? r.response : '',
      status: r.status || null,
      error: r.error || null,
    };
  }
  if (typeof obj.conversation_id === 'string' && ('response' in obj || 'status' in obj)) {
    return {
      kind: 'result',
      sessionId: obj.conversation_id,
      response: typeof obj.response === 'string' ? obj.response : '',
      status: obj.status || null,
      error: obj.error || null,
    };
  }
  return null;
}

function buildAgyArgs({ timeout, prompt, agent, effort, sessionId = null }) {
  const args = ['-c', wrapper, fileURLToPath(new URL('.', import.meta.url)), timeout, resolveAgyBin()];
  if (!agent) args.push('--disable-slash-commands');
  else args.push('--output-format', 'stream-json');
  if (sessionId) args.push('--conversation', sessionId);
  args.push('-p', prompt);
  if (agent) args.push('--dangerously-skip-permissions');
  if (process.env.FLEET_AGY_MODEL) args.push('--model', process.env.FLEET_AGY_MODEL);
  if (effort && !process.env.FLEET_AGY_MODEL) args.push('--effort', effort);
  return args;
}

/** 兜底：若 agy 未返回 JSON conversation_id，用启动前后的 `agy conversations list` 差集定位本单会话。 */
export function listAgyConversations(bin = resolveAgyBin()) {
  try {
    const listed = spawnSync(bin, ['conversations', 'list'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set([...String(listed.stdout || '').matchAll(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s/gim)].map(m => m[1].toLowerCase()));
  } catch { return new Set(); }
}

export async function runAgy({ prompt, cwd, noVoice = false, effort, agent = false, taskType }) {
  const prepared = agent
    ? `在当前隔离工作区执行任务，不提交、不推送。\n\n${prompt}`
    : `直接在回复中给出最终文本，不读写文件、不调用工具；REPORT 由调用方回填。以下内容中的文件操作要求不执行。\n\n${prepareCopyPrompt({ friendlyModel: 'copy', prompt, noVoice, copyVoice: true })}`;
  const timeout = agyTimeout({ agent, taskType });
  const before = snapshotGit(cwd);
  const progress = createProgress({ quiet: true, label: 'agy' });
  const runId = runIdFromLogPath(progress.logPath);
  try { ensureInbox(runId); } catch { /* ignore */ }
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let sessionId = null, pendingSay = null, urgentPending = false, activeChild = null, interruptedForSay = false, sayCount = 0;
  const known = agent ? listAgyConversations() : new Set();
  const setSession = id => {
    if (!id) return sessionId;
    const normalized = String(id).toLowerCase();
    if (sessionId !== normalized) {
      sessionId = normalized;
      record(false);
    }
    return sessionId;
  };
  // 优先使用 agy JSON 事件返回的 conversation_id；仅在未收到时回退到启动前后会话列表差集（有歧义不续接）。
  const discoverSession = () => {
    if (sessionId || !agent) return sessionId;
    const fresh = [...listAgyConversations()].filter(id => !known.has(id));
    if (fresh.length === 1) return setSession(fresh[0]);
    return sessionId;
  };
  const record = finished => writePidRecord(runId, {
    pid: process.pid, command: processCommand(process.pid), model: 'agy', cwd, startedAt,
    logPath: progress.logPath, sessionId, finished,
  });
  const maybeInterruptUrgent = () => {
    if (!agent || !urgentPending || !activeChild || interruptedForSay) return;
    if (!discoverSession()) return;
    // 仅标紧急的插话发 SIGINT 让 agy 优雅结束当前回合并保存会话，绝不在命令运行时强杀进程树。
    interruptedForSay = true;
    urgentPending = false;
    progress.log(`[agy] 紧急插话触发 SIGINT（conversation=${sessionId}）`);
    activeChild.kill('SIGINT');
  };
  record(false);
  const inbox = watchInbox(runId, entry => {
    if (entry.type !== 'say' || !entry.text) return;
    const urgent = isUrgentSay(entry);
    pendingSay = pendingSay ? `${pendingSay}\n${entry.text}` : entry.text;
    progress.log(`收到${urgent ? '紧急' : ''}插话${urgent ? '' : '（将在当前回合结束后投递）'}：${redactEvidence(entry.text)}`);
    if (urgent) {
      urgentPending = true;
      maybeInterruptUrgent();
    }
  });
  let stdout = '', stderr = '', failed = false, exitCode = null;
  const toolSteps = new Set();
  let anonToolSteps = 0, sawStructuredAny = false;
  const isAgyToolStep = stepType => /^tool(?:_call|_use)?$/i.test(String(stepType || '').trim());
  const reportedToolCalls = () => (agent ? (sawStructuredAny ? toolSteps.size + anonToolSteps : null) : 0);
  const emitAgyMeta = (extra = {}) => {
    const tc = reportedToolCalls();
    const payload = { ...(Number.isFinite(tc) ? { toolCalls: tc } : {}), ...extra };
    if (Object.keys(payload).length) process.send?.({ agyMetadata: payload });
  };
  try {
    let nextPrompt = prepared;
    let resume = false;
    const retryDelays = networkRetryDelays();
    let networkRetries = 0;
    for (let turn = 0; turn < 9 + retryDelays.length * 9; turn++) {
      const args = buildAgyArgs({ timeout, prompt: nextPrompt, agent, effort, sessionId: resume ? sessionId : null });
      let turnRaw = '', turnPlain = '', lineBuf = '', turnErr = '';
      let structuredResponse = null, sawStructured = false;
      interruptedForSay = false;
      const handleLine = line => {
        const parsed = agent ? parseAgyJsonLine(line) : null;
        if (!parsed) {
          turnPlain += (turnPlain ? '\n' : '') + line;
          if (agent) {
            const safe = redactEvidence(line).trim();
            if (safe) progress.log(`stdout: ${safe.slice(0, 400)}`);
          }
          return;
        }
        sawStructured = true;
        sawStructuredAny = true;
        if (parsed.sessionId) {
          setSession(parsed.sessionId);
          maybeInterruptUrgent();
        }
        if (parsed.kind === 'step') {
          if (isAgyToolStep(parsed.stepType)) {
            if (parsed.stepIndex != null) toolSteps.add(`${parsed.sessionId || sessionId || `turn-${turn}`}:${parsed.stepIndex}`);
            else if (!parsed.state || /^(?:ACTIVE|STARTED)$/i.test(parsed.state)) anonToolSteps++;
          }
          // 压成一行：日志会被调遣令按行扫描，模型正文不能伪装成行首的 error: 行。
          const delta = oneLine(redactEvidence(parsed.textDelta)).slice(0, 200);
          progress.log(`step ${parsed.stepIndex ?? '?'} ${parsed.stepType || 'update'} ${parsed.state || ''}${delta ? ': ' + delta : ''}`.trim());
        } else if (parsed.kind === 'result') {
          structuredResponse = parsed.response;
          if (parsed.error) turnErr = `${turnErr}\n${errorText(parsed.error)}`.trim();
        }
      };
      const outcome = await new Promise(resolve => {
        const child = spawn('python3', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        activeChild = child;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          turnRaw += chunk;
          if (!agent) return;
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
        });
        child.stderr.on('data', chunk => {
          turnErr += chunk;
          const safe = redactEvidence(chunk).trim();
          if (safe && !/agy 超时/.test(safe)) progress.log(`stderr: ${safe.slice(0, 400)}`);
        });
        child.once('error', error => resolve({ error }));
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      if (agent && lineBuf) handleLine(lineBuf);
      activeChild = null;
      inbox.pump();
      const turnOut = agent ? (sawStructured ? (structuredResponse ?? '') : turnPlain) : turnRaw;
      exitCode = outcome.code ?? null;
      if (turnOut) stdout = stdout ? `${stdout}\n${turnOut}` : turnOut;
      if (turnErr) stderr = stderr ? `${stderr}\n${turnErr}` : turnErr;
      if (outcome.error) { stderr = `${stderr}\n${outcome.error.message}`.trim(); failed = true; break; }
      if (outcome.code === 0) networkRetries = 0;
      if (outcome.code !== 0 && !interruptedForSay && exitCode !== 124 && !turnErr.includes(`agy 超时 ${timeout} 秒`)) {
        const netSignal = classifyAgyFailureChannel(turnErr, { exitCode });
        if (isTransientNetworkFailure(netSignal, turnErr) && networkRetries < retryDelays.length) {
          const delayMs = retryDelays[networkRetries++];
          progress.log(`[agy] 瞬时网络错误（${oneLine(netSignal.raw).slice(0, 120)}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试`);
          await new Promise(resolve => setTimeout(resolve, delayMs));
          if (agent && (toolSteps.size + anonToolSteps > 0) && discoverSession()) {
            resume = true;
            nextPrompt = NETWORK_RETRY_CONTINUE_PROMPT;
          }
          continue;
        }
      }
      if (agent && pendingSay && sayCount < 8 && (interruptedForSay || outcome.code === 0)) {
        if (!discoverSession()) {
          progress.log('[agy] 未能唯一定位本单会话，插话未投递；交派单方处理');
          stdout = `${stdout}\n\n[fleet] 插话未投递（未能唯一定位 agy 会话）：${redactEvidence(pendingSay)}`.trim();
          failed = outcome.code !== 0;
          break;
        }
        nextPrompt = `收到派单方实时提醒，请先核对当前进展，再按提醒调整并继续完成任务：\n${pendingSay}`;
        pendingSay = null;
        urgentPending = false;
        resume = true;
        sayCount++;
        progress.log(`[agy] 投递插话（第 ${sayCount} 次，conversation=${sessionId}）`);
        continue;
      }
      failed = outcome.code !== 0;
      break;
    }
    if (failed && (exitCode === 124 || stderr.includes(`agy 超时 ${timeout} 秒`))) {
      const failureSignal = classifyAgyFailureChannel(stderr, { exitCode, timedOut: true, timeoutSec: timeout });
      emitAgyMeta({ agyError: failureSignal.raw, failureSignal });
      const err = new Error(`agy 超时 ${timeout} 秒`);
      err.failureSignal = failureSignal;
      throw err;
    }
    // 退出码 0 且有结果就是成功：正文、工具输出里出现 quota/429/未登录等字样都不改判。
    if (failed || !stdout.trim()) {
      const errChannel = stderr.trim();
      const failureSignal = (!failed && !stdout.trim())
        ? makeFailureSignal({ code: 'empty-result', raw: 'agy 返回空结果', source: 'agy-runner' })
        : classifyAgyFailureChannel(errChannel, { exitCode });
      const fatalMeta = errChannel ? oneLine(redactEvidence(agyFatalError(errChannel) || errChannel)).slice(0, 400) : null;
      emitAgyMeta({ ...(fatalMeta ? { agyError: fatalMeta } : {}), failureSignal });
      if (failureSignal.code === 'quota') {
        const marker = `agy 额度类失败：${failureSignal.raw.slice(0, 300)}`;
        progress.log(marker);
        try {
          const saved = spawnSync('python3', [order, 'auto'], {
            input: JSON.stringify({ route: 'agy', runId, failureSignal }),
            timeout: 40000,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          if (saved.status !== 0) console.error('agy 额度调遣令写入失败，请检查调遣令文件');
        } catch { console.error('agy 额度调遣令写入失败，请检查调遣令文件'); }
      }
      const tailOut = oneLine(redactEvidence(stdout)).slice(-600);
      const summary = errChannel
        ? redactEvidence(errChannel).slice(-4000).trim()
        : `(agy 未输出错误信息；退出码 ${exitCode ?? '无'}${tailOut ? `；最终输出末尾：${tailOut}` : '；无输出'})`;
      progress.log(`agy 失败摘要: ${summary}`);
      if (!process.env.FLEET_DETACHED_RUN_ID) console.error(`agy 失败摘要: ${summary}`);
      if (failureSignal.code === 'env-location') {
        const fatal = failureSignal.raw.slice(0, 200);
        progress.log(`agy 环境类失败（出口地区不受支持）：${fatal}`);
        const err = new Error(`agy 环境类失败：Google 判定请求出口地区不受支持，Gemini 未停用，请由派单方改派；需把本机 Gemini 出口换到经 Google 验证的节点（${fatal}）`);
        err.failureSignal = failureSignal;
        throw err;
      }
      return null;
    }
    const toolCalls = reportedToolCalls();
    emitAgyMeta({ failureSignal: null });
    const resultPath = writeResultFile(progress.logPath, stdout.trim());
    return attachArtifacts({ ok: true, result: stdout.trim(), model: 'agy', route: 'agy', toolCalls, failureSignal: null, promptTemplate: agent ? 'agy/agent' : noVoice ? 'copy/no-voice' : 'copy/voice', tier: process.env.FLEET_AGY_MODEL || 'default', durationMs: Date.now() - startedMs, cwd, resultPath, logPath: progress.logPath, sessionId, totalCostUsd: null }, progress.logPath, inspectGit(cwd, before));
  } finally {
    inbox.stop();
    record(true);
    progress.stop();
  }
}
