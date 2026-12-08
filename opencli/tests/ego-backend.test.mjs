import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEgoBatch, resolveBackend } from '../scripts/ego-backend.mjs';

const commands = [{ cmd: 'open', args: { url: 'https://example.com' } }, { cmd: 'eval', args: { js: 'document.title' } }];
const base = { eligible: true, url: 'https://example.com', commands, allowedHosts: ['example.com'], toolsShareDomain: 'shared.test' };
test('eligible workflows require an explicit host allowlist', () => {
  assert.deepEqual(resolveBackend(base), { backend: 'ego', fallbackReason: null });
  assert.equal(resolveBackend({ ...base, allowedHosts: [] }).fallbackReason, 'target-not-allowlisted');
  assert.equal(resolveBackend({ ...base, eligible: false }).fallbackReason, 'workflow-not-migrated');
  assert.equal(resolveBackend({ ...base, egoAvailable: false }).fallbackReason, 'ego-unavailable');
  assert.equal(resolveBackend({ ...base, requested: 'opencli' }).backend, 'opencli');
  assert.equal(resolveBackend({ ...base, toolsShareDomain: '' }).fallbackReason, 'shared-domain-unconfigured');
  assert.throws(() => resolveBackend({ ...base, requested: 'invalid' }));
});
test('audited Chrome Stats host works without shared-domain configuration', () => {
  const url = 'https://chrome-stats.com/chrome/trending/trending-month';
  assert.deepEqual(resolveBackend({ eligible: true, url, commands: [{ cmd: 'open', args: { url } }], allowedHosts: ['chrome-stats.com'] }), { backend: 'ego', fallbackReason: null });
  assert.equal(resolveBackend({ eligible: true, url: 'https://other.example/', commands: [], allowedHosts: ['other.example'] }).fallbackReason, 'shared-domain-unconfigured');
});
test('shared accounts stay on opencli even when ego is forced', () => {
  for (const url of ['https://dash.shared.test/', 'https://sem.shared.test/', 'https://sim.shared.test/', 'https://www.semrush.com/', 'https://similarweb.com/']) {
    assert.equal(resolveBackend({ ...base, url, requested: 'ego', toolsShareDomain: 'shared.test' }).fallbackReason, 'shared-account');
  }
  assert.equal(resolveBackend({ ...base, url: 'https://semrush.com.example.org/' }).fallbackReason, 'target-not-allowlisted');
  assert.equal(resolveBackend({ ...base, allowedHosts: ['example.com', 'semrush.com'] }).fallbackReason, 'shared-account');
  assert.equal(resolveBackend({ ...base, commands: [...commands, { cmd: 'open', args: { url: 'https://dash.shared.test/' } }] }).fallbackReason, 'shared-account');
});
test('unknown target and unsupported actions cannot silently migrate', () => {
  assert.equal(resolveBackend({ ...base, url: null }).fallbackReason, 'unknown-target');
  assert.equal(resolveBackend({ ...base, commands: [{ cmd: 'click', args: {} }] }).fallbackReason, 'unsupported-command');
  assert.equal(resolveBackend({ ...base, commands: [{ cmd: 'wait', args: { selector: 'x' } }] }).fallbackReason, 'unsupported-command');
});
test('compiler serializes untrusted expressions and returns the space id', () => {
  const source = compileEgoBatch('test', commands);
  assert.match(source, /oc:test/);
  assert.doesNotMatch(source, /task\.finish/);
  assert.match(source, /OPENCLI_EGO_SPACE=/);
  assert.match(source, /OPENCLI_EGO_RESULT=/);
  assert.doesNotThrow(() => new Function(`return async () => { ${source} }`));
});

test('compiled sequence stops on navigation failure without finishing the space', async () => {
  const seen = [];
  const task = {
    page: () => ({ goto: async () => { seen.push('goto'); throw new Error('navigation failed'); },
      evaluate: async () => { seen.push('eval'); } }),
    spaceId: 123,
  };
  const logs = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const execute = new AsyncFunction('taskSpace', 'console', compileEgoBatch('test', commands));
  await execute(async () => task, { log: (line) => logs.push(line) });
  assert.deepEqual(seen, ['goto']);
  const result = JSON.parse(logs.find((line) => line.startsWith('OPENCLI_EGO_RESULT=')).slice('OPENCLI_EGO_RESULT='.length));
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, false);
});

test('a redirect outside the allowlist stops before page evaluation', async () => {
  const seen = [];
  const task = { spaceId: 123, page: () => ({ goto: async () => {}, url: async () => 'https://outside.example/', evaluate: async () => seen.push('eval') }) };
  const logs = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('taskSpace', 'console', compileEgoBatch('test', commands, ['example.com']))(async () => task, { log: (line) => logs.push(line) });
  const result = JSON.parse(logs.find((line) => line.startsWith('OPENCLI_EGO_RESULT=')).slice('OPENCLI_EGO_RESULT='.length));
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, /outside allowed hosts/);
  assert.deepEqual(seen, []);
});
