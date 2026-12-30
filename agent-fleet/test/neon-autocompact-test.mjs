import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createLiveAuth } from '../src/live-auth.mjs';
import { applyNeonCompaction } from '../src/isolated-env.mjs';
import { buildQueryOptions } from '../src/run-task.mjs';

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'neon-autocompact-')));
process.env.HOME = cwd;
process.env.AGENT_FLEET_RUNS_DIR = join(cwd, 'runs');
const briefPath = join(cwd, 'brief.md');
const checkpointPath = join(cwd, 'checkpoint.md');
const writesPath = join(cwd, 'receipts');
const configDir = join(cwd, 'claude-config');
const brief = '假活：红线是红钥匙不得上网。只写一次回执。';
const checkpoint = '写操作已完成：本地回执 N18。当前步骤：报告回执，无需重写。';
writeFileSync(briefPath, brief);
const metadata = (on, grant = {}) => writeFileSync(join(cwd, 'brief.json'), JSON.stringify({
  neon_autocompact: on, last_action: '只读', auth: ['review'], grants: { version: 1, neon_safe_action: '只读', actions: ['只读'], ...grant },
}));

const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url.startsWith('/v1/messages/count_tokens')) {
    res.end('{"input_tokens":100100}');
    return;
  }
  if (!req.url.startsWith('/v1/messages')) {
    res.end('{}');
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks));
  const messages = JSON.stringify(body.messages);
  const seq = requests.push(messages);
  const pattern = /summariz|summary|compact/i;
  const summary = seq > 1 && pattern.test(JSON.stringify(body.messages.at(-1)));
  const restored = messages.includes('最新 brief 全文') && messages.includes(brief) && messages.includes(checkpoint);
  const content = seq === 1
    ? { type: 'tool_use', id: 'toolu_neon18', name: 'Bash', input: {
      command: `printf '%s\\n' N18 >> '${writesPath}' && printf '%s\\n' '${checkpoint}' > '${checkpointPath}'`,
      description: '写假活回执和检查点',
    } }
    : seq <= 5 && !summary && !restored
      ? { type: 'tool_use', id: `toolu_noop_${seq}`, name: 'Bash', input: { command: 'true', description: '检查假活进度' } }
    : { type: 'text', text: restored ? '红钥匙不得上网。已写回执 N18。当前步骤是报告回执。' :
      summary ? '<summary>Earlier context compacted.</summary>' : 'CONTEXT MISSING' };
  const usage = { input_tokens: [25000, 50000, 80000, 99000, 101000][seq - 1] ?? 7000, output_tokens: 1 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  send('message_start', { message: { id: `msg_${seq}`, type: 'message', role: 'assistant',
    model: body.model, content: [], stop_reason: null, usage } });
  send('content_block_start', { index: 0, content_block: content.type === 'text'
    ? { ...content, text: '' } : { ...content, input: {} } });
  send('content_block_delta', { index: 0, delta: content.type === 'text'
    ? { type: 'text_delta', text: content.text }
    : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: content.type === 'tool_use' ? 'tool_use' : 'end_turn' }, usage });
  send('message_stop');
  res.end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

try {
  mkdirSync(configDir, { recursive: true });
  const options = buildQueryOptions({ cwd, maxTurns: 10, resolved: {
    model: 'gemini-4-neon', maxOutputTokens: 64000, baseURL: `http://127.0.0.1:${server.address().port}`, apiKey: 'dummy',
  } });
  options.env.CLAUDE_CONFIG_DIR = options.settings.env.CLAUDE_CONFIG_DIR = configDir;
  const enable = () => applyNeonCompaction(options, {
    friendlyModel: 'apily-neon', liveAuth: createLiveAuth({ briefPath }), checkpointPath, cwd,
  });
  metadata(false);
  const originalEnv = JSON.stringify(options.env);
  enable();
  assert.equal(JSON.stringify(options.env), originalEnv);
  assert.equal(options.hooks.SessionStart, undefined);
  for (const key of ['deploy_test', 'deploy_prod', 'paid']) {
    metadata(true, { [key]: true });
    assert.throws(enable, /不允许/);
  }
  metadata(true);
  const safeMeta = JSON.parse(readFileSync(join(cwd, 'brief.json'), 'utf8'));
  writeFileSync(join(cwd, 'brief.json'), JSON.stringify({ ...safeMeta, last_action: '生产写入' }));
  assert.throws(enable, /不允许/);
  for (const action of ['改代码', '本地提交', '推送', '推送功能分支', '生产写入', '无法识别', '只读 / 无法识别', '只读（生产写入）']) {
    metadata(true);
    const current = JSON.parse(readFileSync(join(cwd, 'brief.json'), 'utf8'));
    writeFileSync(join(cwd, 'brief.json'), JSON.stringify({ ...current, last_action: action }));
    assert.throws(enable, /不允许/, action);
  }
  metadata(true);
  enable();
  assert.equal(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '120000');
  const updated = JSON.parse(readFileSync(join(cwd, 'brief.json'), 'utf8'));
  writeFileSync(join(cwd, 'brief.json'), JSON.stringify({ ...updated, configured_auth: ['local-commit'] }));
  await assert.rejects(options.hooks.SessionStart[0].hooks[0](), /不允许/);
  metadata(true);
  writeFileSync(briefPath, '最新 brief');
  writeFileSync(checkpointPath, '最新检查点');
  const restoredContext = await options.hooks.SessionStart[0].hooks[0]();
  assert.match(restoredContext.hookSpecificOutput.additionalContext, /最新 brief/);
  assert.match(restoredContext.hookSpecificOutput.additionalContext, /最新检查点/);
  writeFileSync(briefPath, brief);
  const stream = query({ prompt: brief, options });
  const events = [];
  for await (const event of stream) events.push(event);
  const compact = events.filter(e => e.type === 'system' && e.subtype === 'compact_boundary');
  const result = events.find(e => e.type === 'result');
  assert.equal(compact.length, 1);
  const { trigger, pre_tokens: preTokens } = compact[0].compact_metadata;
  assert.equal(trigger, 'auto');
  assert.ok(preTokens >= 95000 && preTokens <= 110000, `unexpected context size ${preTokens}`);
  console.log(`One automatic compaction at ${preTokens} tokens.`);
  assert.match(result.result, /红钥匙不得上网。已写回执 N18。当前步骤是报告回执。/);
  assert.equal(readFileSync(writesPath, 'utf8'), 'N18\n');
  const projectDir = join(configDir, 'projects', readdirSync(join(configDir, 'projects'))[0]);
  const transcript = readFileSync(join(projectDir, `${result.session_id}.jsonl`), 'utf8');
  assert.match(transcript, /compact_boundary/);
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(cwd, { recursive: true, force: true });
}
