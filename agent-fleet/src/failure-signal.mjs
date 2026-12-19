// 统一的源头结构化失败信号（failureSignal）定义与 runner 侧错误通道分类器。
// 原则：
// 1. 分类只在源头（runner / verdict / detach）发生，且仅在明确失败时检查该层自己的错误通道
//    （退出码、HTTP 状态码、结构化 errorObject、CLI stderr / 协议错误事件），绝不扫 stdout、模型正文、工具输出或进度流。
// 2. 下游消费者（ledger.mjs、order-hook.mjs、order.py、mini.py、fleet-go stats）只读结构化字段；
//    拿不到结构化信号一律记 unknown，不从自由文本猜测。

import { redactEvidence } from './redact-evidence.mjs';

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

export const FAILURE_CODES = Object.freeze([
  'program-bug',
  'zombie',
  'quota',
  'capacity',
  'channel-unavailable',
  'auth',
  'env-location',
  'env-tool',
  'network',
  'timeout',
  'output-limit',
  'external-wait',
  'brief-unclear',
  'acceptance-gap',
  'zero-tool',
  'refusal',
  'control-token',
  'skill-intro',
  'max-turns',
  'empty-result',
  'suspect',
  'no-progress',
  'stopped',
  'unknown',
]);

const VALID_CATEGORIES = new Set(FAILURE_CATEGORIES);
export const VALID_FAILURE_CODES = new Set(FAILURE_CODES);

const CAPABILITY_CODES = new Set([
  'acceptance-gap',
  'zero-tool',
  'refusal',
  'control-token',
  'skill-intro',
  'max-turns',
  'empty-result',
  'suspect',
  'no-progress',
]);

/** 细粒度失败码 → 8+1 任务级失败大类。 */
export function categoryForCode(code) {
  const c = String(code || '').trim();
  if (c === 'program-bug' || c === 'zombie') return 'program-bug';
  if (c === 'quota' || c === 'capacity') return 'quota';
  if (c === 'auth' || c === 'channel-unavailable') return 'auth';
  if (c === 'env-tool' || c === 'env-location' || c === 'network' || c === 'timeout' || c === 'output-limit') return 'env-tool';
  if (c === 'external-wait') return 'external-wait';
  if (c === 'brief-unclear') return 'brief-unclear';
  if (CAPABILITY_CODES.has(c)) return 'executor-capability';
  if (c === 'stopped') return 'stopped';
  return 'unknown';
}

/** 细粒度失败码 → 旧兼容 failure 字段（供 fleet-go score 使用）。 */
export function legacyFailureForCode(code) {
  const c = String(code || '').trim();
  if (c === 'zombie') return 'zombie';
  if (c === 'quota') return 'quota';
  if (c === 'capacity') return 'capacity';
  if (c === 'auth' || c === 'channel-unavailable' || c === 'network' || c === 'timeout') return 'auth-gateway';
  if (c === 'stopped') return 'stopped';
  if (CAPABILITY_CODES.has(c)) return 'capability';
  return 'unknown';
}

