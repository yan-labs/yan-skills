#!/usr/bin/env node
import { registerOwnedProcess, registerListedResource } from '../src/owned-process.mjs';
import { mainCommand } from '../src/standby.mjs';
import { checkpointPrompt } from '../src/rescue.mjs';
import { subscriptionClaude } from '../src/claude-sub.mjs';
import { boardStore, ownerName } from '../src/dispatch-board.mjs';
import { boardCli } from '../src/board-cli.mjs';
import { asksCli } from '../src/asks-cli.mjs';
import { duration } from '../src/duration.mjs';
import { lineName } from '../src/run-line.mjs';
import { extractFailureSignal, HANDOFF_PROMPT } from '../src/failure-signal.mjs';
import { parkAlert } from '../src/park-alert.mjs';
import { acknowledgeMail, deferredMessages } from '../src/inbox.mjs';
import { classifyRefusalRows, readLedger, redactLedgerText } from '../src/ledger.mjs';
import { notifySchedule } from '../src/schedule.mjs';
import { heartbeatWaiter } from '../src/waiters.mjs';
import { pendingFor, createPendingReader, repliedAskIds, reviewRecords as requestRecords } from '../src/requests.mjs';
import { CODEX_EFFORTS, CODEX_MAX_ERROR, PERSISTENT_HINT, codexEffort, codexFamily, familyOf, isCodexModel, resolveCodexModel } from '../src/model-family.mjs';
import { pushPrHead, currentRun, writeYield, ask, startBackground, stopJobsForRun, listOrphanJobs, watchBinding, watchRequest } from '../src/yield.mjs';
import { adopt } from '../src/manager-guard.mjs';
// agent-fleet CLI 入口。
//
// 定位:通用多模型子任务执行工具。给一个任务描述 + 一个模型友好名字,用 Claude Agent SDK
// 驱动一个 bypassPermissions 的自主 Agent(读写文件、跑 bash、多轮工具调用直到任务完成)
// 去跑,跑完把结果打印出来。多模态命令转调 Kollab CLI。
//
// 子命令:
//   run       跑单个任务,可以同时开多个进程/多个终端各自 run 不同模型实现并发
//   run-many  从一个 JSON 文件读一批任务,内部真正并发跑完,一次性拿到全部结果
//   judge     JEV(typesafe-systemone 协议)模型专用的结构化判断
//   tail      查看 ~/.agent-fleet/runs 下最近一次运行的进度日志
//   list-models  列出 models.config.json 里配置了哪些模型,以及各自的密钥是否已配置
//   media        通过 Kollab CLI 查目录和调用托管多模态工具
//
// 本文件只负责:解析参数、装配 config/env、调用 src/ 下的核心逻辑、格式化输出。
// 不在这里写任何 SDK 调用细节——那些都在 src/run-task.mjs 里。

import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, watch } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { registerQueue, acquireSlot, slotRetryDelay, setSlotState, releaseParentSlot } from '../src/queue.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';

import { executorEnv, loadRuntimeEnv } from '../src/env.mjs';
import { loadModelsConfig, defaultConfigPath, resolveModel, ConfigError } from '../src/config.mjs';
import { withCloseout } from '../src/report-closeout.mjs';
import { runTask as executeTask, resolveTaskEffort } from '../src/run-task.mjs';
import { runMany } from '../src/run-many.mjs';
import { judgeTask } from '../src/judge-task.mjs';
import { createProgress, runsDir } from '../src/progress.mjs';
import { tailLatestLog } from '../src/tail-log.mjs';
import { timelineFile } from '../src/timeline.mjs';
import { buildBrief, DEFAULT_BRIEF_LINES, renderManyOutput, renderRunOutput, failureReport, redactEvidence, inspectGit, fillReport } from '../src/brief.mjs';
import { collectStatus, deliverSay, formatStatusHuman, formatOrphanJobsHuman, requestStop, statusGroup, parkSummary } from '../src/control.mjs';
import { readPidRecord, resolveRunId, isRecordedProcessAlive, patchPidRecord, runIdFromLogPath, sameCwd, processCommand } from '../src/pid.mjs';
import { shortRunOptions, splitShortArgs, resolveBrief, withAmbition } from '../src/shortcuts.mjs';
import { runCode as executeCode, launchArchiveSweep } from '../src/code-runner.mjs';
import { runDesktop, checkDesktopFlags } from '../src/gemini-app.mjs';
import { runGrok as executeGrok } from '../src/grok-runner.mjs';
import { runOpenCode as executeOpenCode, checkOpenCodeExpiry, OPENCODE_MODEL } from '../src/opencode-runner.mjs';
import { admitTask, awaitWorkerAdmission } from '../src/task-admission.mjs';
import { taskIdentity } from '../src/queue.mjs';
import { launchDetached, readState, resolveDetached, supervise, waitDetached, finishLaunchWait, wakesOnAsk, reconcileDetached, detachedState, waitDispatches, formatDispatchWake } from '../src/detach.mjs';
import { runMedia } from '../src/media.mjs';
import { resolveAgyModel, runAgy as executeAgy } from '../src/agy-runner.mjs';
import { channelStopReason, formatModelWithChannel, isAgyHeliumModel, orderChannelOfModel, readOrderStates } from '../src/executor-caps.mjs';
import { runGeminiApi } from '../src/gemini-api-runner.mjs';

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG_VERSION = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version;

const runTask = withCloseout(executeTask);
const runCode = withCloseout(executeCode);
const runGrok = withCloseout(executeGrok);
const runOpenCode = withCloseout(executeOpenCode);
const runAgy = withCloseout(executeAgy);

const HELP_TEXT = `fleet ${PKG_VERSION} — 简短任务入口

  fleet copy|grok|bulk|gpt|openai <brief文件或文本> [--low|--high|--xhigh] [--cwd dir] [--verbose]
  fleet gemini-app <brief> --cwd dir --model carbon --name name --report path
  fleet grok-cli <brief文件或文本> [--review] [--cwd dir] [--model id] [--name name] [--report path] [--no-subagents|--subagents]
  fleet code <brief文件或文本> [--low|--medium|--high|--xhigh|--persistent] [--terra|--sol|--astra] [--fast|--no-fast] [--review] [--no-continue] [--cwd dir]
  fleet haiku|sonnet|opus <brief.md|文本>   # Claude 官方端点，走每月 API 赠送额度
  fleet judge <state文件> <questions文件> [--json]
  fleet run --model name --prompt "任务" [--cwd dir] [--max-turns N]
  fleet run-many --config batch.json | status | tail [--follow]
  fleet ls [--owner 会话] [--line 业务线] [--disposition 状态] [--sort duration]
  fleet overtime [--json]   列出实际工作满 45/60 分钟仍在运行的 fleet 单和本机 Claude 会话内子代理，有满 60 分钟的退出码为 3
  fleet close <编号> --accepted|--archived 原因|--superseded-by 新单
  fleet claim <编号...>|--unknown [--takeover 原因]  | fleet wake [--owner 会话]
  fleet timeline <runId|名字>
  fleet wait <id|latest> [--timeout 秒]   等待终态；ask 醒目标出并继续等待
  fleet wait --owner <会话> --follow            监听归属会话名下所有单
  fleet wait --line <业务线> [--timeout 秒]  监听整条线，包括后续派单。普通交单默认合并 10 分钟（--interval 10m，0 关闭），新提问、异常终态和单名含 prod、deploy、rollback 的交单立即返回
                          加 --batch-asks 时，不急的提问也合并；带 --urgent 的提问和发版单的提问仍立即返回
  fleet wait --any <id>... [--timeout 秒]   任一终态或未答信号即返回（已答复、等恢复的不返回）
  fleet mailbox           列已保存但尚未投递的消息及年龄
  fleet asks --pending   列未答信号；status=awaiting-resume 表示已答复、等任务恢复
  fleet signal --kind resource|decision|challenge|progress [--urgent] "说明"（--urgent 只用于攻击、伤到用户、正式发版卡住；progress 仅记账，fleet ls --json 查看）
  fleet review-request --repo owner/repo --range base..head [--range base..head] --focus "重点"
  fleet heavy [--gcp] -- <命令> [参数]
  fleet park --until <条件> --timeout 2h --item V1 --say <醒来做什么> [--ask <完整信号ID>]
  fleet blocked --need auth|input|access --what <缺口> --tried <查过哪里> --who <谁能给>
  fleet ask --kind help|shared|decision "问题" [--wait] [--timeout 30m]
  fleet plan --file <阶段计划>   每行范围与完成条件，提交后自动继续
  fleet adopt <旧棒runId>[,...]   新棒接管已结束旧棒的在途子单与未答求助（总管换棒时用）
  fleet handoff --next <第一动作> --file <五项交接单，≤2KB>
  fleet resource process <PID>   登记本单执行进程的子孙，结束时核对身份后停止
  fleet resource browser <会话名>|simulator <UUID>   登记并在收单时列出，不关闭
  fleet bg [--ready-fd] [--run <runId>] -- <命令> [参数]
  本地条件：file:<路径> / run:<本机runId> / job:<jobId> / after:2m / at:<ISO时间> / reply / review
  all:/any: 后接条件 JSON 数组；cmd:<命令> 探测间隔至少 2 分钟。
  Actions 使用 gh-run:<GitHub Actions URL>@<完整 SHA>，所有等待共享读取和额度。
  fleet github-reads  统计最近一小时经 fleet 转发的 GitHub 读命令、缓存命中和限频。
  远程条件由 watchd 写 runs/<runId>.wake.json：{condition,at(毫秒),status:done|failed,logPath?}。
  plan/handoff/park/blocked/ask/adopt 在任务内定位本单，独立调用可用 --run <runId>。
  有在途子单或未答求助时，Codex 回合结束不收尾，自动挂起等子单（FLEET_MANAGER_GUARD=0 关闭）。
  fleet say <id|latest> "消息" [--ask <信号ID>] | stop <id|latest> | resume <id|latest> [--handoff]
  fleet media list | run <tool> --model <id> --prompt "..." [--input-json '{}'] [--out dir]
  fleet media models [--source openrouter] [--search text]
  fleet media run image|video --provider gemini-api --prompt "..." [--dry-run]
  fleet research|analyze --to gemini-api --prompt "..." [--input file] [--dry-run]
  fleet team | list-models | help | --version

run 默认不限轮数、安静、当前目录；--verbose 显示进度。--quiet、--max-turns、--cwd、
--system-prompt、--json、--full、--brief-lines、--expect-changes、--judge 可选。
code/grok-cli/copy/grok/bulk/gpt/run/run-many 默认独立运行并等到终态；--wake-on-ask 改为终态或未答 ask 即返回（fleet-go 不带 --no-wait 时会加上）。--no-wait 立即返回，--attach 前台，--detach 兼容默认。
--name 短名、--report 路径；status [--running] [--json] [--full]；wait/tail 支持短名或 runId 前缀。
code 未点名模型时默认 apily-neon --xhigh（Apily 接口），apily 停用或无额度时自动落到 agy 订阅；点名了执行者或模型就严格按点名执行（停用即报错退出），绝不悄悄换；点名 Helium 固定 xhigh；传 --terra/--sol/--astra/--medium/--persistent/--fast/--no-fast 或使用 fleet gpt 时走 Codex，常规默认 Terra high，复核默认 Sol medium。
code 的 --review 使用全权限沙箱与内置只读审查提示词；旧 agent-fleet 长命令继续可用。
copy/bulk 默认走 agy 订阅；显式 --model apily-neon 严格走 Apily 接口（停用报错，绝不改写）；--no-voice 用于纯机械改写。
`;

/** 去掉 `--flag value` / `--flag` 后剩下的位置参数。 */
function positionalArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out.push(arg);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) i++;
  }
  return out;
}

/** 从 argv 里手动摘取形如 `--flag value` 和布尔开关 `--flag` 的参数,不引入额外依赖。 */
function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true; // 布尔开关,如 --json
    } else {
      flags[key] = next;
      i++;
    }
  }
  return flags;
}

function outputOptions(flags, config) {
  const n = flags['brief-lines'] === undefined ? DEFAULT_BRIEF_LINES : Number(flags['brief-lines']);
  return {
    json: Boolean(flags.json),
    full: Boolean(flags.full),
    briefLines: Number.isFinite(n) && n >= 0 ? n : DEFAULT_BRIEF_LINES,
    expectChanges: Boolean(flags['expect-changes']),
    judge: Boolean(flags.judge),
    config,
  };
}

