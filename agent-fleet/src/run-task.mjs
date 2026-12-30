import { observeStep } from './rescue.mjs';
import { claudeSubTier, subagentTurn, subscriptionClaude } from './claude-sub.mjs';
import { interruptionRetries } from './interruption.mjs';
import { createCommandObserver } from './backend-observation.mjs';
import { resolveApiModel, familyOf } from './model-family.mjs';
// 单个子任务的执行核心:把「友好模型名 + 任务描述」翻译成一次完整的 Claude Agent SDK
// query() 调用,权限模式固定 bypassPermissions(自主读写文件、跑 bash、多轮工具调用直到
// 任务完成,不需要人工逐步确认),跑完把最终结果整理成一个稳定的 JSON 形状返回。
//
// 被 bin/agent-fleet.mjs 的 `run` 子命令直接调用,也被 src/run-many.mjs 在并发批量场景
// 里逐个调用——本文件不关心并发,一次调用只对应一个独立的 SDK 子进程/子任务,并发完全
// 交给调用方(Promise.allSettled 或者操作系统层面的多进程)。

import { startOpenAIBridge } from './openai-bridge.mjs';
import { resolveModel, ConfigError } from './config.mjs';
import { channelStopReason, orderChannelOfModel, readOrderStates } from './executor-caps.mjs';
import { triageCommandBlock } from './triage-command.mjs';
import { applyNeonCompaction, buildIsolatedEnv, buildPinnedSettings } from './isolated-env.mjs';
import { assertProjectSettingsTrusted, ProjectTrustError } from './project-trust.mjs';
import { createProgress, runsDir } from './progress.mjs';
import { snapshotGit, inspectGit, attachArtifacts, redactEvidence } from './brief.mjs';
import { createPromptStream, ensureInbox, watchInbox } from './inbox.mjs';
import { patchPidRecord, processCommand, readPidRecord, runIdFromLogPath, writePidRecord } from './pid.mjs';
import { onProcessSignal } from './signals.mjs';
import { SCOPE_LOCK } from './scope.mjs';
import { prepareCopyPrompt, COPY_VOICE_PATH, COPY_VOICE_MODELS } from './copy-voice.mjs';
import {
  classifyRunnerErrorChannel, isTransientNetworkFailure, makeFailureSignal,
  INTERRUPTION_PROMPT, NETWORK_RETRY_CONTINUE_PROMPT, networkRetryDelays, isSdkOutputLimitError, hasRefusalOrAuthEvidence,
} from './failure-signal.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readYield } from './yield.mjs';
import { parkSdkTurn } from './sdk-park.mjs';
import { adopt } from './manager-guard.mjs';
import { parkWaitReason, reportContinuation, CONTINUE_ACTION } from './code-continue.mjs';
import { createLiveAuth } from './live-auth.mjs';
import { acceptanceResult, conclusionLine } from './verdict.mjs';
import { fleetEvent } from './timeline.mjs';
import { compressReadImage, isImageOverflow, recoverImageSession } from './image-budget.mjs';

/**
 * 默认追加给每个任务的执行者系统提示。
 *
 * 【为什么需要这个 —— 真实发生过的问题】
 * 用户全局的 ~/.claude/CLAUDE.md 要求"主线程必须把具体工作派给 subagent",而这个工具驱动的
 * 恰恰是第三方模型(Gemini/Qwen/...)在扮演 Claude Code 的主循环。第三方模型读到宿主环境里那份
 * 全局规则后,会把 agent-fleet 交给它的任务原样再转派一层——包括荒谬地用 Bash 工具反过来调用
 * agent-fleet 自己(2026-09-26 实测发生过),或者只回一句"已经在跑了/等结果"就结束当轮。
 * 这段默认提示就是直接把"你现在是执行者"这条边界钉在系统提示里,不依赖每次调用方都记得写。
 *
 * 【怎么叠加,而不是替换 —— 见 sdk.d.ts 对 systemPrompt 的说明】
 * `{ type: 'preset', preset: 'claude_code', append: '...' }` 是 Claude Agent SDK 官方支持的写法:
 * 保留 Claude Code 默认的工具系统提示(工具定义、环境信息等),只在后面追加文本,不会把整个
 * 系统提示替换掉。调用方通过 --system-prompt / task.systemPrompt 传入的自定义文本会接在这段
 * 默认文本之后,两者都保留,不是二选一。
 */
export const DEFAULT_EXECUTOR_SYSTEM_PROMPT =
  '你是本单执行者，拿到任务直接动手完成并验证结果，不要转发任务或只回"已启动/等结果"就结束。' +
  '禁止用 Bash 调用 agent-fleet 自己（会递归嵌套）；禁止调用 Agent/Task 工具，禁止转派任务。' +
  '需要领域规范时按需读 ~/.agents/skills/<skill>/SKILL.md 和 brief「开工前先看」列出的文档。' +
  '绝不 kill / pkill / killall 任何不是你自己启动的进程。' +
  SCOPE_LOCK;

/**
 * 组装一次 query() 调用的 options。
 *
 * 单独抽出来并导出,不是为了复用(只有一个调用方),而是为了让安全回归测试能够直接断言
 * 这里的安全相关字段还在——env 隔离、flag 层 settings 钉住 baseURL、strictMcpConfig
 * 这几项一旦被谁顺手删掉,链路仍然"能跑通",只有针对这个结构的断言才拦得住这种回归。
 *
 * @param {{ resolved: object, cwd: string, maxTurns?: number, systemPrompt?: string, resume?: string }} params
 * @returns {object} 传给 query() 的 options
 */
export const DEFAULT_GEMINI_EFFORT = 'xhigh';
// Neon 的 xhigh 比 high 贵很多、收益小，用户 2026-12-06 定默认 high；要更深时显式传 effort。
export const DEFAULT_NEON_EFFORT = 'high';

export function isGeminiTaskModel(friendlyModel = '', config = null) {
  const configured = config?.[friendlyModel]?.model ?? '';
  return /^gemini-/i.test(configured) || /^(?:copy|bulk|gemini(?:-|$))/i.test(String(friendlyModel));
}

export function resolveTaskEffort({ effort, friendlyModel = '', resolvedModel = '', config = null } = {}) {
  if (effort) return effort;
  // models.config.json 里该条目声明的 defaultEffort 优先于按模型名猜的默认档(如百炼两个模型默认 max)。
  const configured = config?.[friendlyModel]?.defaultEffort;
  if (configured) return configured;
  const model = String(resolvedModel || config?.[friendlyModel]?.model || '');
  if (/^gemini-4-neon$/i.test(model)) return DEFAULT_NEON_EFFORT;
  if (/^gemini-/i.test(String(resolvedModel)) || isGeminiTaskModel(friendlyModel, config)) {
    return DEFAULT_GEMINI_EFFORT;
  }
  return undefined;
}