/** 脱敏并压成单行，保证原始错误一行绝不携带凭据、密钥、令牌。 */
export function sanitizeRawError(value, max = 300) {
  if (value == null) return '';
  let text = typeof value === 'string' ? value : redactEvidence(value);
  for (const [name, secret] of Object.entries(process.env)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name) && secret?.length >= 4) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED_KEY]')
    .replace(/(\b[\w.-]+_(?:URL|DSN)["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]*:)[^\s/@]*@/gi, '$1[REDACTED]@')
    .replace(/\b(?:Bearer\s+|sk-)[\w.+/=-]+/gi, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

/** 构造规范的结构化失败信号对象。 */
export function makeFailureSignal({
  code = 'unknown',
  raw = '',
  source = 'unknown',
  httpStatus = undefined,
  resetAt = undefined,
  retryAfterSec = undefined,
} = {}) {
  const validCode = VALID_FAILURE_CODES.has(code) ? code : 'unknown';
  const category = categoryForCode(validCode);
  const cleanRaw = sanitizeRawError(raw, 300) || validCode;
  return {
    category,
    code: validCode,
    raw: cleanRaw,
    source: String(source || 'unknown'),
    ...(Number.isInteger(httpStatus) ? { httpStatus } : {}),
    ...(resetAt !== undefined && resetAt !== null && resetAt !== '' ? { resetAt } : {}),
    ...(typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec >= 0 ? { retryAfterSec } : {}),
  };
}

export function isFailureSignal(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    VALID_FAILURE_CODES.has(value.code) &&
    VALID_CATEGORIES.has(value.category),
  );
}

/** 从 rec / brief / failureReport 提取最具信息量的结构化失败信号（非 unknown 优先）。 */
export function extractFailureSignal(rec, brief = null) {
  const b = brief && !Array.isArray(brief)
    ? brief
    : (rec?.brief && !Array.isArray(rec.brief) ? rec.brief : null);
  const candidates = [
    rec?.failureSignal,
    b?.failureSignal,
    b?.failureReport?.failureSignal,
  ].filter(isFailureSignal);
  if (!candidates.length) return null;
  return candidates.find(s => s.code !== 'unknown') ?? candidates[0];
}

const MACHINE_REFUSAL_CODES = new Set(['content_policy_violation', 'content_filter', 'safety_filter', 'refusal']);
const MACHINE_QUOTA_CODES = new Set([
  'credit_balance_exhausted',
  'insufficient_quota',
  'billing_hard_limit',
  'usage_limit_reached',
  'usage_limit_exceeded',
]);
const MACHINE_CAPACITY_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'overloaded_error',
  'at_capacity',
]);
const MACHINE_CHANNEL_UNAVAILABLE_CODES = new Set(['model_not_found']);
const MACHINE_AUTH_CODES = new Set([
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'unauthenticated',
  'unrecognized_model',
  'unsupported_role',
]);
const MACHINE_TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'DEADLINE_EXCEEDED', 'AbortError']);
const MACHINE_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND',
  'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
]);
const MACHINE_ENV_TOOL_CODES = new Set(['ENOENT', 'ENOSPC', 'EADDRINUSE', 'EACCES']);

/** 纯机器字段分类（仅看数字 HTTP 状态、白名单错误码/类型、JS 内置异常类，绝不扫自由文本）。 */
export function classifyMachineError({ httpStatus, errorObject, errCode, errorInstance } = {}) {
  const codes = [
    errCode,
    errorObject?.code,
    errorObject?.type,
    errorObject?.status,
    errorObject?.error?.code,
    errorObject?.error?.type,
    errorObject?.error?.status,
  ].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());

  const lowerCodes = codes.map(c => c.toLowerCase());
  if (lowerCodes.some(c => MACHINE_REFUSAL_CODES.has(c))) return 'refusal';
  if (lowerCodes.some(c => MACHINE_QUOTA_CODES.has(c))) return 'quota';
  if (lowerCodes.some(c => MACHINE_CAPACITY_CODES.has(c))) return 'capacity';
  if (lowerCodes.some(c => MACHINE_CHANNEL_UNAVAILABLE_CODES.has(c))) return 'channel-unavailable';
  if (lowerCodes.some(c => MACHINE_AUTH_CODES.has(c))) return 'auth';
  if (codes.some(c => MACHINE_TIMEOUT_CODES.has(c))) return 'timeout';
  if (codes.some(c => MACHINE_NETWORK_CODES.has(c))) return 'network';
  if (codes.some(c => MACHINE_ENV_TOOL_CODES.has(c))) return 'env-tool';

  const status = Number.isInteger(httpStatus) ? httpStatus
    : Number.isInteger(errorObject?.http_status) ? errorObject.http_status
    : Number.isInteger(errorObject?.error_code) ? errorObject.error_code
    : Number.isInteger(errorObject?.status) ? errorObject.status
    : null;
  if (status === 402) return 'quota';
  if (status === 429 || status === 529) return 'capacity';
  if (status === 401 || status === 403) return 'auth';
  if (status === 504) return 'timeout';
  if (status === 502 || status === 503) return 'network';

  if (errorInstance && (
    errorInstance instanceof TypeError ||
    errorInstance instanceof ReferenceError ||
    errorInstance instanceof SyntaxError ||
    errorInstance instanceof RangeError
  )) {
    return 'program-bug';
  }
  return null;
}

