// 账本 v2: 每个 run 到终态时追加一行 JSON 到 ~/.agent-fleet/ledger.jsonl(按大小分卷、只追加、不改旧 run 记录),
// 保留任务级归并(taskId + task 累计快照)、必填且分类的失败原因、复核到 maker 任务 ID 的关联、
// 脱敏结论与失败证据摘要，供 `fleet-go stats` / `fleet-go score` 统计。
//
// 不放任务正文、完整结果正文、凭据、用户标识。写账本失败一律吞掉，不能影响任务本身的结果。
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { acceptanceResult, conclusionLine, outcomeFor, reviewConclusion } from './verdict.mjs';
import { requestLines } from './requests.mjs';
import { runsDir } from './progress.mjs';
import { timelineFile } from './timeline.mjs';
import { recordQuotaOrder } from './order-hook.mjs';
import { redactEvidence } from './brief.mjs';
import { NO_PROGRESS_STOP, parkWaitReason } from './code-continue.mjs';
import { COPY_VOICE_MODELS } from './copy-voice.mjs';
import { channelInfoOfModel, isAgyHeliumModel } from './executor-caps.mjs';
import {
  FAILURE_CATEGORIES,
  VALID_FAILURE_CODES,
  categoryForCode,
  legacyFailureForCode,
  extractFailureSignal,
  classifyMachineError,
} from './failure-signal.mjs';

export const LEDGER_VERSION = 2;
export { FAILURE_CATEGORIES };
const TERMINAL = new Set(['done', 'failed', 'stopped', 'blocked']);
// 测试用的 mock 与 run-many 批量父记录不是真实执行者,不进账本。
const NOISE_MODELS = new Set(['mock', 'run-many']);

/** 账本路径。显式给了 AGENT_FLEET_LEDGER 就用它;测试挪走了 runs 目录而没给账本路径时不写,免得污染真账本。 */
export function ledgerPath() {
  if (process.env.AGENT_FLEET_LEDGER) return process.env.AGENT_FLEET_LEDGER;
  return process.env.AGENT_FLEET_RUNS_DIR ? null : join(homedir(), '.agent-fleet', 'ledger.jsonl');
}

function segments(path) {
  const dir = path + '.archive';
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort().map(name => join(dir, name)) : [];
}

