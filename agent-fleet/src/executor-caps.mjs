// 统一执行者并发与排队上限表（唯一真源：executor-caps.json），涵盖 Neon、agy 与 Gemini 桌面版。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCodexModel, resolveCodexModel } from './model-family.mjs';

const CAPS_PATH = fileURLToPath(new URL('./executor-caps.json', import.meta.url));
export const EXECUTOR_CAPS = Object.freeze(JSON.parse(readFileSync(CAPS_PATH, 'utf8')));

export const DEFAULT_NEON_MAX_PARALLEL = EXECUTOR_CAPS.neon.defaultMaxParallel;
export const DEFAULT_NEON_MAX_QUEUED = EXECUTOR_CAPS.neon.defaultMaxQueued;
export const DEFAULT_AGY_MAX_PARALLEL = EXECUTOR_CAPS.agy.defaultMaxParallel;
export const GEMINI_APP_MAX_PARALLEL = EXECUTOR_CAPS['gemini-app'].defaultMaxParallel;

const LIVE_STATES = new Set(['queued', 'running', 'parked', 'waiting']);
const NEON_MODEL_RE = /^apily-(?:neon|copy|argon)$/i;
const AGY_CLAUDE_RE = /^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$/;

function parseCapInt(raw, fallback, min = 1) {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  const n = Number(text);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function capKeyOfModel(model) {
  const text = String(model ?? '').trim();
  if (!text) return null;
  if (NEON_MODEL_RE.test(text)) return 'neon';
  if (text === 'gemini-app:carbon') return 'gemini-app';
  if (text === 'agy' || text.startsWith('agy:') || AGY_CLAUDE_RE.test(text)) return 'agy';
  return null;
}

export function isNeonModel(model) {
  return capKeyOfModel(model) === 'neon';
}

export function neonMaxParallel(env = process.env) {
  return parseCapInt(env[EXECUTOR_CAPS.neon.maxParallelEnv], DEFAULT_NEON_MAX_PARALLEL, 1);
}

export function neonMaxQueued(env = process.env) {
  return parseCapInt(env[EXECUTOR_CAPS.neon.maxQueuedEnv], DEFAULT_NEON_MAX_QUEUED, 0);
}

export function agyMaxParallel(env = process.env) {
  return parseCapInt(env[EXECUTOR_CAPS.agy.maxParallelEnv], DEFAULT_AGY_MAX_PARALLEL, 1);
}

export function executorCap(key, env = process.env) {
  const spec = key ? EXECUTOR_CAPS[key] : null;
  if (!spec) return null;
  return {
    key,
    label: spec.label,
    maxParallel: spec.maxParallelEnv ? parseCapInt(env[spec.maxParallelEnv], spec.defaultMaxParallel, 1) : spec.defaultMaxParallel,
    maxQueued: spec.maxQueuedEnv ? parseCapInt(env[spec.maxQueuedEnv], spec.defaultMaxQueued, 0) : spec.defaultMaxQueued,
    enforceInQueue: Boolean(spec.enforceInQueue),
    overflowReroute: Boolean(spec.overflowReroute),
  };
}

export function executorCapBusy(row, rows, env = process.env) {
  const key = capKeyOfModel(row?.model);
  if (!key) return false;
  const cap = executorCap(key, env);
  if (!cap?.enforceInQueue) return false;
  const running = rows.filter(r => (!row.runId || r.runId !== row.runId) && capKeyOfModel(r.model) === key && r.state === 'running').length;
  return running >= cap.maxParallel;
}

export function capLiveCounts(key, rows, excludeRunId = null) {
  let running = 0;
  let queued = 0;
  for (const r of rows) {
    if (!r || (excludeRunId && r.runId === excludeRunId)) continue;
    if (capKeyOfModel(r.model) !== key) continue;
    if (r.state === 'running') running++;
    else if (r.state === 'queued') queued++;
  }
  return { running, queued };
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

// Neon 超限改派候选：优先其他三家主力（Codex Astra、agy、Claude Sonnet），均不可用再兜底 agy-sonnet / Grok / Kollab Neon。
const OVERFLOW_PRIMARY = ['astra', 'gemini', 'sonnet'];
const OVERFLOW_FALLBACK = ['agy-sonnet', 'grok', 'neon-kollab'];

const OVERFLOW_SPECS = Object.freeze({
  astra: {
    name: 'astra',
    label: 'GPT Astra',
    to: 'gpt',
    tier: 'astra',
    channels: ['codex'],
    model: () => resolveCodexModel('astra', { log: () => {} }),
    matchesRow: r => isCodexModel(r.model),
  },
  gemini: {
    name: 'gemini',
    label: 'Gemini（agy）',
    to: 'gemini',
    effort: 'xhigh',
    channels: ['gemini-sub'],
    usesAgyCap: true,
    model: () => 'agy',
    matchesRow: r => r.model === 'agy',
  },
  sonnet: {
    name: 'sonnet',
    label: 'Claude Sonnet',
    to: 'claude',
    tier: 'sonnet',
    channels: ['claude-sub', 'claude-api'],
    model: () => 'claude-sonnet',
    matchesRow: r => /^claude-(?:haiku|sonnet|opus|fable)$/.test(String(r.model || '')),
  },
  'agy-sonnet': {
    name: 'agy-sonnet',
    label: 'Claude Sonnet（agy）',
    to: 'gemini',
    effort: 'high',
    channels: ['gemini-sub'],
    usesAgyCap: true,
    model: () => 'agy:claude-sonnet-5-5-high',
    matchesRow: r => String(r.model || '').startsWith('agy:claude-'),
  },
  grok: {
    name: 'grok',
    label: 'Grok',
    to: 'grok',
    channels: ['grok'],
    model: () => 'grok-cli:default',
    matchesRow: r => /^grok/i.test(String(r.model || '')),
  },
  'neon-kollab': {
    name: 'neon-kollab',
    label: 'Gemini Neon（Kollab）',
    to: 'gemini',
    effort: 'xhigh',
    channels: ['kollab-gateway'],
    model: () => 'kollab-gateway-neon',
    matchesRow: r => /^kollab-gateway(?:$|-)/.test(String(r.model || '')),
  },
});

export function pickOverflowCandidate(rows, {
  env = process.env,
  quota = null,
  isCodexQuotaLimited = () => false,
  nowMs = Date.now(),
  excludeRunId = null,
} = {}) {
  const t0 = performance.now();
  const orders = readOrderStates(env, nowMs);
  const globalOrder = orders.get('全局');
  if (globalOrder?.active && globalOrder.state === '停用') {
    return { candidate: null, skipped: [['全局', '调遣令全局停用']], decisionMs: performance.now() - t0 };
  }
  const activeRows = rows.filter(r => r && (!excludeRunId || r.runId !== excludeRunId) && LIVE_STATES.has(r.state));
  const agyLimit = agyMaxParallel(env);
  const agyLive = activeRows.filter(r => capKeyOfModel(r.model) === 'agy').length;
  const skipped = [];

  const evaluate = names => {
    const eligible = [];
    for (let idx = 0; idx < names.length; idx++) {
      const name = names[idx];
      const spec = OVERFLOW_SPECS[name];
      let blocked = '';
      for (const ch of spec.channels) {
        const o = orders.get(ch);
        if (o?.active && o.state === '停用') {
          blocked = `调遣令停用 ${ch}`;
          break;
        }
      }
      if (!blocked && name === 'astra' && isCodexQuotaLimited(quota, nowMs)) {
        blocked = 'Codex 用量已满';
      }
      if (!blocked && spec.usesAgyCap && agyLive >= agyLimit) {
        blocked = `agy 达到并发上限（${agyLive}/${agyLimit}）`;
      }
      if (blocked) {
        skipped.push([spec.label, blocked]);
        continue;
      }
      let liveCount = 0;
      let runningCount = 0;
      for (const r of activeRows) {
        if (!spec.matchesRow(r)) continue;
        liveCount++;
        if (r.state === 'running') runningCount++;
      }
      eligible.push({ spec, liveCount, runningCount, idx });
    }
    eligible.sort((a, b) => a.liveCount - b.liveCount || a.runningCount - b.runningCount || a.idx - b.idx);
    return eligible[0] ?? null;
  };

  const chosen = evaluate(OVERFLOW_PRIMARY) ?? evaluate(OVERFLOW_FALLBACK);
  const decisionMs = performance.now() - t0;
  if (!chosen) return { candidate: null, skipped, decisionMs };

  const { spec } = chosen;
  return {
    candidate: {
      name: spec.name,
      label: spec.label,
      to: spec.to,
      model: spec.model(),
      tier: spec.tier || null,
      effort: spec.effort || null,
      liveCount: chosen.liveCount,
      runningCount: chosen.runningCount,
    },
    skipped,
    decisionMs,
  };
}

const VALUE_FLAGS = new Set([
  '--model', '--cwd', '--report', '--type', '--prompt', '--max-turns', '--system-prompt',
  '--models-config', '--resume-session', '--resumed-from', '--workspace', '--gcpx-branch',
  '--desktop-source', '--desktop-revision', '--reasoning-effort',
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

/** 把 Neon 派发参数原地改写为目标候选执行者的 CLI 参数，保留 brief、cwd、report 与 review。 */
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

  if (candidate.name === 'astra') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--expect-changes', '--quiet', '--json', '--verbose', '--models-config']);
    return {
      args: ['code', ...positionals, ...keep(allowed), '--astra', '--no-fast'],
      model: candidate.model,
      tier: 'high',
      effort: 'high',
    };
  }

  if (candidate.name === 'gemini') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--type', '--low', '--high', '--xhigh', '--no-voice', '--quiet', '--json', '--verbose', '--models-config']);
    const kept = keep(allowed);
    if (!isCopyText) kept.push('--agent-mode');
    const effort = flagMap.has('--low') ? 'low' : flagMap.has('--high') ? 'high' : 'xhigh';
    if (!flagMap.has('--low') && !flagMap.has('--high') && !flagMap.has('--xhigh')) kept.push('--xhigh');
    return {
      args: [command === 'bulk' ? 'bulk' : 'copy', ...positionals, ...kept],
      model: 'agy',
      tier: effort,
      effort,
    };
  }

  if (candidate.name === 'sonnet') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--expect-changes', '--max-turns', '--system-prompt', '--quiet', '--json', '--verbose', '--models-config']);
    return {
      args: ['sonnet', ...positionals, ...keep(allowed)],
      model: 'claude-sonnet',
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
      tier: 'high',
      effort: 'high',
    };
  }

  if (candidate.name === 'grok') {
    const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--quiet', '--json', '--verbose']);
    return {
      args: ['grok-cli', ...positionals, ...keep(allowed)],
      model: 'grok-cli:default',
      tier: null,
      effort: null,
    };
  }

  // neon-kollab
  const allowed = new Set(['--prompt', '--cwd', '--report', '--review', '--type', '--low', '--high', '--xhigh', '--expect-changes', '--quiet', '--json', '--verbose', '--models-config']);
  const kept = keep(allowed);
  kept.push('--model', 'kollab-gateway-neon');
  return {
    args: [command === 'bulk' ? 'bulk' : 'copy', ...positionals, ...kept],
    model: 'kollab-gateway-neon',
    tier: flagMap.has('--low') ? 'low' : flagMap.has('--high') ? 'high' : 'xhigh',
    effort: flagMap.has('--low') ? 'low' : flagMap.has('--high') ? 'high' : 'xhigh',
  };
}
