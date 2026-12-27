import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pushPrHead} from '../src/yield.mjs';

const root = mkdtempSync(join(tmpdir(), 'fleet-push-'));
try {
  const bare = join(root, 'origin.git'), cwd = join(root, 'checkout');
  const git = (...args) => execFileSync('git', args, {stdio:'pipe'});
  git('init','--bare',bare);
  git('init',cwd);
  git('-C',cwd,'config','url.' + bare + '.insteadOf','https://github.com/example/app.git');
  git('-C',cwd,'-c','user.name=test','-c','user.email=test@example.invalid',
      '-c','commit.gpgSign=false','commit','--allow-empty','-m','test');
  process.env.AGENT_FLEET_RUNS_DIR = join(root,'runs');
  process.env.UNRELATED_API_KEY = 'fixture';
  process.env.GH_TOKEN = 'fixture';
  writeFileSync(join(cwd, '.git/hooks/pre-push'), `#!/bin/sh
test -z "$UNRELATED_API_KEY" && test "$GH_TOKEN" = fixture
`, {mode: 0o755});
  assert.equal(pushPrHead('owner','example/app','topic',cwd).changed,true);
  assert.equal(pushPrHead('other','example/app','topic',cwd).changed,false);
  assert.deepEqual(readdirSync(process.env.AGENT_FLEET_RUNS_DIR).map(name => name.split('.')[0]), ['owner']);
} finally {
  rmSync(root,{recursive:true,force:true});
}