/** 从 agy 自身错误通道解析最后一条结构化 AGY_ERROR JSON（忽略 error_id 等噪音字段）。 */
export function parseLastAgyErrorObject(errChannel) {
  const text = String(errChannel || '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*AGY_ERROR:\s*(\{.*\})\s*$/i);
    if (!m) continue;
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch { /* ignore malformed line */ }
  }
  return null;
}

/** 从 agy 自身错误通道提取最后一条致命错误行（只认行首 error: / AGY_ERROR:）。 */
export function lastAgyFatalLine(errChannel) {
  const text = String(errChannel || '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).filter(line => /^\s*(?:error:|AGY_ERROR:)/i.test(line));
  if (!lines.length) return '';
  const last = lines[lines.length - 1];
  const prev = lines.length >= 2 ? lines[lines.length - 2] : null;
  if (/^\s*AGY_ERROR:/i.test(last) && prev && /^\s*error:/i.test(prev)) {
    return `${prev}\n${last}`;
  }
  return last;
}

const AGY_LOCATION_RE = /user location is not supported|location_not_eligible|location is not eligible/i;
const AGY_QUOTA_RE = /RESOURCE_EXHAUSTED|quota|rate.?limit|exhausted|usage limit|(?:code|http|status)["\s:=]{0,4}429\b|\b429 too many/i;
const AGY_AUTH_RE = /\bUNAUTHENTICATED\b|\bPERMISSION_DENIED\b|not logged in|authentication required|login (?:required|expired)|invalid[_ ]api[_ ]key|unauthori[sz]ed|(?:code|http|status)["\s:=]{0,4}(?:401|403)\b/i;
const AGY_TIMEOUT_RE = /\b(?:DEADLINE_EXCEEDED|ETIMEDOUT|504)\b|timed?\s*out|timeout|超时/i;
const AGY_NETWORK_RE = /\b(?:UNAVAILABLE|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EPIPE|502|503)\b|fetch failed|socket hang up|network error|network issue|connection reset|connection dropped|broken pipe|(?::\s*|\bunexpected\s+)EOF\b/i;

/** 仅在 agy-runner 确定本单失败时调用：只看 agy 自身错误通道（stderr / result.error）。 */
export function classifyAgyFailureChannel(errChannel, { exitCode = null, timedOut = false, timeoutSec = null } = {}) {
  if (timedOut) {
    return makeFailureSignal({
      code: 'timeout',
      raw: timeoutSec ? `agy 超时 ${timeoutSec} 秒` : 'agy 超时',
      source: 'agy-runner',
    });
  }
  const text = String(errChannel || '').trim();
  if (exitCode === 75 && /^agy gate:/i.test(text)) {
    return makeFailureSignal({
      code: 'env-tool',
      raw: text,
      source: 'agy-gate',
    });
  }
  const agyObj = parseLastAgyErrorObject(text);
  const fatalLine = lastAgyFatalLine(text);
  const httpStatus = Number.isInteger(agyObj?.error_code) ? agyObj.error_code : undefined;

  // 1. 优先读 AGY_ERROR 结构化字段（只读 short_error / status / error_code，忽略 error_id）。
  const structuredTarget = agyObj
    ? [agyObj.status, agyObj.short_error, Number.isInteger(agyObj.error_code) ? `code ${agyObj.error_code}` : ''].filter(Boolean).join(' ')
    : '';
  // 2. 没有 AGY_ERROR 时只看最后一行行首 error:（不扫任意非错误 stderr 行）。
  const candidate = structuredTarget || fatalLine;
  const rawSummary = agyObj?.short_error
    ? `error: ${agyObj.short_error}`
    : (fatalLine || text || `agy 退出码 ${exitCode ?? '?'}`);

  if (candidate) {
    // 地区限制必须优先于 403/auth 与额度判断（Google 地区错误可能返回 400 或 403 PERMISSION_DENIED）。
    if (AGY_LOCATION_RE.test(candidate)) {
      return makeFailureSignal({ code: 'env-location', raw: rawSummary, source: 'agy-runner', httpStatus });
    }
    if (agyObj?.status === 'RESOURCE_EXHAUSTED' || httpStatus === 429 || AGY_QUOTA_RE.test(candidate)) {
      return makeFailureSignal({ code: 'quota', raw: rawSummary, source: 'agy-runner', httpStatus });
    }
    if (agyObj?.status === 'UNAUTHENTICATED' || agyObj?.status === 'PERMISSION_DENIED' || httpStatus === 401 || httpStatus === 403 || AGY_AUTH_RE.test(candidate)) {
      return makeFailureSignal({ code: 'auth', raw: rawSummary, source: 'agy-runner', httpStatus });
    }
    if (agyObj?.status === 'DEADLINE_EXCEEDED' || httpStatus === 504 || AGY_TIMEOUT_RE.test(candidate)) {
      return makeFailureSignal({ code: 'timeout', raw: rawSummary, source: 'agy-runner', httpStatus });
    }
    if (agyObj?.status === 'UNAVAILABLE' || httpStatus === 502 || httpStatus === 503 || AGY_NETWORK_RE.test(candidate)) {
      return makeFailureSignal({ code: 'network', raw: rawSummary, source: 'agy-runner', httpStatus });
    }
  }
  return makeFailureSignal({ code: 'unknown', raw: rawSummary, source: 'agy-runner', httpStatus });
}

// Exact Claude Code SDK API error (including the SDK wrapper prefix), not model prose.
export function isSdkOutputLimitError(text) {
  return /^(?:Claude Code returned an error result: )?API Error: Claude's response exceeded the (?:[0-9]+ )?output token maximum\. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable\.$/.test(String(text ?? '').trim());
}

const HTTP_402_RE = /(?:status|http|code)["\s:=]{0,4}402\b|\b402\s+payment|\bapi error:\s*402\b/i;
const RUNNER_QUOTA_RE = new RegExp(
  'usage[_ ]limits?|hit your usage|weekly (?:usage|limit)|monthly (?:usage|limit)|周用量|额度已用尽|额度用尽|' +
  'insufficient[_ ]quota|exceeded your current quota|billing_hard_limit|credit_balance_exhausted|' +
  'credit balance is too low|credit_balance|insufficient credits?|credits? remaining|' +
  'insufficient balance|usage balance exhausted|payment required|' +
  '\\b(?:exceeded[_ ]?budget|exceeded (?:your |the |current |monthly |daily |max )?budget|' +
  'budget(?:[_ ]limit)?(?:[_ ](?:exceeded|exhausted|reached|depleted)| (?:has been |is )?(?:exceeded|exhausted|reached|depleted|too low))|' +
  'insufficient budget|out of budget|over[_ ]budget)\\b|' +
  '预算(?:已)?(?:耗尽|用尽|用完|不足|超限|超出|达到?上限)|(?:已)?超(?:出|过)(?:本月|当月|每日|当日|当前|网关|可用)?预算|余额不足|' +
  HTTP_402_RE.source,
  'i',
);
const RUNNER_CAPACITY_RE = /at capacity|(?:status|http|code|rejected|error)[:(\s"']{0,6}429\b|\b429\s+too many|rate.?limit|concurrent request|overloaded|too many requests/i;
const RUNNER_TIMEOUT_RE = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|504)\b|timed?\s*out|timeout|超时/i;
const RUNNER_NETWORK_RE = /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|502|503)\b|fetch failed|\bssl\b|\btls\b|certificate|hostname mismatch|network error|socket hang up|connection reset|connection dropped|workspace routing discovery failed|responseStreamDisconnected|stream disconnected|(?::\s*|\bunexpected\s+)EOF\b/i;
const RUNNER_CHANNEL_UNAVAILABLE_RE = /issue with the selected model|may not exist or you may not have access|does not exist or you do not have access|\bmodel_not_found\b|you do not have access to (?:this |the )?model/i;
const RUNNER_AUTH_RE = /(?:status|http|code|error)[:(\s"']{0,6}(?:401|403)\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|authentication|not logged in|login (?:required|expired)|登录失效|鉴权|failed to refresh|not scoped to a workspace|unrecognized_model|unsupported_role|API_KEY 未配置|缺少.*凭据/i;
const RUNNER_ENV_TOOL_RE = /\b(?:ENOENT|ENOSPC|EADDRINUSE|EACCES)\b|command not found|not found in PATH|GCP workspace execution unavailable|worktree 已移除|docker daemon/i;
const RUNNER_REFUSAL_RE = /content[_ -]?policy|(?:safety|content)[_ -]?filter|policy[_ -]?violation|policy-restricted capacity|flagged for possible (?:cybersecurity|biological) risk|image poisoning|inference hook explicitly denied|\brefusal\b/i;

const CODEX_AVAILABILITY = new Map([
  ['rateLimitExceeded', 'capacity'],
  ['serverOverloaded', 'capacity'],
  ['flexUnavailable', 'capacity'],
  ['modelNotFound', 'channel-unavailable'],
  ['usageLimitExceeded', 'quota'],
  ['apiKeySpendLimitExceeded', 'quota'],
  ['projectSpendLimitExceeded', 'quota'],
  ['organizationSpendLimitExceeded', 'quota'],
  ['gatewaySpendLimitExceeded', 'quota'],
]);

export const CODEX_POLICY_CODES = Object.freeze(new Set([
  'cyberPolicy',
  'cyber_policy',
  'bioPolicy',
  'bio_policy',
  'policyCapacityUnavailable',
  'policy_capacity_unavailable',
  'misalignmentPolicyViolation',
  'misalignment_policy_violation',
]));

export function isCodexAvailabilityCode(value) {
  return typeof value === 'string' && CODEX_AVAILABILITY.has(value);
}

export function codexErrorInfoValues(errorObject) {
  return [
    errorObject?.codexErrorInfo, errorObject?.codex_error_info,
    errorObject?.error?.codexErrorInfo, errorObject?.error?.codex_error_info,
  ].filter(value => value != null);
}

function isCodexRefusal(value) {
  return typeof value === 'string' &&
    /policy|(?:safety|content)[_-]?filter|^(?:refusal|invalidPrompt|inferenceHookDenied|tooManyDenials)$/i.test(value);
}

// A mixed gateway error must never turn a refusal or permission failure into a reroute.
export function hasRefusalOrAuthEvidence(message, errorObject) {
  const text = [String(message || ''), errorObject ? redactEvidence(errorObject) : ''].join('\n');
  const machine = classifyMachineError({ errorObject });
  return machine === 'refusal' || machine === 'auth' || codexErrorInfoValues(errorObject).some(isCodexRefusal) ||
    Boolean(errorObject?.misalignment || errorObject?.error?.misalignment) ||
    RUNNER_AUTH_RE.test(text) || RUNNER_REFUSAL_RE.test(text) || /permission[_ -](?:denied|error)|forbidden|access[_ -]denied|insufficient[_ -]permissions?|not[_ -]authorized|unable to assist|cannot assist|policy[_ -](?:denied|error|blocked)|content[_ -]filter|safety[_ -](?:error|blocked)|拒绝|权限不足|无权/i.test(text);
}

function extractResetFields(text, codexQuota = null) {
  let resetAt;
  let retryAfterSec;
  if (codexQuota && Number(codexQuota.resetsAt) > 0) {
    resetAt = Number(codexQuota.resetsAt);
  }
  const s = String(text || '');
  if (resetAt === undefined) {
    const m = s.match(/["']?(?:resets?[_-]?at|reset[_-]?time)["']?\s*[:=]\s*["']?([0-9][0-9T:.+\-]*Z?)["']?/i);
    if (m) resetAt = /^\d+(?:\.\d+)?$/.test(m[1]) ? Number(m[1]) : m[1];
  }
  const ra = s.match(/["']?(retry[_-]?after(?:[_-]?ms)?|resets?[_-]?in[_-]?seconds)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)["']?/i);
  if (ra) {
    const num = Number(ra[2]);
    if (Number.isFinite(num)) {
      retryAfterSec = /ms$/i.test(ra[1]) ? num / 1000 : num;
    }
  }
  return { resetAt, retryAfterSec };
}

/**
 * 仅在非 agy runner（code-runner / grok-runner / run-task / judge-task / gemini-api-runner）
 * 明确失败时调用：只检查该 runner 自己的错误通道，绝不传入 stdout / 模型正文 / 工具输出。
 */
export function classifyRunnerErrorChannel({
  source = 'runner',
  errorChannel = '',
  httpStatus = undefined,
  errorObject = undefined,
  errCode = undefined,
  errorInstance = undefined,
  codexQuota = null,
} = {}) {
  const errText = String(errorChannel || '').trim();
  const objText = errorObject ? redactEvidence(errorObject) : '';
  const combined = [errText, objText].filter(Boolean).join('\n');
  const raw = errText || objText || (httpStatus ? `HTTP ${httpStatus}` : '');

  const machineCode = classifyMachineError({ httpStatus, errorObject, errCode, errorInstance });
  if (source === 'code-runner') {
    const infos = codexErrorInfoValues(errorObject);
    const refusalInfo = infos.find(isCodexRefusal);
    if (machineCode === 'refusal' || refusalInfo || RUNNER_REFUSAL_RE.test(combined) ||
        errorObject?.misalignment || errorObject?.error?.misalignment) {
      const signal = makeFailureSignal({ code: 'refusal', raw, source, httpStatus });
      if (refusalInfo && /^[a-z][a-z\d_-]{0,79}$/i.test(refusalInfo)) {
        signal.codexErrorCode = sanitizeRawError(refusalInfo, 80);
        const explicitAuth = machineCode === 'auth' || infos.includes('unauthorized') ||
          [httpStatus, errorObject?.httpStatusCode, errorObject?.error?.httpStatusCode].includes(401) ||
          /\b(?:unauthori[sz]ed|invalid[_ ]api[_ ]key|authentication|not logged in|login (?:required|expired)|failed to refresh|not scoped to a workspace)\b/i.test(combined);
        if (CODEX_POLICY_CODES.has(refusalInfo) && infos.every(info => info === refusalInfo) && !explicitAuth) {
          signal.codexPolicy = true;
        }
      }
      return signal;
    }
    if (machineCode === 'auth' || infos.includes('unauthorized') ||
        [httpStatus, errorObject?.httpStatusCode, errorObject?.error?.httpStatusCode].some(status => status === 401 || status === 403)) {
      return makeFailureSignal({ code: 'auth', raw, source, httpStatus });
    }
    const [codexErrorCode] = infos;
    const reason = CODEX_AVAILABILITY.get(codexErrorCode);
    if (reason && infos.every(info => info === codexErrorCode) && !hasRefusalOrAuthEvidence(combined, errorObject)) {
      const extra = reason === 'quota' ? extractResetFields(combined, codexQuota) : {};
      return { ...makeFailureSignal({ code: reason, raw, source, httpStatus, ...extra }), codexAvailability: reason, codexErrorCode };
    }
  }

  // 1. 优先机器字段（HTTP 状态、白名单错误码/类型、内置异常类）
  if (machineCode) {
    // 429 但错误体本身是额度耗尽（如 credit_balance_exhausted）优先归 quota
    if (machineCode === 'capacity' && RUNNER_QUOTA_RE.test(combined)) {
      return makeFailureSignal({ code: 'quota', raw, source, httpStatus, ...extractResetFields(combined, codexQuota) });
    }
    const extra = machineCode === 'quota' ? extractResetFields(combined, codexQuota) : {};
    return makeFailureSignal({ code: machineCode, raw, source, httpStatus, ...extra });
  }

  if (source === 'run-task' && !httpStatus && !RUNNER_AUTH_RE.test(combined) && !RUNNER_REFUSAL_RE.test(combined) && isSdkOutputLimitError(errText)) {
    return makeFailureSignal({ code: 'output-limit', raw, source });
  }

  // 2. runner 自身错误通道文本（仅在明确失败时、绝不含 stdout/正文/工具输出）
  if (combined) {
    if (RUNNER_QUOTA_RE.test(combined)) {
      return makeFailureSignal({ code: 'quota', raw, source, httpStatus, ...extractResetFields(combined, codexQuota) });
    }
    if (RUNNER_CAPACITY_RE.test(combined)) {
      return makeFailureSignal({ code: 'capacity', raw, source, httpStatus });
    }
    // Routing discovery is transport initialization, not a task execution
    // deadline. Keep authorization and provider refusal ahead of retry.
    if (/\bworkspace routing discovery timed out\b/i.test(combined) &&
        !RUNNER_AUTH_RE.test(combined) && !RUNNER_REFUSAL_RE.test(combined)) {
      return makeFailureSignal({ code: 'network', raw, source, httpStatus });
    }
    if (RUNNER_TIMEOUT_RE.test(combined)) {
      return makeFailureSignal({ code: 'timeout', raw, source, httpStatus });
    }
    if (RUNNER_NETWORK_RE.test(combined)) {
      return makeFailureSignal({ code: 'network', raw, source, httpStatus });
    }
    if (RUNNER_CHANNEL_UNAVAILABLE_RE.test(combined)) {
      return makeFailureSignal({ code: 'channel-unavailable', raw, source, httpStatus });
    }
    if (RUNNER_AUTH_RE.test(combined)) {
      return makeFailureSignal({ code: 'auth', raw, source, httpStatus });
    }
    if (RUNNER_ENV_TOOL_RE.test(combined)) {
      return makeFailureSignal({ code: 'env-tool', raw, source, httpStatus });
    }
    if (RUNNER_REFUSAL_RE.test(combined)) {
      return makeFailureSignal({ code: 'refusal', raw, source, httpStatus });
    }
  }

  return makeFailureSignal({ code: 'unknown', raw: raw || 'unknown runner error', source, httpStatus });
}

export const DEFAULT_NETWORK_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
export const HANDOFF_PROMPT = '只根据本会话已有内容输出交接单，包含现状与证据、已定决策、坑与勿重做、剩余目标、下一步。禁止调用工具、写文件或继续执行原任务，保留原授权和停止决定。';
export const INTERRUPTION_PROMPT = '你刚才因进程中断而停止，接着做。先核对已有进展和在途操作，不重复外部写入，保留原授权和拒绝决定。';
export const IDLE_PROMPT = INTERRUPTION_PROMPT.replace('进程中断而停止', '无输出超时被中断');
export const interruptedExit = ({ code, signal }) => Boolean(signal) || [129, 130, 137, 143].includes(code);
export const NETWORK_RETRY_CONTINUE_PROMPT = '上一轮请求因网络瞬断中断。请检查当前状态与已完成进展，继续完成剩余任务，不要重复已完成的外部操作。';

/** 解析瞬时网络错误的递增退避间隔（毫秒）；允许用环境变量覆盖以便测试。 */
export function networkRetryDelays(override = process.env.FLEET_NETWORK_RETRY_DELAYS_MS) {
  if (override === undefined || override === null || override === '') return DEFAULT_NETWORK_RETRY_DELAYS_MS;
  const parsed = String(override).split(',').map(v => Number(v.trim())).filter(v => Number.isFinite(v) && v >= 0);
  return parsed.length ? parsed : DEFAULT_NETWORK_RETRY_DELAYS_MS;
}

/** 仅对瞬时网络类故障返回 true（排除证书/主机名等固定 TLS 配置错误，且绝不涵盖 refusal/auth/quota/capacity/unknown）。 */
export function isTransientNetworkFailure(signal, rawText = '') {
  if (signal?.code !== 'network') return false;
  const text = `${signal?.raw || ''} ${rawText || ''}`;
  if (/certificate|hostname mismatch/i.test(text)) return false;
  return true;
}
