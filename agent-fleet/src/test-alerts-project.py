import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock

import alerts_project as project
import alerts_triage as triage

BIN = Path(__file__).resolve().parents[1] / "bin"


def issue(n=1, *labels, product="flowus", env="prod", severity="critical"):
    return dict(number=n, title="搜索失败", state="open", created_at="2026-12-13T16:55:00Z",
                user={"login": triage.HUB_BOT}, assignees=[],
                body=f"- Product: {product}\n- Environment: {env}\n- Check: search\n- Triage generation: 3",
                labels=[{"name": l} for l in (f"product:{product}", f"env:{env}", f"severity:{severity}", *labels)])


class ProjectAlerts(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.config = self.root / ".agent-fleet/project.json"
        self.config.parent.mkdir()
        self.register("flowus")
        self.state = triage.State(self.root / "state")
        stack.enter_context(patch.object(triage, "STATE_DIR", self.state.dir))
        stack.enter_context(patch.object(project.mini, "REMOTE_BIN", ""))
        self.env = {**os.environ, "HOME": str(self.root / "home"), "FLEET_MACHINE": "mini",
                    "ALERT_TRIAGE_STATE_DIR": str(self.state.dir), "FLEET_WATCH_DIR": str(self.root / "watch"),
                    "AGENT_FLEET_RUNS_DIR": str(self.root / "runs")}
        for key in ("FLEET_SLOT_RUN_ID", "FLEET_PARENT_RUN_ID", "FLEET_DETACHED_RUN_ID"):
            self.env.pop(key, None)

    def register(self, *products):
        self.config.write_text(json.dumps({"alerts": {"products": products}}))

    def command(self, *args):
        return subprocess.check_output([BIN / args[0], *args[1:]], cwd=self.root, env=self.env, text=True)

    def scan(self, issues):
        hub = Mock()
        hub.list_open.return_value = issues, None, True
        with patch.object(triage, "live_claim_runs", return_value=[]), patch.object(triage, "auto_archive_closed_runs"):
            results = triage.watch_once(hub=hub, state=self.state, triage=lambda *args: {})
        hub.comment.assert_not_called()
        return results

    def mail(self):
        return self.command("fleet", "watch", "dispatch-mail", "--owner", "main", "--once")

    def dispatch(self, name, path, owner="main", line="alpha"):
        runs = Path(self.env["AGENT_FLEET_RUNS_DIR"])
        runs.mkdir(exist_ok=True)
        brief = self.root / f"{name}.brief.md"
        brief.with_suffix(".json").write_text(json.dumps(dict(project=str(path))))
        record = dict(runId=name, name=name, detach=True, status="running", model="fixture",
                      dispatchOwner=owner, line=line, briefPath=str(brief))
        (runs / f"{name}.json").write_text(json.dumps(record))

    def wait(self, *scope, expected=0):
        home = Path(self.env["HOME"])
        home.mkdir(exist_ok=True)
        result = subprocess.run([BIN / "fleet", "wait", *scope, "--timeout", "300ms"],
                                env=self.env, cwd=home, capture_output=True, text=True, timeout=12)
        self.assertEqual(result.returncode, expected, result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(payload["event"], "timeout" if expected else "alert")
        if not expected:
            self.assertIn("项目告警：#1 flowus", result.stderr)
            self.assertIn("重挂监听：fleet wait " + " ".join(scope), result.stderr)
            self.assertEqual(len(payload["events"]), 1)
        return payload

    def test_owner_from_home(self):
        self.scan([issue(), issue(2, product="kollab")])
        self.dispatch("one", self.root)
        other = self.root / "other"
        (other / ".agent-fleet").mkdir(parents=True)
        (other / ".agent-fleet/project.json").write_text("{}")
        self.dispatch("two", other)
        self.wait("--owner", "main", "--follow")
        self.wait("--owner", "main", "--follow", expected=1)
        self.assertEqual(self.mail(), "")

    def test_probe_does_not_consume_alert(self):
        self.scan([issue()])
        self.dispatch("one", self.root)
        self.env["FLEET_WAIT_PROBE"] = "1"
        receipt = self.wait("--line", "alpha")["receipt"]
        self.assertTrue(receipt["events"][0].startswith("alert:"))
        del self.env["FLEET_WAIT_PROBE"]
        self.assertIn("告警 #1", self.mail())
        self.wait("--line", "alpha", expected=1)

    def test_line_and_worker(self):
        self.scan([issue()])
        self.dispatch("one", self.root)
        self.wait("--line", "other", expected=1)
        self.env["FLEET_PARENT_RUN_ID"] = "worker"
        self.wait("--line", "alpha", expected=1)
        del self.env["FLEET_PARENT_RUN_ID"]
        self.wait("--line", "alpha")
        self.wait("--owner", "main", "--follow", expected=1)

    def test_empty_owner_and_unregistered(self):
        self.scan([issue()])
        self.wait("--owner", "main", "--follow", expected=1)
        self.config.write_text("{}")
        self.dispatch("one", self.root)
        self.wait("--owner", "main", "--follow", expected=1)

    def test_inventory_failure_keeps_results(self):
        with patch.object(project, "inventory", side_effect=RuntimeError("fixture")), patch.object(triage, "log") as log:
            self.assertEqual(self.scan([issue()]), [(1, "opened", {})])
            log.assert_called_with("项目告警通知更新失败：fixture")

    def test_bad_registration_preserves_dispatch(self):
        self.register("typo")
        store = runpy.run_path(str(BIN.parent / "src/watch-store.py"))
        with patch.dict(os.environ, self.env):
            with contextlib.closing(store["connect"]()) as db, db:
                store["bind"](db, "one", seat="fixture")
                store["event"](db, "one", "dispatch-ask", "待回复", "ask1")
        self.assertIn("ask1", self.command("fleet", "watch", "listen", "--seat", "fixture", "--once"))

    def test_context_bad_registration(self):
        self.register("typo")
        text = self.command("fleet-go", "context")
        self.assertEqual(text.count("项目告警登记有误"), 1)
        self.assertIn("typo", text)

    def test_claim_supersedes_old_owner_label(self):
        live = [dict(name="repair", runId="run", status="running")]
        def suffix(*labels):
            return project.describe(issue(1, "handling:repair", *labels), self.state, live, triage.now_utc())["suffix"]
        self.assertNotIn("需裁定", suffix("needs-owner"))
        self.assertIn("需裁定", suffix(triage.L_PAYMENT))

    def test_unregistered_no_io(self):
        self.config.write_text("{}")
        with patch.object(triage, "Hub", side_effect=AssertionError):
            project.digest(self.root, True)
        self.assertEqual(self.command("fleet", "alerts", "digest"), "")
        self.assertNotIn("项目告警", self.command("fleet-go", "context"))

    def test_typo(self):
        self.register("flowuss")
        with self.assertRaisesRegex(ValueError, "alerts.products.*flowus"):
            project.digest(self.root, False)

    def test_monitor_repeat_scan_and_escalation(self):
        self.scan([issue(), issue(2, product="kollab")])
        self.assertEqual(json.loads(self.mail())["run"], "告警 #1")
        self.scan([issue()])
        self.assertEqual(self.mail(), "")
        self.scan([issue(1, "needs-owner")])
        self.assertIn("需裁定", self.mail())

    def test_offline_context(self):
        self.scan([issue()])
        self.scan([issue()])
        text = self.command("fleet-go", "context").splitlines()[-1]
        self.assertIn("fleet alerts digest", text)
        self.assertIn("告警 #1", text)
        self.assertLessEqual(len(text), 300)
        self.assertEqual(self.mail(), "")

    def test_silent_and_recovered(self):
        self.scan([issue(1, "status:recovering"), issue(2, env="test"), issue(3, severity="warning")])
        self.assertEqual(self.mail(), "")
        live = [dict(name="repair", runId="run", status="running")]
        self.assertFalse(project.inventory([issue(1, "handling:repair")], self.state, live, triage.now_utc()))

    def test_two_failures_and_new_repair(self):
        records = self.state.data["dispatches"]
        records.extend([dict(kind="task", issue=1, gen="3", settled=True, outcome="failed")] * 2)
        items = [issue(severity="warning")]
        self.assertTrue(project.inventory(items, self.state, [], triage.now_utc()))
        records.append(dict(kind="task", issue=1, gen="3", name="repair"))
        self.assertFalse(project.inventory(items, self.state, [], triage.now_utc()))

    def test_deployment_and_generation(self):
        self.state.data["dispatches"] = [dict(kind="forward", issue=1, gen="3", name="release", settled=True)]
        row = project.describe(issue(), self.state, [], triage.now_utc())
        self.assertIn("release", row["suffix"])
        ruled_out = project.describe(issue(1, triage.L_RULED_OUT), self.state, [], triage.now_utc())
        self.assertIn("已排除", ruled_out["suffix"])
        self.state.data["dispatches"][0]["gen"] = "2"
        self.assertNotIn("release", project.describe(issue(), self.state, [], triage.now_utc())["suffix"])

    def test_separate_projects_and_listener(self):
        self.scan([issue(severity="outage")])
        self.register("apily")
        self.assertEqual(self.mail(), "")
        self.register("flowus")
        self.assertIn("整体不可用", self.command("fleet", "watch", "listen", "--seat", "fixture", "--once"))
        self.assertEqual(self.mail(), "")

    def test_filtered_changes(self):
        issues = [issue(), issue(2, "status:recovering"), issue(3, "handling:fix"), issue(4, product="apily")]
        with patch.object(triage, "Hub") as hub, patch.object(triage, "live_claim_runs",
                return_value=[dict(name="fix", runId="r", status="running")]):
            hub.return_value.list_open.return_value = issues, None, True
            hub.return_value.timeline.return_value = []
            def changes():
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    project.digest(self.root, True)
                return out.getvalue()
            first = changes()
            for group in project.GROUPS:
                self.assertIn(group, first)
            self.assertNotIn("apily", first)
            self.assertEqual(hub.return_value.timeline.call_count, 3)
            self.assertEqual(changes(), "")
            issues.pop(0)
            self.assertIn("已移出", changes())
            self.assertEqual(changes(), "")


if __name__ == "__main__":
    unittest.main()
