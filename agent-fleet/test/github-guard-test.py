import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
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

    def read(self, account="account", args=None, scope="", core=5000, graphql=5000, not_before=0):
        args = args or self.args

        def request(_):
            self.requests += 1
            return result({"id": 42, "status": "queued", "extra": "not part of wait metadata"})

        return self.guard.read(account, gh.describe(args), args, scope, True,
                               lambda: quota(self.now, core, graphql), request, "a-fleet-run", not_before=not_before)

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

    def test_cli_usage_does_not_exhaust_wait_budget(self):
        read = gh.describe(["pr", "list", "--repo", "owner/repo"])
        self.assertEqual(read.cost, 1)
        for _ in range(185):
            self.guard.admit("account", read, False, lambda: quota(self.now), "older-task")
        self.assertEqual(self.read()[1], 0)

    def test_cache_precedes_reserve_and_respects_wait_registration(self):
        first = self.read()
        with self.guard.lock() as db:
            db.execute("UPDATE quotas SET snapshot=?", (json.dumps(quota(self.now, core=499)),))
        self.assertEqual(self.read(not_before=self.now), first)
        with self.assertRaises(gh.Deferred) as held:
            self.read(not_before=self.now + 0.001)
        self.assertEqual(held.exception.reason, "write-reserve")
        self.assertEqual(self.requests, 1)

    def test_network_calls_do_not_hold_admission_lock(self):
        def fetch_quota():
            with self.guard.lock(timeout=0):
                return quota(self.now)

        def request(_):
            with self.guard.lock(timeout=0):
                self.now += 2
                return result({"id": 42})

        start = self.now
        observed, *_ = self.guard.read("account", gh.describe(self.args), self.args, "", True,
                                       fetch_quota, request, "wait")
        self.assertEqual(observed, start)
        self.assertEqual(self.read(not_before=start + 1)[0], start + 2)
        self.assertEqual(self.requests, 1)

    def test_probe_waits_for_brief_lock_contention(self):
        ready = threading.Event()
        release = threading.Event()

        def hold_lock():
            with self.guard.lock():
                ready.set()
                release.wait(timeout=5)

        holder = threading.Thread(target=hold_lock)
        holder.start()
        try:
            self.assertTrue(ready.wait(timeout=2))
            start = time.monotonic()
            with self.assertRaises(gh.Deferred) as held:
                self.read()
            self.assertEqual(held.exception.reason, "busy")
            self.assertGreaterEqual(time.monotonic() - start, gh.PROBE_LOCK_TIMEOUT)
            timer = threading.Timer(.1, release.set)
            timer.start()
            try:
                self.assertEqual(self.read()[1], 0)
            finally:
                timer.cancel()
                timer.join()
        finally:
            release.set()
            holder.join()

    def test_conditional_alert_read_respects_backoff_but_not_write_reserve(self):
        read = gh.describe(["api", "--include", gh.ALERTS_OPEN_ISSUES, "-H", 'If-None-Match: W/"old"'])
        self.assertTrue(read.conditional_alerts)
        fetch = lambda: quota(self.now, core=499)
        self.guard.admit("account", read, False, fetch, "alerts")
        with self.guard.lock() as db:
            self.assertEqual(self.guard.quota(db, "account")[1]["core"]["remaining"], 498)
        for args in (["api", "--include", gh.ALERTS_OPEN_ISSUES],
                     ["api", "--include", gh.ALERTS_OPEN_ISSUES, "-H", "If-None-Match: *"],
                     ["api", "--include", gh.ALERTS_OPEN_ISSUES.replace("page=1", "page=2"),
                      "-H", 'If-None-Match: "old"'],
                     ["api", "--include", gh.ALERTS_OPEN_ISSUES, "-H", 'If-None-Match: "old"', "--paginate"]):
            with self.assertRaises(gh.Deferred) as held:
                self.guard.admit("account", gh.describe(args), False, fetch, "alerts")
            self.assertEqual(held.exception.reason, "write-reserve", args)
        with self.guard.lock() as db:
            db.execute("UPDATE quotas SET retry=?", (self.now + 60,))
        with self.assertRaises(gh.Deferred) as held:
            self.guard.admit("account", read, False, fetch, "alerts")
        self.assertEqual(held.exception.reason, "upstream-limit")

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

    def test_writes_bypass_the_guard(self):
        writes = (["pr", "merge", "1"], ["issue", "develop", "1"], ["api", "repos/o/r", "-XPATCH"],
                  ["api", "--method=POST", "repos/o/r", "--input", "-"],
                  ["api", "graphql", "-f", "query=mutation { x }"],
                  ["api", "graphql", "-f", "query=# query { x }\nmutation { x }"],
                  ["api", "graphql", "-f", "query=# query { x }"],
                  ["api", "graphql", "-F", "query=@file"],
                  ["api", "graphql", "--input", "-"],
                  ["api", "graphql", "-f", "query=query { x }", "--input=body"],
                  ["api", "graphql", "-f", "query=query { x }", "-f", "operationName=Other"],
                  ["gist", "create", "file"])
        for argv in writes:
            self.assertIsNone(gh.describe(argv).bucket, argv)
        self.assertEqual(gh.describe(["api", "--method=POST", "graphql", "-f",
                                      "query= # comment\n query { x }"]).bucket, "graphql")
        self.assertEqual(gh.describe(["repo", "deploy-key", "list"]).bucket, "mixed")

    def test_only_probes_share_a_cold_miss_between_processes(self):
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
elif args[:2] in (['pr', 'merge'], ['issue', 'develop']):
    print('write-dispatched')