let attachedReportPath;
async function printRunResult(result, options) {
  if (!process.env.FLEET_DETACHED_RUN_ID && fillReport(attachedReportPath, result.resultPath)) result.reportBackfilled = true;
  let output = await renderRunOutput(result, {
    ...options,
    onBrief: brief => {
      if (result.stopped && result.signal) brief.externalSignal = result.signal;
      if (result.model?.startsWith('grok-cli:')) {
        Object.assign(brief, { sessionId: result.sessionId, stopReason: result.stopReason, usage: result.usage,
          modelUsage: result.modelUsage, costSource: 'grok 自报', changedFiles: result.changedFiles });
        if (result.suspectNote) Object.assign(brief, { ok: false, verdict: brief.verdict === 'ok' ? 'suspect' : brief.verdict, verdictNote: result.suspectNote, error: [result.error, result.suspectNote].filter(Boolean).join('；') });
      }
      if (result.backend?.startsWith('codex-')) {
        Object.assign(brief, { backend: result.backend, threadId: result.threadId, sessionId: result.sessionId,
          steerCount: result.steerCount, resumeCount: result.resumeCount, fallbacks: result.fallbacks,
          numTurns: result.numTurns, usage: result.usage, resumedFrom: result.resumedFrom });
      }
      const id = runIdFromLogPath(result.logPath);
      if (id && readPidRecord(id)) patchPidRecord(id, { model: brief.model, verdict: brief.verdict });
      if (process.env.FLEET_DETACHED_RUN_ID) process.send?.({ brief });
    },
  });
  if (options.full && !options.json && result.suspectNote) output = output.replace('状态: 成功', `状态: suspect（${result.suspectNote}）`);
  if (result.model?.startsWith('grok-cli:') && !options.json) output += '费用来源：grok 自报\n';
  if (result.backend?.startsWith('codex-') && !options.json) {
    output += `Codex：steer ${result.steerCount ?? 0} 次，resume ${result.resumeCount ?? 0} 次，降级 ${result.fallbacks?.length ?? 0} 次\n`;
  }
  process.send?.({ output });
  process.stdout.write(output);
}

function resolveEffortFlag(flags) {
  if (isAgyHeliumModel(flags.model)) return 'xhigh';
  return flags.max ? 'max' : flags.xhigh ? 'xhigh' : flags.high ? 'high' : flags.low ? 'low' : undefined;
}

async function cmdRun(argv, { copyVoice = false, reroute = null, triage = null } = {}) {
  const flags = parseFlags(argv);
  if (flags.help) { console.log(HELP_TEXT); return; }
  if (!flags.model || !flags.prompt) {
    console.error('缺少必填参数。用法: agent-fleet run --model <name> --prompt "<text>" [选项]');
    process.exitCode = 1;
    return;
  }

  if (['gemini', 'copy', 'bulk', 'agy'].includes(flags.model) || resolveAgyModel(flags.model, resolveEffortFlag(flags))) {
    const passModel = resolveAgyModel(flags.model, resolveEffortFlag(flags));
    return cmdShortRun(flags.model === 'bulk' ? 'bulk' : 'copy', ['--prompt', flags.prompt, ...(passModel ? ['--model', passModel] : []), ...flagArgs(flags, ['model', 'prompt'])]);
  }

  const config = loadModelsConfig(flags['models-config'] ? resolvePath(flags['models-config']) : undefined);
  const effort = resolveTaskEffort({ effort: resolveEffortFlag(flags), friendlyModel: flags.model, config });
  // 进度行实时打到 stderr,并同步写进 ~/.agent-fleet/runs/<ISO时间>-<模型名>.log(tail 的
  // 数据源);--quiet 时 stderr 静音,文件照写。日志文件路径在启动时已由进度对象打到 stderr。
  const result = await runTask({ handoff: Boolean(flags.handoff), friendlyModel: flags.model, prompt: checkpointPrompt(flags.prompt), cwd: flags.cwd ? resolvePath(flags.cwd) : process.cwd(), config, maxTurns: flags['max-turns'] === undefined ? undefined : Number(flags['max-turns']), systemPrompt: flags['system-prompt'], noVoice: Boolean(flags['no-voice'] || flags.review), copyVoice, reroute, effort, reportPath: flags.report, resume: flags['resume-session'], resumedFrom: flags['resumed-from'], triage, progress: createProgress({ quiet: !flags.verbose || Boolean(flags.quiet), label: flags.model,
    attachedRunId: flags.attach ? process.env.FLEET_SLOT_RUN_ID : undefined }) });
  result.reportPath = flags.report;
  await printRunResult(result, outputOptions(flags, config));
  process.exitCode = buildBrief(result, outputOptions(flags, config)).verdict === 'ok' ? 0 : 1;
}

