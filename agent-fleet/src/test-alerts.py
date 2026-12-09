import importlib.util
import json
from pathlib import Path
import unittest
import tempfile
import sqlite3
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
            status.assert_called_once_with(12,"claimed")
            self.assertIn("负责单: fix-apily",gh.call_args.args)

    def test_close_with_merged_pr(self):
        url="https://github.com/yan-labs/api-platform/pull/123"
        with patch.object(alerts,"gh",return_value=json.dumps({"state":"MERGED","mergedAt":"2026-12-09","url":url})) as gh, patch.object(alerts,"status") as status, patch.object(alerts,"BASE",Path("/tmp/alert-hub/missing")):
            self.assertEqual(alerts.main(["close","12","--pr",url,"--evidence","health=200"]),0)
            status.assert_called_once_with(12,"closed")
            self.assertIn("Merged PR: "+url,gh.call_args.args[-1])

    def test_sync_lifecycle_and_retry(self):
        rows={}
        def api(path, method="GET", data=None):
            if method=="POST":
                return dict(data,number=1,state="open",labels=[{"name":l} for l in data["labels"]])
            self.assertEqual(method,"PATCH")
            return dict(rows[1],**dict(data,labels=[{"name":l} for l in data["labels"]]))
        e=dict(product="apily",environment="test",check="ops/site",severity="warning",fingerprint="a"*64,received="time",event="firing",seq=1)
        with tempfile.TemporaryDirectory(dir="/tmp/alert-hub") as directory, patch.object(alerts,"api",side_effect=api),patch.object(alerts,"ensure_label"):
            db=alerts.db_open(Path(directory))
            alerts.apply_event(e,db,rows)
            alerts.apply_event(e,db,rows)
            alerts.apply_event(dict(e,seq=2),db,rows)
            self.assertIn("- Occurrences: 2",rows[1]["body"])
            self.assertFalse(any(l["name"].startswith("fingerprint:") for l in rows[1]["labels"]))
            alerts.apply_event(dict(e,seq=3,event="resolved"),db,rows)
            self.assertEqual(rows[1]["state"],"closed")
            alerts.apply_event(dict(e,seq=4),db,rows)
            self.assertEqual(rows[1]["state"],"open")
            self.assertIn("- Occurrences: 3",rows[1]["body"])
            self.assertEqual(len(rows),1)
            self.assertEqual(db.execute("SELECT issue FROM mapping").fetchone()[0],1)

    def test_repair_is_scoped_to_registry_paths(self):
        with tempfile.TemporaryDirectory(dir="/tmp/alert-hub") as directory:
            base=Path(directory); repo=base/'repo'; repo.mkdir(); (repo/'.git').mkdir()
            (base/'triage').mkdir()
            (base/'triage'/'triage.result.json').write_text(json.dumps([{"issue":47,"disposition":"repair","scope":"alert-monitor","evidence":"bad=true"}]))
            issue={"number":47,"labels":[{"name":"product:apily"}]}
            registry={"apily":{"local_repo":str(repo),"auto_fix":[{"scope":"alert-monitor","paths":["deploy/alert-hub-relay.py","deploy/test-alert-hub-relay.py"]}]}}
            with patch.object(alerts,"BASE",base), patch.object(alerts,"registry",return_value=(registry,"sha")), patch.object(alerts,"launch_job") as launch, patch.object(alerts,"status"), patch.object(alerts,"gh"):
                db=alerts.db_open(base)
                self.assertTrue(alerts.registered_repair(db,issue,"triage").startswith("alerts-repair-47-"))
                args=launch.call_args.args[2]; body=launch.call_args.args[3]
                self.assertIn("仓库: "+str(repo.resolve()),body)
                self.assertEqual(args[args.index("--write")+1:args.index("--goal")],[str(repo.resolve()/x) for x in registry['apily']['auto_fix'][0]['paths']])
                self.assertIn("--worktree",args)

    def test_project_fields_only_update_differences(self):
        fields={"Status":{"id":"s","options":[{"id":"t","name":"Todo"},{"id":"p","name":"In Progress"},{"id":"d","name":"Done"}]},"Product":{"id":"p"},"Severity":{"id":"v"},"Responsible run":{"id":"r"}}
        item={"id":"i","content":{"number":47,"state":"OPEN","repository":{"nameWithOwner":alerts.REPO},"labels":{"nodes":[{"name":"product:apily"},{"name":"severity:warning"}]}},"fieldValues":{"nodes":[{"field":{"name":"Product"},"text":"apily"},{"field":{"name":"Status"},"optionId":"t"}]}}
        self.assertEqual(alerts.project_field_updates(item,fields,{47:"fix-47"}),[("s",{"singleSelectOptionId":"p"}),("v",{"text":"warning"}),("r",{"text":"fix-47"})])
        item["content"]["state"]="CLOSED"
        item["fieldValues"]["nodes"] += [{"field":{"name":"Severity"},"text":"warning"},{"field":{"name":"Responsible run"},"text":"fix-47"}]
        self.assertEqual(alerts.project_field_updates(item,fields,{47:"fix-47"}),[("s",{"singleSelectOptionId":"d"}),("r",None)])
        item["content"]["repository"]["nameWithOwner"]="other/repo"
        self.assertEqual(alerts.project_field_updates(item,fields,{}),[])

    def test_empty_dispatch_zero_models(self):
        with tempfile.TemporaryDirectory(dir="/tmp/alert-hub") as directory, patch.object(alerts.subprocess,"check_output") as spawn:
            db=alerts.db_open(Path(directory))
            alerts.dispatch_triage(db,{})
            spawn.assert_not_called()

if __name__=="__main__": unittest.main()
