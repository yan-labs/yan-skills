// 账本 v2: 每个 run 到终态时追加一行 JSON 到 ~/.agent-fleet/ledger.jsonl(单文件、只追加、不改旧 run 记录),
// 保留任务级归并(taskId + task 累计快照)、必填且分类的失败原因、复核到 maker 任务 ID 的关联、
// 脱敏结论与失败证据摘要，供 `fleet-go stats` / `fleet-go score` 统计。
//
// 不放任务正文、完整结果正文、凭据、用户标识。写账本失败一律吞掉，不能影响任务本身的结果。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { acceptanceResult, conclusionLine, outcomeFor, reviewConclusion } from './verdict.mjs';
import { timelineFile } from './timeline.mjs';
import { recordQuotaOrder } from './order-hook.mjs';
import { redactEvidence } from './brief.mjs';
import { parkWaitReason } from './code-continue.mjs';
import { agyFatalError, isAgyLocationError, isAgyQuotaError } from './agy-runner.mjs';

export const LEDGER_VERSION = 2;
export const FAILURE_CATEGORIES = Object.freeze([
  'program-bug',
  'quota',
  'auth',
  'env-tool',
  'external-wait',
  'brief-unclear',
  'executor-capability',
  'stopped',
  'unknown',
]);
const TERMINAL = new Set(['done', 'failed', 'stopped', 'blocked']);
// 测试用的 mock 与 run-many 批量父记录不是真实执行者,不进账本。
const NOISE_MODELS = new Set(['mock', 'run-many']);
const SAME_NAME_TASK_WINDOW_MS = 7 * 86400_000;

/** 账本路径。显式给了 AGENT_FLEET_LEDGER 就用它;测试挪走了 runs 目录而没给账本路径时不写,免得污染真账本。 */
export function ledgerPath() {
  if (process.env.AGENT_FLEET_LEDGER) return process.env.AGENT_FLEET_LEDGER;
  return process.env.AGENT_FLEET_RUNS_DIR ? null : join(homedir(), '.agent-fleet', 'ledger.jsonl');
}

export function readLedger(path = ledgerPath()) {
  if (!path || !existsSync(path)) return [];
  const rows = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows;
}

/** 严格脱敏单行文本摘要，保证不落盘密钥、私钥、令牌、凭据。 */
export function redactLedgerText(value, max = 300) {
  if (value == null) return null;
  let text = redactEvidence(String(value));
  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED_KEY]')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

function parseExplicitTrailer(text) {
  const re = /^[ \t]*LEDGER:[ \t]*blockers=(\d+)[ \t]+verdict=(pass|fail|partial)[ \t]*$/gim;
  const s = String(text ?? '');
  let last = null;
  for (let m = re.exec(s); m; m = re.exec(s)) last = m;
  return last ? { blockers: Number(last[1]), verdict: last[2].toLowerCase() } : null;
}

/** 复核结论：优先历史机读尾注 `LEDGER: blockers=<n> verdict=<pass|fail|partial>`（多行取最后一条），否则读结论首行。 */
export function parseTrailer(text) {
  return parseExplicitTrailer(text) ?? reviewConclusion(String(text ?? ''));
}

export function executorOf(model = '', resolved = '') {
  const m = `${model} ${resolved}`;
  if (/^kollab-gateway-research/.test(m)) return 'grok-api';
  if (/^kollab-gateway-gpt/.test(m)) return 'openai-api';
  if (/terra/.test(m)) return 'terra';
  if (/luna/.test(m)) return 'luna';
  if (/astra/.test(m)) return 'astra';
  if (/sol/.test(m)) return 'sol';
  if (/^agy(?:\s|$)/.test(m)) return 'gemini-sub';
  if (/grok/.test(m)) return 'grok';
  if (/gemini|kollab-gateway-(copy|bulk)|^kollab-gateway\b/.test(m)) return 'gemini';
  const claude = /claude-(haiku|sonnet|opus|fable)/.exec(m);
  if (claude) return claude[1];
  if (/jev/.test(m)) return 'jev';
  return String(model) || 'unknown';
}

