import { executorEnv } from './env.mjs';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const shimPath = fileURLToPath(new URL('../shims', import.meta.url));
const shellStartup = fileURLToPath(new URL('../shell', import.meta.url));
const outputRedactor = fileURLToPath(new URL('../bin/session-redact', import.meta.url));

export function codexCommandEnvironment(env = process.env) {
  const path = [shimPath, ...(env.PATH ?? '').split(delimiter).filter(entry => entry && entry !== shimPath)].join(delimiter);
  // Scope startup to tool commands. Redirect before Codex captures and
  // persists the result, including output streamed while a tool still runs.
  const toolEnvironment = {
    PATH: path,
    ZDOTDIR: shellStartup,
    BASH_ENV: `${shellStartup}/startup`,
    FLEET_CODEX_OUTPUT_REDACTOR: outputRedactor,
  };
  for (const key of ['ZDOTDIR', 'BASH_ENV']) {
    if (env[key] !== undefined) toolEnvironment[`FLEET_CODEX_ORIGINAL_${key}`] = env[key];
  }
  return {
    env: { ...executorEnv(['OPENAI_API_KEY', 'CODEX_API_KEY'], env), PATH: path, NODE_USE_ENV_PROXY: '1' },
    // Login startup can replace PATH (for example via macOS path_helper).
    overrides: [
      '-c', 'allow_login_shell=false',
      ...Object.entries(toolEnvironment).flatMap(([key, value]) =>
        ['-c', `shell_environment_policy.set.${key}=${JSON.stringify(value)}`]),
      ...(env.FLEET_CODEX_MEMORIES === '1' ? [] : [
        '-c', 'memories.use_memories=false',
        '-c', 'memories.generate_memories=false',
      ]),
    ],
  };
}

const headlessOverrides = [
  'features.computer_use=false',
  'mcp_servers.node_repl.enabled=false',
  'mcp_servers.computer-use.enabled=false',
  ...['browser', 'chrome', 'codex-app-tools', 'computer-history', 'unified-computer-use']
    .map(name => `plugins."${name}@openai-bundled".enabled=false`),
].flatMap(setting => ['-c', setting]);

export function codexSessionOverrides(brief = '', grants = []) {
  const explicitGrant = grants.some(grant => /^(?:browser|gui)$/i.test(grant)) ||
    /^(?:浏览器|GUI)授权[：:]\s*(?:是|允许|已授权|yes|true)(?=\s|[。；,，]|$)/im.test(brief);
  const scopedGrant = brief.split('\n').some(line =>
    /^(?:允许范围|授权范围|正文补充)[：:]/.test(line) &&
    /(?:(?<!不)(?<!未)允许(?:使用)?|(?<!不)可使用|已授权使用|[：:]\s*)(?:(?:本机|已登录|现有|Mini 上的)\s*)*\s*(?:Chrome|浏览器|GUI|computer.use)(?!\s*(?:禁用|禁止|不授权|不可用))/i.test(line));
  return explicitGrant || scopedGrant ? [] : headlessOverrides;
}
