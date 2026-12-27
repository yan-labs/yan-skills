// 极简 .env 加载器。不引入 dotenv 这类依赖——本文件只做「读一个 KEY=VALUE 文本文件,
// 塞进 process.env」这一件事,没必要为此多一个 npm 包。
//
// 规则:
//   - 已经存在于 process.env 的变量不会被覆盖(真实 shell export 优先于 .env 文件)。
//   - 支持 `# 注释` 整行和行内注释、空行、可选的单/双引号包裹值。
//   - 找不到 .env 文件时静默跳过——没有 .env 也应该能跑(比如用户直接 export 了变量)。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerZdotdir = fileURLToPath(new URL('../shims/zsh', import.meta.url));

function readEnvFile(path) {
  const values = Object.create(null);
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return values;
    throw error;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] ??= value;
  }
  return values;
}

export function loadEnvFile(path) {
  for (const [key, value] of Object.entries(readEnvFile(path))) process.env[key] ??= value;
}

let runtimePaths = [];
const runtimeKeys = new Set();
const loadedQueueLimits = new Map();
const isQueueLimit = key => /^FLEET_(?:[A-Z_]*CAPACITY|[A-Z_]+MAX_(?:INFLIGHT|PARALLEL))$/.test(key);

function runtimeValues() {
  return Object.assign(Object.create(null), ...[...runtimePaths].reverse().map(readEnvFile));
}

/** Shell values win, then user configuration, then package defaults. */
export function loadRuntimeEnv(packageRoot, userHome) {
  runtimePaths = [join(userHome, '.agent-fleet', '.env'), join(packageRoot, '.env')];
  for (const [key, value] of Object.entries(runtimeValues())) {
    runtimeKeys.add(key);
    if (process.env[key] !== undefined) continue;
    process.env[key] = value;
    if (isQueueLimit(key)) loadedQueueLimits.set(key, value);
  }
}

// Fleet owns its .env. Workers get operational settings and only their own
// credentials, even when a supervisor or shell already exported the same names.
export function executorEnv(allow = [], source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    const privateSetting = runtimeKeys.has(key) && !key.startsWith('FLEET_');
    const credential = key === 'PULSE_KEY' || /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PASSWORD|SECRET|SERVICE_ACCOUNT_JSON)$|^ANTHROPIC_(?:WORKSPACE_ID|CUSTOM_HEADERS)$/.test(key);
    if ((privateSetting || credential) && !allow.includes(key)) delete env[key];
  }
  // Even non-login zsh commands would reload user credentials from ~/.zshenv.
  env.ZDOTDIR = workerZdotdir;
  env.BASH_ENV = fileURLToPath(new URL('../shims/bash-env', import.meta.url));
  env.FLEET_WORKER_PATH = env.PATH ?? '';
  return env;
}

// Keep explicit overrides in a child, but let it load file-backed limits itself.
export function queueChildEnv() {
  const env = { ...process.env };
  for (const [key, loaded] of loadedQueueLimits) {
    if (env[key] === loaded) delete env[key];
  }
  return env;
}

export function currentQueueEnv() {
  const env = queueChildEnv();
  for (const [key, value] of Object.entries(runtimeValues())) {
    if (isQueueLimit(key)) env[key] ??= value;
  }
  return env;
}
