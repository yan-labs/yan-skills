// 统一执行者「在跑+排队」上限与擅长改派表（唯一真源：executor-caps.json）。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCodexModel, resolveCodexModel } from './model-family.mjs';

const CAPS_PATH = fileURLToPath(new URL('./executor-caps.json', import.meta.url));
const CAPS_CONFIG = JSON.parse(readFileSync(CAPS_PATH, 'utf8'));

export const DEFAULT_MAX_INFLIGHT = CAPS_CONFIG.defaultMaxInflight ?? 6;
export const EXECUTOR_CAPS = Object.freeze(CAPS_CONFIG.executors);
export const EXECUTOR_SPECIALTIES = Object.freeze(CAPS_CONFIG.specialties);

export const DEFAULT_AGY_MAX_PARALLEL = EXECUTOR_CAPS.agy.defaultMaxInflight;
export const GEMINI_APP_MAX_PARALLEL = EXECUTOR_CAPS['gemini-app'].defaultMaxParallel;

const INFLIGHT_STATES = new Set(['queued', 'running']);
const NEON_MODEL_RE = /^apily-neon$/i;
const AGY_CLAUDE_RE = /^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$/;
const AGY_GEMINI_RE = /^gemini-4-(?:neon|carbon|hydrogen)-(?:low|medium|high|xhigh)$/;
const GROK_MODEL_RE = /^grok/i;
const AGY_HELIUM_MODEL_RE = /^gemini-helium-(?:low|medium|high|xhigh)$/;

export function isAgyHeliumModel(model) {
  const text = String(model ?? '').trim();
  return text === 'agy-helium' || AGY_HELIUM_MODEL_RE.test(text);
}

