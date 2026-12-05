// Per-run, loopback-only Anthropic Messages → Google Gemini generateContent adapter.
// Used by `protocol: "gemini-generate"` routes (Gemini Developer API, x-goog-api-key).
// No tool execution happens here; the Agent SDK owns the tool loop.
//
// Gemini 3+/4 models attach an opaque `thoughtSignature` to function-call parts and
// reject the next turn when it is not echoed back. Anthropic tool_use blocks have no
// place for it, so the bridge keeps id → signature in memory for this run. History
// from a previous process (resume) falls back to Google's documented skip marker.
// Docs: https://ai.google.dev/gemini-api/docs/thought-signatures (checked 2026-12-06).
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BridgeError, sendSSE, errorType, json } from './openai-bridge.mjs';

const SKIP_SIGNATURE = 'skip_thought_signature_validator';
const fail = (code = 'unsupported_request') => { throw new BridgeError(code); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' ? value : fail('invalid_request');

function textBlocks(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return fail('invalid_request');
  return value.map(block => block?.type === 'text' ? string(block.text) : fail('unsupported_content')).join('\n');
}
function imagePart(block) {
  const source = block.source;
  if (source?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)) {
    return { inlineData: { mimeType: source.media_type, data: string(source.data) } };
  }
  return fail('unsupported_image');
}
// Tool results become one text response plus any images as sibling parts.
function toolResultParts(block, name) {
  const content = block.content ?? '';
  const texts = [];
  const images = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const item of content) {
      if (item?.type === 'text') texts.push(string(item.text));
      else if (item?.type === 'image') images.push(imagePart(item));
      else return fail('unsupported_tool_result');
    }
  } else return fail('invalid_request');
  const output = texts.join('\n');
  const response = block.is_error ? { error: `Tool execution failed:\n${output}` } : { output };
  return [{ functionResponse: { name, response } }, ...images];
}

