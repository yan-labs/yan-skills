"""Replay one hour of identical wait registrations against counted fixture endpoints."""
import collections
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

FILE = Path(__file__).resolve().parents[1] / "src" / "github-guard.py"
SPEC = importlib.util.spec_from_file_location("github_guard", FILE)
gh = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gh
SPEC.loader.exec_module(gh)
START = 100_000
SHA = "a" * 40
WAITERS = 40
PRS = 5
ACTION_WAITERS = 20
ACTIONS = 4


class GitHubFixture:
    def __init__(self):
        self.used = collections.Counter()
        self.attempts = collections.Counter()
        self.denied = 0

    def fetch(self, args):
        if args[0] == "pr":
            bucket = "graphql"
            data = {"headRefOid": SHA, "state": "OPEN"} if args[1] == "view" else [
                {"name": "build", "bucket": "pending"}]
            requests = 2 if args[1] == "checks" else 1  # Lookup the PR, then its check rows.
        else:
            bucket, requests = "core", 1
            data = {"id": int(args[1].split("/")[-1]), "status": "queued", "head_sha": SHA}
        for _ in range(requests):
            self.attempts[bucket] += 1
            if self.used[bucket] >= 5000:
                self.denied += 1
                return subprocess.CompletedProcess(args, 1, b"", b"HTTP 403: API rate limit exceeded")
            self.used[bucket] += 1
        return subprocess.CompletedProcess(args, 0, json.dumps(data).encode(), b"")

    def quota(self):
        self.attempts["quota"] += 1
        return {bucket: {"limit": 5000, "remaining": 5000 - self.used[bucket], "reset": START + gh.HOUR}
                for bucket in ("graphql", "core")}

    def summary(self):
        return {"requests": sum(self.attempts.values()), "rateLimit403": self.denied, **self.attempts}


def replay(guarded, root):
    upstream = GitHubFixture()
    now = START
    guard = gh.Guard(root, lambda: now)
    old_actions_cache = {}
    retry_at = {}

    def fetch(args, waiter, scope=""):
        if guarded:
            return guard.read("fixture", gh.describe(args), args, scope, True,
                              upstream.quota, upstream.fetch, waiter)
        response = upstream.fetch(args)
        return now, response.returncode, response.stdout, response.stderr

    for elapsed in range(0, gh.HOUR, 15):
        now = START + elapsed
        if elapsed % 45 == 0:
            for i in range(WAITERS):
                waiter = f"pr-{i}"
                if retry_at.get(waiter, 0) > now:
                    continue
                common = [str(i % PRS + 1), "--repo", "org/repo", "--json"]
                view = ["pr", "view", *common, gh.PR_FIELDS]
                checks = ["pr", "checks", *common, "name,bucket", "--required"]
                try:
                    observed, code, _, _ = fetch(view, waiter)
                    if code:
                        continue
                    _, code, _, _ = fetch(checks, waiter, f"head:{observed}")
                    if not code and not guarded:
                        # The original PR watcher reads back the head even on pending checks.
                        fetch(view, waiter)
                except gh.Deferred as error:
                    retry_at[waiter] = error.at
        if elapsed % 120 == 0:
            for i in range(ACTION_WAITERS):
                number = i % ACTIONS + 1
                waiter = f"actions-{i}"
                if retry_at.get(waiter, 0) > now:
                    continue
                if not guarded and old_actions_cache.get(number, 0) > now:
                    continue
                try:
                    fetch(["api", f"repos/org/repo/actions/runs/{number}"], waiter)
                    old_actions_cache[number] = now + 90
                except gh.Deferred as error:
                    retry_at[waiter] = error.at
    return upstream.summary()


with TemporaryDirectory() as temporary:
    root = Path(temporary)
    before = replay(False, root / "baseline")
    after = replay(True, root / "candidate")
print(json.dumps({"simulatedSeconds": gh.HOUR, "prWaiters": WAITERS, "prs": PRS,
                  "actionsWaiters": ACTION_WAITERS, "runs": ACTIONS, "before": before, "after": after}))
assert before["rateLimit403"] > 0
assert after["requests"] <= 1000
assert after["rateLimit403"] == 0
