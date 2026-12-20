import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('checks group ownership in the same profile and retains untracked window reports', async (t) => {
  const bin = await mkdtemp(join(tmpdir(), 'orphan-windows-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, 'opencli'), `#!/usr/bin/env node
const [scope, profile, browser, action, method, args] = process.argv.slice(2);
const emit = (data) => console.log(JSON.stringify({ ok: true, data }));
const group = { id: 8, title: 'OpenCLI · research' };
const marker = 'chrome-extension://' + 'a'.repeat(32) + '/idle.html#task-';
if (scope === 'profile' && profile === 'list') {
  emit({ profiles: [
    {contextId: 'active', connected: true},
    {contextId: 'orphan', connected: true},
    {contextId: 'lease', connected: true},
    {contextId: 'offline', connected: false},
  ] });
} else if (scope === '--profile' && browser === 'browser' && profile !== 'offline') {
  if (action === 'sessions') emit(profile === 'lease' ? [{ windowId: 17 }] : []);
  else if (action === 'chrome' && method === 'call' && args === 'windows.getAll') {
    emit([{ id: 17, tabs: [{ url: marker + profile, groupId: 8 }] }]);
  } else if (action === 'chrome' && method === 'call' && args === 'tabGroups.query'
      && process.argv[8] === '[{"windowId":17}]' && profile !== 'lease') {
    emit([group]);
  } else if (action === 'group' && method === 'status' && args === 'research' && profile === 'active') {
    emit({ name: 'research', windowId: 17, groupId: 8, remaining: 0, tabs: [] });
  } else if (action === 'group' && method === 'status' && args === 'research' && profile === 'orphan') {
    console.log(JSON.stringify({ ok: false, error: { code: 'group_required', message: 'Group does not exist' } }));
    process.exitCode = 1;
  } else throw new Error('Unexpected browser command: ' + process.argv.slice(2).join(' '));
} else throw new Error('Unexpected profile route: ' + process.argv.slice(2).join(' '));
`, { mode: 0o755 });

  const script = fileURLToPath(new URL('../scripts/orphan-windows.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
    encoding: 'utf8',
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /held=2 untracked=1 检查失败身份=0/);
  assert.match(result.stdout, /contextId=active windowId=17 slot=active 类别=held/);
  assert.match(result.stdout, /contextId=lease windowId=17 slot=lease 类别=held/);
  assert.match(result.stdout, /contextId=orphan windowId=17 slot=orphan 类别=untracked/);
});