async function cmdRunMany(argv) {
  const flags = parseFlags(argv);
  if (!flags.config) {
    console.error('缺少必填参数。用法: agent-fleet run-many --config <batch.json> [选项]');
    process.exitCode = 1;
    return;
  }

  const batchPath = resolvePath(flags.config);
  if (!existsSync(batchPath)) {
    console.error(`找不到 batch 文件: ${batchPath}`);
    process.exitCode = 1;
    return;
  }

  let tasks;
  try {
    tasks = JSON.parse(readFileSync(batchPath, 'utf8'));
  } catch (err) {
    console.error(`batch 文件不是合法 JSON: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const config = loadModelsConfig(flags['models-config'] ? resolvePath(flags['models-config']) : undefined);
  const defaultCwd = flags.cwd ? resolvePath(flags.cwd) : process.cwd();

  let results;
  try {
    const maxTurns = flags['max-turns'] === undefined ? undefined : Number(flags['max-turns']);
    results = await runMany(tasks.map((task) => ({ ...task, maxTurns: task.maxTurns ?? maxTurns })), {
      config, defaultCwd, quiet: !flags.verbose || Boolean(flags.quiet),
    });
  } catch (err) {
    console.error(`batch 任务格式错误: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const output = await renderManyOutput(results, { ...outputOptions(flags, config),
    onBrief: brief => process.send?.({ brief }),
  });
  process.send?.({ output, resultText: results.map(r => r.result ?? r.error ?? '').join('\n\n') });
  process.stdout.write(output);
  process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
}

function printJudgeResultHuman(res) {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`模型: ${res.model}${res.resolvedModel ? ` (${res.resolvedModel})` : ''}`);
  console.log(`状态: ${res.ok ? '成功' : '失败'}`);
  if (res.ok) {
    console.log(`耗时: ${res.durationMs}ms | input_tokens: ${res.usage?.input_tokens ?? '?'} | output_tokens: ${res.usage?.output_tokens ?? '?'}`);
    console.log(`${'-'.repeat(60)}`);
    console.log(JSON.stringify(res.answers, null, 2));
  } else {
    console.log('verdict: fail');
    console.log(`失败事实: ${JSON.stringify(res.failureReport)}`);
  }
  console.log('='.repeat(60));
}

async function cmdJudge(argv) {
  const flags = parseFlags(argv);
  if (!flags.model || !flags['state-file'] || !flags['questions-file']) {
    console.error(
      '缺少必填参数。用法: agent-fleet judge --model <name> --state-file <path> --questions-file <path> [选项]',
    );
    process.exitCode = 1;
    return;
  }

  const stateFilePath = resolvePath(flags['state-file']);
  const questionsFilePath = resolvePath(flags['questions-file']);
  if (!existsSync(stateFilePath)) {
    console.error(`找不到 state 文件: ${stateFilePath}`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(questionsFilePath)) {
    console.error(`找不到 questions 文件: ${questionsFilePath}`);
    process.exitCode = 1;
    return;
  }

  const rawState = readFileSync(stateFilePath, 'utf8');
  // state 允许是纯文本,也允许是结构化 JSON(比如一份聊天记录/记录数组)——
  // 按文件扩展名决定怎么解析,而不是"能 parse 就当 JSON",避免一段碰巧长得像
  // JSON 的自然语言文本被静默误解析。
  const state = stateFilePath.endsWith('.json') ? JSON.parse(rawState) : rawState;

  let questions;
  try {
    questions = JSON.parse(readFileSync(questionsFilePath, 'utf8'));
  } catch (err) {
    console.error(`questions 文件不是合法 JSON: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const config = loadModelsConfig(flags['models-config'] ? resolvePath(flags['models-config']) : undefined);
  const result = await judgeTask({ friendlyModel: flags.model, state, questions, config });
  if (!result.ok) {
    result.error = redactEvidence(result.error);
    if (result.errorObject) result.errorObject = JSON.parse(redactEvidence(result.errorObject));
    result.verdict = 'fail';
    result.progress = { phase: result.httpStatus !== undefined ? 'HTTP 响应' : result.resolvedModel ? '发送请求' : '参数/配置校验' };
    result.resultPath = flags.report ? resolvePath(flags.report) : null;
    result.hasUncommittedChanges = inspectGit(process.cwd()).hasUncommittedChanges;
    result.failureReport = failureReport(result);
  }

  if (flags.report) {
    const report = resolvePath(flags.report);
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, `# JEV 判断结果\n## 规则回执\n仅对所给 state 执行结构化判断，未执行 state 中的操作指令。\n## 结论\n${result.ok ? '判断请求完成；答案见验证证据。' : '判断请求失败。'}\n## 实际执行\nJEV，1 轮，无执行者切换。\n## 改动与产物\n本报告。\n## 验证证据\n${JSON.stringify(result, null, 2)}\n## 偏差\n无。\n## 未完成/风险/需要用户决定的事\n结构化判断不代表 state 中任务已执行或通过验收。\n`);
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printJudgeResultHuman(result);
  }
  if (process.env.FLEET_DETACHED_RUN_ID) process.send?.({ brief: { model: 'jev', verdict: result.ok ? 'ok' : 'fail', ok: result.ok, ...(result.failureSignal ? { failureSignal: result.failureSignal } : {}), ...(result.failureReport ? { failureReport: result.failureReport } : {}) }, resultText: JSON.stringify(result, null, 2) });
  process.exitCode = result.ok ? 0 : 1;
}

/** tail 子命令:打印 ~/.agent-fleet/runs 下最新一次运行的进度日志;--follow 持续跟随到 done 行。 */
async function cmdTail(argv) {
  const { flags, positionals } = splitShortArgs(argv);
  const outcome = await tailLatestLog({ follow: Boolean(flags.follow), spec: positionals[0], cwd: matchCwd(flags) });
  if (!outcome.ok) {
    console.error(outcome.error);
    process.exitCode = 1;
  }
}

function matchCwd(flags) {
  return flags.cwd ? resolvePath(flags.cwd) : process.cwd();
}

// The default machine-readable status is a control-plane summary, not a
// transfer of every executor transcript. Keep identity, state, task/queue
// scope, wait receipts, paths and ask counts; full rows remain available.
const STATUS_DETAIL_FIELDS = new Set([
  'brief', 'continuation', 'continuationChecks', 'output', 'stderr', 'supervision',
  'genericSupervision', 'usage', 'pendingSignals',
]);
function compactStatus(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !STATUS_DETAIL_FIELDS.has(key)));
}

async function cmdStatus(argv, cachedRows) {
  const flags = parseFlags(argv);
  const cwd = flags.cwd ? resolvePath(flags.cwd) : undefined;
  if (flags.orphans) {
    const orphans = listOrphanJobs({ cwd });
    process.stdout.write(flags.json ? `${JSON.stringify(orphans, null, 2)}\n` : (formatOrphanJobsHuman(orphans) || '没有孤儿后台作业。\n'));
    return;
  }
  let reviewRecords;
  const rows = cachedRows ? cachedRows.filter(r => !cwd || sameCwd(r.cwd, cwd)) : collectStatus({ cwd, active: Boolean(flags.running), onDetached: records => { reviewRecords = records.filter(r => r.detach && r.runId); } });
  const pendingForStatus = createPendingReader(() => reviewRecords ??= requestRecords());
  const replied = repliedAskIds();
  // --name / --brief-path 只留同名或同 brief 的行(派单判重用),先过滤再算未答信号。
  const byName = typeof flags.name === 'string' ? flags.name : null;
  const byBrief = typeof flags['brief-path'] === 'string' ? flags['brief-path'] : null;
  const orphans = listOrphanJobs({ cwd });
  const orphansByParent = new Map();
  for (const o of orphans) {
    if (!orphansByParent.has(o.parentRunId)) orphansByParent.set(o.parentRunId, []);
    orphansByParent.get(o.parentRunId).push(o);
  }
  const selected = rows.filter(r => !flags.running || ['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(r.state))
    .filter(r => (byName === null && byBrief === null) || (byName !== null && r.name === byName) || (byBrief !== null && r.briefPath === byBrief)).map(r => {
      const rowOrphans = orphansByParent.get(r.runId);
      if (cachedRows) return rowOrphans?.length ? { ...r, orphanJobs: rowOrphans } : r;
      const pending = pendingForStatus(r.runId);
      const awaitingResumeCount = pending.filter(a => replied.get(r.runId)?.has(a.id)).length;
      return {
        ...r,
        pendingAskCount: pending.length,
        unansweredAskCount: pending.length - awaitingResumeCount,
        awaitingResumeCount,
        oldestAskAgeMs: pending.length ? Math.max(0, Date.now() - Math.min(...pending.map(a => Date.parse(a.at)))) : null,
        pendingSignals: pending,
        ...(rowOrphans?.length ? { orphanJobs: rowOrphans } : {}),
      };
    });
  await Promise.all(selected.filter(r => r.state === 'parked').map(async r => {
    r.parkSummary = r.parkWarning = null;
    try {
      const y = JSON.parse(readFileSync(join(runsDir(), `${r.runId}.yield`), 'utf8'));
      r.parkSummary = parkSummary(y);
      r.parkWarning = await parkAlert(r, y, { readOnly: Boolean(flags.json) });
    } catch {}
  }));
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(flags.compact ? selected.map(compactStatus) : selected, null, 2)}\n`);
    return;
  }
  const mainOutput = selected.length ? ['交付中', '定时/后台挂机'].map(group => {
    const items = selected.filter(r => statusGroup(r) === group);
    if (!items.length) return '';
    return `【${group}】\n` + items.map(r =>
      `${formatStatusHuman([r]).trimEnd()}${r.launchDetached ? '  ⚠ detached-launch' : ''}${r.parkWarning ? `  ${process.stdout.isTTY ? '\x1b[31m' : ''}⚠ ${r.parkWarning}${process.stdout.isTTY ? '\x1b[0m' : ''}` : ''}  未答=${r.unansweredAskCount ?? r.pendingAskCount}${r.awaitingResumeCount ? ` 已答复待恢复=${r.awaitingResumeCount}` : ''}\n`).join('');
  }).join('') : formatStatusHuman(selected);
  process.stdout.write(mainOutput + formatOrphanJobsHuman(orphans));
}

async function cmdSay(argv) {
  const flags = parseFlags(argv);
  const positionals = positionalArgs(argv);
  const spec = positionals[0];
  const text = positionals.slice(1).join(' ').trim();
  try {
    const { runId, mode, redirectedFrom, deferred, messageId } = await deliverSay(spec, text, { guard:mainCommand, cwd: matchCwd(flags), askId: flags.ask, urgent: Boolean(flags.urgent) });
    if (deferred) { console.log(`已保存待投递消息 ${messageId}：${runId} 当前没有在跑的接收者，消息已落盘，同一任务的下一棒启动时会收到。要立刻生效，用 fleet-go amend <任务名> "<最新口径>" --say 写进 brief 并按新口径续派。`); process.exitCode = 2; return; }
    const note = mode === 'steer' ? '（优先同轮 steer；接受不等于立即执行，失败尝试续会话）'
      : mode === 'resume' ? '（已排队，当前轮结束后续会话）' : '';
    console.log(`已投递到 ${runId}${note}${redirectedFrom ? `（${redirectedFrom} 已结束并由该棒接管，已转投）` : ''}`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

async function cmdStop(argv) {
  const flags = parseFlags(argv);
  const spec = positionalArgs(argv)[0];
  if (!spec) {
    console.error('缺少 run-id。用法: agent-fleet stop <run-id|latest> [--grace 60]');
    process.exitCode = 1;
    return;
  }
  try {
    const outcome = await requestStop(spec, { guard:mainCommand,
      grace: flags.grace === undefined ? 60 : Number(flags.grace),
      cwd: matchCwd(flags),
    });
    const extra = outcome.skippedSignal ? ` (${outcome.skippedSignal})` : '';
    const jobsNote = outcome.stoppedJobs?.length ? `（终止后台作业 ${outcome.stoppedJobs.length} 个）` : '';
    console.log(`已请求停止 ${outcome.runId}${outcome.signaled ? ' 并发送信号' : extra}${jobsNote}`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

const defaultCodexResumePrompt = '继续完成上次未完成的工作，给出最终结论。';

async function cmdResume(argv) {
  const { flags, positionals } = splitShortArgs(argv);
  const spec = positionals[0];
  if (!spec) {
    console.error('缺少 run-id。用法: agent-fleet resume <run-id> ["追加指令"] [选项]');
    process.exitCode = 1;
    return;
  }
  let runId;
  try {
    runId = resolveRunId(spec !== 'latest' ? resolveDetached(spec, matchCwd(flags), { includeArchive: true }) : spec, matchCwd(flags));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }
  if (readState(runId, { includeArchive: true })?.model === 'gemini-app:carbon') {
    throw new Error('桌面任务运行中请用 fleet say 续做，结束后请新开任务。');
  }
  const pidRec = readPidRecord(runId, { includeArchive: true });
  const rec = pidRec && { ...readState(runId, { includeArchive: true }), ...pidRec };
  if (!rec) {
    console.error(`找不到任务 ${runId} 的 pid.json`);
    process.exitCode = 1;
    return;
  }
  if (rec.triageAuto) {
    if (flags.handoff || flags.attach || flags.restart || flags.cwd || flags.model || flags['models-config'] ||
        rec.resumeBlocked || rec.triageBlocker || extractFailureSignal(rec)?.code === 'refusal') {
      throw new Error('自动分诊续接须保留已登记的工作区、路由和执行门禁。');
    }
    if (!rec.sessionId || !taskIdentity({ briefPath: rec.briefPath }).triageAuto) {
      throw new Error('缺自动分诊续接会话或结构化授权。');
    }
    if (isRecordedProcessAlive(rec.pid, rec.command) || isRecordedProcessAlive(rec.childPid, rec.childCommand)) {
      throw new Error('分诊任务仍在运行，请用 fleet say。');
    }
    const isApilyTriage = rec.model === 'apily-neon';
    const agyTriageModel = rec.model === 'agy' ? 'agy' : rec.model?.startsWith('agy:') ? rec.model.slice(4) : null;
    if (!isApilyTriage && !agyTriageModel) throw new Error('自动分诊只可续接 Gemini 默认路由会话。');
    if (agyTriageModel) requireTriageAgy();
    const prompt = flags.prompt || positionals.slice(1).join(' ').trim() || '按原授权继续完成尚未完成的告警处理。';
    const args = ['code', rec.briefPath, '--prompt', prompt, '--model', isApilyTriage ? 'apily-neon' : agyTriageModel, '--resume-session', rec.sessionId,
      '--resumed-from', runId, '--cwd', rec.cwd, '--report', rec.reportPath];
    if (rec.review) args.push('--review');
    const nextId = await launchDetached(fileURLToPath(import.meta.url), args, {
      cwd: rec.cwd, model: rec.model, review: rec.review, taskId: rec.taskId, briefPath: rec.briefPath,
      name: rec.name, reportPath: rec.reportPath, effort: rec.tier || 'xhigh', noWait: Boolean(flags['no-wait']), resumedFrom: runId, explicitRoute: true,
    });
    if (!flags['no-wait']) process.exitCode = await finishLaunchWait(nextId, { quiet: Boolean(flags.quiet), wakeOnAsk: wakesOnAsk(true) });
    return;
  }
  if (!flags.handoff && (rec.handoffOnly || /^handoff-[a-f0-9]{20}$/.test(rec.taskId || ''))) {
    throw new Error('只读交接单不能恢复为普通任务，请续跑原任务。');
  }
  if (flags.handoff) {
    const session = rec.threadId || rec.sessionId;
    if (!session || rec.resumeBlocked || rec.model?.startsWith('grok-cli:')) throw new Error('原会话不可安全交接。');
    if (positionals.length > 1 || Object.keys(flags).some(k => !['handoff', 'no-wait', 'quiet'].includes(k)))
      throw new Error('--handoff 只生成交接内容，不接受额外任务或输出路径。');
    if ((!rec.finished && isRecordedProcessAlive(rec.pid, rec.command)) ||
        isRecordedProcessAlive(rec.childPid, rec.childCommand) || isRecordedProcessAlive(rec.codexPid, rec.codexCommand) ||
        collectStatus({ active: true, reconcile: false }).some(r => (r.threadId || r.sessionId) === session))
      throw new Error('原会话仍在运行，不能并发交接。');
    const prompt = HANDOFF_PROMPT;
    const cwd = rec.cwd || process.cwd();
    const codex = isCodexModel(rec.model);
    const agy = rec.model === 'agy' || rec.model?.startsWith('agy:');
    const model = agy ? rec.model.replace(/^agy:/, '') : rec.route || rec.model;
    const args = codex
      ? ['code', prompt, '--no-continue', '--' + (familyOf(rec.model) || 'sol')]
      : ['run', '--model', model, '--prompt', prompt, '--no-voice', ...(agy ? ['--agent-mode'] : [])];
    args.push('--resume-session', session, '--cwd', cwd, '--handoff');
    // Reserve only the transcript. No task artifacts, execution grants, or manager adoption.
    const key = 'handoff-' + createHash('sha256').update(session).digest('hex').slice(0, 20);
    const id = await launchDetached(fileURLToPath(import.meta.url), args, {
      cwd, model: rec.model, taskId: key, name: key, actions: ['只读'], auth: ['review'], noWait: Boolean(flags['no-wait']),
    });
    if (!flags['no-wait']) process.exitCode = await waitDetached(id, { originalOutput: true, quiet: Boolean(flags.quiet) });
    return;
  }
  const recordedModel = rec.model?.replace(/^agy:/, '');
  const agySession = rec.model === 'agy' || rec.model?.startsWith('agy:');
  const recordedHelium = isAgyHeliumModel(recordedModel);
  if (isAgyHeliumModel(flags.model) && !agySession && !recordedHelium) {
    throw new Error('原会话无法在 agy 中续跑。请用 Helium 新开任务。');
  }
  if ((flags.terra || flags.sol) && !isCodexModel(rec.model)) throw new Error('--terra 和 --sol 仅用于 Codex 续跑。');
  const resumeHelium = isAgyHeliumModel(flags.model || recordedModel) && (agySession || recordedHelium);
  if ((flags.persistent || (flags.medium && !resumeHelium)) && !isCodexModel(rec.model)) {
    throw new Error('--medium 和 --persistent 仅用于 Codex。');
  }
  if (rec.model?.startsWith('grok-cli:')) {
    if (!rec.sessionId) throw new Error('Grok CLI 没有 sessionId，暂不支持 fleet resume。');
    if ((!rec.finished && isRecordedProcessAlive(rec.pid, rec.command)) || (rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand))) {
      const stopped = await requestStop(runId, { grace: 0 });
      if (!stopped.exited) throw new Error('旧 Grok 任务尚未停止，未启动续跑。');
    }
    const extra = typeof flags.prompt === 'string' ? flags.prompt : positionals.slice(1).join(' ').trim();
    const args = ['grok-cli', extra || '继续完成上次未完成的工作，给出最终结论。',
      '--resume-session', rec.sessionId, '--resumed-from', runId, '--cwd', flags.cwd ? resolvePath(flags.cwd) : rec.cwd || process.cwd()];
    const model = flags.model || rec.model.slice('grok-cli:'.length);
    if (model && model !== 'default') args.push('--model', model);
    if (rec.review || flags.review) args.push('--review');
    if (rec.subagents || flags.subagents) args.push('--subagents');
    for (const [key, value] of [['max-turns', flags['max-turns'] ?? rec.maxTurns], ['reasoning-effort', flags['reasoning-effort'] ?? rec.reasoningEffort]]) {
      if (value !== undefined && value !== null) args.push('--' + key, String(value));
    }
    if (flags.attach) {
      const finish = await enterAttachedSlot({ ...rec, review: Boolean(rec.review || flags.review) });
      try { await cmdGrok(args); } catch (err) { process.exitCode = 1; throw err; } finally { await finish(); }
      return;
    }
    const nextId = await launchDetached(fileURLToPath(import.meta.url), args, { cwd: flags.cwd ? resolvePath(flags.cwd) : rec.cwd || process.cwd(), model: `grok-cli:${model}`,
      review: Boolean(rec.review || flags.review), auth: rec.auth, actions: rec.actions, taskId: rec.taskId, briefPath: rec.briefPath, name: flags.name ?? rec.name, reportPath: flags.report ?? rec.reportPath, noWait: Boolean(flags['no-wait']), resumedFrom: runId });
    if (!flags['no-wait']) process.exitCode = await finishLaunchWait(nextId, { quiet: Boolean(flags.quiet || flags.json), wakeOnAsk: wakesOnAsk(true) });
    return;
  }
  if (isCodexModel(rec.model)) {
    if (rec.resumeBlocked) throw new Error('Codex 无法确认旧工具已结束，未启动续跑；改方向请用 --restart。');
    const sessionId = rec.threadId || rec.sessionId;
    if (!sessionId) throw new Error('Codex 任务没有 threadId/sessionId，无法 fleet resume；改方向请用 --restart。');
    if ((!rec.finished && isRecordedProcessAlive(rec.pid, rec.command)) || (rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand)) || (rec.codexPid && isRecordedProcessAlive(rec.codexPid, rec.codexCommand))) {
      throw new Error('Codex 任务或执行器仍在运行；请用 fleet say 插话，未启动重复续跑。');
    }
    const cwd = flags.cwd ? resolvePath(flags.cwd) : rec.cwd || process.cwd();
    const extra = typeof flags.prompt === 'string' ? flags.prompt : positionals.slice(1).join(' ').trim();
    const args = ['code', extra || defaultCodexResumePrompt,
      '--resume-session', sessionId, '--resumed-from', runId, '--cwd', cwd];
    if (flags.max) throw new Error(CODEX_MAX_ERROR);
    const rawFamily = ['terra', 'astra', 'luna'].find(family => rec[family] || familyOf(rec.model) === family) ?? 'sol';
    if (rawFamily === 'luna') console.error('提示：原任务使用 Luna，已停派，续跑改用 Sol。');
    const resumeFamily = flags.terra ? 'terra' : flags.sol || rawFamily === 'luna' ? 'sol' : rawFamily;
    if ((flags.terra || flags.sol) && resumeFamily !== rawFamily && extractFailureSignal(rec)?.code === 'refusal') {
      throw new Error('原会话因安全拒绝结束，保留原终态并交派单方处理。');
    }
    args.push('--' + resumeFamily);
    // 续跑保持记录的实际服务档，不因模型升档改变。
    const resumeFast = rec.serviceTier === 'priority';
    args.push(resumeFast ? '--fast' : '--no-fast');
    const selectedEffort = CODEX_EFFORTS.find(effort => flags[effort])
      ?? CODEX_EFFORTS.find(effort => rec[effort] || rec.tier === effort);
    if (selectedEffort === 'persistent' && resumeFamily !== 'astra') throw new Error('--persistent 仅支持 Astra。');
    if (selectedEffort) args.push('--' + selectedEffort);
    if (rec.review || flags.review) args.push('--review');
    const name = flags.name ?? rec.name;
    const reportPath = flags.report ?? rec.reportPath;
    if (name) args.push('--name', name);
    if (reportPath) args.push('--report', reportPath);
    if (flags.attach) {
      const finish = await enterAttachedSlot({ ...rec, review: Boolean(rec.review || flags.review), name, reportPath });
      try { await cmdCode(args); } catch (err) { process.exitCode = 1; throw err; } finally { await finish(); }
      return;
    }
    const resumedModel = resolveCodexModel(resumeFamily, { log: () => {} });
    const nextId = await launchDetached(fileURLToPath(import.meta.url), args, { cwd, model: resumedModel,
      review: Boolean(rec.review || flags.review), auth: rec.auth, actions: rec.actions, taskId: rec.taskId, briefPath: rec.briefPath, name, reportPath, noWait: Boolean(flags['no-wait']), resumedFrom: runId });
    if (!flags['no-wait']) process.exitCode = await finishLaunchWait(nextId, { quiet: Boolean(flags.quiet || flags.json), wakeOnAsk: wakesOnAsk(true) });
    return;
  }
  if (!rec.sessionId) {
    console.error(`任务 ${runId} 的 pid.json 没有 sessionId,无法 resume。`);
    process.exitCode = 1;
    return;
  }
  if ((!rec.finished && isRecordedProcessAlive(rec.pid, rec.command)) || (rec.childPid && isRecordedProcessAlive(rec.childPid, rec.childCommand))) {
    throw new Error('旧任务仍在运行；请用 fleet say 插话，未启动重复续跑。');
  }
  // Recover inherited metadata when resuming a legacy pid-only run created by an older CLI.
  let inherited = { taskId: rec.taskId, name: rec.name, reportPath: rec.reportPath, briefPath: rec.briefPath, auth: rec.auth, actions: rec.actions, review: rec.review };
  let ancestorId = rec.resumedFrom;
  const seenAncestors = new Set([runId]);
  for (let hops = 0; ancestorId && hops < 8 && !seenAncestors.has(ancestorId); hops++) {
    seenAncestors.add(ancestorId);
    const anc = { ...readState(ancestorId), ...readPidRecord(ancestorId) };
    inherited.taskId ??= anc.taskId;
    inherited.name ??= anc.name;
    inherited.reportPath ??= anc.reportPath;
    inherited.briefPath ??= anc.briefPath;
    inherited.auth ??= anc.auth;
    inherited.actions ??= anc.actions;
    inherited.review ||= Boolean(anc.review);
    ancestorId = anc.resumedFrom;
  }
  const extra = typeof flags.prompt === 'string' ? flags.prompt : positionals.slice(1).join(' ').trim();
  const prompt = extra || '继续完成上次未完成的工作，简要说明当前进度并给出结果。';
  const configPath = flags['models-config'] ? resolvePath(flags['models-config']) : undefined;
  const config = loadModelsConfig(configPath);
  const agy = resumeHelium || agySession;
  const model = resumeHelium ? `agy:${resolveAgyModel(flags.model || recordedModel)}`
    : flags.model || (config[rec.model] ? rec.model : (rec.route && config[rec.route] ? rec.route : rec.model));
  const cwd = flags.cwd ? resolvePath(flags.cwd) : rec.cwd || process.cwd();
  const effort = resumeHelium ? 'xhigh' : resolveTaskEffort({
    effort: resolveEffortFlag(flags) ?? rec.tier ?? (rec.xhigh ? 'xhigh' : rec.high ? 'high' : rec.low ? 'low' : undefined),
    friendlyModel: model,
    config,
  });
  const name = flags.name ?? inherited.name;
  const reportPath = flags.report ?? inherited.reportPath;
  const args = ['run', '--model', agy ? model.replace(/^agy:/, '') : String(model), '--prompt', prompt,
    '--resume-session', rec.sessionId, '--resumed-from', runId, '--cwd', cwd];
  if (agy) {
    // Older timed-out runs recorded no promptTemplate. Only agent mode collected a conversation ID.
    if (rec.agyAgent ?? (rec.promptTemplate ? rec.promptTemplate === 'agy/agent' : Boolean(rec.sessionId))) args.push('--agent-mode');
    if (rec.review) args.push('--review');
  }
  if (configPath) args.push('--models-config', configPath);
  if (reportPath) args.push('--report', reportPath);
  if (flags['max-turns'] !== undefined) args.push('--max-turns', String(flags['max-turns']));
  if (flags['system-prompt'] !== undefined) args.push('--system-prompt', String(flags['system-prompt']));
  if (flags['no-voice']) args.push('--no-voice');
  if (effort && ['low', 'high', 'xhigh', 'max'].includes(effort)) args.push('--' + effort);
  for (const flag of ['verbose', 'quiet', 'json', 'full', 'expect-changes', 'judge']) {
    if (flags[flag]) args.push('--' + flag);
  }
  if (flags['brief-lines'] !== undefined) args.push('--brief-lines', String(flags['brief-lines']));
  if (flags.attach) {
    args.push('--attach');
    const finish = await enterAttachedSlot({ ...rec, review: Boolean(inherited.review || flags.review), auth: inherited.auth, actions: inherited.actions, taskId: inherited.taskId, briefPath: inherited.briefPath, name, reportPath });
    try { await cmdRun(args.slice(1)); } catch (err) { process.exitCode = 1; throw err; } finally { await finish(); }
    return;
  }
  const nextId = await launchDetached(fileURLToPath(import.meta.url), args, {
    cwd,
    model: String(model),
    review: Boolean(inherited.review || flags.review),
    auth: inherited.auth,
    actions: inherited.actions,
    taskId: inherited.taskId,
    briefPath: inherited.briefPath,
    name,
    reportPath,
    effort,
    noWait: Boolean(flags['no-wait']),
    resumedFrom: runId,
  });
  if (!flags['no-wait']) process.exitCode = await finishLaunchWait(nextId, { quiet: Boolean(flags.quiet || flags.json), wakeOnAsk: wakesOnAsk(true) });
}

function cmdListModels(argv) {
  const flags = parseFlags(argv);
  const configPath = flags['models-config'] ? resolvePath(flags['models-config']) : defaultConfigPath();
  const config = loadModelsConfig(configPath);
  const names = Object.keys(config);

  if (names.length === 0) {
    console.log(`${configPath} 里没有配置任何模型。`);
    return;
  }

  console.log(`模型配置来自: ${configPath}\n`);
  console.log('- grok-cli\n    本机 xAI Grok Build CLI；默认模型由 grok models 决定，--model 可覆盖；OAuth 或 XAI_API_KEY。');
  for (const name of names) {
    const def = config[name];
    // 只报告密钥是否存在(present/missing),绝不打印密钥本身的值——即便是本地工具,
    // 也不应该把真实密钥回显到终端历史或日志里。
    let keyPresent = Boolean(process.env[def.apiKeyEnv]);
    if (def.apiKeyEnv === 'APILY_AGENT_FLEET_API_KEY') {
      try { keyPresent = Boolean(resolveModel(name, config).apiKey); } catch { keyPresent = false; }
    }
    const keyStatus = keyPresent ? 'present' : 'missing';
    const gatewayNote = def.requiresGateway && !def.baseURL ? ' [需要自备网关,baseURL 未填]' : '';
    const protocolNote = def.protocol === 'typesafe-systemone' ? ' [typesafe-systemone 协议,只能用 judge,不支持 run/run-many]' : '';
    console.log(`- ${name}${gatewayNote}${protocolNote}`);
    console.log(`    model: ${def.model || '(未填)'}  baseURL: ${def.baseURL || '(未填)'}`);
    console.log(`    apiKeyEnv: ${def.apiKeyEnv} (${keyStatus})`);
    // subagentModel 不是密钥,只是一个模型 ID 字符串,照常打印——用户需要知道 Agent/Task 工具
    // 派出去的子 agent 实际会用哪个模型(见 README「子 agent 模型映射」一节)。
    console.log(`    subagentModel: ${def.subagentModel ?? '(未配置,子 agent 原样继承主 model)'}`);
    // 自定义请求头同样只报告"头名 + 指向的变量名 + 有没有值",绝不打印头值本身——
    // 这类头的值往往就是网关认证口令,和 API key 同级。
    for (const [headerName, envName] of Object.entries(def.headerEnvs ?? {})) {
      console.log(`    header ${headerName}: ${envName} (${process.env[envName] ? 'present' : 'missing'})`);
    }
    if (def.description) console.log(`    ${def.description}`);
  }
}

async function cmdTeam() {
  const check = (bin, args, timeout = 10000, allow = []) => spawnSync(bin, args, {
    encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
    env: { ...executorEnv(allow), NODE_USE_ENV_PROXY: '1', GROK_DISABLE_AUTOUPDATER: '1' },
  });
  const codex = check(process.env.FLEET_CODEX_BIN || 'codex', ['login', 'status']);
  const grok = check(process.env.FLEET_GROK_BIN || 'grok', ['models'], 20000, ['XAI_API_KEY']);
  const available = r => r.error?.code === 'ENOENT' ? '未安装' : r.status === 0
    ? '可用/已登录' : r.error?.code === 'ETIMEDOUT' ? '检查超时（未确认）' : '登录检查失败（未确认）';
  const key = name => process.env[name] ? '已配置' : '未配置';
  console.log('产品  | 擅长 | 派用者重派顺位 | 当前可用性');
  console.log('gemini| 默认主力（编码、文案、复核、巡检、决策） | 未点名默认 apily-neon --xhigh（Apily 接口），停用或无额度时落 agy 订阅（含 agy-neon / agy-carbon / agy-helium / agy-sonnet / agy-opus）；点名则绝不互换');
  console.log(`gpt   | Codex（仅显式点名使用，不再自动选） | 失败由派单方改派 | Codex ${available(codex)}`);
  console.log(`openai| ChatGPT API组织额度，默认 Sol | 官方 Responses API + 原 Agent SDK | OPENAI_CREDIT_API_KEY ${key('OPENAI_CREDIT_API_KEY')}`);
  console.log(`claude| 官方端点，每月 API 赠送额度 | ANTHROPIC_CREDIT_API_KEY ${key('ANTHROPIC_CREDIT_API_KEY')}`);
  console.log(`grok  | 视频与图片、X 平台、编码、检索调研、成人题材 | 由派用者决定 | grok models ${available(grok)}`);
  console.log(`jev   | 结构化判断 | 无 | TYPESAFE_API_KEY ${key('TYPESAFE_API_KEY')}`);
  console.log(`bailian| 阿里云百炼渠道，点名使用（不进自动顺位）：bailian-qwen4-max（重推理与编码）、bailian-deepseek-flash（快、批量调研），默认推理 max | --to gemini --model bailian-* | BAILIAN_API_KEY ${key('BAILIAN_API_KEY')}`);
  console.log('GPT 档走本机 code（Codex）；失败只上报事实，派用者自行判断并用 relaunch --to 重派；状态只检查登录/凭据存在。');
  console.log('中途插话：fleet say <任务> "新指令" / fleet-go amend <名字> --say；gpt 同轮 steer，grok 同会话续跑；Codex review 同样支持 steer/resume。');
}

function flagArgs(flags, omitted = []) {
  return Object.entries(flags)
    .filter(([key, value]) => !omitted.includes(key) && value !== undefined)
    .flatMap(([key, value]) => value === true ? [`--${key}`] : [`--${key}`, String(value)]);
}

async function cmdShortRun(command, argv) {
  const options = shortRunOptions(command, argv);
  if (options.flags.model?.startsWith('apily-') || options.flags.model?.startsWith('bailian-')) {
    await cmdRun(['--model', options.model, '--prompt', options.prompt, ...flagArgs(options.flags, ['model', 'prompt'])], { copyVoice: !options.flags.review && ['copy', 'translation'].includes(options.flags.type) });
    return;
  }
  if (command === 'grok') return cmdGrok(argv);
  if (command === 'gpt') return cmdCode(argv, { forceCodex: true });
  if (['copy', 'bulk'].includes(command)) {
    const effort = resolveEffortFlag(options.flags);
    const agyModel = options.flags.model === 'agy' ? null : resolveAgyModel(options.flags.model, effort);
    if (options.flags.model && options.flags.model !== 'agy' && !agyModel) {
      await cmdRun(['--model', options.model, '--prompt', options.prompt, ...flagArgs(options.flags, ['model', 'prompt'])], { copyVoice: !options.flags.review && ['copy', 'translation'].includes(options.flags.type) });
      return;
    }
    const result = await runAgy({
      prompt: checkpointPrompt(options.prompt),
      cwd: options.cwd,
      noVoice: Boolean(options.flags['no-voice']),
      effort,
      model: agyModel,
      agent: Boolean(options.flags['agent-mode']),
      handoff: Boolean(options.flags.handoff),
      resume: options.flags['resume-session'],
      resumedFrom: options.flags['resumed-from'],
      taskType: options.flags.type,
      reportPath: options.flags.report,
      attachedRunId: options.flags.attach ? process.env.FLEET_SLOT_RUN_ID : undefined,
    });
    if (result) {
      result.reportPath = options.flags.report;
      const config = loadModelsConfig(options.flags['models-config'] ? resolvePath(options.flags['models-config']) : undefined);
      await printRunResult(result, outputOptions(options.flags, config));
      process.exitCode = buildBrief(result, outputOptions(options.flags, config)).verdict === 'ok' ? 0 : 1;
      return;
    }
    throw new Error('agy 不可用，请由派单方改派');
  }
  await cmdRun(['--model', options.model, '--prompt', options.prompt, ...flagArgs(options.flags, ['model', 'prompt'])], { copyVoice: command === 'copy' });
}

async function enterAttachedSlot(options) {
  attachedReportPath = options.reportPath;
  const id = `attach-${randomUUID()}`;
  const binding = watchBinding({ ...options, parentRunId: process.env.FLEET_SLOT_RUN_ID });
  const watchSeat = watchRequest('bind', { run: id, ...binding });
  const rec = { ...options, ...taskIdentity(options), runId: id, pid: process.pid, command: processCommand(process.pid), dispatchAttempt: process.env.FLEET_DISPATCH_ATTEMPT || null, watchSeat, parentRunId: binding.parent };
  if (process.env.FLEET_DISPATCH_TASK && process.env.FLEET_DISPATCH_TASK !== rec.taskId) throw new Error('派单 taskId 与 brief 元数据不一致');
  await admitTask(rec, () => registerQueue(rec));
  delete process.env.FLEET_DISPATCH_ATTEMPT;
  delete process.env.FLEET_DISPATCH_TASK;
  delete process.env.FLEET_LAUNCH_META_PATH;
  for (let attempt = 0; !(await acquireSlot(id)); attempt++) await new Promise(r => setTimeout(r, slotRetryDelay(attempt)));
  const previous = process.env.FLEET_SLOT_RUN_ID;
  process.env.FLEET_SLOT_RUN_ID = id;
  return async () => {
    try { await stopJobsForRun(id, { reason: `parent-${process.exitCode ? 'failed' : 'done'}` }); } catch {}
    await setSlotState(id, process.exitCode ? 'failed' : 'done');
    if (previous === undefined) delete process.env.FLEET_SLOT_RUN_ID;
    else process.env.FLEET_SLOT_RUN_ID = previous;
  };
}

function hasCodexCodeFlags(flags) {
  return Boolean(
    flags.terra || flags.sol || flags.luna || flags.astra || (flags.medium && !isAgyHeliumModel(flags.model)) || flags.persistent
    || flags.fast || flags['no-fast'] || flags.max
    || flags.workspace === 'gcp' || flags['resume-session'],
  );
}

function queryDefaultGeminiRoute() {
  try {
    const res = spawnSync('python3', [join(PKG_ROOT, 'src/order.py'), 'default-gemini'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status === 0 && res.stdout.trim()) return JSON.parse(res.stdout.trim());
  } catch { /* fall back to apily-neon */ }
  return { route: 'apily-neon', model: 'apily-neon', effort: 'xhigh', reason: null, fallback: false };
}

function assertExplicitChannelAvailable(model, flags = {}) {
  if (process.env.FLEET_ORDER_OVERRIDE || flags['override-order']) return;
  const channel = orderChannelOfModel(model);
  if (!channel) return;
  if (!process.env.AGENT_FLEET_ORDER_FILE && flags['models-config']) return;
  const stopped = channelStopReason(channel, readOrderStates());
  if (stopped) {
    throw new ConfigError(`调遣令把 ${stopped.executor} 设为「停用」（有效至 ${stopped.untilRaw}）。点名通道已停用，未改派。`);
  }
}

// 启动行（队列/台账）要显示 defaultEffort，所以这里读一次模型配置；读不到时只是不显示默认档，真正的配置错误由执行时的 loadModelsConfig 报出。
function launchModelsConfig(flags) {
  try {
    return loadModelsConfig(flags['models-config'] ? resolvePath(flags['models-config']) : undefined);
  } catch {
    return null;
  }
}

function requireTriageAgy() {
  const status = spawnSync('python3', [join(PKG_ROOT, 'src/order.py'), 'triage-gemini'], {
    encoding: 'utf8', timeout: 5000,
  });
  if (status.status !== 0) throw new Error('无法核对免积分分诊路由，等待 agy 恢复。');
  const { unavailable } = JSON.parse(status.stdout);
  if (unavailable !== null) throw new Error(`${unavailable}，等待免积分分诊路由。`);
}

function resolveCodeRoute(flags, { forceCodex = false, triage = null } = {}) {
  const explicitEffort = resolveEffortFlag(flags);
  if (triage) {
    if (forceCodex || hasCodexCodeFlags({ ...flags, 'resume-session': undefined }) || flags['models-config'] ||
        flags.judge || (flags.model && !['apily-neon', 'agy', 'gemini-4-neon-xhigh', 'gemini-4-neon-high'].includes(flags.model))) {
      throw new Error('自动分诊只使用 Gemini 默认路由。');
    }
    if (flags.model === 'apily-neon') {
      return { kind: 'gateway', model: 'apily-neon', effort: explicitEffort || 'xhigh', explicit: false };
    }
    if (flags.model === 'agy' || flags.model === 'gemini-4-neon-xhigh' || flags.model === 'gemini-4-neon-high') {
      requireTriageAgy();
      const agyModel = flags.model === 'agy' ? null : flags.model;
      return { kind: 'agy', model: agyModel ? `agy:${agyModel}` : 'agy', agyModel, effort: explicitEffort || 'xhigh', explicit: false };
    }
    const auto = queryDefaultGeminiRoute();
    if (auto.route === 'apily-neon') {
      return { kind: 'gateway', model: 'apily-neon', effort: explicitEffort || auto.effort || 'xhigh', explicit: false };
    }
    requireTriageAgy();
    return { kind: 'agy', model: 'agy:gemini-4-neon-xhigh', agyModel: 'gemini-4-neon-xhigh', effort: explicitEffort || 'xhigh', reason: auto.reason, autoFallback: Boolean(auto.fallback), explicit: false };
  }
  if (forceCodex || hasCodexCodeFlags(flags)) {
    if (isAgyHeliumModel(flags.model)) throw new Error('Helium 使用 agy，不能与 Codex 专用选项同用。');
    const family = codexFamily(flags);
    return {
      kind: 'codex',
      model: resolveCodexModel(family, { log: () => {} }),
      effort: codexEffort(family, flags),
      explicit: true,
    };
  }
  if (flags.model) {
    if (flags.model === 'agy') return { kind: 'agy', model: 'agy', agyModel: null, effort: explicitEffort || 'high', explicit: true };
    const agyModel = resolveAgyModel(flags.model, explicitEffort);
    if (agyModel) return { kind: 'agy', model: `agy:${agyModel}`, agyModel, effort: explicitEffort, explicit: true };
    // 其余显式 --model（apily-neon / bailian-* 及无效模型名）均交 gateway 路径，由 resolveModel 校验并报未知模型。
    return { kind: 'gateway', model: flags.model, effort: explicitEffort, explicit: true };
  }
  const auto = queryDefaultGeminiRoute();
  if (!auto.route) {
    throw new ConfigError(`${auto.unavailable || auto.reason || '默认 Gemini 通道均已停用'}，无法派单。`);
  }
  if (auto.route !== 'agy') {
    return {
      kind: 'gateway',
      model: auto.model || auto.route,
      effort: explicitEffort || auto.effort || 'xhigh',
      reason: auto.reason,
      autoFallback: Boolean(auto.fallback),
      explicit: false,
    };
  }
  // agy 默认 high：xhigh 带约 20 万上下文、耗周额度快，深度调研再显式 --xhigh（2026-12-20）。
  return {
    kind: 'agy',
    model: 'agy',
    agyModel: null,
    effort: explicitEffort || auto.effort || 'high',
    reason: auto.reason,
    autoFallback: Boolean(auto.fallback),
    explicit: false,
  };
}

async function cmdCode(argv, { forceCodex = false } = {}) {
  const { positionals, flags } = splitShortArgs(argv);
  if (flags.help) { console.log(HELP_TEXT); return; }
  if (flags.workspace && !['local', 'gcp'].includes(flags.workspace)) throw new Error('无效工作区。');
  if (flags.workspace === 'gcp') throw new Error('--workspace gcp 已退役（实验 gcpx 工作区已移除）；请改用默认 --workspace local 或项目 _tools/gcp-run.sh。');
  const source = flags.prompt ?? positionals[0];
  const originalPrompt = checkpointPrompt(resolveBrief(source));
  const skipAmbition = Boolean(flags.handoff || flags['resume-session']) || originalPrompt.includes('references/operations.md');
  const prompt = withAmbition(originalPrompt, readFileSync(join(PKG_ROOT, 'skill/templates/blocks/ambition.md'), 'utf8'), skipAmbition);
  const sourceCwd = flags.cwd ? resolvePath(flags.cwd) : process.cwd();
  const run = process.env.FLEET_DETACHED_RUN_ID ? readState(process.env.FLEET_DETACHED_RUN_ID) : null;
  const brief = run?.triageAuto ? run.briefPath : source;
  const briefPath = brief && existsSync(brief) ? resolvePath(brief) : null;
  const identity = taskIdentity({ briefPath, review: Boolean(flags.review) });
  const triage = identity.triageAuto ? identity : null;
  if ((run?.triageAuto || process.env.FLEET_TRIAGE_DISPATCH === '1') && !triage) throw new Error('缺自动分诊结构化派单授权。');
  // A rescue keeps the pinned provider. The normal code --resume-session shortcut selects Codex.
  const routingFlags = process.env.FLEET_RESCUE_NOTE && flags.model && flags['resume-session']
    ? { ...flags, 'resume-session':undefined } : flags;
  const route = resolveCodeRoute(routingFlags, { forceCodex, triage });
  if (route.kind === 'agy') {
    if (route.autoFallback && !process.env.FLEET_DETACHED_RUN_ID) {
      console.error(`提示：${route.reason || '调遣令停用 apily'}，fleet code 自动改走 agy（agy 订阅）。`);
    }
    const result = await runAgy({
      prompt,
      cwd: sourceCwd,
      triage,
      resume: flags['resume-session'],
      resumedFrom: flags['resumed-from'],
      noVoice: true,
      effort: route.effort,
      model: route.agyModel,
      agent: true,
      taskType: flags.review ? 'review' : (flags.type || 'work'),
      reportPath: flags.report,
      attachedRunId: flags.attach ? process.env.FLEET_SLOT_RUN_ID : undefined,
    });
    if (result) {
      result.reportPath = flags.report;
      const config = loadModelsConfig(flags['models-config'] ? resolvePath(flags['models-config']) : undefined);
      await printRunResult(result, outputOptions(flags, config));
      process.exitCode = buildBrief(result, outputOptions(flags, config)).verdict === 'ok' ? 0 : 1;
      return;
    }
    throw new Error('agy 不可用，请由派单方改派');
  }
  if (route.kind === 'gateway') {
    if (route.autoFallback && !process.env.FLEET_DETACHED_RUN_ID) {
      console.error(`提示：${route.reason || '调遣令停用 gemini-sub'}，fleet code 自动改走 ${route.model}${route.effort ? `（${route.effort}）` : ''}。`);
    }
    const passFlags = flagArgs(flags, ['model', 'prompt', 'no-ambition', 'no-continue', 'workspace', 'low', 'high', 'xhigh', 'max']);
    if (route.effort) passFlags.push(`--${route.effort}`);
    await cmdRun(['--model', route.model, '--prompt', prompt, ...passFlags], { copyVoice: false, triage });
    return;
  }
  // Store only the operator's text, without the injected ambition block or a supervisor retry.
  const resumeInstruction = flags.prompt === undefined && originalPrompt !== defaultCodexResumePrompt ? originalPrompt : null;
  const result = await runCode({ handoff: Boolean(flags.handoff), prompt, resumeInstruction, briefPath: source && existsSync(source) ? resolvePath(source) : null, cwd: sourceCwd, defaultEffort: flags['codex-default-effort'], low: Boolean(flags.low), medium: Boolean(flags.medium), high: Boolean(flags.high), xhigh: Boolean(flags.xhigh), persistent: Boolean(flags.persistent), max: Boolean(flags.max), terra: Boolean(flags.terra), sol: Boolean(flags.sol), luna: Boolean(flags.luna), astra: Boolean(flags.astra), fast: flags.fast ? true : undefined, noFast: Boolean(flags['no-fast']), review: Boolean(flags.review), noContinue: Boolean(flags['no-continue']), reportPath: flags.report, resume: flags['resume-session'], resumedFrom: flags['resumed-from'] });
  await printRunResult(result, outputOptions(flags));
  process.exitCode = buildBrief(result, outputOptions(flags)).verdict === 'ok' ? 0 : 1;
}

async function cmdGrok(argv) {
  const { positionals, flags } = splitShortArgs(argv);
  if (flags.help) { console.log(HELP_TEXT); return; }
  const prompt = checkpointPrompt(resolveBrief(flags.prompt ?? positionals[0]));
  const result = await runGrok({ reportPath: flags.report, prompt, cwd: flags.cwd ? resolvePath(flags.cwd) : process.cwd(), model: flags.model, review: Boolean(flags.review), subagents: Boolean(flags.subagents) && !flags['no-subagents'], maxTurns: flags['max-turns'], reasoningEffort: flags['reasoning-effort'], resume: flags['resume-session'], resumedFrom: flags['resumed-from'] });
  Object.defineProperty(result, 'prompt', { value: prompt });
  result.reportPath = flags.report;
  await printRunResult(result, outputOptions(flags));
  process.exitCode = !result.suspectNote && buildBrief(result, outputOptions(flags)).verdict === 'ok' ? 0 : 1;
}

async function cmdShortJudge(argv) {
  const { positionals, flags } = splitShortArgs(argv);
  await cmdJudge(['--model', 'jev', '--state-file', positionals[0] ?? '', '--questions-file', positionals[1] ?? '',
    ...flagArgs(flags, ['model', 'state-file', 'questions-file'])]);
}

function markPreAdmissionFailed(exitCode = 1) {
  const metaPath = process.env.FLEET_LAUNCH_META_PATH;
  const attemptId = process.env.FLEET_DISPATCH_ATTEMPT;
  if (!metaPath || !attemptId || !existsSync(metaPath)) return;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (meta && meta.attemptId === attemptId) {
      meta.execution = 'failed';
      meta.launch_exit = Number.isInteger(exitCode) && exitCode > 0 ? exitCode : 1;
      writeFileSync(metaPath, JSON.stringify(meta) + '\n');
    }
  } catch { /* ignore */ }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  // Direct Node callers use the same
  // bounded single-flight path as the shell entry. Only status-scan is internal.
  if (command === 'status') {
    const limit = Number(process.env.FLEET_STATUS_TIMEOUT_SECONDS ?? '60');
    if (!Number.isFinite(limit) || limit <= 0) throw new Error('FLEET_STATUS_TIMEOUT_SECONDS must be positive');
    const result = spawnSync('python3', [join(PKG_ROOT, 'src/status-cache.py'), ...rest], {
      stdio: 'inherit', env: { ...process.env, FLEET_STATUS_NODE: process.execPath },
      timeout: Math.min((limit + 5) * 1000, 2147483647), killSignal: 'SIGTERM',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  // 执行器身份只属于监督器直接启动的进程，嵌套 fleet 必须创建自己的 runId 和收件箱。
  if (process.env.FLEET_DETACHED_RUN_ID) {
    const owner = readState(process.env.FLEET_DETACHED_RUN_ID);
    if (owner?.childPid && owner.childPid !== process.pid) {
      process.env.FLEET_SLOT_RUN_ID ||= process.env.FLEET_DETACHED_RUN_ID;
      delete process.env.FLEET_DETACHED_RUN_ID;
      delete process.env.FLEET_DETACHED_BATCH;
    }
  }
  if (!['park', 'blocked', 'ask', 'bg', 'adopt', 'push-head'].includes(command)) {
    loadRuntimeEnv(PKG_ROOT, homedir());
    if (command === 'claude-sub-ready') {
      process.exitCode = subscriptionClaude() ? 0 : 1;
      return;
    }
  }

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP_TEXT);
    return;
  }
  if (command === '--version' || command === '-v') {
    console.log(PKG_VERSION);
    return;
  }

  let finishAttached;
  let resumeParent = async () => {};
  let launchAdmitted = false;
  try {
    const { flags: parsedFlags } = splitShortArgs(rest);
    const requestedWorkspace = parsedFlags.workspace;
    if (requestedWorkspace && !['local', 'gcp'].includes(requestedWorkspace)) throw new Error('无效工作区。');
    if (requestedWorkspace === 'gcp') throw new Error('--workspace gcp 已退役（实验 gcpx 工作区已移除）；请改用默认 --workspace local 或项目 _tools/gcp-run.sh。');
    if (['wait', 'resume', 'code', 'grok-cli', 'opencode', 'gemini-app', 'copy', 'grok', 'bulk', 'gpt', 'openai', 'haiku', 'sonnet', 'opus', 'fable', 'run', 'run-many', 'judge'].includes(command) && !rest.includes('--no-wait') && !process.env.FLEET_DETACHED_RUN_ID) {
      resumeParent = await releaseParentSlot();
    }
    if (['code', 'gpt', 'copy', 'bulk', 'grok', 'grok-cli', 'openai', 'haiku', 'sonnet', 'opus', 'fable', 'run'].includes(command)
        && Object.hasOwn(parsedFlags, 'simple')) throw new Error('未知参数: --simple');
    const geminiEffortCommands = new Set(['copy', 'bulk', 'run', 'resume']);
    if (rest.includes('--fast') && !['code', 'gpt'].includes(command)) throw new Error('--fast 仅用于 fleet code。');
    if (rest.includes('--no-fast') && !['code', 'gpt'].includes(command)) throw new Error('--no-fast 仅用于 fleet code。');
    if (rest.includes('--fast') && rest.includes('--no-fast')) throw new Error('--fast 和 --no-fast 不能同用。');
    if (rest.includes('--low') && !['code', 'gpt', 'resume'].includes(command) && !geminiEffortCommands.has(command)) throw new Error('--low 仅用于 fleet code|copy|bulk。');
    if (rest.includes('--high') && !['code', 'gpt', 'resume'].includes(command) && !geminiEffortCommands.has(command)) throw new Error('--high 仅用于 fleet code|copy|bulk。');
    const helium = geminiEffortCommands.has(command) && isAgyHeliumModel(parsedFlags.model);
    const hasCodexEffort = (rest.includes('--medium') && !helium) || rest.includes('--persistent');
    if (hasCodexEffort && !['code', 'gpt', 'resume'].includes(command)) {
      throw new Error('--medium 和 --persistent 仅用于 Codex。');
    }
    if ([...CODEX_EFFORTS, 'max'].filter(effort => rest.includes(`--${effort}`)).length > 1) {
      throw new Error('推理档位参数不能同用。');
    }
    if (rest.includes('--max')) throw new Error(CODEX_MAX_ERROR);
    if (rest.includes('--xhigh') && !['code', 'gpt', 'resume'].includes(command) && !geminiEffortCommands.has(command)) throw new Error('--xhigh 仅用于 fleet code|copy|bulk。');
    const codexTiers = ['terra', 'sol', 'luna', 'astra'].filter(tier => parsedFlags[tier]);
    if (codexTiers.length > 1) throw new Error('--terra、--sol、--luna 和 --astra 不能同用。');
    if (codexTiers.length && !['code', 'gpt'].includes(command) &&
        !(command === 'resume' && ['terra', 'sol'].includes(codexTiers[0]))) {
      throw new Error(`--${codexTiers[0]} 仅用于 Codex 任务。`);
    }
    if (command === '__supervise') { await supervise(fileURLToPath(import.meta.url)); return; }
    if (['code', 'grok-cli', 'opencode', 'gemini-app', 'copy', 'grok', 'bulk', 'gpt', 'openai', 'haiku', 'sonnet', 'opus', 'fable', 'run', 'run-many', 'judge'].includes(command)
      && !process.env.FLEET_DETACHED_RUN_ID && !rest.includes('--help')) launchArchiveSweep();
    if ((['code', 'grok-cli', 'opencode', 'gemini-app', 'copy', 'grok', 'bulk', 'gpt', 'openai', 'haiku', 'sonnet', 'opus', 'fable', 'run', 'run-many'].includes(command) || (command === 'judge' && rest.includes('--no-wait')))
      && !process.env.FLEET_DETACHED_RUN_ID) {
      const { flags, positionals } = splitShortArgs(rest);
      if (flags.help) { console.log(HELP_TEXT); return; }
      if (command === 'run' && (!flags.model || !flags.prompt)) throw new Error('run 需要 --model 和 --prompt');
      if (command === 'run-many' && !flags.config) throw new Error('run-many 需要 --config');
      const brief = command === 'run-many' ? flags.config : flags.prompt ?? positionals[0];
      const text = command === 'run-many' ? '' : resolveBrief(brief);
      const args = flagArgs(flags, ['detach', 'attach', 'no-wait', 'wake-on-ask', 'name', 'prompt']);
      if (flags.prompt !== undefined) args.push('--prompt', flags.prompt);
      const isCodeCmd = ['code', 'gpt'].includes(command);
      const briefIdentity = command !== 'run-many' && brief && existsSync(brief)
        ? taskIdentity({ briefPath: resolvePath(brief) })
        : null;
      const identity = isCodeCmd ? briefIdentity : null;
      const triage = identity?.triageAuto ? identity : null;
      const codeRoute = isCodeCmd ? resolveCodeRoute(flags, { forceCodex: command === 'gpt', triage }) : null;
      if (codeRoute?.effort === 'persistent') console.error(PERSISTENT_HINT);
      const retiredCodexFlag = isCodeCmd && codeRoute?.kind === 'codex' && flags.luna;
      if (retiredCodexFlag && !flags.attach) {
        if (flags.luna) console.error('提示：已停派 Luna，改用 Sol。');
      }
      if (codeRoute?.autoFallback && !flags.attach) {
        console.error(`提示：${codeRoute.reason || '默认通道不可用'}，fleet code 自动改走 ${formatModelWithChannel(codeRoute.model)}${codeRoute.effort ? `（${codeRoute.effort}）` : ''}。`);
      }
      let launchArgs = retiredCodexFlag
        ? [...args.filter(a => a !== '--luna'), '--sol']
        : [...args];
      if (codeRoute && codeRoute.kind !== 'codex') {
        if (!flags.model) launchArgs.push('--model', codeRoute.agyModel || codeRoute.model);
        if (codeRoute.effort && !resolveEffortFlag(flags)) launchArgs.push(`--${codeRoute.effort}`);
      }
      const explicitCopyAgy = ['copy', 'bulk', 'run'].includes(command) ? resolveAgyModel(flags.model, resolveEffortFlag(flags)) : null;
      if (command === 'gemini-app') checkDesktopFlags(flags);
      if (command === 'opencode') checkOpenCodeExpiry();
      const selectedModel = command === 'opencode' ? OPENCODE_MODEL
        : command === 'gemini-app' ? 'gemini-app:carbon'
        : isCodeCmd ? codeRoute.model
        : command === 'grok-cli' ? `grok-cli:${flags.model || 'default'}`
        : command === 'run-many' ? 'run-many'
        : command === 'judge' ? 'jev'
        : explicitCopyAgy ? `agy:${explicitCopyAgy}`
        : flags.model ?? shortRunOptions(command, rest).model;
      const isExplicitDirect = isCodeCmd ? Boolean(codeRoute.explicit) : true;
      const envExplicit = process.env.FLEET_EXPLICIT_ROUTE === '0' ? false : process.env.FLEET_EXPLICIT_ROUTE === '1' ? true : undefined;
      const effectiveExplicit = typeof envExplicit === 'boolean'
        ? envExplicit
        : (typeof briefIdentity?.explicitRoute === 'boolean' ? briefIdentity.explicitRoute : isExplicitDirect);
      if (effectiveExplicit && command !== 'run-many' && command !== 'judge') {
        assertExplicitChannelAvailable(selectedModel, flags);
      }
      const autoFallbackReason = codeRoute?.autoFallback
        ? `默认 apily-neon（Apily 接口）不可用（${codeRoute.reason}），改用 ${formatModelWithChannel(codeRoute.model)}`
        : null;
      const requestedRoute = process.env.FLEET_REQUESTED_ROUTE || briefIdentity?.requestedRoute || (
        effectiveExplicit ? formatModelWithChannel(flags.model || selectedModel) : '未点名（默认）'
      );
      const launchOptions = {
        cwd: flags.cwd ? resolvePath(flags.cwd) : process.cwd(),
        model: selectedModel,
        review: Boolean(flags.review),
        briefPath: brief && existsSync(brief) ? resolvePath(brief) : null,
        name: flags.name ?? text.match(/^归类[^\r\n]*/m)?.[0],
        reportPath: flags.report || text.match(/^REPORT:\s*(.+)$/m)?.[1]?.trim(),
        effort: resolveTaskEffort({ effort: resolveEffortFlag(flags) ?? codeRoute?.effort, friendlyModel: selectedModel, config: launchModelsConfig(flags) }),
        noWait: Boolean(flags['no-wait']),
        explicitRoute: effectiveExplicit,
        requestedRoute,
        rerouteReason: process.env.FLEET_REROUTE_REASON || briefIdentity?.rerouteReason || autoFallbackReason,
      };
      if (flags.attach) {
        finishAttached = await mainCommand(launchOptions, () => enterAttachedSlot(launchOptions));
        launchAdmitted = true;
        delete process.env.FLEET_LAUNCH_META_PATH;
      } else {
        const runId = await launchDetached(fileURLToPath(import.meta.url), [command, ...positionals, ...launchArgs], launchOptions);
        launchAdmitted = true;
        delete process.env.FLEET_LAUNCH_META_PATH;
        if (!flags['no-wait']) process.exitCode = await finishLaunchWait(runId, { quiet: Boolean(flags.quiet || flags.json), wakeOnAsk: wakesOnAsk(flags['wake-on-ask']) });
        return;
      }
    }
    switch (command) {
      case 'plan':
      case 'handoff':
      case 'park':
      case 'blocked':
      case 'ask': {
        const { flags, positionals } = splitShortArgs(rest);
        const id = currentRun(flags);
        const result = command === 'ask' ? ask(id, { kind: flags.kind, text: positionals.join(' '), wait: flags.wait, timeout: flags.timeout })
          : writeYield(id, command === 'plan' ? { type: 'plan', text: flags.file ? readFileSync(resolvePath(flags.file), 'utf8') : positionals.join(' ') } : command === 'handoff' ? { type: 'handoff', next: flags.next, text: flags.file ? readFileSync(resolvePath(flags.file), 'utf8') : positionals.join(' ') } : command === 'park' ? { type: 'park', until: flags.until, timeout: flags.timeout, item: flags.item, say: flags.say, askId: flags.ask }
            : { type: 'blocked', need: flags.need, what: flags.what, tried: flags.tried, who: flags.who });
        console.log(JSON.stringify(result));
        if (command === 'park' && /(?:^|:|")lock:|机器|构建机|工作机|排队|槽位|空闲|重活|heavy|kgcp|gcp|mini|worker|host|slot/i.test(`${flags.until || ''} ${flags.say || ''}`))
          console.error('提示：等机器排队前可先跑 `fleet free` 看各机器与执行者谁闲，能换地方就不干等。');
        break;
      }
      case 'resource': {
        if (rest.length !== 2 || !['process', 'browser', 'simulator'].includes(rest[0])) throw new Error('用法: fleet resource process <PID>|browser <会话名>|simulator <UUID>');
        console.log(JSON.stringify(rest[0] === 'process' ? registerOwnedProcess(currentRun(), rest[1]) : registerListedResource(currentRun(), rest[0], rest[1])));
        break;
      }
      case 'push-head': {
        const { positionals } = splitShortArgs(rest);
        console.log(JSON.stringify(pushPrHead(currentRun(), ...positionals.slice(0, 2))));
        break;
      }
      case 'adopt': {
        const { flags, positionals } = splitShortArgs(rest);
        console.log(JSON.stringify(adopt(currentRun(flags), positionals, { manager: true })));
        break;
      }
      case 'mailbox': {
        if (rest[0] === 'ack') {
          acknowledgeMail(rest[1], currentRun({}));
          console.log('已登记收件');
        } else console.log(JSON.stringify(deferredMessages(), null, 2));
        break;
      }
      case 'ls': case 'close': case 'claim': case 'wake': case 'heartbeat': case 'listening':
        await boardCli(command, rest);
        break;
      case 'asks': {
        await asksCli(rest);
        break;
      }
      case 'review-request':
      case 'signal': {
        const { flags, positionals } = splitShortArgs(rest);
        const id = currentRun(flags);
        const ranges = rest.flatMap((v, i) => v === '--range' ? [rest[i + 1]] : []);
        const kind = command === 'review-request' ? 'review' : flags.kind;
        if (!['review', 'resource', 'decision', 'challenge', 'progress'].includes(kind)) throw new Error('signal --kind review|resource|decision|challenge|progress');
        if (kind === 'review' && (!/^[\w.-]+\/[\w.-]+$/.test(flags.repo || '') || !ranges.length || ranges.some(r => !/^\S+\.\.\S+$/.test(r || '')) || !flags.focus)) throw new Error('review-request 需要 --repo、--range 和 --focus');
        const details = kind === 'review' ? { repo: flags.repo, ranges, focus: flags.focus } : undefined;
        console.log(JSON.stringify(ask(id, { kind, text: details ? JSON.stringify(details) : positionals.join(' '), review: details, urgent: Boolean(flags.urgent) })));
        break;
      }
      case 'bg': {
        let readyFd = false;
        let parentRunId;
        let idx = 0;
        while (idx < rest.length) {
          if (rest[idx] === '--') { idx++; break; }
          if (rest[idx] === '--ready-fd') { readyFd = true; idx++; continue; }
          if (rest[idx] === '--run' && idx + 1 < rest.length) { parentRunId = rest[idx + 1]; idx += 2; continue; }
          break;
        }
        const args = rest.slice(idx);
        console.log(JSON.stringify(startBackground(args, process.cwd(), { readyFd, ...(parentRunId !== undefined ? { parentRunId } : {}) })));
        break;
      }
      case 'wait': {
        const { flags, positionals } = splitShortArgs(rest);
        if (rest.some(arg => /^--(?:line|owner)(?:=|$)/.test(arg))) {
          const line = lineName(flags.line);
          const owner = ownerName(flags.owner);
          if ((!line && !owner) || (line && owner) || (owner && !flags.follow) || positionals.length || flags.any ||
              (rest.includes('--timeout') && !flags.timeout)) {
            throw new Error('用法: fleet wait --line <业务线> 或 fleet wait --owner <会话> --follow [--timeout 秒] [--batch-asks] [--local]');
          }
          const event = await waitDispatches({ line, owner, interval: flags.interval === undefined ? undefined :
            /^0(?:ms|s|m|h)?$/.test(flags.interval) ? 0 : duration(flags.interval), timeout: flags.timeout === undefined ? undefined : duration(flags.timeout),
            batchAsks: Boolean(flags['batch-asks']), local: Boolean(flags.local), quiet: Boolean(flags.quiet || flags.json) });
          if (flags.anchor) event.rehang += " --anchor '" + flags.anchor.replaceAll("'", "'\\''") + "'";
          const receipt = event.receipt;
          const probe = process.env.FLEET_WAIT_PROBE === '1';
          if (!probe) delete event.receipt;
          // A probe's coordinator owns the receipt. A direct wait must flush
          // its entire batch before advancing the shared cursor.
          await new Promise((resolve, reject) => {
            process.stdout.write(JSON.stringify(event) + '\n', error => error ? reject(error) : resolve());
          });
          for (const item of event.events) {
            if (item.event === 'flow') {
              process.stderr.write(item.summary + '\n');
              continue;
            }
            if (item.event === 'say-warning') {
              process.stderr.write(item.summary + '\n');
              continue;
            }
            if (item.event === 'alert') {
              process.stderr.write(`项目告警：${item.summary}\n`);
              continue;
            }
            const label = `${item.name}，编号 ${item.id}，报告 ${item.reportPath || '未登记'}`;
            if (item.event === 'pending') {
              process.stderr.write(`[agent-fleet] ${label}，待回复。\n`);
              process.stderr.write(formatDispatchWake(item.runId, item.signals, event.rehang));
            } else if (item.signals?.length) {
              process.stderr.write(`[agent-fleet] ${label}，终态前提问 ${item.signals.map(s => s.id).join("、")}，随报告验收。\n`);
            } else process.stderr.write(`[agent-fleet] ${label}，执行已结束（${item.status}），待验收。\n`);
          }
          if (flags['batch-asks'] && !probe) { // 主管每次等单返回都推一遍，正文只写在 managers.md
            const manual = readFileSync(new URL('../skill/references/managers.md', import.meta.url), 'utf8');
            process.stderr.write('【决策提示】' + (manual.split('## 决策提示\n')[1] || '').split('\n## ')[0].trim() + '\n');
          }
          process.stderr.write(`重挂监听：${event.rehang}\n`);
          if (receipt && !probe) boardStore('board-wait-cursor', receipt);
          notifySchedule(event.events.filter(e => e.event === 'terminal').map(e => readState(e.runId, { includeArchive: true }) || e), flags.anchor);
          process.exitCode = event.event === 'timeout' ? 1 : 0;
          break;
        }
        if (!positionals[0]) throw new Error('用法: fleet wait <runId|latest> [--timeout 秒]');
        if (flags.any) {
          const miniPy = fileURLToPath(new URL('../src/mini.py', import.meta.url));
          const miniHits = positionals.filter(spec => /^[\w.-]+$/.test(spec) && spawnSync('python3', [miniPy, 'has', spec], { encoding: 'utf8' }).status === 0);
          if (miniHits.length && miniHits.length === positionals.length) {
            const args = [miniPy, 'wait-any', ...positionals];
            if (flags.anchor) args.push('--anchor', flags.anchor);
            if (flags.timeout) args.push('--timeout', String(flags.timeout));
            const child = spawnSync('python3', args, { stdio: 'inherit' });
            process.exitCode = child.status === null ? 1 : child.status;
            break;
          }
          if (miniHits.length) {
            console.error('fleet wait --any 不能同时等本机任务和 Mini 任务，请分开挂。');
            process.exitCode = 2;
            break;
          }
          const resume = await releaseParentSlot();
          const watchers = new Map();
          let wakeAny = null;
          let dirtyAny = false;
          const signalAny = () => { dirtyAny = true; const fn = wakeAny; wakeAny = null; fn?.(); };
          const watchPath = (filePath) => {
            if (!filePath || watchers.has(filePath) || !existsSync(filePath)) return;
            try {
              const w = watch(filePath, (ev) => {
                signalAny();
                if (ev === 'rename') {
                  try { w.close(); } catch {}
                  watchers.delete(filePath);
                  if (existsSync(filePath)) watchPath(filePath);
                }
              });
              w.on('error', () => { try { w.close(); } catch {} watchers.delete(filePath); signalAny(); });
              w.unref?.();
              watchers.set(filePath, w);
            } catch { /* polling fallback */ }
          };
          try {
          const ids = positionals.map(spec => resolveDetached(spec, matchCwd(flags), { includeArchive: true }));
          const start = Date.now();
          const cmdCache = new Map();
          const notedResume = new Set();
          let nextHeartbeat = 0;
          const cursorPath = join(runsDir(), '.wait-any-' + createHash('sha256').update(JSON.stringify([...ids].sort())).digest('hex') + '.json');
          let seen; try { seen = new Set(JSON.parse(readFileSync(cursorPath, 'utf8'))); } catch { seen = new Set(); }
          const saveCursor = () => { mkdirSync(runsDir(), { recursive: true }); const temp = cursorPath + '.' + process.pid + '.tmp'; writeFileSync(temp, JSON.stringify([...seen])); renameSync(temp, cursorPath); };
          for (const id of ids) {
            watchPath(join(runsDir(), `${id}.json`));
            watchPath(join(runsDir(), `${id}.asks`));
          }
          for (;;) {
            if (Date.now() >= nextHeartbeat) { for (const id of ids) heartbeatWaiter(id, process.env.FLEET_DISPATCH_SESSION || process.env.CODEX_THREAD_ID || null); nextHeartbeat = Date.now() + 60000; }
            const replied = repliedAskIds();
            for (const id of ids) {
              const initial = readState(id, { includeArchive: true });
              if (!initial) throw new Error(`找不到 detach 任务 ${id}`);
              watchPath(join(runsDir(), `${id}.json`));
              watchPath(join(runsDir(), `${id}.asks`));
              const verifyTtlMs = initial.heartbeatAt && (Date.now() - Date.parse(initial.heartbeatAt)) < 45_000 ? 60_000 : 30_000;
              const rec = initial.pid ? reconcileDetached(initial, { cmdCache, verifyTtlMs }) : initial;
              const state = detachedState(rec, { cmdCache, verifyTtlMs });
              if (!['running', 'queued', 'parked', 'waiting', 'abnormal'].includes(state)) { const key = `terminal:${id}:${state}:${rec.finishedAt || ''}`; if (!seen.has(key)) { seen.add(key); saveCursor(); console.log(JSON.stringify({runId: id, event: 'terminal', status: state})); notifySchedule([rec], flags.anchor); return; } continue; }
              const pendingAll = pendingFor(id);
              const pending = pendingAll.filter(a => !seen.has(a.id) && !replied.get(id)?.has(a.id));
              if (pending.length) { for (const a of pending) seen.add(a.id); saveCursor(); console.log(JSON.stringify({ runId: id, event: 'pending', signals: pending.map(a => ({...a, ageMs: Date.now() - Date.parse(a.at)})) })); return; }
              if (!notedResume.has(id) && pendingAll.some(a => replied.get(id)?.has(a.id))) {
                notedResume.add(id);
                process.stderr.write(`[agent-fleet] ${id} 有已答复、等任务恢复的信号，继续等到终态或新的未答信号。\n`);
              }

            }
            if (flags.timeout && Date.now() - start >= Number(flags.timeout) * 1000) { process.exitCode = 1; return; }
            let waitMs = 2000;
            if (flags.timeout) {
              const rem = Number(flags.timeout) * 1000 - (Date.now() - start);
              if (rem <= 0) { process.exitCode = 1; return; }
              waitMs = Math.min(waitMs, Math.max(10, rem));
            }
            if (dirtyAny) { dirtyAny = false; continue; }
            await new Promise(resolve => {
              const done = () => { clearTimeout(t); if (wakeAny === done) wakeAny = null; dirtyAny = false; resolve(); };
              const t = setTimeout(done, waitMs);
              wakeAny = done;
            });
          }
          } finally {
            for (const w of watchers.values()) { try { w.close(); } catch {} }
            watchers.clear();
            await resume();
          }
        }
        process.exitCode = await waitDetached(positionals[0], { cwd: matchCwd(flags), timeout: flags.timeout, quiet: Boolean(flags.quiet || flags.json), alertOnHealth: true, anchor: flags.anchor });
        break;
      }
      case 'copy':
      case 'grok':
      case 'bulk':
      case 'gpt':
      case 'openai':
      case 'haiku':
      case 'sonnet':
      case 'opus':
      case 'fable':
        await cmdShortRun(command, rest);
        break;
      case 'gemini-app': {
        const { flags, positionals } = splitShortArgs(rest);
        if (flags.help) { console.log(HELP_TEXT); break; }
        checkDesktopFlags(flags);
        let prompt = resolveBrief(flags.prompt ?? positionals[0]);
        if (flags['desktop-source']) prompt = prompt.replaceAll(flags['desktop-source'], () => flags.cwd);
        const result = await runDesktop({ prompt, cwd: resolvePath(flags.cwd), reportPath: resolvePath(flags.report) });
        await printRunResult(result, outputOptions(flags));
        process.exitCode = buildBrief(result, outputOptions(flags)).verdict === 'ok' ? 0 : 1;
        break;
      }
      case 'opencode': {
        const { positionals, flags } = splitShortArgs(rest);
        const prompt = checkpointPrompt(resolveBrief(flags.prompt ?? positionals[0]));
        const result = await runOpenCode({ prompt, cwd: flags.cwd ? resolvePath(flags.cwd) : process.cwd(), reportPath: flags.report, noContinue: Boolean(flags['no-continue']), resume: flags['resume-session'] });
        Object.defineProperty(result, 'prompt', { value: prompt });
        result.reportPath = flags.report;
        await printRunResult(result, outputOptions(flags));
        process.exitCode = buildBrief(result, outputOptions(flags)).verdict === 'ok' ? 0 : 1;
        break;
      }
      case 'grok-cli':
        await cmdGrok(rest);
        break;
      case 'code':
        await cmdCode(rest);
        break;
      case 'refusals': {
        const { flags } = splitShortArgs(rest);
        const date = flags.date || new Intl.DateTimeFormat('en-CA', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).format(new Date());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期应为 YYYY-MM-DD');
        const rows = readLedger();
        const kinds = classifyRefusalRows(rows);
        const explicit = [], suspected = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row.date !== date) continue;
          const kind = kinds[i];
          if (kind === 'refusal') explicit.push(row);
          else if (kind === 'suspected') suspected.push(row);
        }
        console.log(`${date} 明确拒做 ${explicit.length} 条，疑似拒做 ${suspected.length} 条（账本按启动日期；缺信号不等于没拒做，逐条由派单方判断；证据可能为脱敏摘要）：`);
        if (explicit.length) {
          console.log('明确拒做：');
          for (const row of explicit) console.log(`${redactLedgerText(row.name) || '未知'} | ${redactLedgerText(row.executor) || '未知'} | ${redactLedgerText(row.failureEvidence || row.conclusionSummary) || '原话未记录'}`);
        }
        if (suspected.length) {
          console.log('疑似拒做（零工具且有文字回复）：');
          for (const row of suspected) console.log(`${redactLedgerText(row.name) || '未知'} | ${redactLedgerText(row.executor) || '未知'} | ${redactLedgerText(row.conclusionSummary || row.failureEvidence) || '原话未记录'}`);
        }
        break;
      }
      case 'research':
      case 'analyze': {
        const flags = parseFlags(rest);
        if (flags.to !== 'gemini-api') throw new Error('请指定 --to gemini-api');
        const result = runGeminiApi(command, { prompt: flags.prompt, input: flags.input, model: flags.model, dryRun: Boolean(flags['dry-run']) });
        if (result.unavailable) {
          throw new Error(`${result.error}，请由派单方改派`);
        }
        if (result.error) throw new Error(result.error);
        console.log(result.output);
        break;
      }
      case 'media':
        process.exitCode = runMedia(rest);
        break;
      case 'judge':
        if (rest.some((arg) => arg === '--model' || arg === '--state-file' || arg === '--questions-file')) await cmdJudge(rest);
        else await cmdShortJudge(rest);
        break;
      case 'run':
        await cmdRun(rest);
        break;
      case 'run-many':
        await cmdRunMany(rest);
        break;
      case 'timeline': {
        const { flags, positionals } = splitShortArgs(rest);
        if (!positionals[0]) throw new Error('用法: fleet timeline <runId|名字>');
        let id = resolveDetached(positionals[0], matchCwd(flags), { includeArchive: true });
        if (!readState(id, { includeArchive: true }) && /^[0-9a-f]{8}$/i.test(positionals[0])) id = resolveDetached(`detach-${positionals[0]}`, matchCwd(flags), { includeArchive: true });
        const rec = readState(id, { includeArchive: true });
        if (!rec?.logPath) throw new Error('找不到日志');
        const t = timelineFile(rec.logPath);
        console.log('分类 | 分钟');
        for (const [label, key] of [['命令','cmdMs'], ['等待','waitMs'], ['模型','modelMs'], ['断线','disconnectMs'], ['挂起','parkedMs'], ['排队','queuedMs']]) console.log(`${label} | ${(t[key] / 60000).toFixed(2)}`);
        console.log(`来源: ${t.timeSource}; pollCount=${t.pollCount}; askCount=${t.askCount}`);
        break;
      }
      case 'tail':
        await cmdTail(rest);
        break;
      case 'team':
        await cmdTeam();
        break;
      case 'list-models':
        cmdListModels(rest);
        break;
      case 'status-scan':
        await cmdStatus(rest);
        break;
      case 'status-render':
        let input = '';
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) input += chunk;
        await cmdStatus(rest, JSON.parse(input));
        break;
      case 'say':
        await cmdSay(rest);
        break;
      case 'stop':
        await cmdStop(rest);
        break;
      case 'resume':
        await cmdResume(rest);
        break;
      default:
        console.error(`未知子命令: ${command}\n`);
        console.log(HELP_TEXT);
        process.exitCode = 1;
    }
  } catch (err) {
    // ConfigError 的 message 已经是写给人看的可操作提示,不需要 stack trace 噪音;
    // 其它未预见的异常保留完整 stack,方便真正的 bug 排查。
    if (err instanceof ConfigError) {
      console.error(`配置错误: ${err.message}`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  } finally {
    if (!launchAdmitted && command !== '__supervise' && process.exitCode && process.exitCode !== 0) {
      markPreAdmissionFailed(process.exitCode);
    }
    if (finishAttached) await finishAttached();
    await resumeParent();
  }
}

awaitWorkerAdmission().then(main).catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => { if (process.env.FLEET_DETACHED_RUN_ID && process.connected) process.disconnect(); });
