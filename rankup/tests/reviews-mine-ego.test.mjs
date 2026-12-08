import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/demand/reviews-mine.mjs', import.meta.url));
for (const mode of ['success', 'verification', 'fallback', 'session', 'keep', 'multipage']) {
  test(`Trustpilot ${mode} preserves routing and evidence`, () => {
    const dir = mkdtempSync(path.join(process.env.TMPDIR || '/tmp/ego-first-b01/', 'reviews-test-'));
    try {
      const ego = `#!/bin/sh\nprintf '%s\n' "$3" >> "$TRACE_EGO"\ncase "$3" in\n *'await listTaskSpaces()'*) [ "$MODE" != fallback ]; exit $?;;\n *OPENCLI_EGO_RESULT*) if [ "$MODE" = verification ]; then printf 'OPENCLI_EGO_SPACE=123\\nOPENCLI_EGO_RESULT=[{"cmd":"open","ok":true},{"cmd":"eval","ok":false,"error":"site verification encountered; stopping"}]\\n'; else printf 'OPENCLI_EGO_SPACE=123\\nOPENCLI_EGO_RESULT=[{"cmd":"open","ok":true},{"cmd":"eval","ok":true,"result":{"items":[{"rating":1,"text":"test"}]}}]\\n'; fi;;\nesac\n`;
      writeFileSync(path.join(dir,'ego-browser'),ego,{mode:0o755});
      writeFileSync(path.join(dir,'opencli'),`#!/bin/sh\nprintf '%s\\n' "$*" >> "$TRACE_OC"\ncase "$*" in *doctor*) printf '{"data":{"connectivity":{"ok":true}}}\\n';; *eval*) printf '{"ok":true,"data":{"items":[{"rating":1,"text":"test"}]}}\\n';; *) printf '{"ok":true,"data":null}\\n';; esac\n`,{mode:0o755});
      const extra = mode === 'session' ? ['--session','explicit-test'] : mode === 'keep' ? ['--keep-session'] : mode === 'multipage' ? ['--pages','2'] : [];
      const p = spawnSync(process.execPath,[script,'--source','trustpilot','--target','example.com','--pages','1','--json','--evidence-dir',path.join(dir,'evidence'),...extra],{encoding:'utf8',timeout:20000,env:{...process.env,PATH:dir+path.delimiter+process.env.PATH,MODE:mode,TRACE_EGO:path.join(dir,'ego.log'),TRACE_OC:path.join(dir,'oc.log'),OPENCLI_ACCESS_LOG:'0',TMPDIR:dir}});
      assert.equal(p.status,0,p.stderr);
      const read = name => { try { return readFileSync(path.join(dir,name),'utf8'); } catch { return ''; } };
      const egoLog=read('ego.log'), oc=read('oc.log');
      if (mode === 'success') { assert.equal(JSON.parse(p.stdout).length,1); assert.match(egoLog,/task\.finish/); assert.equal(oc,''); }
      if (mode === 'verification') { assert.match(p.stderr,/verification.*123/); assert.doesNotMatch(egoLog,/task\.finish/); assert.equal(oc,''); assert.match(read('evidence/manifest.json'),/extract_failed/); }
      if (mode === 'fallback') { assert.match(oc,/browser/); assert.match(oc,/close/); }
      if (['session','keep','multipage'].includes(mode)) { assert.equal(egoLog,''); assert.match(oc,/doctor/); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
}
