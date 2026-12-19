import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function familyOf(model = '') {
  return /^(?:gpt-[\d.]+-|claude-)?(sol|luna|astra|opus|sonnet|haiku|fable)(?:-[\d-]+)?$/.exec(model)?.[1] ?? null;
}
export const isCodexModel = model => ['sol', 'luna', 'astra'].includes(familyOf(model)) || /^gpt-[\d.]+-/i.test(String(model ?? ''));
export function latestModel(models, family) {
  return models.map(m => typeof m === 'string' ? m : m.slug ?? m.id)
    .filter(m => new RegExp(`^gpt-[0-9]+(?:\\.[0-9]+)*-${family}$`).test(m))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
}
export function codexFamily({ sol, luna, astra, persistent } = {}) {
  return astra || (persistent && !sol && !luna) ? 'astra' : 'sol';
}
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'persistent'];
export const CODEX_MAX_ERROR = '--max 仅用于原 Luna，Luna 已停派；GPT 默认 medium，可显式选择 --low/--medium/--high/--xhigh/--persistent。';
export const PERSISTENT_HINT = '提示：--persistent 请核对 brief 中可自动执行的 VERIFY 终点与时间预算。';

export function codexEffort(family, flags = {}) {
  const selected = CODEX_EFFORTS.filter(effort => flags[effort]);
  if (selected.length + Number(Boolean(flags.max)) > 1) {
    throw new Error('推理档位参数不能同用。');
  }
  if (flags.max) throw new Error(CODEX_MAX_ERROR);
  if (selected[0] === 'persistent' && family !== 'astra') {
    throw new Error('--persistent 仅支持 Astra。');
  }
  if (selected.length) return selected[0];
  const configured = process.env.FLEET_CODEX_EFFORT?.trim();
  if (!configured) {
    if (flags.review) return 'xhigh';
    const taskDefault = flags['codex-default-effort'];
    if (['medium', 'high', 'xhigh'].includes(taskDefault)) return taskDefault;
    return 'medium';
  }
  if (!CODEX_EFFORTS.slice(0, -1).includes(configured)) {
    throw new Error('FLEET_CODEX_EFFORT 仅支持 low、medium、high、xhigh；persistent 须显式传参。');
  }
  return configured;
}
export function resolveCodexModel(family, { cachePath = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), log = console.error } = {}) {
  const effectiveFamily = family === 'luna' ? 'sol' : family;
  if (effectiveFamily !== family) log(`[model] ${family} retired; using sol`);
  let model;
  try { model = latestModel(JSON.parse(readFileSync(cachePath, 'utf8')).models, effectiveFamily); } catch {}
  if (model) return model;
  const config = JSON.parse(readFileSync(new URL('../models.config.json', import.meta.url), 'utf8'));
  const fallback = config.$codexFallbacks[effectiveFamily];
  log(`[model] ${effectiveFamily}: cache unavailable; fallback ${fallback}`);
  return fallback;
}
const catalogs = new Map();
export async function resolveApiModel(resolved, { fetchModels = fetch, log = console.error } = {}) {
  const rawFamily = familyOf(resolved.model);
  if (resolved.protocol !== 'openai-responses' || !['sol', 'luna', 'astra'].includes(rawFamily)) return resolved;
  const family = rawFamily === 'luna' ? 'sol' : rawFamily;
  if (family !== rawFamily) log(`[model] ${rawFamily} retired; using sol`);
  const key = `${resolved.baseURL}:${resolved.apiKey}`;
  let catalog = catalogs.get(key);
  if (!catalog || catalog.expires < Date.now()) {
    try {
      const response = await fetchModels(`${resolved.baseURL.replace(/\/$/, '')}/models`, { headers: { Authorization: `Bearer ${resolved.apiKey}` }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      catalog = { models: (await response.json()).data, expires: Date.now() + 300000 };
      catalogs.set(key, catalog);
    } catch { catalog = null; }
  }
  const model = catalog && latestModel(catalog.models ?? [], family);
  if (!model) log(`[model] ${family}: API catalog unavailable; fallback ${resolved.fallbackModel}`);
  return { ...resolved, family, model: model || resolved.fallbackModel, subagentModel: model || resolved.fallbackModel };
}
