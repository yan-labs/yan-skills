import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

FLEET = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("github_guard", FLEET / "src" / "github-guard.py")
gh = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gh
SPEC.loader.exec_module(gh)


def result(data, code=0, stderr=b""):
    return subprocess.CompletedProcess([], code, json.dumps(data).encode(), stderr)


def quota(now, core=5000, graphql=5000):
    return {key: {"limit": 5000, "remaining": available, "reset": now + 3600}
            for key, available in (("core", core), ("graphql", graphql))}


class GuardTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = 100_000
        self.guard = gh.Guard(self.root, lambda: self.now)
        self.args = ["api", "repos/owner/repo/actions/runs/42"]
        self.requests = 0

    def read(self, account="account", args=None, scope="", core=5000, graphql=5000):
        args = args or self.args

        def request(_):
            self.requests += 1
            return result({"id": 42, "status": "queued", "extra": "not part of wait metadata"})

        return self.guard.read(account, gh.describe(args), args, scope, True,
                               lambda: quota(self.now, core, graphql), request, "a-fleet-run")

    def test_cache_partitions_credentials_scope_and_expiry(self):
        observed, code, data, _ = self.read()
        self.assertEqual(code, 0)
        self.assertNotIn("extra", json.loads(data))
        self.assertEqual(self.read()[0], observed)
        self.read(account="other")
        self.read(scope="other")
        self.assertEqual(self.requests, 3)
        self.now += 61
        self.read()
        self.assertEqual(self.requests, 4)

    def test_adaptive_expiry_and_write_reserve(self):
        self.read(core=1150)
        self.now += 121
        self.read(core=1150)
        self.assertEqual(self.requests, 1)
        self.now += 180
        self.read(core=1150)
        self.assertEqual(self.requests, 2)
        with self.assertRaises(gh.Deferred) as held:
            self.read(account="exhausted", core=499)
        self.assertEqual(held.exception.reason, "write-reserve")
        self.assertEqual(held.exception.at, self.now + 3600)
        with self.assertRaises(gh.Deferred):
            self.read(account="exhausted", args=["api", "graphql", "-f", "query=query { viewer { login } }"])
        self.assertEqual(self.requests, 2)
        self.now += 3601
        self.read(account="exhausted")
        self.assertEqual(self.requests, 3)

    def test_budget_is_shared_between_accounts(self):
        with self.guard.lock(wait=True) as db:
            self.guard.log(db, gh.describe(self.args), "upstream", gh.READ_BUDGET, "older-task")
        with self.assertRaises(gh.Deferred) as held:
            self.read(account="a-different-account")
        self.assertEqual(held.exception.reason, "hourly-budget")
        self.now += 3601
        self.read()
        self.assertEqual(self.requests, 1)

    def test_secondary_limit_backoff_is_shared(self):
        def limited(_):
            failure = result({}, 1, b"HTTP 403: secondary rate limit")
            failure.retry_at = self.now + 180
            return failure

        with self.assertRaises(gh.Deferred) as first:
            self.guard.read("account", gh.describe(self.args), self.args, "", True,
                            lambda: quota(self.now), limited, "one")
        self.assertEqual(first.exception.at, self.now + 180)
        self.now += 179
        with self.assertRaises(gh.Deferred) as second:
            self.read(args=["api", "repos/owner/repo/actions/runs/43"])
        self.assertEqual(second.exception.at, first.exception.at)
        self.assertEqual(self.requests, 0)
        self.now += 1
        self.read()
        self.assertEqual(self.requests, 1)

    def test_cli_metadata_cache_keys_preserve_output_mode(self):
        base = ["run", "view", "42", "--repo", "owner/repo", "--json", "status,conclusion"]
        projection = gh.describe(base + ["-q", ".status"])
        self.assertNotEqual(gh.describe(base).cache, projection.cache)
        link = ["run", "view", "https://github.com/Owner/Repo/actions/runs/42",
                "--json", "status,conclusion", "--jq", ".status"]
        self.assertEqual(gh.describe(link).cache, projection.cache)
        self.assertIsNone(gh.describe(base + ["-q", '"literal"']).cache)
        self.assertIsNone(gh.describe(base + ["--json", "url"]).cache)
        self.assertEqual(gh.content(projection, subprocess.CompletedProcess([], 0, b"queued\n", b"")),
                         (b"queued\n", b""))

    def test_writes_bypass_the_guard(self):
        writes = (["pr", "merge", "1"], ["api", "repos/o/r", "-XPATCH"],
                  ["api", "--method=POST", "repos/o/r", "--input", "-"],
                  ["api", "graphql", "-f", "query=mutation { x }"])
        for argv in writes:
            self.assertIsNone(gh.describe(argv).bucket, argv)
        self.assertEqual(gh.describe(["api", "--method=POST", "graphql", "-f",
                                      "query=query { x }"]).bucket, "graphql")
        self.assertEqual(gh.describe(["repo", "deploy-key", "list"]).bucket, "mixed")

    def test_cli_and_park_share_a_cold_miss_between_processes(self):
        executable = self.root / "gh"
        executable.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys, time