function parseCapInt(raw, fallback, min = 1) {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  const n = Number(text);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function orderChannelOfModel(model) {
  const text = String(model ?? '').trim();
  if (!text) return null;
  if (isCodexModel(text) || /^gpt-/i.test(text) || text === 'codex') return 'codex';
  if (/^openai-/i.test(text)) return 'openai-api';
  if (/^agy:(?:claude-|gpt-)|^agy-(?:sonnet|opus)$/i.test(text) || AGY_CLAUDE_RE.test(text)) return 'agy-claude';
  if (/^claude-/i.test(text)) return 'claude-api';
  if (GROK_MODEL_RE.test(text)) return 'grok';
  if (text === 'agy' || text.startsWith('agy:') || text === 'agy-carbon' || text === 'agy-neon' || AGY_GEMINI_RE.test(text) || isAgyHeliumModel(text)) return 'gemini-sub';
  if (/^apily-/i.test(text)) return 'apily';
  if (/^bailian-/i.test(text)) return 'bailian';
  if (/^gemini-app(?:$|:)/i.test(text)) return 'gemini-app';
  if (/gemini/i.test(text)) return 'gemini';
  if (/^jev/i.test(text)) return 'jev';
  return null;
}

export function capKeyOfModel(model) {
  const text = String(model ?? '').trim();
  if (!text) return null;
  if (isCodexModel(text) || text === 'codex') return 'codex';
  if (NEON_MODEL_RE.test(text)) return 'neon';
  if (text === 'gemini-app:carbon' || text === 'gemini-app') return 'gemini-app';
  if (text === 'agy' || text.startsWith('agy:') || text === 'agy-carbon' || text === 'agy-neon'
    || text === 'agy-sonnet' || text === 'agy-opus' || AGY_CLAUDE_RE.test(text) || AGY_GEMINI_RE.test(text) || isAgyHeliumModel(text)) {
    return 'agy';
  }
  if (GROK_MODEL_RE.test(text)) return 'grok';
  return null;
}

export function normalizeMakerKey(maker) {
  const text = String(maker ?? '').trim().toLowerCase();
  if (!text) return null;
  if (['codex', 'gpt', 'astra', 'sol', 'luna'].includes(text) || text.startsWith('gpt-')) return 'codex';
  if (['neon', 'apily', 'apily-neon'].includes(text) || text.startsWith('apily-')) return 'neon';
  if (['agy', 'gemini', 'gemini-sub', 'agy-carbon', 'agy-neon', 'agy-sonnet', 'agy-opus'].includes(text)
    || text.startsWith('agy:') || AGY_CLAUDE_RE.test(text) || AGY_GEMINI_RE.test(text) || isAgyHeliumModel(text)) return 'agy';
  if (text === 'grok' || text.startsWith('grok')) return 'grok';
  if (text === 'gemini-app' || text.startsWith('gemini-app:')) return 'gemini-app';
  return null;
}

export function executorMaxInflight(key, env = process.env) {
  const spec = key ? EXECUTOR_CAPS[key] : null;
  if (!spec) return DEFAULT_MAX_INFLIGHT;
  const fallback = spec.defaultMaxInflight ?? DEFAULT_MAX_INFLIGHT;
  const inflight = spec.maxInflightEnv && String(env[spec.maxInflightEnv] ?? '').trim() !== ''
    ? parseCapInt(env[spec.maxInflightEnv], fallback, 1)
    : fallback;
  // 旧变量 FLEET_AGY_MAX_PARALLEL / FLEET_NEON_MAX_PARALLEL 仅允许收紧（取较小值），绝不突破新默认上限 6。
  if (spec.legacyMaxParallelEnv && String(env[spec.legacyMaxParallelEnv] ?? '').trim() !== '') {
    const legacy = parseCapInt(env[spec.legacyMaxParallelEnv], inflight, 1);
    return Math.min(inflight, legacy);
  }
  return inflight;
}

export function neonMaxParallel(env = process.env) {
  return executorMaxInflight('neon', env);
}

export function neonMaxQueued(env = process.env) {
  return executorMaxInflight('neon', env);
}

export function agyMaxParallel(env = process.env) {
  return executorMaxInflight('agy', env);
}

export function executorCap(key, env = process.env) {
  const spec = key ? EXECUTOR_CAPS[key] : null;
  if (!spec) return null;
  const maxInflight = executorMaxInflight(key, env);
  const maxParallel = spec.defaultMaxParallel != null
    ? Math.min(spec.defaultMaxParallel, maxInflight)
    : maxInflight;
  return {
    key,
    label: spec.label,
    maxInflight,
    maxParallel,
    enforceInQueue: Boolean(spec.enforceInQueue),
    overflowReroute: Boolean(spec.overflowReroute),
    candidate: spec.candidate ?? null,
    channels: spec.channels ?? [],
  };
}

export function capKeyOfRow(row) {
  return capKeyOfModel(row?.model || row?.route);
}

export function executorCapBusy(row, rows, env = process.env) {
  const key = capKeyOfRow(row);
  if (!key) return false;
  const cap = executorCap(key, env);
  if (!cap?.enforceInQueue) return false;
  const running = rows.filter(r => (!row.runId || r.runId !== row.runId) && capKeyOfRow(r) === key && r.state === 'running').length;
  return running >= cap.maxParallel;
}

export function capLiveCounts(key, rows, excludeRunId = null) {
  let running = 0;
  let queued = 0;
  for (const r of rows) {
    if (!r || (excludeRunId && r.runId === excludeRunId)) continue;
    if (capKeyOfRow(r) !== key) continue;
    if (r.state === 'running') running++;
    else if (r.state === 'queued') queued++;
  }
  return { running, queued, inflight: running + queued };
}

function toList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(v => String(v || '').trim().toLowerCase()).filter(Boolean);
  return String(val).split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
}

const UI_SKILLS = new Set(['design', 'frontend-design', 'gemini-frontend-design', 'ui-sdk']);
const MEDIA_SKILLS = new Set([
  'imagegen', 'brandkit', 'anthropic-art', 'ip-as-logo', 'app-store-screenshots',
  'sprite-stacking', 'card-xiaohongshu', 'write-xiaohongshu',
]);
const COPY_SKILLS = new Set(['write', 'blog', 'skill-link-check', 'agy-customizations']);
const RESEARCH_SKILLS = new Set(['deep-research', 'pagesift', 'agent-reach', 'gefei']);

