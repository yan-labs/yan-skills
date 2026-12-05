export const prCondition = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:@([a-f0-9]{40}))?(?:#(.+))?$/i;

export async function observePr(match, previous, gh) {
  const [, repo, number, pinned, check] = match;
  const view = () => gh(['pr', 'view', number, '--repo', repo, '--json', 'state,headRefOid']);
  const pr = await view();
  const head = pr.headRefOid;
  if (pr.state !== 'OPEN') return { status: 'failed', reason: 'pr-closed', sha: head };
  if ((previous || pinned) && head !== (previous || pinned)) {
    // The commit author is not the person who pushed the ref. Report only
    // an actor from a matching push event; shared credentials cannot prove run ownership.
    let pusher;
    try {
      const events = await gh(['api', `repos/${repo}/events?per_page=100`]);
      pusher = events.find(e => e.type === 'PushEvent' && e.payload?.head === head)?.actor?.login;
    } catch {}
    return { status: 'interrupted', reason: 'pr-head-changed', sha: head, pusher: pusher || '未确认' };
  }
  const args = ['pr', 'checks', number, '--repo', repo, '--json', 'name,bucket'];
  const rows = await gh(check ? args : [...args, '--required']);
  const final = await view();
  if (final.state !== 'OPEN') return { status: 'failed', reason: 'pr-closed', sha: final.headRefOid };
  if (final.headRefOid !== head) return { head };
  const checks = check ? rows.filter(row => row.name === check) : rows;
  if (!checks.length || checks.some(row => row.bucket === 'pending')) return { head };
  return { status: checks.every(row => ['pass','skipping'].includes(row.bucket)) ? 'done' : 'failed', sha: head };
}
