import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { reviewConclusion } from '../src/verdict.mjs';
import { requestStop } from '../src/control.mjs';
import * as continuation from '../src/code-continue.mjs';

test('count findings across PRs and honor leading totals', () => {
  for (const [line, n] of [['#2797 必修 2 项，#2798 必修 3 项',5], ['#1271 必修 1 项',1],
    ['合计必修 11 项，#2538 必修 1 项',11], ['#46 有 2 项必修',2], ['#46 必修',1]]) {
    assert.equal(reviewConclusion('不可放行。'+line).blockers, n);
  }
});
test('task ID selects parked attempt and rejects ambiguous stops', async () => {
  const old = process.env.AGENT_FLEET_RUNS_DIR;
  const dir = process.env.AGENT_FLEET_RUNS_DIR = mkdtempSync(join(tmpdir(),'runs-'));
  try {
    const put = (runId,status) => writeFileSync(join(dir,runId+'.json'),JSON.stringify({runId,status,detach:true,taskId:'task-42',name:'job'}));
    put('old','done'); put('now','parked');
    const guard = rec => rec?.runId;
    assert.equal(await requestStop('task-42',{guard}),'now');
    put('example-detach-f0f0f0f0','done');
    assert.equal(await requestStop('f0f0f0f0',{guard}),'now');
    put('other','waiting');
    assert.equal(await requestStop('f0f0f0f0',{guard}),'example-detach-f0f0f0f0');
    await assert.rejects(requestStop('task-42',{guard}),/多个活动/);
  } finally {
    if (old === undefined) delete process.env.AGENT_FLEET_RUNS_DIR;
    else process.env.AGENT_FLEET_RUNS_DIR = old;
    rmSync(dir,{recursive:true});
  }
});
test('app-server RPC budget is two minutes', () => {
  assert.match(readFileSync(new URL('../src/code-runner.mjs',import.meta.url),'utf8'), /method\} timeout.*120000\);/);
});
test('partial reports keep actionable work and distinguish missing authority', () => {
  assert.match(continuation.continuationChecklist(['完成报告中未完成的任务']),/## 未完成/);
  assert.equal(continuation.continuationChecklist(['补测试']),'- 补测试');
  const state = {conclusion:'部分完成',report:'部分完成。\n- **尚缺。** 未获授权部署'};
  assert.deepEqual(continuation.remainingWork(state,{}).items,['未获授权部署']);
  assert.deepEqual(continuation.reportContinuation(state),[]);
  assert.ok(continuation.reportContinuation({...state,report:state.report+'；补测试'}).length);
});
const python = (code) => {
  const r = spawnSync('python3',['-c',`import sys,runpy
sys.path.insert(0,'src')
g=runpy.run_path('src/fleet-go.py')
${code}`], {encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
};
test('review footer preserves explicit tier',()=>python(`
text = '子仓要求 tier=A。每个 PR 单独一行 Gate-Review: 仓#PR 完整头 tier=B must-fix=数字'
out = g['normalize_actions'](text)
assert 'tier=B' not in out and 'tier=A' in out and g['normalize_actions'](out)==out
`));
test('historical stats keep delivery and runner status separate',()=>python(`
assert g['review_blockers'](dict(blockers=1576,conclusionSummary='不可放行 #1576 必修 3 项，#1577 必修 3 项'))==6
assert g['failed_delivery'](dict(conclusionSummary='部分完成。'))=='partial'
assert g['failed_delivery'](dict(conclusionSummary='部分完成。',failureReason='refusal'))=='refusal'
assert g['failed_delivery'](dict(pending='handoff'))=='handoff'
assert g['infer_failure_category'](dict(failureReason='no-progress',failureCategory='executor-capability'))=='no-progress'
`));
function redact(input) {
  const r=spawnSync('bin/redact',[],{input,encoding:'utf8',timeout:4000});
  assert.equal(r.status,0); return r.stdout;
}
test('opaque fleet run identifiers remain readable',()=>{
  const id='2026-12-29T02-03-38-028Z-detach-abcd0123';
  assert.equal(redact(id+'\n'),id+'\n');
  assert.ok(!redact('password='+id+'\n').includes(id));
});
test('nested, multiline, diff, comments and root YAML mask synthetic literals',()=>{
  const k='fixture'.repeat(2)+'42';
  for(const text of ['jwt.sign(buildPayload(getUser()), K)','jwt.sign({id:jwt.sign(user, K)}, outerKey)',
    'jwt.sign(payload, crypto.createSecretKey(K))','crypto.createHmac("sha256", /* shared\n key */ K)',
    'crypto.createHmac("sha256", Buffer.from(\n\n K, "hex"))','deploy.yaml:  - name: SPACE_RECLAIM_DELETE_GATE_KEY\ndeploy.yaml-    value: K']) {
    for(const side of text.startsWith('deploy')?['']:['','+','-']) {
      const input=text.replace('K)', '"'+k+'")').replace('K,','"'+k+'",').replace('value: K','value: '+k).replace(/^./gm,c=>side+c)+'\n';
      const out=redact(input);
      assert.ok(input.includes(k) && !out.includes(k),text);
      if(input.includes('sha256'))assert.ok(out.includes('sha256'));
    }
  }
  const normal='jwt.sign('+'a'.repeat(100000)+', signingKey)\n';
  assert.equal(redact(normal),normal);
});