/** 从 --stage / --scene / --for / --skill / --type 提取任务类型，取不到按编码（code）。 */
export function classifyTask(meta = null, fallback = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const stage = String(m.stage ?? fallback.stage ?? '').trim().toLowerCase();
  const type = String(m.type ?? fallback.type ?? '').trim().toLowerCase();
  const scenes = [...toList(m.scenes), ...toList(m.scene), ...toList(fallback.scenes), ...toList(fallback.scene)];
  const skills = [...toList(m.skills), ...toList(m.skill), ...toList(fallback.skills), ...toList(fallback.skill)];
  const forName = String(m.for ?? fallback.for ?? '').trim();
  const isReviewFlag = Boolean(m.review || fallback.review || forName);
  const isBulkFlag = Boolean(m.bulk || fallback.bulk);
  const makerKey = normalizeMakerKey(m.maker ?? m.maker_executor ?? fallback.maker);

  const hasScene = re => scenes.some(s => re.test(s));
  const hasSkill = set => skills.some(s => set.has(s));

  let kind = 'code';
  if (['ui', 'frontend', 'design'].includes(type) || hasScene(/(?:^|[-_])(ui|design|frontend)(?:$|[-_])/) || hasSkill(UI_SKILLS)) {
    kind = 'ui';
  } else if (['media', 'image', 'video', 'social'].includes(type) || hasScene(/(?:^|[-_])(media|image|video|social|xiaohongshu|twitter)(?:$|[-_])/) || hasSkill(MEDIA_SKILLS)) {
    kind = 'media';
  } else if (['review', 'retro', 'postmortem', 'decision', 'direction'].includes(stage)
    || isReviewFlag
    || ['review', 'retro', 'postmortem', 'decision', 'direction'].includes(type)
    || hasScene(/(?:^|[-_])(review|retro|postmortem|decision|direction)(?:$|[-_])/)) {
    kind = 'review';
  } else if (['brief', 'patrol'].includes(stage)
    || ['copy', 'translation', 'docs', 'doc', 'skill', 'rules', 'brief', 'patrol'].includes(type)
    || hasScene(/(?:^|[-_])(copy|writing|docs|skill|rules|brief|patrol|blog)(?:$|[-_])/)
    || hasSkill(COPY_SKILLS)) {
    kind = 'copy';
  } else if (['research', 'explore', 'bulk'].includes(stage)
    || isBulkFlag
    || ['research', 'explore', 'bulk', 'batch', 'survey'].includes(type)
    || hasScene(/(?:^|[-_])(research|explore|bulk|batch|survey)(?:$|[-_])/)
    || hasSkill(RESEARCH_SKILLS)) {
    kind = 'research';
  }

  const spec = EXECUTOR_SPECIALTIES[kind] || EXECUTOR_SPECIALTIES.code;
  return {
    kind,
    label: spec.label,
    preferred: spec.preferred ?? [],
    capable: spec.capable ?? [],
    excludeMaker: Boolean(spec.excludeMaker),
    makerKey,
    hintOnly: Boolean(spec.hintOnly),
    hint: spec.hint ?? null,
  };
}