export function readLedger(path = ledgerPath(), names) {
  if (!path) return [];
  // Rotation only adds unique segments. Retry if one appeared during the read.
  for (;;) {
    const files = segments(path);
    const rows = [];
    for (const file of [...files, path]) {
      let text;
      try { text = readFileSync(file, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT' && file === path) continue; throw error; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        // 排期只用少量单名。标准行先筛名字，旧格式仍走完整解析。
        if (names) {
          const name = line.match(/^\{"v":\d+,"runId":"[^"]*",(?:"taskId":"[^"]*",)?"name":"([\w.-]+)"/)?.[1];
          if (name && !names.has(name)) continue;
        }
        try { const row = JSON.parse(line); if (!names || names.has(row?.name)) rows.push(row); } catch { /* 跳过坏行 */ }
      }
    }
    if (files.length === segments(path).length) return rows;
  }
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
  if (/luna/.test(m)) return 'luna';
  if (/astra/.test(m)) return 'astra';
  if (/sol/.test(m)) return 'sol';
  const legacyGpt = /\bgpt-[\d.]+-([a-z]+)\b/i.exec(m);
  if (legacyGpt) return legacyGpt[1].toLowerCase();
  if (/^opencode:/.test(m)) return 'opencode';
  if (/^gemini-app:/.test(m)) return 'gemini-app';
  if (/^agy(?::|\s|$|-)/.test(m)) return 'gemini-sub';
  if (/^gemini-4-(?:neon|carbon|hydrogen)-(?:low|medium|high|xhigh)$/i.test(String(model).trim())) return 'gemini-sub';
  if (/grok/.test(m)) return 'grok';
  if (isAgyHeliumModel(model)) return 'gemini-sub';
  if (/^apily-|gemini/.test(m)) return 'gemini';
  const claude = /claude-(haiku|sonnet|opus|fable)/.exec(m);
  if (claude) return claude[1];
  if (/jev/.test(m)) return 'jev';
  return String(model) || 'unknown';
}

const NON_TOOL_ROUTES = new Set(['agy', 'jev']);
const REFUSAL_NON_TOOL_ROUTES = new Set(NON_TOOL_ROUTES);
const REFUSAL_NON_REFUSAL_REASONS = new Set([
  'quota', 'capacity', 'auth', 'env-tool', 'env-location', 'network', 'timeout', 'output-limit',
  'stopped', 'external-wait', 'zombie', 'program-bug', 'empty-result', 'unknown',
]);
const TOOL_ITEM_RE = /^(?:commandExecution|mcpToolCall|dynamicToolCall|fileChange|webSearch|collabAgentToolCall|command_execution|mcp_tool_call|dynamic_tool_call|file_change|web_search|collab_agent_tool_call)$/;
// 报告结论首行约定的单一判定词（不扫正文关键词）。
const BRIEF_UNCLEAR_HEAD_WORD = /^需裁定(?:$|[：:，,。\s（(])/;

/**
 * 单行拒做 / 疑似拒做判定（供 `classifyRefusalRows` 任务级判定复用）：
 * - 'refusal'：明确结构化拒做（failureReason === 'refusal'）。
 * - 'suspected'：疑似拒做（零工具且有文字回复）：
 *   排除纯文本无工具路由、进程/SDK 报错（verdict === 'fail'）、停止/换棒终态（stopped/handoff）
 *   以及明确的非拒做技术/外部原因；
 *   严格要求零工具（`toolCalls === 0`，或未记录 `toolCalls` 且 `failureReason === 'zero-tool'`）
 *   且有文字回复（`conclusionSummary` 非空，或 `failureReason === 'zero-tool'` 且 `failureEvidence` 非空）。
 * - null：非拒做。
 */
export function classifyRefusalRow(row) {
  if (!row || typeof row !== 'object') return null;
  const reason = row.failureReason ?? null;
  if (reason === 'refusal') return 'refusal';
  const route = String(row.route ?? '').trim();
  if (route && REFUSAL_NON_TOOL_ROUTES.has(route)) return null;
  if (row.verdict === 'fail' || row.outcome === 'stopped' || row.outcome === 'handoff') return null;
  if (reason && REFUSAL_NON_REFUSAL_REASONS.has(reason)) return null;
  const zeroTool = row.toolCalls === 0 || (row.toolCalls == null && reason === 'zero-tool');
  if (!zeroTool) return null;
  const textReply = String(row.conclusionSummary ?? '').trim();
  if (textReply) return 'suspected';
  if (reason === 'zero-tool' && String(row.failureEvidence ?? '').trim()) return 'suspected';
  return null;
}

/**
 * 统一的任务级拒做 / 疑似拒做判定（单处定义，供 `fleet refusals` 与 `fleet-go` 拒做门禁共用）：
 * 按 `taskId`（缺省时按 `name`）分组，组内按 `startedAt` 升序排列：
 * - 明确拒做（`failureReason === 'refusal'`）始终返回 `'refusal'`，不受此前运行影响。
 * - 疑似拒做（零工具且有文字回复）若同一任务更早的运行已有 `toolCalls > 0`，
 *   说明任务已动过工具（常见于完成后再次唤醒只回话），不算疑似，返回 `null`。
 * 返回与输入 `rows` 等长、下标一一对应的判定数组。
 */
export function classifyRefusalRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const results = new Array(rows.length).fill(null);
  const groups = new Map();
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const taskId = typeof row?.taskId === 'string' && row.taskId.trim() ? row.taskId.trim() : null;
    const name = typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : null;
    const key = taskId ? `task:${taskId}` : (name ? `name:${name}` : `row:${idx}`);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({ row, idx });
  }
  for (const entries of groups.values()) {
    entries.sort((a, b) => (Date.parse(a.row?.startedAt) || 0) - (Date.parse(b.row?.startedAt) || 0));
    let hadToolUse = false;
    for (const { row, idx } of entries) {
      const kind = classifyRefusalRow(row);
      if (kind === 'refusal') results[idx] = 'refusal';
      else if (kind === 'suspected') results[idx] = hadToolUse ? null : 'suspected';
      if (typeof row?.toolCalls === 'number' && Number.isFinite(row.toolCalls) && row.toolCalls > 0) {
        hadToolUse = true;
      }
    }
  }
  return results;
}

