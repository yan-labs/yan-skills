import { existsSync, readFileSync, statSync } from 'node:fs';
import { CODEX_EFFORTS } from './model-family.mjs';

export const MODEL_ALIASES = Object.freeze({
  copy: 'agy',
  grok: 'grok-cli:default',
  bulk: 'agy',
  gpt: 'codex',
  openai: 'openai-gpt-sol',
  // Claude 官方端点直连，走订阅附赠的每月 API 额度（ANTHROPIC_CREDIT_API_KEY），不占 Claude App 用量。
  haiku: 'claude-haiku',
  sonnet: 'claude-sonnet',
  opus: 'claude-opus',
  fable: 'claude-fable',
});

const BOOLEAN_FLAGS = new Set(['force', 'any', 'local', 'follow', 'batch-asks', 'urgent', 'pending', 'quiet', 'verbose', ...CODEX_EFFORTS, 'max', 'terra', 'sol', 'luna', 'astra', 'fast', 'no-fast', 'review', 'json', 'full', 'expect-changes', 'judge', 'no-voice', 'no-continue', 'no-ambition', 'no-subagents', 'subagents', 'agent-mode', 'handoff', 'detach', 'attach', 'no-wait', 'wake-on-ask', 'wait', 'help']);

export function splitShortArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    if (equals !== -1 && ['line', 'owner', 'timeout', 'anchor', 'interval'].includes(arg.slice(2, equals))) {
      flags[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) flags[key] = true;
    else flags[key] = argv[++i];
  }
  return { positionals, flags };
}

export function resolveBrief(value) {
  if (typeof value !== 'string' || !value) throw new Error('缺少 brief：传文件路径或任务文本。');
  if (existsSync(value) && statSync(value).isFile()) return readFileSync(value, 'utf8');
  return value;
}

// 「完整的许愿块」的唯一定义（src/fleet-go.py 的 has_ambition_module 逐条对应，两边共用 test/fixtures/ambition-module-cases.json 校验）：
// 以块首行标题为锚，同一节（到下一个一、二级标题为止）含块内其余全部非空行，行尾空白与换行风格不计。
// 代码围栏内的引用、行内提到标题、只有标题或缺行的残片都不算已有模块。
function ambitionLines(text) {
  return String(text).split(/\r\n?|\n/).map(line => line.replace(/[ \t]+$/, ''));
}

export function hasAmbitionModule(text, block) {
  const [heading, ...rest] = ambitionLines(block).filter(Boolean);
  const required = new Set(rest);
  let fenced = false, inside = false, found = new Set();
  for (const line of ambitionLines(text)) {
    if (/^[ \t]*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (line === heading) { inside = true; found = new Set(); }
    else if (/^#{1,2} /.test(line)) inside = false;
    else if (inside && required.has(line)) found.add(line);
    if (inside && found.size === required.size) return true;
  }
  return false;
}

// 关闭时原样返回；已带完整模块时不再拼入；其余情况在末尾追加，用户正文从不被改写。
export function withAmbition(prompt, block, disabled = false) {
  return disabled || hasAmbitionModule(prompt, block) ? prompt : `${prompt}\n\n${block.trim()}`;
}

export function shortRunOptions(command, argv) {
  const { positionals, flags } = splitShortArgs(argv);
  const brief = flags.prompt ?? positionals[0];
  return {
    model: flags.model ?? MODEL_ALIASES[command],
    prompt: resolveBrief(brief),
    cwd: flags.cwd ?? process.cwd(),
    maxTurns: flags['max-turns'] === undefined ? undefined : Number(flags['max-turns']),
    quiet: !flags.verbose || Boolean(flags.quiet),
    systemPrompt: flags['system-prompt'],
    flags,
  };
}
