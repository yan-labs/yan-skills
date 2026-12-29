import { observeStep } from './rescue.mjs';
import { executorEnv } from './env.mjs';
import { triageAgySettings, triageCommandBlock } from './triage-command.mjs';
import { interruptionRetries } from './interruption.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCopyPrompt } from './copy-voice.mjs';
import { createProgress } from './progress.mjs';
import { writeResultFile, snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { collectDescendantPids, readPidPpidTable, patchPidRecord, readPidRecord, writePidRecord, runIdFromLogPath, processCommand } from './pid.mjs';
import { ensureInbox, watchInbox } from './inbox.mjs';
import { onProcessSignal } from './signals.mjs';
import { SCOPE_LOCK } from './scope.mjs';
import { readYield } from './yield.mjs';
import { liveChildren, adopt } from './manager-guard.mjs';
import { parkSdkTurn } from './sdk-park.mjs';
import { parkWaitReason, reportContinuation, CONTINUE_ACTION } from './code-continue.mjs';
import { createLiveAuth } from './live-auth.mjs';
import { acceptanceResult, conclusionLine } from './verdict.mjs';
import { fleetEvent } from './timeline.mjs';
import { releaseParentSlot } from './queue.mjs';
import { DEFAULT_AGY_MAX_PARALLEL, agyMaxParallel, isAgyHeliumModel } from './executor-caps.mjs';
import {
  IDLE_PROMPT, INTERRUPTION_PROMPT, interruptedExit, hasRefusalOrAuthEvidence, classifyAgyFailureChannel, isTransientNetworkFailure, lastAgyFatalLine,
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
export { DEFAULT_AGY_MAX_PARALLEL, agyMaxParallel };

// 只映射显式 agy-* 简写；绝不把 claude-sonnet / claude-opus 收进 agy 别名，
// 否则会劫持 models.config.json 里的 Anthropic 官方端点（fleet sonnet / fleet opus / --to claude）。
const AGY_MODEL_ALIASES = Object.freeze({
  'agy-sonnet': { base: 'claude-sonnet-5-5', defaultTier: 'high', allowed: ['low', 'medium', 'high'] },
  'agy-opus': { base: 'claude-opus-5-5', defaultTier: 'high', allowed: ['low', 'medium', 'high'] },
  'agy-carbon': { base: 'gemini-4-carbon', defaultTier: 'medium', allowed: ['low', 'medium', 'high'] },
  'agy-neon': { base: 'gemini-4-neon', defaultTier: 'high', allowed: ['low', 'medium', 'high', 'xhigh'] },
  'agy-helium': { base: 'gemini-helium', defaultTier: 'xhigh', allowed: ['xhigh'] },
});
const AGY_CLAUDE_MODEL_RE = /^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$/;
const AGY_GEMINI_MODEL_RE = /^(?:gemini-4-(?:neon|hydrogen)-(?:low|medium|high|xhigh)|gemini-4-carbon-(?:low|medium|high))$/;

/** 解析 agy 原生模型名或简写。Helium 固定使用 xhigh。 */
export function resolveAgyModel(model, effort = null) {
  const raw = String(model ?? '').trim();
  if (!raw) return null;
  if (Object.hasOwn(AGY_MODEL_ALIASES, raw)) {
    const spec = AGY_MODEL_ALIASES[raw];
    const req = String(effort ?? '').trim().toLowerCase();
    const tier = spec.allowed.includes(req)
      ? req
      : (req === 'xhigh' && spec.allowed.includes('high') ? 'high' : spec.defaultTier);
    return `${spec.base}-${tier}`;
  }
  if (isAgyHeliumModel(raw)) return 'gemini-helium-xhigh';
  if (AGY_CLAUDE_MODEL_RE.test(raw) || AGY_GEMINI_MODEL_RE.test(raw)) return raw;
  return null;
}

const SEAT_PREFIX = '__FLEET_AGY_SEAT__ ';
const wrapper = `import fcntl,os,re,signal,subprocess,sys,tempfile,time
sys.path.insert(0,sys.argv[1])
import order
try: order.gate('gemini',override=(os.environ.get('FLEET_ORDER_OVERRIDE') or None),warn=lambda x:None,model=(os.environ.get('FLEET_AGY_GATE_MODEL') or None))
except order.OrderError as e: sys.stderr.write('agy gate: '+str(e)+'\\n'); sys.exit(75)
raw_inflight=(os.environ.get('FLEET_AGY_MAX_INFLIGHT') or '').strip()
try: limit=max(1,int(raw_inflight)) if raw_inflight else ${DEFAULT_AGY_MAX_PARALLEL}
except ValueError: limit=${DEFAULT_AGY_MAX_PARALLEL}
raw_legacy=(os.environ.get('FLEET_AGY_MAX_PARALLEL') or '').strip()
if raw_legacy:
 try: limit=min(limit, max(1,int(raw_legacy)))
 except ValueError: pass
locks=[]; seat=None; queued_at=None; child=None; got_sig=None; armed_alarm=False
def forward(signum, _frame):
 global got_sig, armed_alarm
 got_sig=signum
 if child is None:
  sys.exit(128 + signum)
 if child.poll() is None:
  try: child.send_signal(signum)
  except OSError: pass
  if signum != signal.SIGINT and not armed_alarm:
   armed_alarm=True
   signal.alarm(10)
def force_kill(_signum, _frame):
 if child is not None and child.poll() is None:
  try: child.kill()
  except OSError: pass
signal.signal(signal.SIGTERM, forward)
signal.signal(signal.SIGINT, forward)
signal.signal(signal.SIGALRM, force_kill)
wait_step=0.25
while not locks:
 for i in range(limit):
  lock=open(os.path.join(tempfile.gettempdir(),'fleet-agy.lock' if i == 0 else f'fleet-agy-{i}.lock'),'a')
  try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB); locks.append(lock); seat=i; break
  except BlockingIOError: lock.close()
 if not locks:
  if queued_at is None:
   queued_at=time.monotonic()
   sys.stderr.write(f'__FLEET_AGY_SEAT__ queued limit={limit}\\n')
   sys.stderr.flush()
  time.sleep(wait_step)
  wait_step=min(1.0, wait_step * 1.5)
waited_ms=int((time.monotonic()-queued_at)*1000) if queued_at is not None else 0
sys.stderr.write(f'__FLEET_AGY_SEAT__ acquired slot={seat} limit={limit} waitedMs={waited_ms}\\n')
sys.stderr.flush()
if queued_at is not None and os.environ.get('FLEET_AGY_WAIT_FOR_SLOT') == '1':
 if sys.stdin.readline() != 'run'+chr(10):
  sys.exit(1)
if locks:
 env={k:v for k,v in os.environ.items() if k.lower() not in ('http_proxy','https_proxy','all_proxy','no_proxy') and not re.search(r'KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL',k,re.I)}
 try:
  child=subprocess.Popen(sys.argv[2:],env=env,stdin=subprocess.DEVNULL)
  if os.environ.get('FLEET_DETACHED_RUN_ID'): os.write(3,str(child.pid).encode())
  rc=child.wait()
  signal.alarm(0)
  sys.exit(128 + got_sig if got_sig is not None else (128 - rc if rc < 0 else rc))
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

export const DEFAULT_AGY_IDLE_TIMEOUT_S = '1200';
/** 无输出空闲超时秒数（默认 1200 秒 = 20 分钟；0 表示不限）。去掉墙钟硬超时，只要持续有输出就不杀。 */
export function agyIdleTimeout({ override } = {}) {
  const raw = override !== undefined
    ? String(override ?? '').trim()
    : String(process.env.FLEET_AGY_IDLE_TIMEOUT_S ?? process.env.FLEET_AGY_TIMEOUT_S ?? '').trim();
  const timeout = raw || DEFAULT_AGY_IDLE_TIMEOUT_S;
  if (!/^\d+$/.test(timeout)) throw new Error('FLEET_AGY_IDLE_TIMEOUT_S 必须为非负整数');
  return timeout;
}

export function agyTimeout(opts = {}) {
  return agyIdleTimeout(opts);
}

export function isUrgentSay(entry) {
  if (!entry || entry.type !== 'say') return false;
  if (entry.urgent === true || entry.priority === 'urgent') return true;
  // 收件箱会在原文前加一行「持久消息」登记说明，越过它再看开头。
  return /^(?:(?:本棒|旧棒 \S+) 的持久消息。[^\n]*\n)?\[?(?:紧急|URGENT)\]?[：:\s]/i.test(String(entry.text || '').trim());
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
      toolInfo: u.tool_info,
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

function buildAgyArgs({ prompt, agent, handoff, effort, model = null, sessionId = null, triage }) {
  const args = ['-c', wrapper, fileURLToPath(new URL('.', import.meta.url)), resolveAgyBin()];
  if (!agent) args.push('--disable-slash-commands');
  else args.push('--output-format', 'stream-json');
  if (sessionId) args.push('--conversation', sessionId);
  args.push('-p', prompt);
  if (handoff) args.push('--mode', 'plan', '--sandbox', '--disable-slash-commands');
  else if (agent) args.push('--dangerously-skip-permissions');
  if (triage) args.push('--no-server', '--disable-slash-commands', '--settings', JSON.stringify(triageAgySettings(triage)));
  if (model) args.push('--model', model);
  if (effort && !model) args.push('--effort', effort);
  return args;
}

/** 兜底：若 agy 未返回 JSON conversation_id，用启动前后的 `agy conversations list` 差集定位本单会话。 */
export function listAgyConversations(bin = resolveAgyBin()) {
  try {
    const listed = spawnSync(bin, ['conversations', 'list'], { env: executorEnv(), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set([...String(listed.stdout || '').matchAll(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s/gim)].map(m => m[1].toLowerCase()));
  } catch { return new Set(); }
}

/** 仅识别 agy 明确的会话缺失/不可恢复错误，绝不把额度、登录、地区、网络或模型请求错误误判成会话丢失。 */
export function isMissingAgyConversation(errText, sessionId = null) {
  const text = String(errText || '');
  if (!text.trim()) return false;
  const sig = classifyAgyFailureChannel(text, { exitCode: 1 });
  if (['quota', 'auth', 'env-location', 'network', 'timeout'].includes(sig.code)) return false;
  const escaped = sessionId ? String(sessionId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
  if (escaped && new RegExp(`(?:conversation|session)[^\\r\\n]{0,40}${escaped}[^\\r\\n]{0,40}(?:not found|does not exist|missing|expired|unavailable|corrupt|invalid|cannot be resumed)`, 'i').test(text)) {
    return true;
  }
  return /(?:conversation|session)\s+(?:"[^"]+"\s+|'[^']+'\s+)?(?:not found|does not exist|missing|expired|corrupt(?:ed)?)|(?:failed to (?:load|resume|restore|open)|cannot resume|unable to (?:load|resume))\s+(?:the\s+)?(?:conversation|session)|no conversation found/i.test(text);
}

function readOptionalText(cwd, path) {
  if (!path) return '';
  try { return readFileSync(resolve(cwd, path), 'utf8'); } catch { return ''; }
}

const checkpointPathFor = reportPath => reportPath ? reportPath.replace(/\.md$/i, '') + '.checkpoint.md' : null;

const changedText = (current, initial) => (current === initial ? '' : current);

function buildParkCheckpoint({ assistant, checkpoint, report }) {
  const excerpt = value => redactEvidence(value).trim().slice(-4000);
  return [
    assistant && `停靠前最后一回合回复：\n${excerpt(assistant)}`,
    checkpoint && `本次运行更新过的交接单（需核对时效）：\n${excerpt(checkpoint)}`,
    report && `本次运行更新过的报告（需核对时效）：\n${excerpt(report)}`,
  ].filter(Boolean).join('\n\n') || '没有可用的进展摘要；从已有产物和外部状态查起，不从头重跑。';
}

function buildCheckpointContinuationPrompt(basePrompt, checkpoint, wakePrompt, laterReplies = []) {
  const updates = laterReplies.length ? `\n\n随后插话：\n${laterReplies.join('\n\n')}` : '';
  return `${basePrompt}\n\n会话记录不可用，以下是截至停靠回合的检查点。沿用原授权；先核对已有产物与外部操作状态，不要重做已完成或在途的操作。\n${checkpoint}\n\n本次唤醒：\n${wakePrompt}${updates}`;
}

const AGY_WAIT_RULE = '外部等待先完成独立事项；用 fleet park --until <条件> --say <醒后首动作> 登记（长命令用 fleet bg）。登记成功后结束当前模型回合，可在最后的回复简记已完成事项和勿重做的操作，供会话记录丢失时续接；不再发起新工作或写最终部分完成。不要自行 sleep 轮询。';

// 每回合都会重发整段对话，所以一回合里并行做完所有独立的搜索、读和改（2026-12-20 省额度）。
const AGY_BATCH_RULE = '高效工作：每回合都会重发整段对话，所以每回合并行发出接下来需要的所有独立搜索、读文件和改写；需要的文件同一回合一次读完（读整文件或大段）；所有文件改动同一回合完成。shell 里有依赖的步骤用 && 串联、独立检查用 ; 串联，让执行、验证和状态检查在一条命令里完成；命令失败先修完所有报错再重跑。绝不一回合只调一个工具，不重复已做过的搜索、不重读没变过的内容；但不为省回合跳过必要检查，没有新改动不重跑已通过的测试。';

// 长会话上限：一个 agy 会话里工具调用超过阈值就在工具间隙结束，带报告与交接单开新会话接手（2026-12-20）。
// 每回合重发整段对话，180 回合的会话累计约 4900 万 token；换新会话把上下文清回起点。
export const AGY_MAX_SESSION_STEPS = Math.max(20, Number(process.env.FLEET_AGY_MAX_SESSION_STEPS) || 120);
const AGY_MAX_ROTATIONS = 8;
const agySessionRule = checkpointPath => `会话长度有上限：单个会话工具调用约 ${AGY_MAX_SESSION_STEPS} 次后会被结束并换新会话接手。每完成一个阶段就把已完成事项、关键结论、下一步和勿重做的操作写进${checkpointPath ? `交接单 ${checkpointPath}` : ' REPORT'}，新会话只能看到这些。`;

export function buildRotationPrompt(basePrompt, checkpoint, rotation) {
  return `${basePrompt}\n\n上一会话已达长度上限（第 ${rotation} 次换班），由你在新会话接手。沿用原授权；先读报告、交接单和工作区现状（git status / 已有产物），核对后从断点继续，不重做已完成或在途的操作。\n${checkpoint}`;
}

export async function runAgy({ prompt, cwd, noVoice = false, effort, model = null, agent = false, handoff = false, taskType, reportPath, attachedRunId, resume: originalSession, resumedFrom, triage }) {
  const timeout = agyIdleTimeout();
  const envModel = process.env.FLEET_AGY_MODEL;
  const selectedModel = resolveAgyModel(model, effort)
    || (isAgyHeliumModel(envModel) ? resolveAgyModel(envModel) : null);
  const effectiveModel = selectedModel || envModel;
  const displayModel = selectedModel ? `agy:${selectedModel}` : 'agy';
  const effectiveTier = effectiveModel || 'default';
  const before = snapshotGit(cwd);
  const progress = createProgress({ quiet: true, label: displayModel, attachedRunId });
  const runId = runIdFromLogPath(progress.logPath);
  const fleetPark = Boolean(agent && runId && runId === process.env.FLEET_SLOT_RUN_ID && !process.env.FLEET_DETACHED_BATCH);
  const effectiveReportPath = reportPath ?? prompt.match(/^REPORT:[ \t]*(.+)$/m)?.[1]?.trim() ?? null;
  const workspaceRule = triage && !triage.readonly
    ? '在派单给出的隔离工作区执行。提交、推送与发布遵守本单结构化授权。'
    : '在当前隔离工作区执行任务，不提交、不推送。';
  const prepared = handoff ? prompt : agent
    ? (fleetPark
      ? `${workspaceRule}\n${SCOPE_LOCK}\n${AGY_BATCH_RULE}\n${agySessionRule(checkpointPathFor(effectiveReportPath))}\n${AGY_WAIT_RULE}\n\n${prompt}`
      : `${workspaceRule}\n${SCOPE_LOCK}\n${AGY_BATCH_RULE}\n${agySessionRule(checkpointPathFor(effectiveReportPath))}\n\n${prompt}`)
    : `直接在回复中给出最终文本，不读写文件、不调用工具；REPORT 由调用方回填。以下内容中的文件操作要求不执行。\n\n${prepareCopyPrompt({ friendlyModel: 'copy', prompt, noVoice, copyVoice: true })}`;
  try { ensureInbox(runId); } catch { /* ignore */ }
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const readReport = () => readOptionalText(cwd, effectiveReportPath);
  const checkpointPath = checkpointPathFor(effectiveReportPath);
  const initialCheckpoint = fleetPark ? readOptionalText(cwd, checkpointPath) : '';
  const initialReport = fleetPark ? readReport() : '';
  // 启动时记下派单正文与 grants；续做判定前经 liveAuth 重读最新一版（src/live-auth.mjs）。
  const liveAuth = createLiveAuth({ prompt });
  const nudgePartial = Boolean(!triage && fleetPark && effectiveReportPath && process.env.FLEET_NO_CONTINUE !== '1');
  let triageBlocker;
  let sessionId = originalSession || null, pendingSay = null, urgentPending = false, activeChild = null, interruptedForSay = false, sayCount = 0;
  let stopRequested = false, signalName = null, parked = false, wakeIdle = null;
  let waitedMs = 0, wakeCount = 0, blockedYield = null, waitState = null, wakeAttempt = null, nudgedPartial = false;
  let agyQueue = null;
  const parkedMessages = [];
  const stopping = () => stopRequested || Boolean(signalName);
  const pendingYield = () => {
    const entry = fleetPark ? readYield(runId) : null;
    return entry && !entry.resolvedAt ? entry : null;
  };
  const idle = async (ms, probe) => {
    const controller = probe && new AbortController();
    let timer;
    const woken = new Promise(resolveIdle => {
      wakeIdle = () => resolveIdle(null);
      timer = setTimeout(wakeIdle, Math.min(ms, 2147483647));
    });
    try {
      return await (probe ? Promise.race([woken, probe(controller.signal)]) : woken);
    } finally {
      clearTimeout(timer);
      wakeIdle = null;
      controller?.abort();
    }
  };
  const known = agent ? listAgyConversations() : new Set();
  const toolSteps = new Set();
  let anonToolSteps = 0, sawStructuredAny = false;
  let sessionSteps = 0, rotatingSession = false, rotations = 0;
  const isAgyToolStep = stepType => /^tool(?:_call|_use)?$/i.test(String(stepType || '').trim());
  const reportedToolCalls = () => (agent ? (sawStructuredAny ? toolSteps.size + anonToolSteps : null) : 0);
  const emitAgyMeta = (extra = {}) => {
    const tc = reportedToolCalls();
    const payload = { ...(Number.isFinite(tc) ? { toolCalls: tc } : {}), ...extra };
    if (Object.keys(payload).length) process.send?.({ agyMetadata: payload });
  };
  const setSession = id => {
    if (!id) return sessionId;
    const normalized = String(id).toLowerCase();
    if (sessionId !== normalized) {
      sessionId = normalized;
      try { patchPidRecord(runId, { sessionId }); } catch { /* ignore */ }
      emitAgyMeta({ sessionId });
    }
    return sessionId;
  };
  const setWaitState = (waiting, reason = null, extra = {}) => {
    waitState = { waiting, reason };
    const metadata = { externalWait: waitState, waitMs: waitedMs, wakeCount, ...extra };
    try { patchPidRecord(runId, metadata); } catch { /* ignore */ }
    emitAgyMeta(metadata);
  };
  const setAgyQueue = next => {
    agyQueue = next;
    try { patchPidRecord(runId, { agyQueue }); } catch { /* ignore */ }
    emitAgyMeta({ agyQueue });
  };
  const handleSeatEvent = (line, onQueued, onAcquired) => {
    if (!line.startsWith(SEAT_PREFIX)) return false;
    const body = line.slice(SEAT_PREFIX.length).trim();
    const [kind, ...rest] = body.split(/\s+/);
    const kv = Object.fromEntries(rest.map(part => {
      const idx = part.indexOf('=');
      return idx > 0 ? [part.slice(0, idx), part.slice(idx + 1)] : [part, ''];
    }));
    const limit = Number(kv.limit) || agyMaxParallel();
    if (kind === 'queued') {
      const reason = `agy 席位已满（${limit}/${limit}），排队等待空闲席位`;
      onQueued();
      setAgyQueue({ waiting: true, limit, since: new Date().toISOString(), reason });
      try { appendFileSync(progress.logPath, `${fleetEvent('queued', { detail: reason })}\n`); } catch { /* ignore */ }
      const notice = `[agy] ${reason}`;
      progress.log(notice);
      if (!process.env.FLEET_DETACHED_RUN_ID) console.error(notice);
      return true;
    }
    if (kind === 'acquired') {
      const slot = Number(kv.slot);
      const seatWaitedMs = Number(kv.waitedMs) || 0;
      const wasWaiting = Boolean(agyQueue?.waiting);
      if (wasWaiting) {
        onAcquired(() => {
          setAgyQueue({ waiting: false, slot, limit, waitedMs: seatWaitedMs });
          try { appendFileSync(progress.logPath, `${fleetEvent('wake')}\n`); } catch { /* ignore */ }
          const notice = `[agy] 已取得席位 #${slot + 1}/${limit}（排队 ${(seatWaitedMs / 1000).toFixed(1)}s），开始执行`;
          progress.log(notice);
          if (!process.env.FLEET_DETACHED_RUN_ID) console.error(notice);
        });
      } else {
        agyQueue = { waiting: false, slot, limit, waitedMs: 0 };
      }
      return true;
    }
    return false;
  };
  // 优先使用 agy JSON 事件返回的 conversation_id；仅在未收到时回退到启动前后会话列表差集（有歧义不续接）。
  const discoverSession = () => {
    if (sessionId || !agent) return sessionId;
    const fresh = [...listAgyConversations()].filter(id => !known.has(id));
    if (fresh.length === 1) return setSession(fresh[0]);
    return sessionId;
  };
  const maybeInterruptUrgent = () => {
    if (!agent || !urgentPending || !activeChild || interruptedForSay) return;
    if (!discoverSession()) return;
    // 仅标紧急的插话发 SIGINT 让 agy 优雅结束当前回合并保存会话，绝不在命令运行时强杀进程树。
    interruptedForSay = true;
    urgentPending = false;
    progress.log(`[agy] 紧急插话触发 SIGINT（conversation=${sessionId}）`);
    activeChild.kill('SIGINT');
  };
  writePidRecord(runId, {
    pid: process.pid, command: processCommand(process.pid), model: displayModel, route: displayModel, cwd, startedAt,
    logPath: progress.logPath, sessionId, agyAgent: agent, finished: false,
  });
  emitAgyMeta({
    agyAgent: agent, sessionId, route: displayModel,
    ...(isAgyHeliumModel(selectedModel) ? { model: displayModel } : {}),
  });
  if (fleetPark && resumedFrom && resumedFrom !== runId) {
    try { adopt(runId, [resumedFrom], { manager: false }); }
    catch (error) { progress.log('[agy] 未接管旧棒：' + redactEvidence(error.message)); }
  }
  const unhookSignal = onProcessSignal(name => {
    if (signalName) return;
    const rec = runId ? readPidRecord(runId) : null;
    const fromOurStop = stopRequested || rec?.stopRequested || rec?.stopSignal;
    if (fromOurStop) stopRequested = true;
    else {
      signalName = name;
      progress.log(`被外部信号 ${name} 终止`);
    }
    wakeIdle?.();
    if (activeChild) {
      try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
    }
  });
  const inbox = watchInbox(runId, entry => {
    if (entry.type === 'stop') {
      stopRequested = true;
      progress.log('收到停止指令');
      wakeIdle?.();
      if (activeChild) {
        try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
      }
      return;
    }
    if (entry.type === 'say' || (fleetPark && entry.type === 'ask')) {
      const text = entry.type === 'ask'
        ? `子任务 ${entry.runId} 请求帮助（${entry.kind}）：\n${entry.text}\n用 fleet say ${entry.runId} "<答复>" --ask ${entry.id} 回复。`
        : entry.text;
      if (!text) return;
      if (fleetPark && !stopping() && (parked || pendingYield()?.type === 'park' || wakeAttempt)) {
        parkedMessages.push({ type: entry.type, text });
        wakeIdle?.();
        progress.log(`收到${entry.type === 'ask' ? '子任务求助' : '插话'}（停靠/唤醒阶段缓冲）：${oneLine(redactEvidence(text))}`);
        return;
      }
      const urgent = entry.type === 'say' && isUrgentSay(entry);
      pendingSay = pendingSay ? `${pendingSay}\n${text}` : text;
      progress.log(`收到${urgent ? '紧急' : ''}插话${urgent ? '' : '（将在当前回合结束后投递）'}：${redactEvidence(text)}`);
      if (urgent) {
        urgentPending = true;
        maybeInterruptUrgent();
      }
    }
  });
  let stdout = '', stderr = '', failed = false, exitCode = null;
  try {
    let nextPrompt = prepared;
    let resume = Boolean(originalSession);
    const retryDelays = networkRetryDelays();
    const interruptions = interruptionRetries({ cwd, reportPath: effectiveReportPath });
    let networkRetries = 0;
    for (let turn = 0; ; turn++) {
      if (stopping()) { failed = true; break; }
      // 上一回合里执行者已按 brief 把隔离工作区清掉（合并后 prune）：无处再起新回合。
      // 不拦的话 spawn 的 cwd 不存在，Node 报的是误导性的 "spawn python3 ENOENT"，已做完的单被标成 failed。
      if (turn > 0 && !existsSync(cwd)) {
        progress.log(`[agy] 工作区已被执行者清除（${cwd}），不再起新回合`);
        const undelivered = oneLine(redactEvidence([nextPrompt, pendingSay].filter(Boolean).join(' '))).slice(0, 600);
        stdout = `${stdout}\n\n[fleet] 后续回合未执行（工作区已被执行者清除），待投递内容：${undelivered}`.trim();
        pendingSay = null;
        failed = exitCode !== 0;
        if (failed) stderr = `${stderr}\n工作目录已不存在：${cwd}`.trim();
        break;
      }
      const args = buildAgyArgs({ prompt: nextPrompt, agent, handoff, effort, model: effectiveModel, sessionId: resume ? sessionId : null, triage });
      let turnRaw = '', turnPlain = '', lineBuf = '', errLineBuf = '', turnErr = '';
      const activeTools = new Set();
      let structuredResponse = null, resultError = false, sawStructured = false, turnToolSteps = 0;
      interruptedForSay = false;
      const idleTimeoutMs = Number(timeout) * 1000;
      let providerPid, seatAcquired = false, idleTimedOut = false, idleTimer = null, retiringForPark = false;
      const finishPark = ({ finishPark: id }) => {
        if (!id || pendingYield()?.yieldId !== id || retiringForPark || stopping() || activeTools.size ||
            resultError || hasRefusalOrAuthEvidence(turnErr) || !activeChild) return;
        retiringForPark = true;
        progress.log('[agy] 等待已登记，在工具间隙结束静默回合并进入 park');
        activeChild.kill('SIGTERM');
      };
      if (fleetPark) process.on('message', finishPark);
      const clearIdleTimers = () => {
        if (fleetPark) process.off('message', finishPark);
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      };
      const armIdleTimer = () => {
        if (!idleTimeoutMs || !seatAcquired || idleTimedOut) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const pending = pendingYield();
          if (pending?.type === 'park') {
            finishPark({ finishPark: pending.yieldId });
            if (!retiringForPark) armIdleTimer();
            return;
          }
          if (fleetPark && liveChildren(runId).length) {
            armIdleTimer();
            return;
          }
          if (process.env.FLEET_MANAGED_IDLE === '1' && activeChild) {
            // Do not interrupt a live tool, even one in another process group.
            try {
              const pids = collectDescendantPids(activeChild.pid, readPidPpidTable());
              if (pids.some(pid => pid !== providerPid)) return armIdleTimer();
              process.send?.({ idleTree:[activeChild.pid, ...pids] });
            } catch (error) {
              progress.log('[agy] 无法核实工具进程，延后空闲检查：' + error.code);
              return armIdleTimer();
            }
          }
          idleTimedOut = true;
          progress.log(`[agy] 连续 ${timeout} 秒无输出，触发空闲超时`);
          if (activeChild) {
            try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
            // The wrapper owns the kill alarm and waits for agy to exit before releasing its seat.
          }
        }, Math.min(idleTimeoutMs, 2147483647));
      };
      // The wrapper holds an agy seat once available, but waits on stdin
      // until this worker has reacquired its shared Fleet slot.
      const sharedSlot = process.env.FLEET_SLOT_RUN_ID === runId;
      let slotLease;
      let seatResumeError;
      const handleErrLine = line => {
        const onQueued = () => {
          if (sharedSlot) slotLease = releaseParentSlot(runId).catch(error => {
            seatResumeError = error;
            activeChild?.stdin.destroy();
          });
        };
        const onAcquired = notify => {
          const wrapperChild = activeChild;
          const resume = async () => {
            if (slotLease) {
              const reacquire = await slotLease;
              if (!reacquire) return;
              await reacquire();
            }
            if (wrapperChild !== activeChild || stopping()) return;
            notify();
            if (sharedSlot) wrapperChild.stdin.end('run\n');
            seatAcquired = true;
            armIdleTimer();
          };
          resume().catch(error => {
            seatResumeError = error;
            wrapperChild?.stdin.destroy();
          });
        };
        if (handleSeatEvent(line, onQueued, onAcquired)) {
          if (!agyQueue?.waiting) {
            seatAcquired = true;
            armIdleTimer();
          }
          return;
        }
        seatAcquired = true;
        armIdleTimer();
        turnErr += (turnErr ? '\n' : '') + line;
        const safe = redactEvidence(line).trim();
        if (safe && !/agy (?:空闲)?超时/.test(safe)) progress.log(`stderr: ${safe.slice(0, 400)}`);
      };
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
          const tool = parsed.toolInfo;
          if (parsed.textDelta) observeStep('执行者输出');
          if (triage && !triageBlocker && parsed.state === 'ERROR' && tool?.name === 'run_command' &&
              tool.error?.message?.includes('Matches user-configured deny rule')) {
            const blocker = triageCommandBlock(tool.parameters?.CommandLine, triage);
            if (blocker?.startsWith('triage:block-')) {
              triageBlocker = blocker;
              emitAgyMeta({ triageBlocker });
              activeChild?.kill('SIGTERM');
            }
          }
          if (isAgyToolStep(parsed.stepType)) {
            const done = /^(?:DONE|COMPLETED|FAILED|CANCELLED|ERROR)$/i.test(parsed.state);
            if (done) activeTools.delete(parsed.stepIndex);
            else activeTools.add(parsed.stepIndex);
            observeStep(done ? '工具完成' : '工具开始', tool?.parameters?.CommandLine || tool?.name,
              done ? tool?.output ?? tool?.result ?? (parsed.textDelta || undefined) : undefined);
            process.send?.({ unsafeToResume: activeTools.size > 0 });
            if (agent && !handoff && !rotatingSession && !retiringForPark && rotations < AGY_MAX_ROTATIONS &&
                sessionSteps >= AGY_MAX_SESSION_STEPS && !activeTools.size && activeChild &&
                /^(?:DONE|COMPLETED|FAILED|CANCELLED)$/i.test(parsed.state)) {
              rotatingSession = true;
              progress.log(`[agy] 会话工具调用已达 ${sessionSteps} 次（上限 ${AGY_MAX_SESSION_STEPS}），在工具间隙结束并换新会话接手`);
              activeChild.kill('SIGTERM');
            }
            if (parsed.stepIndex != null) {
              const key = `${parsed.sessionId || sessionId || `turn-${turn}`}:${parsed.stepIndex}`;
              if (!toolSteps.has(key)) { turnToolSteps++; sessionSteps++; }
              toolSteps.add(key);
            } else if (!parsed.state || /^(?:ACTIVE|STARTED)$/i.test(parsed.state)) {
              anonToolSteps++;
              turnToolSteps++;
              sessionSteps++;
            }
          }
          // 压成一行：日志会被调遣令按行扫描，模型正文不能伪装成行首的 error: 行。
          const delta = oneLine(redactEvidence(parsed.textDelta)).slice(0, 200);
          progress.log(`step ${parsed.stepIndex ?? '?'} ${parsed.stepType || 'update'} ${parsed.state || ''}${delta ? ': ' + delta : ''}`.trim());
        } else if (parsed.kind === 'result') {
          structuredResponse = parsed.response;
          if (parsed.error || /^(failed|error|denied|refused)$/i.test(parsed.status)) {
            resultError = true;
            process.send?.({ unsafeToResume: true });
            turnErr = `${turnErr}\n${errorText(parsed.error || parsed.status)}`.trim();
          }
        }
      };
      const agyEnv = { ...executorEnv(), FLEET_AGY_WAIT_FOR_SLOT: sharedSlot ? '1' : '0', FLEET_AGY_GATE_MODEL: effectiveModel || '' };
      if (triage) delete agyEnv.AGY_ADC_AUTH;
      const outcome = await new Promise(resolveOutcome => {
        const child = spawn('python3', args, {
          cwd, stdio: [sharedSlot ? 'pipe' : 'ignore', 'pipe', 'pipe', 'pipe'],
          env: agyEnv,
        });
        process.send?.({ wrapperPid:child.pid });
        child.stdio[3].once('data', data => {
          providerPid = Number(data);
          process.send?.({ providerPid });
        });
        child.stdin?.on('error', () => {}); // A stop can close the wrapper before its admission reply.
        activeChild = child;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          seatAcquired = true;
          armIdleTimer();
          turnRaw += chunk;
          if (!agent) { if (chunk.trim()) observeStep('执行者输出'); return; }
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
        });
        child.stderr.on('data', chunk => {
          errLineBuf += chunk;
          const lines = errLineBuf.split(/\r?\n/);
          errLineBuf = lines.pop() ?? '';
          for (const line of lines) handleErrLine(line);
        });
        child.once('error', error => {
          clearIdleTimers();
          // cwd 不存在时 Node 也报 "spawn <命令> ENOENT"，点名缺失的目录，免得被当成命令找不到。
          if (error.code === 'ENOENT' && !existsSync(cwd)) error.message = `agy 工作目录不存在：${cwd}（${error.message}）`;
          resolveOutcome({ error, idleTimedOut });
        });
        child.once('close', (code, signal) => { clearIdleTimers(); resolveOutcome({ code, signal, idleTimedOut }); });
      });
      if (agent && lineBuf) handleLine(lineBuf);
      if (errLineBuf) handleErrLine(errLineBuf);
      if (slotLease) await slotLease; // Finish the release before publishing a failed/stopped turn.
      if (agyQueue?.waiting) setAgyQueue({ ...agyQueue, waiting: false });
      activeChild = null;
      if (seatResumeError) throw seatResumeError;
      inbox.pump();
      const turnOut = agent ? (sawStructured ? (structuredResponse ?? '') : turnPlain) : turnRaw;
      exitCode = outcome.idleTimedOut ? 124 : (outcome.code ?? null);
      if (outcome.idleTimedOut) {
        turnErr = `${turnErr}\nagy 空闲超时 ${timeout} 秒（无输出）`.trim();
      }
      if (triageBlocker) {
        stderr = "执行入口拦住生产数据操作：" + triageBlocker;
        failed = true;
        break;
      }
      if (stopping()) {
        if (turnOut) stdout = stdout ? `${stdout}\n${turnOut}` : turnOut;
        failed = true;
        break;
      }
      if (outcome.error) {
        if (turnErr) stderr = stderr ? `${stderr}\n${turnErr}` : turnErr;
        stderr = `${stderr}\n${outcome.error.message}`.trim();
        failed = true;
        break;
      }
      const timedOut = outcome.idleTimedOut || exitCode === 124;
      if (outcome.idleTimedOut && process.env.FLEET_MANAGED_IDLE === '1') {
        // A final ACTIVE event can outlive the provider. Only the supervisor
        // can verify the old worker group and the entire captured tree are gone.
        if (!resultError && !interruptedForSay && !hasRefusalOrAuthEvidence(turnErr))
          process.send?.({ idleExit:true });
        stderr += '\n' + turnErr;
        failed = true;
        break;
      }
      if (rotatingSession) {
        rotatingSession = false;
        rotations++;
        const checkpoint = buildParkCheckpoint({
          assistant: turnOut,
          checkpoint: readOptionalText(cwd, checkpointPath),
          report: readReport(),
        });
        const oldSession = sessionId;
        sessionId = null;
        resume = false;
        sessionSteps = 0;
        try { patchPidRecord(runId, { sessionId: null }); } catch { /* ignore */ }
        known.clear();
        for (const id of listAgyConversations()) known.add(id);
        progress.log(`[agy] 换班：旧会话 ${oldSession} 结束，按报告与交接单开启第 ${rotations} 个接手会话`);
        nextPrompt = buildRotationPrompt(prepared, checkpoint, rotations);
        continue;
      }
      // A single new entry in the account-wide conversation list may belong
      // to a concurrent run. Only resume the ID this process received.
      if (agent && sessionId && !resultError && !activeTools.size && !interruptedForSay && (timedOut || interruptedExit(outcome)) &&
          !pendingYield() && !hasRefusalOrAuthEvidence(turnErr) &&
          ['unknown', 'timeout'].includes(classifyAgyFailureChannel(turnErr, { exitCode }).code) &&
          !isMissingAgyConversation(turnErr, sessionId)) {
        resume = true;
        nextPrompt = handoff ? prepared : timedOut ? IDLE_PROMPT : INTERRUPTION_PROMPT;
        progress.log('[agy] ' + nextPrompt);
        await idle(interruptions.next());
        if (stopping()) { failed = true; break; }
        continue;
      }
      if (wakeAttempt && (turnToolSteps > 0 || turnOut.trim())) wakeAttempt = null;
      // 唤醒续接原会话失败且确认是会话不可恢复（零工具、无输出）：按检查点开启新续做轮，不当 done 结单。
      if (wakeAttempt && outcome.code !== 0 && !interruptedForSay &&
          !outcome.idleTimedOut && exitCode !== 124 && !/agy (?:空闲)?超时/.test(turnErr) &&
          turnToolSteps === 0 && !turnOut.trim() &&
          isMissingAgyConversation(turnErr, wakeAttempt.sessionId)) {
        const { checkpoint, prompt: wakePrompt, sessionId: missingId } = wakeAttempt;
        const laterReplies = parkedMessages.splice(0).map(({ text }) => text);
        wakeAttempt = null;
        sessionId = null;
        resume = false;
        try { patchPidRecord(runId, { sessionId: null }); } catch { /* ignore */ }
        known.clear();
        for (const id of listAgyConversations()) known.add(id);
        progress.log(`[agy] park: 会话不可恢复（conversation=${missingId}），按检查点开启续做轮`);
        nextPrompt = buildCheckpointContinuationPrompt(prepared, checkpoint, wakePrompt, laterReplies);
        continue;
      }
      if (turnOut) stdout = stdout ? `${stdout}\n${turnOut}` : turnOut;
      if (turnErr) stderr = stderr ? `${stderr}\n${turnErr}` : turnErr;
      if (outcome.code === 0) {
        networkRetries = 0;
        wakeAttempt = null;
      }
      if (outcome.code !== 0 && !interruptedForSay && !outcome.idleTimedOut && exitCode !== 124 && !/agy (?:空闲)?超时/.test(turnErr)) {
        const netSignal = classifyAgyFailureChannel(turnErr, { exitCode });
        if (isTransientNetworkFailure(netSignal, turnErr) && networkRetries < retryDelays.length) {
          const delayMs = retryDelays[networkRetries++];
          progress.log(`[agy] 瞬时网络错误（${oneLine(netSignal.raw).slice(0, 120)}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试`);
          await idle(delayMs);
          if (stopping()) { failed = true; break; }
          if (agent && turnToolSteps > 0 && discoverSession()) {
            resume = true;
            nextPrompt = NETWORK_RETRY_CONTINUE_PROMPT;
          }
          continue;
        }
      }
      const yieldEntry = fleetPark ? pendingYield() : null;
      if (yieldEntry?.type === 'blocked' && (interruptedForSay || outcome.code === 0)) {
        blockedYield = yieldEntry;
        setWaitState(false, null, { yield: { type: 'blocked' } });
        failed = false;
        break;
      }
      if (yieldEntry?.type === 'park' && (interruptedForSay || outcome.code === 0 ||
          (retiringForPark && !activeTools.size && !resultError && !hasRefusalOrAuthEvidence(turnErr)))) {
        if (pendingSay) {
          parkedMessages.push({ type: 'say', text: pendingSay });
          pendingSay = null;
          urgentPending = false;
        }
        const checkpoint = buildParkCheckpoint({
          assistant: turnOut,
          checkpoint: changedText(readOptionalText(cwd, checkpointPath), initialCheckpoint),
          report: changedText(readReport(), initialReport),
        });
        let wake;
        parked = true;
        try {
          setWaitState(true, parkWaitReason(yieldEntry.until));
          if ((yieldEntry.until === 'reply' || yieldEntry.until === 'review') && !parkedMessages.length) inbox.recheckUnacknowledged();
          wake = await parkSdkTurn({
            runId,
            entry: yieldEntry,
            cwd,
            idle,
            pump: () => inbox.pump(),
            messages: parkedMessages,
            stopping,
            inbox,
          });
          waitedMs += wake.waitedMs;
          if (wake.blocked) {
            blockedYield = wake.blocked;
            setWaitState(true, 'park-timeout', { yield: { type: 'blocked', external: true } });
          } else {
            if (wake.prompt) wakeCount++;
            setWaitState(false);
          }
        } finally {
          parked = false;
        }
        if (wake.blocked || !wake.prompt || stopping()) {
          failed = stopping();
          break;
        }
        appendFileSync(progress.logPath, `${fleetEvent('wake')}\n`);
        networkRetries = 0;
        stdout = '';
        interruptions.reset();
        const resumeSessionId = sessionSteps < AGY_MAX_SESSION_STEPS ? discoverSession() : null;
        if (!resumeSessionId && sessionId) { sessionId = null; sessionSteps = 0; }
        if (resumeSessionId) {
          wakeAttempt = { prompt: wake.prompt, sessionId: resumeSessionId, checkpoint };
          resume = true;
          nextPrompt = wake.prompt;
          progress.log(`[agy] park: 唤醒并续接原会话（conversation=${resumeSessionId}）`);
        } else {
          const laterReplies = parkedMessages.splice(0).map(({ text }) => text);
          wakeAttempt = null;
          resume = false;
          known.clear();
          for (const id of listAgyConversations()) known.add(id);
          progress.log('[agy] park: 未获取到会话 ID，按检查点开启续做轮');
          nextPrompt = buildCheckpointContinuationPrompt(prepared, checkpoint, wake.prompt, laterReplies);
        }
        continue;
      }
      if (parkedMessages.length && (interruptedForSay || outcome.code === 0)) {
        const buffered = parkedMessages.splice(0).map(m => m.text).join('\n');
        pendingSay = pendingSay ? `${pendingSay}\n${buffered}` : buffered;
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
      if (!yieldEntry && nudgePartial && !nudgedPartial && outcome.code === 0 && !stopping()) {
        const report = readReport();
        // 按最新授权判定：运行中 amend 撤销的推送、部署或付费不再催办。
        const live = liveAuth();
        const missing = report !== initialReport ? reportContinuation({
          report,
          conclusion: conclusionLine(report),
          acceptance: acceptanceResult(live.brief, report),
        }, null, live.brief, live.grants) : [];
        if (missing.length && discoverSession()) {
          nudgedPartial = true;
          resume = true;
          nextPrompt = `报告仍有未完成项：${missing.join('；')}。先完成 brief 授权范围内能做的事项；若需等外部终态，先用 fleet park 登记条件和醒后动作，再结束当前回合。确缺授权或必需输入则说明缺口。\n${CONTINUE_ACTION}`;
          progress.log(`[agy] 报告仍有未完成项，提醒续做（conversation=${sessionId}）`);
          continue;
        }
      }
      failed = outcome.idleTimedOut || outcome.code !== 0;
      break;
    }
    const wasStopped = stopping();
    if (wasStopped) {
      const toolCalls = reportedToolCalls();
      const raw = signalName ? `被外部信号 ${signalName} 终止` : '任务被停止';
      const failureSignal = makeFailureSignal({ code: 'stopped', raw, source: 'agy-runner' });
      emitAgyMeta({ failureSignal, ...(waitState ? { externalWait: waitState } : {}), ...(waitedMs ? { waitMs: waitedMs } : {}), ...(wakeCount ? { wakeCount } : {}) });
      const resultText = stdout.trim() || null;
      const resultPath = writeResultFile(progress.logPath, resultText || raw);
      return attachArtifacts({
        ok: false, stopped: true, signal: signalName, error: raw, result: resultText,
        model: displayModel, route: displayModel, toolCalls, failureSignal,
        promptTemplate: agent ? 'agy/agent' : noVoice ? 'copy/no-voice' : 'copy/voice',
        tier: effectiveTier,
        durationMs: Date.now() - startedMs, cwd, resultPath, logPath: progress.logPath,
        sessionId, totalCostUsd: null,
        ...(waitState ? { externalWait: waitState } : {}),
        ...(waitedMs ? { waitMs: waitedMs } : {}),
        ...(wakeCount ? { wakeCount } : {}),
      }, progress.logPath, inspectGit(cwd, before));
    }
    if (blockedYield) {
      const toolCalls = reportedToolCalls();
      const finalText = stdout.trim() || blockedYield.what || '任务受阻';
      const resultPath = writeResultFile(progress.logPath, finalText);
      return attachArtifacts({
        ok: true, result: finalText, model: displayModel, route: displayModel, toolCalls,
        promptTemplate: agent ? 'agy/agent' : noVoice ? 'copy/no-voice' : 'copy/voice',
        tier: effectiveTier,
        durationMs: Date.now() - startedMs, cwd, resultPath, logPath: progress.logPath,
        sessionId, totalCostUsd: null,
        yield: blockedYield, reportConclusion: '受阻',
        ...(waitState ? { externalWait: waitState } : {}),
        ...(waitedMs ? { waitMs: waitedMs } : {}),
        ...(wakeCount ? { wakeCount } : {}),
      }, progress.logPath, inspectGit(cwd, before));
    }
    if (failed && (exitCode === 124 || /agy (?:空闲)?超时/.test(stderr))) {
      const failureSignal = classifyAgyFailureChannel(stderr, { exitCode, timedOut: true, timeoutSec: timeout });
      emitAgyMeta({ agyError: failureSignal.raw, failureSignal });
      const err = new Error(`agy 空闲超时 ${timeout} 秒（无输出）`);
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
            input: JSON.stringify({ route: displayModel, runId, failureSignal }),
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
      if (exitCode === 75 && /agy gate:/i.test(errChannel)) {
        const err = new Error(errChannel.replace(/^agy gate:\s*/i, '').trim() || 'agy 通道已停用，未改派。');
        err.failureSignal = makeFailureSignal({ code: 'env-tool', raw: err.message, source: 'agy-runner' });
        throw err;
      }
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
    emitAgyMeta({ failureSignal: null, ...(waitState ? { externalWait: waitState } : {}), ...(waitedMs ? { waitMs: waitedMs } : {}), ...(wakeCount ? { wakeCount } : {}) });
    const resultPath = writeResultFile(progress.logPath, stdout.trim());
    return attachArtifacts({
      ok: true, result: stdout.trim(), model: displayModel, route: displayModel, toolCalls, failureSignal: null,
      promptTemplate: agent ? 'agy/agent' : noVoice ? 'copy/no-voice' : 'copy/voice',
      tier: effectiveTier,
      durationMs: Date.now() - startedMs, cwd, resultPath, logPath: progress.logPath,
      sessionId, totalCostUsd: null,
      ...(waitState ? { externalWait: waitState } : {}),
      ...(waitedMs ? { waitMs: waitedMs } : {}),
      ...(wakeCount ? { wakeCount } : {}),
    }, progress.logPath, inspectGit(cwd, before));
  } finally {
    if (agyQueue?.waiting) setAgyQueue({ ...agyQueue, waiting: false });
    inbox.stop();
    unhookSignal();
    try { patchPidRecord(runId, { finished: true, finishedAt: new Date().toISOString() }); } catch { /* ignore */ }
    progress.stop();
  }
}
