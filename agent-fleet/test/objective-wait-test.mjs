import assert from 'node:assert/strict';
import { renewObjectiveWait } from '../src/yield.mjs';

for (const until of ['job:long-build', 'gh-run:https://github.com/team/repo/actions/runs/42@' + 'a'.repeat(40)]) {
  const entry = { until, at: 0, timeoutMs: 100 };
  assert.equal(renewObjectiveWait(entry, 99), false);
  for (const now of [100, 201, 302]) {
    assert.equal(renewObjectiveWait(entry, now), true);
    assert.equal(entry.deadlineAt, now + 100);
  }
}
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

import { observeDeployment, deploymentSpec } from '../src/deploy-wait.mjs';
const desired = 'a'.repeat(40), deployed = 'b'.repeat(40);
const kubeSpec = {context:'arn:aws:eks:us-west-1:123456789012:cluster/example',namespace:'test',deployment:'web',container:'web',image:'example/app',sha:desired,repo:'team/app'};
assert.equal(deploymentSpec(JSON.stringify(kubeSpec)).context, kubeSpec.context);
assert.throws(() => deploymentSpec(JSON.stringify({...kubeSpec,context:'--namespace=prod'})));
const spec = { image:'example/app', sha:desired, repo:'team/app', container:'web' };
const rollout = { metadata:{generation:2}, status:{observedGeneration:2,updatedReplicas:1,availableReplicas:1,replicas:1},
  spec:{replicas:1,template:{spec:{containers:[{name:'web',image:'example/app:'+deployed}]}}} };
assert.equal(await observeDeployment(spec, async () => rollout), null);

const tagged = structuredClone(rollout);
tagged.metadata.uid = 'dep';
tagged.spec.selector = {matchLabels:{app:'web'}};
const image = 'example/app:b-test';
tagged.spec.template.spec.containers[0].image = image;
const digest = 'example/app@sha256:' + '0'.repeat(64);
const owned = uid => [{ controller:true, uid }];
const pod = { metadata:{ ownerReferences:owned('rs') }, spec:{ containers:[{name:'web',image}] },
  status:{ conditions:[{type:'Ready',status:'True'}], containerStatuses:[{name:'web',ready:true,imageID:digest}] } };
const responses = { deployment:tagged, replicasets:{items:[{metadata:{uid:'rs',ownerReferences:owned('dep')}}]}, pods:{items:[pod]} };
const inspect = async (cmd, args) => {
  if (cmd === 'kubectl') {
    const resource = args[args.indexOf('get')+1];
    if (['replicasets','pods'].includes(resource)) assert.deepEqual(args.slice(-4), ['-l','app=web','-o','json']);
    return responses[resource];
  }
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
const ownedResult = await observePr(match, desired, async args =>
  args[1] === 'view' ? prHead : [{name:'build',bucket:'pass'}],
  (repo, branch, sha) => repo === 'fork/app' && branch === 'topic' && sha === deployed);
assert.equal(ownedResult.status,'done');
assert.equal(renewObjectiveWait({until:'all:["job:a","any:[\\"job:b\\",\\"job:c\\"]"]',at:0,timeoutMs:100},101),true);
pod.metadata.ownerReferences = owned('rs');
pod.spec.containers[0].image = digest;
tagged.spec.template.spec.containers[0].image = digest;
assert.equal((await observeDeployment(spec, inspect)).sha, deployed);
pod.status.containerStatuses[0].imageID = digest.replace(/0$/, '1');
assert.equal(await observeDeployment(spec, inspect), null);
assert.deepEqual(await observePr(match,desired,async args => args[0]==='api'?[]:prHead),
  {status:'interrupted',reason:'pr-head-changed',sha:deployed,pusher:'未确认'});
assert.deepEqual(await observePr(match,desired,async () => prHead,()=> 'pending'),{head:desired});

pod.status.containerStatuses[0].imageID = digest;
const annotations = {'flowus/source-commit':deployed, 'flowus/source-image':digest};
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
