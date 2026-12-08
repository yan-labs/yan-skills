import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('homepage capture accepts OpenCLI 2 envelopes and session flags', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'homepage-core-'));
  const bin = path.join(dir, 'bin'); mkdirSync(bin);
  const log = path.join(dir, 'calls');
  const script = fileURLToPath(new URL('../scripts/homepage-shots.mjs', import.meta.url));
  const fake = `#!/usr/bin/env node
const fs = require('fs'); const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args)+'\\n');
if (args[1] !== '--session' || args[2] !== 'oc-test') process.exit(2);
const cmd = args[5];
if (cmd === 'eval') console.log(JSON.stringify({ok:true,data:JSON.stringify({finalUrl:'https://example.com/',title:'Example',bodyExcerpt:'Example',bodyLength:500,marketingSections:1,footerLinks:2,h1List:['Example'],buttons:[],inputs:[],links:[]})}));
else if (cmd === 'screenshot') { fs.writeFileSync(args[6], Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')); console.log('{}'); }
else console.log('{}');
`;
  writeFileSync(path.join(bin, 'opencli'), fake, {mode:0o755});
  try {
    const run = spawnSync(process.execPath, [script, '--urls', 'https://example.com/', '--out', path.join(dir, 'out'), '--session', 'oc-test', '--delay', '0', '--scrolls', '0'], { cwd:dir, encoding:'utf8', env:{...process.env, PATH:bin+path.delimiter+process.env.PATH, FAKE_LOG:log, OPENCLI_ACCESS_LOG:'0'}, timeout:30000 });
    assert.equal(run.status, 0, run.stderr);
    const calls = readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map(x => x[5]), ['open','eval','screenshot','screenshot','close']);
    assert.ok(calls.every(x => x[1] === '--session' && x[3] === '--window' && x[4] === 'dedicated'));
    assert.ok(!calls[0].includes('--timeout'), 'OpenCLI 2 open 不支持 --timeout 参数');
    assert.equal(JSON.parse(readFileSync(path.join(dir,'out','manifest.json'),'utf8'))[0].status,'success');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