export function convertRequest(body, resolved, signatures = new Map()) {
  if (!object(body) || !Array.isArray(body.messages)) return fail('invalid_request');
  const contents = [];
  const toolNames = new Map();
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const extraSystem = [];
  for (const message of body.messages) {
    if (['system', 'developer'].includes(message?.role)) { extraSystem.push(textBlocks(message.content)); continue; }
    if (!['user', 'assistant'].includes(message?.role)) return fail('unsupported_role');
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(blocks)) return fail('invalid_request');
    const parts = [];
    let firstCall = true;
    for (const block of blocks) {
      if (block?.type === 'text') { if (block.text) parts.push({ text: string(block.text) }); }
      else if (block?.type === 'image' && message.role === 'user') parts.push(imagePart(block));
      else if (block?.type === 'tool_use' && message.role === 'assistant') {
        if (!object(block.input)) return fail('invalid_tool_input');
        const id = string(block.id);
        toolNames.set(id, string(block.name));
        const part = { functionCall: { name: block.name, args: block.input } };
        // Only the first call of a parallel batch carries a signature upstream.
        const signature = signatures.get(id) ?? (firstCall ? SKIP_SIGNATURE : undefined);
        if (signature) part.thoughtSignature = signature;
        firstCall = false;
        parts.push(part);
      } else if (block?.type === 'tool_result' && message.role === 'user') {
        const name = toolNames.get(string(block.tool_use_id));
        if (!name) return fail('orphan_tool_result');
        parts.push(...toolResultParts(block, name));
      } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') continue;
      else return fail('unsupported_content');
    }
    push(message.role === 'assistant' ? 'model' : 'user', parts);
  }
  if (!contents.length) return fail('invalid_request');

  if (body.tools !== undefined && !Array.isArray(body.tools)) return fail('invalid_request');
  const declarations = (body.tools ?? []).map(tool => {
    if (!object(tool) || (tool.type && tool.type !== 'custom') || tool.defer_loading) return fail('unsupported_tool');
    if (!object(tool.input_schema)) return fail('invalid_tool_schema');
    return { name: string(tool.name), ...(tool.description !== undefined ? { description: string(tool.description) } : {}), parametersJsonSchema: tool.input_schema };
  });
  const maxOutputTokens = Math.min(Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : resolved.maxOutputTokens ?? 16384, resolved.maxOutputTokens ?? 16384);
  const result = { contents, generationConfig: { maxOutputTokens } };
  const system = [body.system !== undefined ? textBlocks(body.system) : '', ...extraSystem].filter(Boolean).join('\n\n');
  if (system) result.systemInstruction = { parts: [{ text: system }] };
  if (declarations.length) result.tools = [{ functionDeclarations: declarations }];
  if (body.tool_choice && declarations.length) {
    const choice = body.tool_choice;
    const config = choice.type === 'auto' ? { mode: 'AUTO' }
      : choice.type === 'any' ? { mode: 'ANY' }
      : choice.type === 'none' ? { mode: 'NONE' }
      : choice.type === 'tool' ? { mode: 'ANY', allowedFunctionNames: [string(choice.name)] }
      : fail('unsupported_tool_choice');
    result.toolConfig = { functionCallingConfig: config };
  }
  if (body.top_k !== undefined) return fail('unsupported_top_k');
  if (body.stop_sequences?.length) result.generationConfig.stopSequences = body.stop_sequences.map(string);
  if (typeof body.temperature === 'number') result.generationConfig.temperature = body.temperature;
  const format = body.output_config?.format;
  if (format) {
    if (format.type !== 'json_schema' || !object(format.schema)) return fail('unsupported_request_option');
    result.generationConfig.responseMimeType = 'application/json';
    result.generationConfig.responseJsonSchema = format.schema;
  }
  // Gemini thinks by default. Map the SDK effort tier onto thinkingLevel; hidden
  // thoughts are never returned to the SDK.
  const effort = body.output_config?.effort;
  if (effort !== undefined && typeof effort !== 'string') return fail('unsupported_request_option');
  if (effort === 'low') result.generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  else if (['high', 'xhigh', 'max'].includes(effort)) result.generationConfig.thinkingConfig = { thinkingLevel: 'high' };
  return result;
}

export function convertResponse(response, model, signatures = new Map()) {
  const candidate = response?.candidates?.[0];
  if (!object(response) || !object(candidate)) {
    throw new BridgeError(response?.promptFeedback?.blockReason ? 'upstream_prompt_blocked' : 'invalid_upstream_response', 502);
  }
  const content = [];
  for (const part of candidate.content?.parts ?? []) {
    if (part.thought) continue;
    if (typeof part.text === 'string') { if (part.text) content.push({ type: 'text', text: part.text }); }
    else if (object(part.functionCall)) {
      const args = part.functionCall.args ?? {};
      if (!part.functionCall.name || !object(args)) throw new BridgeError('invalid_upstream_tool_input', 502);
      const id = `toolu_${randomBytes(12).toString('hex')}`;
      if (typeof part.thoughtSignature === 'string') signatures.set(id, part.thoughtSignature);
      content.push({ type: 'tool_use', id, name: part.functionCall.name, input: args });
    } else if (!part.thoughtSignature) throw new BridgeError('unsupported_upstream_content', 502);
  }
  const finish = candidate.finishReason;
  if (!content.length && finish && !['STOP', 'MAX_TOKENS'].includes(finish)) throw new BridgeError('upstream_response_blocked', 502);
  const meta = response.usageMetadata ?? {};
  const cached = meta.cachedContentTokenCount ?? 0;
  return { id: `msg_${randomBytes(12).toString('hex')}`, type: 'message', role: 'assistant', model: response.modelVersion || model, content,
    stop_reason: content.some(block => block.type === 'tool_use') ? 'tool_use' : finish === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: Math.max(0, (meta.promptTokenCount ?? 0) - cached), output_tokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
      cache_read_input_tokens: cached, cache_creation_input_tokens: 0 } };
}

