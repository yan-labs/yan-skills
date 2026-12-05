const sha = /^[a-f0-9]{40}$/i;
const name = /^[a-z0-9][a-z0-9._-]*$/i;
export function deploymentSpec(text) {
  const s = JSON.parse(text);
  if (!sha.test(s.sha) || !/^[\w.-]+\/[\w.-]+$/.test(s.repo)) throw Error('deploy 需要 repo 和完整 sha');
  if (s.jenkins) {
    const url = new URL(s.jenkins);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !url.pathname.includes('/job/')) throw Error('jenkins 需要不含凭据的 HTTPS job URL');
  } else if (typeof s.context !== 'string' || !/^[a-z0-9][a-z0-9._:/@-]{0,511}$/i.test(s.context) ||
      ![s.namespace,s.deployment,s.container].every(v => typeof v === 'string' && name.test(v)) ||
      typeof s.image !== 'string' || !s.image.length) throw Error('k8s 需要 context、namespace、deployment、container 和 image');
  return s;
}

// Inspect immutable image identities reported by Ready pods of this Deployment.
async function runningRevision(s, d, image, json) {
  const get = (resource, object = []) => json('kubectl', [
    '--context', s.context, '--namespace', s.namespace, 'get', resource, ...object, '-o', 'json'
  ]);
  if (!d.metadata.uid) return null;
  const labels = Object.entries(d.spec.selector?.matchLabels || {});
  // Restrict namespace-wide lists before fetching: large clusters exceed the
  // child process buffer and may include unrelated workload configuration.
  if (!labels.length || labels.some(([k, v]) => !/^[\w./-]+$/.test(k) || !/^[\w.-]*$/.test(v))) return null;
  const selector = labels.map(([k, v]) => `${k}=${v}`).join(',');
  const sets = await get('replicasets', ['-l', selector]);
  const owners = new Set(sets.items.filter(rs => rs.metadata.ownerReferences?.some(
    ref => ref.controller && ref.uid === d.metadata.uid)).map(rs => rs.metadata.uid));
  const pods = (await get('pods', ['-l', selector])).items.filter(p => !p.metadata.deletionTimestamp &&
    p.metadata.ownerReferences?.some(ref => ref.controller && owners.has(ref.uid)));
  if (pods.length !== (d.spec.replicas ?? 1)) return null;
  const digests = new Set();
  for (const pod of pods) {
    const actual = pod.status?.containerStatuses?.find(c => c.name === s.container);
    if (!pod.status?.conditions?.some(condition => condition.type === 'Ready' && condition.status === 'True')) return null;
    if (!actual?.ready || pod.spec.containers.find(c => c.name === s.container)?.image !== image) return null;
    const ref = actual.imageID?.replace(/^docker-pullable:\/\//, '');
    if (!ref?.startsWith(s.image + '@') || !/^sha256:[a-f0-9]{64}$/.test(ref.slice(s.image.length + 1))) return null;
    if (image.includes('@') && ref !== image) return null;
    digests.add(ref);
  }
  if (digests.size !== 1) return null;
  const [digest] = digests;
  const metadata = [d.metadata, d.spec.template.metadata, ...pods.map(p => p.metadata)];
  const stamped = d.metadata.annotations?.['flowus/source-commit'];
  const hasReceipt = sha.test(stamped) && metadata.every(m =>
    m?.annotations?.['flowus/source-image'] === digest && m.annotations['flowus/source-commit'] === stamped);
  const revision = hasReceipt ? stamped :
    (await json('crane', ['config', digest])).config?.Labels?.['org.opencontainers.image.revision'];
  if (!sha.test(revision)) return null;
  const final = await get('deployment', [s.deployment]);
  return final.metadata.uid === d.metadata.uid && final.metadata.generation === d.metadata.generation ? revision : null;
}

export async function observeDeployment(s, json) {
  let revision;
  if (s.jenkins) {
    const url = s.jenkins.replace(/\/$/, '') + '/api/json?tree=lastSuccessfulBuild%5Bnumber%5D';
    const job = await json('curl', ['--fail','--silent','--show-error','--netrc-optional',url]);
    if (!Number.isSafeInteger(job.lastSuccessfulBuild?.number)) return null;
    const build = await json('curl', ['--fail','--silent','--show-error','--netrc-optional',
      s.jenkins.replace(/\/$/, '') + '/' + job.lastSuccessfulBuild.number + '/api/json']);
    if (build.result !== 'SUCCESS' || build.building) return null;
    const revisions = new Set(build.actions.filter(a => a?.remoteUrls?.some(u =>
      [`https://github.com/${s.repo}`, `git@github.com:${s.repo}`].includes(u.replace(/\.git$/, ''))))
      .map(a => a.lastBuiltRevision?.SHA1));
    if (revisions.size === 1) [revision] = revisions;
  } else {
    const d = await json('kubectl', ['--context',s.context,'--namespace',s.namespace,'get','deployment',s.deployment,'-o','json']);
    const n = d.spec.replicas ?? 1, st = d.status;
    if (!n || st.observedGeneration !== d.metadata.generation ||
        [st.updatedReplicas,st.availableReplicas,st.replicas].some(v => v !== n)) return null;
    const image = d.spec.template.spec.containers.find(c => c.name === s.container)?.image;
    if (image?.startsWith(s.image + '@sha256:') || image?.startsWith(s.image + ':'))
      revision = await runningRevision(s, d, image, json);
  }
  if (!sha.test(revision)) return null;
  const comparison = await json('gh', ['api', `repos/${s.repo}/compare/${s.sha}...${revision}`, '--jq', '.status | @json']);
  return ['identical','ahead'].includes(comparison) ? { status:'done', sha:revision, contains:s.sha } : null;
}
