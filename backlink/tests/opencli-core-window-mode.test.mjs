/**
 * `--window`/`OPENCLI_WINDOW` 的单一入口——`normalizeWindowMode` 及其消费者 `resolveBrowserWindowArgs`。2026-09-14 之前这三处各自写了一份「只认 foreground，其余一律 background」
 * 的二值化三元表达式，把 opencli 实际支持的 `active`/`isolated` 都静默压成了
 * `background`。这里钉住修复之后的透传行为，以及修复前就有的既有行为不能变。
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import {
  ALLOWED_WINDOW_MODES, firstJson, normalizeWindowMode, resolveBrowserWindowArgs, opencli,
} from '../scripts/opencli-core.mjs';

test('CLI boundary translates legacy windows and preserves native modes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backlink-cli-boundary-'));
  const previous = process.env.OPENCLI_ACCESS_LOG;
  try {
    const stub = join(dir, 'opencli');
    await writeFile(stub, `#!/usr/bin/env node
const args = process.argv.slice(2);
const i = args.indexOf('--window');
if (i >= 0 && !['foreground', 'background', 'dedicated'].includes(args[i + 1])) process.exit(1);
console.log(JSON.stringify(args));
`);
    await chmod(stub, 0o755);
    process.env.OPENCLI_ACCESS_LOG = '0';
    const out = await opencli(['browser', 'fixture-session', '--window', 'isolated', 'eval', '1'], { env: { PATH: `${dir}${delimiter}${process.env.PATH}` } });
    assert.deepEqual(JSON.parse(out.stdout), ['browser', '--session', 'fixture-session', '--window', 'dedicated', 'eval', '1']);
    for (const mode of ['active', 'foreground', 'background', 'dedicated']) {
      const result = await opencli(['browser', 'fixture-session', 'eval', '1'], { windowMode: mode, env: { PATH: `${dir}${delimiter}${process.env.PATH}` } });
      const args = JSON.parse(result.stdout);
      assert.equal(args[args.indexOf('--window') + 1], mode === 'active' ? 'dedicated' : mode);
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCLI_ACCESS_LOG; else process.env.OPENCLI_ACCESS_LOG = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('normalizeWindowMode passes through all four opencli-recognised modes', () => {
  for (const mode of ['foreground', 'active', 'background', 'isolated']) {
    assert.equal(normalizeWindowMode(mode), mode);
  }
  assert.deepEqual(ALLOWED_WINDOW_MODES, ['foreground', 'active', 'background', 'isolated', 'dedicated']);
});

// 2026-09-14：dedicated 是新增的第五档（opencli 专用窗口模式，见
// dedicated-window-contract.md）。旧 opencli/旧扩展不认它——调用方要先探测
// 支持才决定用不用，但 normalizeWindowMode 本身只负责透传+校验，跟其余四档
// 待遇一致，不做能力探测。
test('normalizeWindowMode: dedicated is now a recognised fifth mode', () => {
  assert.equal(normalizeWindowMode('dedicated'), 'dedicated');
});

test('normalizeWindowMode falls back on anything unrecognised', () => {
  assert.equal(normalizeWindowMode('nonsense'), 'dedicated');
  assert.equal(normalizeWindowMode(undefined), 'dedicated');
  assert.equal(normalizeWindowMode(null), 'dedicated');
  assert.equal(normalizeWindowMode(''), 'dedicated');
  assert.equal(normalizeWindowMode('nonsense', 'active'), 'active', 'custom fallback is honoured');
});

test('resolveBrowserWindowArgs: active/isolated now really reach the CLI (previously collapsed to background)', () => {
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], { windowMode: 'active' }),
    ['browser', 's1', '--window', 'active', 'eval', 'x'],
  );
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], { windowMode: 'isolated' }),
    ['browser', 's1', '--window', 'isolated', 'eval', 'x'],
  );
});

test('resolveBrowserWindowArgs: explicit foreground is unchanged; default is dedicated', () => {
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], { windowMode: 'foreground' }),
    ['browser', 's1', '--window', 'foreground', 'eval', 'x'],
  );
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], {}),
    ['browser', 's1', '--window', 'dedicated', 'eval', 'x'],
    'no windowMode/env at all defaults to dedicated',
  );
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], { env: { OPENCLI_WINDOW: 'foreground' } }),
    ['browser', 's1', '--window', 'foreground', 'eval', 'x'],
  );
});

test('resolveBrowserWindowArgs: an unrecognised requested value falls back to dedicated', () => {
  assert.deepEqual(
    resolveBrowserWindowArgs(['browser', 's1', 'eval', 'x'], { windowMode: 'typo' }),
    ['browser', 's1', '--window', 'dedicated', 'eval', 'x'],
  );
});

test('resolveBrowserWindowArgs: an explicit --window already in args is left completely alone', () => {
  const args = ['browser', 's1', '--window', 'isolated', 'open', 'https://example.com'];
  assert.deepEqual(resolveBrowserWindowArgs(args, { windowMode: 'active' }), args, 'explicit args win, options are ignored');
});

test('resolveBrowserWindowArgs: sessions/cleanup are bare subcommands, never get --window spliced in', () => {
  assert.deepEqual(resolveBrowserWindowArgs(['browser', 'sessions', '-f', 'json'], { windowMode: 'active' }), ['browser', 'sessions', '-f', 'json']);
  assert.deepEqual(resolveBrowserWindowArgs(['browser', 'cleanup'], { windowMode: 'active' }), ['browser', 'cleanup']);
});

test('explicit 2.x session flag remains paired with its value', () => {
  assert.deepEqual(resolveBrowserWindowArgs(['browser', '--session', 'fixture', 'close']),
    ['browser', '--window', 'dedicated', '--session', 'fixture', 'close']);
});

test('firstJson unwraps OpenCLI 2 eval envelopes and preserves older results', () => {
  assert.deepEqual(firstJson(JSON.stringify({ ok: true, data: JSON.stringify({ value: 7 }) })), { value: 7 });
  assert.deepEqual(firstJson('{"ok":true,"data":{"value":7}}'), { value: 7 });
  assert.deepEqual(firstJson('{"value":7}'), { value: 7 });
});
