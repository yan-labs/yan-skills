import { observeStep } from './rescue.mjs';
import { interruptionRetries } from './interruption.mjs';
import { parkEvents, nextTimerAt } from './park-events.mjs';
import { execFileSync as gitExec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { codexCommandEnvironment, codexSessionOverrides } from './codex-headless.mjs';
import { codexEffort, codexFamily, resolveCodexModel } from './model-family.mjs';
import { readJSON, readYield, resolveYield, writeYield, closeYieldHandoff, localCondition, stageState, saveStages, alignStage, parsePlanStages, normalizeStageState, parkDeadline, renewObjectiveWait, hasJobCondition, sayWakeStatus, parkTimeoutResult, readWaitReceipt } from './yield.mjs';
import { saveCodexQuota, taskIdentity, queueRecord, setSlotState, acquireSlot, slotRetryDelay } from './queue.mjs';
// Codex 执行层：管理 app-server 回合、插话、自动续做与 exec 降级。
import { acceptanceResult } from './verdict.mjs';
import { remainingWork, readContinuationState, continuationProgress, continuationRules, reportContinuation, syncStageProgress, unblockedItems, judgeContinuation, acceptanceContinuation, CONTINUE_ACTION, NO_PROGRESS_STOP, parkWaitReason, observationId, reportBlockers, registeredWorkRoots, itemPermitted } from './code-continue.mjs';
import { createLiveAuth } from './live-auth.mjs';
import { judgeTask } from './judge-task.mjs';
import { loadModelsConfig } from './config.mjs';
import { executorEnv } from './env.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { runsDir } from './progress.mjs';
import { readPidRecord, patchPidRecord, processCommand, collectDescendantPids, readPidPpidTable, isPidAlive, writeRunResult } from './pid.mjs';
import { watchInbox } from './inbox.mjs';
import { liveChildren, managerHold, autoParkEntry, childAskPrompt, describeHold, adopt, previousSameName } from './manager-guard.mjs';
import { readState } from './detach.mjs';
import { createSupervision, commandObservation, escalationAction, sleepSeconds } from './supervision.mjs';
import { SCOPE_LOCK } from './scope.mjs';
import { fleetEvent, FLEET_EVENTS } from './timeline.mjs';
import {
  IDLE_PROMPT, INTERRUPTION_PROMPT, interruptedExit, hasRefusalOrAuthEvidence, classifyMachineError, classifyRunnerErrorChannel, isTransientNetworkFailure,
  CODEX_POLICY_CODES, codexErrorInfoValues, isCodexAvailabilityCode, makeFailureSignal, NETWORK_RETRY_CONTINUE_PROMPT, networkRetryDelays,
} from './failure-signal.mjs';

const REVIEW_REFERENCE = fileURLToPath(new URL('../skill/references/codex-coding.md', import.meta.url));

export function reviewPrompt() {
  const source = readFileSync(REVIEW_REFERENCE, 'utf8');
  const match = source.match(/## 可直接使用的 review 提示词\s+```text\n([\s\S]*?)\n```/);
  if (!match) throw new Error('找不到 codex-coding.md 中的 review 提示词');
  return match[1];
}

export function launchArchiveSweep({ env = process.env, spawnChild = spawn,
  script = fileURLToPath(new URL('../bin/fleet-archive-sweep.mjs', import.meta.url)) } = {}) {
  if (env.FLEET_NO_ARCHIVE_SWEEP === '1') return;
  // Throttle background archive-sweep spawns to at most once every 10 minutes
  // unless forced or tested with an injected spawnChild.
  if (spawnChild === spawn && env.FLEET_ARCHIVE_SWEEP_FORCE !== '1') {
    const stampPath = join(env.HOME || homedir(), '.agent-fleet', '.archive-sweep.stamp');
    const cooldownMs = Number(env.FLEET_ARCHIVE_SWEEP_COOLDOWN_MS) || 600_000;
    try {
      const last = Number(readFileSync(stampPath, 'utf8').trim());
      if (Number.isFinite(last) && Date.now() - last < cooldownMs) return;
    } catch { /* no prior stamp */ }
    try {
      mkdirSync(join(env.HOME || homedir(), '.agent-fleet'), { recursive: true, mode: 0o700 });
      writeFileSync(stampPath, String(Date.now()) + '\n', { mode: 0o600 });
    } catch { /* ignore */ }
  }
  try {
    const child = spawnChild(process.execPath, [script, '--quiet'], { detached: true, stdio: 'ignore', env: executorEnv([], env) });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

async function threadLifecycle(codexBin, method, threadId, overrides) {
  const child = spawn(codexBin, ['app-server', '--stdio', ...overrides], { env: codexCommandEnvironment().env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let counter = 0;
  const rejectPending = error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  child.on('error', rejectPending);
  child.on('close', () => rejectPending(new Error('app-server closed')));
  child.stdin.on('error', rejectPending);
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const request = pending.get(event.id);
    if (!request) return;
    pending.delete(event.id);
    if (event.error) request.reject(new Error(event.error.message));
    else request.resolve(event.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++counter;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  const timer = setTimeout(() => rejectPending(new Error(`${method} timeout`)), 15000);
  try {
    await request('initialize', { clientInfo: { name: 'agent_fleet', version: '0.7.0' } });
    child.stdin.write('{"method":"initialized"}\n');
    await request(method, { threadId });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill('SIGKILL');
  }
}

function activeRollout(threadId) {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const suffix = `-${threadId}.jsonl`;
  const walk = dir => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    return entries.some(entry => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) ||
      entries.some(entry => entry.isDirectory() && walk(join(dir, entry.name)));
  };
  return walk(root);
}

// Only a positive missing-session diagnostic permits replay in a new thread.
// Auth, transport, quota, signal and execution failures are not resume misses.
function missingRollout(error) {
  return /\bno (?:archived )?(?:rollout|session|thread) found\b|\b(?:rollout|session|thread)(?: id)?(?: [0-9a-f-]{36})? (?:not found|does not exist)\b/i.test(error);
}

function isArchivedSessionError(error) {
  const msg = String(error?.rpcError?.message ?? error?.message ?? error ?? '');
  return /\bis archived\b|\bcodex unarchive\b/i.test(msg);
}

/** 执行 Codex 任务；自动续做保留 thread，用户插话仍走现有 steer/resume 链路。 */
const HANDOFF_SECTIONS = ['现状与证据', '已定决策', '坑与勿重做', '剩余目标', '下一步'];
const HANDOFF_RESUME_SCOPE = '【运行时接棒】这是会话生命周期交接，不是用户叫停，也不改变原 brief。交接时禁止新操作的限制仅限旧棒的交接回合，现已结束。保留真实停止指令、安全拒绝、授权缺口、外部等待和发布门禁；先只读核对已有操作及回执，不重复写入，再按原授权执行未完成事项。';
const HANDOFF_CHECKPOINT_PROMPT = '已到安全换会话阈值（运行时交接，不是用户叫停）。仅本旧棒交接回合不要调用任何工具或执行操作，只在回复里输出交接（已写过本单 checkpoint 文件的，回复里也要完整给出），必须包含五个标题：现状与证据、已定决策、坑与勿重做、剩余目标、下一步。逐项写明具体内容，保留原任务和授权边界；「坑与勿重做」里写耗时复盘（时间花在哪、为什么慢、接手后怎么更快）。只有确认没有进行中的外部写入时才写“安全点：无进行中的外部写入”；否则写明未完成操作，不得声称安全。';
const HANDOFF_PROMPT_ECHO = /(?:已到安全换会话阈值|必须包含五个标题|只有确认没有进行中的外部写入时才写|不得声称安全|逐项写明具体内容)/;

/** 严格校验五项交接单：须有独立安全点声明行、五个真正标题/字段行且每项含实质内容，不接受提示词复述或顿号罗列。 */
export function isCompleteHandoff(text) {
  const source = String(text ?? '').trim();
  if (!source || HANDOFF_PROMPT_ECHO.test(source)) return false;
  const cleanLine = line => line
    .replace(/^\s*(?:>+\s*)*(?:(?:#{1,6}\s+)|(?:(?:[-*+]|\d+[.)])\s+))*/, '')
    .replace(/^\s*(?:\*\*|__|`)+\s*/, '')
    .replace(/\s*(?:\*\*|__|`)+(?=\s*[：:]|\s*$)/g, '')
    .trim();
  const isSafeLine = cleaned => /^安全点[：:]\s*无进行中的外部写入(?:$|[。.;；，,\s（(])/.test(cleaned);
  let hasSafePoint = false;
  const sections = new Map();
  let current = null;
  for (const raw of source.split(/\r?\n/)) {
    const cleaned = cleanLine(raw);
    if (!cleaned) continue;
    if (isSafeLine(cleaned)) {
      hasSafePoint = true;
      current = null;
      continue;
    }
    const heading = HANDOFF_SECTIONS.find(section => new RegExp(`^${section}(?:[：:]\\s*(.*)|$)`).test(cleaned));
    if (heading) {
      const m = cleaned.match(new RegExp(`^${heading}(?:[：:]\\s*(.*)|$)`));
      current = heading;
      if (!sections.has(heading)) sections.set(heading, []);
      if (m?.[1]?.trim()) sections.get(heading).push(m[1].trim());
      continue;
    }
    if (/^\s*#{1,6}\s+/.test(raw) || /^安全点[：:]/.test(cleaned)) {
      current = null;
      continue;
    }
    if (current) sections.get(current).push(cleaned);
  }
  if (!hasSafePoint) return false;
  return HANDOFF_SECTIONS.every(section => {
    const body = (sections.get(section) || []).join(' ').trim();
    if (!body) return false;
    return body.replace(/[\s\p{P}\p{S}]+/gu, '').length > 0;
  });
}

export async function runCode({ handoff = false, prompt, briefPath, cwd = process.cwd(), defaultEffort, low = false, medium = false, high = false, xhigh = false, persistent = false, max = false, terra = false, sol = false, luna = false, astra = false, fast = undefined, noFast = false, review = false, noContinue = false, reportPath, resume, resumedFrom, resumeInstruction = prompt, continuationJudge = params => judgeTask({ ...params, friendlyModel: 'jev', config: loadModelsConfig(), signal: AbortSignal.timeout(15000) }),
  codexBin = process.env.FLEET_CODEX_BIN || 'codex' }) {
  if (fast && noFast) throw new Error('--fast 和 --no-fast 不能同用。');
  if (luna) console.error('提示：已停派 Luna，改用 Sol。');
  const family = codexFamily({ terra, sol, luna, astra, persistent, review });
  const effort = codexEffort(family, { low, medium, high, xhigh, persistent, max, review, 'codex-default-effort': defaultEffort });
  const resolutionLog = [];
  const model = resolveCodexModel(family, { log: line => resolutionLog.push(line) });
  const effectiveFast = noFast ? false : Boolean(fast);
  const serviceTier = effectiveFast ? 'priority' : null;
  const workdir = resolve(cwd);
  const gitRunner = null;
  const sandbox = handoff ? 'read-only' : 'danger-full-access';
  reportPath ||= prompt.match(/^REPORT:\s*(.+)$/m)?.[1]?.trim();
  const taskHeader = prompt.match(/^归类：[^\n]*/m)?.[0] || '';
  const taskGoal = prompt.match(/^## 目标\s*\n([^\n]+)/m)?.[1] || '';
  const documentTask = /文档|文案|写作|翻译|校对|review|复核|审查/i.test(taskHeader) || /^(?:写|撰写|编写|更新|修改|整理|翻译|校对|复核|审查)(?:文档|报告|文章|文案|资料|说明|代码)/.test(taskGoal);
  const automaticFollowUp = !noContinue && process.env.FLEET_NO_CONTINUE !== '1';
  const continueEnabled = !persistent && !review && !documentTask && automaticFollowUp;
  // 总管守护（manager-guard.mjs）：有在途子单或未答求助时不收尾；--no-continue 与 FLEET_MANAGER_GUARD=0 关闭。
  const guardEnabled = !noContinue && process.env.FLEET_NO_CONTINUE !== '1' && process.env.FLEET_MANAGER_GUARD !== '0';
  const basePrompt = review ? `${reviewPrompt()}\n\n${SCOPE_LOCK}` : SCOPE_LOCK;
  const fullPrompt = handoff ? prompt : `${basePrompt}\n\n${prompt}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  mkdirSync(runsDir(), { recursive: true });
  const runId = process.env.FLEET_DETACHED_RUN_ID || process.env.FLEET_SLOT_RUN_ID || `${stamp}-codex`;
  const base = join(runsDir(), runId);
  const logPath = `${base}.log`;
  const resultPath = `${base}.result.md`;
  // 进展除了任务目录，只看本单登记的工作树（fleet 建的、派单时 --track-worktree 登记的）和本单的推送回执。
  const metaPath = briefPath ?? (process.env.FLEET_SLOT_RUN_ID ? queueRecord(process.env.FLEET_SLOT_RUN_ID)?.briefPath : null);
  const registeredRoots = gitRunner ? [] : registeredWorkRoots(metaPath && readJSON(metaPath.replace(/\.md$/, '.json')), workdir);
  const progressExtra = () => ({ roots: registeredRoots, runsDir: runsDir(), runId });
  // 任务目录是不是 git 仓：不是的话停滞时提示一句进展是怎么判断的。
  const taskTop = gitRunner ? workdir : (() => {
    try { return gitExec('git', ['-C', workdir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return ''; }
  })();
  const before = snapshotGit(workdir, gitRunner);
  const initial = readContinuationState(workdir, reportPath, prompt, null, null, gitRunner, progressExtra());
  let handoffBaseline = initial.report;
  const startedAt = Date.now();
  writeRunResult(resultPath, '');
  if (!process.env.FLEET_DETACHED_RUN_ID) writeFileSync(logPath, '');
  let stderr = '', turnStderr = '', activeChild, closed, rpc, turnId, completed, turnFinished, stopping = false;
  let lastCodexQuota = null, lastFatalError = null, lastReconnectError = null;
  const fatalErrors = [];
  const recordFatalError = (message, errorObject, httpStatus) => {
    lastFatalError = { message, errorObject, httpStatus };
    fatalErrors.push(lastFatalError);
  };
  const isReconnectNotice = msg => /^\s*(?:\[[^\]]+\]\s*)?reconnecting\b/i.test(String(msg || '').trim());
  let yielding = false;
  const slot = process.env.FLEET_SLOT_RUN_ID ? queueRecord(process.env.FLEET_SLOT_RUN_ID) : null;
  briefPath ??= slot?.briefPath;
  // 续做器只读派单器写下的结构化授权（grants），且每轮续做与判定前都经共享的 liveAuth 重读（src/live-auth.mjs）。
  const liveAuth = createLiveAuth({ prompt, briefPath });
  const briefMetaInit = liveAuth.initialMeta;
  const appendRevision = text => {
    stages.revisions = [...(stages.revisions || []), text];
    stages.anchor += '\n\n修订 ' + stages.revisions.length + '：\n' + text;
  };
  let inheritedStages = false;
  let stages;
  // A supervisor restart keeps the run ID and replaces the prompt. Keep this
  // run's revisions instead of importing the parent again or recording the retry.
  if (resume && existsSync(base + '.stages.json')) {
    stages = stageState(runId, prompt);
  } else if (resumedFrom) {
    stages = stageState(resumedFrom, prompt);
    if (resumeInstruction && stages.anchor !== prompt && stages.anchor !== resumeInstruction)
      appendRevision(resumeInstruction);
  } else {
    const prevStagesId = briefMetaInit?.previous_stages_run_id;
    const prevStagesRaw = prevStagesId && /^[\w.-]+$/.test(prevStagesId)
      ? readJSON(join(runsDir(), `${prevStagesId}.stages.json`))
      : null;
    const prevNormalized = prevStagesRaw ? normalizeStageState(prevStagesRaw) : null;
    if (prevNormalized?.stages?.length) {
      inheritedStages = true;
      stages = {
        anchor: prompt,
        stages: prevNormalized.stages,
        baton: prevNormalized.baton || 1,
        stage: prevNormalized.stage || 0,
        ...(prevNormalized.latest ? { latest: prevNormalized.latest } : {}),
        ...(prevNormalized.waitReceipt ? { waitReceipt: prevNormalized.waitReceipt } : {}),
      };
    } else {
      stages = stageState(runId, prompt);
    }
  }
  // Fresh relaunches can have a historical receipt even without a
  // stage plan. This is evidence only, never an instruction to repark
  // or repeat the previous run's external operation.
  const prevWaitId = briefMetaInit?.previous_wait_run_id;
  if (!resumedFrom && typeof prevWaitId === 'string' && /^[\w-]+$/.test(prevWaitId)) {
    const historical = readWaitReceipt(prevWaitId);
    if (historical?.condition && typeof historical.condition === 'string') stages.waitReceipt = historical;
  }
  syncStageProgress(stages, initial);
  const persistStages = () => saveStages(runId, stages);
  persistStages();
  const confirmHandoffDelivery = text => {
    if (!stages.pendingDelivery || !stages.latest || !String(text || '').includes(stages.latest)) return;
    delete stages.pendingDelivery;
    persistStages();
  };
  const waitResumeNote = () => stages.waitReceipt ? '旧棒保留的等待凭据（历史状态，先只读核对当前终态，不据此重复提交或发布）：' + JSON.stringify(stages.waitReceipt) : '';
  const recoveredHandoffNote = () => resumedFrom && stages.latest ? '恢复的最新交接单：\n' + stages.latest : '';
  const stageResumeNote = () => {
    if (!stages.stages.length || stages.stage <= 0) return '';
    if (stages.stage < stages.stages.length) {
      return `已有报告/checkpoint 显示前 ${stages.stage} 个阶段已完成；请勿重跑已完成阶段，直接从第一个未完成阶段继续：${stages.stages[stages.stage]}`;
    }
    if (resumedFrom || inheritedStages) {
      return `已有报告/checkpoint 显示原计划的 ${stages.stages.length} 个阶段均已完成；请勿重跑已完成阶段，仅核对是否有新增修订或未过验收项后确认收尾。`;
    }
    return '';
  };
  let thresholdSent = false, lastHandoffReminder = 0, handoffReminders = 0, handoffDeferUntil = 0, interruptedForHandoff = false, handoffDeferrals = 0, activeSince = Date.now(), activeElapsed = 0;

  let offsetQueue = [], drain = Promise.resolve(), activeDescendants = [], steerError = null;
  const pendingAsks = new Set();
  const identity = taskIdentity({ ...slot, briefPath, review });
  const { env: codexEnv, overrides: commandOverrides } = codexCommandEnvironment();
  const overrides = [...codexSessionOverrides(prompt, identity.auth), ...commandOverrides];
  const metadata = { ...identity, yieldHandoffProtocol: 1, yieldHandoffClosed: false, briefPath, slotRunId: slot?.runId, backend: 'codex-exec', route: model, threadId: resume || null, sessionId: resume || null,
    steerCount: 0, wakeCount: 0, resumeCount: 0, continueCount: 0, continuation: [], continuationChecks: [], numTurns: 0, toolCalls: 0,
    externalWait: { waiting: false, reason: null }, promptTemplate: briefMetaInit?.prompt_template ?? (review ? 'codex/review' : 'codex/default'),
    fallbacks: [], low, medium, high, xhigh, persistent, max: false, terra: family === 'terra', sol: family === 'sol', luna: false, astra: family === 'astra', noFast: Boolean(noFast), family, resolvedModel: model, model, tier: effort, serviceTier, review, resumedFrom };
  const countedToolIds = new Set();
  let anonToolCalls = 0;
  const countToolCall = (id, isStart) => {
    if (id != null) {
      if (!countedToolIds.has(id)) {
        countedToolIds.add(id);
        metadata.toolCalls = countedToolIds.size + anonToolCalls;
      }
    } else if (isStart) {
      anonToolCalls++;
      metadata.toolCalls = countedToolIds.size + anonToolCalls;
    }
  };
  const production = identity.auth.includes('deploy-prod') || identity.actions.some(action => /生产|部署|发布/.test(action)) ||
    /^(?:动作[：:]\s*.*(?:部署|发布|生产)|允许范围：正文明确指定的服务与环境.*发布全流程)/m.test(prompt);
  const supervision = createSupervision(startedAt, { production, previous: readPidRecord(resumedFrom || runId)?.supervision });
  const ownAcceptance = prompt.match(/^[- ]*(V\d+).*?｜owner：本单/gm) || [];
  let sampled = initial, lastSample = 0, intervention, interruptedForPark = false, restartPrompt;
  const tools = new Map();
  const toolState = (item, started) => {
    observeStep(started ? '工具开始' : '工具完成', item.command || item.tool,
      started ? undefined : item.aggregatedOutput ?? item.aggregated_output);
    if (started) tools.set(item.id, item);
    else tools.delete(item.id);
    process.send?.({ unsafeToResume: tools.size > 0 || Boolean(lastFatalError) });
  };
  // A task can run outside a repository, then create one mid-turn.
  function sampleGit() {
    if (taskTop || process.env.GIT_DIR) return gitRunner;
    for (let dir = resolve(workdir); ; dir = resolve(dir, '..')) {
      if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'HEAD'))) return gitRunner;
      if (dir === resolve(dir, '..')) return () => '';
    }
  }
  const sample = at => {
    if (at - lastSample < 15_000) return;
    lastSample = at;
    // This scan only consumes HEAD, file fingerprints and acceptance. The
    // turn boundary still checks other worktrees and counts push receipts.
    const state = readContinuationState(workdir, reportPath, prompt, null, handoffBaseline, sampleGit());
    if (state.head !== sampled.head || state.acceptance?.table !== sampled.acceptance?.table)
      supervision.progress(at, '提交或验收变化');
    for (const path of new Set([...Object.keys(state.fingerprints), ...Object.keys(sampled.fingerprints)])) {
      supervision.file(at, path, sampled.fingerprints[path] ?? 'clean');
      supervision.file(at, path, state.fingerprints[path] ?? 'clean');
    }
    sampled = state;
    const toolCommands = [...tools.values()].filter(item => item.command);
    const park = readYield(runId);
    const scanOptions = { waiting: yielding || Boolean(park?.type === 'park' && !park.resolvedAt),
      sleep: Math.max(0, ...toolCommands.map(item => sleepSeconds(item.command))),
      building: toolCommands.some(item => /\b(?:build|install|test|make|xcodebuild)\b/.test(item.command)) };
    const stateView = supervision.scan(at, scanOptions);
    if (stateView.hits.includes('stalled') && liveChildren(runId).length) {
      supervision.pause(at);
      metadata.supervision = supervision.scan(at, { waiting: true });
      return;
    }
    metadata.supervision = stateView;
    const signal = stateView.correction || stateView.escalation;
    if (!signal || intervention || restartPrompt || completed) return;
    if (!turnId || metadata.backend !== 'codex-app-server') {
      metadata.supervision.decision = '交主会话';
      return;
    }
    const item = sampled.acceptance?.unmet?.join('、') || ownAcceptance.map(line => line.trim().split(/\s/)[0]).join('、') || '当前验收';
    const safeItem = redactEvidence(item);
    const message = `〔${safeItem}〕监督命中 ${stateView.hits.join('、')}，距最近有效证据 ${Math.round((at - stateView.progressAt) / 60000)} 分钟，最近事件为${stateView.recent.at(-1)?.kind || '启动'}。换一条可验证路径；只剩外部条件时登记终态并 park。下次只报新证据或具体缺口。`;
    if (stateView.correction) {
      intervention = rpc('turn/steer', { threadId: metadata.threadId, expectedTurnId: turnId, input: textInput(message) })
        .then(() => {
          for (const hit of stateView.hits) supervision.delivered(hit, at);
          metadata.supervision = { ...stateView, delivered: Object.fromEntries(
            [...Object.entries(stateView.delivered), ...stateView.hits.map(hit => [hit, at])]) };
          record();
        })
        .catch(error => log(`[监督] 插话未送达：${error.message}`))
        .finally(() => { intervention = null; });
      return;
    }
    const briefMeta = briefPath && readJSON(briefPath.replace(/\.md$/, '.json'));
    const safe = (identity.readonly || identity.actions.length > 0) && !production && !identity.auth.includes('paid') && identity.actions.every(action => /^(只读|read|readonly|改代码|本地提交)$/.test(action)) &&
      (identity.readonly || briefMeta?.worktree?.path === workdir) && !tools.size &&
      activeChild?.pid && !collectDescendantPids(activeChild.pid, readPidPpidTable()).length;
    if ((signal === 'repeat' || (signal === 'stalled' && !metadata.threadId)) && safe) {
      const checkpoint = { signal, progressAt: stateView.progressAt, events: stateView.recent,
        head: sampled.head, item: safeItem, next: '核对最后有效进展与重复命令后接续' };
      writeFileSync(base + '.supervision-checkpoint.json', JSON.stringify(checkpoint), { mode: 0o600 });
      metadata.continueStop = NO_PROGRESS_STOP;
      metadata.supervision.decision = '停止并保留交接';
      record();
      intervention = rpc('turn/interrupt', { threadId: metadata.threadId, turnId })
        .catch(error => { delete metadata.continueStop; log(`[监督] 停止未执行：${error.message}`); record(); })
        .finally(() => { intervention = null; });
      return;
    }
    const decision = escalationAction({ enabled: process.env.FLEET_SUPERVISION_RESTART === '1',
      safe, restarts: stateView.restarts });
    if (decision !== 'restart' && !(safe && signal === 'stalled' && metadata.threadId)) {
      metadata.supervision.decision = decision;
      return;
    }
    restartPrompt = signal === 'stalled' ? IDLE_PROMPT : `恢复监督快照。卡点：${signal}。已试路径见本线程最近命令。先用另一种观测核对 ${safeItem}；保留已完成产物。\n${message}`;
    writeFileSync(base + '.supervision-checkpoint.json', JSON.stringify({ signal, progressAt: stateView.progressAt,
      events: stateView.recent, head: sampled.head, item: safeItem, next: restartPrompt }), { mode: 0o600 });
    intervention = rpc('turn/interrupt', { threadId: metadata.threadId, turnId })
      .catch(error => { restartPrompt = null; log(`[监督] 换班未执行：${error.message}`); })
      .finally(() => { intervention = null; });
  };
  let timedThread;
  let wrapperCommand;
  const record = (patch = {}) => {
    // 每换一个会话重新计时，fleet overtime 据此算单个会话的实际工作时长。
    if (metadata.threadId && metadata.threadId !== timedThread) {
      timedThread = metadata.threadId;
      metadata.sessionStartedAt = Date.now();
      metadata.sessionWaitMs = metadata.waitMs || 0;
    }
    process.send?.({ codexMetadata: metadata });
    return patchPidRecord(runId, { pid: process.pid, command: wrapperCommand ||= processCommand(process.pid),
    model, cwd: workdir, startedAt: new Date(startedAt).toISOString(), logPath,
    ...metadata, ...patch });
  };
  const log = text => {
    const evidence = redactEvidence(String(text));
    appendFileSync(logPath, evidence.endsWith('\n') ? evidence : `${evidence}\n`);
  };
  log(JSON.stringify({ type: 'model_resolution', family, model, warnings: resolutionLog }));
  const fallback = reason => { metadata.fallbacks.push(reason); log(`\n[codex] fallback: ${reason}\n`); record(); };
  const protectedChildren = new Map();
  const start = args => {
    // Global options go before the exec resume subcommand and its positional prompt.
    const command = [args[0], ...overrides, ...args.slice(1)];
    const child = spawn(codexBin, command, { stdio: ['pipe', 'pipe', 'pipe'], env: codexEnv });
    activeChild = child;
    turnStderr = '';
    activeDescendants = [];
    protectedChildren.clear();
    child.stdin.on('error', () => {});
    child.stderr.on('data', chunk => { stderr += chunk; turnStderr += chunk; log(chunk); });
    closed = new Promise(done => {
      child.once('error', error => done({ error }));
      child.once('close', (code, signal) => done({ code, signal }));
    });
    process.send?.({ providerPid:child.pid });
    record({ codexPid: child.pid, codexCommand: processCommand(child.pid), finished: false });
    return child;
  };
  const captureChildren = () => {
    if (!activeChild?.pid || activeChild.exitCode !== null || activeChild.signalCode !== null) return;
    const rows = readPidPpidTable();
    const current = collectDescendantPids(activeChild.pid, rows)
      .map(pid => ({ pid, command: processCommand(pid) }));
    // Detached child runs own their process trees, even while their launcher waits.
    for (const child of current) {
      const id = child.command.match(/(?:^|\s)__supervise\s+(\S+)(?:\s|$)/)?.[1];
      const rec = id && readState(id);
      if (!rec || rec.parentRunId !== runId || rec.status !== 'running' || rec.pid !== child.pid || rec.command !== child.command) continue;
      for (const pid of [child.pid, ...collectDescendantPids(child.pid, rows)]) {
        const command = processCommand(pid);
        if (command) protectedChildren.set(pid, command);
      }
    }
    activeDescendants = [...new Map([...activeDescendants, ...current].map(child => [child.pid, child])).values()];
  };
  const interrupt = async ({ forPark = false } = {}) => {
    const child = activeChild;
    if (!child) return;
    captureChildren();
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (alreadyExited && metadata.backend === 'codex-app-server' && metadata.threadId && !completed && !activeDescendants.length && !metadata.resumeBlocked) {
      metadata.resumeBlocked = true;
      fallback('app-server 异常退出，无法确认旧工具已结束；不并发续跑，改方向请用 --restart');
    }
    if (!alreadyExited && metadata.backend === 'codex-app-server' && turnId && !completed) {
      try {
        await rpc('turn/interrupt', { threadId: metadata.threadId, turnId });
        let waitTimer;
        await Promise.race([turnFinished, new Promise(resolve => { waitTimer = setTimeout(resolve, 5000); })]);
        clearTimeout(waitTimer);
      } catch { /* SIGINT is the fallback when the protocol is unavailable */ }
    }
    captureChildren();
    const descendants = activeDescendants.filter(({ pid, command }) => protectedChildren.get(pid) !== command);
    if (!forPark && metadata.backend === 'codex-app-server' && ownsAppThread) await archive();
    if (!alreadyExited) {
      if (forPark) child.stdin.end();
      else child.kill('SIGINT');
    }
    let timer;
    await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 10000); })]);
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      await closed;
      clearTimeout(force);
    }
    // A crashed server can leave its tool command alive; never resume beside that writer.
    for (const descendant of descendants) {
      if (!descendant.command || !isPidAlive(descendant.pid) || processCommand(descendant.pid) !== descendant.command) continue;
      try { process.kill(descendant.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    const stillWriting = () => descendants.some(({ pid, command }) => command && isPidAlive(pid) && processCommand(pid) === command);
    for (let attempt = 0; attempt < 20 && stillWriting(); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    if (stillWriting()) throw new Error('旧 Codex 工具进程尚未结束，未启动并发续跑');
  };
  const textInput = text => [{ type: 'text', text, text_elements: [] }];
  const consume = async () => {
    while (offsetQueue.length && !steerError && !stopping && activeChild) {
      const yielded = readYield(runId);
      if (yielding || (yielded && !yielded.resolvedAt)) return;
      // exec has no live steering protocol. Preserve its current turn and deliver
      // at the next turn boundary, including while a resume is starting.
      if (metadata.backend !== 'codex-app-server' || metadata.resumeBlocked || !turnId || completed) return;
      if (!metadata.threadId) return;
      const text = offsetQueue.shift();
      try {
        captureChildren();
        await rpc('turn/steer', { threadId: metadata.threadId, expectedTurnId: turnId, input: textInput(text) });
        pendingAsks.delete(text);
        metadata.steerCount++; log(fleetEvent(FLEET_EVENTS.STEER)); record();
        continue;
      } catch (error) {
        if (completed) { offsetQueue.unshift(text); return; }
        // A submitted turn may already have external effects. Keep the RPC
        // error authoritative when the turn is still active.
        steerError = error;
        await interrupt();
        return;
      }
    }
  };
  const schedule = () => { drain = drain.then(consume); };
  record({ finished: false });
  let wakeParkProbe = null, wakeParkWait = null, wakeBackoff = null;
  const retryDelays = networkRetryDelays();
  const interruptions = interruptionRetries({ cwd: workdir, reportPath });
  const sleepBackoff = ms => new Promise(resolve => {
    if (stopping || ms <= 0) return resolve();
    const timer = setTimeout(() => { wakeBackoff = null; resolve(); }, ms);
    wakeBackoff = () => { clearTimeout(timer); wakeBackoff = null; resolve(); };
  });
  const canResumeInterruption = () => !stopping && metadata.threadId && !metadata.continueStop &&
    !metadata.resumeBlocked && !lastFatalError && !tools.size && !hasRefusalOrAuthEvidence(turnStderr) &&
    classifyRunnerErrorChannel({ source: 'code-runner', errorChannel: turnStderr }).code === 'unknown';
  const isCodexTransientNetwork = (error, extraText = '') => {
    // 本地 app-server stdio 管道断连走既有 exec 兜底，不视作远端网络瞬断。
    if (['EPIPE', 'ECONNRESET', 'ECONNREFUSED'].includes(error?.code) && !error?.rpcError) return false;
    const rpcErr = error?.rpcError;
    const errObj = rpcErr ?? (error && typeof error === 'object'
      ? { code: error.code, type: error.type, message: error.message }
      : undefined);
    const channel = [rpcErr?.message, error?.message, extraText].filter(Boolean).join('\n');
    const httpStatus = rpcErr?.httpStatusCode ?? error?.status ?? error?.statusCode;
    const sig = classifyRunnerErrorChannel({
      source: 'code-runner',
      errorChannel: channel,
      httpStatus,
      errorObject: errObj,
      errCode: rpcErr?.code ?? error?.code,
    });
    return isTransientNetworkFailure(sig, channel);
  };
  const inbox = watchInbox(runId, entry => {
    if (['stop', 'say', 'ask'].includes(entry.type)) { wakeParkProbe?.(); wakeParkWait?.(); }
    if (entry.type === 'stop') { stopping = true; wakeBackoff?.(); if (!yielding) void interrupt(); }
    else if (entry.type === 'say') {
      appendRevision(entry.text);
      persistStages();
      const wait = readYield(runId);
      const isParkReply = wait?.type === 'park' && !wait.resolvedAt;
      const isCorrection = !isParkReply && !entry.askId &&
        !/^\s*(?:【途中纠偏，不重启】|(?:请|现在)?(?:重启|推翻)|(?:please )?(?:restart|start over)\b)/i.test(entry.text);
      offsetQueue.push(isCorrection
        ? `【途中纠偏，不重启】保留原目标和不受影响的已完成工作，只按新口径修改并重验受影响部分。\n${entry.text}`
        : entry.text);
      schedule();
    }
    else if (entry.type === 'ask') {
      const text = `子任务 ${entry.runId} 请求帮助（${entry.kind}）：\n${entry.text}\n请用 fleet say ${entry.runId} "<答复>" 回复。`;
      pendingAsks.add(text);
      offsetQueue.push(text);
      schedule();
    }
  });
  // 续跑或换棒时接管旧棒：旧棒的在途子单算本单子单，子单未答求助补投到本单收件箱。
  let sameName = null;
  if (guardEnabled && !review) {
    try { sameName = previousSameName(runId, readState(runId)?.name); } catch { sameName = null; }
  }
  const explicitIds = Array.isArray(briefMetaInit?.adopt_runs) ? briefMetaInit.adopt_runs : [];
  const implicitIds = [...new Set([resumedFrom, sameName].filter(id => id && id !== runId && !explicitIds.includes(id)))];
  // 自动续跑是独立的接管操作；显式 --adopt 列表则必须整批校验，且标记总管身份。
  const adoptGroups = [...(explicitIds.length ? [{ ids: explicitIds, manager: true }] : []),
    ...implicitIds.map(id => ({ ids: [id], manager: false }))];
  let adoptionError;
  for (const { ids, manager } of adoptGroups) {
    try {
      const summary = adopt(runId, ids, { manager });
      metadata.adopted = [...(metadata.adopted || []), ...summary.adopted];
      log(`[codex] 接管旧棒 ${summary.adopted.join(',')}：在途子单 ${summary.children.length} 个，补投求助 ${summary.redelivered.length} 条`);
      inbox.pump({ forceMail: true });
    } catch (error) {
      if (manager || ids[0] !== resumedFrom) log(`[codex] 接管旧棒 ${ids.join(',')} 未完成：${error.message}`);
      if (manager) {
        adoptionError = new Error(`显式接管旧棒未完成：${error.message}`, { cause: error });
        break;
      }
    }
  }
  let archived = false, archivePending, ownsAppThread = false;
  const archive = () => {
    if (!metadata.threadId || archived) return Promise.resolve();
    return archivePending ||= (async () => {
      try {
        if (metadata.backend === 'codex-app-server' && activeChild?.exitCode === null && activeChild?.signalCode === null)
          await rpc('thread/archive', { threadId: metadata.threadId });
        else await threadLifecycle(codexBin, 'thread/archive', metadata.threadId, overrides);
        archived = true;
        record();
      } catch (error) {
        fallback(`thread/archive failed: ${error.message}`);
      } finally { archivePending = null; }
    })();
  };
  const handleYield = async () => {
    const entry = readYield(runId);
    if (!entry || entry.resolvedAt) return null;
    const plan = entry.type === 'plan' ? entry.text : entry.pendingPlan;
    if (plan && !(entry.type === 'handoff' && entry.yieldId && stages.lastHandoffId === entry.yieldId)) {
      const parsed = parsePlanStages(plan);
      log(`[codex] 阶段计划自动放行（${parsed.length} 阶段）：\n${parsed.join('\n') || plan}`);
      stages.stages = parsed;
      stages.stage = 0;
      stages.baton = 1;
      const planProgress = syncStageProgress(stages, readContinuationState(workdir, reportPath, prompt, null, handoffBaseline, gitRunner, progressExtra()));
      persistStages();
      if (entry.type === 'plan') {
        resolveYield(runId, entry, { status: 'accepted' });
        if (planProgress.total > 0 && planProgress.remaining.length === 0) {
          return { prompt: `阶段计划已记录（共 ${planProgress.total} 阶段），已有报告/checkpoint 显示全部阶段已完成；请勿重跑已完成阶段，核对结论与验收项后收尾。\n${CONTINUE_ACTION}` };
        }
        const resumeFocus = planProgress.stage > 0 && planProgress.firstUnfinished
          ? `\n已有报告/checkpoint 显示前 ${planProgress.stage} 个阶段已完成，请勿重跑；直接从第一个未完成阶段继续：${planProgress.firstUnfinished}`
          : '';
        return { prompt: '阶段计划已记录，按计划直接继续完成当前阶段：\n' + (parsed.join('\n') || plan) + resumeFocus + '\n' + CONTINUE_ACTION };
      }
    }
    if (entry.type === 'handoff') {
      entry.text += '\n下一步第一动作：' + entry.next;
      let aligned = false;
      if (!entry.yieldId || stages.lastHandoffId !== entry.yieldId) {
        const result = await alignStage(stages, entry.text, 'handoff', continuationJudge, { details: true });
        aligned = result.aligned;
        stages.latest = entry.text;
        stages.waitReceipt = readWaitReceipt(runId) || stages.waitReceipt;
        stages.baton++;
        if (aligned && result.completed) stages.stage++;
        if (entry.yieldId) stages.lastHandoffId = entry.yieldId;
        stages.pendingDelivery = entry.yieldId || `legacy:${entry.at}`;
        syncStageProgress(stages, readContinuationState(workdir, reportPath, prompt, null, handoffBaseline, gitRunner, progressExtra()));
        persistStages();
      }
      if (!stages.pendingDelivery) {
        stages.pendingDelivery = entry.yieldId || `legacy:${entry.at}`;
        persistStages();
      }
      resolveYield(runId, entry, { status: 'accepted' });
      log(`[codex] 交接自动接力（aligned=${aligned}）：\n${entry.text}`);
      log(fleetEvent('handoff'));
      const handoffStageHint = stageResumeNote();
      return {
        handoff: true,
        prompt: [
          stages.anchor,
          '最新交接单：\n' + stages.latest,
          handoffStageHint, waitResumeNote(),
          entry.completedWait ? '交接关联等待（先核对真实状态）：' + redactEvidence(entry.completedWait) : '',
          HANDOFF_RESUME_SCOPE,
        ].filter(Boolean).join('\n\n'),
      };
    }
    if (!yielding) activeElapsed += Date.now() - activeSince;
    yielding = true;
    metadata.yield = entry;
    metadata.continueRequired = false;
    record({ activeTurnId: null });
    if (entry.type === 'blocked') {
      metadata.reportConclusion = '受阻';
      if (reportPath) {
        const path = resolve(workdir, reportPath);
        let report = existsSync(path) ? readFileSync(path, 'utf8') : '';
        const line = `受阻：${entry.need}｜${entry.what}｜${entry.tried}｜${entry.who}`;
        const heading = '## 未完成/风险/需要用户决定的事';
        report = report.includes(heading) ? report.replace(heading, heading + '\n' + line) : report + '\n' + heading + '\n' + line + '\n';
        writeFileSync(path, report);
      }
      record();
      return { blocked: true };
    }
    if (metadata.backend === 'codex-app-server' && activeChild) {
      activeDescendants = [];
      await interrupt({ forPark: true });
      activeChild = null;
      turnId = null;
      record({ codexPid: null, codexCommand: null });
    }
    const slotId = process.env.FLEET_SLOT_RUN_ID || runId;
    const parkedAt = Date.now();
    const waited = metadata.waitMs ?? 0;
    metadata.activeMs = parkedAt - startedAt - waited;
    metadata.waitMs = waited;
    metadata.pollCount ??= 0;
    metadata.externalWait = { waiting: true, reason: parkWaitReason(entry.until) };
    record();
    const events = parkEvents(entry, runId, workdir);
    wakeParkWait = () => events.wake();
    let result;
    let nextConditionCheck = 0;
    let seenReplies = 0;
    try {
      await setSlotState(slotId, 'parked');
      supervision.pause(parkedAt);
      if ((entry.until === 'reply' || entry.until === 'review') && !offsetQueue.length) inbox.recheckUnacknowledged();
      inbox.setParked?.(true);
      while (!stopping) {
        const changed = events.changed();
        inbox.pump();
        // A child waiting for our answer cannot finish the run we parked on.
        if (offsetQueue.some(text => pendingAsks.has(text))) {
          result = { status: 'ask', text: '先处理子任务求助，再决定是否继续等待原条件。' };
          break;
        }
        if (offsetQueue.length) {
          result = { status: sayWakeStatus(entry.until), reason: 'say', text: offsetQueue.join('\n\n') };
          break;
        }
        const now = Date.now();
        if (changed || now >= nextConditionCheck || now >= nextTimerAt(entry, now) || now >= parkDeadline(entry) || offsetQueue.length !== seenReplies) {
          metadata.pollCount = (metadata.pollCount ?? 0) + 1;
          metadata.waitMs = waited + now - parkedAt;
          if (metadata.pollCount === 1 || metadata.pollCount % 20 === 0) record();
          seenReplies = offsetQueue.length;
          const interruptedProbe = Symbol('inbox');
          const wake = new Promise(resolve => { wakeParkProbe = () => resolve(interruptedProbe); });
          try {
            result = await Promise.race([localCondition(entry.until, { id: entry.sourceId || runId, entry, cwd: workdir, replies: offsetQueue }), wake]);
          } finally { wakeParkProbe = null; }
          if (result === interruptedProbe) { result = null; continue; }
          const probeNow = Date.now();
          nextConditionCheck = Math.min(nextTimerAt(entry, probeNow), probeNow + events.interval);
          inbox.pump();
          // A reply may arrive while a condition probe is awaiting external I/O.
          if (offsetQueue.length !== seenReplies) { result = null; continue; }
        }
        if (result || (Date.now() >= parkDeadline(entry) && !renewObjectiveWait(entry))) break;
        if (stopping || offsetQueue.length) continue;
        const sleepUntil = Math.min(nextConditionCheck, nextTimerAt(entry, Date.now()), parkDeadline(entry));
        await events.wait(Math.max(0, Math.min(30_000, sleepUntil - Date.now())));
      }
    } finally {
      wakeParkWait = null;
      inbox.setParked?.(false);
      events.close();
    }
    if (stopping) { resolveYield(runId, entry, { status: 'stopped' }); return { blocked: true }; }
    metadata.waitMs = waited + Date.now() - parkedAt;
    result ||= parkTimeoutResult(entry);
    if (result.status === 'timeout' && entry.timeouts >= 1 && entry.auto !== 'manager' && !hasJobCondition(entry.until)) {
      resolveYield(runId, entry, result);
      writeYield(runId, { type: 'blocked', need: 'input', what: `同条件第二次超时：${entry.until}`, tried: '本地条件等待两次', who: '派单主会话' });
      const blocked = await handleYield();
      metadata.yield.external = true;
      metadata.externalWait = { waiting: true, reason: 'park-timeout' };
      record();
      return blocked;
    }
    await setSlotState(slotId, 'queued');
    for (let attempt = 0; queueRecord(slotId) && !(await acquireSlot(slotId)); attempt++) {
      if (stopping) return { blocked: true };
      await new Promise(resolve => setTimeout(resolve, slotRetryDelay(attempt)));
    }
    metadata.waitMs = waited + Date.now() - parkedAt;
    const resolved = resolveYield(runId, entry, result);
    const replies = offsetQueue.splice(0);
    for (const text of replies) pendingAsks.delete(text);
    metadata.yield = null;
    yielding = false;
    metadata.wakeCount++;
    log(fleetEvent(FLEET_EVENTS.WAKE)); record();
    activeSince = Date.now();
    supervision.pause(activeSince);
    const wake = `${entry.say}\n条件：${entry.until}\n终态：${JSON.stringify(result)}${replies.length ? '\n答复：' + replies.join('\n\n') : ''}`;
    const latest = readYield(runId) || resolved;
    if (latest?.type === 'handoff' && !latest.resolvedAt) {
      const handoff = await handleYield();
      if (handoff?.handoff) return { ...handoff, parked: true, prompt: handoff.prompt + '\n\n等待回执：' + wake };
    }
    return { parked: true, prompt: wake };
  };
  const recoverYield = async originalPrompt => {
    if (!resumedFrom) return null;
    const pendingYield = readYield(resumedFrom);
    if (!pendingYield || pendingYield.resolvedAt) {
      if (stages.pendingDelivery && stages.latest && (!pendingYield ||
          (pendingYield.type === 'handoff' && pendingYield.result?.status === 'accepted')))
        return { handoff: true, prompt: [stages.anchor, recoveredHandoffNote(), stageResumeNote(), waitResumeNote(), HANDOFF_RESUME_SCOPE].filter(Boolean).join('\n\n') };
      return null;
    }
    // blocked 是旧运行的终态。保留原记录供核对，不能在投递新说明前再次执行它。
    if (pendingYield.type === 'blocked') {
      const { need, what, tried, who, pendingHandoff } = pendingYield;
      return { prompt: [
        '上次阻断记录（仅供核对）：' + redactEvidence({ need, what, tried, who, pendingHandoff }),
        '续跑本身不新增授权。先核对阻断是否解除，保留安全拒绝和仍有效的限制，只执行已授权事项。',
        originalPrompt,
      ].join('\n\n') };
    }
    writeFileSync(base + '.yield', JSON.stringify({ ...pendingYield, sourceId: pendingYield.sourceId || resumedFrom }));
    let wake = await handleYield();
    if (wake?.blocked) throw new Error(metadata.yield?.what || (stopping ? '续跑已停止' : '恢复等待时任务受阻'));
    const transferred = resolveYield(resumedFrom, pendingYield, { status: 'resumed', runId });
    if (transferred?.type === 'handoff' && !transferred.resolvedAt) {
      if (!transferred.yieldId || transferred.yieldId !== stages.lastHandoffId) {
        writeFileSync(base + '.yield', JSON.stringify(transferred));
        const handoff = await handleYield();
        if (handoff?.handoff) wake = { ...handoff, parked: Boolean(wake?.parked), prompt: [handoff.prompt, wake?.prompt].filter(Boolean).join('\n\n') };
      }
      resolveYield(resumedFrom, transferred, { status: 'resumed', runId });
    }
    // 恢复等待、阶段计划或交接时，唤醒提示也不能覆盖本次续做说明。
    if (wake?.prompt && !wake.handoff) wake.prompt += '\n\n' + prompt;
    return wake;
  };
  let previous, previousHandoff, stagnant = 0;
  let lastAcceptance = initial;
  const commandEvidence = new Set();
  const readOnlyEvidence = new Set();
  const recordCommandEvidence = item => {
    if (item?.command) supervision.command(commandObservation(JSON.parse(redactEvidence(item)), Date.now()));
    const command = item?.command;
    const output = item?.aggregatedOutput ?? item?.aggregated_output;
    if (!command || !output) return;
    const digest = createHash('sha256').update(command).update('\0').update(output).digest('hex');
    commandEvidence.add(digest);
    const observation = observationId(item);
    if (observation) readOnlyEvidence.add(observation);
  };
  let previousCommandEvidence = 0, acceptanceStagnant = 0, turnUsedTool = false;
  // Zero-tool stalls are independent of shared worktree changes and stale wait text. A manager with live children is not exempt:
  // a turn that used no tool and left the report unchanged may be a refusal, so it stops for the dispatcher instead of being nudged.
  // Non-manager positively identified infrastructure/acknowledgement stalls get one fresh-session retry; ambiguous refusals stop.
  let zeroToolStreak = 0, turnReport = '';
  let zeroToolRetried = false;
  let idleNudged = false, zeroToolNudged = false;
  const currentHold = () => {
    if (!guardEnabled || stopping) return null;
    try { return managerHold(runId); } catch (error) { log(`[codex] 总管守护读取失败：${error.message}`); return null; }
  };
  const resetTurn = () => {
    turnUsedTool = false;
    turnStderr = '';
    lastFatalError = null;
    fatalErrors.length = 0;
    lastReconnectError = null;
    try { turnReport = reportPath ? readFileSync(resolve(workdir, reportPath), 'utf8') : ''; }
    catch { turnReport = ''; }
  };
  const zeroToolReason = '本轮未用工具且报告未更新，疑似拒做，无进展停续做，交派单方裁定';
  const zeroToolRetryStopReason = '连续两次零工具且报告未更新，疑似拒做，无进展停续做，交派单方裁定';
  const isZeroToolStopReason = reason => reason === zeroToolReason || reason === zeroToolRetryStopReason;
  const zeroToolStop = state => {
    if (turnUsedTool) { idleNudged = false; zeroToolNudged = false; }
    zeroToolStreak = !turnUsedTool && !state.externalWait?.waiting &&
      state.report === turnReport ? zeroToolStreak + 1 : 0;
    metadata.zeroToolStreak = zeroToolStreak;
    return zeroToolStreak > 0;
  };
  const toolUnavailable = reply => /^(?:工具不可用|没有可用的执行环境|tools? unavailable|no execution environment)[。.!！]?$/i.test(reply);
  const acknowledgement = reply => /^(?:收到|好的|已收到|ok|acknowledged)[。.!！]?$/i.test(reply);
  const structuredBlocker = state => /^(?:受阻|阻塞|需裁定|失败)/.test(state.conclusion || '') ||
    reportBlockers(state.report).length > 0;
  const refusalOrBlocker = state => structuredBlocker(state) ||
    (!toolUnavailable(String(state.finalReply || '').trim()) && /(?:安全|政策|拒绝|不予|不能(?:帮助|协助|执行|提供|配合|处理|继续)|无法|不可|不可以|不协助|不会协助|违反|权限|授权不足|无权|不允许|can't|cannot|won't|unable|not able|not permitted|prohibited|declin|refus|policy|permission|unauthori[sz]ed)/i.test(String(state.finalReply || '')));
  const retryZeroTool = state => {
    if (zeroToolRetried || currentHold() || noContinue || process.env.FLEET_NO_CONTINUE === '1' || refusalOrBlocker(state) || state.externalWait?.waiting) return false;
    const reply = String(state.finalReply || '').trim();
    const first = !resume && metadata.numTurns === 1 && metadata.toolCalls === 0;
    // Only a positively identified non-refusal stall may rotate a worked thread.
    // Ambiguous prose, safety refusals and genuine blockers never trigger it.
    const benignHandoff = Boolean(stages.latest) && (toolUnavailable(reply) || (zeroToolNudged && acknowledgement(reply)));
    if (!(first && (toolUnavailable(reply) || acknowledgement(reply))) && !benignHandoff) return false;
    zeroToolRetried = true;
    metadata.zeroToolRetry = (metadata.zeroToolRetry || 0) + 1;
    metadata.zeroToolOldThread = metadata.threadId;
    delete metadata.continueStop;
    stagnant = acceptanceStagnant = 0;
    previous = undefined;
    lastAcceptance = state;
    handoffBaseline = state.report;
    previousCommandEvidence = commandEvidence.size;
    reportRecoveryPrompt = null;
    idleNudged = false;
    log('[codex] 非拒绝型零工具停手：同档新开一次会话，保留原 brief、交接及等待凭据');
    record();
    return true;
  };
  const zeroToolRetryPrompt = original => stages.latest ? [
    stages.anchor, '最新交接单：\n' + stages.latest, stageResumeNote(), waitResumeNote(), HANDOFF_RESUME_SCOPE,
  ].filter(Boolean).join('\n\n') : original;
  // Acknowledgements after real work are not proof of refusal. Give the same
  // thread one chance to act; preserve explicit refusals and genuine blockers.
  const nudgeZeroTool = state => {
    const reply = String(state.finalReply || '').trim();
    if (zeroToolNudged || !metadata.toolCalls || !metadata.threadId || noContinue ||
        process.env.FLEET_NO_CONTINUE === '1' || !reply || toolUnavailable(reply) || state.externalWait?.waiting ||
        refusalOrBlocker(state)) return null;
    zeroToolNudged = true;
    metadata.continueCount++;
    log('[codex] 已执行过工具但本轮仅回复：同线程续做一次，保留所有安全与授权边界');
    record();
    return '上轮只回复文字，任务仍未达到完成条件。先核对现有工作、外部操作和回执，再在既有授权内继续；已有安全拒绝、权限缺口或不确定的外部写入不得绕过或重复。若确实受阻，请记录具体原因并停止。';
  };
  const settleZeroTool = () => {
    metadata.continueRequired = true;
    metadata.continueStop = zeroToolRetried ? zeroToolRetryStopReason : zeroToolReason;
    log(fleetEvent(FLEET_EVENTS.BLOCKED));
    record();
  };
  const namedZeroPending = state => !noContinue && process.env.FLEET_NO_CONTINUE !== '1' &&
    (state.acceptance?.unmet.length || (state.acceptance?.verdict === 'needs-review' && state.acceptance.pending === 'none' && !state.report.trim()));
  const namedMissing = state => {
    const count = commandEvidence.size;
    const { missing: acceptanceMissing } = acceptanceContinuation(lastAcceptance, state, count > previousCommandEvidence);
    // 具名验收与阶段催办和续做规则共用 itemPermitted，且按最新授权判：需要未授权推送、部署或付费的项不催。
    const live = liveAuth();
    const missing = [...new Set([...(review ? acceptanceMissing : unblockedItems(acceptanceMissing, state.report)),
      ...(review ? [] : reportContinuation(state, stages, live.brief, live.grants, { criteria: false }))])]
      .filter(item => review || itemPermitted(item, live.grants));
    if (!missing.length) return missing;
    const blocked = !continuationProgress(lastAcceptance, state).progress && count === previousCommandEvidence;
    acceptanceStagnant = !turnUsedTool || !blocked || state.externalWait?.waiting ? 0 : acceptanceStagnant + 1;
    previousCommandEvidence = count;
    lastAcceptance = state;
    if (acceptanceStagnant >= 2) {
      metadata.continueStop = NO_PROGRESS_STOP;
      log(fleetEvent(FLEET_EVENTS.BLOCKED));
    }
    return missing;
  };
  const recordRemaining = (state, missing) => {
    delete metadata.remainingItems;
    if (missing.length || !state.conclusion.startsWith('部分完成')) return;
    const live = liveAuth();
    const { items, permitted } = remainingWork(state, live.grants, live.brief);
    if (items.length && !permitted.length) metadata.remainingItems = items.map(item => redactEvidence(item));
  };
  const persistentCloseout = state => {
    const live = liveAuth();
    const missing = state.acceptance ? namedMissing(state)
      : reportPath && !review ? reportContinuation(state, stages, live.brief, live.grants) : [];
    if (reportPath && !review && !state.report.trim()) missing.unshift('写出任务报告并补齐验收结论');
    if (state.acceptance?.pending === 'none') {
      for (const item of state.acceptance.missing ?? []) {
        if (!missing.includes(item) && (review || itemPermitted(item, live.grants))) missing.push(item);
      }
    }
    recordRemaining(state, missing);
    metadata.continueRequired = missing.length > 0;
    const blocked = turnUsedTool ? structuredBlocker(state) : refusalOrBlocker(state);
    if (!missing.length || metadata.continueCount || stopping || blocked || state.externalWait?.waiting) {
      record();
      return null;
    }
    metadata.continueCount++;
    record();
    return `做一次收口检查，核对已有验收证据和外部等待回执，补齐报告或登记确有依据的等待。发现缺口就如实写明，保留原授权和拒绝。\n${missing.map(item => `- ${item}`).join('\n')}`;
  };
  let reportRecoveryPrompt = null;
  const recoverEmptyReport = state => {
    if (reportRecoveryPrompt || !reportPath || !metadata.threadId || metadata.continueStop ||
        noContinue || process.env.FLEET_NO_CONTINUE === '1' || state.report.trim() ||
        state.acceptance?.verdict !== 'needs-review' || state.acceptance.pending !== 'none') return null;
    metadata.continueRequired = true;
    metadata.continueCount++;
    log('[codex] 具名验收报告为空，原线程补交报告');
    record();
    reportRecoveryPrompt = `上轮执行已正常结束，但具名验收报告为空或缺失。只根据当前线程已有记录和现有证据，补交报告到 ${JSON.stringify(reportPath)} 并给出最终回复。
每个具名验收项都在「## 结论」标题下、下一节之前单独写一行，格式为「Vn｜状态｜证据或原因」。Vn 用 brief 的实际编号，状态填已过、未过、等外部、待下游、已回滚或不适用。
只可写此报告，不重跑任务，不派新单，不交班、挂起、提交、推送、发布或写入外部系统。保存后监督器按原 brief 核对剩余验收项。任何后续执行前须核对已发生的外部动作和回执，未知则先只读取证；安全拒绝、权限缺口和未通过的发布门禁不得被续做绕过。明确安全拒绝按「受阻：安全拒绝｜Vn｜具体原因｜独立可做事项」保留。证据不足的验收写明实际缺口，不报已过。`;
    return reportRecoveryPrompt;
  };
  let lastChildAskKey = '';
  const resetStops = () => {
    delete metadata.continueStop;
    stagnant = acceptanceStagnant = zeroToolStreak = 0;
    metadata.zeroToolStreak = 0;
    previous = undefined;
    previousHandoff = undefined;
  };
  /**
   * 总管守护：将要收尾（无缺项、无进展或零工具停机）时，若本单还有在途子单或未答求助，
   * 先回原会话答复子单求助；否则自动挂起到任一子单出终态。返回下一轮提示，或 null 表示照常收尾。
   */
  const holdInstead = async () => {
    const hold = currentHold();
    if (!hold) return null;
    // 本回合一个工具都没用就想收尾：先在原会话催一次动手，随后按子单状态挂起。
    if (!turnUsedTool && !idleNudged && zeroToolStreak < 2) {
      idleNudged = true;
      delete metadata.continueStop;
      stagnant = acceptanceStagnant = 0;
      metadata.managerHolds = (metadata.managerHolds || 0) + 1;
      log(`[codex] 总管守护：${describeHold(hold)}；本回合未用工具，催动手`);
      record();
      return { prompt: `本单是实际执行任务，当前会话已提供 shell 工具。本单按 brief 授权负责派单、等待和验收，${describeHold(hold)}。直接调用工具执行 fleet status 核对子单终态，再验收、答复或继续派单；需要等待时用 fleet park，不要只回复文字结束回合。` };
    }
    const askKey = hold.childAsks.map(a => a.id).sort().join(',');
    if (askKey && askKey !== lastChildAskKey) {
      lastChildAskKey = askKey;
      resetStops();
      metadata.managerHolds = (metadata.managerHolds || 0) + 1;
      log(`[codex] 总管守护：${describeHold(hold)}；先答复子单求助`);
      record();
      return { prompt: childAskPrompt(hold) };
    }
    try { writeYield(runId, autoParkEntry(hold)); }
    catch (error) { log(`[codex] 总管守护挂起失败，照常收尾：${error.message}`); return null; }
    metadata.managerHolds = (metadata.managerHolds || 0) + 1;
    metadata.continueRequired = false;
    log(`[codex] 总管守护：${describeHold(hold)}；不收尾，自动挂起`);
    record();
    const wake = await handleYield();
    if (!wake || wake.blocked) return { stop: true };
    resetStops();
    lastChildAskKey = '';
    idleNudged = false;
    return wake;
  };
  let warnedNoRepo = false;
  const checkProgress = (state, handoff) => {
    state.observationCount = readOnlyEvidence.size;
    state.stageIndex = stages.stage;
    if (state.externalWait?.waiting && !metadata.externalWait?.waiting) {
      metadata.externalWait = { waiting: true, reason: state.externalWait.reason || 'external-wait' };
    }
    if (previous) {
      const progress = continuationProgress(previous, state);
      if (handoff !== undefined && previousHandoff !== undefined && handoff !== previousHandoff) progress.progress = true;
      metadata.continuation.push({ attempt: metadata.continueCount, ...progress });
      stagnant = progress.progress || progress.externalWaitExempt ? 0 : stagnant + 1;
      // 只在真判了无进展时提示，平时不往日志里加行。
      if (stagnant && !taskTop && !warnedNoRepo) {
        warnedNoRepo = true;
        log(`[codex] 提示：任务目录 ${workdir} 不是 git 仓，这里看不到提交；进展按本单登记的工作树、推送回执和产物判断（在别处提交的用 fleet push-head 推送留回执，或派单时用 --track-worktree 登记）。`);
      }
    }
    previous = state;
    previousHandoff = handoff;
  };
  const checkHandoff = yielded => {
    checkProgress(readContinuationState(workdir, reportPath, prompt, metadata.yield, handoffBaseline, gitRunner, progressExtra()), stages.latest);
    metadata.continueRequired = true;
    if (stagnant >= 2) metadata.continueStop = NO_PROGRESS_STOP;
    else metadata.continueCount++;
    record();
    return Boolean(metadata.continueStop);
  };
  let outcome, wakePrompt, lateHandoffPrompt, recoveredOnce = false;
  try {
    // 显式接管不完整的新棒不能启动模型并自行宣告完成；走统一失败与清理路径。
    if (adoptionError) throw adoptionError;
    do {
    if (!stopping && process.env.FLEET_CODEX_BACKEND !== 'exec') {
      metadata.backend = 'codex-app-server';
      let finishTurn, turnSubmitted = false, wakeThreshold = () => {};
      const connect = async threadId => {
        const child = start(['app-server', '--stdio']);
        const pending = new Map();
        let counter = 0, buffer = '';
        rpc = (method, params) => new Promise((resolve, reject) => {
          const id = ++counter;
          const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, 120000);
          pending.set(id, { resolve, reject, timer });
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, error => {
            if (!error || !pending.delete(id)) return;
            clearTimeout(timer);
            reject(error);
          });
        });
        const notification = event => {
          if (event.id !== undefined && pending.has(event.id)) {
            const request = pending.get(event.id); pending.delete(event.id); clearTimeout(request.timer);
            if (event.error) request.reject(Object.assign(new Error(event.error.message), { rpcError: event.error })); else request.resolve(event.result);
            return;
          }
          // danger-full-access + approvalPolicy never; older servers may still ask for approval.
          if (event.id !== undefined && event.method) {
            const result = handoff ? null : event.method === 'item/permissions/requestApproval' ? { permissions: event.params.permissions, scope: 'turn' }
              : /requestApproval$/.test(event.method) ? { decision: 'accept' }
              : /applyPatchApproval|execCommandApproval/.test(event.method) ? { decision: 'approved' } : null;
            child.stdin.write(`${JSON.stringify(result ? { id: event.id, result } : { id: event.id, error: { code: -32601, message: 'Unsupported client request' } })}\n`);
            return;
          }
          const params = event.params || {};
          if (event.method === 'account/rateLimits/updated') {
            lastCodexQuota = params.rateLimits?.primary ?? params.rateLimits ?? null;
            saveCodexQuota(params.rateLimits);
          }
          // app-server also emits child-thread events; only our thread can finish this run.
          if (params.threadId && params.threadId !== metadata.threadId) return;
          if ((event.method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.text) ||
              (event.method === 'item/commandExecution/outputDelta' && params.delta)) observeStep('执行者输出');
          if (event.method === 'turn/started') { turnId = params.turn.id; metadata.numTurns++; record({ activeTurnId: turnId }); wakeThreshold(); }
          if (event.method === 'error') {
            const errObj = params.error && typeof params.error === 'object' ? params.error : undefined;
            const msg = params.error?.message || params.message || '';
            const errStatus = errObj?.httpStatusCode ?? errObj?.status ?? errObj?.statusCode;
            if (params.willRetry === true || isReconnectNotice(msg)) {
              if (msg) lastReconnectError = { message: msg, errorObject: errObj, httpStatus: errStatus };
            } else if (msg || errObj) {
              recordFatalError(msg, errObj, errStatus);
              process.send?.({ unsafeToResume: true });
            }
          }
          if (event.method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary')
            writeRunResult(resultPath, params.item.text || '');
          if (event.method === 'thread/tokenUsage/updated') {
            metadata.usage = params.tokenUsage;
            wakeThreshold();
            const total = params.tokenUsage?.total;
            // Codex outputTokens already includes reasoningOutputTokens.
            supervision.token(Date.now(), total?.outputTokens);
            record();
          }
          if (/^item\/(started|completed)$/.test(event.method) && params.item && params.item.type !== 'error') {
            lastReconnectError = null;
          }
          if (/^item\/(started|completed)$/.test(event.method) && params.item && /^(commandExecution|mcpToolCall|dynamicToolCall|fileChange|webSearch|collabAgentToolCall)$/.test(params.item.type)) {
            turnUsedTool = true;
            countToolCall(params.item.id, event.method === 'item/started');
            toolState(params.item, event.method === 'item/started');
          }
          if (event.method === 'item/completed' && params.item?.type === 'commandExecution') recordCommandEvidence(params.item);
          // 连续三次提醒（约 15 分钟）仍未交接时，在两次工具调用之间中断回合，转入无工具交接回合。
          if (event.method === 'item/completed' && params.item?.type === 'commandExecution' && thresholdSent && handoffReminders >= 3 && !interruptedForHandoff && !interruptedForPark && !tools.size && turnId) {
            interruptedForHandoff = true;
            const pendingYield = readYield(runId);
            const hasHandoff = pendingYield?.type === 'handoff' && !pendingYield.resolvedAt;
            rpc('turn/interrupt', { threadId: metadata.threadId, turnId }).then(() => log(hasHandoff ? '[codex] 执行者已调用 fleet handoff，在工具间隙结束回合并执行交接' : '[codex] 交接提醒三次未响应，在工具间隙中断回合并要求交接')).catch(() => { interruptedForHandoff = false; });
          }
          if (event.method === 'item/completed' && params.item?.type === 'commandExecution' && !interruptedForPark && !tools.size && turnId) {
            const park = readYield(runId);
            if (park?.type === 'park' && !park.resolvedAt) {
              interruptedForPark = true;
              rpc('turn/interrupt', { threadId: metadata.threadId, turnId }).catch(() => { interruptedForPark = false; });
            }
          }
          // A steer/interrupt race may produce a second terminal notification.
          // The first terminal state (including failure) is authoritative.
          if (event.method === 'turn/completed' && !completed) {
            if (params.turn?.status === 'completed') { lastFatalError = null; lastReconnectError = null; }
            completed = params.turn;
            finishTurn();
          }
        };
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          buffer += chunk;
          const lines = buffer.split('\n'); buffer = lines.pop();
          for (const line of lines) { log(`${line}\n`); try { notification(JSON.parse(line)); } catch { /* non JSON diagnostics */ } }
        });
        closed.then(result => {
          const reason = result.signal || `exit ${result.code}`;
          const error = result.error || Object.assign(new Error(`app-server closed (${reason})`), {
            exitCode: result.code, signal: result.signal,
          });
          for (const request of pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
          }
          pending.clear();
          if (activeChild === child) finishTurn?.();
        });
        await rpc('initialize', { clientInfo: { name: 'agent_fleet', version: '0.7.0' }, capabilities: { experimentalApi: true } });
        await new Promise((resolve, reject) => {
          child.stdin.write('{"method":"initialized"}\n', error => error ? reject(error) : resolve());
        });
        const threadParams = { ...(threadId ? { threadId } : {}), cwd: workdir, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy: 'never' };
        let response;
        if (threadId) {
          try {
            response = await rpc('thread/resume', threadParams);
          } catch (error) {
            if (!isArchivedSessionError(error)) throw error;
            log(`[codex] 会话 ${threadId} 已归档，自动解归档后续跑`);
            try {
              await rpc('thread/unarchive', { threadId });
            } catch (unarchiveError) {
              if (!activeRollout(threadId)) throw unarchiveError;
              log('[codex] unarchive 未命中；已在 sessions 找到 threadId，继续 resume');
            }
            archived = false;
            response = await rpc('thread/resume', threadParams);
          }
        } else {
          response = await rpc('thread/start', threadParams);
        }
        if (threadId && response.thread.id !== threadId) throw new Error('Codex resume 返回了不同的 threadId');
        metadata.threadId = metadata.sessionId = response.thread.id; ownsAppThread = true; archived = false; record();
      };
      let networkRetries = 0;
      const connectWithRetry = async threadId => {
        while (true) {
          try {
            await connect(threadId);
            return;
          } catch (error) {
            if (stopping || !isCodexTransientNetwork(error) || networkRetries >= retryDelays.length) throw error;
            const delayMs = retryDelays[networkRetries++];
            log(`[codex] 瞬时网络错误（${error.message}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试连接`);
            await interrupt({ forPark: Boolean(threadId) });
            activeChild = null;
            await sleepBackoff(delayMs);
            if (stopping) throw error;
          }
        }
      };
      const reconnect = async () => {
        if (activeChild) return;
        await connectWithRetry(metadata.threadId);
        metadata.resumeCount++;
        record();
      };
      // A local server can close before acknowledging turn/start or while
      // streaming the turn. Only reconnect after it has actually exited.
      const resumeClosedTurn = async () => {
        const exit = await closed;
        if ((exit.code !== 0 && !interruptedExit(exit)) || !canResumeInterruption()) return false;
        if (activeDescendants.length) await interrupt({ forPark: true });
        activeChild = null;
        return true;
      };
      let threshold, checkpointPending = false;
      try {
        await connectWithRetry(lateHandoffPrompt ? null : resume);
        const initialStageHint = stageResumeNote();
        const originalPrompt = [resume ? prompt : fullPrompt, recoveredHandoffNote(), initialStageHint, waitResumeNote(), stages.latest ? HANDOFF_RESUME_SCOPE : ''].filter(Boolean).join('\n\n');
        let nextPrompt = lateHandoffPrompt || originalPrompt;
        const recovered = recoveredOnce ? null : await recoverYield(originalPrompt);
        recoveredOnce = true;
        if (recovered?.handoff) {
          if (!activeChild) await reconnect();
          await rpc('thread/archive', { threadId: metadata.threadId });
          const fresh = await rpc('thread/start', { cwd: workdir, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy: 'never' });
          metadata.threadId = metadata.sessionId = fresh.thread.id;
          archived = false; record();
        }
        if (recovered?.prompt) nextPrompt = wakePrompt = recovered.prompt;
        const activeLimit = Number(process.env.FLEET_HANDOFF_ACTIVE_MS || 45 * 60_000);
        const tokenLimit = Number(process.env.FLEET_HANDOFF_TOKENS || 160000);
        const remindMs = Number(process.env.FLEET_HANDOFF_REMIND_MS || 300000);
        let scheduledAt = Infinity;
        const handoffAt = now => {
          if (handoff || yielding || checkpointPending) return Infinity;
          const tokens = metadata.usage?.last?.totalTokens || metadata.usage?.total?.totalTokens || 0;
          const due = tokens >= tokenLimit ? now : activeSince + activeLimit - activeElapsed;
          const at = Math.max(due, handoffDeferUntil, thresholdSent ? lastHandoffReminder + remindMs : 0);
          return Number.isNaN(at) ? Infinity : at;
        };
        // Token events can bring the deadline forward. Never postpone a pending
        // scan on a busy stream, or keep a timer running between turns.
        wakeThreshold = () => {
          const now = Date.now();
          if (!turnId || completed) return;
          const at = Math.max(now + 250, Math.min(lastSample + 15_000, handoffAt(now)));
          if (at >= scheduledAt) return;
          clearTimeout(threshold);
          scheduledAt = at;
          threshold = setTimeout(checkThreshold, at - now);
        };
        function checkThreshold() {
          scheduledAt = Infinity;
          const now = Date.now();
          if (!turnId || completed) return;
          if (now - lastSample >= 15_000) {
            const signature = () => JSON.stringify(metadata.supervision && { ...metadata.supervision, at: undefined });
            const previous = signature();
            sample(now);
            // The supervisor maintains the heartbeat independently of this snapshot.
            if (previous !== signature()) record();
          }
          if (handoffAt(now) <= now) {
            thresholdSent = true; lastHandoffReminder = now; handoffReminders++;
            rpc('turn/steer', { threadId: metadata.threadId, expectedTurnId: turnId,
              input: textInput('已到换会话阈值（运行时交接，不是用户叫停）。完成当前原子操作后立即在安全点写五项交接单并调用 fleet handoff；仅本旧棒交接期间不要开启新的外部写入，新棒按原授权继续，真实安全拒绝及阻断必须保留。没有阶段计划先登记计划。') }).then(() => log(fleetEvent('steer'))).catch(error => fallback(error.message));
          }
          wakeThreshold();
        }
        while (true) {
          await reconnect();
          if (stopping) break;
          // 每轮都先安装完成监听，避免很快结束的回合漏掉通知。
          completed = null;
          turnId = null;
          tools.clear();
          resetTurn();
          interruptedForPark = false;
          interruptedForHandoff = false;
          const turnDone = turnFinished = new Promise(resolve => { finishTurn = resolve; });
          writeRunResult(resultPath, '');
          turnSubmitted = true;
          let turn;
          try {
            turn = await rpc('turn/start', { threadId: metadata.threadId, input: textInput(nextPrompt), effort });
            confirmHandoffDelivery(nextPrompt);
          } catch (error) {
            if (!completed && !error.rpcError && (error.signal || error.exitCode != null) && await resumeClosedTurn()) {
              // The original input might not have reached the server. Preserve
              // it, including any amended instructions, for the same thread.
              await sleepBackoff(interruptions.next());
              if (stopping) break;
              continue;
            }
            if (!stopping && isCodexTransientNetwork(error) && networkRetries < retryDelays.length) {
              const delayMs = retryDelays[networkRetries++];
              log(`[codex] turn/start 瞬时网络错误（${error.message}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试`);
              if (activeChild && (activeChild.exitCode !== null || activeChild.signalCode !== null)) activeChild = null;
              await sleepBackoff(delayMs);
              if (!stopping) continue;
            }
            throw error;
          }
          wakePrompt = undefined;
          turnId = turn.turn.id; record({ activeTurnId: turnId }); schedule(); wakeThreshold();
          await turnDone;
          inbox.pump(); await drain;
          if (steerError) throw steerError;
          if (stopping) break;
          if (restartPrompt && completed?.status === 'interrupted' && !completed.error && canResumeInterruption()) {
            await intervention;
            if (restartPrompt === IDLE_PROMPT) await sleepBackoff(interruptions.next());
            if (stopping) break;
            nextPrompt = restartPrompt;
            restartPrompt = null;
            supervision.restart(Date.now());
            metadata.supervision = supervision.scan(Date.now());
            record();
            continue;
          }
          restartPrompt = null;
          const handoffInterrupted = interruptedForHandoff && completed?.status === 'interrupted';
          // An interrupted turn can continue on the live server. After a disconnect
          // reconnect only at a tool boundary, never over an unconfirmed writer.
          if (!interruptedForPark && !handoffInterrupted && (completed
            ? completed.status === 'interrupted' && !completed.error && canResumeInterruption()
            : await resumeClosedTurn())) {
            nextPrompt = handoff ? prompt : INTERRUPTION_PROMPT;
            log('[codex] ' + nextPrompt);
            await sleepBackoff(interruptions.next());
            if (stopping) break;
            continue;
          }
          if (completed?.status === 'failed' && !interruptedForPark && !handoffInterrupted &&
              isCodexTransientNetwork(completed?.error, turnStderr) && networkRetries < retryDelays.length) {
            const delayMs = retryDelays[networkRetries++];
            log(`[codex] 回合瞬时网络错误（${completed?.error?.message || 'network'}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试`);
            if (activeChild && (activeChild.exitCode !== null || activeChild.signalCode !== null)) activeChild = null;
            if (turnUsedTool) nextPrompt = NETWORK_RETRY_CONTINUE_PROMPT;
            await sleepBackoff(delayMs);
            if (!stopping) continue;
          }
          if (completed?.status !== 'completed' && !interruptedForPark && !handoffInterrupted) break;
          if (completed?.status === 'completed') {
            networkRetries = 0;
            interruptions.reset();
          }
          const yielded = await handleYield();
          inbox.pump(); await drain;
          if (steerError) throw steerError;
          if (stopping) break;
          if (yielded?.handoff) {
            // Park shut down the app-server; reconnect before archiving its thread.
            if (yielded.parked) await reconnect();
            if (checkHandoff(yielded)) {
              // 总管换棒无进展时不判失败：等子单后照常换新会话，交接单与醒来提示一起带过去。
              const held = await holdInstead();
              if (held?.stop || !held?.prompt) break;
              yielded.prompt = [yielded.prompt, held.prompt].join('\n\n');
              await reconnect();
            }
            await rpc('thread/archive', { threadId: metadata.threadId });
            const fresh = await rpc('thread/start', { cwd: workdir, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy: 'never' });
            metadata.threadId = metadata.sessionId = fresh.thread.id;
            archived = false; activeSince = Date.now(); activeElapsed = 0; thresholdSent = false; lastHandoffReminder = 0; handoffReminders = 0; handoffDeferUntil = 0; handoffDeferrals = 0; metadata.usage = null; record();
          }
          if (yielded?.blocked) break;
          if (checkpointPending) {
            // 交接单可直接写在回复里，也可写进本单 checkpoint 文件（与巡检换班同一份快照）。
            const reply = readFileSync(resultPath, 'utf8').trim();
            const checkpointFile = reportPath ? resolve(workdir, reportPath).replace(/\.md$/, '') + '.checkpoint.md' : null;
            let fileText = '';
            try { if (checkpointFile && reply.includes(checkpointFile)) fileText = readFileSync(checkpointFile, 'utf8').trim(); } catch { /* 文件不在就只看回复 */ }
            const checkpoint = isCompleteHandoff(reply) ? reply : isCompleteHandoff(fileText) ? fileText : reply;
            if (turnUsedTool || !isCompleteHandoff(checkpoint)) {
              // 不安全或交接不完整：回原会话把进行中的操作收尾，至少等到下次提醒间隔后再进交接；连续三次仍不行才停下交派单方。
              handoffDeferrals++;
              metadata.handoffDeferrals = handoffDeferrals;
              if (handoffDeferrals >= 3) {
                outcome = { error: new Error('安全换会话失败：连续三次交接回合使用工具、仍有进行中的外部写入或缺少必需内容') };
                metadata.handoffError = outcome.error.message; record();
                break;
              }
              const remindMs = Number(process.env.FLEET_HANDOFF_REMIND_MS || 300000);
              const deferredAt = Date.now();
              checkpointPending = false; thresholdSent = false; handoffDeferUntil = deferredAt + remindMs; lastHandoffReminder = deferredAt; handoffReminders = 0; turnUsedTool = false;
              nextPrompt = '交接暂缓：先在当前会话把进行中的外部操作做完或确认其状态（在途等待用 fleet park），然后继续任务；runner 稍后会再次要求交接。';
              log(`[codex] 交接暂缓 ${handoffDeferrals} 次`); record();
              continue;
            }
            stages.latest = checkpoint; stages.baton++;
            syncStageProgress(stages, { ...readContinuationState(workdir, reportPath, prompt, null, handoffBaseline, gitRunner, progressExtra()), checkpoint });
            persistStages();
            await rpc('thread/archive', { threadId: metadata.threadId });
            const fresh = await rpc('thread/start', { cwd: workdir, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy: 'never' });
            metadata.threadId = metadata.sessionId = fresh.thread.id;
            archived = false; activeSince = Date.now(); activeElapsed = 0; thresholdSent = false; lastHandoffReminder = 0; handoffReminders = 0; handoffDeferUntil = 0; handoffDeferrals = 0; checkpointPending = false; metadata.usage = null;
            const checkpointHint = stageResumeNote();
            nextPrompt = [stages.anchor, '最新交接单：\n' + checkpoint, checkpointHint, HANDOFF_RESUME_SCOPE].filter(Boolean).join('\n\n');
            turnUsedTool = false; record();
            log(fleetEvent('handoff'));
            continue;
          }
          if (handoffInterrupted && !yielded?.prompt) {
            checkpointPending = true; turnUsedTool = false;
            nextPrompt = HANDOFF_CHECKPOINT_PROMPT + '\n说明：runner 是在两次工具调用之间中断本回合的，中断时没有正在执行的命令；只需核对你自己起的后台作业（fleet bg、nohup、部署流水线等）是否仍在写外部系统，没有就可以声明安全点。';
            continue;
          }
          if (yielded?.prompt) {
            zeroToolStreak = 0;
            if (yielded.parked) stagnant = 0;
            nextPrompt = yielded.prompt;
            if (!activeChild) wakePrompt = nextPrompt;
            continue;
          }
          if (offsetQueue.length) {
            const replies = offsetQueue.splice(0);
            for (const text of replies) pendingAsks.delete(text);
            zeroToolStreak = 0;
            nextPrompt = replies.join('\n\n');
            if (!activeChild) wakePrompt = nextPrompt;
            log('[codex] say: 在回合边界投递到下一轮');
            continue;
          }
          const state = readContinuationState(workdir, reportPath, prompt, metadata.yield, handoffBaseline, gitRunner, progressExtra());
          state.finalReply = readFileSync(resultPath, 'utf8');
          metadata.reportConclusion = state.conclusion;
          if (syncStageProgress(stages, state).changed) persistStages();
          if (/^(?:阻塞|受阻)/.test(state.conclusion)) log(fleetEvent(FLEET_EVENTS.BLOCKED));
          checkProgress(state);
          if (persistent) {
            const closeout = automaticFollowUp && completed?.status === 'completed' && persistentCloseout(state);
            const held = closeout ? null : await holdInstead();
            nextPrompt = closeout || held?.prompt;
            if (held?.stop || !nextPrompt) break;
            if (!activeChild) wakePrompt = nextPrompt;
            continue;
          }
          const stalled = zeroToolStop(state);
          const startFreshZeroToolRetry = async () => {
            await archive();
            metadata.threadId = metadata.sessionId = null;
            const fresh = await rpc('thread/start', { cwd: workdir, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy: 'never' });
            metadata.threadId = metadata.sessionId = fresh.thread.id;
            archived = false;
            activeSince = Date.now(); activeElapsed = 0; thresholdSent = false; lastHandoffReminder = 0; handoffReminders = 0; handoffDeferUntil = 0; handoffDeferrals = 0; metadata.usage = null;
            nextPrompt = zeroToolRetryPrompt(originalPrompt);
            record();
          };
          if (stalled && namedZeroPending(state)) {
            const nudge = nextPrompt !== reportRecoveryPrompt ? nudgeZeroTool(state) : null;
            if (nudge) { nextPrompt = nudge; continue; }
            if (retryZeroTool(state)) {
              await startFreshZeroToolRetry();
              continue;
            }
            settleZeroTool();
            break;
          }
          if (nextPrompt === reportRecoveryPrompt && (!state.report.trim() || !state.acceptance?.unmet.length || /^(?:受阻|需裁定|失败)/.test(state.conclusion) || reportBlockers(state.report).some(line => line.startsWith('安全拒绝')))) {
            metadata.continueRequired = false;
            record();
            const held = await holdInstead();
            if (held?.stop || !held?.prompt) break;
            nextPrompt = held.prompt;
            if (!activeChild) wakePrompt = nextPrompt;
            continue;
          }
          const reportPrompt = completed?.status === 'completed' && recoverEmptyReport(state);
          if (reportPrompt) {
            nextPrompt = reportPrompt;
            continue;
          }
          let missing = [], judgment;
          if (state.acceptance && !noContinue && process.env.FLEET_NO_CONTINUE !== '1') {
            missing = namedMissing(state);
          } else if (continueEnabled && reportPath && !state.conclusion.startsWith('失败')) {
            const live = liveAuth();
            missing = reportPath && !review ? [...new Set([...continuationRules(state, live.brief, workdir, initial, gitRunner, live.grants), ...reportContinuation(state, stages, live.brief, live.grants)])] : [];
            if (!missing.length && state.conclusion.startsWith('完成')) {
              judgment = await judgeContinuation({ brief: live.brief, grants: live.grants, report: state.report,
                finalReply: readFileSync(resultPath, 'utf8'), judge: continuationJudge });
              if (judgment.decision === 'continue') missing = judgment.missing;
            }
            metadata.continuationChecks.push({ turn: metadata.numTurns, rules: missing, judge: judgment ?? null, ...(live.rev != null ? { grantsRev: live.rev } : {}) });
          }
          recordRemaining(state, missing);
          metadata.continueRequired = missing.length > 0;
          if (metadata.continueRequired && stalled) {
            const nudge = nextPrompt !== reportRecoveryPrompt ? nudgeZeroTool(state) : null;
            if (nudge) { nextPrompt = nudge; continue; }
            if (retryZeroTool(state)) {
              await startFreshZeroToolRetry();
              continue;
            }
            settleZeroTool();
            break;
          }
          if (!state.acceptance && metadata.continueRequired && !metadata.continueStop && stagnant >= 2) metadata.continueStop = NO_PROGRESS_STOP;
          record();
          if (!metadata.continueRequired || metadata.continueStop) {
            const held = (!metadata.continueStop || metadata.continueStop === NO_PROGRESS_STOP) ? await holdInstead() : null;
            if (held?.stop || !held?.prompt) break;
            nextPrompt = held.prompt;
            if (!activeChild) wakePrompt = nextPrompt;
            continue;
          }
          if (thresholdSent && Date.now() >= handoffDeferUntil && completed?.status === 'completed') {
            checkpointPending = true; turnUsedTool = false;
            nextPrompt = HANDOFF_CHECKPOINT_PROMPT;
            continue;
          }
          metadata.continueCount++;
          nextPrompt = `${!turnUsedTool ? "本单是实际执行任务，直接调用工具开工。\n" : ""}继续完成本任务，具体缺项：\n${missing.map(item => `- ${item}`).join('\n')}\n只做 brief 已授权范围；做完更新报告及要求的交付凭据，中途自查不是最终交付。\n${CONTINUE_ACTION}`;
          turnUsedTool = false;
          log(`[codex] 续做 ${metadata.continueCount} 次`);
        }
        if (!outcome && (completed?.status === 'completed' || metadata.yield?.external)) outcome = { code: 0 };
        else if (!outcome) outcome = { error: new Error(completed?.error?.message || `Codex turn ${completed?.status || 'disconnected'}`) };
      } catch (error) {
        const rpcError = error.rpcError;
        const failureCode = classifyMachineError({ errorObject: rpcError,
          httpStatus: rpcError?.httpStatusCode, errCode: rpcError?.code });
        const transportFailure = ['EPIPE', 'ECONNRESET', 'ECONNREFUSED'].includes(error.code);
        if (turnSubmitted || resume || resumedFrom || !(transportFailure || failureCode === 'capacity')) throw error;
        fallback(`app-server unavailable: ${error.message}; exec${metadata.threadId ? ' resume' : ''}`);
      } finally {
        wakeThreshold = () => {};
        clearTimeout(threshold);
        await interrupt();
        activeChild = null;
      }
    }
    if (!stopping && !metadata.yield && !metadata.resumeBlocked && (!outcome ||
        (offsetQueue.length && completed?.status !== 'failed' && outcome.code === 0))) {
      metadata.backend = 'codex-exec';
      let session = lateHandoffPrompt ? null : metadata.threadId;
      let execNetworkRetries = 0;
      let execUnarchived = false;
      const execStageHint = stageResumeNote();
      const originalExecPrompt = [resume ? prompt : fullPrompt, recoveredHandoffNote(), execStageHint, waitResumeNote(), stages.latest ? HANDOFF_RESUME_SCOPE : ''].filter(Boolean).join('\n\n');
      const recovered = recoveredOnce ? null : await recoverYield(originalExecPrompt);
      recoveredOnce = true;
      let nextPrompt = recovered?.prompt || lateHandoffPrompt || wakePrompt || (session && offsetQueue.length ? '' : originalExecPrompt);
      if (recovered?.handoff) session = null;
      do {
        resetTurn();
        writeRunResult(resultPath, '');
        const args = ['exec', '--skip-git-repo-check', '--json', '-m', model, ...(serviceTier ? ['-c', 'service_tier="priority"'] : []), '-c', `model_reasoning_effort=${effort}`,
          '--sandbox', sandbox, '-C', workdir, '-o', resultPath,
          ...(session ? ['resume', session, '-'] : ['-'])];
        if (session) {
          if (!activeRollout(session)) {
            try { await threadLifecycle(codexBin, 'thread/unarchive', session, overrides); }
            catch (error) {
              if (activeRollout(session)) log('[codex] unarchive 未命中；已在 sessions 找到 threadId，直接 resume');
              else fallback(`thread/unarchive failed: ${error.message}; exec resume`);
            }
          } else log('[codex] 已在 sessions 找到 threadId，直接 resume');
          archived = false;
          ownsAppThread = true;
          metadata.resumeCount++;
        }
        inbox.pump(); await drain;
        if (stopping) break;
        const replies = offsetQueue.splice(0);
        const sayInPrompt = replies.length > 0;
        // Without a thread, the anchor already contains every say revision.
        // Only asks are absent from it; do not duplicate the say text.
        nextPrompt = !session && !nextPrompt
          ? [stages.anchor, stages.latest, ...replies.filter(text => pendingAsks.has(text))].filter(Boolean).join('\n\n')
          : [nextPrompt, ...replies].filter(Boolean).join('\n\n');
        if (replies.length) log('[codex] say: 在 exec 回合边界投递');
        metadata.numTurns++;
        let executionStarted = false, resumeDiagnostic = '';
        const stderrStart = stderr.length;
        const child = start(args);
        let buffer = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          buffer += chunk;
          const lines = buffer.split('\n'); buffer = lines.pop();
          for (const line of lines) {
            log(line);
            try {
              const event = JSON.parse(line);
              if (event.type === 'thread.started') { executionStarted = true; metadata.threadId = metadata.sessionId = event.thread_id; record(); schedule(); }
              if (event.type === 'turn.started' || event.type === 'item.started' || event.type === 'item.completed' || event.type === 'turn.completed') confirmHandoffDelivery(nextPrompt);
              if (['turn.started', 'turn.completed', 'turn.failed'].includes(event.type) ||
                  (event.type?.startsWith('item.') && event.item?.type !== 'error')) executionStarted = true;
              if (event.type?.startsWith('item.') && event.item?.type !== 'error') {
                lastReconnectError = null;
              }
              if (event.type === 'turn.failed') {
                const errObj = event.error && typeof event.error === 'object' ? event.error : undefined;
                const msg = event.error?.message || event.message || '';
                resumeDiagnostic += '\n' + msg;
                if (msg || errObj) {
                  process.send?.({ unsafeToResume: true });
                  recordFatalError(msg, errObj, errObj?.httpStatusCode ?? errObj?.status ?? errObj?.statusCode);
                }
              } else if (event.type === 'error') {
                const errObj = event.error && typeof event.error === 'object' ? event.error : undefined;
                const msg = event.message || event.error?.message || '';
                resumeDiagnostic += '\n' + msg;
                if (isReconnectNotice(msg)) {
                  lastReconnectError = {
                    message: msg,
                    errorObject: errObj,
                    httpStatus: errObj?.httpStatusCode ?? errObj?.status ?? errObj?.statusCode,
                  };
                } else if (msg || errObj) {
                  recordFatalError(msg, errObj, errObj?.httpStatusCode ?? errObj?.status ?? errObj?.statusCode);
                }
              } else if (event.item?.type === 'error') {
                // Codex exec 的 item.type='error'（ErrorItem）属于非致命告警/提示，仅记入续接诊断，不覆盖 lastFatalError。
                const msg = event.item?.message || event.item?.text || '';
                if (msg) resumeDiagnostic += '\n' + msg;
              }
              if (/^item\.(started|completed)$/.test(event.type) && /^(command_execution|mcp_tool_call|dynamic_tool_call|file_change|web_search|collab_agent_tool_call)$/.test(event.item?.type || '')) {
                turnUsedTool = true;
                countToolCall(event.item?.id, event.type === 'item.started');
                toolState(event.item, event.type === 'item.started');
              }
              if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) observeStep('执行者输出');
              if (event.type === 'item.completed' && event.item?.type === 'command_execution') recordCommandEvidence(event.item);
              if (event.type === 'turn.completed') {
                lastFatalError = null;
                lastReconnectError = null;
                metadata.usage = event.usage;
                supervision.token(Date.now(), event.usage?.output_tokens);
              }
            } catch { /* legacy exec stdout remains in log */ }
          }
        });
        child.stdin.end(nextPrompt);
        const sampling = setInterval(() => { sample(Date.now()); record(); }, 15_000);
        outcome = await closed;
        clearInterval(sampling);
        if (buffer) log(buffer);
        inbox.pump(); await drain;
        activeChild = null;
        if (stopping) break;
        if (outcome.code === 0) interruptions.reset();
        if (outcome.code !== 0) {
          if (interruptedExit(outcome) && canResumeInterruption()) {
            session = metadata.threadId;
            nextPrompt = handoff ? prompt : INTERRUPTION_PROMPT;
            log('[codex] ' + nextPrompt);
            await sleepBackoff(interruptions.next());
            if (stopping) break;
            continue;
          }
          if (session && !executionStarted && !execUnarchived &&
              isArchivedSessionError(stderr.slice(stderrStart) + '\n' + resumeDiagnostic)) {
            execUnarchived = true;
            log(`[codex] exec 会话 ${session} 已归档，自动解归档后续跑`);
            try {
              await threadLifecycle(codexBin, 'thread/unarchive', session, overrides);
              continue;
            } catch (error) {
              log(`[codex] exec 自动解归档失败：${error.message}`);
            }
          }
          // A failed resume before the thread even started has not received
          // the queued instruction. Retry once in a fresh session, preserving
          // the brief, handoff and the exact prompt that would have been sent.
          if (session && sayInPrompt && !executionStarted && Number.isInteger(outcome.code) &&
              missingRollout(stderr.slice(stderrStart) + '\n' + resumeDiagnostic)) {
            fallback('say 续接未启动；保留上下文和插话，新开会话');
            session = metadata.threadId = metadata.sessionId = null;
            nextPrompt = [stages.anchor, stages.latest, '以下是上一轮未成功投递的指令；与上面的修订重复时只执行一次：\n' + nextPrompt].filter(Boolean).join('\n\n');
            continue;
          }
          if (!stopping && isCodexTransientNetwork(outcome.error, [turnStderr, resumeDiagnostic].filter(Boolean).join('\n')) && execNetworkRetries < retryDelays.length) {
            const delayMs = retryDelays[execNetworkRetries++];
            log(`[codex] exec 瞬时网络错误，${delayMs}ms 后第 ${execNetworkRetries}/${retryDelays.length} 次退避重试`);
            if (metadata.threadId && turnUsedTool) {
              session = metadata.threadId;
              nextPrompt = NETWORK_RETRY_CONTINUE_PROMPT;
            }
            await sleepBackoff(delayMs);
            if (!stopping) continue;
          }
          if (session && !executionStarted && !outcome.error) {
            const reason = resumeDiagnostic.trim() || turnStderr.trim() || `退出码 ${outcome.code ?? outcome.signal}`;
            outcome.error = new Error('Codex 原会话续接失败：' + reason.slice(-1000));
          }
          if (offsetQueue.length || (replies.length && !executionStarted))
            log('[codex] 当前轮真实失败；未投递插话保留在 inbox，不覆盖失败终态');
          break;
        }
        execNetworkRetries = 0;
        for (const text of replies) pendingAsks.delete(text);
        const yielded = await handleYield();
        inbox.pump(); await drain;
        if (stopping || yielded?.blocked) break;
        if (yielded?.prompt) {
          zeroToolStreak = 0;
          if (yielded.parked) stagnant = 0;
          if (yielded.handoff) {
            if (checkHandoff(yielded)) {
              const held = await holdInstead();
              if (held?.stop || !held?.prompt) break;
              yielded.prompt = [yielded.prompt, held.prompt].join('\n\n');
            }
            await archive();
            inbox.pump(); await drain;
            if (stopping) break;
            session = null;
          }
          else session = metadata.threadId;
          nextPrompt = yielded.prompt; continue;
        }
        if (offsetQueue.length) {
          session = metadata.threadId;
          nextPrompt = session && review ? reviewPrompt() : '';
          continue;
        }
        const state = readContinuationState(workdir, reportPath, prompt, metadata.yield, handoffBaseline, gitRunner, progressExtra());
        state.finalReply = readFileSync(resultPath, 'utf8');
        metadata.reportConclusion = state.conclusion;
        if (syncStageProgress(stages, state).changed) persistStages();
        checkProgress(state);
        if (persistent) {
          const closeout = automaticFollowUp && outcome.code === 0 && persistentCloseout(state);
          const held = closeout ? null : await holdInstead();
          nextPrompt = closeout || held?.prompt;
          if (held?.stop || !nextPrompt) break;
          session = metadata.threadId;
          continue;
        }
        const stalled = zeroToolStop(state);
        const startFreshExecZeroToolRetry = async () => {
          await archive();
          session = metadata.threadId = metadata.sessionId = null;
          nextPrompt = zeroToolRetryPrompt(originalExecPrompt);
          record();
        };
        if (stalled && namedZeroPending(state)) {
          const nudge = nextPrompt !== reportRecoveryPrompt ? nudgeZeroTool(state) : null;
          if (nudge) { session = metadata.threadId; nextPrompt = nudge; continue; }
          if (retryZeroTool(state)) {
            await startFreshExecZeroToolRetry();
            continue;
          }
          settleZeroTool();
          break;
        }
        if (nextPrompt === reportRecoveryPrompt && (!state.report.trim() || !state.acceptance?.unmet.length || /^(?:受阻|需裁定|失败)/.test(state.conclusion) || reportBlockers(state.report).some(line => line.startsWith('安全拒绝')))) {
          metadata.continueRequired = false;
          record();
          const held = await holdInstead();
          if (held?.stop || !held?.prompt) break;
          session = metadata.threadId;
          nextPrompt = held.prompt;
          continue;
        }
        const reportPrompt = recoverEmptyReport(state);
        if (reportPrompt) {
          session = metadata.threadId;
          nextPrompt = reportPrompt;
          continue;
        }
        const live = liveAuth();
        const missing = state.acceptance ? (!noContinue && process.env.FLEET_NO_CONTINUE !== '1' ? namedMissing(state) : [])
          : continueEnabled && reportPath && !review ? [...new Set([...continuationRules(state, live.brief, workdir, initial, gitRunner, live.grants), ...reportContinuation(state, stages, live.brief, live.grants)])] : [];
        recordRemaining(state, missing);
        metadata.continueRequired = missing.length > 0;
        if (metadata.continueRequired && stalled) {
          const nudge = nextPrompt !== reportRecoveryPrompt ? nudgeZeroTool(state) : null;
          if (nudge) { session = metadata.threadId; nextPrompt = nudge; continue; }
          if (retryZeroTool(state)) {
            await startFreshExecZeroToolRetry();
            continue;
          }
          settleZeroTool();
          break;
        }
        metadata.continuationChecks.push({ turn: metadata.numTurns, rules: missing, judge: null, ...(live.rev != null ? { grantsRev: live.rev } : {}) });
        if (!state.acceptance && metadata.continueRequired && !metadata.continueStop && stagnant >= 2) metadata.continueStop = NO_PROGRESS_STOP;
        if (!metadata.continueRequired || metadata.continueStop) {
          const held = (!metadata.continueStop || metadata.continueStop === NO_PROGRESS_STOP) ? await holdInstead() : null;
          if (held?.stop || !held?.prompt) break;
          session = metadata.threadId;
          nextPrompt = held.prompt;
          continue;
        }
        if (!metadata.threadId) { metadata.continueStop = '缺少 threadId，无法续做'; break; }
        metadata.continueCount++;
        session = metadata.threadId;
        nextPrompt = `${!turnUsedTool ? "本单是实际执行任务，直接调用工具开工。\n" : ""}继续完成本任务，具体缺项：\n${missing.map(item => `- ${item}`).join('\n')}\n只做 brief 已授权范围；做完更新报告及要求的交付凭据，中途自查不是最终交付。\n${CONTINUE_ACTION}`;
        turnUsedTool = false;
        log(`[codex] 续做 ${metadata.continueCount} 次`);
      } while (true);
      if (outcome.code !== 0 && metadata.resumeCount) fallback('exec resume failed；改方向请用 --restart');
    }
    lateHandoffPrompt = null;
    if (stopping || outcome?.error || outcome?.code !== 0 || metadata.yield?.external || metadata.continueStop) break;
    if (closeYieldHandoff(runId)) { metadata.yieldHandoffClosed = true; break; }
    const late = await handleYield();
    if (!late?.handoff) break;
    lateHandoffPrompt = late.prompt;
    outcome = undefined;
    } while (lateHandoffPrompt);
  } catch (error) {
    outcome = { error };
  } finally {
    inbox.stop(); await drain.catch(error => { outcome = { error }; });
    if (metadata.threadId && ownsAppThread && !adoptionError) await archive();
    metadata.activeMs = Math.max(0, Date.now() - startedAt - (metadata.waitMs || 0));
    record({ finished: true, finishedAt: new Date().toISOString(), activeTurnId: null });
  }
  outcome ||= { error: new Error('Codex stopped') };
  const result = existsSync(resultPath) ? readFileSync(resultPath, 'utf8') : '';
  if (!existsSync(resultPath)) writeRunResult(resultPath, '');
  const git = inspectGit(workdir, before, gitRunner);
  let report = '';
  try { if (reportPath) report = readFileSync(resolve(workdir, reportPath), 'utf8'); } catch {}
  const acceptance = acceptanceResult(prompt, report, metadata.yield, handoffBaseline);
  const finalAcceptance = acceptance && { verdict: acceptance.verdict, pending: acceptance.pending, counts: acceptance.counts };
  if (acceptance?.pending === 'external' && !metadata.externalWait?.waiting) {
    metadata.externalWait = { waiting: true, reason: 'acceptance-external' };
  }
  const ok = !stopping && outcome.code === 0 && Boolean(result.trim());
  const finalError = resume && !metadata.numTurns && outcome.error
    ? 'Codex 原会话未能开始新回合：' + outcome.error.message
    : outcome.error?.message ?? (outcome.code === 0 ? (result.trim() ? null : 'Codex 没有写出结果') : `Codex 退出码 ${outcome.code ?? outcome.signal ?? '?'}`);
  let failureSignal = null;
  if (stopping) {
    failureSignal = makeFailureSignal({ code: 'stopped', raw: 'Codex stopped', source: 'code-runner' });
  } else if (metadata.handoffError) {
    failureSignal = makeFailureSignal({ code: 'no-progress', raw: metadata.handoffError, source: 'code-runner' });
  } else if (outcome.error || outcome.code !== 0) {
    // 优先级与 agy 一致：先看 completed.error，其次看最后一条致命错误事件，绝不把已恢复的重连拼进来。
    const completedErr = completed?.error;
    const completedChannel = [completedErr?.message, completedErr?.additionalDetails].filter(Boolean).join('\n');
    if (completedErr && (completedChannel || completedErr.code || completedErr.type ||
        completedErr.httpStatusCode || codexErrorInfoValues(completedErr).length)) {
      failureSignal = classifyRunnerErrorChannel({
        source: 'code-runner',
        errorChannel: completedChannel,
        httpStatus: completedErr.httpStatusCode ?? completedErr.status ?? completedErr.statusCode,
        errorObject: completedErr,
        errCode: completedErr.code,
        codexQuota: lastCodexQuota,
      });
    } else if (lastFatalError) {
      failureSignal = classifyRunnerErrorChannel({
        source: 'code-runner',
        errorChannel: lastFatalError.message || '',
        httpStatus: lastFatalError.httpStatus,
        errorObject: lastFatalError.errorObject,
        errCode: lastFatalError.errorObject?.code,
        codexQuota: lastCodexQuota,
      });
    } else {
      const errObj = outcome.error?.rpcError ?? (outcome.error ? { code: outcome.error.code, type: outcome.error.type, message: outcome.error.message } : undefined);
      const stderrTail = turnStderr.split(/\r?\n/).slice(-20).join('\n').trim();
      const useReconnectFallback = !stderrTail && !outcome.error?.message && Boolean(lastReconnectError);
      const errHttpStatus = errObj?.httpStatusCode ?? outcome.error?.status ?? outcome.error?.statusCode ?? (useReconnectFallback ? lastReconnectError.httpStatus : undefined);
      const errChannel = [
        outcome.error?.message,
        stderrTail,
        useReconnectFallback ? lastReconnectError.message : '',
      ].filter(Boolean).join('\n');
      failureSignal = classifyRunnerErrorChannel({
        source: 'code-runner',
        errorChannel: errChannel,
        httpStatus: errHttpStatus,
        errorObject: errObj ?? (useReconnectFallback ? lastReconnectError.errorObject : undefined),
        errCode: outcome.error?.code ?? (useReconnectFallback ? lastReconnectError.errorObject?.code : undefined),
        errorInstance: outcome.error,
        codexQuota: lastCodexQuota,
      });
    }
    // A second fatal diagnostic can veto a capacity handoff.
    const diagnostics = [
      ...fatalErrors.map(({ message, ...fields }) => ({ ...fields, errorChannel: message })),
      { errorChannel: turnStderr },
      { errorObject: outcome.error?.rpcError, errorChannel: outcome.error?.message },
    ];
    const signals = diagnostics.map(diagnostic => classifyRunnerErrorChannel({ source: 'code-runner', ...diagnostic }));
    const refusals = [failureSignal, ...signals].filter(signal => signal.code === 'refusal');
    const refusal = refusals.find(signal => signal.codexPolicy) ??
      refusals.find(signal => signal.codexErrorCode) ?? refusals[0];
    if (refusal) {
      failureSignal = refusal;
      if (failureSignal.codexPolicy) {
        const allowCompanionInfo = info => {
          if (CODEX_POLICY_CODES.has(info) || isCodexAvailabilityCode(info)) return true;
          if (info && typeof info === 'object' && !Array.isArray(info)) {
            const retry = info.responseTooManyFailedAttempts ?? info.response_too_many_failed_attempts;
            if (retry && (retry.httpStatusCode === 429 || retry.http_status_code === 429)) return true;
          }
          return false;
        };
        if (metadata.numTurns > 1 || result.trim() || signals.some(signal => signal.code === 'auth') ||
            [completed?.error, ...diagnostics.map(d => d.errorObject)].some(obj =>
              codexErrorInfoValues(obj).some(info => !allowCompanionInfo(info)))) {
          delete failureSignal.codexPolicy;
        }
      }
    } else if (failureSignal.codexAvailability) {
      const auth = signals.find(signal => signal.code === 'auth');
      if (auth) failureSignal = auth;
      else if (metadata.numTurns > 1 || result.trim() ||
          diagnostics.some(({ errorChannel, errorObject }) =>
            hasRefusalOrAuthEvidence(errorChannel, errorObject) ||
            codexErrorInfoValues(errorObject).some(info => info !== failureSignal.codexErrorCode))) {
        delete failureSignal.codexAvailability;
        delete failureSignal.codexErrorCode;
      }
    }
  } else if (!result.trim()) {
    failureSignal = makeFailureSignal({ code: 'empty-result', raw: 'Codex 没有写出结果', source: 'code-runner' });
  } else if (metadata.continueStop === NO_PROGRESS_STOP || isZeroToolStopReason(metadata.continueStop)) {
    failureSignal = makeFailureSignal({ code: isZeroToolStopReason(metadata.continueStop) ? 'zero-tool' : 'no-progress', raw: metadata.continueStop, source: 'code-runner' });
  }
  metadata.failureSignal = failureSignal;
  record({ failureSignal });
  return attachArtifacts({
    ...metadata,
    acceptance: finalAcceptance,
    tier: effort,
    progress: { phase: outcome.error ? '启动执行器' : 'Codex 进程结束', exitCode: outcome.code ?? null },
    stderr: stderr.split(/\r?\n/).slice(-20).join('\n'),
    errorObject: outcome.error ? { ...outcome.error, message: outcome.error.message } : undefined,
    signal: outcome.signal,
    ok,
    stopped: stopping,
    result,
    error: finalError,
    failureSignal,
    durationMs: Date.now() - startedAt,
    model,
    cwd: workdir,
    resultPath,
    logPath,
  }, logPath, git);
}