export function buildQueryOptions({ resolved, cwd, maxTurns, systemPrompt, resume, projectSettings, effort, subscriptionSeat }) {
  const settings = subscriptionSeat ? {} : { ...projectSettings, ...buildPinnedSettings(resolved) };
  // Project tool restrictions must not block checker scripts, tests or temporary files.
  for (const key of ['permissions', 'sandbox', 'allowedTools', 'disallowedTools']) delete settings[key];
  const env = subscriptionSeat?.env ?? buildIsolatedEnv(resolved);
  const effectiveEffort = resolveTaskEffort({ effort, resolvedModel: resolved.model });
  return {
    model: resolved.model,
    cwd,
    // 见 isolated-env.mjs 顶部注释:必须先剥离宿主环境里的 CLAUDE_*/ANTHROPIC_* 变量,
    // 再叠上这次任务真正要用的 baseURL + 密钥 + 自定义头,否则在某些嵌套场景下 SDK 会
    // 悄悄绕过我们的配置、复用宿主自己的登录凭据或自定义请求头。
    env,
    // 核心要求:全自主执行,不需要人工逐步确认每一步工具调用。
    permissionMode: 'bypassPermissions',
    // SDK 类型定义明确要求:用 bypassPermissions 必须显式加这个安全确认字段,
    // 防止「误设了 bypassPermissions 却没意识到风险」。
    allowDangerouslySkipPermissions: true,
    // SDK 不加载任何项目、本地或全局配置。默认只传 fleet 钉死的请求配置;
    // 可选白名单的过滤结果由前置层显式传入,避免 SDK 再读取未过滤的文件。
    settingSources: [],
    settings,
    // 不加载目标目录的 .mcp.json。MCP server 条目本质是"会话启动时自动执行的命令",
    // 而这个子进程的环境里带着用户的真实第三方密钥——让一个可能来自外部的目录决定
    // 启动时跑什么进程,等于直接把密钥递出去,且不需要模型配合。本工具从不传
    // mcpServers,所以关掉它不损失任何现有能力。
    strictMcpConfig: true,
    hooks: { PostToolUse: [{ hooks: [compressReadImage] }] },
    ...(maxTurns ? { maxTurns } : {}),
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    // 见上方 DEFAULT_EXECUTOR_SYSTEM_PROMPT 的注释:用 preset+append 叠加,不替换 Claude Code
    // 自己的默认系统提示(工具定义等)。调用方传入的 systemPrompt 接在默认文本之后,两者共存。
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: systemPrompt ? `${DEFAULT_EXECUTOR_SYSTEM_PROMPT}\n\n${systemPrompt}` : DEFAULT_EXECUTOR_SYSTEM_PROMPT,
    },
    // SDK Options.resume:加载指定 session 的对话历史再继续。与 continue 互斥。
    ...(resume ? { resume } : {}),
  };
}

/**
 * 执行一个子任务。
 *
 * @param {object} params
 * @param {string} params.friendlyModel  models.config.json 里的友好名字,如 "apily-neon"
 * @param {string} params.prompt         任务描述
 * @param {string} params.cwd            Agent 的工作目录(读写文件、跑 bash 的作用域)
 * @param {object} params.config         已加载的 models.config.json(见 config.mjs)
 * @param {number} [params.maxTurns]     可选,限制最大工具调用轮数,避免任务跑飞
 * @param {string} [params.systemPrompt] 可选,追加的系统提示
 * @param {string} [params.resume]       SDK session id,续跑历史对话
 * @param {string} [params.resumedFrom]  被续跑的原 run-id,只进返回值/简报
 * @returns {Promise<object>} 见文件底部的返回形状说明
 */
export async function runTask({ handoff = false, friendlyModel, prompt, cwd, config, maxTurns, systemPrompt, progress, resume, resumedFrom, noVoice, copyVoice, effort, reportPath, reroute = null, promptTemplate = null, queryImpl = null, triage = null }) {
  const startedAt = Date.now();
  const effectiveEffort = resolveTaskEffort({ effort, friendlyModel, config });
  const effectiveTemplate = promptTemplate ?? ((copyVoice || COPY_VOICE_MODELS.has(friendlyModel)) ? (noVoice ? 'copy/no-voice' : 'copy/voice') : null);

  // 进度输出对象:调用方(bin 的 run、run-many)注入,各自决定 quiet 和 label;以库方式
  // 直接调用且没传时,退化成一个只写日志文件、不打扰 stderr 的静默进度——日志文件这一层
  // 永远存在,tail 永远有料。整个函数体包在 try/finally 里,任何一条返回路径(包括配置
  // 错误的短路 return)都会 stop 掉 60 秒心跳定时器,不会把 CLI 进程吊住不退出。
  // 内部函数只拿到 log(line) 写入函数;stop 由这一层负责,内部不用关心生命周期。
  const output = progress ?? createProgress({ quiet: true, label: friendlyModel });
  const gitBefore = snapshotGit(cwd);
  const runId = runIdFromLogPath(output.logPath);
  writePidFile(runId, {
    pid: process.pid,
    ppid: process.ppid,
    model: friendlyModel,
    route: friendlyModel,
    cwd,
    startedAt: new Date(startedAt).toISOString(),
    logPath: output.logPath,
    sessionId: resume ?? null,
    command: processCommand(process.pid),
    resume: resume ?? null,
    resumedFrom: resumedFrom ?? null,
    ...(effectiveEffort ? { tier: effectiveEffort, [effectiveEffort]: true } : {}),
    finished: false,
  });
  try {
    const preparedPrompt = prepareCopyPrompt({ friendlyModel, prompt, noVoice, copyVoice });
    if (preparedPrompt !== prompt) output.log(`copy-voice: injected Paste-ready block from ${COPY_VOICE_PATH}`);
    else if (noVoice && (copyVoice || COPY_VOICE_MODELS.has(friendlyModel))) output.log('copy-voice: skipped (--no-voice)');
    const inner = await runTaskInner({
      friendlyModel,
      prompt: preparedPrompt,
      cwd,
      config,
      maxTurns,
      systemPrompt,
      resume,
      resumedFrom,
      effort: effectiveEffort,
      startedAt,
      log: line => output.log(redactEvidence(line)),
      runId,
      reportPath: reportPath ?? prompt.match(/^REPORT:[ \t]*(.+)$/m)?.[1]?.trim(),
      handoff, queryImpl, triage,
    });
    const withMeta = { ...inner, route: friendlyModel, ...(effectiveTemplate ? { promptTemplate: effectiveTemplate } : {}), ...(reroute ? { reroute } : {}), ...(resumedFrom ? { resumedFrom } : {}), ...(effectiveEffort ? { effort: effectiveEffort } : {}) };
    return attachArtifacts(withMeta, output.logPath, inspectGit(cwd, gitBefore));
  } catch (err) {
    // 未预见的异常:同样补一行 done error 再抛,保住"日志必有 done 行收尾"的不变量,
    // 否则 tail --follow 会对这份日志永远等下去。
    output.log(`done error ${oneLine(redactEvidence(err?.message ?? String(err)), 160)}`);
    const failureSignal = classifyRunnerErrorChannel({
      source: 'run-task',
      errorChannel: [err?.message, err?.stderr].filter(Boolean).join('\n'),
      httpStatus: err?.status ?? err?.statusCode,
      errorObject: err?.error ?? { code: err?.code, type: err?.type, message: err?.message },
      errCode: err?.code,
      errorInstance: err,
    });
    const failed = { ok: false, model: friendlyModel, route: friendlyModel, ...(effectiveTemplate ? { promptTemplate: effectiveTemplate } : {}), ...(reroute ? { reroute } : {}), cwd, error: err.message, failureSignal, durationMs: wallClockDurationMs(startedAt), ...(effectiveEffort ? { effort: effectiveEffort } : {}) };
    return attachArtifacts({ ...failed, httpStatus: err.status ?? err.statusCode, errorObject: err.error ?? { code: err.code, type: err.type, message: err.message }, stderr: err.stderr }, output.logPath, inspectGit(cwd, gitBefore));
  } finally {
    markPidFinished(runId);
    output.stop();
  }
}


const BILLING_EXHAUSTED_RE = /payment required|credit[_ ]balance[_ ]exhausted|insufficient[_ ](?:quota|credits?|balance)|billing[_ ]hard[_ ]limit|balance (?:exhausted|insufficient)|credits? remaining|credit balance is too low|not enough (?:credits?|balance)|quota[_ ]exceeded|(?:exceeded|out of|over)[_ ]?(?:your |the |current |monthly |daily |max )?budget|budget(?:[_ ]limit)?[_ ](?:exceeded|exhausted|reached)|额度耗尽|余额不足/i;

