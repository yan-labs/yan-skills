export const prCondition = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:@([a-f0-9]{40}))?(?:#(.+))?$/i;

export async function observePr(match, previous, gh, ownsPush = () => false) {
  const [, repo, number, pinned, check] = match;
  const view = verify => gh(['pr', 'view', number, '--repo', repo.toLowerCase(), '--json', 'state,headRefOid,headRefName,headRepository,headRepositoryOwner'], verify);
  const pr = await view();
  const head = pr.headRefOid;
  if (pr.state !== 'OPEN') return { status: 'failed', reason: 'pr-closed', sha: head };
  const source = pr.headRepositoryOwner?.login && pr.headRepository?.name
    ? pr.headRepositoryOwner.login + '/' + pr.headRepository.name : null;
  const owner = source && pr.headRefName && ownsPush(source, pr.headRefName, head);
  if ((previous || pinned) && head !== (previous || pinned) &&
      owner !== true) {
    // The commit author is not the person who pushed the ref. Report only
    // an actor from a matching push event; shared credentials cannot prove run ownership.
    if (owner === 'pending') return {head: previous || pinned};
    let pusher;
    try {
      const events = await gh(['api', `repos/${(source || repo).toLowerCase()}/events?per_page=100`]);
      pusher = events.find(e => e.type === 'PushEvent' && e.payload?.head === head && (!pr.headRefName || e.payload.ref === 'refs/heads/' + pr.headRefName))?.actor?.login;
    } catch (error) {
      if (error.retryAt) throw error;
    }
    if (!pusher) return {head: previous || pinned};
    return { status: 'interrupted', reason: 'pr-head-changed', sha: head, pusher: pusher || '未确认' };
  }
  const args = ['pr', 'checks', number, '--repo', repo.toLowerCase(), '--json', 'name,bucket'];
  let rows;
  try {
    rows = await gh(check ? args : [...args, '--required']);
  } catch (error) {
    // gh exits 1, without JSON, when the branch has no required checks.
    // That is not proof of a passing gate, but waiting forever cannot help.
    if (!check && /no required checks reported/i.test(error.stderr || ''))
      return { status: 'interrupted', reason: 'no-required-checks', sha: head };
    throw error;
  }
  const checks = check ? rows.filter(row => row.name === check) : rows;
  if (!checks.length || checks.some(row => row.bucket === 'pending')) return { head };
  const final = await view(true);
  if (final.state !== 'OPEN') return { status: 'failed', reason: 'pr-closed', sha: final.headRefOid };
  if (final.headRefOid !== head) return { head };
  return { status: checks.every(row => ['pass','skipping'].includes(row.bucket)) ? 'done' : 'failed', sha: head };
}
