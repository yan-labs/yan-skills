import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startGeminiBridge } from '../src/gemini-bridge.mjs';
import { loadModelsConfig } from '../src/config.mjs';

async function fixture(t) {
  const requests = [];
  let responses = [];
  let status = 200;
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(raw) });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(responses.shift() ?? { candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }], modelVersion: 'gemini-4-neon', usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 2, cachedContentTokenCount: 4 } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const bridge = await startGeminiBridge({ baseURL: `http://127.0.0.1:${upstream.address().port}/v1beta`, apiKey: 'fake-upstream-secret', model: 'gemini-4-neon', maxOutputTokens: 2048, headers: {} });
  t.after(async () => { await bridge.close(); await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }); });
  const post = (body, path = '/v1/messages', headers = { 'x-api-key': bridge.apiKey }) => fetch(bridge.baseURL + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { bridge, requests, post, queue(...values) { responses.push(...values); }, setStatus(code) { status = code; } };
}
const basic = { messages: [{ role: 'user', content: 'hello' }], max_tokens: 100000 };

test('loopback auth, fixed model/route, usage and model version', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(basic, '/v1/messages', {})).status, 401);
  assert.equal((await f.post(basic, '/generateContent')).status, 404);
  const res = await f.post({ ...basic, model: 'attacker-model', system: 'be brief' });
  assert.equal(res.status, 200);
  const message = await res.json();
  assert.equal(message.model, 'gemini-4-neon');
  assert.equal(message.stop_reason, 'end_turn');
  assert.deepEqual(message.content, [{ type: 'text', text: 'done' }]);
  assert.deepEqual(message.usage, { input_tokens: 8, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 });
  assert.equal(f.requests[0].path, '/v1beta/models/gemini-4-neon:generateContent');
  assert.equal(f.requests[0].key, 'fake-upstream-secret');
  assert.equal(f.requests[0].body.generationConfig.maxOutputTokens, 2048);
  assert.deepEqual(f.requests[0].body.systemInstruction, { parts: [{ text: 'be brief' }] });
  assert.equal(f.bridge.getModelVersion(), 'gemini-4-neon');
  assert.deepEqual(f.bridge.getUsage(), { requestCount: 1, inputTokens: 12, outputTokens: 5, cachedInputTokens: 4, reasoningOutputTokens: 2 });
});

test('tool calls keep thought signatures across turns; results map back by name', async t => {
  const f = await fixture(t);
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  f.queue({ candidates: [{ content: { role: 'model', parts: [
    { functionCall: { name: 'Read', args: { path: 'a' } }, thoughtSignature: 'SIG_A' },
    { functionCall: { name: 'Read', args: { path: 'b' } } },
  ] }, finishReason: 'STOP' }], usageMetadata: {} });
  const first = await (await f.post({ messages: [{ role: 'user', content: 'read both' }], tools: [{ name: 'Read', description: 'Read a file', input_schema: schema }], tool_choice: { type: 'auto' } })).json();
  assert.equal(first.stop_reason, 'tool_use');
  const [a, b] = first.content;
  assert.deepEqual([a.name, a.input.path, b.input.path], ['Read', 'a', 'b']);
  const sent = f.requests[0].body;
  assert.deepEqual(sent.tools, [{ functionDeclarations: [{ name: 'Read', description: 'Read a file', parametersJsonSchema: schema }] }]);
  assert.deepEqual(sent.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });

  await f.post({ messages: [
    { role: 'user', content: 'read both' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x' }, a, b] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: a.id, content: 'file A' }, { type: 'tool_result', tool_use_id: b.id, content: [{ type: 'text', text: 'missing' }], is_error: true }] },
  ], tools: [{ name: 'Read', input_schema: schema }] });
  const contents = f.requests[1].body.contents;
  assert.deepEqual(contents.map(c => c.role), ['user', 'model', 'user']);
  assert.deepEqual(contents[1].parts, [
    { functionCall: { name: 'Read', args: { path: 'a' } }, thoughtSignature: 'SIG_A' },
    { functionCall: { name: 'Read', args: { path: 'b' } } },
  ]);
  assert.deepEqual(contents[2].parts[0], { functionResponse: { name: 'Read', response: { output: 'file A' } } });
  assert.match(contents[2].parts[1].functionResponse.response.error, /failed/);
});

test('history from an earlier process uses the skip marker; orphan results are rejected', async t => {
  const f = await fixture(t);
  await f.post({ messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'old_1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old_1', content: 'ok' }] },
  ] });
  assert.equal(f.requests[0].body.contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  await f.post({ messages: [{ role: 'system', content: 'mid-run note' }, { role: 'user', content: 'hi' }], system: 'base' });
  assert.deepEqual(f.requests[1].body.systemInstruction, { parts: [{ text: 'base\n\nmid-run note' }] });
  const orphan = await f.post({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nope', content: 'x' }] }] });
  assert.equal(orphan.status, 400);
});

test('SSE stream, count_tokens and safe upstream errors', async t => {
  const f = await fixture(t);
  const raw = await (await f.post({ ...basic, stream: true })).text();
  const events = raw.trim().split('\n\n').map(event => JSON.parse(event.split('\ndata: ')[1]));
  assert.equal(events[0].type, 'message_start');
  assert.equal(events.at(-1).type, 'message_stop');
  f.queue({ totalTokens: 42 });
  const counted = await (await f.post(basic, '/v1/messages/count_tokens')).json();
  assert.deepEqual(counted, { input_tokens: 42 });
  assert.equal(f.requests[1].path, '/v1beta/models/gemini-4-neon:countTokens');
  assert.equal(f.requests[1].body.generateContentRequest.model, 'models/gemini-4-neon');
  f.setStatus(403);
  f.queue({ error: { code: 403, message: 'secret-bearing prose', status: 'PERMISSION_DENIED' } });
  const denied = await f.post(basic);
  assert.equal(denied.status, 403);
  const body = await denied.json();
  assert.equal(body.error.message, 'permission_denied');
  assert.doesNotMatch(JSON.stringify(body), /secret/);
});

test('config: gemini-generate route loads and requires x-goog-api-key pairing', () => {
  const config = loadModelsConfig();
  assert.equal(config['gemini-api-neon'].protocol, 'gemini-generate');
  assert.equal(config['gemini-api-neon'].authHeader, 'x-goog-api-key');
  assert.equal(config['gemini-api-neon'].model, 'gemini-4-neon');
});
