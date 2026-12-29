import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
WT_SHIM = Path(os.environ.get("PRGATE_WT_SHIM", HERE.parent / "shims/wt-shims/gh"))
GG_SHIM = Path(os.environ.get("PRGATE_GG_SHIM", HERE.parent / "src/github-guard.py"))

FAKE_GH_SRC = r'''#!/usr/bin/env python3
import json, os, re, sys, time
from pathlib import Path

args = sys.argv[1:]
cfg = json.loads(Path(os.environ["FAKE_GH_STATE"]).read_text())
log = Path(os.environ["FAKE_GH_LOG"])
with log.open("a") as f:
    f.write(json.dumps(args) + "\n")

if args and args[0] == "auth":
    sys.exit(1)

if args[:2] == ["api", "graphql"]:
    if cfg.get("sleep"):
        time.sleep(cfg["sleep"])
    if cfg.get("graphql_fail"):
        sys.stderr.write("network down\n")
        sys.exit(1)
    if cfg.get("graphql_raw") is not None:
        sys.stdout.write(cfg["graphql_raw"])
        sys.exit(cfg.get("graphql_rc", 0))
    q = ""
    for i, a in enumerate(args):
        if a == "-f" and i + 1 < len(args) and args[i + 1].startswith("query="):
            q = args[i + 1][6:]
    prs = cfg.get("prs", {})
    repo_out, errors = {}, []
    for m in re.finditer(r"(p\d+):pullRequest\(number:(\d+)\)", q):
        alias, num = m.group(1), m.group(2)
        if num in prs:
            repo_out[alias] = prs[num]
        else:
            repo_out[alias] = None
            errors.append({"type": "NOT_FOUND", "path": ["repository", alias], "message": f"not found {num}"})
    out = {"data": {"repository": repo_out}}
    if errors:
        out["errors"] = errors
    sys.stdout.write(json.dumps(out))
    sys.exit(1 if errors else 0)

if args[:2] == ["pr", "view"]:
    if cfg.get("sleep"):
        time.sleep(cfg["sleep"])
    if cfg.get("view_fail"):
        sys.stderr.write("gh view error\n")
        sys.exit(1)
    if "--json" in args:
        idx = args.index("--json")
        if idx + 1 < len(args) and args[idx + 1] == "baseRefName,body,number":
            if "-R" in args and len(args) == 6:  # ["pr", "view", "--json", ..., "-R", ...] -> missing positional arg like real gh!
                sys.stderr.write("argument required when using the --repo flag\n")
                sys.exit(1)
            sys.stdout.write(json.dumps(cfg.get("view_pr", {})))
            sys.exit(0)

# Passthrough marker for all real invocations
stdin_data = sys.stdin.read() if not sys.stdin.isatty() else ""
sys.stdout.write(json.dumps({"PASSTHROUGH": args, "STDIN": stdin_data}) + "\n")
sys.stderr.write("raw-stderr\n")
sys.exit(cfg.get("pass_rc", 73))
'''


class PRTestGateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="prgate-test-"))
        self.fake_dir = self.tmp / "fakebin"
        self.fake_dir.mkdir()
        self.fake_gh = self.fake_dir / "gh"
        self.fake_gh.write_text(FAKE_GH_SRC)
        self.fake_gh.chmod(0o755)
        self.state_file = self.tmp / "state.json"
        self.log_file = self.tmp / "calls.jsonl"
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.set_state({})

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def set_state(self, state):
        self.state_file.write_text(json.dumps(state))
        if self.log_file.exists():
            self.log_file.unlink()

    def calls(self):
        if not self.log_file.exists():
            return []
        return [json.loads(ln) for ln in self.log_file.read_text().splitlines() if ln.strip()]

    def make_layer(self, layer, *, include_gate=True):
        d = self.tmp / f"layer-{layer}"
        if d.exists():
            shutil.rmtree(d)
        d.mkdir()
        gate = GG_SHIM.with_name("pr_test_gate.py")
        if include_gate and gate.is_file():
            runtime_src = self.home / ".agent-fleet/runtime/current/agent-fleet/src"
            runtime_src.mkdir(parents=True, exist_ok=True)
            shutil.copy2(gate, runtime_src)
        if layer == "wt":
            shutil.copy2(WT_SHIM, d / "gh")
            path = f"{d}:{self.fake_dir}:{os.environ['PATH']}"
        elif layer == "gg":
            src = d / "github-guard.py"
            shutil.copy2(GG_SHIM, src)
            if include_gate and gate.is_file():
                shutil.copy2(gate, src.parent)
            (d / "gh").symlink_to(src)
            path = f"{d}:{self.fake_dir}:{os.environ['PATH']}"
        elif layer == "stacked":
            wt = d / "wt"
            gg = d / "gg"
            wt.mkdir(); gg.mkdir()
            shutil.copy2(WT_SHIM, wt / "gh")
            src = gg / "github-guard.py"
            shutil.copy2(GG_SHIM, src)
            if include_gate and gate.is_file():
                shutil.copy2(gate, src.parent)
            (gg / "gh").symlink_to(src)
            path = f"{gg}:{wt}:{self.fake_dir}:{os.environ['PATH']}"
            return gg / "gh", path
        return d / "gh", path

    def run_shim(self, layer, args, *, cwd=None, extra_env=None, stdin_text="", include_gate=True):
        shim, path = self.make_layer(layer, include_gate=include_gate)
        env = {
            **os.environ,
            "HOME": str(self.home),
            "PATH": path,
            "FAKE_GH_STATE": str(self.state_file),
            "FAKE_GH_LOG": str(self.log_file),
            "FLEET_GITHUB_GUARD": "1",
            "FLEET_GITHUB_WATCH_BYPASS": "0",
            "WT_SHIM_REENTER_GH": "0",
            "WT_GUARD_BYPASS": "1",
        }
        env.pop("PR_SKIP_TEST_GATE", None)
        env.pop("GH_REPO", None)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(shim), *args],
            cwd=str(cwd or self.tmp),
            env=env,
            capture_output=True,
            text=True,
            input=stdin_text,
        )

    def init_git(self, name, remote_url, branch="feat/x", merge_base=None):
        repo = self.tmp / name
        repo.mkdir()
        subprocess.run(["git", "init", "-q", "-b", branch, str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "remote", "add", "origin", remote_url], check=True)
        if merge_base:
            subprocess.run(["git", "-C", str(repo), "config", f"branch.{branch}.gh-merge-base", merge_base], check=True)
        return repo

    def test_negative_1_open_test_pr_blocks_in_all_layers(self):
        """反例①：测试 PR 还开着就开正式 PR 必须拦下（exit 64）"""
        for layer in ("wt", "gg", "stacked"):
            for base, need in (("master", "test"), ("buildin", "test-oversea")):
                with self.subTest(layer=layer, base=base):
                    self.set_state({"prs": {"2911": {"state": "OPEN", "baseRefName": need}}})
                    r = self.run_shim(layer, ["pr", "create", "-R", "next-space/fe-api", "-B", base, "-t", "x", "-b", "test #2911"])
                    self.assertEqual(r.returncode, 64, r.stderr)
                    self.assertIn(need, r.stderr)
                    self.assertIn("--draft", r.stderr)
                    self.assertIn("PR_SKIP_TEST_GATE", r.stderr)
                    self.assertFalse(any(c[:2] == ["pr", "create"] for c in self.calls()))

    def test_negative_2_github_failure_allows_with_hint(self):
        """反例②：GitHub 查不到/报错/限流时必须放行并提示"""
        for layer in ("wt", "gg", "stacked"):
            for case, state in (
                ("network_fail", {"graphql_fail": True}),
                ("rate_limit", {"graphql_raw": '{"data":{"repository":null},"errors":[{"type":"FORBIDDEN","message":"rate limit"}]}', "graphql_rc": 1}),
                ("bad_json", {"graphql_raw": "<html>502</html>", "graphql_rc": 1}),
                ("empty_err_rc1", {"graphql_raw": '{"data":{"repository":{}}}', "graphql_rc": 1}),
            ):
                with self.subTest(layer=layer, case=case):
                    self.set_state(state)
                    r = self.run_shim(layer, ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-t", "x", "-b", "see #2911"])
                    self.assertEqual(r.returncode, 73, r.stderr)
                    self.assertIn("跳过测试门禁放行", r.stderr)
                    self.assertIn("PASSTHROUGH", r.stdout)

    def test_missing_gate_file_allows_without_git_or_github_lookup(self):
        args = ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "see #2911"]
        for layer in ("wt", "gg", "stacked"):
            with self.subTest(layer=layer):
                self.set_state({})
                r = self.run_shim(layer, args, include_gate=False)
                self.assertEqual(r.returncode, 73, r.stderr)
                self.assertEqual(r.stderr, "raw-stderr\n")
                self.assertEqual(self.calls(), [args])

    def test_repo_options_before_or_between_command_words(self):
        for layer in ("wt", "gg", "stacked"):
            for args in (
                ["-R", "next-space/fe-api", "pr", "create", "-B", "master", "-b", ""],
                ["pr", "--repo=next-space/fe-api", "new", "-B", "master", "-b", ""],
            ):
                with self.subTest(layer=layer, args=args):
                    self.set_state({})
                    r = self.run_shim(layer, args)
                    self.assertEqual(r.returncode, 64, r.stderr)
                    self.assertEqual(self.calls(), [])

    def test_negative_3_unrelated_commands_unchanged_zero_extra_calls(self):
        """反例③：gh pr view / gh pr merge / gh api 等行为完全不变，不多一次网络请求"""
        cmds = [
            ["pr", "view", "2904", "-R", "next-space/fe-api"],
            ["pr", "merge", "2904", "-R", "next-space/fe-api", "--squash"],
            ["api", "repos/next-space/fe-api/pulls/2904"],
            ["pr", "checks", "2904", "-R", "next-space/fe-api"],
            ["--version"],
        ]
        for layer in ("wt", "gg", "stacked"):
            for args in cmds:
                with self.subTest(layer=layer, args=args):
                    self.set_state({})
                    r = self.run_shim(layer, args, stdin_text="payload-123\n")
                    self.assertEqual(r.returncode, 73, r.stderr)
                    self.assertEqual(r.stderr, "raw-stderr\n")
                    out = json.loads(r.stdout)
                    self.assertEqual(out["PASSTHROUGH"], args)
                    self.assertEqual(out["STDIN"], "payload-123\n")
                    # In gg layer, github-guard calls `gh auth token` before passthrough for read commands;
                    # verify NO extra graphql/pr-view calls were made by our gate!
                    gate_calls = [c for c in self.calls() if c[:2] == ["api", "graphql"] or (c[:2] == ["pr", "view"] and "--json" in c)]
                    self.assertEqual(gate_calls, [])

    def test_merged_test_pr_allows_various_reference_formats(self):
        refs = [
            ("master", "test", "已过测试 #2911"),
            ("master", "test", "测试#2911 通过"),
            ("master", "test", "见 next-space/fe-api#2911"),
            ("master", "test", "详见 https://github.com/next-space/fe-api/pull/2911/files"),
            ("master", "test", "无关 #9999999 和已合 #2911"),
            ("buildin", "test-oversea", "海外测试 https://github.com/next-space/fe-api/pull/2910"),
        ]
        for layer in ("wt", "gg"):
            for base, need, body in refs:
                with self.subTest(layer=layer, base=base, body=body):
                    self.set_state({"prs": {
                        "2911": {"state": "MERGED", "baseRefName": "test"},
                        "2910": {"state": "MERGED", "baseRefName": "test-oversea"},
                    }})
                    r = self.run_shim(layer, ["pr", "create", "-R", "next-space/fe-api", "-B", base, "-b", body])
                    self.assertEqual(r.returncode, 73, r.stderr)
                    self.assertEqual(r.stderr, "raw-stderr\n")

    def test_block_edge_cases(self):
        cases = [
            ("wrong_test_branch_master", "master", "see #2910", {"2910": {"state": "MERGED", "baseRefName": "test-oversea"}}),
            ("wrong_test_branch_buildin", "buildin", "see #2911", {"2911": {"state": "MERGED", "baseRefName": "test"}}),
            ("prod_pr_not_test", "master", "see #2847", {"2847": {"state": "MERGED", "baseRefName": "master"}}),
            ("closed_unmerged", "master", "see #2911", {"2911": {"state": "CLOSED", "baseRefName": "test"}}),
            ("only_not_found", "master", "see #9999999", {}),
            ("other_repo_ref", "master", "see next-space/fe-app-web#2911 and https://github.com/next-space/fe-app-web/pull/2911", {"2911": {"state": "MERGED", "baseRefName": "test"}}),
            ("empty_body", "master", "", {}),
            ("body_is_dash_h", "master", "-h", {}),
        ]
        for layer in ("wt", "gg"):
            for name, base, body, prs in cases:
                with self.subTest(layer=layer, case=name):
                    self.set_state({"prs": prs})
                    r = self.run_shim(layer, ["pr", "create", "-R", "next-space/fe-api", "-B", base, "-b", body])
                    self.assertEqual(r.returncode, 64, f"{name}: {r.stderr}")

    def test_draft_and_flag_variations(self):
        for layer in ("wt", "gg"):
            # Allowed drafts (0 network calls)
            for flags in (["--draft"], ["-d"], ["-df"], ["--draft=true"], ["--draft=1"]):
                with self.subTest(layer=layer, flags=flags):
                    self.set_state({"graphql_fail": True})
                    r = self.run_shim(layer, ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "", *flags])
                    self.assertEqual(r.returncode, 73, r.stderr)
                    self.assertEqual(r.stderr, "raw-stderr\n")
            # Blocked non-drafts
            for args in (
                ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "", "--draft=false"],
                ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "", "--draft", "--draft=false"],
                ["pr", "new", "-Rnext-space/fe-api", "-Bmaster", "-b", "no ref"],
                ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "--fill", "-b", "no ref"],
            ):
                with self.subTest(layer=layer, args=args):
                    self.set_state({})
                    r = self.run_shim(layer, args)
                    self.assertEqual(r.returncode, 64, r.stderr)

    def test_other_repos_and_non_prod_branches_silent_zero_network(self):
        for layer in ("wt", "gg"):
            for args in (
                ["pr", "create", "-R", "next-space/fe-api", "-B", "test", "-b", ""],
                ["pr", "create", "-R", "next-space/fe-api", "-B", "test-oversea", "-b", ""],
                ["pr", "create", "-R", "next-space/fe-api", "-B", "ai-dev", "-b", ""],
                ["pr", "create", "-R", "next-space/fe-app-web", "-B", "master", "-b", ""],
                ["pr", "create", "-R", "ghe.example.com/next-space/fe-api", "-B", "master", "-b", ""],
                ["pr", "create", "--help"],
                ["pr", "ready", "-h"],
                ["pr", "ready", "--undo", "2904", "-R", "next-space/fe-api"],
            ):
                with self.subTest(layer=layer, args=args):
                    self.set_state({"graphql_fail": True, "view_fail": True})
                    r = self.run_shim(layer, args)
                    self.assertEqual(r.returncode, 73, r.stderr)
                    self.assertEqual(r.stderr, "raw-stderr\n")

    def test_pr_ready_flows(self):
        fe_repo = self.init_git("fe-api-wt", "git@github.com:next-space/fe-api.git")
        for layer in ("wt", "gg"):
            # Ready with merged test PR -> allow
            self.set_state({
                "view_pr": {"baseRefName": "buildin", "body": "已过测试 #2910", "number": 2904},
                "prs": {"2910": {"state": "MERGED", "baseRefName": "test-oversea"}},
            })
            r = self.run_shim(layer, ["pr", "ready", "https://github.com/next-space/fe-api/pull/2904"])
            self.assertEqual(r.returncode, 73, r.stderr)
            self.assertEqual(r.stderr, "raw-stderr\n")

            # Ready without test PR (current branch, no positional arg) -> block (and no -R bug!)
            self.set_state({"view_pr": {"baseRefName": "master", "body": "self #2905", "number": 2905}})
            r = self.run_shim(layer, ["pr", "ready"], cwd=fe_repo)
            self.assertEqual(r.returncode, 64, r.stderr)

            # Ready with --undo=false -> still blocks
            self.set_state({"view_pr": {"baseRefName": "master", "body": "", "number": 2905}})
            r = self.run_shim(layer, ["pr", "ready", "--undo=false", "2905", "-R", "next-space/fe-api"])
            self.assertEqual(r.returncode, 64, r.stderr)

            # Ready targeting test branch -> silent allow
            self.set_state({"view_pr": {"baseRefName": "test", "body": "", "number": 2909}})
            r = self.run_shim(layer, ["pr", "ready", "2909", "-R", "next-space/fe-api"])
            self.assertEqual(r.returncode, 73, r.stderr)
            self.assertEqual(r.stderr, "raw-stderr\n")

            # Ready when gh pr view fails -> fail-open with hint
            self.set_state({"view_fail": True})
            r = self.run_shim(layer, ["pr", "ready", "2904", "-R", "next-space/fe-api"])
            self.assertEqual(r.returncode, 73, r.stderr)
            self.assertIn("跳过测试门禁放行", r.stderr)

    def test_git_remote_and_merge_base_detection(self):
        fe_mb = self.init_git("fe-mb", "https://github.com/next-space/fe-api.git", merge_base="master")
        other = self.init_git("other", "git@github.com:next-space/fe-app-web.git", merge_base="master")
        # In fe-api with gh-merge-base=master and no -B -> detects master and blocks!
        self.set_state({})
        r = self.run_shim("wt", ["pr", "create", "-b", "no test pr"], cwd=fe_mb)
        self.assertEqual(r.returncode, 64, r.stderr)
        # In fe-app-web -> silent allow!
        r = self.run_shim("wt", ["pr", "create", "-b", "no test pr"], cwd=other)
        self.assertEqual(r.returncode, 73, r.stderr)
        self.assertEqual(r.stderr, "raw-stderr\n")

    def test_body_file_and_fail_open_sources(self):
        bf_ok = self.tmp / "ok.md"
        bf_ok.write_text("测试 PR #2911\n")
        bf_empty = self.tmp / "empty.md"
        bf_empty.write_text("")
        self.set_state({"prs": {"2911": {"state": "MERGED", "baseRefName": "test"}}})
        r = self.run_shim("wt", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-F", str(bf_ok)])
        self.assertEqual(r.returncode, 73, r.stderr)
        self.assertEqual(r.stderr, "raw-stderr\n")

        r = self.run_shim("wt", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-F", str(bf_empty)])
        self.assertEqual(r.returncode, 64, r.stderr)

        # Body from stdin (-F -) -> fail-open with hint AND stdin intact!
        r = self.run_shim("wt", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-F", "-"], stdin_text="body-from-stdin\n")
        self.assertEqual(r.returncode, 73, r.stderr)
        self.assertIn("跳过测试门禁放行", r.stderr)
        self.assertEqual(json.loads(r.stdout)["STDIN"], "body-from-stdin\n")

        # Unreadable file, missing body (--fill / interactive / --web / --editor / --recover), unknown repo, unknown base
        for args in (
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-F", str(self.tmp / "missing.md")],
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "--fill"],
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "x", "--web"],
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "x", "-e"],
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "--recover", "f"],
            ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-t", "only title"],
            ["pr", "create", "-R", "next-space/fe-api", "-b", "no base"],
            ["pr", "create", "-B", "master", "-b", "no repo"],
        ):
            with self.subTest(args=args):
                self.set_state({})
                r = self.run_shim("wt", args)
                self.assertEqual(r.returncode, 73, r.stderr)
                self.assertIn("跳过测试门禁放行", r.stderr)

    def test_skip_env_logs_once_even_when_stacked(self):
        log_path = self.home / ".agent-fleet/logs/pr-test-gate.log"
        # Whitespace-only skip must NOT bypass
        self.set_state({})
        r = self.run_shim("wt", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", ""], extra_env={"PR_SKIP_TEST_GATE": "   "})
        self.assertEqual(r.returncode, 64, r.stderr)
        self.assertFalse(log_path.exists())

        # Real skip on stacked layers logs EXACTLY ONCE
        r = self.run_shim("stacked", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", ""], extra_env={"PR_SKIP_TEST_GATE": "紧急止损\nP0"})
        self.assertEqual(r.returncode, 73, r.stderr)
        lines = log_path.read_text().splitlines()
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("repo=next-space/fe-api", lines[0])
        self.assertIn("base=master", lines[0])
        self.assertIn("reason=紧急止损 P0", lines[0])

    def test_timeout_8s_fails_open(self):
        self.set_state({"sleep": 12})
        t0 = time.monotonic()
        r = self.run_shim("wt", ["pr", "create", "-R", "next-space/fe-api", "-B", "master", "-b", "see #2911"])
        dt = time.monotonic() - t0
        self.assertEqual(r.returncode, 73, r.stderr)
        self.assertIn("跳过测试门禁放行", r.stderr)
        self.assertGreaterEqual(dt, 7.8)
        self.assertLess(dt, 9.5)

    def test_existing_watch_guard_unbroken(self):
        for layer in ("wt", "gg"):
            r = self.run_shim(layer, ["run", "watch", "42"])
            self.assertEqual(r.returncode, 64)
            self.assertIn("gh-pr-wait", r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
