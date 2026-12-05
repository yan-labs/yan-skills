const sha = /^[a-f0-9]{40}$/i;
const name = /^[a-z0-9][a-z0-9._-]*$/i;
export function deploymentSpec(text) {
  const s = JSON.parse(text);
  if (!sha.test(s.sha) || !/^[\w.-]+\/[\w.-]+$/.test(s.repo)) throw Error('deploy 需要 repo 和完整 sha');
  if (s.jenkins) {
    const url = new URL(s.jenkins);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !url.pathname.includes('/job/')) throw Error('jenkins 需要不含凭据的 HTTPS job URL');
  } else if (![s.context,s.namespace,s.deployment,s.container].every(v => typeof v === 'string' && name.test(v)) ||
      typeof s.image !== 'string' || !s.image.length) throw Error('k8s 需要 context、namespace、deployment、container 和 image');
  return s;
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
    if (image?.startsWith(s.image + ':')) revision = image.slice(s.image.length + 1);
  }
  if (!sha.test(revision)) return null;
  const comparison = await json('gh', ['api', `repos/${s.repo}/compare/${s.sha}...${revision}`, '--jq', '.status | @json']);
  return ['identical','ahead'].includes(comparison) ? { status:'done', sha:revision, contains:s.sha } : null;
}