args = sys.argv[1:]
folder = pathlib.Path(os.environ['GUARD_FIXTURE'])
if args[0] == 'auth':
    print('fixture-credential')
elif args[-1] == 'rate_limit':
    q = dict(limit=5000, remaining=499 if (folder / 'reserve').exists() else 5000, reset=int(time.time())+3600)
    print(json.dumps(dict(resources=dict(core=q, graphql=q))))
elif args[:2] == ['pr', 'merge']:
    print('write-dispatched')
else:
    with (folder / 'calls').open('a') as log:
        print('server call', file=log)
    time.sleep(.1)
    print(json.dumps(dict(id=42, status='queued', rawBody='raw')))
""")
        executable.chmod(0o700)
        env = {**os.environ, "HOME": str(self.root),
               "PATH": os.pathsep.join((str(FLEET / "shims" / "github"), str(self.root), os.environ["PATH"])),
               "GUARD_FIXTURE": str(self.root)}
        command = [str(FLEET / "shims" / "github" / "gh"), "--probe", "", *self.args]
        children = [subprocess.Popen(command, env=env, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE) for _ in range(12)]
        replies = [child.communicate(timeout=10) for child in children]
        self.assertTrue(any(child.returncode == 0 for child in children))
        self.assertTrue(all(child.returncode in {0, 75} for child in children), replies)
        next_waiter = subprocess.run(command, env=env, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(next_waiter.stdout)["data"]["id"], 42)
        self.assertEqual((self.root / "calls").read_text().count("server call"), 1)
        cli = subprocess.run([str(FLEET / "shims" / "github" / "gh"), *self.args], env=env,
                             capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(cli.stdout)["rawBody"], "raw")
        (self.root / "reserve").touch()
        db_path = self.root / ".agent-fleet" / "github-guard" / "reads.sqlite3"
        with sqlite3.connect(db_path) as db:
            db.execute("UPDATE quotas SET at=0")
        hold = subprocess.run(command, env=env, capture_output=True, timeout=10)
        self.assertEqual(hold.returncode, 75)
        self.assertIn(b"write-reserve", hold.stderr)
        write = subprocess.run([str(FLEET / "shims" / "github" / "gh"), "pr", "merge", "42"], env=env,
                               capture_output=True, check=True, timeout=10)
        self.assertEqual(write.stdout.strip(), b"write-dispatched")
        stats = subprocess.run([str(FLEET / "bin" / "fleet"), "github-reads"], env=env,
                               capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(stats.stdout)["totals"][0], 2)
        self.assertNotIn(b"fixture-credential", db_path.read_bytes())


if __name__ == "__main__":
    unittest.main()
