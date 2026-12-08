import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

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
