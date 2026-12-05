// Only PR-triggered runs with a verified PR association may supersede a run.
// Branch names alone collide across forks.
export function replacementRun(run, pr, candidates) {
  if (run.event !== 'pull_request' || pr.state !== 'open' ||
      !run.pull_requests?.some(p => p.number === pr.number)) return null;
  return candidates.filter(next =>
    next.id > run.id && next.workflow_id === run.workflow_id &&
    next.event === run.event && next.head_sha === pr.head.sha &&
    next.head_repository?.id === pr.head.repo?.id &&
    next.pull_requests?.some(p => p.number === pr.number)
  ).sort((a, b) => b.id - a.id)[0] || null;
}
