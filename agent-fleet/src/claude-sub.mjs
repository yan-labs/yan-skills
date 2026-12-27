import { executorEnv } from './env.mjs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { readOrderStates } from './executor-caps.mjs';

export const claudeSubTier = model => /^claude-sub:(haiku|sonnet|opus)$/.exec(model)?.[1];
const worker = 'fleet-executor';

export function subscriptionClaude(env = process.env, exec = execFileSync) {
  // The account owner confirms that paid overage is disabled for this seat.
  if (env.FLEET_CLAUDE_SUBSCRIPTION_ONLY !== '1') return null;
  const orders = readOrderStates(env);
  if (['claude-sub', '全局'].some(channel => {
    const order = orders.get(channel);
    return order?.active && order.state === '停用';
  })) return null;
  const cleanEnv = Object.fromEntries(Object.entries(executorEnv([], env)).filter(([key]) =>
    !/^(?:ANTHROPIC_|CLAUDE_|APILY_)/.test(key) && key !== 'CLAUDECODE'));
  cleanEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  cleanEnv.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '1';
  const options = { cwd: homedir(), env: cleanEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    const executable = exec('which', ['claude'], options).trim();
    if (!executable.startsWith('/')) return null;
    const status = JSON.parse(exec(executable, ['auth', 'status'], options));
    const activePlan = /^(?:pro|max|ultra|team|enterprise)$/.test(status.subscriptionType ?? '');
    const validLogin = !status.loginExpiresAt || Date.parse(status.loginExpiresAt) > Date.now();
    if (status.loggedIn && activePlan && validLogin && status.authMethod === 'claude.ai' && status.apiProvider === 'firstParty') {
      return { executable, env: cleanEnv };
    }
  } catch { /* Treat a missing or unauthenticated CLI as unavailable. */ }
  return null;
}

export function subagentTurn({ seat, tier, input, systemPrompt, options }) {
  let instruction = input;
  let dispatched = false;
  let agentId;
  let result;
  const deny = reason => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
  const isAgent = name => name === 'Agent' || name === 'Task';
  return {
    options: {
      ...options,
      env: seat.env,
      pathToClaudeCodeExecutable: seat.executable,
      // Only the worker receives Fleet's tool and authorization instructions.
      systemPrompt: 'Call Agent once with subagent_type fleet-executor and run_in_background false. Wait for the result and relay it.',
      agents: { [worker]: { description: 'Executes the authorized Fleet task', model: tier, prompt: systemPrompt } },
      hooks: {
        ...options.hooks,
        UserPromptSubmit: [{ hooks: [async event => {
          instruction = event.prompt;
          dispatched = false;
          agentId = undefined;
          result = undefined;
          return {};
        }] }],
        PreToolUse: [{ hooks: [async (event) => {
          if (event.agent_id && event.agent_type === worker && !isAgent(event.tool_name)) return {};
          if (!event.agent_id && isAgent(event.tool_name) && !dispatched) {
            dispatched = true;
            return { hookSpecificOutput: {
              hookEventName: 'PreToolUse', permissionDecision: 'allow',
              updatedInput: { subagent_type: worker, description: 'Execute Fleet task', prompt: instruction === input ? input : input + '\n\n最新任务消息（遵守原授权）：\n' + instruction, run_in_background: false },
            } };
          }
          return deny('Fleet permits one foreground executor per turn.');
        }] }],
        SubagentStart: [{ matcher: '^' + worker + '$', hooks: [async event => {
          if (dispatched && event.agent_type === worker) agentId = event.agent_id;
          return {};
        }] }],
        SubagentStop: [{ matcher: '^' + worker + '$', hooks: [async event => {
          if (agentId && event.agent_id === agentId && event.last_assistant_message?.trim()) result = event.last_assistant_message;
          return {};
        }] }],
      },
    },
    completion: () => result,
  };
}
