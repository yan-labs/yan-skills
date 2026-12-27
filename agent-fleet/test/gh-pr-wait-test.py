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
    async def test_reuse_covering_subscription(self):
        listed = [{"resourceUrl": PR, "eventTypes": ["state", "head"], "id": "existing"}]
        with patch.object(module, "gh", new=AsyncMock(return_value=json.dumps(listed))) as gh:
            self.assertEqual(await module.subscribe(PR, {"state"}, lambda: 2), ("existing", False))
            gh.assert_awaited_once()

    async def test_create_only_owns_http_201(self):
        for code, owned in ((200, False), (201, True)):
            with self.subTest(code=code):
                response = f'HTTP/2.0 {code} OK\r\n\r\n{{"id":"selected"}}'.encode()
                with patch.object(module, "gh", new=AsyncMock(side_effect=[b"[]", response])):
                    self.assertEqual(
                        await module.subscribe(PR, {"state"}, lambda: 2), ("selected", owned))

    async def test_fallback_after_preview_or_limit_error(self):
        for code in (1, 4):
            with self.subTest(code=code):
                error = subprocess.CalledProcessError(code, "gh")
                with patch.object(module, "gh", new=AsyncMock(side_effect=error)):
                    self.assertEqual(await module.subscribe(PR, {"state"}, lambda: 2), (None, False))
        pending = {"headRefOid": HEAD, "state": "OPEN"}
        merged = {**pending, "state": "MERGED"}
        args = SimpleNamespace(pr=PR, mode="merged", head=None, timeout=2)
        # Shorten the internal timer for the test. The real fallback is once every five minutes.
        self.assertEqual(module.POLL_INTERVAL, 300)
        with (patch.object(module, "subscribe", new=AsyncMock(return_value=(None, False))),
              patch.object(module, "snapshot", new=AsyncMock(side_effect=[(pending, []), (merged, [])])) as read,
              patch.object(module, "POLL_INTERVAL", 0.01),
              redirect_stdout(io.StringIO())):
            self.assertEqual(await module.wait(args), 0)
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
        args = SimpleNamespace(mode="checks", owner="example", repo="project", number="1", pr=PR)
        with patch.object(module, "gh", new=AsyncMock(side_effect=[page([passing], True),
                                                                 page([failed], False)])) as gh:
            pr, checks = await module.snapshot(args, lambda: 20, HEAD)
        self.assertIn("cursor=next", gh.await_args.args)
        code, message = module.verdict(args, pr, checks, HEAD)
        self.assertEqual(code, 1)
        self.assertIn("build (" + PR + "/checks)", message)
        self.assertEqual(module.verdict(args, {**pr, "headRefOid": "b" * 40}, checks, HEAD)[0], 4)
        self.assertIsNone(module.verdict(args, pr, [], HEAD))


class ShimTests(unittest.TestCase):
    def test_watch_guard_and_pass_through(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            shims = root / "wt-shims"
            shims.mkdir()
            shim = shims / "gh"
            shutil.copy2(FLEET / "shims/wt-shims/gh", shim)
            raw = root / "gh"
            raw.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\n")
            raw.chmod(0o755)
            env = {**os.environ, "PATH": os.pathsep.join((str(shims), str(root), "/usr/bin", "/bin")),
                   "FLEET_GITHUB_WATCH_BYPASS": "0", "WT_SHIM_REENTER_GH": "0"}
            for args in (["run", "watch", "42"], ["pr", "checks", "1", "--watch"],
                         ["pr", "checks", "--watch=TRUE"]):
                result = subprocess.run([shim, *args], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 64)
                self.assertIn("gh-pr-wait", result.stderr)
            for args in (["pr", "checks", "--watch=false"], ["pr", "checks", "-q", "--watch"],
                         ["pr", "checks", "--", "--watch"], ["event", "listen", "--help"], ["--version"]):
                result = subprocess.run([shim, *args], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(result.stdout.splitlines(), args)
            args = ["run", "watch", "42"]
            bypass = subprocess.run([shim, *args], env={**env, "FLEET_GITHUB_WATCH_BYPASS": "1"},
                                    capture_output=True, text=True)
            self.assertEqual(bypass.stdout.splitlines(), args)


if __name__ == "__main__":
    unittest.main()