function resolveOrderPath(env = process.env) {
  const override = env.AGENT_FLEET_ORDER_FILE;
  if (override) return override.startsWith('~/') ? join(env.HOME || homedir(), override.slice(2)) : override;
  const home = env.HOME || homedir();
  const current = join(home, '.agent-fleet', 'dispatch-order.md');
  const legacy = join(home, '.agents', 'dispatch-order.md');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

function isOrderActive(untilRaw, nowMs) {
  const text = String(untilRaw ?? '').trim();
  if (!text || ['用户另说', '-', '—', '无'].includes(text)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime() > nowMs;
  }
  const normalized = text.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? true : parsed > nowMs;
}

export function readOrderStates(env = process.env, nowMs = Date.now()) {
  const path = resolveOrderPath(env);
  const states = new Map();
  if (!existsSync(path)) return states;
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch { return states; }
  for (const line of raw.split(/\r?\n/)) {
    const body = line.trim();
    if (!body.startsWith('|') || !body.endsWith('|')) continue;
    const cells = body.slice(1, -1).split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
    if (cells.length !== 4) continue;
    const [executor, state, untilRaw] = cells;
    if (!executor || executor === '执行者' || /^[-:\s]+$/.test(executor)) continue;
    states.set(executor, { state, untilRaw, active: isOrderActive(untilRaw, nowMs) });
  }
  return states;
}

export function apilyNeonFallbackReason(orders) {
  const agy = orders.get('gemini-sub');
  if (!agy?.active || agy.state !== '停用') return null;
  const until = agy.untilRaw;
  if (until && !['用户另说', '-', '—', '无'].includes(until)
      && !Number.isFinite(Date.parse(until.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')))) return null;
  if (['apily', '全局'].some(channel => {
    const row = orders.get(channel);
    return row?.active && row.state === '停用';
  })) return null;
  return `调遣令停用 gemini-sub（有效至 ${until || '用户另说'}）`;
}

const CANDIDATE_SPECS = Object.freeze({
  codex: {
    capKey: 'codex',
    name: 'astra',
    label: 'Codex',
    to: 'gpt',
    tier: 'astra',
    channels: ['codex'],
    model: () => resolveCodexModel('astra', { log: () => {} }),
  },
  neon: {
    capKey: 'neon',
    name: 'neon',
    label: 'Neon',
    to: 'gemini',
    effort: 'xhigh',
    channels: ['apily'],
    model: () => 'apily-neon',
  },
  agy: {
    capKey: 'agy',
    name: 'gemini',
    label: 'agy',
    to: 'gemini',
    effort: 'xhigh',
    channels: ['gemini-sub'],
    model: () => 'agy',
  },
  grok: {
    capKey: 'grok',
    name: 'grok',
    label: 'Grok',
    to: 'grok',
    channels: ['grok'],
    model: () => 'grok-cli:default',
  },
});

export function pickDisabledCandidate(rows, {
  sourceChannel = null,
  taskInfo = null,
  env = process.env,
  quota = null,
  isCodexQuotaLimited = () => false,
  nowMs = Date.now(),
  excludeRunId = null,
} = {}) {
  const t0 = performance.now();
  const info = taskInfo || classifyTask(null);
  if (info.hintOnly) {
    return { candidate: null, reasonTag: null, skipped: [['UI', info.hint || '仅提示不改派']], decisionMs: performance.now() - t0 };
  }
  const orders = readOrderStates(env, nowMs);
  const globalOrder = orders.get('全局');
  if (globalOrder?.active && globalOrder.state === '停用') {
    return { candidate: null, reasonTag: null, skipped: [['全局', '调遣令全局停用']], decisionMs: performance.now() - t0 };
  }

  const inflightRows = rows.filter(r => r && (!excludeRunId || r.runId !== excludeRunId) && INFLIGHT_STATES.has(r.state));
  const countsByKey = {};
  for (const r of inflightRows) {
    const k = capKeyOfRow(r);
    if (!k) continue;
    countsByKey[k] ??= { running: 0, queued: 0, inflight: 0 };
    if (r.state === 'running') countsByKey[k].running++;
    else if (r.state === 'queued') countsByKey[k].queued++;
    countsByKey[k].inflight++;
  }

  const skipped = [];
  const checkAvailable = (key, { allowFull = false } = {}) => {
    const spec = CANDIDATE_SPECS[key];
    if (!spec) return { ok: false };
    if (key === 'neon' && !apilyNeonFallbackReason(orders)) {
      skipped.push([spec.label, 'agy 未停用，不启用 Apily Neon 兜底']);
      return { ok: false };
    }
    if (sourceChannel && spec.channels.includes(sourceChannel)) {
      skipped.push([spec.label, '与已停用通道相同']);
      return { ok: false };
    }
    if (info.excludeMaker && info.makerKey && key === info.makerKey) {
      skipped.push([spec.label, '与写这单的执行者相同']);
      return { ok: false };
    }
    for (const ch of spec.channels) {
      const o = orders.get(ch);
      if (o?.active && o.state === '停用') {
        skipped.push([spec.label, `调遣令停用 ${ch}`]);
        return { ok: false };
      }
    }
    if (key === 'codex' && isCodexQuotaLimited(quota, nowMs)) {
      skipped.push([spec.label, 'Codex 用量已满']);
      return { ok: false };
    }
    const cnt = countsByKey[key] || { running: 0, queued: 0, inflight: 0 };
    const limit = executorMaxInflight(key, env);
    if (!allowFull && cnt.inflight >= limit) {
      skipped.push([spec.label, `达到在途上限（${cnt.inflight}/${limit}）`]);
      return { ok: false };
    }
    return { ok: true, spec, inflight: cnt.inflight, running: cnt.running, limit };
  };

  const pickBest = (keys, opts) => {
    const eligible = [];
    for (let idx = 0; idx < keys.length; idx++) {
      const res = checkAvailable(keys[idx], opts);
      if (!res.ok) continue;
      eligible.push({ ...res, idx });
    }
    eligible.sort((a, b) => a.inflight - b.inflight || a.running - b.running || a.idx - b.idx);
    return eligible[0] ?? null;
  };

  const preferred = info.preferred.filter(k => Object.hasOwn(CANDIDATE_SPECS, k));
  const capable = info.capable.filter(k => Object.hasOwn(CANDIDATE_SPECS, k) && !preferred.includes(k));
  const allCapable = [...preferred, ...capable];

  let chosen = null;
  let reasonTag = null;
  if (preferred.length) {
    chosen = pickBest(preferred, { allowFull: false });
    if (chosen) reasonTag = '擅长';
  }
  if (!chosen && capable.length) {
    chosen = pickBest(capable, { allowFull: false });
    if (chosen) reasonTag = '负载';
  }
  if (!chosen && allCapable.length) {
    chosen = pickBest(allCapable, { allowFull: true });
    if (chosen) reasonTag = preferred.includes(chosen.spec.capKey) ? '擅长' : '负载';
  }

  const decisionMs = performance.now() - t0;
  if (!chosen) return { candidate: null, reasonTag: null, skipped, decisionMs };

  const { spec } = chosen;
  return {
    candidate: {
      capKey: spec.capKey,
      name: spec.name,
      label: spec.label,
      to: spec.to,
      model: spec.model(),
      tier: spec.tier || null,
      effort: spec.effort || null,
      liveCount: chosen.inflight,
      inflightCount: chosen.inflight,
      runningCount: chosen.running,
      allFull: chosen.inflight >= chosen.limit,
    },
    reasonTag,
    skipped,
    decisionMs,
  };
}

export function pickOverflowCandidate(rows, {
  sourceKey = 'neon',
  taskInfo = null,
  env = process.env,
  quota = null,
  isCodexQuotaLimited = () => false,
  nowMs = Date.now(),
  excludeRunId = null,
} = {}) {
  const t0 = performance.now();
  const info = taskInfo || classifyTask(null);
  if (info.hintOnly) {
    return { candidate: null, reasonTag: null, skipped: [['UI', info.hint || '仅提示不改派']], decisionMs: performance.now() - t0 };
  }
  const orders = readOrderStates(env, nowMs);
  const globalOrder = orders.get('全局');
  if (globalOrder?.active && globalOrder.state === '停用') {
    return { candidate: null, reasonTag: null, skipped: [['全局', '调遣令全局停用']], decisionMs: performance.now() - t0 };
  }

  const inflightRows = rows.filter(r => r && (!excludeRunId || r.runId !== excludeRunId) && INFLIGHT_STATES.has(r.state));
  const countsByKey = {};
  for (const r of inflightRows) {
    const k = capKeyOfRow(r);
    if (!k) continue;
    countsByKey[k] ??= { running: 0, queued: 0, inflight: 0 };
    if (r.state === 'running') countsByKey[k].running++;
    else if (r.state === 'queued') countsByKey[k].queued++;
    countsByKey[k].inflight++;
  }

  const skipped = [];
  const checkAvailable = (key, { allowFull = false, allowSource = false } = {}) => {
    const spec = CANDIDATE_SPECS[key];
    if (!spec) return { ok: false };
    if (key === 'neon' && !apilyNeonFallbackReason(orders)) {
      skipped.push([spec.label, 'agy 未停用，不启用 Apily Neon 兜底']);
      return { ok: false };
    }
    if (!allowSource && key === sourceKey) return { ok: false };
    if (info.excludeMaker && info.makerKey && key === info.makerKey) {
      skipped.push([spec.label, '与写这单的执行者相同']);
      return { ok: false };
    }
    for (const ch of spec.channels) {
      const o = orders.get(ch);
      if (o?.active && o.state === '停用') {
        skipped.push([spec.label, `调遣令停用 ${ch}`]);
        return { ok: false };
      }
    }
    if (key === 'codex' && isCodexQuotaLimited(quota, nowMs)) {
      skipped.push([spec.label, 'Codex 用量已满']);
      return { ok: false };
    }
    const cnt = countsByKey[key] || { running: 0, queued: 0, inflight: 0 };
    const limit = executorMaxInflight(key, env);
    if (!allowFull && cnt.inflight >= limit) {
      skipped.push([spec.label, `达到在途上限（${cnt.inflight}/${limit}）`]);
      return { ok: false };
    }
    return { ok: true, spec, inflight: cnt.inflight, running: cnt.running, limit };
  };

  const pickBest = (keys, opts) => {
    const eligible = [];
    for (let idx = 0; idx < keys.length; idx++) {
      const res = checkAvailable(keys[idx], opts);
      if (!res.ok) continue;
      eligible.push({ ...res, idx, isSource: keys[idx] === sourceKey ? 1 : 0 });
    }
    eligible.sort((a, b) => a.inflight - b.inflight || a.running - b.running || a.isSource - b.isSource || a.idx - b.idx);
    return eligible[0] ?? null;
  };

  const preferred = info.preferred.filter(k => Object.hasOwn(CANDIDATE_SPECS, k));
  const capable = info.capable.filter(k => Object.hasOwn(CANDIDATE_SPECS, k) && !preferred.includes(k));
  const allCapable = [...preferred, ...capable];

  let chosen = null;
  let reasonTag = null;

  // 1. 先从擅长这类活的执行者里选合计最少的（未满上限）
  if (preferred.length) {
    chosen = pickBest(preferred, { allowFull: false, allowSource: false });
    if (chosen) reasonTag = '擅长';
  }
  // 2. 擅长的都满了，才给其他能做的（未满上限）
  if (!chosen && capable.length) {
    chosen = pickBest(capable, { allowFull: false, allowSource: false });
    if (chosen) reasonTag = '负载';
  }
  // 3. 全满就排到最少者队里，不丢单（含原执行者参与比较，免得把已多的往更满处推）
  if (!chosen && allCapable.length) {
    chosen = pickBest(allCapable, { allowFull: true, allowSource: true });
    if (chosen) {
      reasonTag = preferred.includes(chosen.spec.capKey) && chosen.spec.capKey !== sourceKey ? '擅长' : '负载';
    }
  }

  const decisionMs = performance.now() - t0;
  if (!chosen) return { candidate: null, reasonTag: null, skipped, decisionMs };

  const { spec } = chosen;
  return {
    candidate: {
      capKey: spec.capKey,
      name: spec.name,
      label: spec.label,
      to: spec.to,
      model: spec.model(),
      tier: spec.tier || null,
      effort: spec.effort || null,
      liveCount: chosen.inflight,
      inflightCount: chosen.inflight,
      runningCount: chosen.running,
      allFull: chosen.inflight >= chosen.limit,
    },
    reasonTag,
    skipped,
    decisionMs,
  };
}

const VALUE_FLAGS = new Set([
  '--model', '--cwd', '--report', '--type', '--prompt', '--max-turns', '--system-prompt',
  '--models-config', '--resume-session', '--resumed-from', '--workspace',
  '--desktop-source', '--desktop-revision', '--reasoning-effort', '--name', '--budget', '--line',
]);

function splitCommandArgs(argv) {
  const [command, ...rest] = argv;
  const positionals = [];
  const entries = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    if (VALUE_FLAGS.has(token) && i + 1 < rest.length) {
      entries.push([token, rest[++i]]);
    } else {
      entries.push([token, null]);
    }
  }
  return { command, positionals, entries };
}

/** 把任意执行者派发参数原地改写为目标候选执行者的 CLI 参数，保留 brief、cwd、report 与 review。 */
export function rewriteArgsForCandidate(argv, candidate) {
  const { command, positionals, entries } = splitCommandArgs(argv);
  const flagMap = new Map(entries);
  const taskType = flagMap.get('--type');
  const isCopyText = command === 'bulk' || taskType === 'copy' || taskType === 'translation';

  const keep = allowed => {
    const out = [];
    for (const [k, v] of entries) {
      if (!allowed.has(k)) continue;
      if (v === null) out.push(k);
      else out.push(k, v);
    }
    return out;
  };

  if (candidate.name === 'astra' || candidate.capKey === 'codex') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--expect-changes', '--quiet', '--json', '--verbose', '--models-config']);
    return {
      args: ['code', ...positionals, ...keep(allowed), '--astra', '--no-fast'],
      model: candidate.model,
      route: candidate.model,
      tier: 'high',
      effort: 'high',
    };
  }

  if (candidate.name === 'neon' || candidate.capKey === 'neon') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--type', '--low', '--high', '--xhigh', '--expect-changes', '--quiet', '--json', '--verbose', '--models-config']);
    const kept = keep(allowed);
    const effort = flagMap.has('--low') ? 'low' : flagMap.has('--high') ? 'high' : 'xhigh';
    if (!flagMap.has('--low') && !flagMap.has('--high') && !flagMap.has('--xhigh')) kept.push('--xhigh');
    kept.push('--model', 'apily-neon');
    return {
      args: [command === 'bulk' ? 'bulk' : 'copy', ...positionals, ...kept],
      model: 'apily-neon',
      route: 'apily-neon',
      tier: effort,
      effort,
    };
  }

  if (candidate.name === 'gemini' || candidate.capKey === 'agy') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--type', '--low', '--high', '--xhigh', '--no-voice', '--quiet', '--json', '--verbose', '--models-config']);
    const kept = keep(allowed);
    if (!isCopyText) kept.push('--agent-mode');
    const effort = flagMap.has('--low') ? 'low' : flagMap.has('--high') ? 'high' : 'xhigh';
    if (!flagMap.has('--low') && !flagMap.has('--high') && !flagMap.has('--xhigh')) kept.push('--xhigh');
    return {
      args: [command === 'bulk' ? 'bulk' : 'copy', ...positionals, ...kept],
      model: 'agy',
      route: 'agy',
      tier: effort,
      effort,
    };
  }

  if (candidate.name === 'grok' || candidate.capKey === 'grok') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--quiet', '--json', '--verbose']);
    return {
      args: ['grok-cli', ...positionals, ...keep(allowed)],
      model: 'grok-cli:default',
      route: 'grok-cli:default',
      tier: null,
      effort: null,
    };
  }

  if (candidate.name === 'sonnet') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--expect-changes', '--max-turns', '--system-prompt', '--quiet', '--json', '--verbose', '--models-config']);
    return {
      args: ['sonnet', ...positionals, ...keep(allowed)],
      model: 'claude-sonnet',
      route: 'claude-sonnet',
      tier: 'sonnet',
      effort: null,
    };
  }

  if (candidate.name === 'agy-sonnet') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--type', '--quiet', '--json', '--verbose', '--models-config']);
    const kept = keep(allowed);
    if (!isCopyText) kept.push('--agent-mode');
    kept.push('--model', 'claude-sonnet-5-5-high');
    return {
      args: [command === 'bulk' ? 'bulk' : 'copy', ...positionals, ...kept],
      model: 'agy:claude-sonnet-5-5-high',
      route: 'agy:claude-sonnet-5-5-high',
      tier: 'high',
      effort: 'high',
    };
  }

  throw new Error(`不支持改派到候选执行者：${candidate?.name || candidate?.capKey || 'unknown'}`);
}