/** 失败原因分类(旧兼容字段):纯映射自结构化 classifyFailureReason,不扫自由文本/stdout/日志;成功与部分完成不分类。 */
export function classifyFailure(rec) {
  const verdict = rec?.verdict ?? rec?.brief?.verdict;
  if (verdict === 'ok' || verdict === 'partial') return null;
  const reason = classifyFailureReason(rec);
  return reason ? legacyFailureForCode(reason) : null;
}

/** 把细粒度 failureReason / 旧 failure / outcome 映射到 8+1 个任务级失败大类。 */
export function failureCategoryOf(reason, legacyFailure = null, outcome = null) {
  if (outcome === 'complete' || outcome === 'handoff') return null;
  if (reason && VALID_FAILURE_CODES.has(reason)) return categoryForCode(reason);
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

/**
 * 结构化失败/未达标原因判定（零自由文本猜测）：
 * 只读 runner/verdict/detach 写入的 failureSignal 及明确结构化状态字段
 * （abnormalExit、status/verdict/stopped、yield、externalWait、httpStatus/errorObject 机器码、
 * hasControlTokens、subtype、verdictReason、stopReason、zeroToolStreak、acceptance、noProgress、toolCalls）。
 * 拿不到结构化信号一律记 unknown，绝不扫 stderr、stdout、模型正文、工具输出或进度流。
 */
export function classifyFailureReason(rec, {
  toolCalls = null, acceptance = null, externalWait = null,
  report = '', conclusionSummary = null, outcome = null,
} = {}) {
  const brief = rec?.brief && !Array.isArray(rec.brief) ? rec.brief : {};
  const verdict = rec?.verdict ?? brief.verdict ?? null;
  const pending = brief.pending ?? rec?.pending ?? 'none';
  if (outcome === 'complete' || outcome === 'handoff') return null;
  if (outcome == null && verdict === 'ok' && pending === 'none' && !externalWait?.waiting) return null;

  // 1. 优先消费源头结构化失败信号（runner / verdict / detach 在失败源头写入）
  const signal = extractFailureSignal(rec, brief);
  if (signal && signal.code !== 'unknown') return signal.code;

  const yielded = readYieldFile(rec);
  const failureReport = brief.failureReport ?? {};
  const conclusion = String(conclusionSummary ?? (report ? conclusionLine(report) : '') ?? '').trim();

  // 2. 明确结构化状态字段（不含任何自由文本正则扫描）
  if (rec?.abnormalExit === true) return 'zombie';
  if (rec?.status === 'stopped' || verdict === 'stopped' || brief.stopped === true) return 'stopped';
  if (yielded?.type === 'blocked') {
    if (yielded.external) return 'external-wait';
    if (yielded.need === 'auth' || yielded.need === 'access') return 'auth';
    if (yielded.need === 'input') return 'brief-unclear';
    return 'external-wait';
  }
  if (externalWait?.waiting || pending === 'external' || pending === 'downstream'
    || yielded?.type === 'park' || yielded?.external) {
    return 'external-wait';
  }

  // 3. 机器字段（数字 HTTP 状态 / 白名单 errorObject.code|type）
  const machineCode = classifyMachineError({
    httpStatus: failureReport.httpStatus ?? rec?.httpStatus,
    errorObject: failureReport.errorObject ?? rec?.errorObject,
  });
  if (machineCode) return machineCode;

  // 4. verdict / 协议结构化字段
  if (brief.hasControlTokens === true) return 'control-token';
  if (brief.subtype === 'error_max_turns') return 'max-turns';
  if (brief.verdictReason && VALID_FAILURE_CODES.has(brief.verdictReason) && brief.verdictReason !== 'unknown') {
    return brief.verdictReason;
  }
  if (rec?.stopReason === 'refusal' || brief.stopReason === 'refusal') return 'refusal';
  if ((rec?.zeroToolStreak ?? brief.zeroToolStreak ?? 0) >= 1) return 'zero-tool';
  if (acceptance && (acceptance.failed > 0 || acceptance.missing > 0)) return 'acceptance-gap';
  if (rec?.noProgress === true || brief.noProgress === true || (rec?.continueStop ?? brief.continueStop) === NO_PROGRESS_STOP) {
    return 'acceptance-gap';
  }
  if (BRIEF_UNCLEAR_HEAD_WORD.test(conclusion)) return 'brief-unclear';

  const route = rec?.route ?? brief.route ?? rec?.model ?? '';
  if (toolCalls === 0 && !NON_TOOL_ROUTES.has(route) && (verdict === 'fail' || verdict === 'suspect')) {
    return 'zero-tool';
  }
  if (verdict === 'suspect') return 'suspect';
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
  if (rec.review) return 'direct/review';
  if (route === 'agy' || COPY_VOICE_MODELS.has(route)) return 'copy/voice';
  return null;
}

function resolveReroute(rec, brief, meta, prev, executor) {
  const rawReroute = rec.rerouteReason
    ?? (typeof rec.reroute === 'string'
      ? rec.reroute
      : (rec.reroute && typeof rec.reroute === 'object'
        ? (rec.reroute.ledgerNote ?? (rec.reroute.candidate?.label ? `排队改道→${rec.reroute.candidate.label}` : null))
        : null))
    ?? brief.reroute
    ?? meta.reroute_reason;
  if (rawReroute) return safeTag(rawReroute, 120);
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

function extractFailureEvidence(rec, { brief, verdict, outcome, conclusionSummary, yielded, signal }) {
  if (outcome === 'complete' || outcome === 'handoff') return null;
  const failureReport = brief.failureReport ?? {};
  const candidates = [];
  if (signal?.raw) candidates.push(signal.raw);
  if (rec.error) candidates.push(rec.error);
  if (failureReport.error) candidates.push(failureReport.error);
  if (failureReport.httpStatus !== undefined && failureReport.httpStatus !== null) {
    candidates.push(`HTTP ${failureReport.httpStatus}${failureReport.errorObject ? ` ${JSON.stringify(failureReport.errorObject)}` : ''}`);
  } else if (failureReport.errorObject) {
    candidates.push(JSON.stringify(failureReport.errorObject));
  }
  if (rec.stopReason) candidates.push(rec.stopReason);
  if (brief.verdictNote) candidates.push(brief.verdictNote);
  if (rec.continueStop ?? brief.continueStop) candidates.push(rec.continueStop ?? brief.continueStop);
  if (yielded?.type === 'blocked') candidates.push(`blocked(${yielded.need || 'unknown'}): ${yielded.what || ''}`);
  else if (yielded?.type === 'park') candidates.push(`park(${parkWaitReason(yielded.until)})`);
  if (conclusionSummary) candidates.push(conclusionSummary);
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
  if (prev.date && row.date && prev.date === row.date) return true;
  return false;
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
  const progress = requestLines(join(rec.logPath ? dirname(rec.logPath) : runsDir(), rec.runId + '.progress'))
    .filter(a => a?.kind === 'progress').map(({ id, at, text }) => ({ id, at, text: redactEvidence(text || '') }));
  const meta = metaOf(rec);
  const brief = rec.brief && !Array.isArray(rec.brief) ? rec.brief : {};
  const verdict = rec.verdict ?? brief.verdict ?? null;
  const name = rec.name ?? (rec.briefPath ? rec.briefPath.split('/').pop().replace(/(\.brief)?\.md$/, '') : rec.runId);
  const result = safeRead(rec.resultPath, 200_000);
  const report = useReport ? safeRead(rec.reportPath) : '';
  const section = /^##\s*结论[ \t]*\n+([^\n]{0,200})/m.exec(report);
  const concluded = conclusionOutcome(rec.reportConclusion ?? section?.[1]);
  const pending = brief.pending ?? rec.pending ?? 'none';
  const historical = backfilled && brief.pending === undefined && rec.pending === undefined;
  const partialDelivery = verdict === 'ok' && brief.remainingItems?.length > 0;
  const outcome = partialDelivery ? 'partial' : historical && verdict !== 'stopped' ? concluded ?? outcomeFor(verdict, pending) : outcomeFor(verdict, pending);
  const trailer = parseExplicitTrailer(report) ?? parseExplicitTrailer(result) ?? parseTrailer(report) ?? parseTrailer(result);
  const hasReviewName = Boolean(guessMakerName(name));
  const isReview = meta.type === 'review'
    || Boolean(rec.review || meta.review || meta.for)
    || (!meta.type && hasReviewName);
  const executor = executorOf(rec.model, brief.resolvedModel);
  const route = rec.route ?? brief.route ?? rec.model ?? null;
  const channelInfo = channelInfoOfModel(route || rec.model, brief.resolvedModel ?? rec.resolvedModel);
  const timeline = timelineFile(rec.logPath);
  const toolCalls = Number.isFinite(rec.toolCalls) ? rec.toolCalls
    : Number.isFinite(brief.toolCalls) ? brief.toolCalls
    : countLogToolCalls(rec.logPath);
  const externalWait = resolveExternalWait(rec, brief, pending, timeline);
  const acceptance = resolveAcceptance(rec, brief, report, useReport);
  const promptTemplate = resolvePromptTemplate(rec, brief, meta);
  const conclusionSummary = extractConclusionSummary(rec, report, result, useReport);
  const yielded = readYieldFile(rec);
  const signal = extractFailureSignal(rec, brief);
  const failureReason = partialDelivery ? null : classifyFailureReason(rec, {
    toolCalls, acceptance, externalWait, report, conclusionSummary, outcome,
  });
  const legacyFailure = (verdict === 'ok' || verdict === 'partial') ? null : (failureReason ? legacyFailureForCode(failureReason) : null);
  const failureCategory = partialDelivery ? null : failureCategoryOf(failureReason, legacyFailure, outcome);
  const failureEvidence = partialDelivery ? null : extractFailureEvidence(rec, {
    brief, verdict, outcome, conclusionSummary, yielded, signal,
  });
  const date = localDate(rec.startedAt);
  const row = {
    ...(progress.length && { progress }),
    v: LEDGER_VERSION, runId: rec.runId, taskId: null, name,
    date, startedAt: rec.startedAt, finishedAt: rec.finishedAt ?? null,
    ...(route === 'apily-neon' && brief.usage && { neonUsage: {
      input: brief.usage.input_tokens, cached: brief.usage.cache_read_input_tokens,
      cacheWrite: brief.usage.cache_creation_input_tokens, output: brief.usage.output_tokens,
    } }),
    ...(meta.neon_autocompact === true ? { neonAutocompact: true } : {}),
    ...(meta.rework_task_id ? { reworkOfTaskId: meta.rework_task_id } : {}),
    durationSec: rec.finishedAt ? Math.round((Date.parse(rec.finishedAt) - Date.parse(rec.startedAt)) / 1000) : null,
    executor, family: rec.family ?? brief.family ?? executor, model: brief.resolvedModel ?? rec.resolvedModel ?? rec.model, route,
    channel: channelInfo.channel, channelLabel: channelInfo.channelLabel,
    requested: safeTag(meta.requested_route ?? rec.requestedRoute ?? null, 120),
    effort: rec.tier ?? brief.effort ?? (rec.max || meta.max ? 'max' : rec.xhigh || meta.xhigh ? 'xhigh' : rec.high || meta.high ? 'high' : rec.low || meta.low ? 'low' : executor === 'gemini' ? 'high' : null),
    serviceTier: rec.serviceTier ?? brief.serviceTier ?? (meta.fast ? 'priority' : null),
    level: meta.level ?? null,
    ...(meta.scenes?.length ? { scenes: meta.scenes, project: tilde(meta.project) } : {}),
    ...(meta.preflow ? { preflow: meta.preflow, preflowMissing: Array.isArray(meta.preflow_missing) ? meta.preflow_missing : [] } : {}),
    ...(typeof meta.verify_missing === 'boolean' ? { verifyMissing: meta.verify_missing } : {}),
    orderOverride: meta.order_override ?? null,
    fallbackDeviation: meta.fallback_deviation ?? null,
    localReason: meta.local_reason ?? null,
    type: meta.type ?? (isReview ? 'review' : /orchestrat/i.test(name) ? 'orchestrate' : 'work'),
    status: rec.status, verdict: partialDelivery ? 'partial' : verdict, outcome, pending,
    ...(partialDelivery ? { remainingItems: brief.remainingItems } : {}),
    noProgress: Boolean(rec.noProgress || brief.noProgress || (rec.continueStop ?? brief.continueStop) === NO_PROGRESS_STOP),
    failure: legacyFailure,
    failureReason,
    failureCategory,
    failureSource: (outcome === 'complete' || outcome === 'handoff') ? null : (signal?.source ?? null),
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
    const finalFailureCategory = last.remainingItems?.length ? null : last.failureCategory ?? failureCategoryOf(last.failureReason, last.failure, last.outcome);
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
  // 混跑期间旧执行者只读原文件，移卷会丢失续跑关联。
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