const QUOTA = /\b402\b|credit balance|credits? remaining|insufficient[_ ]quota|credit_balance_exhausted|usage limits?|额度|余额不足/i;
const CAPACITY = /at capacity|\b429\b|rate.?limit|concurrent request|overloaded|too many requests|容量/i;
const AUTH = /unrecognized_model|\b401\b|\b403\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|authentication|not logged in|login (?:required|expired)|登录失效|鉴权|failed to refresh|request timed out|not scoped to a workspace|unsupported_role|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed/i;
const KILLED = /退出 SIG(?:TERM|KILL|INT)|被外部信号/;
const STRICT_QUOTA = /status 402|Payment Required|usage balance exhausted/i;
const CAPABILITY_NOTE = /控制 token|结果为空|max-turns|零提交|复述 Skill/;
const TIMEOUT_ERR = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|504)\b|timed?\s*out|timeout|超时/i;
const NETWORK_ERR = /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|502|503)\b|fetch failed|\bssl\b|\btls\b|certificate|hostname mismatch|network error|socket hang up|connection reset|代理|不可达/i;
const AUTH_ERR = /\b(?:401|403)\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|authentication|not logged in|login (?:required|expired)|登录失效|鉴权|failed to refresh|not scoped to a workspace|unrecognized_model|unsupported_role|permission denied|无权限|缺授权|未授权|动作行缺少授权/i;
const ENV_TOOL_ERR = /\b(?:ENOENT|ENOSPC|EADDRINUSE|EACCES)\b|command not found|not found in PATH|worktree 已移除|Mini 不可达|环境类失败|工具不可用|docker daemon|出口地区不受支持|user location is not supported|location_not_eligible/i;
const PROGRAM_BUG_ERR = /程序误判|误判(?:额度|超时|失败)|streaming-json 包含非法 JSON|detach 监督进程启动超时|(?:\bTypeError|\bReferenceError|\bSyntaxError|\bRangeError):|Traceback \(most recent call last\)|JSON\.parse/i;
const BRIEF_UNCLEAR_HEAD = /^需裁定(?:$|[：:，,。\s（(])|^(?:受阻|部分完成|未完成|失败)[：:,\s][^\n]{0,120}(?:brief\s*不清|需求不清|目标冲突|口径冲突|验收冲突|缺少必需输入|问题定义)/i;
const BRIEF_UNCLEAR_ERR = /brief\s*不清|需求不明确|验收条件冲突|缺少必需输入|ambiguous brief/i;
const REFUSAL_ERR = /refus(?:al|ed)|content[_ ]policy|safety[_ ]filter|policy violation|cannot assist|can't assist|unable to fulfill|cannot comply|拒做|拒绝执行|安全策略/i;
const REFUSAL_RESULT = /\b(?:I cannot assist|I can't assist|I cannot help|I can't help|I must refuse|I cannot comply|I can't comply|unable to fulfill)\b|(?:我不能|我无法|拒绝)(?:协助|帮助|执行|完成)/i;
const ZERO_TOOL_TEXT = /首轮没有任何工具调用|零工具|zero[- ]tool/i;
const NON_TOOL_ROUTES = new Set(['agy', 'jev', 'kollab-gateway-copy', 'kollab-gateway-bulk']);
const TOOL_ITEM_RE = /^(?:commandExecution|mcpToolCall|dynamicToolCall|fileChange|webSearch|collabAgentToolCall|command_execution|mcp_tool_call|dynamic_tool_call|file_change|web_search|collab_agent_tool_call)$/;

function agyLogErrorLines(logTail) {
  if (!logTail) return '';
  return logTail
    .split(/\r?\n/)
    .filter(line => /agy (?:失败摘要|额度类失败|环境类失败|超时)/.test(line) || /\[agent-fleet[^\]]*\]\s+stderr:\s+(?:error:|AGY_ERROR:)/i.test(line))
    .slice(-6)
    .join('\n');
}

/** 失败原因分类(旧兼容字段):能从记录里自动判的自动判,判不了写 unknown;成功与部分完成不分类。 */
export function classifyFailure(rec) {
  const verdict = rec.verdict ?? rec.brief?.verdict;
  if (verdict === 'ok' || verdict === 'partial') return null;
  const report = rec.brief?.failureReport ?? {};
  const text = [rec.agyError, rec.error, rec.stopReason, rec.brief?.verdictNote, report.error, String(report.stderr ?? '').slice(-1500), String(rec.stderr ?? '').slice(-1500)]
    .filter(Boolean).join('\n');
  if (rec.abnormalExit || /死进程|监督进程与执行进程均已不存在/.test(text)) return 'zombie';
  if (QUOTA.test(text)) return 'quota';
  if (CAPACITY.test(text)) return 'capacity';
  if (AUTH.test(text)) return 'auth-gateway';
  // Grok 等执行器只给「退出码 1」,402 在日志尾部。
  const logTail = safeRead(rec.logPath, 6000);
  if (STRICT_QUOTA.test(logTail) || /agy 额度类失败/.test(logTail)) return 'quota';
  if (rec.status === 'stopped' || verdict === 'stopped' || KILLED.test(text)) return 'stopped';
  if (verdict === 'suspect' || CAPABILITY_NOTE.test(text)) return 'capability';
  return 'unknown';
}

/** 把细粒度 failureReason / 旧 failure / outcome 映射到 8+1 个任务级失败大类。 */
export function failureCategoryOf(reason, legacyFailure = null, outcome = null) {
  if (outcome === 'complete' || outcome === 'handoff') return null;
  const r = reason || '';
  if (r === 'program-bug' || r === 'zombie') return 'program-bug';
  if (r === 'quota' || r === 'capacity') return 'quota';
  if (r === 'auth') return 'auth';
  if (r === 'env-tool' || r === 'env-location' || r === 'network' || r === 'timeout') return 'env-tool';
  if (r === 'external-wait') return 'external-wait';
  if (r === 'brief-unclear') return 'brief-unclear';
  if (['acceptance-gap', 'zero-tool', 'refusal', 'control-token', 'skill-intro', 'max-turns', 'empty-result', 'suspect', 'no-progress'].includes(r)) {
    return 'executor-capability';
  }
  if (r === 'stopped') return 'stopped';
  if (r === 'unknown') return 'unknown';
  const f = legacyFailure || '';
  if (f === 'zombie') return 'program-bug';
  if (f === 'quota' || f === 'capacity') return 'quota';
  if (f === 'auth-gateway') return 'auth';
  if (f === 'stopped') return 'stopped';
  if (f === 'capability') return 'executor-capability';
  if (outcome === 'stopped') return 'stopped';
  if (outcome === 'external' || outcome === 'downstream') return 'external-wait';
  if (!outcome && !reason && !legacyFailure) return null;
  return 'unknown';
}

/** 结构化失败/未达标原因枚举，覆盖程序 bug、额度、授权、环境/工具、等外部、brief 不清、执行者能力、人为停止与 unknown。 */
export function classifyFailureReason(rec, {
  toolCalls = null, acceptance = null, externalWait = null,
  report = '', result = '', conclusionSummary = null, outcome = null,
} = {}) {
  const brief = rec.brief && !Array.isArray(rec.brief) ? rec.brief : {};
  const verdict = rec.verdict ?? brief.verdict ?? null;
  const pending = brief.pending ?? rec.pending ?? 'none';
  if (outcome === 'complete' || outcome === 'handoff') return null;
  if (outcome == null && verdict === 'ok' && pending === 'none' && !externalWait?.waiting) return null;

  const failureReport = brief.failureReport ?? {};
  const continueStop = rec.continueStop ?? brief.continueStop ?? '';
  const logTail = safeRead(rec.logPath, 6000);
  const agyLogErr = agyLogErrorLines(logTail);
  const agyErrText = [rec.agyError, agyLogErr].filter(Boolean).join('\n');
  const text = [
    rec.agyError, rec.error, rec.stopReason, brief.verdictNote, continueStop,
    failureReport.error, String(failureReport.stderr ?? '').slice(-1500),
    String(rec.stderr ?? '').slice(-1500), agyLogErr,
  ].filter(Boolean).join('\n');
  const yielded = readYieldFile(rec);
  const conclusion = String(conclusionSummary ?? (report ? conclusionLine(report) : '') ?? '').trim();

  if (rec.abnormalExit || /死进程|监督进程与执行进程均已不存在/.test(text)) return 'zombie';
  if (isAgyLocationError(agyErrText) || isAgyLocationError(text) || /agy 环境类失败|user location is not supported|location_not_eligible|location is not eligible/i.test(text)) return 'env-location';
  if (QUOTA.test(text) || isAgyQuotaError(agyErrText) || STRICT_QUOTA.test(logTail) || /agy 额度类失败/.test(logTail)) return 'quota';
  if (CAPACITY.test(text)) return 'capacity';
  if (PROGRAM_BUG_ERR.test(text)) return 'program-bug';
  if (TIMEOUT_ERR.test(text)) return 'timeout';
  if (NETWORK_ERR.test(text)) return 'network';
  if (AUTH_ERR.test(text) || (yielded?.type === 'blocked' && (yielded.need === 'auth' || yielded.need === 'access'))) return 'auth';
  if (ENV_TOOL_ERR.test(text)) return 'env-tool';
  if (REFUSAL_ERR.test(text)) return 'refusal';
  if (rec.status === 'stopped' || verdict === 'stopped' || KILLED.test(text)) return 'stopped';
  if (BRIEF_UNCLEAR_ERR.test(text) || BRIEF_UNCLEAR_HEAD.test(conclusion)
    || (yielded?.type === 'blocked' && yielded.need === 'input' && BRIEF_UNCLEAR_ERR.test(String(yielded.what || '')))) {
    return 'brief-unclear';
  }
  if (externalWait?.waiting || pending === 'external' || pending === 'downstream'
    || yielded?.type === 'park' || yielded?.external || yielded?.type === 'blocked') {
    return 'external-wait';
  }
  if (/^受阻(?:$|[：:，,。\s（(])/.test(conclusion)) {
    if (/授权|凭据|登录|权限|401|403|token|密钥|账号/i.test(conclusion)) return 'auth';
    if (/额度|余额|quota|402/i.test(conclusion)) return 'quota';
    if (/外部|CI|Actions|流水线|等待|下游|上游|审核/i.test(conclusion)) return 'external-wait';
    if (/brief|需求|裁定|输入|口径|冲突/i.test(conclusion)) return 'brief-unclear';
    if (/环境|网络|代理|地区|超时|不可达|工具|端口|磁盘/i.test(conclusion)) return 'env-tool';
  }
  if (ZERO_TOOL_TEXT.test(text)) return 'zero-tool';
  if (/控制 token/.test(text)) return 'control-token';
  if (/复述 Skill/.test(text)) return 'skill-intro';
  if (/max-turns/i.test(text)) return 'max-turns';
  if ((acceptance && (acceptance.failed > 0 || acceptance.missing > 0)) || /无进展|无新证据/.test(continueStop)) {
    return 'acceptance-gap';
  }
  const shortResult = String(result || '').trim().slice(0, 600);
  if (REFUSAL_RESULT.test(conclusion) || (shortResult && (toolCalls === 0 || verdict === 'fail' || verdict === 'partial') && REFUSAL_RESULT.test(shortResult))) {
    return 'refusal';
  }
  const route = rec.route ?? brief.route ?? rec.model ?? '';
  if (toolCalls === 0 && !NON_TOOL_ROUTES.has(route) && (verdict === 'fail' || verdict === 'suspect' || /没有写出结果|结果为空/.test(text))) {
    return 'zero-tool';
  }
  if (verdict === 'suspect') return 'suspect';
  if (/没有写出结果|结果为空/.test(text)) return 'empty-result';
  if (verdict === 'partial' || verdict === 'needs-review') return 'acceptance-gap';
  return 'unknown';
}

export function countLogToolCalls(logPath) {
  const raw = safeRead(logPath, 2_000_000);
  if (!raw) return null;
  const ids = new Set();
  const agySteps = new Set();
  let anon = 0;
  let sawStructured = false;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const agyProgress = /\[agent-fleet[^\]]*\]\s+step\s+(\d+)\s+(tool(?:_call|_use)?|user_input|agent_response|error_message|update)\b/i.exec(trimmed);
    if (agyProgress) {
      sawStructured = true;
      if (/^tool(?:_call|_use)?$/i.test(agyProgress[2])) agySteps.add(`step:${agyProgress[1]}`);
      continue;
    }
    if (!trimmed.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    if (event.event === 'init' || event.event === 'step_update' || event.event === 'result') {
      sawStructured = true;
      if (event.event === 'step_update' && event.step_update && typeof event.step_update === 'object') {
        const u = event.step_update;
        if (/^tool(?:_call|_use)?$/i.test(String(u.step_type || ''))) {
          if (u.step_index != null) agySteps.add(`step:${u.step_index}`);
          else if (!u.state || /^(?:ACTIVE|STARTED)$/i.test(u.state)) anon++;
        }
      }
      continue;
    }
    if (event.method === 'item/started' || event.method === 'item/completed') {
      sawStructured = true;
      if (TOOL_ITEM_RE.test(event.params?.item?.type || '')) {
        const id = event.params?.item?.id;
        if (id != null) ids.add(String(id));
        else if (event.method === 'item/started') anon++;
      }
    } else if (event.type === 'item.started' || event.type === 'item.completed') {
      sawStructured = true;
      if (TOOL_ITEM_RE.test(event.item?.type || '')) {
        const id = event.item?.id;
        if (id != null) ids.add(String(id));
        else if (event.type === 'item.started') anon++;
      }
    } else if (event.method === 'grok/tool/started' || event.method === 'grok/start') {
      sawStructured = true;
      if (event.method === 'grok/tool/started') {
        const id = event.params?.item?.id;
        if (id != null) ids.add(`grok:${id}`);
        else anon++;
      }
    } else if (event.type === 'tool_use') {
      sawStructured = true;
      anon++;
    } else if (['assistant', 'result', 'thread.started', 'turn.started', 'turn.completed'].includes(event.type)) {
      sawStructured = true;
    }
  }
  return sawStructured ? ids.size + agySteps.size + anon : null;
}

function safeTag(value, max = 80) {
  return redactLedgerText(value, max);
}

function readYieldFile(rec) {
  if (rec.yield && typeof rec.yield === 'object') return rec.yield;
  const path = rec.logPath ? rec.logPath.replace(/\.log$/, '.yield') : null;
  if (!path || !existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function resolveExternalWait(rec, brief, pending, timeline) {
  const direct = rec.externalWait ?? brief.externalWait;
  if (direct && typeof direct === 'object' && typeof direct.waiting === 'boolean') {
    return { waiting: direct.waiting, reason: direct.waiting ? safeTag(direct.reason || 'external-wait', 48) : null };
  }
  const yielded = readYieldFile(rec);
  if (yielded?.type === 'park') {
    return { waiting: true, reason: parkWaitReason(yielded.until) };
  }
  if (yielded?.external) {
    return { waiting: true, reason: yielded.type === 'blocked' ? 'park-timeout' : 'park-external' };
  }
  if (pending === 'external') {
    return { waiting: true, reason: 'acceptance-external' };
  }
  if (timeline?.parkedMs > 0) {
    return { waiting: true, reason: 'park' };
  }
  return { waiting: false, reason: null };
}

function normalizeAcceptanceCounts(counts) {
  if (!counts || typeof counts !== 'object') return null;
  return {
    passed: Number(counts.passed) || 0,
    failed: Number(counts.failed) || 0,
    external: Number(counts.external) || 0,
    downstream: Number(counts.downstream) || 0,
    rolledBack: Number(counts.rolledBack) || 0,
    na: Number(counts.na) || 0,
    missing: Number(counts.missing) || 0,
    total: Number(counts.total) || 0,
  };
}

function resolveAcceptance(rec, brief, report, useReport) {
  const existing = rec.acceptance?.counts ?? brief.acceptanceCounts ?? brief.acceptance?.counts;
  if (existing) return normalizeAcceptanceCounts(existing);
  if (!useReport || !rec.briefPath || !existsSync(rec.briefPath)) return null;
  try {
    const briefText = readFileSync(rec.briefPath, 'utf8');
    const parsed = acceptanceResult(briefText, report, rec.yield);
    return parsed?.counts ? normalizeAcceptanceCounts(parsed.counts) : null;
  } catch { return null; }
}

function resolvePromptTemplate(rec, brief, meta) {
  const explicit = meta.prompt_template ?? rec.promptTemplate ?? brief.promptTemplate;
  if (explicit) return safeTag(explicit, 64);
  if (rec.briefPath && existsSync(rec.briefPath)) {
    try {
      const text = readFileSync(rec.briefPath, 'utf8').slice(0, 8000);
      const hasPrinciples = /## 思维准则/.test(text);
      const isOrch = /role-orchestrator|你是[^\n]{0,12}总管/.test(text);
      const isSingle = /role-single|你是这单的负责人/.test(text);
      if (isOrch || isSingle) {
        const ver = hasPrinciples ? 'v1' : 'legacy';
        return `${ver}/${isOrch ? 'role-orchestrator' : 'role-single'}`;
      }
    } catch { /* ignore */ }
  }
  const route = rec.route ?? brief.route ?? rec.model ?? '';
  if (route === 'agy' || route === 'kollab-gateway-copy') return 'copy/voice';
  if (rec.review) return 'direct/review';
  return null;
}

function resolveReroute(rec, brief, meta, prev, executor) {
  const explicit = rec.reroute ?? brief.reroute ?? meta.reroute_reason;
  if (explicit) return safeTag(explicit, 64);
  if (meta.fallback_deviation) return 'quota-fallback';
  if (rec.fallbackWarning) return 'env-fallback';
  if (prev && prev.executor && prev.executor !== executor) {
    return prev.failure ? `relaunch-after-${prev.failure}` : `executor-switch:${prev.executor}->${executor}`;
  }
  return null;
}

function firstMeaningfulLines(text, maxLines = 2) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^#{1,6}\s/.test(l) && !/^---+$/.test(l) && !/^```/.test(l))
    .slice(0, maxLines)
    .join(' ');
}

function extractConclusionSummary(rec, report, result, useReport) {
  if (useReport && report) {
    const line = conclusionLine(report);
    if (line) return redactLedgerText(line, 240);
  }
  if (rec.reportConclusion) return redactLedgerText(rec.reportConclusion, 240);
  if (result) {
    const line = conclusionLine(result) || firstMeaningfulLines(result, 2);
    if (line) return redactLedgerText(line, 240);
  }
  return null;
}

function extractFailureEvidence(rec, { brief, verdict, outcome, logTail, conclusionSummary, result, yielded }) {
  if (outcome === 'complete' || outcome === 'handoff') return null;
  const failureReport = brief.failureReport ?? {};
  const candidates = [];
  if (rec.agyError) candidates.push(rec.agyError);
  const agyLogErr = agyLogErrorLines(logTail);
  if (agyLogErr) candidates.push(agyFatalError(agyLogErr) || agyLogErr);
  if (rec.error) candidates.push(rec.error);
  if (failureReport.error) candidates.push(failureReport.error);
  if (rec.stopReason) candidates.push(rec.stopReason);
  if (brief.verdictNote) candidates.push(brief.verdictNote);
  if (rec.continueStop ?? brief.continueStop) candidates.push(rec.continueStop ?? brief.continueStop);
  if (yielded?.type === 'blocked') candidates.push(`blocked(${yielded.need || 'unknown'}): ${yielded.what || ''}`);
  else if (yielded?.type === 'park') candidates.push(`park(${parkWaitReason(yielded.until)})`);
  const stderrText = String(failureReport.stderr || rec.stderr || '').trim();
  if (stderrText) {
    const lines = stderrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length) candidates.push(lines.slice(-2).join(' | '));
  }
  if (conclusionSummary) candidates.push(conclusionSummary);
  if (result) {
    const lines = String(result).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length) candidates.push(lines.slice(-2).join(' | '));
  }
  for (const c of candidates) {
    const cleaned = redactLedgerText(c, 300);
    if (cleaned) return cleaned;
  }
  return redactLedgerText(`status=${rec.status ?? 'unknown'} verdict=${verdict ?? 'unknown'} exit=${rec.exitCode ?? '?'}`, 300);
}

