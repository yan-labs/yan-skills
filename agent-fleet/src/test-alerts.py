import importlib.util
import json
import io
import tempfile
import contextlib
import datetime as dt
import os
import subprocess
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from alerts_ls import issue_row, list_rows, substantive_action, table_cells
from alerts_triage import GitHubReadDeferred, Hub, live_claim_runs
import alerts_triage

spec=importlib.util.spec_from_file_location("alerts",Path(__file__).with_name("alerts.py"))
alerts=importlib.util.module_from_spec(spec)
spec.loader.exec_module(alerts)

class FleetAlertsTest(unittest.TestCase):
    def test_expected_generation_close_preserves_claims_and_repairs_recurrence_race(self):
        def issue(gen, state, sequence=None):
            return {
                "number": 489, "state": state, "user": {"login": alerts_triage.HUB_BOT},
                "body": f"<!-- alert-hub:{'a' * 64} -->\n- Product: flowus\n- Environment: test\n"
                        f"- Check: deployment\n- Event sequence: {sequence or gen}\n- Triage generation: {gen}",
                "labels": [{"name": l} for l in ("product:flowus", "env:test", "handling:new-task")],
            }
        with tempfile.TemporaryDirectory() as directory, patch.object(alerts_triage, "STATE_DIR", Path(directory)):
            for changed in (issue(101, "open"), issue(100, "open", 101)):
                with patch.object(alerts, "api", return_value=changed) as api:
                    with self.assertRaisesRegex(ValueError, "no longer matches"):
                        alerts.close_generation(489, "100", "100", "recovered")
                    self.assertEqual(api.call_count, 1)
            with patch.object(alerts, "api", side_effect=[issue(100, "open"), None, issue(101, "closed"), None]) as api:
                with self.assertRaisesRegex(ValueError, "changed during close"):
                    alerts.close_generation(489, "100", "100", "recovered")
                self.assertEqual(api.call_args_list[1].args[2]["state"], "closed")
                self.assertEqual(api.call_args_list[-1].args[2], {"state": "open"})
            with patch.object(alerts, "api", side_effect=[issue(100, "open"), None, issue(100, "closed"), None]) as api:
                alerts.close_generation(489, "100", "100", "recovered")
                self.assertNotIn("labels", api.call_args_list[1].args[2])
                self.assertIn("Verified generation 100", api.call_args_list[-1].args[2]["body"])

    def test_ls_distinguishes_deferred_failed_and_empty_reads(self):
        cases = [
            (75, "", "fleet-github-deferred 1797620408000 upstream-limit\n", 75, "",
             "GitHub 上游限流），台北时间 2026-12-19 03:00:08.000+08:00"),
            (75, "", "unexpected guard output", 75, "", "重试时间未提供"),
            (1, "", "network error", 1, "", "无法读取 GitHub 开放告警"),
            (0, "HTTP/2 500\n\n[]", "", 1, "", "无法读取 GitHub 开放告警"),
            (0, "HTTP/2 200\n\n{}", "", 1, "", "响应格式无效"),
            (0, 'HTTP/2 200\netag: "fresh"\n\n[]', "", 0, "[]\n", ""),
        ]
        for code, stdout, stderr, exit_code, expected_out, expected_error in cases:
            with self.subTest(code=code, stdout=stdout, stderr=stderr):
                result = subprocess.CompletedProcess(["gh"], code, stdout, stderr)
                with patch.object(alerts_triage, "run_cmd", return_value=result), \
                     patch("alerts_ls.live_claim_runs", return_value=[]), \
                     contextlib.redirect_stdout(io.StringIO()) as output, \
                     contextlib.redirect_stderr(io.StringIO()) as errors:
                    self.assertEqual(alerts.main(["ls", "--json"]), exit_code)
                self.assertEqual(output.getvalue(), expected_out)
                if expected_error:
                    self.assertIn(expected_error, errors.getvalue())
                else:
                    self.assertEqual(errors.getvalue(), "")

    def test_list_open_preserves_defer_on_later_page(self):
        rows = json.dumps([{"number": n} for n in range(1, 101)])
        first = subprocess.CompletedProcess(["gh"], 0, "HTTP/2 200\n\n" + rows, "")
        deferred = subprocess.CompletedProcess(
            ["gh"], 75, "", "fleet-github-deferred 1797620408123 write-reserve\n")
        with patch.object(alerts_triage, "run_cmd", side_effect=[first, deferred]):
            with self.assertRaises(GitHubReadDeferred) as error:
                Hub().list_open()
        self.assertEqual(error.exception.returncode, 75)
        self.assertEqual(error.exception.retry_at_ms, 1797620408123)
        self.assertEqual(error.exception.reason, "write-reserve")

    def test_list_open_keeps_etag_on_304(self):
        response = subprocess.CompletedProcess(["gh"], 1, "HTTP/2 304\n\n", "gh: Not Modified")
        with patch.object(alerts_triage, "run_cmd", return_value=response):
            self.assertEqual(Hub().list_open('"old"'), ([], '"old"', False))

    def test_ls_with_recent_closed_propagates_defer_from_extra_read(self):
        first = subprocess.CompletedProcess(["gh"], 0, "HTTP/2 200\n\n[]", "")
        deferred = subprocess.CompletedProcess(
            ["gh"], 75, "", "fleet-github-deferred 1797620408000 upstream-limit\n")
        with patch.object(alerts_triage, "run_cmd", side_effect=[first, deferred]), \
             patch("alerts_ls.live_claim_runs", return_value=[]), \
             contextlib.redirect_stdout(io.StringIO()) as output, \
             contextlib.redirect_stderr(io.StringIO()) as errors:
            self.assertEqual(alerts.main(["ls", "--recent-closed", "--json"]), 75)
        self.assertEqual(output.getvalue(), "")
        self.assertIn("GitHub 上游限流", errors.getvalue())

    def test_watcher_defers_next_cycle_until_retry_time(self):
        deferred = GitHubReadDeferred("fleet-github-deferred 1797620408000 upstream-limit")
        with patch.object(alerts_triage, "watch_once", side_effect=deferred), \
             patch.object(alerts_triage.time, "time", return_value=1797620000), \
             patch.object(alerts_triage.time, "sleep", side_effect=KeyboardInterrupt) as sleep, \
             contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(alerts_triage.main(["watch", "--once"]), 75)
            with self.assertRaises(KeyboardInterrupt):
                alerts_triage.watch_loop(300)
        sleep.assert_called_once_with(408)

    def test_list_open_includes_claimed(self):
        with patch.object(alerts,"gh") as gh:
            self.assertEqual(alerts.main(["list","--json"]),0)
            args=gh.call_args.args
            self.assertIn("open",args)
            self.assertIn("assignees",args[-1])
            self.assertIn("comments",args[-1])

    def test_ls_reports_age_activity_claims_priority_and_recent_closed(self):
        now = dt.datetime(2026, 12, 17, 3, 0, tzinfo=dt.timezone.utc)
        def issue(number, *labels, state="open", created="2026-12-17T00:00:00Z", closed=None):
            return {"number": number, "title": "search sync delay", "state": state, "created_at": created,
                    "closed_at": closed, "labels": [{"name": label} for label in labels],
                    "body": "- Product: flowus\n- Environment: prod\n- Check: search-sync\n"
                            "- Occurrences: 9\n- Last seen: 2026-12-17T02:25:00Z"}

        def event(body, at, login="oncall"):
            return {"event": "commented", "body": body, "created_at": "2026-12-17T" + at + "Z",
                    "user": {"login": login}}

        open_issues = [issue(12, "severity:warning", "status:recovering", created="2026-12-17T02:25:00Z"),
                       issue(248, "severity:critical", "handling:offline"),
                       issue(13, "severity:warning", "handling:online", created="2026-12-17T02:25:00Z")]
        hub = Mock()
        hub.list_open.return_value = open_issues, None, True
        hub.list_closed_since.return_value = [
            issue(14, state="closed", closed="2026-12-17T02:50:00Z"),
            issue(15, state="closed", created="2026-12-15T00:00:00Z", closed="2026-12-17T02:50:00Z"),
        ]
        hub.timeline.side_effect = lambda number: [
            {"event": "reopened", "created_at": "2026-12-17T02:25:00Z"},
            event("现场确认：同步积压仍在增加\n此前自动分诊让开", "02:26:00"),
            event("<!-- alert-triage:skip:gen-10:claimed -->\n自动分诊让开", "02:49:00"),
            event("自动分诊未做现场复检", "02:50:00"),
            event("负责单: offline", "02:51:00"),
            event("现场确认：复检完成", "02:52:00", login="monitor[bot]"),
            event("请先现场核实同步是否恢复。", "02:53:00"),
            event("报告提到 #248", "02:59:00"),
        ] if number == 248 else []
        runs = [{"runId": "live-13", "name": "online", "status": "running"}]
        rows = list_rows(recent_closed=True, now=now, hub=hub, live_runs=runs)
        self.assertEqual([row["number"] for row in rows], [248, 12, 13, 14])
        root = rows[0]
        self.assertEqual((root["reopens"], root["repeated_triggers"], root["age_seconds"]), (1, 8, 2100))
        self.assertEqual((root["status"], root["health"], root["offline_claims"]), ("被遗忘", "正在坏", ["offline"]))
        self.assertEqual(root["last_action"], {"actor": "oncall", "at": root["opened_this_time_at"] + dt.timedelta(minutes=1),
                                                 "action": "现场复检"})
        self.assertEqual((rows[1]["health"], rows[1]["status"]), ("已恢复待关", "无人处理"))
        self.assertEqual(rows[2]["status"], "处理中")
        self.assertEqual(rows[3]["status"], "已关闭")
        with patch.object(alerts, "list_rows", return_value=rows) as read, contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(alerts.main(["ls", "--recent-closed", "--forgotten-minutes", "5", "--json"]), 0)
        read.assert_called_once_with(recent_closed=True, forgotten_minutes=5)
        self.assertEqual(json.loads(output.getvalue())[0]["number"], 248)

    def test_live_claims_verify_pid_identity_and_heartbeat(self):
        import alerts_triage
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            pid = os.getpid()
            command = subprocess.check_output(["ps", "-ww", "-o", "command=", "-p", str(pid)], text=True).strip()
            now = dt.datetime.now(dt.timezone.utc)
            record = {"detach": True, "name": "fixture", "status": "running", "startedAt": now.isoformat(),
                      "heartbeatAt": now.isoformat(), "pid": pid, "command": command}
            for name, changes in {
                "live": {}, "reused-pid": {"command": "unrelated command"},
                "expired": {"heartbeatAt": (now - dt.timedelta(minutes=2)).isoformat()},
                "finished": {"status": "done"},
            }.items():
                (base / (name + ".json")).write_text(json.dumps({**record, **changes, "runId": name}))
            with patch.object(alerts_triage, "RUNS_DIR", base):
                self.assertEqual([run["runId"] for run in live_claim_runs()], ["live"])

    def test_ls_shows_online_owners_waiting_or_queued_without_labels(self):
        now = dt.datetime(2026, 12, 17, 3, 0, tzinfo=dt.timezone.utc)
        issue = {"number": 248, "state": "open", "title": "search sync delay", "created_at": now.isoformat()}
        for status, display in [("parked", "在线等待"), ("waiting", "在线等待"), ("queued", "在线排队")]:
            with self.subTest(status=status):
                run = {"runId": "live-248", "name": "sync-fix", "status": status,
                       "scopeObject": {"question": "修复 next-space/alerts#248"}}
                row = issue_row(issue, [], [run], now, None)
                self.assertEqual(row["status"], "处理中")
                self.assertIn(f"sync-fix（{display}）", table_cells(row))

    def test_substantive_action_recognizes_completed_alert_handling(self):
        cases = {
            "现场只读核实确认非真实故障。": "现场复检",
            "已现场回读确认排除规则生效。": "现场复检",
            "已实测恢复，连续三个采样正常。": "现场复检",
            "已修复并核实（证书已续）。": "修复完成",
            "已由值班人员核查，确认非本单变更引起。": "部署排因",
            "未做现场复检。": None,
            "尚未现场只读核实。": None,
            "请先现场核实。": None,
            "建议再现场回读。": None,
            "自动分诊让开。": None,
            "负责单: sync-fix": None,
            "报告提到 #248。": None,
            "待修复。": None,
            "检查是否已修复。": None,
        }
        for body, expected in cases.items():
            with self.subTest(body=body):
                activity = substantive_action({"event": "commented", "body": body,
                                               "user": {"login": "oncall"}, "created_at": "2026-12-17T02:45:00Z"})
                self.assertEqual(activity and activity["action"], expected)

    def test_claim(self):
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"OPEN"})) as gh, patch.object(alerts,"status") as status, patch.object(alerts,"BASE",Path("/tmp/alert-hub/missing")):
            self.assertEqual(alerts.main(["claim","12","--run","fix-apily"]),0)
            status.assert_called_once_with(12,"investigating")
            self.assertIn("负责单: fix-apily",gh.call_args.args)
            self.assertIn("handling:fix-apily",[x for c in gh.call_args_list for x in c.args])

    def test_close_with_merged_pr(self):
        url="https://github.com/yan-labs/api-platform/pull/123"
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"MERGED","mergedAt":"2026-12-09","url":url})) as gh, patch.object(alerts,"status") as status, patch.object(alerts,"release_claims") as release, patch.object(alerts,"BASE",Path("/tmp/alert-hub/missing")):
            self.assertEqual(alerts.main(["close","12","--pr",url,"--evidence","health=200"]),0)
            release.assert_called_once_with(12)
            status.assert_called_once_with(12,"closed")
            self.assertIn("Merged PR: "+url,gh.call_args.args[-1])

    def test_fixed_requires_merged_pr(self):
        url="https://github.com/yan-labs/api-platform/pull/123"
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"MERGED","mergedAt":"2026-12-09","url":url})) as gh, patch.object(alerts,"status") as status, patch.object(alerts,"api",return_value={"state":"open"}):
            self.assertEqual(alerts.main(["fixed","12","--pr",url]),0)
            status.assert_called_once_with(12,"fixed-awaiting-verification")
            self.assertIn("awaiting live verification",gh.call_args.args[-1])

    def test_unmerged_pr_refused(self):
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"OPEN","mergedAt":None})) as gh, patch.object(alerts,"status") as status:
            self.assertEqual(alerts.main(["fixed","12","--pr","https://github.com/a/b/pull/1"]),1)
            status.assert_not_called()

    def test_reopen_requires_evidence(self):
        with patch.object(alerts,"gh") as gh, patch.object(alerts,"status") as status, patch.object(alerts,"api",return_value={"state":"closed"}):
            self.assertEqual(alerts.main(["reopen","12","--evidence","status=503"]),0)
            status.assert_called_once_with(12,"pending")
            self.assertIn("Reopened: status=503",gh.call_args.args[-1])

    def test_release_claims_drops_handling_claimed_and_pr_open(self):
        issue = {"labels": [{"name": "product:apily"}, {"name": "handling:alert393-x"}, {"name": "triage:claimed"}, {"name": "triage:pr-open"}, {"name": "env:prod"}]}
        with patch.object(alerts, "api", side_effect=[issue, None]) as api_mock:
            alerts.release_claims(393)
            self.assertEqual(api_mock.call_count, 2)
            self.assertEqual(api_mock.call_args_list[1].args, (alerts.API + "/issues/393", "PATCH", {"labels": ["product:apily", "env:prod"]}))

    def test_onboard_uses_and_documents_client_ua(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            base=Path(directory)
            (base/"sync.json").write_text(json.dumps({"url":"https://hub.example"}))
            path=base/"apily.json"
            path.write_text(json.dumps({"url":"https://hub.example","token":"synthetic-test-key"}))
            path.chmod(0o600)
            mock_result=SimpleNamespace(returncode=0)
            with patch.object(alerts,"BASE",base), patch.object(alerts,"registry",return_value=({"apily":{"repo":"example/product"}},"sha")), patch.object(alerts.subprocess,"run",return_value=mock_result), patch.object(alerts.urllib.request,"build_opener") as opener, contextlib.redirect_stdout(io.StringIO()) as output:
                opener.return_value.open.return_value=io.BytesIO(b'{"accepted":true}')
                self.assertEqual(alerts.main(["onboard","apily"]),0)
                req=opener.return_value.open.call_args.args[0]
                self.assertEqual(req.get_header("User-agent"),"alert-hub-client/1")
                self.assertIn("User-Agent: alert-hub-client/1",output.getvalue())
                self.assertNotIn("synthetic-test-key",output.getvalue())

if __name__=="__main__": unittest.main()
