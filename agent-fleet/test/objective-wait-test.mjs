import assert from 'node:assert/strict';
import { renewObjectiveWait, validateCondition } from '../src/yield.mjs';

const validRun = 'gh-run:https://github.com/team/repo/actions/runs/42@' + 'a'.repeat(40);
for (const invalid of ['gh-run:team/repo#42', 'gh-run:https://github.com/team/repo/actions/runs/42', validRun.slice(0, -1), 'gh-run:https://example.com/team/repo/actions/runs/42@' + 'a'.repeat(40), 'all:' + JSON.stringify([validRun, 'gh-run:team/repo#42'])]) {
  assert.throws(() => validateCondition(invalid), /gh-run.*格式/);
}
assert.doesNotThrow(() => validateCondition(validRun));

for (const until of ['gh-run:https://github.com/team/repo/actions/runs/42@' + 'a'.repeat(40)]) {
  const entry = { until, at: 0, timeoutMs: 100 };
  assert.equal(renewObjectiveWait(entry, 99), false);
  for (const now of [100, 201, 302]) {
    assert.equal(renewObjectiveWait(entry, now), true);
    assert.equal(entry.deadlineAt, now + 100);
  }
}
assert.equal(renewObjectiveWait({ until: 'job:long-build', at: 0, timeoutMs: 100 }, 101), false);
assert.equal(renewObjectiveWait({ until: 'reply', at: 0, timeoutMs: 100 }, 101), false);

import { replacementRun } from '../src/actions-relay.mjs';
const run = id => ({ id, event: 'pull_request', workflow_id: 9, pull_requests: [{ number: 3 }],
  head_sha: String(id), head_repository: { id: 80 } });
const pr = id => ({ number: 3, state: 'open', head: { sha: String(id), repo: { id: 80 } } });
let current = run(1);
for (const id of [2, 3, 4]) {
  const next = run(id);
  assert.equal(replacementRun(current, pr(id), [next]), next);
  current = next;
}
assert.equal(replacementRun(current, pr(5), []), null);
assert.equal(replacementRun(current, pr(5), [{ ...run(5), workflow_id: 10 }]), null);
assert.equal(replacementRun(current, pr(5), [{ ...run(5), pull_requests: [{ number: 4 }] }]), null);

import { observePr, prCondition } from '../src/pr-wait.mjs';
const match = 'https://github.com/team/repo/pull/3'.match(prCondition);
const changed = await observePr(match, 'old', async args => args[0] === 'api'
  ? [{ type: 'PushEvent', payload: { head: 'new' }, actor: { login: 'other' } }]
  : { state: 'OPEN', headRefOid: 'new' });
assert.deepEqual(changed, { status: 'interrupted', reason: 'pr-head-changed', sha: 'new', pusher: 'other' });

import { observeDeployment } from '../src/deploy-wait.mjs';
const desired = 'a'.repeat(40), deployed = 'b'.repeat(40);
const spec = { image:'example/app', sha:desired, repo:'team/app', container:'web' };
const rollout = { metadata:{generation:2}, status:{observedGeneration:2,updatedReplicas:1,availableReplicas:1,replicas:1},
  spec:{replicas:1,template:{spec:{containers:[{name:'web',image:'example/app:'+deployed}]}}} };
assert.equal(await observeDeployment(spec, async () => rollout), null);

const tagged = structuredClone(rollout);
tagged.metadata.uid = 'dep';
const image = 'example/app:b-test';
tagged.spec.template.spec.containers[0].image = image;
const digest = 'example/app@sha256:' + '0'.repeat(64);
const owned = uid => [{ controller:true, uid }];
const pod = { metadata:{ ownerReferences:owned('rs') }, spec:{ containers:[{name:'web',image}] },
  status:{ conditions:[{type:'Ready',status:'True'}], containerStatuses:[{name:'web',ready:true,imageID:digest}] } };
const responses = { deployment:tagged, replicasets:{items:[{metadata:{uid:'rs',ownerReferences:owned('dep')}}]}, pods:{items:[pod]} };
const inspect = async (cmd, args) => {
  if (cmd === 'kubectl') return responses[args[args.indexOf('get')+1]];
  if (cmd === 'crane') {
    assert.deepEqual(args, ['config', digest]);
    return {config:{Labels:{'org.opencontainers.image.revision':deployed}}};
  }
  return 'ahead';
};
assert.equal((await observeDeployment(spec, inspect)).sha, deployed);
pod.metadata.ownerReferences = owned('foreign');
assert.equal(await observeDeployment(spec, inspect), null);

const prHead = {state:'OPEN',headRefOid:deployed,headRefName:'topic',headRepository:{name:'app'},headRepositoryOwner:{login:'fork'}};
const noRequired = await observePr(match, deployed, async args => {
  if (args[1] === 'view') return prHead;
  throw Object.assign(new Error('gh failed'), {stderr:"no required checks reported on the branch"});
});
assert.deepEqual(noRequired, {status:'interrupted',reason:'no-required-checks',sha:deployed});
await assert.rejects(() => observePr(match, deployed, async args => {
  if (args[1] === 'view') return prHead;
  throw Object.assign(new Error('network unavailable'), {stderr:'network unavailable'});
}), /network unavailable/);
const ownedResult = await observePr(match, desired, async args =>
  args[1] === 'view' ? prHead : [{name:'build',bucket:'pass'}],
  (repo, branch, sha) => repo === 'fork/app' && branch === 'topic' && sha === deployed);
assert.equal(ownedResult.status,'done');
assert.equal(renewObjectiveWait({until:'all:["job:a","any:[\\"job:b\\",\\"job:c\\"]"]',at:0,timeoutMs:100},101),false);
pod.metadata.ownerReferences = owned('rs');
pod.spec.containers[0].image = digest;
tagged.spec.template.spec.containers[0].image = digest;
assert.equal((await observeDeployment(spec, inspect)).sha, deployed);
pod.status.containerStatuses[0].imageID = digest.replace(/0$/, '1');
assert.equal(await observeDeployment(spec, inspect), null);
assert.deepEqual(await observePr(match,desired,async args => args[0]==='api'?[]:prHead),{head:desired});
assert.deepEqual(await observePr(match,desired,async () => prHead,()=> 'pending'),{head:desired});

pod.status.containerStatuses[0].imageID = digest;
const annotations = {'app/source-commit':deployed, 'app/source-image':digest};
tagged.metadata.annotations = annotations;
tagged.spec.template.metadata = {annotations};
pod.metadata.annotations = annotations;
assert.equal((await observeDeployment(spec, (cmd,args) => {
  assert.notEqual(cmd,'crane');
  return inspect(cmd,args);
})).sha,deployed);

pod.spec.containers[0].image = tagged.spec.template.spec.containers[0].image = 'example/app:' + desired;
for (const relation of ['ahead','behind','diverged']) {
  const result = await observeDeployment(spec, (cmd,args) => cmd === 'gh' ? relation : inspect(cmd,args));
  assert.equal(result?.sha ?? null, relation === 'ahead' ? deployed : null);
}
pod.status.conditions[0].status = 'False';
assert.equal(await observeDeployment(spec, inspect), null);
