"""Focused regressions for subscription ownership, missed events and the Mini shim."""

import asyncio
from contextlib import redirect_stdout
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch


FLEET = Path(__file__).resolve().parents[1]
loader = SourceFileLoader("gh_pr_wait", str(FLEET / "bin/gh-pr-wait"))
module = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(module)
PR = "https://github.com/example/project/pull/1"
HEAD = "a" * 40


class WaitTests(unittest.IsolatedAsyncioTestCase):
    async def test_create_only_owns_http_201(self):
        for code, expected in ((200, None), (201, "selected")):
            with self.subTest(code=code):
                response = f'HTTP/2.0 {code} OK\r\n\r\n{{"id":"selected"}}'.encode()
                with patch.object(module, "gh", new=AsyncMock(return_value=response)) as gh:
                    self.assertEqual(await module.subscribe(PR, {"state"}, lambda: 2), expected)
                    gh.assert_awaited_once()

    async def test_parallel_waiters_only_use_own_subscription(self):
        pending = {"headRefOid": HEAD, "state": "OPEN"}
        merged = {**pending, "state": "MERGED"}
        owner_ready = asyncio.Event()
        finish_owner = asyncio.Event()
        calls = []
        child = SimpleNamespace(returncode=0)

        async def gh(*args, timeout):
            calls.append(args)
            if args[:3] == ("api", "--hostname", "github.com"):
                status = 200 if owner_ready.is_set() else 201
                return f'HTTP/2.0 {status} OK\n\n{{"id":"selected"}}'.encode()
            return b""

        async def stream(_, attached, refresh):
            owner_ready.set()
            attached.set()
            await finish_owner.wait()
            refresh.set()

        async def snapshot(_, remaining, expected):
            if asyncio.current_task().get_name() == "owner":
                return (merged if finish_owner.is_set() else pending), []
            finish_owner.set()
            return merged, []

        args = SimpleNamespace(pr=PR, mode="merged", head=None, timeout=1)
        with (patch.object(module, "gh", side_effect=gh),
              patch.object(module.asyncio, "create_subprocess_exec", return_value=child) as listen,
              patch.object(module, "stream", side_effect=stream),
              patch.object(module, "snapshot", side_effect=snapshot),
              redirect_stdout(io.StringIO())):
            owner = asyncio.create_task(module.wait(args), name="owner")
            await owner_ready.wait()
            self.assertEqual(await module.wait(args), 0)
            self.assertEqual(await owner, 0)
        self.assertEqual(listen.await_count, 1)
        self.assertEqual(calls[-1], ("event", "subscription", "delete", "selected"))
        self.assertEqual(len(calls), 3)

    async def test_fallback_after_preview_or_limit_error(self):
        for code in (1, 4):
            with self.subTest(code=code):
                error = subprocess.CalledProcessError(code, "gh")
                with patch.object(module, "gh", new=AsyncMock(side_effect=error)):
                    self.assertIsNone(await module.subscribe(PR, {"state"}, lambda: 2))
        pending = {"headRefOid": HEAD, "state": "OPEN"}
        merged = {**pending, "state": "MERGED"}
        args = SimpleNamespace(pr=PR, mode="merged", head=None, timeout=2)
        # Shorten the internal timer for the test. The real fallback is once every five minutes.
        self.assertEqual(module.POLL_INTERVAL, 300)
        with (patch.object(module, "subscribe", new=AsyncMock(return_value=None)),
              patch.object(module, "snapshot", new=AsyncMock(side_effect=[(pending, []), (merged, [])])) as read,
              patch.object(module, "POLL_INTERVAL", 0.01),
              redirect_stdout(io.StringIO())):
            self.assertEqual(await module.wait(args), 0)
            self.assertEqual(read.await_count, 2)

    async def test_final_read_after_missed_event(self):
        pr = {"headRefOid": HEAD, "state": "OPEN"}
        passing = {"name": "build", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": PR}
        args = SimpleNamespace(mode="checks", pr=PR, require=set(), head=None, timeout=0.06)
        for pr_end, checks, code in ((pr, [passing], 0), ({**pr, "headRefOid": "b" * 40}, [], 4),
                                     (pr, [], 5)):
            with (self.subTest(code=code),
                  patch.object(module, "subscribe", new=AsyncMock(return_value=None)),
                  patch.object(module, "snapshot",
                               new=AsyncMock(side_effect=[(pr, []), (pr_end, checks)])) as read,
                  redirect_stdout(io.StringIO())):
                self.assertEqual(await module.wait(args), code)
                self.assertEqual(read.await_count, 2)

    async def test_duplicate_event_and_reattach(self):
        def pipe():
            return asyncio.StreamReader()

        class Refresh:
            calls = 0

            def set(self):
                self.calls += 1

        child = SimpleNamespace(stdout=pipe(), stderr=pipe())
        for line in (b'{"id":"1"}\n', b'{"id":"1"}\n', b'{"id":"2"}\n'):
            child.stdout.feed_data(line)
        child.stderr.feed_data(b"Listening for events.\nListening for events.\n")
        child.stdout.feed_eof()
        child.stderr.feed_eof()
        attached = asyncio.Event()
        refresh = Refresh()
        await module.stream(child, attached, refresh)
        self.assertTrue(attached.is_set())
        self.assertEqual(refresh.calls, 4)

    async def test_paginated_check_failure_keeps_link_and_uses_cursor(self):
        def page(checks, more):
            rollup = {"contexts": {"nodes": checks,
                                    "pageInfo": {"hasNextPage": more, "endCursor": "next"}}}
            pr = {"state": "OPEN", "headRefOid": HEAD,
                  "commits": {"nodes": [{"commit": {"oid": HEAD, "statusCheckRollup": rollup}}]}}
            return json.dumps({"data": {"repository": {"pullRequest": pr}}})

        passing = {"name": "setup", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": PR}
        failed = {**passing, "name": "build", "conclusion": "FAILURE", "detailsUrl": PR + "/checks"}
        args = SimpleNamespace(mode="checks", owner="example", repo="project", number="1", pr=PR,
                               require=set())
        with patch.object(module, "gh", new=AsyncMock(side_effect=[page([passing], True),
                                                                 page([failed], False)])) as gh:
            pr, checks = await module.snapshot(args, lambda: 20, HEAD)
        self.assertIn("cursor=next", gh.await_args.args)
        code, message = module.verdict(args, pr, checks, HEAD)
        self.assertEqual(code, 1)
        self.assertIn("build [FAILURE] (" + PR + "/checks)", message)
        self.assertEqual(module.verdict(args, {**pr, "headRefOid": "b" * 40}, checks, HEAD)[0], 4)
        self.assertIsNone(module.verdict(args, pr, [], HEAD))

    def test_named_check_must_succeed(self):
        pr = {"headRefOid": HEAD, "state": "OPEN"}
        args = SimpleNamespace(mode="checks", pr=PR, require={"build"})
        passing = {"name": "lint", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": PR}
        self.assertIsNone(module.verdict(args, pr, [passing], HEAD))
        for conclusion in ("SKIPPED", "NEUTRAL"):
            check = {**passing, "name": "build", "conclusion": conclusion}
            self.assertIsNone(module.verdict(args, pr, [passing, check], HEAD))
        args.require.clear()
        self.assertEqual(module.verdict(args, pr, [{**passing, "conclusion": "SKIPPED"}], HEAD)[0], 5)

    def test_latest_attempt_wins_for_same_check_name(self):
        pr = {"headRefOid": HEAD, "state": "OPEN"}
        args = SimpleNamespace(mode="checks", pr=PR, require={"build"})
        old = {"name": "build", "status": "COMPLETED", "conclusion": "SKIPPED", "detailsUrl": PR,
               "startedAt": "2026-12-27T00:01:00Z", "databaseId": 10}
        new = {**old, "startedAt": "2026-12-27T00:05:00Z", "databaseId": 20}
        success = {**new, "conclusion": "SUCCESS"}
        pending = {**new, "status": "IN_PROGRESS", "conclusion": None}
        queued = {**pending, "status": "QUEUED", "startedAt": None,
                  "checkSuite": {"createdAt": "2026-12-27T00:05:00Z"}}
        failure = {**new, "conclusion": "FAILURE"}
        old_success = {**old, "conclusion": "SUCCESS"}
        old_failure = {**old, "conclusion": "FAILURE"}
        for checks, expected in (([old], None), ([pending, old], None), ([old_success, queued], None),
                                 ([new, old_success], None), ([success, old], 0),
                                 ([success, old_failure], 0), ([failure, old_success], 1)):
            with self.subTest(checks=checks):
                result = module.verdict(args, pr, module.latest_checks(checks), HEAD)
                self.assertEqual(result[0] if result else None, expected)

    async def test_unsuccessful_named_check_at_timeout(self):
        pr = {"headRefOid": HEAD, "state": "OPEN"}
        args = SimpleNamespace(mode="checks", pr=PR, require={"build"}, head=None, timeout=0.03)
        passing = {"name": "lint", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": PR}
        skipped = {**passing, "name": "build", "conclusion": "SKIPPED"}
        for checks in ([passing], [passing, skipped]):
            output = io.StringIO()
            with (patch.object(module, "subscribe", new=AsyncMock(return_value=None)),
                  patch.object(module, "snapshot", new=AsyncMock(return_value=(pr, checks))),
                  redirect_stdout(output)):
                self.assertEqual(await module.wait(args), 8)
            self.assertIn("必过检查未成功 build", output.getvalue())


class ShimTests(unittest.TestCase):
    def test_watch_guard_and_pass_through_in_both_layers(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            variants = {
                "wt-shims": FLEET / "shims/wt-shims/gh",
                "fleet-shims": FLEET / "src/github-guard.py",
            }
            raw = root / "gh"
            raw.write_text("#!/bin/sh\n[ \"$1\" = auth ] && exit 1\nprintf '%s\\n' \"$@\"\n"
                           "cat\necho raw-error >&2\nexit 73\n")
            raw.chmod(0o755)
            blocked = [
                ["run", "watch", "42"],
                ["pr", "checks", "1", "--watch"],
                ["-R", "org/repo", "pr", "checks", "--watch"],
                ["run", "--repo", "org/repo", "watch"],
                ["--repo=org/repo", "pr", "checks", "--watch=TRUE"],
                ["run", "-Rorg/repo", "watch"],
            ]
            allowed = [
                ["-R", "org/repo", "pr", "checks", "--watch=false"],
                ["pr", "checks", "-q", "--watch"],
                ["pr", "checks", "--", "--watch"],
                ["event", "listen", "--help"],
                ["--version"],
            ]
            for label, source in variants.items():
                with self.subTest(layer=label):
                    shims = root / label
                    shims.mkdir()
                    shim = shims / "gh"
                    shim.symlink_to(source)
                    env = {**os.environ, "HOME": str(root),
                           "PATH": os.pathsep.join((str(shims), str(root), os.environ["PATH"])),
                           "FLEET_GITHUB_GUARD": "1", "FLEET_GITHUB_WATCH_BYPASS": "0",
                           "WT_SHIM_REENTER_GH": "0"}
                    for args in blocked:
                        result = subprocess.run([shim, *args], env=env, capture_output=True, text=True)
                        self.assertEqual(result.returncode, 64, args)
                        self.assertIn("gh-pr-wait", result.stderr)
                    for args in allowed + blocked:
                        run_env = {**env, "FLEET_GITHUB_WATCH_BYPASS": "1"} if args in blocked else env
                        result = subprocess.run([shim, *args], env=run_env, capture_output=True,
                                                text=True, input="raw-input\n")
                        self.assertEqual(result.returncode, 73, args)
                        self.assertEqual(result.stdout.splitlines(), [*args, "raw-input"])
                        self.assertEqual(result.stderr, "raw-error\n")

    def test_installer_and_rollback_cover_both_layers(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            env = {**os.environ, "HOME": str(home), "TMPDIR": str(home)}
            checkout = home / "checkout"
            source = checkout / "agent-fleet"
            (source / "bin").mkdir(parents=True)
            install = source / "bin/install-gh-pr-wait"
            shutil.copy2(FLEET / "bin/install-gh-pr-wait", install)
            prepare = source / "bin/fleet-deploy"
            prepare.write_text("#!/bin/sh\ntest \"$3\" = --prepare-only\n")
            prepare.chmod(0o755)
            subprocess.run(["git", "init", "-q", checkout], check=True)
            subprocess.run(["git", "-C", checkout, "-c", "user.name=Fixture", "-c",
                            "user.email=fixture@example.com", "commit", "-qm", "fixture", "--allow-empty"],
                           check=True)
            commit = subprocess.check_output(["git", "-C", checkout, "rev-parse", "HEAD"], text=True).strip()
            runtime = home / ".agent-fleet/runtime"
            old = runtime / "000000000000"
            package = runtime / commit[:12] / "agent-fleet"
            old_gh = old / "agent-fleet/shims/github/gh"
            old_gh.parent.mkdir(parents=True)
            old_gh.write_text("#!/bin/sh\nexit 37\n")
            old_gh.chmod(0o755)
            (old / ".fleet-release").write_text("0" * 40)
            (runtime / "current").symlink_to(old.name)
            shim = home / "bin/wt-shims/gh"
            shim.parent.mkdir(parents=True)
            shim.write_text("#!/bin/sh\nexit 38\n")
            shim.chmod(0o755)
            shutil.copytree(FLEET / "shims", package / "shims", symlinks=True)
            (package / "bin").mkdir()
            (package / "src").mkdir()
            shutil.copy2(FLEET / "bin/gh-pr-wait", package / "bin/gh-pr-wait")
            shutil.copy2(FLEET / "src/github-guard.py", package / "src/github-guard.py")
            (package.parent / ".fleet-release").write_text(commit)
            current_gh = runtime / "current/agent-fleet/shims/github/gh"
            guarded_env = {**env, "PATH": os.pathsep.join((str(current_gh.parent), str(shim.parent),
                                                          os.environ["PATH"])),
                           "FLEET_GITHUB_GUARD": "1", "FLEET_GITHUB_WATCH_BYPASS": "0"}
            args = ["-R", "org/repo", "run", "watch", "--help"]
            self.assertEqual(subprocess.run([current_gh, *args], env=guarded_env).returncode, 37)
            self.assertEqual(subprocess.run([shim, *args], env=guarded_env).returncode, 38)
            result = subprocess.run([install], env=guarded_env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            receipt, = runtime.glob("gh-pr-wait-before-*")
            for executable in ("gh", shim):
                result = subprocess.run([executable, *args], env=guarded_env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 64, result.stderr)
                self.assertIn("gh-pr-wait", result.stderr)
            self.assertTrue((home / "bin/gh-pr-wait").is_file())
            result = subprocess.run([install], env=guarded_env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(list(runtime.glob("gh-pr-wait-before-*")), [receipt])
            result = subprocess.run([install, "--rollback", receipt], env=guarded_env,
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(subprocess.run([current_gh, *args], env=guarded_env).returncode, 37)
            self.assertEqual(subprocess.run([shim, *args], env=guarded_env).returncode, 38)
            self.assertFalse((home / "bin/gh-pr-wait").exists())


if __name__ == "__main__":
    unittest.main()
