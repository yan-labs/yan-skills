import datetime as dt
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("alerts_triage", Path(__file__).with_name("alerts_triage.py"))
T = importlib.util.module_from_spec(spec)
spec.loader.exec_module(T)

NOW = dt.datetime(2026, 12, 13, 17, 0, tzinfo=dt.timezone.utc)


def body(product="buildin", env="prod", check="BIN-1006", gen="100", first="2026-12-13T16:55:00Z", diag="failures=4"):
    return ("<!-- alert-hub:abc -->\n- Product: %s\n- Environment: %s\n- Check: %s\n- Occurrences: 1\n- First seen: %s\n- Last seen: %s\n"
            "- Event sequence: %s\n- Triage generation: %s\n- Diagnosis: %s" % (product, env, check, first, first, gen, gen, diag))


class FakeHub:
    def __init__(self):
        self.issues = {}
        self.cmts = {}
        self.labels_created = set()
        self.writes = []

    def add_issue(self, n, labels=(), assignees=(), state="open", comments=(), **kw):
        self.issues[n] = {"number": n, "state": state, "title": "t", "body": body(**kw), "created_at": "2026-12-13T16:55:00Z",
                          "labels": [{"name": l} for l in labels], "assignees": [{"login": a} for a in assignees]}
        self.cmts[n] = list(comments)

    def issue(self, n):
        return json.loads(json.dumps(self.issues[n]))

    def comments(self, n):
        return list(self.cmts[n])

    def comment(self, n, text):
        self.writes.append(("comment", n, text))
        self.cmts[n].append({"user": {"login": "yan-labs"}, "body": text, "created_at": "2026-12-13T17:00:00Z"})

    def add_labels(self, n, labels):
        self.writes.append(("labels", n, list(labels)))
        have = {x["name"] for x in self.issues[n]["labels"]}
        for l in labels:
            if l not in have:
                self.issues[n]["labels"].append({"name": l})

    def remove_label(self, n, label):
        self.writes.append(("unlabel", n, label))
        self.issues[n]["labels"] = [x for x in self.issues[n]["labels"] if x["name"] != label]
        return True

    def ensure_label(self, label):
        self.labels_created.add(label)

    def labels(self, n):
        return {x["name"] for x in self.issues[n]["labels"]}


class TriageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.runs, self.reports, self.statedir = base / "runs", base / "reports", base / "state"
        self.runs.mkdir()
        self.reports.mkdir()
        T.RUNS_DIR, T.REPORTS_DIR = self.runs, self.reports
        self.hub = FakeHub()
        self.state = T.State(self.statedir)
        self.dispatched = []
        self.said = []

    def tearDown(self):
        self.tmp.cleanup()

    def write_run(self, name, status="running", auth=("review",), started="2026-12-13T16:00:00.000Z", finished=None, brief="", question="", repo=""):
        run_id = "2026-12-13T16-00-00-000Z-detach-%08x" % abs(hash(name) % (16 ** 8))
        bp = self.runs / (name + ".brief.md")
        bp.write_text(brief)
        (self.runs / (run_id + ".json")).write_text(json.dumps({
            "runId": run_id, "name": name, "status": status, "auth": list(auth), "startedAt": started, "finishedAt": finished,
            "briefPath": str(bp), "scopeObject": {"repo": repo, "question": question}}))
        return run_id

    def dispatch_fn(self, name, alert, brief, money, drill):
        run_id = self.write_run(name, brief="x")
        self.dispatched.append({"name": name, "brief": brief, "money": money, "drill": drill, "runId": run_id})
        return run_id

    def say_fn(self, run_id, msg):
        self.said.append((run_id, msg))
        return True

    def go(self, n, **kw):
        kw.setdefault("rollouts_fn", lambda product, at: None)
        return T.triage_issue(n, hub=self.hub, state=self.state, now=NOW, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), **kw)

    # parsing ---------------------------------------------------
    def test_parse_and_code_and_money(self):
        self.hub.add_issue(1, check="FU-2102/9adff8606ed73956", product="flowus")
        a = T.parse_alert(self.hub.issue(1))
        self.assertEqual(a["product"], "flowus")
        self.assertEqual(T.alert_code(a["check"]), "FU-2102")
        self.assertFalse(T.is_money(a))
        for check in ("FU-7001/legacy_renewal_failed", "ops/balance:Wokey", "cron/billing-sync"):
            self.hub.add_issue(2, check=check)
            self.assertTrue(T.is_money(T.parse_alert(self.hub.issue(2))), check)
        self.hub.add_issue(3, check="ops/balance-probe:Kie")
        self.assertFalse(T.is_money(T.parse_alert(self.hub.issue(3))))
        self.hub.add_issue(4, labels=["Money"])
        self.assertTrue(T.is_money(T.parse_alert(self.hub.issue(4))))
        self.assertIsNone(T.parse_alert({"number": 5, "body": "hello", "labels": []}))

    # happy path ------------------------------------------------
    def test_dispatches_once_and_claims(self):
        self.hub.add_issue(10)
        out = self.go(10)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 1)
        name = self.dispatched[0]["name"]
        self.assertRegex(name, r"^alert10-bin-1006-\d{4}$")
        self.assertLessEqual(len(("handling:" + name)), 50)
        self.assertEqual(self.hub.labels(10) & {"triage:claimed", "handling:" + name}, {"triage:claimed", "handling:" + name})
        self.assertTrue(any("<!-- alert-triage:taken:gen-100:t1 -->" in w[2] for w in self.hub.writes if w[0] == "comment"))
        self.assertIn("next-space/alerts#10", self.dispatched[0]["brief"])
        # same event again: no second task
        out2 = self.go(10)
        self.assertEqual(out2["kind"], "skip")
        self.assertEqual(len(self.dispatched), 1)

    def test_new_generation_after_reopen_dispatches_again_when_free(self):
        self.hub.add_issue(11, gen="100")
        self.go(11)
        run = self.state.data["dispatches"][0]
        # task finishes, labels released by reconcile
        (self.runs / (run["runId"] + ".json")).write_text(json.dumps({"runId": run["runId"], "name": run["name"], "status": "done", "startedAt": "2026-12-13T16:00:00Z", "auth": ["review"]}))
        self.hub.issues[11]["body"] = body(gen="200")
        later = NOW + dt.timedelta(hours=2)
        out = T.triage_issue(11, hub=self.hub, state=self.state, now=later, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 2)
        self.assertNotIn("handling:" + run["name"], self.hub.labels(11))

    # claim gates -----------------------------------------------
    def test_manual_handling_label_yields_with_one_comment(self):
        self.hub.add_issue(20, labels=["handling:manual-test"])
        out = self.go(20)
        self.assertEqual(out["kind"], "yield")
        self.assertEqual(self.dispatched, [])
        comments = [w for w in self.hub.writes if w[0] == "comment"]
        self.assertEqual(len(comments), 1)
        self.assertIn("handling:manual-test", comments[0][2])
        self.go(20)
        self.assertEqual(len([w for w in self.hub.writes if w[0] == "comment"]), 1)

    def test_other_claim_signals(self):
        self.hub.add_issue(21, assignees=["yan-labs"])
        self.assertEqual(self.go(21)["kind"], "yield")
        self.hub.add_issue(22, labels=["triage:claimed"])
        self.assertEqual(self.go(22)["kind"], "yield")
        # in-flight run whose brief names the alert
        self.hub.add_issue(23)
        self.write_run("fix-bin-ai", brief="先看 next-space/alerts#23 的现场")
        out = self.go(23)
        self.assertEqual(out["kind"], "yield")
        self.assertTrue(any("fix-bin-ai" in r for r in out["reasons"]))
        # a bare number elsewhere does not count
        self.hub.add_issue(24)
        self.write_run("other", brief="PR #24 和 issues/24 无关")
        self.assertEqual(self.go(24)["kind"], "dispatch")

    def test_recent_report_and_recent_human_comment(self):
        self.hub.add_issue(30)
        day = NOW.astimezone().strftime("%Y-%m-%d")
        (self.reports / day).mkdir()
        (self.reports / day / "bin-ai-1006.md").write_text("调查 alerts#30")
        out = self.go(30)
        self.assertEqual(out["kind"], "yield")
        self.hub.add_issue(31, comments=[{"user": {"login": "someone"}, "body": "我在看", "created_at": "2026-12-13T16:45:00Z"}])
        self.assertEqual(self.go(31)["kind"], "yield")
        self.hub.add_issue(32, comments=[{"user": {"login": "alert-hub-next-space[bot]"}, "body": "<!-- alert-hub-status -->", "created_at": "2026-12-13T16:59:00Z"},
                                         {"user": {"login": "someone"}, "body": "旧评论", "created_at": "2026-12-13T15:00:00Z"}])
        self.assertEqual(self.go(32)["kind"], "dispatch")


    def test_brief_carries_severity_and_the_two_layer_rule(self):
        self.hub.add_issue(80, check="BIN-1006", labels=["severity:info", "env:test"], env="test")
        self.go(80)
        brief = self.dispatched[0]["brief"]
        self.assertIn("严重度：info", brief)
        self.assertIn("告警单是完整数据层", brief)
        self.assertIn("低级别告警", brief)
        self.hub.add_issue(81, check="BIN-1007", labels=["severity:critical"])
        self.go(81)
        brief = self.dispatched[-1]["brief"]
        self.assertIn("严重度：critical", brief)
        self.assertNotIn("低级别告警（info", brief)

    def test_explicit_run_label_ignores_recent_chatter_but_not_claims(self):
        self.hub.add_issue(33, comments=[{"user": {"login": "yan-labs"}, "body": "刚评论", "created_at": "2026-12-13T16:59:00Z"}], labels=["triage:run"])
        self.assertEqual(self.go(33, event="reopened")["kind"], "yield")
        self.hub.add_issue(34, comments=[{"user": {"login": "yan-labs"}, "body": "刚评论", "created_at": "2026-12-13T16:59:00Z"}], labels=["triage:run"])
        self.assertEqual(self.go(34, event="labeled")["kind"], "dispatch")
        self.hub.add_issue(35, labels=["triage:run", "handling:someone"])
        self.assertEqual(self.go(35, event="labeled")["kind"], "yield")

    # dedupe, capacity -------------------------------------------
    def test_same_code_only_one_task_per_30_minutes(self):
        self.hub.add_issue(40, check="BIN-1006")
        self.hub.add_issue(41, check="BIN-1006")
        self.assertEqual(self.go(40)["kind"], "dispatch")
        out = self.go(41)
        self.assertEqual(out["kind"], "dedupe")
        self.assertEqual(len(self.dispatched), 1)
        later = NOW + dt.timedelta(minutes=31)
        out = T.triage_issue(41, hub=self.hub, state=self.state, now=later, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None)
        self.assertEqual(out["kind"], "dispatch")

    def test_capacity_cap_queues(self):
        for i, code in enumerate(("BIN-1006", "BIN-1007", "BIN-1008", "BIN-1009")):
            self.hub.add_issue(50 + i, check=code)
        kinds = [self.go(50 + i)["kind"] for i in range(4)]
        self.assertEqual(kinds, ["dispatch", "dispatch", "dispatch", "queued"])
        self.assertIn("triage:queued", self.hub.labels(53))

    # deploy link -----------------------------------------------
    def test_recent_deploy_run_gets_the_alert_and_no_new_task(self):
        self.hub.add_issue(60, check="BIN-1006")
        run_id = self.write_run("swap-model-bin", auth=("deploy-prod",), started="2026-12-13T16:30:00.000Z", question="Buildin 换模型发布", repo="/x/nextspace")
        roll = lambda product, at: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=50)}]
        out = self.go(60, rollouts_fn=roll)
        self.assertEqual(out["kind"], "deploy-forward")
        self.assertEqual(self.dispatched, [])
        self.assertEqual(self.said[0][0], run_id)
        self.assertIn("next-space/alerts#60", self.said[0][1])
        self.assertTrue({"triage:deploy-related", "handling:swap-model-bin"} <= self.hub.labels(60))

    def test_deploy_run_that_finished_falls_back_to_a_task_with_clues(self):
        self.hub.add_issue(61, check="BIN-1006")
        self.write_run("swap-model-bin", status="done", auth=("deploy-prod",), started="2026-12-13T16:00:00.000Z", finished="2026-12-13T16:40:00.000Z", question="Buildin 发布")
        self.say_fn = lambda run_id, msg: False
        out = self.go(61, rollouts_fn=lambda p, a: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=30)}])
        self.assertEqual(out["kind"], "dispatch")
        self.assertIn("ai（", self.dispatched[0]["brief"])

    def test_no_deploy_signal_means_normal_task(self):
        self.hub.add_issue(62, check="BIN-1006")
        # a deploy run for another product, and a long-lived parked one that started days ago
        self.write_run("kollab-deploy", auth=("deploy-prod",), started="2026-12-13T16:30:00.000Z", question="Kollab 发布")
        self.write_run("old-canary", auth=("deploy-prod",), started="2026-12-11T06:00:00.000Z", question="Buildin 睡眠空间")
        self.assertEqual(self.go(62)["kind"], "dispatch")

    def test_ruled_out_label_skips_deploy_link(self):
        self.hub.add_issue(63, check="BIN-1006", labels=["triage:deploy-ruled-out"])
        self.write_run("swap-model-bin", auth=("deploy-prod",), started="2026-12-13T16:30:00.000Z", question="Buildin 换模型发布")
        out = self.go(63, rollouts_fn=lambda p, a: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=50)}])
        self.assertEqual(out["kind"], "dispatch")



    def test_ambiguous_shared_deploy_runs_do_not_get_the_alert(self):
        self.hub.add_issue(65, check="BIN-1006")
        self.write_run("both-a", auth=("deploy-prod",), started="2026-12-13T16:30:00.000Z", question="FlowUs 与 Buildin 同时发布")
        self.write_run("both-b", auth=("deploy-prod",), started="2026-12-13T16:31:00.000Z", question="Buildin 与 FlowUs 统计接入")
        roll = lambda product, at: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=50)}]
        out = self.go(65, rollouts_fn=roll)
        self.assertEqual(out["kind"], "dispatch")
        self.assertIn("both-a", self.dispatched[0]["brief"])
        # one exclusive run among shared ones is the owner
        self.hub.add_issue(66, check="BIN-1007")
        self.write_run("only-bin", auth=("deploy-prod",), started="2026-12-13T16:20:00.000Z", question="Buildin 生产换模型")
        out = self.go(66, rollouts_fn=roll)
        self.assertEqual(out["kind"], "deploy-forward")
        self.assertEqual(out["run"], "only-bin")

    def test_run_label_releases_a_forward_and_goes_normal(self):
        self.hub.add_issue(64, check="BIN-1006")
        self.write_run("swap-model-bin", auth=("deploy-prod",), started="2026-12-13T16:30:00.000Z", question="Buildin 换模型发布")
        roll = lambda product, at: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=50)}]
        self.assertEqual(self.go(64, rollouts_fn=roll)["kind"], "deploy-forward")
        # deploy run rules itself out: swaps labels, adds triage:run
        self.hub.remove_label(64, "triage:deploy-related")
        self.hub.add_labels(64, ["triage:deploy-ruled-out", "triage:run"])
        out = self.go(64, event="labeled", rollouts_fn=roll)
        self.assertEqual(out["kind"], "dispatch")
        self.assertNotIn("triage:run", self.hub.labels(64))
        self.assertNotIn("handling:swap-model-bin", self.hub.labels(64))
        self.assertEqual(len(self.dispatched), 1)

    # failure handling ------------------------------------------
    def test_two_failed_runs_hand_over_to_owner(self):
        self.hub.add_issue(70, check="BIN-1006")
        self.go(70)
        first = self.state.data["dispatches"][0]
        (self.runs / (first["runId"] + ".json")).write_text(json.dumps({"runId": first["runId"], "name": first["name"], "status": "failed", "startedAt": "2026-12-13T16:00:00Z"}))
        later = NOW + dt.timedelta(minutes=40)
        out = T.triage_issue(70, hub=self.hub, state=self.state, now=later, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 2)
        second = self.state.data["dispatches"][-1]
        (self.runs / (second["runId"] + ".json")).write_text(json.dumps({"runId": second["runId"], "name": second["name"], "status": "failed", "startedAt": "2026-12-13T16:00:00Z"}))
        much_later = NOW + dt.timedelta(hours=3)
        out = T.triage_issue(70, hub=self.hub, state=self.state, now=much_later, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None)
        self.assertIn(T.L_OWNER, self.hub.labels(70))
        self.assertEqual(len(self.dispatched), 2)

    def test_needs_owner_label_is_left_alone(self):
        self.hub.add_issue(71, labels=["needs-owner"])
        self.assertEqual(self.go(71)["kind"], "skip")
        self.assertEqual(self.dispatched, [])

    # other gates -----------------------------------------------
    def test_recovering_and_synthetic_and_closed(self):
        self.hub.add_issue(80, labels=["status:recovering"])
        self.assertEqual(self.go(80)["kind"], "observe")
        self.assertEqual(self.go(80, event="reopened")["kind"], "dispatch")
        self.hub.add_issue(81, check="synthetic/recovery-1")
        self.assertEqual(self.go(81)["kind"], "skip")
        self.hub.add_issue(82, state="closed")
        self.assertEqual(self.go(82)["kind"], "skip")

    def test_money_and_drill_flags_reach_the_brief(self):
        self.hub.add_issue(90, check="FU-7001/legacy_renewal_failed", product="flowus")
        self.go(90)
        self.assertTrue(self.dispatched[0]["money"])
        self.assertIn("needs-owner", self.dispatched[0]["brief"])
        self.hub.add_issue(91, check="drill/alert-auto-triage", env="test", product="kollab")
        self.go(91)
        self.assertTrue(self.dispatched[1]["drill"])

    def test_dry_run_writes_nothing(self):
        self.hub.add_issue(95)
        out = self.go(95, dry_run=True)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(self.hub.writes, [])
        self.assertEqual(self.dispatched, [])

    # watcher ----------------------------------------------------
    def test_watcher_baselines_then_triggers_only_new_and_reopened(self):
        class WHub(FakeHub):
            def list_open(self, etag=None):
                return [x for x in self.issues.values() if x["state"] == "open"], "etag-1", True
        hub = WHub()
        hub.add_issue(100)
        calls = []
        triage = lambda n, ev: calls.append((n, ev)) or T.Outcome(kind="dispatch")
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        self.assertEqual(calls, [])  # first run only records a baseline
        hub.add_issue(101)
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        self.assertEqual(calls, [(101, "opened")])
        hub.issues[100]["body"] = body(gen="777")
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        self.assertEqual(calls[-1], (100, "reopened"))
        hub.issues[101]["state"] = "closed"
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        hub.issues[101]["state"] = "open"
        hub.issues[101]["body"] = body(gen="888")
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        self.assertEqual(calls[-1], (101, "reopened"))

    def test_fallback_watch_stays_out_while_the_runner_is_online(self):
        class WHub(FakeHub):
            online = True
            listed = 0

            def runner_online(self):
                return self.online

            def list_open(self, etag=None):
                self.listed += 1
                return [x for x in self.issues.values() if x["state"] == "open"], "etag-1", True
        hub = WHub()
        hub.add_issue(100)
        calls = []
        triage = lambda n, ev: calls.append((n, ev)) or T.Outcome(kind="dispatch")
        # runner online: the cycle is skipped before any GitHub issue read and nothing is triaged
        self.assertEqual(T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage, only_if_runner_offline=True), [])
        self.assertEqual((hub.listed, calls), (0, []))
        self.assertIn("fallback_skipped_at", self.state.data)
        # runner offline: the fallback baselines, then picks up a new alert
        hub.online = False
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage, only_if_runner_offline=True)
        hub.add_issue(101)
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage, only_if_runner_offline=True)
        self.assertEqual(calls, [(101, "opened")])
        # without the flag the old behaviour is unchanged even when the runner is online
        hub.online = True
        hub.add_issue(102)
        T.watch_once(hub=hub, state=self.state, now=NOW, triage=triage)
        self.assertEqual(calls[-1], (102, "opened"))

    def test_runner_online_reads_status_and_label_and_fails_open(self):
        real = T.gh_api
        try:
            payload = {"runners": [{"status": "online", "labels": [{"name": "self-hosted"}, {"name": "other"}]},
                                   {"status": "offline", "labels": [{"name": T.RUNNER_LABEL}]}]}
            T.gh_api = lambda *a, **k: payload
            self.assertFalse(T.Hub().runner_online())  # online runner lacks the label, labelled runner is offline
            payload["runners"][1]["status"] = "online"
            self.assertTrue(T.Hub().runner_online())

            def boom(*a, **k):
                raise RuntimeError("network down")
            T.gh_api = boom
            self.assertFalse(T.Hub().runner_online())  # unreadable status means offline, so the fallback keeps working
        finally:
            T.gh_api = real

    def test_dispatch_drops_the_actions_runner_tracking_marker(self):
        seen = {}

        def fake_run(args, input_text=None, timeout=60, env=None):
            seen["env"] = env
            return type("R", (), {"returncode": 0, "stdout": "run 2026-12-13T17-39-31-708Z-detach-fb092987 started", "stderr": ""})()
        real_run, real_env = T.run_cmd, dict(os.environ)
        try:
            T.run_cmd = fake_run
            os.environ["RUNNER_TRACKING_ID"] = "github_abc"
            os.environ["PATH"] = real_env.get("PATH", "")
            alert = T.parse_alert(dict(self.issue_for_dispatch()))
            run_id = T.fleet_dispatch("alert9-x", alert, "brief", False, True)
        finally:
            T.run_cmd = real_run
            os.environ.clear()
            os.environ.update(real_env)
        self.assertEqual(run_id, "2026-12-13T17-39-31-708Z-detach-fb092987")
        self.assertNotIn("RUNNER_TRACKING_ID", seen["env"])
        self.assertIn("PATH", seen["env"])

    def issue_for_dispatch(self):
        self.hub.add_issue(9, labels=["env:test"], product="kollab", env="test", check="drill/x")
        return self.hub.issues[9]


if __name__ == "__main__":
    unittest.main()
