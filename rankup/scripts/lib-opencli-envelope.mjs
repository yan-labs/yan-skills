/**
 * OpenCLI 2.0 JSON 信封（{ ok, data } / { ok, error }）兼容解包工具，兼容 1.x 裸 JSON 与纯文本。
 * 零外部依赖，供 rankup/scripts 下直接调用 `opencli browser` 的脚本共用。
 */

export function stripOpencliNoise(raw) {
  const s = String(raw ?? '');
  const idx = s.indexOf('\n  Update available');
  const trimmed = idx >= 0 ? s.slice(0, idx) : s;
  return trimmed
    .split('\n')
    .filter((line) => !/^\s*(Update available|Run: npm\b)/.test(line))
    .join('\n')
    .trim();
}

export function extractFirstJson(text) {
  const source = String(text ?? '');
  const start = [...source].findIndex((ch) => ch === '{' || ch === '[');
  if (start < 0) throw new Error('未找到 JSON 输出');
  const stack = [];
  let quoted = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 0) return JSON.parse(source.slice(start, i + 1));
    }
  }
  throw new Error('JSON 输出不完整');
}

export function isOpencliEnvelope(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.ok === 'boolean' &&
    (Object.hasOwn(value, 'data') || Object.hasOwn(value, 'error')),
  );
}

/**
 * 解析并解包 OpenCLI 命令输出的 JSON（如 extract / find / network / sessions / eval）。
 * 2.0 信封 `{ ok: true, data }` 返回 `data`，`{ ok: false, error }` 抛错；1.x 裸 JSON 原样返回。
 */
export function unwrapOpencliJson(raw, label = 'opencli') {
  const text = stripOpencliNoise(raw);
  if (!text) throw new Error(`${label} 返回空输出`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = extractFirstJson(text);
    } catch {
      throw new Error(`${label} 未返回合法 JSON：${text.slice(0, 200)}`);
    }
  }
  if (isOpencliEnvelope(parsed)) {
    if (!parsed.ok) throw new Error(parsed.error?.message || parsed.error?.code || `${label} 执行失败`);
    return parsed.data;
  }
  return parsed;
}

/**
 * 解包 `opencli browser eval` 输出：
 * - 遇到 OpenCLI 2.0 `{ ok, data }` 信封时自动解包并在 `ok: false` 时抛错；
 * - `parseJson: true` 时若解包结果是 JSON 字符串（如页内 `JSON.stringify(...)`），会再解析一次；
 * - `parseJson: false`（默认）返回字符串（字符串原样返回，对象/数组/布尔/数字序列化为 JSON 字符串，null/undefined 返回空串），
 *   与旧版 1.x 直接返回 stdout 字符串的 `evalJs()` 契约一致。
 */
export function unwrapOpencliEval(raw, { parseJson = false, label = 'opencli eval' } = {}) {
  const text = stripOpencliNoise(raw);
  if (!text) return parseJson ? null : '';
  let parsed;
  let hasParsed = false;
  try {
    parsed = JSON.parse(text);
    hasParsed = true;
  } catch {
    try {
      parsed = extractFirstJson(text);
      hasParsed = true;
    } catch {
      hasParsed = false;
    }
  }
  if (!hasParsed) return text;

  let value = parsed;
  if (isOpencliEnvelope(parsed)) {
    if (!parsed.ok) throw new Error(parsed.error?.message || parsed.error?.code || `${label} 执行失败`);
    value = parsed.data;
  }

  if (parseJson) {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
    return value;
  }

  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}
