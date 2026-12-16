import importlib.util
import json
import io
import tempfile
import contextlib
from pathlib import Path
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location("alerts",Path(__file__).with_name("alerts.py"))
alerts=importlib.util.module_from_spec(spec)
spec.loader.exec_module(alerts)

class FleetAlertsTest(unittest.TestCase):
    def test_list_open_includes_claimed(self):
        with patch.object(alerts,"gh") as gh:
            self.assertEqual(alerts.main(["list","--json"]),0)
            args=gh.call_args.args
            self.assertIn("open",args)
            self.assertIn("assignees",args[-1])
            self.assertIn("comments",args[-1])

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
        with tempfile.TemporaryDirectory(dir="/tmp/alert-hub") as directory:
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