elif any(arg.startswith('If-None-Match:') for arg in args):
    print('HTTP/2.0 304 Not Modified\\nETag: "old"\\n')
    sys.exit(1)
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
        shim = str(FLEET / "shims" / "github" / "gh")
        command = [shim, "--probe", "", *self.args]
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
        cached = subprocess.run(command, env=env, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(cached.stdout)["data"]["id"], 42)
        hold = subprocess.run([shim, "--probe", "miss", *self.args], env=env,
                              capture_output=True, timeout=10)
        self.assertEqual(hold.returncode, 75)
        self.assertIn(b"write-reserve", hold.stderr)
        write = subprocess.run([str(FLEET / "shims" / "github" / "gh"), "pr", "merge", "42"], env=env,
                               capture_output=True, check=True, timeout=10)
        self.assertEqual(write.stdout.strip(), b"write-dispatched")
        stats = subprocess.run([str(FLEET / "bin" / "fleet"), "github-reads"], env=env,
                               capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(stats.stdout)["totals"][0], 2)
        self.assertNotIn(b"fixture-credential", db_path.read_bytes())
        conditional = subprocess.run([shim, "api", "--include", gh.ALERTS_OPEN_ISSUES,
                                      "-H", 'If-None-Match: "old"'], env=env, capture_output=True, timeout=10)
        self.assertEqual(conditional.returncode, 1)
        self.assertTrue(conditional.stdout.startswith(b"HTTP/2.0 304 Not Modified"))
        develop = subprocess.run([shim, "issue", "develop", "42"], env=env,
                                 capture_output=True, check=True, timeout=10)
        self.assertEqual(develop.stdout.strip(), b"write-dispatched")

        (self.root / "reserve").unlink()
        db_path.write_bytes(b"corrupt")
        recovered = subprocess.run([shim, *self.args], env=env, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(recovered.stdout)["rawBody"], "raw")
        (backup,) = db_path.parent.glob(db_path.name + ".corrupt-*")
        self.assertEqual(backup.read_bytes(), b"corrupt")
        with sqlite3.connect(db_path) as db:
            self.assertEqual(db.execute("PRAGMA quick_check").fetchone(), ("ok",))
        subprocess.run(command, env=env, capture_output=True, check=True, timeout=10)

        blocker = self.root / "blocked-home"
        blocker.mkdir()
        (blocker / ".agent-fleet").write_text("not a directory")
        subprocess.run([shim, *self.args], env={**env, "HOME": str(blocker)},
                       capture_output=True, check=True, timeout=10)

        bypass = {**env, "HOME": str(blocker), "FLEET_GITHUB_GUARD": "0"}
        disabled = subprocess.run(command, env=bypass, capture_output=True, check=True, timeout=10)
        self.assertEqual(json.loads(disabled.stdout)["data"]["rawBody"], "raw")


if __name__ == "__main__":
    unittest.main()
