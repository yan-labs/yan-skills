import assert from 'node:assert/strict';
import { loadModelsConfig, resolveModel } from '../src/config.mjs';
import { buildIsolatedEnv, buildPinnedSettings } from '../src/isolated-env.mjs';
import { startMockAnthropicServer } from './mock-anthropic-server.mjs';

const config = loadModelsConfig();
const mock = await startMockAnthropicServer();
let count = 0;
try {
  for (const [name, def] of Object.entries(config).filter(([name]) => name.startsWith('bailian-'))) {
    assert.equal(def.subagentModel, def.model, `${name} 子 agent 映射`);
    const localConfig = { [name]: { ...def, baseURL: mock.baseURL, apiKeyEnv: 'FLEET_MAPPING_MOCK_KEY', headerEnvs: undefined } };
    const saved = process.env.FLEET_MAPPING_MOCK_KEY;
    process.env.FLEET_MAPPING_MOCK_KEY = 'local-mock-only';
    try {
      const resolved = resolveModel(name, localConfig);
      const env = buildIsolatedEnv(resolved);
      const settings = buildPinnedSettings(resolved);
      assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'sonnet');
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, def.subagentModel);
      assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, def.subagentModel);
      const response = await fetch(`${mock.baseURL}/v1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: env.ANTHROPIC_DEFAULT_SONNET_MODEL, messages: [{ role: 'user', content: 'mapping stub' }] }),
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(mock.receivedRequests.at(-1).body.model, def.subagentModel);
      count++;
    } finally {
      if (saved === undefined) delete process.env.FLEET_MAPPING_MOCK_KEY;
      else process.env.FLEET_MAPPING_MOCK_KEY = saved;
    }
  }
  assert.ok(count >= 2);
  // Claude 官方通道：用户级 key 没绑定工作区，必须带 anthropic-workspace-id 头，否则 400。
  const savedClaude = { key: process.env.ANTHROPIC_CREDIT_API_KEY, workspace: process.env.ANTHROPIC_WORKSPACE_ID };
  process.env.ANTHROPIC_CREDIT_API_KEY = 'local-mock-only';
  try {
    for (const name of ['claude-haiku', 'claude-sonnet', 'claude-opus', 'claude-fable']) {
      process.env.ANTHROPIC_WORKSPACE_ID = 'wrkspc_mockmockmockmockmockmock';
      const resolved = resolveModel(name, config);
      assert.equal(resolved.headers['anthropic-workspace-id'], 'wrkspc_mockmockmockmockmockmock', `${name} 带工作区头`);
      assert.match(buildIsolatedEnv(resolved).ANTHROPIC_CUSTOM_HEADERS, /^anthropic-workspace-id: wrkspc_mockmockmockmockmockmock$/m, `${name} 经 ANTHROPIC_CUSTOM_HEADERS 发给上游`);
      delete process.env.ANTHROPIC_WORKSPACE_ID;
      assert.throws(() => resolveModel(name, config), /ANTHROPIC_WORKSPACE_ID/, `${name} 缺工作区 ID 时给出可操作的报错`);
    }
  } finally {
    for (const [key, env] of [['key', 'ANTHROPIC_CREDIT_API_KEY'], ['workspace', 'ANTHROPIC_WORKSPACE_ID']]) {
      if (savedClaude[key] === undefined) delete process.env[env]; else process.env[env] = savedClaude[key];
    }
  }
  console.log(`模型映射桩通过：${count} 个百炼网关配置，env/settings/本地请求映射一致`);
} finally { await mock.close(); }

// Concrete old IDs below are compatibility fixtures, never dispatch defaults.
const { codexFamily, familyOf, isCodexModel, latestModel, resolveCodexModel, resolveApiModel } = await import('../src/model-family.mjs');
assert.equal(latestModel(['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.10-sol'], 'sol'), 'gpt-6.10-sol');
assert.equal(latestModel(['gpt-6.1-sol', 'gpt-6.2-sol'], 'sol'), 'gpt-6.2-sol');
assert.equal(familyOf('gpt-6.1-sol'), 'sol');
assert.equal(codexFamily(), 'terra');
assert.equal(codexFamily({ review: true }), 'sol');
assert.equal(codexFamily({ review: true, terra: true }), 'terra');
assert.throws(() => codexFamily({ terra: true, sol: true }), /不能同用/);
assert.equal(familyOf('gpt-6.1-terra'), 'terra');
assert(isCodexModel('terra'));
assert.equal(resolveCodexModel('terra', { cachePath: '/nonexistent/model-cache', log: () => {} }), 'gpt-6.1-terra');
assert.equal(codexFamily({ astra: true }), 'astra');
assert.equal(codexFamily({ persistent: true }), 'astra');
assert(isCodexModel('gpt-6.3-astra'));
let fallbackLog = '';
assert.equal(familyOf(resolveCodexModel('sol', { cachePath: '/nonexistent/model-cache', log: s => fallbackLog = s })), 'sol');
assert.match(fallbackLog, /fallback/);
for (const family of ['opus', 'sonnet', 'haiku', 'fable']) assert.equal(config[`claude-${family}`].model, family);
const api = { protocol: 'openai-responses', model: 'sol', fallbackModel: 'gpt-6.2-sol', baseURL: 'https://catalog.test/v1', apiKey: 'fixture' };
let calls = 0;
const fetchModels = async () => { calls++; return { ok: true, json: async () => ({ data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-5.6-terra' }, { id: 'gpt-6.1-terra' }] }) }; };
assert.equal((await resolveApiModel(api, { fetchModels })).model, 'gpt-6.2-sol');
const terraApi = await resolveApiModel({ ...api, model: 'terra', fallbackModel: 'gpt-6.1-terra' }, { fetchModels });
assert.equal(terraApi.model, 'gpt-6.1-terra');
assert.equal(terraApi.subagentModel, terraApi.model);
assert.equal(calls, 1);
assert.equal((await resolveApiModel({ ...api, baseURL: 'https://missing.test' }, { fetchModels: async () => { throw Error('offline'); }, log: () => {} })).model, api.fallbackModel);

const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const temp = mkdtempSync(join(tmpdir(), 'fleet-model-family-'));
try {
  const cachePath = join(temp, 'models_cache.json');
  writeFileSync(cachePath, JSON.stringify({ models: [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6.2-sol' }, { slug: 'gpt-6-luna' }, { slug: 'gpt-6.1-terra' }, { slug: 'gpt-5.6-terra' }] }));
  assert.equal(resolveCodexModel('astra', { cachePath, log: () => {} }), 'gpt-6.3-astra');
  assert.equal(resolveCodexModel('terra', { cachePath }), 'gpt-6.1-terra');
  assert.equal(resolveCodexModel('sol', { cachePath }), 'gpt-6.2-sol');
  assert.equal(resolveCodexModel('luna', { cachePath, log: () => {} }), 'gpt-6.2-sol');
  writeFileSync(cachePath, JSON.stringify({ models: ['gpt-6.4-astra', 'gpt-6.10-astra', 'gpt-7-sol'] }));
  assert.equal(resolveCodexModel('astra', { cachePath }), 'gpt-6.10-astra');
  assert.equal(config['openai-gpt-sol'].model, 'sol');
  assert.equal(config['openai-gpt-sol'].fallbackModel, 'gpt-6.2-sol');
} finally { rmSync(temp, { recursive: true }); }
