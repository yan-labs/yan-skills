import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const dir = mkdtempSync(join(tmpdir(), 'panel-group-'));
try {
  const log = join(dir, 'log');
  const mock = join(dir, 'opencli');
  writeFileSync(mock, `#!/usr/bin/env node\nconst fs=require('fs');fs.appendFileSync(process.env.TEST_LOG,JSON.stringify(process.argv.slice(2))+'\\n');let data={};if(process.argv.includes('status')){const calls=fs.readFileSync(process.env.TEST_LOG,'utf8').split('\\n').filter(x=>x.includes('\"status\"')).length;data={tabs:calls===1?[{session:'test-session'}]:[]};}console.log(JSON.stringify({ok:true,data}));\n`, { mode: 0o755 });
  const fixture = join(dir, 'tools-share-fixture.mjs');
  const core = pathToFileURL(new URL('../scripts/opencli-core.mjs', import.meta.url).pathname).href;
  writeFileSync(fixture, `import {opencli} from ${JSON.stringify(core)}; await opencli(['browser','test-session','open','https://example.invalid']); process.exit(3);`);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_LOG: log }; delete env.OPENCLI_GROUP;
  const result = spawnSync(process.execPath, [fixture], { env, encoding: 'utf8' });
  assert.equal(result.status, 3, result.stderr);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(x => x.includes('group') ? x[2] : x.includes('close') ? 'session-close' : 'open-page'), ['open', 'open-page', 'status', 'session-close', 'status', 'close']);
  writeFileSync(log, '');
  const caller = spawnSync(process.execPath, [fixture], { env: { ...env, OPENCLI_GROUP: 'caller-owned' }, encoding: 'utf8' });
  assert.equal(caller.status, 3, caller.stderr);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  console.log('tools-share group tests passed');
} finally { rmSync(dir, { recursive: true, force: true }); }
