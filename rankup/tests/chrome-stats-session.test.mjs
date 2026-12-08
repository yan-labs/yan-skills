import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/demand/chrome-stats.mjs', import.meta.url));
test('an explicit session stays on OpenCLI and never opens an ego space', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chrome-session-'));
  try {
    writeFileSync(path.join(dir, 'opencli'), '#!/bin/sh\necho "$*" >> "$TRACE"\nprintf \'{"ok":true,"data":{"connectivity":{"ok":false},"issues":["disconnected"]}}\\n\'\n', {mode:0o755});
    writeFileSync(path.join(dir, 'ego-browser'), '#!/bin/sh\necho ego >> "$TRACE"\nexit 1\n', {mode:0o755});
    const p = spawnSync(process.execPath, [script, '--session', 'borrowed-session', '--json'], {encoding:'utf8', timeout:10000, env:{...process.env, PATH:dir+path.delimiter+process.env.PATH, TRACE:path.join(dir,'trace'), OPENCLI_BACKEND:'auto'}});
    assert.notEqual(p.status, 0);
    const trace = readFileSync(path.join(dir,'trace'),'utf8');
    assert.match(trace, /doctor/);
    assert.doesNotMatch(trace, /ego/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
