#!/usr/bin/env node
import { shortcutChildren } from './suites.mjs';
import { familyOf } from '../src/model-family.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAsserter } from './assert-helper.mjs';
import { MODEL_ALIASES, resolveBrief, shortRunOptions, splitShortArgs, withAmbition } from '../src/shortcuts.mjs';
import { runCode, reviewPrompt } from '../src/code-runner.mjs';
import { DEFAULT_EXECUTOR_SYSTEM_PROMPT } from '../src/run-task.mjs';
import { prepareCopyPrompt } from '../src/copy-voice.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { assert, finish } = createAsserter('短命令单测');
const scratch = mkdtempSync(join(tmpdir(), 'fleet-shortcuts-'));
const priorRunsDir = process.env.AGENT_FLEET_RUNS_DIR;
const priorBackend = process.env.FLEET_CODEX_BACKEND;
process.env.AGENT_FLEET_RUNS_DIR = scratch;
try {
  assert(prepareCopyPrompt({friendlyModel: 'apily-neon', prompt: '技术任务'}) === '技术任务', 'apily-neon 技术任务不注入文案语气');
  assert(prepareCopyPrompt({friendlyModel: 'copy', prompt: '文案'}).includes('COPY VOICE'), 'copy 文案路由注入语气');
  assert(prepareCopyPrompt({friendlyModel: 'copy', prompt: '文案', noVoice: true}) === '文案', 'copy 可显式跳过语气');
  assert(prepareCopyPrompt({friendlyModel: 'apily-neon', prompt: '文案', copyVoice: true}).includes('COPY VOICE'), '明确文案任务注入语气');
  const ambition = '## 许愿式高目标\nmake this 100x faster';
  assert(withAmbition('任务', ambition) === `任务\n\n${ambition}`, '直接派单默认附加许愿块');
  assert(withAmbition('任务', ambition, true) === '任务', '显式关闭许愿块');
  assert(withAmbition(ambition, ambition) === ambition, '已含许愿块不重复');
  assert(withAmbition('引用 ## 许愿式高目标', ambition).endsWith(ambition), '仅引用标题仍注入');
  assert(withAmbition(ambition, ambition, true) === ambition, '关闭不改写已有正文');
  assert(splitShortArgs(['--no-ambition', '任务']).positionals[0] === '任务', '关闭参数不吞掉正文');
  assert(shortRunOptions('copy', ['复核代码并写临时测试脚本']).prompt.includes('临时测试'), 'Gemini 不按任务关键词限制工具用途');
  const models = JSON.parse(readFileSync(join(root, 'models.config.json'), 'utf8'));
  assert(models['apily-neon'].model === 'gemini-4-neon' && models['apily-neon'].baseURL === 'https://app.apily.ai' && models['apily-neon'].apiKeyEnv === 'APILY_AGENT_FLEET_API_KEY', 'apily-neon 配置正确');
  assert(Object.keys(models).filter(k => k.startsWith('apily-')).join(',') === 'apily-neon', 'Apily 只保留 apily-neon');
  assert(Object.keys(models).filter(k => !k.startsWith('$')).every(k => ['gemini', 'jev', 'claude-haiku', 'claude-sonnet', 'claude-opus', 'claude-fable', 'openai-gpt-sol', 'openai-gpt-terra', 'apily-neon', 'bailian-qwen4-max', 'bailian-deepseek-flash'].includes(k)), 'models.config.json 只含留存模型');
  const brief = join(scratch, 'brief.md');
  writeFileSync(brief, '来自文件的任务');
  for (const [alias, model] of Object.entries({
    copy: 'agy', grok: 'grok-cli:default',
    bulk: 'agy', gpt: 'codex', openai: 'openai-gpt-sol',
  })) assert(MODEL_ALIASES[alias] === model && shortRunOptions(alias, ['任务']).model === model, `${alias} 映射模型`);
  assert(resolveBrief(brief) === '来自文件的任务', '存在的 brief 文件读取内容');
  assert(resolveBrief('直接写的任务') === '直接写的任务', '非文件参数当文本');
  const defaults = shortRunOptions('copy', [brief]);
  assert(defaults.prompt === '来自文件的任务' && defaults.maxTurns === undefined && defaults.quiet && defaults.cwd === process.cwd(), '默认 brief、不设轮数上限、安静、cwd');
  const custom = shortRunOptions('copy', ['--verbose', brief, '--model', 'custom', '--max-turns', '12', '--cwd', scratch, '--system-prompt', '额外']);
  assert(custom.model === 'custom' && custom.maxTurns === 12 && !custom.quiet && custom.cwd === scratch && custom.systemPrompt === '额外', '显式参数覆盖默认值');
  assert(splitShortArgs(['--review', brief]).positionals[0] === brief, '布尔选项在 brief 前也能解析');
  assert(splitShortArgs(['--terra', '--sol', '--astra', '--fast', '--no-fast', brief]).positionals[0] === brief, 'terra/sol/astra 与 no-fast 不吞掉正文');
  assert(DEFAULT_EXECUTOR_SYSTEM_PROMPT.includes('禁止调用 Agent/Task 工具，禁止转派任务'), '默认系统提示禁止转派');
  assert(reviewPrompt().includes('你是独立复核者'), 'review 模板来自唯一文档段落');
  const missing = await runCode({ prompt: '不发送', cwd: scratch, codexBin: join(scratch, 'missing-codex') });
  assert(!missing.ok && missing.errorObject.code === 'ENOENT', '缺少 codex 返回原始失败证据');
  const mockCodex = join(scratch, 'mock-codex');
  const captured = join(scratch, 'captured.txt');
  const capturedArgs = join(scratch, 'args.txt');
  writeFileSync(mockCodex, `#!/bin/sh
printf '%s\n' "$@" > "$FLEET_TEST_ARGS"
out=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out=$1; fi
  shift
done
cat > "$FLEET_TEST_CAPTURE"
printf '审查完成\n' > "$out"
printf 'mock codex log\n'
`);
  chmodSync(mockCodex, 0o755);
  process.env.FLEET_TEST_CAPTURE = captured;
  process.env.FLEET_TEST_ARGS = capturedArgs;
  process.env.FLEET_CODEX_BACKEND = 'exec';
  const code = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, review: true });
  assert(code.ok && familyOf(code.model) === 'sol' && code.serviceTier === null && code.result.trim() === '审查完成', '模拟 Codex review 默认 Sol 普通模式 正常结束并读取 result');
  assert(readFileSync(captured, 'utf8').startsWith(reviewPrompt()) && readFileSync(captured, 'utf8').endsWith('检查文件'), 'review 模板拼在 brief 前');
  assert(readFileSync(code.logPath, 'utf8').includes('mock codex log'), 'Codex stdout 写入同名 log');
  const args = readFileSync(capturedArgs, 'utf8');
  assert(!args.includes('service_tier="priority"'), 'Codex 默认不开 fast (priority)');
  assert(args.includes('model_reasoning_effort=medium') && args.includes('danger-full-access') && args.includes(scratch), 'review 默认 Sol 使用 medium、全权限 sandbox 和指定 cwd');
  const terraDefault = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex });
  assert(familyOf(terraDefault.model) === 'terra' && terraDefault.tier === 'high' && terraDefault.serviceTier === null, '普通任务默认 Terra high 普通模式');
  const noFast = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, noFast: true });
  assert(familyOf(noFast.model) === 'terra' && noFast.serviceTier === null, '--no-fast 关闭 fast');
  assert(!readFileSync(capturedArgs, 'utf8').includes('service_tier='), '--no-fast 不传 service_tier');
  const luna = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, luna: true });
  assert(familyOf(luna.model) === 'sol' && luna.serviceTier === null, '--luna 已停派，自动改用 Sol 普通模式');
  const sol = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, sol: true });
  assert(familyOf(sol.model) === 'sol', '--sol 选择 Sol');
  const astra = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, astra: true });
  assert(familyOf(astra.model) === 'astra' && astra.family === 'astra' && astra.serviceTier === null, '--astra 选择 Astra 且默认普通模式');
  const persistent = await runCode({ prompt: '检查文件', cwd: scratch, codexBin: mockCodex, persistent: true });
  assert(persistent.family === 'astra' && persistent.tier === 'persistent', '--persistent 自动选 Astra');
  for (const flag of ['luna', 'astra', 'terra']) {
    let rejected = false;
    try { await runCode({ prompt: 'x', sol: true, [flag]: true }); } catch (error) { rejected = /--sol/.test(error.message); }
    assert(rejected, '--sol 与 ' + flag + ' 互斥');
  }
  let fastConflict = false;
  try { await runCode({ prompt: 'x', fast: true, noFast: true }); } catch (error) { fastConflict = /--fast.*--no-fast/.test(error.message); }
  assert(fastConflict, '--fast 与 --no-fast 互斥');
  delete process.env.FLEET_TEST_CAPTURE;
  delete process.env.FLEET_TEST_ARGS;
} finally {
  if (priorBackend === undefined) delete process.env.FLEET_CODEX_BACKEND;
  else process.env.FLEET_CODEX_BACKEND = priorBackend;
  if (priorRunsDir === undefined) delete process.env.AGENT_FLEET_RUNS_DIR;
  else process.env.AGENT_FLEET_RUNS_DIR = priorRunsDir;
  rmSync(scratch, { recursive: true, force: true });
}
if (process.argv[2] !== '--separate') {
  for (const file of shortcutChildren) await import('./' + file);
}
finish();
