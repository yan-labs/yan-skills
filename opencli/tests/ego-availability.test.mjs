import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const requireLog = (file) => readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

for (const relative of ['../scripts/opencli-core.mjs', '../../backlink/scripts/opencli-core.mjs']) {
  test(`${relative} falls back before navigation when ego service is unavailable`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ego-availability-'));
    writeFileSync(path.join(dir, 'ego-browser'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0; exit 0; fi\nexit 1\n', {mode:0o755});
    writeFileSync(path.join(dir, 'opencli'), '#!/bin/sh\nprintf \'{"ok":true,"data":"fallback"}\\n\'\n', {mode:0o755});
    const moduleUrl = pathToFileURL(fileURLToPath(new URL(relative, import.meta.url))).href;
    const js = `import {batchBrowser} from ${JSON.stringify(moduleUrl)}; const url='http://127.0.0.1/'; const r=await batchBrowser('ego-test',[{cmd:'open',args:{url}}],{egoEligible:true,egoAllowedHosts:['127.0.0.1'],stopOnError:true}); console.log(JSON.stringify(r));`;
    try {
      const p = spawnSync(process.execPath,['--input-type=module','-e',js],{encoding:'utf8',timeout:15000,env:{...process.env,PATH:dir+path.delimiter+process.env.PATH,OPENCLI_ACCESS_LOG:'0'}});
      assert.equal(p.status,0,p.stderr); const results=JSON.parse(p.stdout); assert.equal(results[0].backend,'opencli'); assert.equal(results[0].fallbackReason,'ego-unavailable'); assert.equal(results[0].ok,true);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  test(`${relative} never replays after ego execution begins`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ego-no-replay-'));
    const marker = path.join(dir, 'opencli-called');
    writeFileSync(path.join(dir, 'ego-browser'), '#!/bin/sh\nif [ "$3" = "await listTaskSpaces();" ]; then exit 0; fi\necho "OPENCLI_EGO_SPACE=123"\nexit 1\n', {mode:0o755});
    writeFileSync(path.join(dir, 'opencli'), `#!/bin/sh\ntouch "$OPENCLI_MARKER"\n`, {mode:0o755});
    const moduleUrl = pathToFileURL(fileURLToPath(new URL(relative, import.meta.url))).href;
    const js = `import {batchBrowser} from ${JSON.stringify(moduleUrl)}; const url='http://127.0.0.1/'; try {await batchBrowser('ego-test',[{cmd:'open',args:{url}}],{egoEligible:true,egoAllowedHosts:['127.0.0.1']}); process.exit(2);} catch(e) {if(e.egoSpaceId!==123) process.exit(3);}`;
    try {
      const p = spawnSync(process.execPath,['--input-type=module','-e',js],{encoding:'utf8',timeout:15000,env:{...process.env,PATH:dir+path.delimiter+process.env.PATH,OPENCLI_ACCESS_LOG:'0',OPENCLI_MARKER:marker}});
      assert.equal(p.status,0,p.stderr); assert.equal(existsSync(marker),false);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
}

for (const relative of ['../scripts/opencli-core.mjs', '../../backlink/scripts/opencli-core.mjs']) {
  test(`${relative} retains backend attribution on degraded extract`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ego-degraded-'));
    const binary = '#!/bin/sh\ncase "$3" in\n  *"OPENCLI_EGO_RESULT"*) printf \'OPENCLI_EGO_SPACE=123\\nOPENCLI_EGO_RESULT=[{"cmd":"open","index":0,"ok":true,"result":null},{"cmd":"eval","index":1,"ok":true,"result":"rate limit exceeded"}]\\n\';;\nesac\n';
    writeFileSync(path.join(dir, 'ego-browser'), binary, {mode:0o755});
    const moduleUrl = pathToFileURL(fileURLToPath(new URL(relative, import.meta.url))).href;
    const js = `import {openAndExtract} from ${JSON.stringify(moduleUrl)}; const r=await openAndExtract('ego-test','http://127.0.0.1/','document.body.innerText',{egoEligible:true,egoAllowedHosts:['127.0.0.1'],settleSeconds:0}); console.log(JSON.stringify(r));`;
    try {
      const p = spawnSync(process.execPath,['--input-type=module','-e',js],{encoding:'utf8',timeout:15000,env:{...process.env,HOME:dir,PATH:dir+path.delimiter+process.env.PATH,OPENCLI_ACCESS_LOG:'1'}});
      assert.equal(p.status,0,p.stderr);
      const result = JSON.parse(p.stdout);
      assert.equal(result.degraded,true); assert.equal(result.backend,'ego'); assert.equal(result.fallbackReason,null);
      const records = requireLog(path.join(dir,'.opencli','logs','site-access.jsonl'));
      const degraded = records.find(row => row.degraded_kind);
      assert.equal(degraded.backend,'ego'); assert.equal(degraded.fallbackReason,null);
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
}

test('ensure-ego.sh and probe.sh are compatible with both bash and zsh under set -u', () => {
  const egoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'ego');
  for (const name of ['ensure-ego.sh', 'probe.sh']) {
    const script = path.join(egoDir, name);
    const src = readFileSync(script, 'utf8');
    assert.doesNotMatch(src, /\$\{0:A/, `${name} must not use zsh-only \${0:A...} expansion`);
    for (const shell of ['/bin/bash', '/bin/zsh']) {
      const r = spawnSync(shell, ['-n', script], { encoding: 'utf8', timeout: 5000 });
      assert.equal(r.status, 0, `${shell} -n ${name} failed: ${r.stderr}`);
    }
  }
});