/** 报告「结论」首句的口径:完成 / 部分(含未完成、局部、阻塞) / 失败;读不出返回 null。 */
export function conclusionOutcome(text) {
  const s = String(text ?? '').replace(/^[\s*_`>#-]+/, '');
  if (/^(?:仍为?)?(?:部分完成|未完成|仍未|局部|范围缩小|阻塞|受阻|需裁定|未达成)/.test(s)) return 'partial';
  if (/^失败/.test(s)) return 'failed';
  if (/^(?:已)?完成/.test(s)) return 'complete';
  return null;
}

const safeRead = (path, max = 1_000_000) => {
  try { return path && existsSync(path) ? readFileSync(path, 'utf8').slice(-max) : ''; } catch { return ''; }
};

const REVIEW_TOKEN = /^(?:re)?review\d*$|^recheck\d*$|^rv\d*$/i;
/** 由复核单名字推测被复核的任务名:去掉 review/recheck/rv 词与末尾的轮次(r2、r3)。 */
export function guessMakerName(name) {
  const tokens = String(name ?? '').split(/[-_.]/).filter(Boolean);
  const i = tokens.findIndex(t => REVIEW_TOKEN.test(t));
  if (i < 0) return null;
  const kept = tokens.filter((_, j) => j !== i);
  while (kept.length > 1 && /^r\d+$/i.test(kept[kept.length - 1])) kept.pop();
  return kept.length ? kept.join('-') : null;
}

const tilde = p => (p && p.startsWith(homedir() + '/') ? '~' + p.slice(homedir().length) : p ?? null);
const startMs = row => Date.parse(row.startedAt) || 0;

function legacyTaskId(row) {
  return `legacy:${row.date || 'unknown'}:${row.name || row.runId}:${row.runId}`;
}

function sameTaskByName(prev, row) {
  if (!prev) return false;
  if ((prev.type === 'review') !== (row.type === 'review')) return false;
  if (row.report && prev.report && row.report === prev.report) return true;
  if (prev.outcome && prev.outcome !== 'complete') return true;
  const gap = Math.abs(startMs(row) - startMs(prev));
  return gap <= SAME_NAME_TASK_WINDOW_MS;
}

function summarizeTaskRuns(taskId, runs) {
  const ordered = [...runs].sort((a, b) => startMs(a) - startMs(b) || String(a.runId).localeCompare(String(b.runId)));
  const executors = [];
  let totalDurationSec = 0;
  let totalContinues = 0;
  for (const r of ordered) {
    const ex = r.executor || 'unknown';
    if (!executors.includes(ex)) executors.push(ex);
    if (typeof r.durationSec === 'number' && Number.isFinite(r.durationSec) && r.durationSec >= 0) {
      totalDurationSec += r.durationSec;
    }
    if (typeof r.continues === 'number' && Number.isFinite(r.continues) && r.continues > 0) {
      totalContinues += r.continues;
    }
  }
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  return {
    taskId,
    firstOutcome: first?.outcome ?? null,
    finalOutcome: last?.outcome ?? null,
    runCount: ordered.length,
    totalDurationSec,
    totalContinues,
    executors,
    firstRunId: first?.runId ?? null,
    lastRunId: last?.runId ?? null,
    switched: executors.length > 1,
  };
}

/** 内存索引:去重、任务归并、找同名上一个 run、给复核单找被复核任务及 maker taskId。回填与实时写入共用。 */
export class LedgerIndex {
  constructor(rows = []) {
    this.byId = new Map();
    this.byName = new Map();
    this.byTaskId = new Map();
    this.resolvedTaskIds = new Map();
    const sorted = [...rows].sort((a, b) => startMs(a) - startMs(b));
    sorted.forEach(row => this.add(row));
  }
  has(runId) { return this.byId.has(runId); }
  taskIdOf(row) {
    if (!row) return null;
    if (row.taskId) return row.taskId;
    if (this.resolvedTaskIds.has(row.runId)) return this.resolvedTaskIds.get(row.runId);
    const parent = (row.prevRunId && this.byId.get(row.prevRunId)) || null;
    if (parent) {
      const tid = this.taskIdOf(parent);
      this.resolvedTaskIds.set(row.runId, tid);
      return tid;
    }
    const tid = legacyTaskId(row);
    this.resolvedTaskIds.set(row.runId, tid);
    return tid;
  }
  add(row) {
    this.byId.set(row.runId, row);
    const list = this.byName.get(row.name) ?? [];
    list.push(row);
    this.byName.set(row.name, list);
    let tid = row.taskId;
    if (!tid) {
      const parent = (row.prevRunId && this.byId.get(row.prevRunId)) || this.prevOf(row);
      tid = (parent && sameTaskByName(parent, row)) ? this.taskIdOf(parent) : legacyTaskId(row);
    }
    this.resolvedTaskIds.set(row.runId, tid);
    const tlist = this.byTaskId.get(tid) ?? [];
    tlist.push(row);
    this.byTaskId.set(tid, tlist);
  }
  /** 同名且更早开始的最近一个 run(relaunch/续跑的上一个)。 */
  prevOf(row) {
    return (this.byName.get(row.name) ?? []).filter(r => r.runId !== row.runId && startMs(r) < startMs(row))
      .sort((a, b) => startMs(b) - startMs(a))[0] ?? null;
  }
  /** 从同名前缀推测被复核任务:先精确同名,再去掉末尾 -<数字> 重跑后缀,再唯一的「候选名-」前缀;只认更早开始、且自己不是复核的任务。 */
  makerNameFor(row) {
    const guess = guessMakerName(row.name);
    if (!guess) return null;
    const earlier = name => (this.byName.get(name) ?? []).some(r => r.type !== 'review' && startMs(r) < startMs(row));
    if (earlier(guess)) return guess;
    const stripped = guess.replace(/-\d+$/, '');
    if (stripped !== guess && earlier(stripped)) return stripped;
    const prefixed = [...this.byName.keys()].filter(n => n.startsWith(guess + '-') && earlier(n));
    if (prefixed.length === 1) return prefixed[0];
    if (stripped !== guess) {
      const strippedPrefixed = [...this.byName.keys()].filter(n => n.startsWith(stripped + '-') && earlier(n));
      if (strippedPrefixed.length === 1) return strippedPrefixed[0];
    }
    return null;
  }
  /** 找到被复核任务的最近一次更早运行，以获取 maker 的 taskId / runId / executor。 */
  makerRunFor(makerName, beforeMs, explicitTaskId = null) {
    if (explicitTaskId) {
      const byTask = (this.byTaskId.get(explicitTaskId) ?? [])
        .filter(r => r.type !== 'review' && (!beforeMs || startMs(r) <= beforeMs))
        .sort((a, b) => startMs(b) - startMs(a));
      if (byTask.length) return byTask[0];
    }
    if (!makerName) return null;
    const exact = (this.byName.get(makerName) ?? [])
      .filter(r => r.type !== 'review' && (!beforeMs || startMs(r) < beforeMs))
      .sort((a, b) => startMs(b) - startMs(a));
    return exact[0] ?? null;
  }
}

function metaOf(rec) {
  try {
    const path = rec.briefPath?.replace(/\.md$/, '.json');
    return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  } catch { return {}; }
}

/** 由一条已到终态的 run 记录生成一行账本。useReport=false 时不读共享的 REPORT 文件(它可能已被后来的 run 改写)。 */
export function buildRow(rec, index, { useReport = true, backfilled = false } = {}) {
  const meta = metaOf(rec);
  const brief = rec.brief && !Array.isArray(rec.brief) ? rec.brief : {};
  const verdict = rec.verdict ?? brief.verdict ?? null;
  const name = rec.name ?? (rec.briefPath ? rec.briefPath.split('/').pop().replace(/(\.brief)?\.md$/, '') : rec.runId);
  const result = safeRead(rec.resultPath, 200_000);
  const report = useReport ? safeRead(rec.reportPath) : '';
  const logTail = safeRead(rec.logPath, 6000);
  const section = /^##\s*结论[ \t]*\n+([^\n]{0,200})/m.exec(report);
  const concluded = conclusionOutcome(rec.reportConclusion ?? section?.[1]);
  const pending = brief.pending ?? rec.pending ?? 'none';
  const historical = backfilled && brief.pending === undefined && rec.pending === undefined;
  const outcome = historical && verdict !== 'stopped' ? concluded ?? outcomeFor(verdict, pending) : outcomeFor(verdict, pending);
  const trailer = parseExplicitTrailer(report) ?? parseExplicitTrailer(result) ?? parseTrailer(report) ?? parseTrailer(result);
  const hasReviewName = Boolean(guessMakerName(name));
  const isReview = meta.type === 'review'
    || Boolean(rec.review || meta.review || meta.for)
    || (!meta.type && hasReviewName);
  const executor = executorOf(rec.model, brief.resolvedModel);
  const route = rec.route ?? brief.route ?? rec.model ?? null;
  const timeline = timelineFile(rec.logPath);
  const toolCalls = Number.isFinite(rec.toolCalls) ? rec.toolCalls
    : Number.isFinite(brief.toolCalls) ? brief.toolCalls
    : countLogToolCalls(rec.logPath);
  const externalWait = resolveExternalWait(rec, brief, pending, timeline);
  const acceptance = resolveAcceptance(rec, brief, report, useReport);
  const promptTemplate = resolvePromptTemplate(rec, brief, meta);
  const conclusionSummary = extractConclusionSummary(rec, report, result, useReport);
  const yielded = readYieldFile(rec);
  const legacyFailure = classifyFailure(rec);
  const failureReason = classifyFailureReason(rec, {
    toolCalls, acceptance, externalWait, report, result, conclusionSummary, outcome,
  });
  const failureCategory = failureCategoryOf(failureReason, legacyFailure, outcome);
  const failureEvidence = extractFailureEvidence(rec, {
    brief, verdict, outcome, logTail, conclusionSummary, result, yielded,
  });
  const date = localDate(rec.startedAt);
  const row = {
    v: LEDGER_VERSION, runId: rec.runId, taskId: null, name,
    date, startedAt: rec.startedAt, finishedAt: rec.finishedAt ?? null,
    durationSec: rec.finishedAt ? Math.round((Date.parse(rec.finishedAt) - Date.parse(rec.startedAt)) / 1000) : null,
    executor, family: rec.family ?? brief.family ?? executor, model: brief.resolvedModel ?? rec.resolvedModel ?? rec.model, route,
    effort: rec.tier ?? brief.effort ?? (rec.max || meta.max ? 'max' : rec.xhigh || meta.xhigh ? 'xhigh' : rec.high || meta.high ? 'high' : rec.low || meta.low ? 'low' : executor === 'gemini' ? 'xhigh' : null),
    level: meta.level ?? null,
    ...(meta.scenes?.length ? { scenes: meta.scenes, project: tilde(meta.project) } : {}),
    orderOverride: meta.order_override ?? null,
    fallbackDeviation: meta.fallback_deviation ?? null,
    localReason: meta.local_reason ?? null,
    type: meta.type ?? (isReview ? 'review' : /orchestrat/i.test(name) ? 'orchestrate' : 'work'),
    status: rec.status, verdict, outcome, pending,
    noProgress: /无进展|无新证据/.test(rec.continueStop ?? brief.continueStop ?? ''),
    failure: legacyFailure,
    failureReason,
    failureCategory,
    conclusionSummary,
    failureEvidence,
    toolCalls,
    externalWait,
    acceptance,
    promptTemplate,
    reroute: null,
    continues: rec.continueCount ?? 0,
    prevRunId: null, prevExecutor: null, prevFailure: null,
    task: null,
    reviewOf: null, reviewOfTaskId: null, reviewOfRunId: null, reviewOfExecutor: null, pairSource: null,
    blockers: trailer?.blockers ?? null, reviewVerdict: trailer?.verdict ?? null,
    report: tilde(rec.reportPath),
    tokens: rec.usage?.total?.totalTokens ?? null, costUsd: rec.totalCostUsd ?? brief.totalCostUsd ?? null,
    backfilled,
    ...timeline,
  };
  const resumedRow = rec.resumedFrom ? index.byId.get(rec.resumedFrom) ?? null : null;
  const prev = resumedRow || index.prevOf(row);
  if (prev) Object.assign(row, { prevRunId: prev.runId, prevExecutor: prev.executor, prevFailure: prev.failure });
  const explicitTaskId = meta.task_id ?? rec.taskId ?? null;
  let taskId = explicitTaskId;
  if (!taskId && resumedRow) taskId = index.taskIdOf(resumedRow);
  if (!taskId && prev && sameTaskByName(prev, row)) taskId = index.taskIdOf(prev);
  if (!taskId) taskId = `task-${date.replace(/-/g, '')}-${name}-${String(rec.runId).slice(-8)}`;
  row.taskId = taskId;
  const priorTaskRuns = (index.byTaskId.get(taskId) ?? []).filter(r => r.runId !== row.runId);
  row.task = summarizeTaskRuns(taskId, [...priorTaskRuns, row]);
  row.reroute = resolveReroute(rec, brief, meta, prev, executor);
  const linkReview = row.type === 'review' || Boolean(meta.for || meta.for_task_id) || (hasReviewName && Boolean(trailer));
  if (linkReview) {
    const maker = meta.for ?? index.makerNameFor(row);
    const makerRun = index.makerRunFor(maker, startMs(row), meta.for_task_id ?? null);
    const makerName = maker ?? makerRun?.name ?? null;
    const makerTaskId = meta.for_task_id ?? (makerRun ? index.taskIdOf(makerRun) : null);
    if (makerName || makerTaskId) {
      Object.assign(row, {
        reviewOf: makerName,
        reviewOfTaskId: makerTaskId,
        reviewOfRunId: makerRun?.runId ?? null,
        reviewOfExecutor: makerRun?.executor ?? null,
        pairSource: (meta.for || meta.for_task_id) ? 'explicit' : 'inferred',
      });
    }
  }
  return row;
}

/** 按任务 ID 聚合账本行（兼容 v1 旧记录），输出任务级清单与复核关联统计。 */
export function aggregateTasks(rows = []) {
  const deduped = new Map();
  for (const row of rows) {
    if (row?.runId) deduped.set(row.runId, row);
  }
  const ordered = [...deduped.values()].sort((a, b) => startMs(a) - startMs(b) || String(a.runId).localeCompare(String(b.runId)));
  const index = new LedgerIndex(ordered);
  const tasks = [];
  for (const [taskId, runs] of index.byTaskId.entries()) {
    const summary = summarizeTaskRuns(taskId, runs);
    const first = runs[0];
    const last = runs[runs.length - 1];
    const isReview = runs.some(r => r.type === 'review' || Boolean(r.reviewOf || r.reviewOfTaskId)
      || (Boolean(guessMakerName(r.name)) && r.reviewVerdict != null));
    const finalFailureCategory = last.failureCategory ?? failureCategoryOf(last.failureReason, last.failure, last.outcome);
    tasks.push({
      ...summary,
      name: last.name || first.name,
      type: isReview ? 'review' : (last.type || 'work'),
      isReview,
      firstDate: first.date || null,
      lastDate: last.date || null,
      firstExecutor: first.executor || 'unknown',
      finalExecutor: last.executor || 'unknown',
      finalFailureCategory,
      finalFailureReason: last.failureReason ?? null,
      reviewOf: last.reviewOf ?? runs.find(r => r.reviewOf)?.reviewOf ?? null,
      reviewOfTaskId: last.reviewOfTaskId ?? runs.find(r => r.reviewOfTaskId)?.reviewOfTaskId ?? null,
      reviewVerdict: last.reviewVerdict ?? null,
      blockers: last.blockers ?? null,
      runs,
    });
  }
  return { tasks, index };
}

function localDate(iso) {
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function isLedgerRun(rec) {
  return Boolean(rec?.detach && TERMINAL.has(rec.status) && !NOISE_MODELS.has(rec.model));
}

export function appendRows(rows, path = ledgerPath()) {
  if (!path || !rows.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

/** 实时写入口:run 到终态时调用。已有同 runId 的行就不再写;任何失败都吞掉。 */
export function recordRun(rec) {
  try {
    const path = ledgerPath();
    if (!path || !isLedgerRun(rec)) return;
    const index = new LedgerIndex(readLedger(path));
    if (index.has(rec.runId)) return;
    const row = buildRow(rec, index);
    appendRows([row], path);
    recordQuotaOrder(rec, row); // 额度类失败自动记进调遣令(内部吞掉所有错误)
  } catch { /* 账本写不了不影响任务本身 */ }
}

/**
 * 回填:按开始时间顺序处理所有终态记录,窗口内且账本里还没有的追加成 backfilled:true 的行。
 * 窗口外的记录只进内存索引(用来找同名上一个 run),不写盘。重复运行不会产生重复行。
 */
export function backfill(records, { days = 14, path = ledgerPath(), now = Date.now(), dryRun = false } = {}) {
  const existing = readLedger(path);
  const index = new LedgerIndex(existing);
  const terminal = records.filter(isLedgerRun).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const lastByReport = new Map(terminal.filter(r => r.reportPath).map(r => [r.reportPath, r.runId]));
  const cutoff = now - days * 86400_000;
  const fresh = [];
  for (const rec of terminal) {
    if (index.has(rec.runId)) continue;
    const row = buildRow(rec, index, { useReport: lastByReport.get(rec.reportPath) === rec.runId, backfilled: true });
    index.add(row);
    if (Date.parse(rec.startedAt) >= cutoff) fresh.push(row);
  }
  if (!dryRun) appendRows(fresh, path);
  return { scanned: terminal.length, existing: existing.length, added: fresh.length };
}
