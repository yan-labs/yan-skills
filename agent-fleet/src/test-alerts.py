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
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"OPEN"})) as gh, patch.object(alerts,"status") as status:
            self.assertEqual(alerts.main(["claim","12","--run","fix-apily"]),0)
            status.assert_called_once_with(12,"claimed")
            self.assertIn("负责单: fix-apily",gh.call_args.args)

    def test_close_with_merged_pr(self):
        url="https://github.com/yan-labs/api-platform/pull/123"
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"MERGED","mergedAt":"2026-12-09","url":url})) as gh, patch.object(alerts,"status") as status:
            self.assertEqual(alerts.main(["close","12","--pr",url]),0)
            status.assert_called_once_with(12,"closed")
            self.assertIn("Merged PR: "+url,gh.call_args.args)

    def test_sync_lifecycle_and_retry(self):
        rows=[]
        def api(path, method="GET", data=None):
            if method=="GET": return rows
            if method=="POST":
                rows.append(dict(data,number=1,state="open",labels=[{"name":l} for l in data["labels"]]))
            else:
                rows[0].update(dict(data,labels=[{"name":l} for l in data["labels"]]))
        e=dict(product="apily",environment="test",check="ops/site",severity="warning",fingerprint="a"*64,received="time",event="firing",seq=1)
        with patch.object(alerts,"api",side_effect=api),patch.object(alerts,"ensure_label"):
            alerts.apply_event(e)
            alerts.apply_event(e)
            alerts.apply_event(dict(e,seq=2))
            self.assertIn("- Occurrences: 2",rows[0]["body"])
            alerts.apply_event(dict(e,seq=3,event="resolved"))
            self.assertEqual(rows[0]["state"],"closed")
            alerts.apply_event(dict(e,seq=4))
            self.assertEqual(rows[0]["state"],"open")
            self.assertIn("- Occurrences: 3",rows[0]["body"])
            self.assertEqual(len(rows),1)

if __name__=="__main__": unittest.main()
