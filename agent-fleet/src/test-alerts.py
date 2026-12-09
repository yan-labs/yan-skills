import importlib.util
import json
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
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"OPEN"})) as gh, patch.object(alerts,"set_project_status") as status:
            self.assertEqual(alerts.main(["claim","12","--run","fix-apily"]),0)
            status.assert_called_once_with(12,"in_progress")
            self.assertIn("负责单: fix-apily",gh.call_args.args)

    def test_close_with_merged_pr(self):
        url="https://github.com/yan-labs/api-platform/pull/123"
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"MERGED","mergedAt":"2026-12-09","url":url})) as gh, patch.object(alerts,"set_project_status") as status:
            self.assertEqual(alerts.main(["close","12","--pr",url]),0)
            status.assert_called_once_with(12,"done")
            self.assertIn("Merged PR: "+url,gh.call_args.args)

if __name__=="__main__": unittest.main()
