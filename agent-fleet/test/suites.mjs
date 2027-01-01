// Original pnpm groups. Keep explicit membership: some scripts are fixtures or run nested.
export const suites = {
  unit: [
    'mini-load-queue-test.mjs', 'mini-load-dispatch-e2e-test.mjs',
    'day1-test.mjs', 'image-budget-test.mjs', 'image-repeated-test.mjs', 'image-sdk-test.mjs',
    'brief-check-test.mjs', 'refusal-boundary-test.mjs', 'resume-robust-test.mjs', 'capacity-retry-test.mjs',
    'auto-fallback-test.mjs', 'sdk-402-test.mjs', 'auto-fallback-test.py', 'reroute-test.py',
    'task-admission-e2e-test.mjs', 'auto-clean-test.mjs', 'env-precedence-test.mjs',
    'patrol-artifact-test.mjs', 'requests-test.mjs', 'queue-health-test.mjs',
    'park-alert-test.mjs', 'drift-guard-test.mjs', 'schedule-test.mjs', 'queue-lock-test.mjs', 'owned-process-test.mjs', 'owned-clean-e2e-test.mjs', 'owner-cap-test.mjs', 'owner-park-test.mjs',
    'patrol-summary-test.mjs', 'wait-health-test.mjs', 'queue-park-test.mjs', 'quota-queue-test.mjs',
    'park-job-wake-test.mjs', 'job-inherited-pipe-test.mjs', 'orphan-jobs-test.mjs', 'status-index-test.mjs',
    'status-scale-test.mjs', 'wait-any-test.mjs', 'dispatch-board-test.mjs', 'say-warning-test.mjs', 'standby-test.mjs', 'overtime-test.mjs', 'subscription-routes-test.mjs',
    'gemini-app-test.mjs', 'gemini-dual-test.mjs', 'agy-default-parallel-test.mjs', 'agy-helium-resume-test.mjs',
    'honor-explicit-model-test.mjs', 'opencode-test.mjs', 'opencode-expiry-test.py',
    'neon-concurrency-cap-test.mjs', 'disabled-route-failover-test.mjs', 'gemini-fallback-e2e-test.mjs',
    'child-park-test.mjs', 'objective-wait-test.mjs', 'actions-relay-runtime-test.mjs', 'github-guard-test.py', 'gh-pr-wait-test.py',
    'park-async-reply-test.mjs', 'manager-guard-test.mjs', 'code-continue-test.mjs',
    'handoff-park-test.mjs', 'supervision-test.mjs', 'external-supervision-test.mjs',
    'backend-observation-test.mjs', 'detach-say-test.mjs', 'verdict-test.mjs',
    'control-unit-test.mjs', 'dead-run-test.mjs', 'shortcuts-test.mjs', 'failure-report-test.mjs',
    'model-mapping-test.mjs', 'team-test.mjs', 'openai-bridge-test.mjs', 'openai-park-test.mjs',
    'agy-park-test.mjs', 'ledger-test.mjs', 'structured-failure-guard-test.mjs',
    'timeline-test.mjs', 'live-progress-test.mjs', 'sdk-usage-test.mjs', 'detach-test.mjs', 'detach-ipc-test.mjs',
    'runs-archive-test.mjs', 'runtime-slim-p1-test.mjs', 'runner-test.mjs', 'elastic-heavy-test.py', 'free-test.py', 'gapcheck-test.mjs',
  ],
  smoke: [
    'smoke-test.mjs',
  ],
  security: [
    'security-unit-test.mjs', 'security-e2e-test.mjs',
  ],
  integration: [
    'flow-test.py', 'improve-test.py',
    'fleet-go-test.mjs', 'auth-regression-test.mjs', 'ambition-cli-test.mjs', 'brief-gate-test.mjs', 'progress-roots-test.mjs',
    'routing-test.py', 'review-record-test.py', 'worktree-adopt-test.py',
    'deploy-test-auth-test.mjs', 'order-test.mjs', 'dispatch-examples.mjs', 'redact-test.py',
    'mini-test.py', 'status-cache-test.py', 'status-list-test.py', 'fleet-deploy-test.py', 'worktree-test.py',
    'clean-test.py', 'watch-busy-test.py', 'lookback-test.py', 'rescue-watch-test.py', 'watch-bounded-test.py', 'standby-watch-test.py', 'takeover-test.py', 'standby-revision-test.py', 'watch-durable-test.py',
    'watch-contention-test.py', 'mailbox-write-guard-test.py', 'less-wake-test.mjs',
  ],
};

// Each detach scenario has its own scratch directory, runs and supervisor processes.
export const detachParts = ['guard', 'resume', 'heartbeat', 'queue', 'launch', 'blocking', 'survival'];

// Direct shortcuts runs import these too. The suite schedules them independently.
export const shortcutChildren = ['codex-steer-test.mjs', 'grok-runner-test.mjs', 'grok-control-test.mjs'];