// Google error bodies carry a status enum; only these cross the local boundary.
const SAFE_UPSTREAM_STATUSES = new Set(['RESOURCE_EXHAUSTED', 'PERMISSION_DENIED', 'NOT_FOUND', 'INVALID_ARGUMENT', 'UNAUTHENTICATED', 'FAILED_PRECONDITION', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'INTERNAL']);

/** fetch injection is only for isolated tests; resolved settings are trusted run configuration. */
export async function startGeminiBridge(resolved, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const apiKey = randomBytes(32).toString('hex');
  const base = `${resolved.baseURL.replace(/\/+$/, '')}/models/${encodeURIComponent(resolved.model)}`;
  const signatures = new Map();
  const controllers = new Set();
  let messageRequests = 0;
  let modelVersion = '';
  const usage = { requestCount: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 };
  const server = createServer(async (req, res) => {
    const supplied = req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /, '');
    const valid = typeof supplied === 'string' && Buffer.byteLength(supplied) === Buffer.byteLength(apiKey) && timingSafeEqual(Buffer.from(supplied), Buffer.from(apiKey));
    if (!valid) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid_local_auth' } });
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(path)) return json(res, 404, { type: 'error', error: { type: 'invalid_request_error', message: 'unsupported_route' } });
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 600000);
    timer.unref();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 32 * 1024 * 1024) throw new BridgeError('request_too_large', 413); }
      let body;
      try { body = JSON.parse(raw); } catch { throw new BridgeError('invalid_json'); }
      const request = convertRequest(body, resolved, signatures);
      const counting = path.endsWith('/count_tokens');
      if (!counting) messageRequests++;
      const payload = counting ? { generateContentRequest: { model: `models/${resolved.model}`, ...request } } : request;
      const upstream = await fetchImpl(`${base}:${counting ? 'countTokens' : 'generateContent'}`, { method: 'POST',
        headers: { ...resolved.headers, 'x-goog-api-key': resolved.apiKey, 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal, redirect: 'error' });
      if (!upstream.ok) {
        let safeCode = 'upstream_http_error';
        try {
          const failure = await upstream.json();
          const status = failure?.error?.status;
          if (SAFE_UPSTREAM_STATUSES.has(status)) safeCode = status.toLowerCase();
        } catch { /* Invalid provider JSON remains a fixed safe error. */ }
        const status = Number.isInteger(upstream.status) && upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
        throw new BridgeError(safeCode, status);
      }
      let result;
      try { result = await upstream.json(); } catch { throw new BridgeError('invalid_upstream_json', 502); }
      if (counting) {
        if (!Number.isInteger(result?.totalTokens) || result.totalTokens < 0) throw new BridgeError('invalid_upstream_response', 502);
        return json(res, 200, { input_tokens: result.totalTokens });
      }
      const message = convertResponse(result, resolved.model, signatures);
      if (typeof result.modelVersion === 'string') modelVersion = result.modelVersion;
      const meta = result.usageMetadata ?? {};
      usage.requestCount += 1;
      usage.inputTokens += meta.promptTokenCount ?? 0;
      usage.outputTokens += (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0);
      usage.cachedInputTokens += meta.cachedContentTokenCount ?? 0;
      usage.reasoningOutputTokens += meta.thoughtsTokenCount ?? 0;
      if (body.stream) sendSSE(res, message); else json(res, 200, message);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) json(res, error instanceof BridgeError ? error.status : 502, { type: 'error', error: { type: errorType(error instanceof BridgeError ? error.status : 502), message: error instanceof BridgeError ? error.code : 'bridge_request_failed' } });
    } finally { clearTimeout(timer); controllers.delete(controller); }
  });
  server.requestTimeout = 600000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let closing;
  return { getUsage: () => ({ ...usage }), getMessageRequests: () => messageRequests, getModelVersion: () => modelVersion,
    baseURL: `http://127.0.0.1:${server.address().port}`, apiKey,
    close() { return closing ??= new Promise(resolve => { for (const controller of controllers) controller.abort(); server.close(resolve); server.closeAllConnections(); }); } };
}