// Only the first provider request can prove this session has not executed work.
// An SDK tool hook and the assistant stream both invalidate this narrow proof.
export function firstRequest402Evidence({ status, error, message, failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) {
  if (status !== 402 || failureSignal?.code !== 'quota' || explicitRefusal || preToolObserved ||
      toolCalls !== 0 || assistantTurnMessages !== 0 || queryCount !== 1 || resume || resumedFrom) return false;
  // A structured HTTP status alone is not enough if the error payload does
  // not affirm a billing failure. Unknown provider responses fail closed.
  return BILLING_EXHAUSTED_RE.test([message, redactEvidence(error ?? {})].join(' ')) && !hasRefusalOrAuthEvidence(message, error);
}

// First-request channel-unavailable proof (model not accessible or credit balance exhausted,
// regardless of HTTP status code when the SDK wraps the error without status 402).
export function firstRequestChannelUnavailableEvidence({ error, message, failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) {
  if (explicitRefusal || preToolObserved || toolCalls !== 0 || assistantTurnMessages !== 0 ||
      queryCount !== 1 || resume || resumedFrom) return false;
  const code = failureSignal?.code;
  if (code !== 'channel-unavailable' && code !== 'quota') return false;
  if (hasRefusalOrAuthEvidence(message, error)) return false;
  if (code === 'channel-unavailable') return true;
  return BILLING_EXHAUSTED_RE.test([message, redactEvidence(error ?? {})].join(' '));
}

export const STOP_USER_MESSAGE = '请立即收尾：停止新工作，简要写出当前进度与结果';
const RESULT_CLOSE_GRACE_MS = 2000;

/** 从进程开始跑任务到现在的总墙钟。不用 SDK result.duration_ms(插话后续段会重置)。 */
export function wallClockDurationMs(startedAt, now = Date.now()) {
  const start = Number(startedAt);
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, Number(now) - start);
}

function writePidFile(runId, rec) {
  if (!runId) return;
  try {
    writePidRecord(runId, rec);
  } catch {
    /* 目录不可写时不影响真正执行 */
  }
  try {
    ensureInbox(runId);
  } catch {
    /* ignore */
  }
}

function markPidFinished(runId) {
  if (!runId) return;
  try {
    patchPidRecord(runId, { finished: true, finishedAt: new Date().toISOString() });
  } catch {
    /* ignore */
  }
}

function readOptionalText(cwd, path) {
  if (!path) return '';
  try { return readFileSync(resolve(cwd, path), 'utf8'); } catch { return ''; }
}

const changedText = (current, initial) => current === initial ? '' : current;

function buildParkCheckpoint({ assistant, checkpoint, report }) {
  // Keep a bounded handoff, not a copy of prior prompts or tool outputs.
  const excerpt = value => redactEvidence(value).trim().slice(-4000);
  return [
    assistant && `停靠前最后一回合回复：\n${excerpt(assistant)}`,
    checkpoint && `本次运行更新过的交接单（需核对时效）：\n${excerpt(checkpoint)}`,
    report && `本次运行更新过的报告（需核对时效）：\n${excerpt(report)}`,
  ].filter(Boolean).join('\n\n') || '没有可用的进展摘要；从已有产物和外部状态查起，不从头重跑。';
}

function missingResume(text, session) {
  if (!session) return false;
  const detail = `No conversation found with session ID: ${session}`;
  return String(text ?? '').split(/\r?\n/).some(line => [detail, `Error: ${detail}`].includes(line.trim()));
}

async function runTaskInner({ handoff, friendlyModel, prompt, cwd, config, maxTurns, systemPrompt, resume, resumedFrom, effort, startedAt, log, runId, reportPath, queryImpl = null, triage }) {
  let resolved;
  let projectSettings;
  const subscriptionTier = claudeSubTier(friendlyModel);
  let subscriptionSeat;
  try {
    if ((triage || process.env.FLEET_TRIAGE_DISPATCH === '1') && friendlyModel !== 'apily-neon') {
      throw new ConfigError('自动分诊只允许 Gemini 默认路由。');
    }
    // 先决定项目配置来源,再 resolveModel 读取密钥。默认不读取目录配置内容,
    // 安全保证由不加载来满足,无需为每个仓库维护白名单;白名单仅加载过滤后的配置。
    projectSettings = assertProjectSettingsTrusted(cwd);
    if (projectSettings !== undefined) process.stderr.write('cwd 在受信白名单内，已跳过项目配置越权检查（项目凭据、地址和请求头设置仍被忽略）\n');
    const channel = orderChannelOfModel(friendlyModel);
    const configuredBase = String(config?.[friendlyModel]?.baseURL ?? '');
    const isMockLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(configuredBase);
    if (!queryImpl && channel && !process.env.FLEET_ORDER_OVERRIDE && (Boolean(process.env.AGENT_FLEET_ORDER_FILE) || !isMockLoopback)) {
      const stopped = channelStopReason(channel, readOrderStates());
      if (stopped) {
        throw new ConfigError(`调遣令把 ${stopped.executor} 设为「停用」（有效至 ${stopped.untilRaw}）。点名通道已停用，未改派。`);
      }
    }
    if (subscriptionTier) {
      subscriptionSeat = subscriptionClaude();
      if (!subscriptionSeat) throw new ConfigError('Claude 子代理订阅认证不可用，未启动执行。');
      if (handoff) throw new ConfigError('Claude 子代理不支持只读会话交接。');
      resolved = { model: subscriptionTier };
    } else {
      resolved = await resolveApiModel(resolveModel(friendlyModel, config), { log });
    }
    // typesafe-systemone 协议(JEV 等结构化决策 API)不实现 Anthropic Messages 协议,
    // Claude Agent SDK 的 query() 没法驱动它——它不生成文本、不支持多轮工具调用,委派
    // 不了一个完整任务。这里在真正发起 SDK 调用之前就短路拒绝,而不是让它带着一个
    // 必然失败或语义不明的请求打到上游。见 src/judge-task.mjs 和 README「JEV」一节。
    if (resolved.protocol === 'typesafe-systemone') {
      throw new ConfigError(
        `"${friendlyModel}" 是 typesafe-systemone 协议(结构化决策 API:给它一段 state + 类型化 ` +
          `questions,返回 noul/choice/score 结构化答案),不生成文本、不支持多轮工具调用,不能通过 ` +
          `run/run-many 委派完整任务。请改用: node bin/agent-fleet.mjs judge --model ${friendlyModel} ` +
          `--state-file <path> --questions-file <path>`,
      );
    }
  } catch (err) {
    // 配置/密钥/目标目录信任类错误在真正发起请求之前就能判定,直接短路返回,
    // 不消耗一次 SDK 调用。message 本身已经是写给人看的可操作提示。
    if (err instanceof ConfigError || err instanceof ProjectTrustError) {
      // 这类错误发生在真正发起请求之前;也补一行 done error,保证"每份日志都以 done 行
      // 收尾"的不变量成立——tail --follow 靠这一行判断停止。
      log(`done error ${oneLine(err.message, 160)}`);
      const configCode = err instanceof ProjectTrustError ? 'auth'
        : /API_KEY|凭据|密钥|未设置|missing/i.test(err.message) ? 'auth' : 'env-tool';
      const failureSignal = makeFailureSignal({ code: configCode, raw: err.message, source: 'run-task' });
      return { ok: false, model: friendlyModel, route: friendlyModel, toolCalls: 0, prompt, cwd, progress: { phase: '配置加载' }, error: err.message, failureSignal, durationMs: wallClockDurationMs(startedAt) };
    }
    throw err;
  }

  const bridge = resolved.protocol === 'openai-responses' ? await startOpenAIBridge(resolved) : null;
  try {
  const sdkResolved = bridge ? { ...resolved, baseURL: bridge.baseURL, apiKey: bridge.apiKey, authHeader: 'x-api-key' } : resolved;
  // Detached run-many shares its parent's slot; an individual task must not release it.
  // Enable SDK turn-boundary park for all single-slot SDK runs (Anthropic/gateway and OpenAI bridge),
  // not only openai-responses bridge runs.
  const fleetPark = Boolean(runId && runId === process.env.FLEET_SLOT_RUN_ID && !process.env.FLEET_DETACHED_BATCH);
  if (fleetPark && resumedFrom && resumedFrom !== runId) {
    try { adopt(runId, [resumedFrom], { manager: false }); }
    catch (error) { log('[SDK] 未接管旧棒：' + error.message); }
  }
  const waitRule = '外部等待先完成独立事项；用 fleet park --until <条件> --say <醒后首动作> 登记（长命令用 fleet bg）。登记成功后结束当前模型回合，可在最后的回复简记已完成事项和勿重做的操作，供会话记录丢失时续接；不再发起新工作或写最终部分完成。不要自行 sleep 轮询。';
  const options = buildQueryOptions({ resolved: sdkResolved, cwd, maxTurns,
    systemPrompt: fleetPark ? [systemPrompt, waitRule].filter(Boolean).join('\n\n') : systemPrompt, resume, projectSettings, effort, subscriptionSeat });
  if (bridge) {
    options.env.ENABLE_TOOL_SEARCH = 'false';
    // The real provider credential belongs only to the parent-side bridge.
    for (const name of Object.keys(options.env)) if (name.startsWith('OPENAI_')) delete options.env[name];
  }

  let preToolObserved = false;
  let triageBlocker = null;
  options.hooks.PreToolUse = [{ hooks: [async (input) => {
    if (triage) {
      const toolName = String(input?.tool_name ?? '');
      if (['Agent', 'Task', 'WebFetch'].includes(toolName) || toolName.startsWith('mcp__')) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `自动分诊禁止工具 ${toolName}`,
          },
        };
      }
      if (toolName === 'Bash') {
        const blocker = triageCommandBlock(input?.tool_input?.command, triage);
        if (blocker) {
          if (blocker.startsWith('triage:block-') && !triageBlocker) {
            triageBlocker = blocker;
            if (runId) {
              try { patchPidRecord(runId, { triageBlocker }); } catch { /* ignore */ }
              if (process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) {
                process.send?.({ sdkMetadata: { triageBlocker } });
              }
            }
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: `自动分诊拦截：${blocker}`,
            },
          };
        }
      }
    }
    preToolObserved = true;
    return {};
  }] }];
  const query = queryImpl ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
  const readReport = () => readOptionalText(cwd, reportPath);
  const checkpointPath = reportPath && reportPath.replace(/\.md$/i, '') + '.checkpoint.md';
  const initialCheckpoint = fleetPark ? readOptionalText(cwd, checkpointPath) : '';
  const nudgePartial = fleetPark && reportPath && process.env.FLEET_NO_CONTINUE !== '1';
  const initialReport = fleetPark ? readReport() : '';
  // 启动时记下派单正文与 grants；续做判定前经 liveAuth 重读最新一版（src/live-auth.mjs）。
  const liveAuth = createLiveAuth({ prompt });
  applyNeonCompaction(options, { friendlyModel, liveAuth, checkpointPath, cwd });
  let stream, q;
  let pendingAfterResult = 0;
  let seenResult = false;
  let resumeMissing = false;
  let wakeAttempt = null;
  let currentInput = prompt;
  let currentSession = resume;
  let lastSessionId = resume ?? null;
  const retryDelays = networkRetryDelays();
  const interruptions = interruptionRetries({ cwd, reportPath });
  let networkRetries = 0, capacityRetries = 0, capacityDeadline = 0, capacityTimer = null, capacityExpired = false, capacityFailure = null, queryPid = 0;
  const isNeonRoute = friendlyModel === 'apily-neon';
  const capacityScale = Math.min(1, Math.max(0.000001, Number(process.env.FLEET_CAPACITY_TEST_SCALE) || 1));
  const capacityLimit = 25 * 60_000 * capacityScale;
  const capacityDelays = [1, 2, 4, 8, 10].map(n => n * 60_000 * capacityScale);
  let retryWaiting = false, capacityBaseInput = null;
  const retryMessages = [];
  const clearCapacityTimer = () => { clearTimeout(capacityTimer); capacityTimer = null; };
  const resetCapacity = () => { clearCapacityTimer(); capacityDeadline = 0; capacityExpired = false; capacityFailure = null; capacityRetries = 0; capacityBaseInput = null; retryMessages.length = 0; };
  const armCapacityTimer = () => capacityDeadline && !capacityTimer && (capacityTimer = setTimeout(() => { if (!stopping()) { capacityExpired = true; stream.close(); q.interrupt().catch(() => {}); if (queryPid) try { process.kill(queryPid, 'SIGTERM'); } catch {} q.close?.(); } }, Math.max(0, capacityDeadline - Date.now()))).unref?.();
  let imageRecoveryCount = 0;
  let queryCount = 0;
  let workerTurn;
  const startQuery = (input, session) => {
    queryCount += 1;
    queryPid = 0;
    currentInput = input;
    currentSession = session;
    resumeMissing = false;
    pendingAfterResult = 0;
    seenResult = false;
    stream = createPromptStream(input);
    workerTurn = subscriptionSeat ? subagentTurn({ seat: subscriptionSeat, tier: subscriptionTier,
      input, systemPrompt: options.systemPrompt.append, options }) : null;
    // The SDK keeps draining stderr. A custom spawn would leave it to fill up and hang.
    q = query({ prompt: stream, options: { ...(workerTurn?.options ?? options), resume: session,
      onProcessSpawned: pid => { queryPid = pid; if (process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) process.send?.({ providerPid: pid }); },
      ...(handoff ? { systemPrompt: prompt, tools: [], permissionMode: 'plan', allowDangerouslySkipPermissions: false } : {}),
      // Only keep a boolean startup diagnosis, never persist arbitrary SDK stderr.
      ...(wakeAttempt ? { stderr: text => { resumeMissing ||= missingResume(text, session); } } : {}) } });
  };
  startQuery(prompt, resume);
  let stopRequested = false;
  let signalName = null;
  let parked = false;
  let wakeIdle;
  let waitedMs = 0;
  let wakeCount = 0;
  let blockedYield;
  let waitState;
  let nudgedPartial = false;
  const parkedMessages = [];
  const stopping = () => stopRequested || Boolean(signalName);
  const pendingYield = () => {
    const entry = fleetPark ? readYield(runId) : null;
    return entry && !entry.resolvedAt ? entry : null;
  };
  const setWaitState = (waiting, reason = null, extra = {}) => {
    waitState = { waiting, reason, ...(waiting && reason === 'capacity' ? { startedAt: Date.now() } : {}) };
    const metadata = { externalWait: waitState, waitMs: waitedMs, wakeCount, ...extra };
    patchPidRecord(runId, metadata);
    if (process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) process.send?.({ sdkMetadata: metadata });
  };
  const idle = async (ms, probe) => {
    const controller = probe && new AbortController();
    let timer;
    const woken = new Promise(resolve => {
      wakeIdle = () => resolve(null);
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
  let interruptTimer = null;
  let closeTimer = null;
  const cancelCloseTimer = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  const maybeCloseAfterResult = () => {
    cancelCloseTimer();
    inbox?.pump();
    if (pendingAfterResult > 0) {
      pendingAfterResult = 0;
      return;
    }
    // result 之后再等 2 秒:这期间新来的 say 还能再开一轮;否则关流让 query 结束。
    closeTimer = setTimeout(() => {
      inbox?.pump();
      if (pendingAfterResult > 0) {
        pendingAfterResult = 0;
        closeTimer = null;
        return;
      }
      stream.close();
      closeTimer = null;
    }, RESULT_CLOSE_GRACE_MS);
    closeTimer.unref?.();
  };

  const inbox = runId
    ? watchInbox(runId, (entry) => {
        if (entry.type === 'say' || (fleetPark && entry.type === 'ask')) {
          const text = entry.type === 'ask'
            ? `子任务 ${entry.runId} 请求帮助（${entry.kind}）：\n${entry.text}\n用 fleet say ${entry.runId} "<答复>" --ask ${entry.id} 回复。`
            : entry.text;
          if (!stopping() && retryWaiting) {
            retryMessages.push(text);
          } else if (!stopping() && (parked || pendingYield()?.type === 'park' || wakeAttempt)) {
            parkedMessages.push({ type: entry.type, text });
            wakeIdle?.();
          } else {
            if (seenResult) pendingAfterResult += 1;
            cancelCloseTimer();
            stream.push(text);
          }
          log(`收到插话：${oneLine(text, 160)}`);
        } else if (entry.type === 'stop') {
          stopRequested = true;
          if (parked || retryWaiting) { wakeIdle?.(); return; }
          if (seenResult) pendingAfterResult += 1;
          cancelCloseTimer();
          stream.push(STOP_USER_MESSAGE);
          log(`收到插话：${STOP_USER_MESSAGE}`);
          const graceSec = Number.isFinite(entry.grace) ? entry.grace : 60;
          if (interruptTimer) clearTimeout(interruptTimer);
          interruptTimer = setTimeout(() => {
            q.interrupt().catch(() => {});
          }, Math.max(0, graceSec) * 1000);
          interruptTimer.unref?.();
        }
      })
    : null;

  const onSignal = (name) => {
    if (signalName) return;
    wakeIdle?.();
    const rec = runId ? readPidRecord(runId) : null;
    const fromOurStop = stopRequested || rec?.stopRequested || rec?.stopSignal;
    if (fromOurStop) {
      stopRequested = true;
      stream.close();
      q.interrupt().catch(() => {});
      return;
    }
    signalName = name;
    log(`被外部信号 ${name} 终止`);
    stream.close();
    q.interrupt().catch(() => {});
  };
  const unhookSignal = onProcessSignal(onSignal);

  const commandObserver = createCommandObserver();
  let finalResult = null;
  let outputLimitRetries = 0;
  let explicitRefusal = false;
  const activeTools = new Set();
  let unsafeToResume = false;
  let assistantText = { messageId: null, text: '' };
  let toolCalls = 0;
  let assistantTurnMessages = 0;
  let syntheticErrors = 0;
  // The real SDK emits a synthetic assistant error and an error result, then
  // throws errorClass=error_result without a numeric status field. Only that
  // corroborated SDK error channel may supply a missing 402 (never model text).
  const sdkHttpStatus = (raw, result, err) => {
    if (raw !== undefined && raw !== null) return raw;
    if (syntheticErrors !== 1 || assistantTurnMessages !== 0 || preToolObserved ||
        toolCalls !== 0 || queryCount !== 1 || resume || resumedFrom || !result?.is_error) return undefined;
    const text = typeof result.result === 'string' ? result.result : '';
    if (!/^API Error:\s*402\b/i.test(text)) return undefined;
    if (err && (err.errorClass !== 'error_result' || err.message !== 'Claude Code returned an error result: ' + text)) return undefined;
    return 402;
  };
  const providerRequestCount = () => bridge ? bridge.getMessageRequests() : assistantTurnMessages + syntheticErrors;
  let reportedSessionId = null;
  if (process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) {
    process.send?.({ sdkMetadata: { route: friendlyModel, ...(resumedFrom ? { resumedFrom } : {}), ...(resume ? { sessionId: resume } : {}) } });
    if (resume) reportedSessionId = resume;
  }
  let parkEntry = null;
  const finishPark = ({ finishPark: id }) => {
    if (!id || parked || stopping() || unsafeToResume || syntheticErrors || !lastSessionId) return;
    const entry = pendingYield();
    if (entry?.type !== 'park' || entry.yieldId !== id) return;
    parkEntry = entry;
    parked = true;
    stream.close();
    q.close?.();
  };
  if (fleetPark) process.on('message', finishPark);
  const flushWakeMessages = () => {
    wakeAttempt = null;
    if (pendingYield()?.type !== 'park' && !stopping()) {
      for (const { text } of parkedMessages.splice(0)) {
        if (stream.push(text) && seenResult) pendingAfterResult++;
      }
    }
  };
  const consumeQuery = async () => {
    capacityExpired = false; armCapacityTimer();
    try { for await (const message of q) {
      if (message.stop_reason === 'refusal' || message.message?.stop_reason === 'refusal') explicitRefusal = true;
      if (isNeonRoute && !explicitRefusal && !pendingYield() && (toolCalls === 0 || lastSessionId) && message.type === 'system' &&
          message.subtype === 'api_retry' && !message.usage_limit && (['rate_limit', 'overloaded'].includes(message.error) || ([429, 529].includes(message.error_status) && message.error !== 'billing_error'))) {
        capacityDeadline ||= Date.now() + capacityLimit;
        capacityFailure ??= { sdkError: Object.assign(new Error(`Claude Code returned an error result: API Error: Request rejected (${message.error_status ?? 429}) ${message.error ?? 'rate_limit'}`), { status: message.error_status ?? 429 }), finalResult: null, assistantText };
        armCapacityTimer();
      }
      if (Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block.type === 'tool_use') {
            if (subscriptionSeat && ['Agent','Task'].includes(block.name) && !message.parent_tool_use_id) continue;
            activeTools.add(block.id);
            observeStep('工具开始', block.input?.command || block.name);
          }
          if (block.type === 'tool_result') observeStep('工具完成');
          if (message.type === 'assistant' && block.type === 'text' && block.text) observeStep('执行者输出');
          if (block.type === 'tool_result') activeTools.delete(block.tool_use_id);
        }
      }
      const unsafe = explicitRefusal || Boolean(message.error) || activeTools.size > 0;
      if (unsafe !== unsafeToResume) {
        unsafeToResume = unsafe;
        if (process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) process.send({ unsafeToResume });
      }
      commandObserver.sdk(message);
      toolCalls += logSdkMessage(log, message);
      assistantText = collectAssistantText(assistantText, message);
      if (message.type !== 'result' && !(message.type === 'system' && message.subtype === 'init') && message.type !== 'assistant') preToolObserved = true;
      if (message.type === 'assistant' && message.parent_tool_use_id) preToolObserved = true;
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        if (message.message?.model === '<synthetic>') {
          syntheticErrors += 1;
          if (syntheticErrors > 1 || (message.error && hasRefusalOrAuthEvidence(message.error, message.message?.content))) preToolObserved = true;
        } else {
          assistantTurnMessages += 1;
          if (!message.error) resetCapacity();
        }
        if (message.message?.model) resolved.actualModel = message.message.model;
        // The provider was contacted; no checkpoint replay is safe past here.
        if (wakeAttempt && providerRequestCount() > wakeAttempt.requestCount) flushWakeMessages();
      }
      if (message.session_id) lastSessionId = message.session_id;
      if (runId && message.session_id) {
        try {
          patchPidRecord(runId, { sessionId: message.session_id });
        } catch {
          /* ignore */
        }
        if (message.session_id !== reportedSessionId && process.connected && process.env.FLEET_DETACHED_RUN_ID === runId) {
          reportedSessionId = message.session_id;
          process.send?.({ sdkMetadata: { sessionId: message.session_id } });
        }
      }
      if (message.type === 'result') {
        if (parkEntry) continue; // drain, but do not schedule work on the retiring query
        const workerResult = workerTurn?.completion();
        finalResult = workerTurn && !message.is_error
          ? workerResult && !explicitRefusal ? { ...message, result: workerResult }
            : { ...message, is_error: true, subtype: 'error_during_execution',
              errors: [explicitRefusal ? 'Claude 子代理拒绝执行。' : 'Claude 子代理没有返回完成回执。'] }
          : message;
        seenResult = true; if (!finalResult.is_error) resetCapacity();
        if (wakeAttempt && message.is_error) {
          resumeMissing ||= (message.errors ?? []).some(text => missingResume(text, wakeAttempt.sessionId));
          if (resumeMissing) { stream.close(); continue; }
        }
        if (wakeAttempt) flushWakeMessages();
        const entry = pendingYield();
        if (entry?.type === 'park') {
          // Messages the SDK already accepted before park must finish under the
          // current slot. New inbox messages are buffered by pendingYield().
          if (message.queued_turn_count > 0 && !stopping()) continue;
          // A Fleet park outlives a particular SDK transport. Close input at the
          // turn boundary and drain the old query before releasing the slot.
          cancelCloseTimer();
          parkEntry = entry;
          parked = true;
          stream.close();
          continue;
        }
        if (entry?.type === 'blocked' && !stopping()) {
          blockedYield = entry;
          setWaitState(false, null, { yield: { type: 'blocked' } });
          stream.close();
          continue;
        }
        if (!entry && nudgePartial && !nudgedPartial && !finalResult.is_error && !stopping()) {
          const report = readReport();
          // 按最新授权判定：运行中 amend 撤销的推送、部署或付费不再催办。
          const live = liveAuth();
          const missing = report !== initialReport ? reportContinuation({ report, conclusion: conclusionLine(report),
            acceptance: acceptanceResult(live.brief, report) }, null, live.brief, live.grants) : [];
          if (missing.length) {
            inbox?.pump();
            if (!pendingAfterResult && !stopping()) {
              nudgedPartial = true;
              finalResult = null;
              stream.push(`报告仍有未完成项：${missing.join('；')}。先完成 brief 授权范围内能做的事项；若需等外部终态，先用 fleet park 登记条件和醒后动作，再结束当前回合。确缺授权或必需输入则说明缺口。\n${CONTINUE_ACTION}`);
              continue;
            }
          }
        }
        maybeCloseAfterResult();
      }
    } } finally { queryPid = 0; clearCapacityTimer(); }
  };
  try {
    for (;;) {
      let sdkError;
      try { await consumeQuery(); } catch (err) { sdkError = err; }
      cancelCloseTimer();
      stream.close();
      if (capacityExpired && !stopping() && capacityFailure) {
        ({ sdkError, finalResult, assistantText } = capacityFailure); if (sdkError) throw sdkError; else break;
      }

      if (parkEntry) {
        // Until the old query has drained, neither release capacity nor open a new
        // writer on that transcript. A transport failure after the result doesn't
        // invalidate the completed turn or its park registration.
        const entry = parkEntry;
        parkEntry = null;
        try {
          const checkpoint = buildParkCheckpoint({ assistant: assistantText.text,
            checkpoint: changedText(readOptionalText(cwd, checkpointPath), initialCheckpoint),
            report: changedText(readReport(), initialReport) });
          setWaitState(true, parkWaitReason(entry.until));
          if ((entry.until === 'reply' || entry.until === 'review') && !parkedMessages.length) inbox?.recheckUnacknowledged();
          const wake = await parkSdkTurn({ runId, entry, cwd, idle, pump: () => inbox?.pump(), messages: parkedMessages, stopping, inbox });
          waitedMs += wake.waitedMs;
          if (wake.blocked) {
            blockedYield = wake.blocked;
            setWaitState(true, 'park-timeout', { yield: { type: 'blocked', external: true } });
          } else {
            if (wake.prompt) wakeCount++;
            setWaitState(false);
          }
          if (!wake.prompt || stopping()) break;
          appendFileSync(join(runsDir(), `${runId}.log`), fleetEvent('wake') + '\n');
          wakeAttempt = { prompt: wake.prompt, sessionId: finalResult?.session_id ?? lastSessionId, checkpoint, requestCount: providerRequestCount() };
        } finally { parked = false; }
        log(`${bridge ? 'OpenAI' : 'SDK'} park: resuming SDK session`);
        networkRetries = 0;
        interruptions.reset();
        finalResult = null;
        assistantText = { messageId: null, text: '' };
        startQuery(wakeAttempt.prompt, wakeAttempt.sessionId);
        continue;
      }

      if (wakeAttempt && !stopping() && providerRequestCount() === wakeAttempt.requestCount &&
          (resumeMissing || missingResume(sdkError?.message, wakeAttempt.sessionId))) {
        // Retry only an explicit missing transcript, before any model request.
        // Never replay a wake after model/tool work, or retry provider failures.
        inbox?.pump();
        if (stopping()) break;
        const { checkpoint, prompt: wakePrompt } = wakeAttempt;
        const laterReplies = parkedMessages.splice(0).map(({ text }) => text);
        wakeAttempt = null;
        log(`${bridge ? 'OpenAI' : 'SDK'} park: SDK session missing; starting from checkpoint`);
        finalResult = null;
        assistantText = { messageId: null, text: '' };
        const updates = laterReplies.length ? `\n\n随后插话：\n${laterReplies.join('\n\n')}` : '';
        startQuery(`${prompt}\n\n会话记录不可用，以下是截至停靠回合的检查点。沿用原授权；先核对已有产物与外部操作状态，不要重做已完成或在途的操作。\n${checkpoint}\n\n本次唤醒：\n${wakePrompt}${updates}`);
        continue;
      }

      // The SDK reports a killed CLI through its exit error, or closes its
      // iterator without a result. Provider errors and explicit stops are final.
      const interrupted = !sdkError || /^Claude Code process (?:terminated by signal SIG\w+|exited with code (?:129|130|137|143))\b/.test(sdkError.message);
      if (interrupted && !finalResult && lastSessionId && !unsafeToResume && !syntheticErrors && !stopping() && !pendingYield() &&
          !sdkError?.status && !sdkError?.statusCode && !sdkError?.error && !sdkError?.stderr &&
          !hasRefusalOrAuthEvidence(sdkError?.message) && !missingResume(sdkError?.message, lastSessionId) &&
          classifyRunnerErrorChannel({ source: 'run-task', errorChannel: sdkError?.message || '' }).code === 'unknown') {
        inbox?.pump();
        await idle(interruptions.next());
        if (stopping() || pendingYield()) break;
        log('[SDK] ' + INTERRUPTION_PROMPT);
        assistantText = { messageId: null, text: '' };
        startQuery(handoff ? prompt : INTERRUPTION_PROMPT, lastSessionId);
        continue;
      }

      const imageError = sdkError?.message || (finalResult?.is_error ? ((finalResult.errors ?? []).join('; ') || finalResult.result || '') : '');
      if (!stopping() && imageRecoveryCount < 20 && lastSessionId && isImageOverflow(imageError)) {
        imageRecoveryCount++;
        try {
          const removed = await recoverImageSession(options.env.CLAUDE_CONFIG_DIR, lastSessionId);
          if (removed) {
            log(`[image-recovery] removed ${removed} older image blocks; resuming session (${imageRecoveryCount}/20)`);
            finalResult = null;
            assistantText = { messageId: null, text: '' };
            startQuery('先核对已完成工作和外部操作，继续原任务；较早图片已从上下文移除，必要时重新读取源文件。', lastSessionId);
            continue;
          }
        } catch (error) {
          log(`[image-recovery] unable to safely recover session: ${oneLine(error.message, 120)}`);
        }
      }
      // A confirmed SDK output ceiling is a local execution error, not a
      // reason to switch providers or replay the original task. Resume once
      // in the existing session; preserve stops, holds and explicit refusals.
      const outputError = sdkError?.message ?? (finalResult?.is_error && finalResult.subtype === 'error_during_execution'
        ? (finalResult.errors ?? []).join('; ') : '');
      if (!stopping() && !explicitRefusal && !pendingYield() && lastSessionId &&
          outputLimitRetries === 0 && !sdkError?.status && !sdkError?.statusCode && !finalResult?.http_status &&
          !sdkError?.stderr && !sdkError?.error && !sdkError?.code && !sdkError?.type && !finalResult?.error &&
          process.env.FLEET_NO_CONTINUE !== '1' && isSdkOutputLimitError(outputError)) {
        inbox?.pump();
        if (stopping() || pendingYield()) {
          if (sdkError) throw sdkError;
          break;
        }
        outputLimitRetries++;
        log('[output-limit] SDK output ceiling reached; resuming existing session once');
        finalResult = null;
        assistantText = { messageId: null, text: '' };
        startQuery('上一轮因单次输出长度上限中断。核对既有进展，只续写未完成部分；分段输出，不重复已经完成的外部操作，保留原授权、停止或拒绝决定。', lastSessionId);
        continue;
      }
      if (!stopping()) {
        let netSignal = null;
        if (sdkError) {
          netSignal = classifyRunnerErrorChannel({
            source: 'run-task',
            errorChannel: [sdkError.message, sdkError.stderr].filter(Boolean).join('\n'),
            httpStatus: sdkError.status ?? sdkError.statusCode,
            errorObject: sdkError.error ?? { code: sdkError.code, type: sdkError.type, message: sdkError.message },
            errCode: sdkError.code,
            errorInstance: sdkError,
          });
        } else if (finalResult?.is_error && finalResult.subtype !== 'error_max_turns' && finalResult.stop_reason !== 'refusal') {
          const joined = (finalResult.errors ?? []).join('; ') || (typeof finalResult.result === 'string' ? finalResult.result : '');
          netSignal = classifyRunnerErrorChannel({
            source: 'run-task',
            errorChannel: joined,
            httpStatus: finalResult.http_status,
            errorObject: finalResult.error,
          });
        }
        const canRetryState = toolCalls === 0 || Boolean(lastSessionId);
        const isCapacity = isNeonRoute && netSignal?.code === 'capacity' && !explicitRefusal && !pendingYield();
        if (!isCapacity) resetCapacity(); else if (canRetryState) capacityDeadline ||= Date.now() + capacityLimit;
        const capacityRemaining = isCapacity ? capacityDeadline - Date.now() : 0;
        const capacity = isCapacity && capacityRemaining > 0;
        if (canRetryState && (capacity || (networkRetries < retryDelays.length && netSignal && isTransientNetworkFailure(netSignal)))) {
          if (capacity) capacityFailure = { sdkError, finalResult, assistantText };
          const rawDelay = capacity ? capacityDelays[Math.min(capacityRetries++, capacityDelays.length - 1)] * (0.5 + Math.random()) : retryDelays[networkRetries++];
          const delayMs = capacity ? Math.min(capacityRemaining, rawDelay) : rawDelay;
          log(capacity ? `[capacity-retry] 限流，${Math.ceil(delayMs / 60000)} 分钟后续跑` : `[network-retry] 瞬时网络错误（${oneLine(netSignal.raw, 120)}），${delayMs}ms 后第 ${networkRetries}/${retryDelays.length} 次退避重试`);
          const waitStart = Date.now();
          if (capacity) { retryWaiting = true; setWaitState(true, 'capacity'); }
          await idle(delayMs);
          if (capacity) { waitedMs += Date.now() - waitStart; retryWaiting = false; setWaitState(false); }
          if (stopping() || (capacity && (rawDelay >= capacityRemaining || Date.now() >= capacityDeadline))) {
            if (sdkError) throw sdkError;
            break;
          }
          const retrySession = toolCalls > 0 ? lastSessionId : currentSession;
          if (capacity && capacityBaseInput === null) capacityBaseInput = currentInput;
          let retryInput = toolCalls > 0 ? (capacity ? '上一轮请求因限流中断。请检查当前状态与已完成进展，继续完成剩余任务，不要重复已完成的外部操作。' : NETWORK_RETRY_CONTINUE_PROMPT) : (capacity ? capacityBaseInput : currentInput);
          if (capacity) {
            const grants = liveAuth().meta?.grants;
            if (!grants || grants.deploy_test || grants.deploy_prod) retryInput += '\n先读一遍线上现状和操作日志，核对已经做过什么，再动手。';
            if (retryMessages.length) retryInput += `\n\n等待期间的插话：\n${retryMessages.join('\n')}`;
          }
          finalResult = null;
          assistantText = { messageId: null, text: '' };
          startQuery(retryInput, retrySession);
          continue;
        }
      }
      if (sdkError) throw sdkError;
      break;
    }
  } catch (err) {
    if (signalName) log(`被外部信号 ${signalName} 终止`);
    log(`done error cost=? ${oneLine(err.message, 160)}`);
    inbox?.stop();
    if (interruptTimer) clearTimeout(interruptTimer);
    const stopped = stopRequested || Boolean(signalName);
    const errMsg = signalName
      ? `被外部信号 ${signalName} 终止: ${err.message}`
      : `调用 Claude Agent SDK 失败: ${err.message}`;
    const httpStatus = sdkHttpStatus(err.status ?? err.statusCode, finalResult, err);
    const failureSignal = stopped
      ? makeFailureSignal({ code: 'stopped', raw: errMsg, source: 'run-task' })
      : explicitRefusal ? makeFailureSignal({ code: 'refusal', raw: 'SDK refusal', source: 'run-task' })
      : classifyRunnerErrorChannel({
          source: 'run-task',
          errorChannel: [err.message, err.stderr].filter(Boolean).join('\n'),
          httpStatus,
          errorObject: err.error ?? { code: err.code, type: err.type, message: err.message },
          errCode: err.code,
          errorInstance: err,
        });
    return {
      ok: false,
      model: friendlyModel,
      resolvedModel: resolved.actualModel ?? resolved.model,
      family: familyOf(resolved.model),
      baseURL: resolved.baseURL,
      prompt,
      cwd,
      progress: { phase: 'SDK 执行', assistantText: assistantText.text },
      error: errMsg,
      failureSignal,
      httpStatus,
      errorObject: err.error ?? { code: err.code, type: err.type, message: err.message }, stderr: err.stderr,
      toolCalls,
      ...(!stopped && firstRequest402Evidence({ status: httpStatus, error: err.error ?? {code: err.code, type: err.type}, message: [err.message, err.stderr].filter(Boolean).join('\n'), failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) ? { firstRequest402: true } : {}),
      ...(!stopped && firstRequestChannelUnavailableEvidence({ error: err.error ?? {code: err.code, type: err.type}, message: [err.message, err.stderr].filter(Boolean).join('\n'), failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) ? { channelUnavailable: true } : {}),
      durationMs: wallClockDurationMs(startedAt),
      stopped,
      signal: signalName,
      ...(resumedFrom ? { resumedFrom } : {}),
    };
  } finally {
    inbox?.stop();
    if (interruptTimer) clearTimeout(interruptTimer);
    cancelCloseTimer();
    stream.close();
    if (fleetPark) process.off('message', finishPark);
    unhookSignal();
  }

  if (!finalResult) {
    log('done error cost=? (SDK 没有产出 result 消息)');
    const stopped = stopRequested || Boolean(signalName);
    const errMsg = signalName
      ? `被外部信号 ${signalName} 终止,SDK 没有产出 result 消息`
      : 'SDK 没有产出 result 消息';
    const failureSignal = makeFailureSignal({ code: stopped ? 'stopped' : 'unknown', raw: errMsg, source: 'run-task' });
    return {
      ok: false,
      model: friendlyModel,
      resolvedModel: resolved.actualModel ?? resolved.model,
      family: familyOf(resolved.model),
      baseURL: resolved.baseURL,
      prompt,
      cwd,
      progress: { phase: 'SDK 执行', assistantText: assistantText.text },
      error: errMsg,
      failureSignal,
      toolCalls,
      durationMs: wallClockDurationMs(startedAt),
      stopped,
      signal: signalName,
      ...(resumedFrom ? { resumedFrom } : {}),
    };
  }

  if (triageBlocker) {
    const errMsg = `执行入口拦住生产数据操作：${triageBlocker}`;
    log(`done error cost=${fmtCost(bridge || subscriptionSeat ? null : finalResult.total_cost_usd)} ${errMsg}`);
    return {
      ok: false,
      model: friendlyModel,
      resolvedModel: resolved.actualModel ?? resolved.model,
      family: familyOf(resolved.model),
      baseURL: resolved.baseURL,
      prompt,
      cwd,
      error: errMsg,
      triageBlocker,
      failureSignal: makeFailureSignal({ code: 'refusal', raw: errMsg, source: 'run-task' }),
      toolCalls,
      durationMs: wallClockDurationMs(startedAt),
      sessionId: finalResult.session_id,
      ...(resumedFrom ? { resumedFrom } : {}),
    };
  }

  // 收尾行:done ok / done error + 成本。这是 tail --follow 的停止信号。
  if (bridge) log(`openai usage ${JSON.stringify(bridge.getUsage())}; billed cost requires API Usage/Credit grants`);
  const joinedErrors = (finalResult.errors ?? []).join('; ');
  const errorText = joinedErrors || (typeof finalResult.result === 'string' ? finalResult.result : '');
  const wasStopped = stopRequested || Boolean(signalName);
  let failureSignal = null;
  const httpStatus = sdkHttpStatus(finalResult.http_status, finalResult);
  if (finalResult.is_error) {
    log(`done error cost=${fmtCost(bridge || subscriptionSeat ? null : finalResult.total_cost_usd)}${errorText ? ` ${oneLine(errorText, 160)}` : ''}`);
    if (finalResult.subtype === 'error_max_turns') {
      failureSignal = makeFailureSignal({ code: 'max-turns', raw: errorText || 'error_max_turns', source: 'run-task' });
    } else if (finalResult.stop_reason === 'refusal' || explicitRefusal) {
      failureSignal = makeFailureSignal({ code: 'refusal', raw: errorText || 'refusal', source: 'run-task' });
    } else {
      failureSignal = classifyRunnerErrorChannel({
        source: 'run-task',
        errorChannel: errorText,
        httpStatus,
        errorObject: finalResult.error,
      });
    }
  } else if (wasStopped) {
    log(`done error cost=${fmtCost(bridge || subscriptionSeat ? null : finalResult.total_cost_usd)} stopped`);
    failureSignal = makeFailureSignal({ code: 'stopped', raw: signalName ? `被外部信号 ${signalName} 终止` : '任务被停止', source: 'run-task' });
  } else if (blockedYield) {
    log('done error cost=? blocked');
  } else {
    log(`done ok cost=${fmtCost(bridge || subscriptionSeat ? null : finalResult.total_cost_usd)}`);
  }

  return {
    ok: !finalResult.is_error && !wasStopped,
    model: friendlyModel,
    resolvedModel: resolved.actualModel ?? resolved.model,
    family: familyOf(resolved.model),
    baseURL: resolved.baseURL,
    prompt,
    cwd,
    // 只有 success 分支才有最终文本;error 分支(error_during_execution/error_max_turns/...)
    // 没有 result 字段,把 errors 数组透出去让调用方知道具体败在哪。
    result: finalResult.subtype === 'success'
      ? resolveSuccessfulResult(finalResult.result, assistantText.text)
      : null,
    isError: finalResult.is_error,
    subtype: finalResult.subtype,
    stopReason: finalResult.stop_reason ?? null,
    numTurns: finalResult.num_turns,
    toolCalls,
    usage: finalResult.usage ?? null,
    modelUsage: finalResult.modelUsage ?? null,
    durationMs: wallClockDurationMs(startedAt),
    sdkDurationMs: finalResult.duration_ms,
    totalCostUsd: bridge || subscriptionSeat ? null : finalResult.total_cost_usd,
    ...(bridge ? { sdkReportedCostUsd: finalResult.total_cost_usd, providerUsage: bridge.getUsage?.(), billingProvider: 'openai-api' } : {}),
    sessionId: finalResult.session_id,
    errors: finalResult.errors ?? [],
    ...(finalResult.is_error ? { error: errorText, errorObject: finalResult.error } : {}),
    failureSignal,
    ...(!wasStopped && finalResult.is_error && firstRequest402Evidence({ status: httpStatus, error: finalResult.error, message: [errorText, finalResult.result].filter(x => typeof x === 'string').join(' '), failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) ? { firstRequest402: true } : {}),
    ...(!wasStopped && finalResult.is_error && firstRequestChannelUnavailableEvidence({ error: finalResult.error, message: [errorText, finalResult.result].filter(x => typeof x === 'string').join(' '), failureSignal, explicitRefusal, preToolObserved, toolCalls, assistantTurnMessages, queryCount, resume, resumedFrom }) ? { channelUnavailable: true } : {}),
    stopped: wasStopped,
    signal: signalName,
    ...(resumedFrom ? { resumedFrom } : {}),
    ...(waitState ? { externalWait: waitState } : {}),
    ...(blockedYield ? { yield: blockedYield, reportConclusion: '受阻' } : {}),
  };
  } finally {
    await bridge?.close();
  }
}

/**
 * 把一条 SDK 消息里值得看的内容落一行进度:
 * - assistant 的每个 text 块:一行,截前 120 字;
 * - assistant 的每个 tool_use 块:一行,`tool=<名字> <参数摘要前 80 字>`。
 * user(tool_result)/system/stream_event 等其它消息不打——噪音大,对"跑到哪了"没有增量信息。
 */
function logSdkMessage(log, message) {
  if (message.type !== 'assistant') return 0;
  const content = message.message?.content ?? message.content;
  if (!Array.isArray(content)) return 0;
  let calls = 0;
  for (const block of content) {
    if (block?.type === 'text' && block.text) {
      log(oneLine(block.text, 120));
    } else if (block?.type === 'tool_use') {
      calls += 1;
      log(redactEvidence(JSON.stringify({ type: 'tool_use', name: block.name, input: block.input })));
      log(`tool=${block.name ?? '?'} ${oneLine(JSON.stringify(block.input ?? {}), 80)}`);
    }
  }
  return calls;
}

/**
 * 聚合同一条主 Agent assistant 消息的流式文本块，作为空 success result 的候选文本。
 * 新消息会先清空旧候选，子 Agent 消息不参与，避免把工具调用前的过程说明或子任务输出当最终结果。
 */
export function collectAssistantText(current, message) {
  if (message.type !== 'assistant' || message.parent_tool_use_id) return current;
  const messageId = message.message?.id;
  const content = message.message?.content ?? message.content;
  if (!messageId || !Array.isArray(content)) return current;
  const text = content
    .filter((block) => block?.type === 'text' && block.text)
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (current.messageId !== messageId) return { messageId, text };
  return text ? { messageId, text: [current.text, text].filter(Boolean).join('\n') } : current;
}

/**
 * 部分 Anthropic 兼容模型会把完整文本放在 assistant 消息里，却给 SDK 的成功 result 留空。
 * CLI 在这种情况下取最后一条 assistant 文本，避免把已完成的任务报告成空结果。
 */
export function resolveSuccessfulResult(result, lastAssistantText) {
  return typeof result === 'string' && result.trim() ? result : lastAssistantText;
}

/** 压成单行并截断——进度行是给人扫一眼的,不承载完整内容(完整结果走 stdout/JSON)。 */
function oneLine(text, max) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function fmtCost(cost) {
  return typeof cost === 'number' && Number.isFinite(cost) ? `$${cost.toFixed(4)}` : '?';
}


/*
 * 返回形状(成功时):
 * {
 *   ok: true,
 *   model: "apily-neon",              友好名字
 *   resolvedModel: "gemini-4-neon",   实际发给上游的 model 字段
 *   baseURL: "https://app.apily.ai",
 *   prompt, cwd,
 *   result: "……最终文本……",
 *   isError: false,
 *   subtype: "success",
 *   stopReason: "end_turn",
 *   numTurns: 3,
 *   durationMs: 12345,            进程开始跑任务到结束的总墙钟
 *   sdkDurationMs: 12345,         SDK result.duration_ms(插话后可能只是最后一段)
 *   totalCostUsd: 0.0012,
 *   sessionId: "…uuid…",
 *   errors: [],
 * }
 *
 * 失败时至少有 { ok:false, model, error }, 可能没有 resolvedModel/baseURL 等字段
 * (配置阶段就失败的情况,还没走到真正调用 SDK 那一步)。
 */
