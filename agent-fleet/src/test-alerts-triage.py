from contextlib import ExitStack
import datetime as dt
import importlib.util
import json
import os
import runpy
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from deploy_registration import registered_merge_branch

spec = importlib.util.spec_from_file_location("alerts_triage", Path(__file__).with_name("alerts_triage.py"))
T = importlib.util.module_from_spec(spec)
spec.loader.exec_module(T)

NOW = dt.datetime(2026, 12, 13, 17, 0, tzinfo=dt.timezone.utc)


def body(product="buildin", env="prod", check="BIN-1006", gen="100", first="2026-12-13T16:55:00Z", diag="failures=4", occurrences="1", last=None):
    return ("<!-- alert-hub:" + "a" * 64 + " -->\n- Product: %s\n- Environment: %s\n- Check: %s\n- Occurrences: %s\n- First seen: %s\n- Last seen: %s\n"
            "- Event sequence: %s\n- Triage generation: %s\n- Diagnosis: %s" % (product, env, check, occurrences, first, last or first, gen, gen, diag))


class FakeHub:
    def __init__(self):
        self.issues = {}
        self.cmts = {}
        self.timelines = {}
        self.pulls = {}
        self.labels_created = set()
        self.writes = []

    def add_issue(self, n, labels=(), assignees=(), state="open", comments=(), timeline=(), **kw):
        labels = sorted(set(labels) | {"product:" + kw.get("product", "buildin"), "env:" + kw.get("env", "prod")})
        self.issues[n] = {"number": n, "user": {"login": T.HUB_BOT}, "state": state, "title": "t", "body": body(**kw), "created_at": "2026-12-13T16:55:00Z",
                          "labels": [{"name": l} for l in labels], "assignees": [{"login": a} for a in assignees]}
        self.cmts[n] = list(comments)
        self.timelines[n] = list(timeline)

    def set_pr(self, owner, repo, num, state="open", merged=False, error=None):
        self.pulls[(owner.lower(), repo.lower(), int(num))] = (
            error if error is not None else {"state": state, "merged": merged, "merged_at": "2026-12-13T16:00:00Z" if merged else None}
        )

    def issue(self, n):
        return json.loads(json.dumps(self.issues[n]))

    def list_open(self, etag=None):
        return [self.issue(n) for n in self.issues if self.issues[n]["state"] == "open"], "etag-1", True

    def comments(self, n):
        return list(self.cmts[n])

    def timeline(self, n):
        ev = self.timelines.get(n, [])
        if isinstance(ev, Exception):
            raise ev
        return list(ev)

    def pull(self, owner, repo, pr_num):
        key = (owner.lower(), repo.lower(), int(pr_num))
        if key not in self.pulls:
            raise RuntimeError("gh api GET repos/%s/%s/pulls/%s failed: HTTP 404 Not Found" % (owner, repo, pr_num))
        val = self.pulls[key]
        if isinstance(val, Exception):
            raise val
        return dict(val)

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
        patches = ExitStack()
        self.addCleanup(patches.close)
        patches.enter_context(patch.object(T, "RUNS_DIR", self.runs))
        patches.enter_context(patch.dict(os.environ, {"ALERT_TRIAGE_REPORTS_DIR": str(self.reports)}))
        patches.enter_context(patch.object(T, "live_claim_runs", side_effect=lambda: [
            run for run in T.read_runs() if run["status"] in {"running", "parked", "queued", "waiting"}
        ]))
        self.projects = {}
        for product, (_, targets) in T.DEPLOY_PROJECTS.items():
            project = base / product
            (project / ".agent-fleet").mkdir(parents=True)
            (project / ".agent-fleet/project.json").write_text(json.dumps({
                "deployTargets": {target: {"tier": env} for env, target in targets.items()}
            }))
            self.projects[product] = (project, targets)
        patches.enter_context(patch.object(T, "DEPLOY_PROJECTS", self.projects))
        patches.enter_context(patch.object(T, "production_deploy_config", side_effect=lambda project:
            json.loads((project / ".agent-fleet/project.json").read_text())))

        self.hub = FakeHub()
        self.state = T.State(self.statedir)
        self.state.data["production_enabled"] = True
        self.state.save()
        self.dispatched = []
        self.said = []

    def tearDown(self):
        self.tmp.cleanup()

    def write_run(self, name, status="running", auth=("review",), started="2026-12-13T16:00:00.000Z", finished=None, brief="", question="", repo="", external_wait=None, run_id=None):
        run_id = run_id or ("2026-12-13T16-00-00-000Z-detach-%08x" % abs(hash((name, started, status)) % (16 ** 8)))
        bp = self.runs / (run_id + ".brief.md")
        bp.write_text(brief)
        rec = {
            "runId": run_id, "name": name, "status": status, "auth": list(auth), "startedAt": started, "finishedAt": finished,
            "briefPath": str(bp), "scopeObject": {"repo": repo, "question": question},
        }
        if external_wait is not None:
            rec["externalWait"] = external_wait
        (self.runs / (run_id + ".json")).write_text(json.dumps(rec))
        return run_id

    def write_job(self, job_id, parent_run_id, started, finished, command, log_text="", status="done", exit_code=0):
        lp = self.runs / (job_id + ".job.log")
        lp.write_text(log_text)
        (self.runs / (job_id + ".job.json")).write_text(json.dumps({
            "status": status, "parentRunId": parent_run_id, "startedAt": started, "finishedAt": finished,
            "command": command, "logPath": str(lp), "exitCode": exit_code,
        }))
        return job_id

    def dispatch_fn(self, name, alert, brief, money, drill, repair_round):
        run_id = self.write_run(name, brief="x")
        self.dispatched.append({"name": name, "brief": brief, "money": money, "drill": drill, "runId": run_id, "repair_round": repair_round})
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
        self.assertRegex(name, r"^alert10-bin-1006-g100-t1$")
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
    def test_live_handling_label_yields_with_one_comment(self):
        self.hub.add_issue(20, labels=["handling:manual-test"])
        self.write_run("manual-test")
        self.assertEqual(self.go(20)["kind"], "yield")
        self.assertEqual(self.dispatched, [])
        self.go(20)
        comments = [w[2] for w in self.hub.writes if w[0] == "comment"]
        self.assertEqual(len(comments), 1)
        self.assertIn("handling:manual-test", comments[0])

    def test_only_explicit_live_target_or_verified_label_yields(self):
        self.hub.add_issue(21, assignees=["yan-labs"], labels=["triage:claimed", "handling:dead-owner"])
        self.write_run("dead-owner", status="stopped")
        self.assertEqual(self.go(21)["kind"], "dispatch")
        self.hub.add_issue(23, check="BIN-1007")
        self.write_run("fix-bin-ai", brief="## 目标\n修复 next-space/alerts#23\n## 需求分析\n提到 next-space/alerts#24")
        self.assertEqual(self.go(23)["kind"], "yield")
        self.hub.add_issue(24, check="BIN-1008")
        self.write_run("other", brief="PR #24 和 issues/24 无关")
        self.write_run("old-brief", brief="## 目标\n修复 next-space/alerts#24", status="stopped")
        self.assertEqual(self.go(24)["kind"], "dispatch")

    def test_recent_report_and_unverified_comment_do_not_block_248(self):
        day = NOW.astimezone().strftime("%Y-%m-%d")
        (self.reports / day).mkdir()
        (self.reports / day / "main-runs-closure.md").write_text("提到 next-space/alerts#248")
        self.hub.add_issue(248, labels=["severity:critical"], product="flowus", check="queue-guard/search_poll_lag", comments=[
            {"user": {"login": "someone"}, "body": "我在看", "created_at": "2026-12-13T16:45:00Z"},
            {"user": {"login": "alert-hub-next-space[bot]"}, "body": "自动分诊未做现场复检", "created_at": "2026-12-13T16:59:00Z"},
        ])
        self.assertEqual(self.go(248)["kind"], "dispatch")

    def test_live_waiting_and_queued_alert_targets_prevent_duplicate_dispatch(self):
        for number, status in [(31, "parked"), (32, "queued"), (33, "waiting")]:
            with self.subTest(status=status):
                self.hub.add_issue(number)
                self.write_run(f"search-fix-{number}", status=status, question=f"排查 next-space/alerts#{number}")
                result = self.go(number)
                self.assertEqual(result["kind"], "yield")
                self.assertIn(f"Fleet {status}", result["reasons"][0])
        self.hub.add_issue(34)
        self.write_run("alert34-sync-0120", status="parked")
        self.assertEqual(self.go(34)["kind"], "yield")
        self.assertEqual(self.dispatched, [])

    def test_claim_snapshot_is_refreshed_after_label_write(self):
        self.hub.add_issue(30, labels=["handling:connected-during-write"])
        run = {"runId": "new-owner", "name": "connected-during-write", "status": "running"}
        with patch.object(T, "live_claim_runs", side_effect=[[], [run]]):
            self.assertEqual(self.go(30)["kind"], "yield")
        self.assertEqual(self.dispatched, [])
        self.assertEqual(self.hub.labels(30), {"handling:connected-during-write", "product:buildin", "env:prod"})

    def test_brief_carries_severity_and_the_two_layer_rule(self):
        self.hub.add_issue(80, check="BIN-1006", labels=["severity:info", "env:test"], env="test")
        self.go(80)
        brief = self.dispatched[0]["brief"]
        self.assertIn("严重度：info", brief)
        self.assertIn("告警单是完整数据层", brief)
        self.assertIn("需要修复就在独立 worktree 改动", brief)
        self.hub.add_issue(81, check="BIN-1007", labels=["severity:critical"])
        self.go(81)
        brief = self.dispatched[-1]["brief"]
        self.assertIn("严重度：critical", brief)

    def test_manual_retry_still_respects_live_claims(self):
        self.hub.add_issue(35, labels=["handling:someone", "triage:run"])
        self.write_run("someone")
        self.assertEqual(self.go(35, event="labeled")["kind"], "yield")
        self.assertNotIn("triage:run", self.hub.labels(35))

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
        out_dry = self.go(61, dry_run=True, rollouts_fn=lambda p, a: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=30)}])
        self.assertEqual(out_dry["kind"], "dispatch")
        out = self.go(61, rollouts_fn=lambda p, a: [{"deployment": "ai", "at": NOW - dt.timedelta(minutes=30)}])
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(self.said, [])  # do not drop deferred mail on an already-finished run
        self.assertIn("ai（", self.dispatched[0]["brief"])

    def test_product_detection_ignores_shared_fu_path_and_respects_repo_bounds(self):
        # Buildin run in /Users/yan/PROJECT/fu/nextspace must NOT be tagged as flowus because of /fu/ in the path.
        rid_bin = self.write_run(
            "rel-bin-ai-1006", status="done", auth=("deploy-prod",),
            started="2026-12-13T15:22:00.000Z", finished="2026-12-13T16:33:00.000Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            question="Buildin 积分用完时提示充值",
            brief="## 授权与边界\n部署目标: Buildin qa：积分不足错标修复 qa#194/#195\n## 目标\nBuildin 积分修复\n## 正文\n仓库 /Users/yan/PROJECT/fu/nextspace。\n",
        )
        self.assertEqual(T.detect_product(T.read_run(rid_bin)), {"buildin"})

        # yan-skills tooling run mentioning FlowUs fe-api in its brief must NOT match flowus product deploys.
        rid_tool = self.write_run(
            "triage-deploy-link", status="running", auth=("deploy-test",),
            started="2026-12-13T16:50:00.000Z", repo="/Users/yan/PROJECT/kcsx/macmini/yan-skills",
            question="告警自动分诊识别 FlowUs fe-api 部署",
            brief="## 目标\n告警自动分诊识别 FlowUs fe-api 部署\n",
        )
        self.assertEqual(T.detect_product(T.read_run(rid_tool)), set())

        # nextspace run targeting FlowUs with Apily token injection must stay flowus only.
        rid_fu = self.write_run(
            "fu-apily-ramp2", status="running", auth=("deploy-prod",),
            started="2026-12-13T16:30:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            brief="## 授权与边界\n部署目标: FlowUs rag-api、ai 的 Apily 令牌注入\n## 目标\n放量\n",
        )
        self.assertEqual(T.detect_product(T.read_run(rid_fu)), {"flowus"})

    def test_k8s_rollouts_uses_flowus_online_namespace_and_filters_zero_replicas(self):
        self.assertEqual(T.KUBE_TARGETS[("flowus", "prod")], ("fu.yaml", ("online",)))
        self.assertEqual(T.KUBE_TARGETS[("buildin", "prod")], ("bin.yaml", ("buildin", "online")))
        at = dt.datetime(2026, 12, 13, 19, 0, 16, tzinfo=dt.timezone.utc)
        seen_cmds = []
        payload = {"items": [
            {"metadata": {"name": "fe-api-5fc5", "creationTimestamp": "2026-12-13T18:24:45Z",
                          "ownerReferences": [{"kind": "Deployment", "name": "fe-api"}]},
             "spec": {"replicas": 16, "template": {"spec": {"containers": [{"name": "fe-api", "image": "reg/online/fe-api@sha256:" + "a" * 64}]}}},
             "status": {"replicas": 16, "readyReplicas": 16}},
            {"metadata": {"name": "search-indexer-6b79", "creationTimestamp": "2026-12-13T18:24:46Z",
                          "ownerReferences": [{"kind": "Deployment", "name": "search-indexer"}]},
             "spec": {"replicas": 0, "template": {"spec": {"containers": [{"name": "search-indexer", "image": "reg/online/fe-api@sha256:" + "a" * 64}]}}},
             "status": {"replicas": 0, "readyReplicas": 0}},
            {"metadata": {"name": "fe-api-old", "creationTimestamp": "2026-12-13T14:23:48Z",
                          "ownerReferences": [{"kind": "Deployment", "name": "fe-api"}]},
             "spec": {"replicas": 0, "template": {"spec": {"containers": [{"name": "fe-api", "image": "reg/online/fe-api@sha256:" + "b" * 64}]}}},
             "status": {"replicas": 0, "readyReplicas": 0}},
        ]}
        fake_home = Path(self.tmp.name) / "home"
        (fake_home / ".agent-fleet/kube").mkdir(parents=True)
        (fake_home / ".agent-fleet/kube/fu.yaml").write_text("kubeconfig")
        real_home, real_cmd = T.HOME, T.run_cmd
        try:
            T.HOME = fake_home
            def fake_run(args, input_text=None, timeout=60, env=None):
                seen_cmds.append(args)
                return type("R", (), {"returncode": 0, "stdout": json.dumps(payload), "stderr": ""})()
            T.run_cmd = fake_run
            rows = T.k8s_rollouts("flowus", at, env="prod")
        finally:
            T.HOME, T.run_cmd = real_home, real_cmd
        self.assertEqual(len(seen_cmds), 1)
        self.assertIn("online", seen_cmds[0])
        self.assertEqual([r["deployment"] for r in rows], ["fe-api"])
        self.assertEqual(rows[0]["digests"], ["sha256:" + "a" * 64])

    def test_issue_248_and_325_real_scenario_forward_to_parked_fu_search_tail(self):
        # Exact reconstruction of the 2026-12-14 03:00 CST incident:
        # - fu-search-tail started 83m earlier, ran prod deploy job at 02:24-02:26, then parked on at:...
        # - prior failed attempt of fu-search-tail ended at 01:31
        # - fu-alipay-timeout (java-biz-space) is running/parked from 5h earlier
        # - sleep-canary (fe-api) is parked from 36h earlier
        # - rel-bin-ai-1006 (Buildin qa, path /Users/yan/PROJECT/fu/nextspace) finished 27m earlier
        at_248 = dt.datetime(2026, 12, 13, 19, 0, 16, tzinfo=dt.timezone.utc)
        at_325 = dt.datetime(2026, 12, 13, 19, 5, 15, tzinfo=dt.timezone.utc)
        digest = "sha256:" + "7f9e733f" * 8
        rid_tail = self.write_run(
            "fu-search-tail", status="running", auth=("deploy-prod",),
            started="2026-12-13T17:37:33.505Z",
            repo="/Users/yan/.agent-fleet/worktrees/nextspace/fu-search-tail",
            question="FlowUs 搜索长尾超 2 秒与 503 清零",
            external_wait={"waiting": True, "reason": "park:at"},
            brief="## 授权与边界\n部署目标: FlowUs fe-api 搜索（test、预发、生产，团队流水线）\n## 目标\nFlowUs 搜索长尾超 2 秒与 503 清零\n",
        )
        self.write_run(
            "fu-search-tail", status="failed", auth=("deploy-prod",),
            started="2026-12-13T10:07:40.000Z", finished="2026-12-13T17:31:50.000Z",
            repo="/Users/yan/.agent-fleet/worktrees/nextspace/fu-search-tail",
            question="FlowUs 搜索长尾超 2 秒与 503 清零",
            brief="## 授权与边界\n部署目标: FlowUs fe-api 搜索\n## 目标\nFlowUs 搜索长尾\n",
        )
        self.write_run(
            "fu-alipay-timeout", status="running", auth=("deploy-prod",),
            started="2026-12-13T13:52:35.924Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            question="老支付宝续费待付单不再每晚报失败",
            external_wait={"waiting": True, "reason": "park:at"},
            brief="## 授权与边界\n部署目标: FlowUs java-biz-space：支付宝周期扣款加超时关闭\n## 目标\n老支付宝续费待付单不再每晚报失败\n",
        )
        self.write_run(
            "sleep-canary", status="running", auth=("deploy-prod",),
            started="2026-12-12T06:07:16.931Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            question="睡眠空间 100 个试点安全删行",
            external_wait={"waiting": True, "reason": "park:at"},
            brief="## 授权与边界\n部署目标: FlowUs fe-api 生产 #1760/#1761；100 个纯模板睡眠空间删行\n## 目标\n睡眠空间删行\n",
        )
        self.write_run(
            "rel-bin-ai-1006", status="done", auth=("deploy-prod",),
            started="2026-12-13T17:22:49.254Z", finished="2026-12-13T18:33:17.971Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            question="Buildin 积分用完时提示充值",
            brief="## 授权与边界\n部署目标: Buildin qa：积分不足错标修复 qa#194/#195\n## 目标\nBuildin 积分修复\n## 正文\n仓库 /Users/yan/PROJECT/fu/nextspace。\n",
        )
        self.write_job(
            "job-9555078e", rid_tail,
            started="2026-12-13T18:24:09.245Z", finished="2026-12-13T18:26:32.617Z",
            command="bash /tmp/fu-search-tail/prod3.sh",
            log_text='{"image": "reg/online/fe-api@' + digest + '", "workloads": ["fe-api", "fe-api-byok-internal"]}\n'
                     'kubectl rollout status deployment/fe-api -n online\ndeployment "fe-api" successfully rolled out\n',
        )
        rollouts = [
            {"deployment": "fe-api", "namespace": "online", "at": dt.datetime(2026, 12, 13, 18, 24, 45, tzinfo=dt.timezone.utc), "digests": [digest]},
            {"deployment": "fe-api-byok-internal", "namespace": "online", "at": dt.datetime(2026, 12, 13, 18, 24, 45, tzinfo=dt.timezone.utc), "digests": [digest]},
        ]

        # #248 queue-guard/search_poll_lag -> forward to fu-search-tail
        self.hub.add_issue(248, product="flowus", env="prod", check="queue-guard/search_poll_lag", gen="1185",
                           first="2026-12-13T19:00:16Z", diag="age_sec=743; lag=743; threshold=480")
        out248 = T.triage_issue(248, event="reopened", hub=self.hub, state=self.state, now=at_248 + dt.timedelta(seconds=20),
                                runs=T.read_runs(), rollouts_fn=lambda p, a: rollouts,
                                dispatch_fn=self.dispatch_fn, say_fn=self.say_fn)
        self.assertEqual(out248["kind"], "deploy-forward")
        self.assertEqual(out248["run"], "fu-search-tail")
        self.assertEqual(out248["runId"], rid_tail)
        self.assertEqual(self.dispatched, [])
        self.assertEqual(self.said[0][0], rid_tail)
        self.assertIn("匹配服务：fe-api", self.said[0][1])
        self.assertTrue({"triage:deploy-related", "handling:fu-search-tail"} <= self.hub.labels(248))

        # #325 queue-guard/rocketmq_consumer_lag -> also forward to fu-search-tail
        self.hub.add_issue(325, product="flowus", env="prod", check="queue-guard/rocketmq_consumer_lag", gen="1186",
                           first="2026-12-13T19:05:15Z", diag="lag=3738; threshold_warn=500; threshold_crit=2000")
        out325 = T.triage_issue(325, event="reopened", hub=self.hub, state=self.state, now=at_325 + dt.timedelta(seconds=19),
                                runs=T.read_runs(), rollouts_fn=lambda p, a: rollouts,
                                dispatch_fn=self.dispatch_fn, say_fn=self.say_fn)
        self.assertEqual(out325["kind"], "deploy-forward")
        self.assertEqual(out325["run"], "fu-search-tail")
        self.assertEqual(self.dispatched, [])

        # Also works without local deploy jobs (pure K8s rollout + 部署目标 service match)
        owner_nojob, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(248)), T.read_runs(), rollouts, at_248, jobs={})
        self.assertIsNotNone(owner_nojob)
        self.assertEqual(owner_nojob["run"]["name"], "fu-search-tail")

        # Unrelated services/infra alerts at the same timestamp must NOT forward to fu-search-tail
        for idx, (check, diag) in enumerate([
            ("FU-7001/legacy_renewal_failed", "failed=1"),
            ("queue-guard/ai_agent_failures", "failures=4"),
            ("FU-2001", "disk=92%"),
            ("FU-2102/9adff8606ed73956", "route=/xxl/java-space-job-executor/4; failures=1"),
            ("queue-guard/pod_crash_or_not_ready", "online/java-biz-space-server-7c9bb8d964-abcde OOMKilled"),
        ], start=260):
            self.hub.add_issue(idx, product="flowus", env="prod", check=check, first="2026-12-13T19:00:16Z", diag=diag)
            o, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(idx)), T.read_runs(), rollouts, at_248)
            self.assertIsNone(o, f"{check} ({diag}) should not link to fe-api deploy")

        # Pod crash specifically naming fe-api pod DOES link to fu-search-tail
        self.hub.add_issue(270, product="flowus", env="prod", check="queue-guard/pod_crash_or_not_ready",
                           first="2026-12-13T19:00:16Z", diag="online/fe-api-5fc5d69d55-5ttx4 CrashLoopBackOff")
        o_pod, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(270)), T.read_runs(), rollouts, at_248)
        self.assertEqual(o_pod["run"]["name"], "fu-search-tail")

    def test_long_running_deploy_with_recent_job_links_while_staging_job_does_not(self):
        at = dt.datetime(2026, 12, 13, 19, 0, 0, tzinfo=dt.timezone.utc)
        digest = "sha256:" + "c" * 64
        # Run started 10 hours ago (>6h), still parked, ran a prod deploy job 20m ago -> must link
        rid_long = self.write_run(
            "fu-long-release", status="running", auth=("deploy-prod",),
            started="2026-12-13T09:00:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            external_wait={"waiting": True, "reason": "park:at"},
            brief="## 授权与边界\n部署目标: FlowUs fe-api 生产\n## 目标\n长周期分批发布\n",
        )
        self.write_job(
            "job-staging-only", rid_long,
            started="2026-12-13T18:30:00.000Z", finished="2026-12-13T18:35:00.000Z",
            command="bash /tmp/staging.sh",
            log_text='kubectl rollout status deployment/fe-api -n staging\ndeployment "fe-api" successfully rolled out\n',
        )
        self.hub.add_issue(280, product="flowus", env="prod", check="queue-guard/search_poll_lag", first="2026-12-13T19:00:00Z")
        roll = [{"deployment": "fe-api", "namespace": "online", "at": at - dt.timedelta(minutes=20), "digests": [digest]}]
        # Staging job alone does not admit a >6h run for a prod alert
        o_stg, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(280)), T.read_runs(), roll, at)
        self.assertIsNone(o_stg)
        # Adding the prod deploy job admits and links it via exact digest match
        self.write_job(
            "job-prod-real", rid_long,
            started="2026-12-13T18:39:00.000Z", finished="2026-12-13T18:41:00.000Z",
            command="bash /tmp/prod.sh",
            log_text='{"image": "reg/online/fe-api@' + digest + '", "workloads": ["fe-api"]}\nkubectl rollout status deployment/fe-api -n online\n',
        )
        o_prod, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(280)), T.read_runs(), roll, at)
        self.assertIsNotNone(o_prod)
        self.assertEqual(o_prod["run"]["name"], "fu-long-release")
        self.assertTrue(o_prod["digest_match"])

    def test_guard_action_and_infra_alert_targeting(self):
        at = dt.datetime(2026, 12, 13, 19, 0, 0, tzinfo=dt.timezone.utc)
        self.write_run(
            "bin-qa-rel", status="running", auth=("deploy-prod",), started="2026-12-13T18:20:00.000Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            brief="## 授权与边界\n部署目标: Buildin qa：修复\n## 目标\n修复\n",
        )
        # BIN-1003 guard_action is security throttling, not a rag-api deploy regression
        self.hub.add_issue(345, product="buildin", env="prod", check="BIN-1003/abc",
                           first="2026-12-13T18:56:10Z", diag="kind=guard_action; tier=sensitive; action=shadow")
        roll = [{"deployment": "rag-api", "namespace": "buildin", "at": at - dt.timedelta(minutes=40)}]
        o, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(345)), T.read_runs(), roll, at)
        self.assertIsNone(o)

        # ES disk alert links to an active ES downsize run, not to an app deploy run
        self.write_run(
            "fu-search-downsize2", status="running", auth=("deploy-prod",), started="2026-12-13T18:20:00.000Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            brief="## 授权与边界\n部署目标: FlowUs 腾讯云 ES es-67mlh0xu 副本、换盘、减节点\n## 目标\nES 缩容\n",
        )
        self.hub.add_issue(285, product="flowus", env="prod", check="queue-guard/es_disk", first="2026-12-13T19:00:00Z")
        o_es, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(285)), T.read_runs(), [], at)
        self.assertIsNotNone(o_es)
        self.assertEqual(o_es["run"]["name"], "fu-search-downsize2")

    def test_two_active_same_service_deploys_without_digest_stay_ambiguous(self):
        at = dt.datetime(2026, 12, 13, 19, 0, 0, tzinfo=dt.timezone.utc)
        self.write_run(
            "fu-fe-api-a", status="running", auth=("deploy-prod",), started="2026-12-13T18:10:00.000Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            brief="## 授权与边界\n部署目标: FlowUs fe-api 修复 A\n## 目标\n修复 A\n",
        )
        self.write_run(
            "fu-fe-api-b", status="running", auth=("deploy-prod",), started="2026-12-13T18:20:00.000Z",
            repo="/Users/yan/PROJECT/fu/nextspace",
            brief="## 授权与边界\n部署目标: FlowUs fe-api 修复 B\n## 目标\n修复 B\n",
        )
        self.hub.add_issue(290, product="flowus", env="prod", check="queue-guard/search_poll_lag", first="2026-12-13T19:00:00Z")
        roll = [{"deployment": "fe-api", "namespace": "online", "at": at - dt.timedelta(minutes=25)}]
        out = T.triage_issue(290, hub=self.hub, state=self.state, now=at, runs=T.read_runs(),
                             rollouts_fn=lambda p, a: roll, dispatch_fn=self.dispatch_fn, say_fn=self.say_fn)
        self.assertEqual(out["kind"], "dispatch")
        self.assertIn("fu-fe-api-a", self.dispatched[0]["brief"])
        self.assertIn("fu-fe-api-b", self.dispatched[0]["brief"])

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
    def test_open_alert_retries_even_after_done_and_stops_after_three(self):
        self.hub.add_issue(70)
        self.assertEqual(self.go(70)["kind"], "dispatch")
        for index, status in enumerate(("done", "failed", "done"), start=1):
            dispatch = self.state.data["dispatches"][-1]
            (self.runs / (dispatch["runId"] + ".json")).write_text(json.dumps({
                "runId": dispatch["runId"], "name": dispatch["name"], "status": status,
                "startedAt": "2026-12-13T16:00:00Z",
            }))
            with self.state.locked():
                T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=10 * index), T.live_claim_runs())
            out = T.triage_issue(
                70, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=10 * index + 5),
                event="retry", dispatch_fn=self.dispatch_fn,
                rollouts_fn=lambda p, a: None,
            )
            self.assertEqual(out["kind"], "dispatch" if index < 3 else "exhausted")
        self.assertNotIn(T.L_OWNER, self.hub.labels(70))
        self.assertEqual([d["repair_round"] for d in self.dispatched], [1, 2, 3])
        self.assertEqual(sum("stop:gen-100:unrecovered" in c["body"] for c in self.hub.comments(70)), 1)
        self.hub.issues[70]["body"] = body(gen="101")
        self.assertEqual(self.go(70, event="reopened")["kind"], "paused")
        out = T.triage_issue(70, event="retry", hub=self.hub, state=self.state, now=NOW + dt.timedelta(hours=25),
                             dispatch_fn=self.dispatch_fn, rollouts_fn=lambda p, a: None)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(self.dispatched[-1]["repair_round"], 1)

    def seed_failures(self, n, hours_ago, key="buildin/prod/BIN-1006"):
        with self.state.locked():
            for i, hours in enumerate(hours_ago):
                gen = str(10 + i)
                self.state.data["dispatches"].append({
                    "issue": n, "gen": gen, "key": key, "kind": "task", "name": "alert%d-bin-1006-g%s-t1" % (n, gen),
                    "runId": "r%d-%d" % (n, i), "ts": T.iso(NOW - dt.timedelta(hours=hours)), "attempt": 1,
                    "settled": True, "outcome": "failed"})

    def pause_comments(self, n):
        return [c["body"] for c in self.hub.comments(n) if "repeat-failed" in c["body"]]

    def test_flapping_alert_pauses_after_three_failures_across_generations(self):
        self.hub.add_issue(72, gen="100")
        self.seed_failures(72, [3, 2])
        self.assertEqual(self.go(72, event="reopened")["kind"], "dispatch")  # two failures are still below the limit
        run = self.state.data["dispatches"][-1]
        (self.runs / (run["runId"] + ".json")).write_text(json.dumps({
            "runId": run["runId"], "name": run["name"], "status": "failed", "startedAt": "2026-12-13T16:00:00Z"}))
        for gen in ("200", "201"):  # each reopen is a new generation
            self.hub.issues[72]["body"] = body(gen=gen)
            out = self.go(72, event="reopened")
            self.assertEqual(out["kind"], "paused")
            self.assertEqual(out["run"], run["name"])
        self.assertEqual(len(self.dispatched), 1)
        self.assertEqual(len(self.pause_comments(72)), 1)
        self.assertIn("修复 PR 未合并", self.pause_comments(72)[0])
        # another alert is not affected
        self.hub.add_issue(73, check="BIN-1007")
        self.assertEqual(self.go(73)["kind"], "dispatch")

    def test_paused_alert_resumes_by_itself_when_the_window_passes(self):
        self.hub.add_issue(74)
        self.seed_failures(74, [23.5, 2, 1])
        with patch.object(T, "live_claim_runs", return_value=[]):
            kinds = []
            for minutes in (0, 10, 31):
                now = NOW + dt.timedelta(minutes=minutes)
                triage = lambda n, ev: T.triage_issue(n, event=ev, hub=self.hub, state=self.state, now=now,
                                                     dispatch_fn=self.dispatch_fn, rollouts_fn=lambda p, a: None)
                kinds += [out["kind"] for _, _, out in T.watch_once(self.hub, self.state, now, triage)]
        self.assertEqual(kinds, ["paused", "paused", "dispatch"])

    def test_unrelated_merged_pr_does_not_resume_while_the_fix_is_open(self):
        def mention(repo, num, state, merged_at=None):
            url = "https://github.com/%s/pull/%d" % (repo, num)
            return {"event": "cross-referenced", "source": {"issue": {
                "html_url": url, "state": state, "pull_request": {"merged_at": merged_at}}}}
        fix = mention("next-space/nextspace", 597, "open")
        tooling = mention("yan-labs/yan-skills", 150, "closed", T.iso(NOW - dt.timedelta(minutes=5)))
        self.hub.add_issue(76, timeline=[fix, tooling])
        self.seed_failures(76, [4, 3, 2])
        self.assertEqual(self.go(76)["kind"], "paused")
        url = "https://github.com/next-space/nextspace/pull/597"
        self.hub.timelines[76] = [tooling]
        self.hub.cmts[76].append({"user": {"login": "yan-labs"}, "body": "修复 PR " + url})
        self.hub.set_pr("next-space", "nextspace", 597, error=RuntimeError("HTTP 502"))
        self.assertEqual(self.go(76)["kind"], "paused")
        self.assertEqual(self.dispatched, [])

    def test_merged_fix_resumes_dispatch_and_counts_only_later_failures(self):
        pr = "https://github.com/next-space/nextspace/pull/597"
        self.hub.add_issue(75, comments=[{"user": {"login": "yan-labs"}, "body": "修复 PR " + pr}])
        self.hub.set_pr("next-space", "nextspace", 597)
        self.seed_failures(75, [4, 3, 2])
        self.assertEqual(self.go(75)["kind"], "paused")
        self.hub.set_pr("next-space", "nextspace", 597, error=RuntimeError("HTTP 502"))
        self.assertEqual(self.go(75)["kind"], "paused")
        self.hub.set_pr("next-space", "nextspace", 597, state="closed")  # closed without merging
        self.assertEqual(self.go(75)["kind"], "paused")
        self.hub.set_pr("next-space", "nextspace", 597, state="closed", merged=True)  # merged one hour ago
        self.assertEqual(self.go(75, dry_run=True)["kind"], "dispatch")
        self.seed_failures(75, [0.5, 0.4, 0.3])
        self.assertEqual(self.go(75)["kind"], "paused")

    def test_legacy_needs_owner_does_not_block_recurrence(self):
        self.hub.add_issue(71, labels=[T.L_OWNER], state="closed")
        self.assertEqual(self.go(71)["reason"], "closed")
        self.hub.issues[71].update(state="open", body=body(gen="101"))
        self.assertEqual(self.go(71, event="reopened")["kind"], "dispatch")
        self.assertNotIn(T.L_OWNER, self.hub.labels(71))

    def test_unavailable_subscription_queues_without_using_a_repair_attempt(self):
        self.hub.add_issue(711, labels=[T.L_OWNER], gen="101")
        with patch.object(T.order, "triage_agy_unavailable", return_value="调遣令停用 gemini-sub"), \
             patch.object(T, "run_cmd") as command:
            outcome = T.triage_issue(711, event="reopened", force=True, hub=self.hub, state=self.state,
                                     now=NOW, runs=[], rollouts_fn=lambda *_: None)
            self.assertEqual(outcome["kind"], "queued")
            command.assert_not_called()
        self.assertIn(T.L_QUEUED, self.hub.labels(711))
        self.assertNotIn(T.L_CLAIMED, self.hub.labels(711))
        self.assertEqual(self.state.attempt_for(711, "101"), 1)
        self.assertEqual(self.go(711)["kind"], "dispatch")
        self.assertEqual(self.dispatched[-1]["repair_round"], 1)

    def test_payment_or_production_delete_block_recurrence_even_on_force(self):
        for i, reason in enumerate((T.L_PAYMENT, T.L_DELETE), start=72):
            self.hub.add_issue(i, labels=[T.L_OWNER, reason], gen="101")
            self.assertEqual(self.go(i, event="reopened", force=True)["kind"], "needs-owner")
        self.assertEqual(self.dispatched, [])

    def test_safety_refusal_blocks_further_execution(self):
        self.hub.add_issue(74)
        first = self.go(74)
        (self.runs / (first["runId"] + ".json")).write_text(json.dumps({
            "status": "failed", "failureSignal": {"code": "refusal"},
        }))
        self.assertEqual(self.go(74, force=True)["reason"], "previous execution hit a safety refusal")
        self.assertEqual(len(self.dispatched), 1)

    def test_held_money_alert_dispatches_for_verified_close(self):
        self.hub.add_issue(75, check="FU-7002", product="flowus", labels=["status:recovering"])
        self.assertEqual(self.go(75)["kind"], "dispatch")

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
    def test_fallback_dispatches_first_seen_open_and_reopened_generations(self):
        self.hub.add_issue(100)
        def watch(at):
            return T.watch_once(
                hub=self.hub, state=self.state, now=at, only_if_runner_offline=True,
                triage=lambda n, ev: T.triage_issue(n, event=ev, hub=self.hub, state=self.state,
                    now=at, rollouts_fn=lambda *_: None, dispatch_fn=self.dispatch_fn),
            )
        self.assertEqual([(n, ev, out["kind"]) for n, ev, out in watch(NOW)], [(100, "opened", "dispatch")])
        self.assertEqual(watch(NOW), [])
        first = self.state.data["dispatches"][0]
        (self.runs / (first["runId"] + ".json")).write_text(json.dumps({"status": "done"}))
        self.hub.issues[100]["state"] = "closed"
        self.assertEqual(watch(NOW), [])
        self.hub.issues[100]["state"] = "open"
        self.hub.issues[100]["body"] = body(gen="101")
        self.assertEqual([(n, ev, out["kind"]) for n, ev, out in watch(NOW)], [(100, "reopened", "dispatch")])

    def test_fallback_retries_after_issue_candidate_processing_error(self):
        self.hub.add_issue(100)
        with patch.object(T, "triage_issue", side_effect=RuntimeError("fixture failure")):
            results = T.watch_once(hub=self.hub, state=self.state, now=NOW)
        self.assertEqual(results[0][2]["kind"], "error")
        self.assertNotIn("100", self.state.data["tracked"])
        results = T.watch_once(hub=self.hub, state=self.state, now=NOW, triage=lambda n, ev: self.go(n, event=ev))
        self.assertEqual(results[0][2]["kind"], "dispatch")

    def test_runner_online_retries_expired_claim_and_lists_open(self):
        self.hub.add_issue(248, labels=["handling:seems-online"], product="flowus")
        self.write_run("seems-online")
        self.assertEqual(self.go(248)["kind"], "yield")
        later = NOW + dt.timedelta(minutes=5)
        with patch.object(T, "live_claim_runs", return_value=[]):
            results = T.watch_once(hub=self.hub, state=self.state, now=later,
                                   triage=lambda n, ev: T.triage_issue(n, event=ev, hub=self.hub, state=self.state,
                                                                    now=later, rollouts_fn=lambda *_: None,
                                                                    dispatch_fn=self.dispatch_fn),
                                   only_if_runner_offline=True)
        self.assertEqual([(n, ev, outcome["kind"]) for n, ev, outcome in results], [(248, "retry", "dispatch")])

    def test_disconnected_forward_is_requeued_with_runner_online(self):
        self.hub.add_issue(248, labels=["handling:deploy", T.L_DEPLOY])
        self.state.data["dispatches"].append({"issue": 248, "gen": "100", "kind": "forward", "name": "deploy",
                                             "runId": "missing-run", "ts": T.iso(NOW), "key": "buildin/prod/BIN-1006"})
        self.state.save()
        later = NOW + dt.timedelta(minutes=6)
        results = T.watch_once(hub=self.hub, state=self.state, now=later,
                               triage=lambda *_: T.Outcome(kind="dispatch"), only_if_runner_offline=True)
        self.assertEqual([(n, ev) for n, ev, _ in results], [(248, "retry")])
        self.assertEqual(self.state.data["dispatches"][0]["outcome"], "failed")
        self.assertNotIn("handling:deploy", self.hub.labels(248))

    def test_fallback_collects_missed_new_generation_with_runner_online(self):
        self.hub.add_issue(248, gen="200")
        T.track(self.state, 248, "100", "yielded", NOW, retry=0)
        self.state.save()
        results = T.watch_once(hub=self.hub, state=self.state, now=NOW,
                               triage=lambda n, ev: self.go(n, event=ev), only_if_runner_offline=True)
        self.assertEqual([(n, ev, out["kind"]) for n, ev, out in results], [(248, "reopened", "dispatch")])
        self.assertEqual(T.watch_once(hub=self.hub, state=self.state, now=NOW, only_if_runner_offline=True), [])

    def test_managed_fields_reject_tail_overrides_and_label_mismatch(self):
        self.hub.add_issue(248, product="flowus", env="test")
        item = self.hub.issues[248]
        saved = item["body"]
        item["body"] += "\n\nSomeone's notes\n- Environment: prod"
        self.assertEqual(self.go(248, force=True)["kind"], "readonly")
        item["body"] = saved
        self.hub.add_labels(248, ["env:prod"])
        self.assertEqual(self.go(248, force=True)["kind"], "readonly")
        self.assertFalse(self.dispatched)

    def test_attempt_is_durable_even_when_github_comment_fails(self):
        self.hub.add_issue(248)
        with patch.object(self.hub, "comment", side_effect=RuntimeError("GitHub unavailable")):
            with self.assertRaises(RuntimeError):
                self.go(248)
        recovered = T.State(self.statedir)
        recovered.load()
        first = recovered.data["dispatches"][0]
        self.assertEqual(first["runId"], self.dispatched[0]["runId"])
        self.assertEqual(self.go(248)["kind"], "skip")
        self.assertEqual(len(self.dispatched), 1)

    def test_three_missing_launch_receipts_exhaust_the_attempt_budget(self):
        self.hub.add_issue(248)
        launches = []
        for index in range(4):
            result = T.triage_issue(248, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=10 * index),
                                    dispatch_fn=lambda name, *_: launches.append(name), rollouts_fn=lambda *_: [])
            self.assertEqual(result["kind"], "error" if index < 3 else "exhausted")
        self.assertEqual(len(set(launches)), 3)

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
        self.assertEqual(seen["env"]["FLEET_OWNER"], "auto")
        self.assertIn("PATH", seen["env"])

    def issue_for_dispatch(self):
        self.hub.add_issue(9, labels=["env:test"], product="kollab", env="test", check="drill/x")
        return self.hub.issues[9]

    # triage:pr-open --------------------------------------------
    @staticmethod
    def xref_pr(url, state="open", merged_at=None):
        return {
            "event": "cross-referenced",
            "source": {
                "issue": {
                    "html_url": url,
                    "state": state,
                    "pull_request": {"merged_at": merged_at},
                }
            },
        }

    def test_pr_open_warning_continues_linked_fix_and_keeps_live_claim(self):
        pr_url = "https://github.com/next-space/nextspace/pull/592"
        self.hub.add_issue(348, product="flowus", labels=["severity:warning", "triage:pr-open"],
                           timeline=[self.xref_pr(pr_url, state="open")])
        self.assertEqual(self.go(348)["kind"], "dispatch")
        self.assertIn(pr_url, self.dispatched[0]["brief"])
        self.assertIn(T.L_PR_OPEN, self.hub.labels(348))
        self.assertEqual(self.go(348)["reason"], "our own task is already live or starting")
        self.assertEqual(len(self.dispatched), 1)

    def test_pr_open_comment_links_pick_current_fix(self):
        repo = "https://github.com/next-space/fe-api/pull/"
        self.hub.set_pr("next-space", "fe-api", 1951, state="closed", merged=True)
        self.hub.set_pr("next-space", "fe-api", 1952)
        self.hub.add_issue(350, product="flowus", labels=["triage:pr-open"],
                           comments=[{"body": f"关联 PR：{repo}1951 {repo}1952"}])
        self.assertEqual(self.go(350)["kind"], "dispatch")
        self.assertIn(repo + "1952", self.dispatched[-1]["brief"])
        self.assertNotIn(repo + "1951", self.dispatched[-1]["brief"])

    def test_pr_open_dispatches_and_clears_stale_label_when_prs_merged_or_closed(self):
        # Merged PR via timeline
        pr_merged = "https://github.com/next-space/nextspace/pull/592"
        self.hub.add_issue(
            360,
            product="flowus",
            check="queue-guard/ai_run_stalled",
            labels=["severity:warning", "triage:pr-open"],
            timeline=[self.xref_pr(pr_merged, state="closed", merged_at="2026-12-13T16:00:00Z")],
        )
        # dry_run should NOT remove the stale label
        out_dry = self.go(360, event="reopened", dry_run=True)
        self.assertEqual(out_dry["kind"], "dispatch")
        self.assertIn("triage:pr-open", self.hub.labels(360))
        self.assertIn("已合并", out_dry["brief"])

        out = self.go(360, event="reopened")
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 1)
        self.assertNotIn("triage:pr-open", self.hub.labels(360))
        self.assertIn(pr_merged + "（已合并）", self.dispatched[0]["brief"])

        # Closed-unmerged PR via comment URL
        pr_closed = "https://github.com/next-space/fe-api/pull/1931"
        self.hub.set_pr("next-space", "fe-api", 1931, state="closed", merged=False)
        self.hub.add_issue(
            361,
            product="flowus",
            check="queue-guard/rocketmq_consumer_lag",
            labels=["severity:warning", "triage:pr-open"],
            comments=[{"user": {"login": "yan-labs"}, "body": "PR: " + pr_closed, "created_at": "2026-12-13T14:00:00Z"}],
        )
        out2 = self.go(361, event="reopened")
        self.assertEqual(out2["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 2)
        self.assertNotIn("triage:pr-open", self.hub.labels(361))
        self.assertIn(pr_closed + "（已关闭）", self.dispatched[1]["brief"])

    def test_pr_open_edge_cases_missing_pr_api_error_force_and_explicit_claim(self):
        # 1. No PR link anywhere -> do not blackhole, dispatch normally and keep label for human/agent cleanup
        self.hub.add_issue(380, check="BIN-1006", labels=["severity:warning", "triage:pr-open"])
        out_missing = self.go(380, event="reopened")
        self.assertEqual(out_missing["kind"], "dispatch")
        self.assertIn("未查到仍开着的关联修复 PR", self.dispatched[-1]["brief"])

        # 2. Transient PR API error -> dispatch fail-open, preserve triage:pr-open
        self.hub.set_pr("next-space", "fe-api", 1999, error=RuntimeError("network timeout"))
        self.hub.add_issue(
            381, check="BIN-1007", labels=["severity:warning", "triage:pr-open"],
            comments=[{"user": {"login": "yan-labs"}, "body": "https://github.com/next-space/fe-api/pull/1999", "created_at": "2026-12-13T14:00:00Z"}],
        )
        out_err = self.go(381, event="reopened")
        self.assertEqual(out_err["kind"], "dispatch")
        self.assertIn("triage:pr-open", self.hub.labels(381))

        # 3. Timeline API error still falls back to open PR URL in comments and skips
        pr_fallback = "https://github.com/next-space/nextspace/pull/594"
        self.hub.set_pr("next-space", "nextspace", 594, state="open", merged=False)
        self.hub.add_issue(
            384, check="BIN-1010", labels=["severity:warning", "triage:pr-open"],
            comments=[{"user": {"login": "yan-labs"}, "body": "修复 PR: " + pr_fallback, "created_at": "2026-12-13T14:00:00Z"}],
        )
        self.hub.timelines[384] = RuntimeError("timeline 502")
        out_fb = self.go(384, event="reopened")
        self.assertEqual(out_fb["kind"], "dispatch")
        self.assertIn(pr_fallback, self.dispatched[-1]["brief"])

        # 4. Explicit handling:* label still takes priority over triage:pr-open
        pr_url = "https://github.com/next-space/nextspace/pull/592"
        self.hub.add_issue(
            382, check="BIN-1008", labels=["severity:warning", "triage:pr-open", "handling:manual-owner"],
            timeline=[self.xref_pr(pr_url, state="open")],
        )
        self.write_run("manual-owner")
        out_claim = self.go(382, event="reopened")
        self.assertEqual(out_claim["kind"], "yield")

        # 5. --force overrides triage:pr-open
        self.hub.add_issue(
            383, check="BIN-1009", labels=["severity:warning", "triage:pr-open"],
            timeline=[self.xref_pr(pr_url, state="open")],
        )
        out_force = self.go(383, event="manual", force=True)
        self.assertEqual(out_force["kind"], "dispatch")
        self.assertIn("triage:pr-open", self.hub.labels(383))

    def test_gh_api_retries_transient_eof_on_get_only(self):
        calls = []
        real_run, real_sleep = T.run_cmd, T.time.sleep
        try:
            T.time.sleep = lambda _s: None
            def fake_get(args, input_text=None, timeout=60, env=None):
                calls.append(args)
                if len(calls) == 1:
                    return type("R", (), {"returncode": 1, "stdout": "", "stderr": 'Get "https://api.github.com/x": EOF'})()
                return type("R", (), {"returncode": 0, "stdout": '{"ok": true}', "stderr": ""})()
            T.run_cmd = fake_get
            self.assertEqual(T.gh_api("repos/x/y/pulls/1"), {"ok": True})
            self.assertEqual(len(calls), 2)

            # POST must never retry on EOF (avoid duplicate writes)
            calls.clear()
            def fake_post(args, input_text=None, timeout=60, env=None):
                calls.append(args)
                return type("R", (), {"returncode": 1, "stdout": "", "stderr": 'Post "https://api.github.com/x": EOF'})()
            T.run_cmd = fake_post
            with self.assertRaises(RuntimeError):
                T.gh_api("repos/x/y/issues/1/comments", method="POST", data={"body": "hi"})
            self.assertEqual(len(calls), 1)
        finally:
            T.run_cmd, T.time.sleep = real_run, real_sleep

    # auto-merge / deploy authorization upgrade ------------------
    def test_dispatch_plan_upgrades_auth_and_deploy_target_by_env_and_product(self):
        cases = [
            ("flowus", "prod", "fu-prod"),
            ("flowus", "test", "fu-test"),
            ("buildin", "prod", "bin-prod"),
            ("buildin", "test", "bin-test"),
            ("apily", "prod", "apily-prod"),
            ("apily", "test", "apily-test"),
            ("kollab", "prod", "kollab-prod"),
            ("kollab", "test", "kollab-test"),
        ]
        for idx, (product, env, want_target) in enumerate(cases, start=500):
            self.hub.add_issue(idx, product=product, env=env, check="CHK-%d" % idx)
            alert = T.parse_alert(self.hub.issue(idx))
            registration = T.registered_deploy_target(alert)
            plan = T.dispatch_plan("alert%d-chk-1200" % idx, alert, registration)
            want_auth = "deploy-" + env
            want_project = str(self.projects[product][0])
            self.assertEqual(plan["auth"], want_auth)
            self.assertEqual(plan["deploy_target"], want_target)
            self.assertEqual(plan["project"], want_project)
            cmd = plan["cmd"]
            self.assertEqual(cmd[cmd.index("--auth") + 1], want_auth)
            self.assertEqual(cmd[cmd.index("--deploy-target") + 1], want_target)
            self.assertEqual(cmd[cmd.index("--project") + 1], want_project)
            self.assertEqual(cmd[cmd.index("--scene") + 1], "none")
            self.assertIn("部署", cmd[cmd.index("--action") + 1])
            self.assertNotIn("local-commit", cmd)

        self.assertEqual(T.dispatch_plan("alert1-x", alert, registration)["cmd"][3:6],
                         ["--to", "gemini", "--high"])

        # Verify fleet_dispatch passes the upgraded command verbatim to run_cmd
        seen = {}
        def fake_run(args, input_text=None, timeout=60, env=None):
            seen["args"] = args
            seen["input"] = input_text
            return type("R", (), {"returncode": 0, "stdout": "2026-12-16T03-30-52-249Z-detach-aabbccdd", "stderr": ""})()
        real_run = T.run_cmd
        try:
            T.run_cmd = fake_run
            alert = T.parse_alert(self.hub.issue(504))  # apily/prod
            rid = T.fleet_dispatch("alert506-chk-1200", alert, "brief-body", True, False)
        finally:
            T.run_cmd = real_run
        self.assertEqual(rid, "2026-12-16T03-30-52-249Z-detach-aabbccdd")
        self.assertEqual(seen["args"][seen["args"].index("--auth") + 1], "deploy-prod")
        self.assertEqual(seen["args"][seen["args"].index("--deploy-target") + 1], "apily-prod")
        self.assertEqual(seen["args"][seen["args"].index("--project") + 1], str(self.projects["apily"][0]))

    def test_production_preview_reports_repo_branches_and_default(self):
        self.hub.add_issue(565, product="buildin", env="prod")
        registration = {
            "tier": "prod",
            "mergeBranchesByRepo": {
                "next-space/fe-api": "buildin",
                "next-space/k8s-deploy": "master-oversea",
                "next-space/prerender-ssr": "test",
            },
            "mergeBranchesByService": {
                "next-space/flowus-mcp": {
                    "buildin-mcp-server": "test-oversea",
                    "mcp-session-router": "buildin",
                },
            },
            "mergeBranch": "main",
        }
        self.assertEqual(registered_merge_branch(registration, "prod", "next-space/fe-api"), "buildin")
        self.assertEqual(registered_merge_branch(registration, "prod", "next-space/k8s-deploy"), "master-oversea")
        self.assertEqual(registered_merge_branch(registration, "prod", "next-space/website"), "main")
        self.assertIsNone(registered_merge_branch(registration, "test", "next-space/fe-api"))
        self.assertEqual(registered_merge_branch(registration, "prod", "next-space/prerender-ssr"), "test")
        repo = "next-space/flowus-mcp"
        self.assertEqual(registered_merge_branch(registration, "prod", repo, "buildin-mcp-server"), "test-oversea")
        self.assertEqual(registered_merge_branch(registration, "prod", repo, "mcp-session-router"), "buildin")
        self.assertIsNone(registered_merge_branch(registration, "prod", repo))
        self.assertIsNone(registered_merge_branch(registration, "prod", repo, "unknown"))
        self.assertIsNone(registered_merge_branch(registration, "prod", "next-space/fe-api", "mcp-session-router"))

        with patch.object(T, "production_deploy_config", return_value={"deployTargets": {"bin-prod": registration}}):
            out = self.go(565, dry_run=True)
            self.assertEqual(out["deploy_target"], "bin-prod")
            self.assertEqual(out["merge_branches_by_repo"], registration["mergeBranchesByRepo"])
            self.assertEqual(out["merge_branches_by_service"], registration["mergeBranchesByService"])
            self.assertIn("`buildin-mcp-server` → `test-oversea`", out["brief"])
            self.assertIn("`mcp-session-router` → `buildin`", out["brief"])
            self.assertEqual(out["merge_branch"], "main")
        self.assertFalse(self.dispatched)

        registration["mergeBranch"] = "test-oversea"
        self.assertIsNone(registered_merge_branch(registration, "prod", "next-space/website"))
        self.assertEqual(registered_merge_branch(registration, "prod", "next-space/prerender-ssr"), "test")
        del registration["mergeBranch"]
        self.assertIsNone(registered_merge_branch(registration, "prod", "next-space/website"))
        registration["mergeBranchesByRepo"]["next-space/fe-api"] = "invalid branch"
        with self.assertRaises(ValueError):
            registered_merge_branch(registration, "prod", "next-space/fe-api")

    def test_triage_pr_scope_accepts_only_explicit_production_repositories(self):
        fleet_go = runpy.run_path(str(Path(__file__).with_name("fleet-go.py")))
        select = fleet_go["triage_pr_merge_branch"]
        root = "next-space/api-platform"
        gateway = "next-space/new-api"
        submodule = "next-space/submodule"
        registration = {"tier": "prod", "mergeBranch": "main", "mergeBranchesByRepo": {gateway: "release"}}
        with patch.dict(select.__globals__, {"task_submodule_repos": lambda *_: {submodule}}):
            self.assertEqual(select(registration, "prod", gateway, root, None), "release")
            mcp = "next-space/flowus-mcp"
            registration["mergeBranchesByService"] = {
                mcp: {"buildin-mcp-server": "test-oversea", "mcp-session-router": "buildin"}
            }
            self.assertEqual(select(registration, "prod", mcp, root, None, "buildin-mcp-server"), "test-oversea")
            self.assertEqual(select(registration, "prod", mcp, root, None, "mcp-session-router"), "buildin")
            self.assertIsNone(select(registration, "prod", mcp, root, None))
            self.assertIsNone(select(registration, "prod", mcp, root, None, "unknown"))
            self.assertEqual(select(registration, "prod", root, root, None), "main")
            self.assertEqual(select(registration, "prod", submodule, root, None), "main")
            with self.assertRaisesRegex(ValueError, "超出已登记项目"):
                select(registration, "prod", "next-space/other", root, None)
            with self.assertRaisesRegex(ValueError, "超出已登记项目"):
                select({"tier": "test", "mergeBranch": "test"}, "test", gateway, root, None)
            with self.assertRaisesRegex(ValueError, "超出已登记项目"):
                select(registration, "test", gateway, root, None)

    def test_unregistered_targets_and_untrusted_issue_never_dispatch(self):
        self.hub.add_issue(570, product="flowus", env="staging")
        self.hub.add_issue(571, product="unknown", env="prod")
        self.hub.add_issue(572, product="apily", env="prod")
        self.hub.add_issue(573, product="flowus", env="prod")
        self.hub.issues[573]["user"] = {"login": "contributor"}
        (self.projects["apily"][0] / ".agent-fleet/project.json").write_text(
            '{"deployTargets":{"apily-prod":{"tier":"test"}}}'
        )
        for issue in (570, 571, 572):
            self.assertEqual(self.go(issue, force=True)["kind"], "readonly")
            self.assertIn("精确匹配", self.hub.comments(issue)[-1]["body"])
        self.assertEqual(self.go(573, force=True)["reason"], "not an alert-hub bot issue")
        self.assertFalse(self.dispatched)
        self.assertFalse(self.said)

    def test_retry_uses_default_gemini_route_without_other_fallbacks(self):
        self.hub.add_issue(580, env="test")
        alert = T.parse_alert(self.hub.issue(580))
        receipt = type("R", (), {"returncode": 0, "stdout": "2026-12-16T03-30-52-249Z-detach-aabbccdd", "stderr": ""})()
        with patch.object(T, "run_cmd", return_value=receipt) as run:
            self.assertTrue(T.fleet_dispatch("alert580-x", alert, "round two", False, False, 2))
        self.assertEqual(run.call_count, 1)
        launch = run.call_args
        self.assertEqual(launch.args[0][3:6], ["--to", "gemini", "--high"])
        self.assertEqual(launch.args[1], "round two")
        self.assertEqual(launch.kwargs["env"]["FLEET_REROUTE"], "0")
        self.assertEqual(launch.kwargs["env"]["FLEET_TRIAGE_DISPATCH"], "1")

    def test_triage_runs_with_deploy_auth_do_not_self_block_or_hijack_other_alerts(self):
        # 1. Active triage run for apily/prod #393 holding deploy-prod (no deploy job yet) must NOT:
        #    - self-forward when #393 is re-evaluated with force=True
        #    - hijack another apily/prod alert #394 as "deploy-related"
        self.write_run(
            "alert393-billing-reconc-1130", status="running", auth=("deploy-prod",),
            started="2026-12-13T16:50:00.000Z", repo="/Users/yan/PROJECT/kcsx/macmini/api-platform",
            question="分诊并处理告警 next-space/alerts#393",
            brief="部署目标: apily-prod\n## 目标\n分诊 #393\n",
        )
        self.hub.add_issue(393, product="apily", env="prod", check="billing/reconcile/daily-probe-error/maas-sol-console")
        self.hub.add_issue(394, product="apily", env="prod", check="ops/503-spike")
        out_self = self.go(393, force=True, dry_run=True)
        self.assertEqual(out_self["kind"], "dispatch")
        self.assertNotIn("alert393-billing-reconc-1130", out_self["brief"])
        out_other = self.go(394)
        self.assertEqual(out_other["kind"], "dispatch")
        self.assertEqual(self.said, [])
        self.assertNotIn("triage:deploy-related", self.hub.labels(394))

        # 2. A triage run without a deploy job must NOT create ambiguity against a real deploy run on the same product
        rid_real = self.write_run(
            "fu-real-deploy", status="running", auth=("deploy-prod",),
            started="2026-12-13T16:40:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            brief="部署目标: fu-prod\n## 目标\nFlowUs 生产发布\n",
        )
        self.write_run(
            "alert310-fu-2102-1645", status="running", auth=("deploy-prod",),
            started="2026-12-13T16:45:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            brief="部署目标: fu-prod\n## 目标\n分诊 #310\n",
        )
        self.hub.add_issue(311, product="flowus", env="prod", check="custom/generic-alert")
        out_real = self.go(311, rollouts_fn=lambda p, a: [])
        self.assertEqual(out_real["kind"], "deploy-forward")
        self.assertEqual(out_real["runId"], rid_real)

        # 3. A triage run that DID run a real prod deploy job DOES link to another alert on that service,
        #    while still never self-linking to its own alert number.
        digest = "sha256:" + "d" * 64
        rid_triage_dep = self.write_run(
            "alert320-fu-1006-1610", status="running", auth=("deploy-prod",),
            started="2026-12-13T16:10:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            brief="部署目标: fu-prod\n## 目标\n分诊并发布 fe-api 修复\n",
        )
        self.write_job(
            "job-triage-dep", rid_triage_dep,
            started="2026-12-13T16:40:00.000Z", finished="2026-12-13T16:42:00.000Z",
            command="bash /tmp/alert320/deploy-prod.sh",
            log_text='{"image": "reg/online/fe-api@' + digest + '", "workloads": ["fe-api"]}\nkubectl rollout status deployment/fe-api -n online\n',
        )
        roll = [{"deployment": "fe-api", "namespace": "online", "at": NOW - dt.timedelta(minutes=18), "digests": [digest]}]
        self.hub.add_issue(321, product="flowus", env="prod", check="queue-guard/search_poll_lag")
        owner_321, _, _ = T.deploy_link(T.parse_alert(self.hub.issue(321)), T.read_runs(), roll, NOW)
        self.assertIsNotNone(owner_321)
        self.assertEqual(owner_321["run"]["runId"], rid_triage_dep)

        self.hub.add_issue(320, product="flowus", env="prod", check="queue-guard/search_poll_lag")
        owner_320, cands_320, _ = T.deploy_link(T.parse_alert(self.hub.issue(320)), T.read_runs(), roll, NOW)
        self.assertFalse(any(c["run"]["runId"] == rid_triage_dep for c in cands_320))
        if owner_320 is not None:
            self.assertNotEqual(owner_320["run"]["runId"], rid_triage_dep)

        # 4. Staging alert ignores runs holding only deploy-test
        self.write_run(
            "bin-test-only", status="running", auth=("deploy-test",),
            started="2026-12-13T16:40:00.000Z", repo="/Users/yan/PROJECT/fu/nextspace",
            brief="部署目标: bin-test\n## 目标\nBuildin test 发布\n",
        )
        self.assertEqual(T.fleet_deploy_runs("buildin", "staging", NOW, T.read_runs()), [])

    def test_money_alert_brief_requires_tests_review_and_financial_readback(self):
        self.hub.add_issue(
            395, product="apily", env="prod",
            check="billing/reconcile/daily-probe-error/maas-sol-console",
            labels=["product:apily", "env:prod", "severity:warning"],
            diag="streak=1",
        )
        out = self.go(395)
        self.assertEqual(out["kind"], "dispatch")
        self.assertEqual(out["auth"], "deploy-prod")
        self.assertEqual(out["deploy_target"], "apily-prod")
        brief = self.dispatched[-1]["brief"]
        self.assertTrue(self.dispatched[-1]["money"])
        for clause in ("源侧与账务侧证据", "受影响交易的测试", "独立复核", T.L_PAYMENT, T.L_DELETE):
            self.assertIn(clause, brief)
        # Takeover comment reflects the new auto-merge + deploy flow rather than stopping at PR
        taken_comments = [w[2] for w in self.hub.writes if w[0] == "comment" and "<!-- alert-triage:taken:" in w[2]]
        self.assertEqual(len(taken_comments), 1)
        self.assertIn("deploy-prod", taken_comments[0])
        self.assertIn("apily-prod", taken_comments[0])
        self.assertIn("squash 合入", taken_comments[0])
        self.assertNotIn("开 PR 后停下等人发布", taken_comments[0])

    def test_merged_pr_proceeds_and_reconcile_respects_payment_blocker(self):
        # 1. Merged (+ deployed) PR on an issue carrying stale triage:pr-open is NOT pending:
        #    label is removed and brief guides verify/close or re-investigate rather than skipping.
        pr_merged = "https://github.com/next-space/api-platform/pull/90"
        self.hub.add_issue(
            396, product="apily", env="prod",
            check="billing/reconcile/daily-probe-error/maas-sol-console",
            labels=["severity:warning", "triage:pr-open"],
            timeline=[self.xref_pr(pr_merged, state="closed", merged_at="2026-12-16T06:00:00Z")],
        )
        out = self.go(396, event="reopened")
        self.assertEqual(out["kind"], "dispatch")
        self.assertNotIn("triage:pr-open", self.hub.labels(396))
        brief = self.dispatched[-1]["brief"]
        self.assertIn("不再算待处理", brief)
        self.assertIn(pr_merged + "（已合并）", brief)
        self.assertIn("直接带证据关单", brief)

        # 2. If a triage task marked an explicit payment blocker and exited failed,
        #    reconcile releases claim labels without posting a misleading retry comment.
        self.hub.add_issue(397, product="apily", env="prod", check="ops/deploy-fail")
        self.go(397)
        disp = self.state.data["dispatches"][-1]
        self.hub.add_labels(397, [T.L_OWNER, T.L_PAYMENT])
        (self.runs / (disp["runId"] + ".json")).write_text(json.dumps({
            "runId": disp["runId"], "name": disp["name"], "status": "failed", "startedAt": "2026-12-13T16:00:00Z"
        }))
        writes_before = len(self.hub.writes)
        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=10), T.live_claim_runs())
        new_comments = [w for w in self.hub.writes[writes_before:] if w[0] == "comment"]
        self.assertEqual(new_comments, [])
        self.assertIn(T.L_OWNER, self.hub.labels(397))
        self.assertNotIn("triage:claimed", self.hub.labels(397))
        # Subsequent triage stays skipped because needs-owner is set
        self.assertEqual(self.go(397)["kind"], "needs-owner")

    def test_issue_393_replay_dry_run_brief(self):
        # Exact replay of next-space/alerts#393 when it first fired at 2026-12-16 11:30 CST
        self.hub.add_issue(
            393,
            product="apily",
            env="prod",
            check="billing/reconcile/daily-probe-error/maas-sol-console",
            gen="1544",
            occurrences="1",
            first="2026-12-16T03:30:28Z",
            last="2026-12-16T03:30:28Z",
            diag="streak=1",
            labels=["product:apily", "env:prod", "severity:warning"],
            comments=[{
                "user": {"login": "alert-hub-next-space[bot]"},
                "created_at": "2026-12-16T03:30:36Z",
                "body": "<!-- alert-hub-triage:1544 -->\n🤖 AI 分诊（未做现场复检）：**真实告警**（`real`）｜严重度：`warning`",
            }],
        )
        out = self.go(393, dry_run=True)
        self.assertEqual(out["kind"], "dispatch")
        self.assertTrue(out["dry_run"])
        self.assertEqual(out["auth"], "deploy-prod")
        self.assertEqual(out["deploy_target"], "apily-prod")
        self.assertEqual(out["project"], str(self.projects["apily"][0]))
        brief = out["brief"]
        for must_have in (
            "next-space/alerts#393",
            "deploy-prod",
            "apily-prod",
            "独立只读复核",
            "测试回执",
            "做 squash",
            "回读告警原始信号",
            "源侧与账务侧证据",
            "fleet alerts close 393",
            "从仓库脚本、CI 和历史成功发布交叉核实",
            "最简方案仍须测试",
            "止损规则",
        ):
            self.assertIn(must_have, brief, f"missing expected clause: {must_have}")
        self.assertNotIn("测试、预发、生产发布不在本单授权内", brief)
        self.assertNotIn("请独立复核，然后停在 PR", brief)
        self.assertEqual(self.hub.writes, [])

    # 2a: auto-archive done auto-triage + review runs on closed issue (no worktree deletion)
    def test_auto_archive_done_triage_and_review_on_closed_issue(self):
        self.hub.add_issue(601, state="open")
        out = self.go(601)
        self.assertEqual(out["kind"], "dispatch")
        parent_id = out["runId"]
        parent_name = out["name"]
        parent_task = "task-20261213-alert601-parent"
        review_id = "2026-12-13T17-05-00-000Z-detach-a1b2c3d4"
        review_task = "task-20261213-alert601-review"
        (self.runs / (parent_id + ".json")).write_text(json.dumps({
            "runId": parent_id, "taskId": parent_task, "name": parent_name,
            "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        (self.runs / (review_id + ".json")).write_text(json.dumps({
            "runId": review_id, "taskId": review_task, "name": parent_name + "-check-12345678-abcdef01",
            "parentRunId": parent_id, "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:05:00Z", "finishedAt": "2026-12-13T17:08:00Z",
        }))
        self.hub.issues[601]["state"] = "closed"

        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=12), T.live_claim_runs())
        book = T.watch_store_request("board-read", {})
        self.assertIn(parent_task, book["closed"])
        self.assertIn(review_task, book["closed"])
        self.assertEqual(book["closed"][parent_task]["disposition"], "archived")
        self.assertEqual(book["closed"][review_task]["disposition"], "archived")
        self.assertTrue(self.state.data["dispatches"][-1].get("auto_archived"))

    def test_auto_archive_skips_failed_or_open_pr(self):
        # 1) failed run on closed issue: never archived
        self.hub.add_issue(602, state="open")
        out_fail = self.go(602)
        # 2) done run on closed issue WITH an open linked PR (like #385): never archived
        self.hub.add_issue(603, state="open", check="BIN-2203", timeline=[{
            "event": "cross-referenced",
            "source": {"issue": {"html_url": "https://github.com/next-space/qa/pull/284", "state": "open", "pull_request": {}}},
        }])
        out_open_pr = self.go(603)

        (self.runs / (out_fail["runId"] + ".json")).write_text(json.dumps({
            "runId": out_fail["runId"], "taskId": "task-602-fail", "name": out_fail["name"],
            "status": "failed", "dispatchOwner": "auto", "startedAt": "2026-12-13T17:00:00Z",
        }))
        (self.runs / (out_open_pr["runId"] + ".json")).write_text(json.dumps({
            "runId": out_open_pr["runId"], "taskId": "task-603-openpr", "name": out_open_pr["name"],
            "status": "done", "dispatchOwner": "auto", "startedAt": "2026-12-13T17:00:00Z",
        }))
        self.hub.issues[602]["state"] = "closed"
        self.hub.issues[603]["state"] = "closed"

        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=12), T.live_claim_runs())
        book = T.watch_store_request("board-read", {})
        self.assertNotIn("task-602-fail", book["closed"])
        self.assertNotIn("task-603-openpr", book["closed"])

    def test_auto_archive_skips_claimed_parent_or_review_child(self):
        # Dispatch both before settling so neither is reconciled prematurely
        self.hub.add_issue(605, state="open", check="BIN-1008")
        out1 = self.go(605)
        self.hub.add_issue(606, state="open", check="BIN-1009")
        out2 = self.go(606)

        # 1) Parent claimed in SQLite board-update: neither parent nor review child is archived, nor auto_archived set
        p1_id, p1_name, p1_task = out1["runId"], out1["name"], "task-605-parent"
        c1_id, c1_task = "2026-12-13T17-05-00-000Z-detach-605c1111", "task-605-review"
        (self.runs / (p1_id + ".json")).write_text(json.dumps({
            "runId": p1_id, "taskId": p1_task, "name": p1_name,
            "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        (self.runs / (c1_id + ".json")).write_text(json.dumps({
            "runId": c1_id, "taskId": c1_task, "name": p1_name + "-check-11111111-22222222",
            "parentRunId": p1_id, "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:05:00Z", "finishedAt": "2026-12-13T17:08:00Z",
        }))
        T.watch_store_request("board-update", {
            "actor": "main-session",
            "mode": "claim",
            "tasks": [{"id": p1_task, "initialOwner": "auto", "owner": "auto", "claimReason": "人工接手排查"}],
            "reason": "人工接手排查",
        })
        self.hub.issues[605]["state"] = "closed"

        # 2) Review child claimed in SQLite board-update: whole group skipped too
        p2_id, p2_name, p2_task = out2["runId"], out2["name"], "task-606-parent"
        c2_id, c2_task = "2026-12-13T17-05-00-000Z-detach-606c2222", "task-606-review"
        (self.runs / (p2_id + ".json")).write_text(json.dumps({
            "runId": p2_id, "taskId": p2_task, "name": p2_name,
            "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        (self.runs / (c2_id + ".json")).write_text(json.dumps({
            "runId": c2_id, "taskId": c2_task, "name": p2_name + "-check-33333333-44444444",
            "parentRunId": p2_id, "status": "done", "dispatchOwner": "auto", "triageAuto": True,
            "startedAt": "2026-12-13T17:05:00Z", "finishedAt": "2026-12-13T17:08:00Z",
        }))
        T.watch_store_request("board-update", {
            "actor": "main-session",
            "mode": "claim",
            "tasks": [{"id": c2_task, "initialOwner": "auto", "owner": "auto", "claimReason": "复核子单人工跟进"}],
            "reason": "复核子单人工跟进",
        })
        self.hub.issues[606]["state"] = "closed"

        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=12), T.live_claim_runs())
        T.auto_archive_closed_runs(self.state, self.hub, NOW + dt.timedelta(minutes=45), set())
        book = T.watch_store_request("board-read", {})
        for task_id in (p1_task, c1_task, p2_task, c2_task):
            self.assertNotIn(task_id, book["closed"])
        dispatches = {d["issue"]: d for d in self.state.data["dispatches"]}
        self.assertFalse(dispatches[605].get("auto_archived"))
        self.assertFalse(dispatches[606].get("auto_archived"))

    def test_auto_archive_skips_missing_or_non_auto_owner(self):
        # Dispatch all three before settling so none is reconciled prematurely
        self.hub.add_issue(607, state="open", check="BIN-1010")
        out1 = self.go(607)
        self.hub.add_issue(608, state="open", check="BIN-1011")
        out2 = self.go(608)
        self.hub.add_issue(609, state="open", check="BIN-1012")
        out3 = self.go(609)

        # 1) Parent missing dispatchOwner (with human dispatchSession): never archived
        p1_id, p1_name, p1_task = out1["runId"], out1["name"], "task-607-missing-owner"
        (self.runs / (p1_id + ".json")).write_text(json.dumps({
            "runId": p1_id, "taskId": p1_task, "name": p1_name,
            "status": "done", "dispatchSession": "claude-session-123",
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        self.hub.issues[607]["state"] = "closed"

        # 2) Parent is auto, review child missing dispatchOwner: whole group skipped
        p2_id, p2_name, p2_task = out2["runId"], out2["name"], "task-608-parent"
        c2_id, c2_task = "2026-12-13T17-05-00-000Z-detach-608c1111", "task-608-child-no-owner"
        (self.runs / (p2_id + ".json")).write_text(json.dumps({
            "runId": p2_id, "taskId": p2_task, "name": p2_name,
            "status": "done", "dispatchOwner": "auto",
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        (self.runs / (c2_id + ".json")).write_text(json.dumps({
            "runId": c2_id, "taskId": c2_task, "name": p2_name + "-check-55555555-66666666",
            "parentRunId": p2_id, "status": "done",
            "startedAt": "2026-12-13T17:05:00Z", "finishedAt": "2026-12-13T17:08:00Z",
        }))
        self.hub.issues[608]["state"] = "closed"

        # 3) Parent has dispatchOwner=auto but non-auto dispatchSession: skipped
        p3_id, p3_name, p3_task = out3["runId"], out3["name"], "task-609-human-session"
        (self.runs / (p3_id + ".json")).write_text(json.dumps({
            "runId": p3_id, "taskId": p3_task, "name": p3_name,
            "status": "done", "dispatchOwner": "auto", "dispatchSession": "claude-session-456",
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:10:00Z",
        }))
        self.hub.issues[609]["state"] = "closed"

        # dry_run rejects all three before reconcile
        runs = T.read_runs()
        dispatches = {d["issue"]: d for d in self.state.data["dispatches"]}
        self.assertFalse(T.maybe_auto_archive_dispatch(dispatches[607], T.read_run(p1_id), self.hub.issues[607], self.hub, runs, dry_run=True))
        self.assertFalse(T.maybe_auto_archive_dispatch(dispatches[608], T.read_run(p2_id), self.hub.issues[608], self.hub, runs, dry_run=True))
        self.assertFalse(T.maybe_auto_archive_dispatch(dispatches[609], T.read_run(p3_id), self.hub.issues[609], self.hub, runs, dry_run=True))

        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=12), T.live_claim_runs())
        T.auto_archive_closed_runs(self.state, self.hub, NOW + dt.timedelta(minutes=45), set())
        book = T.watch_store_request("board-read", {})
        for task_id in (p1_task, p2_task, c2_task, p3_task):
            self.assertNotIn(task_id, book["closed"])
        for n in (607, 608, 609):
            self.assertFalse(dispatches[n].get("auto_archived"))

        # Direct board-auto-archive fails closed when any task lacks initialOwner=='auto'
        res = T.watch_store_request("board-auto-archive", {
            "tasks": [{"id": "task-auto-a", "initialOwner": "auto"}, {"id": "task-missing-b"}],
            "reason": "test missing initialOwner",
        })
        self.assertEqual(res.get("archived"), [])
        self.assertEqual(res.get("skipped"), "not-auto")
        book2 = T.watch_store_request("board-read", {})
        self.assertNotIn("task-auto-a", book2["closed"])
        self.assertNotIn("task-missing-b", book2["closed"])

    def test_continuous_incident_is_recorded_and_notified_without_dispatch(self):
        import alerts_project

        self.hub.add_issue(611, labels=["severity:critical"], check="BIN-1003")
        self.hub.issues[611]["title"] = "[prod] incident/continuous/example"
        self.assertEqual(self.go(611)["kind"], "held")
        self.assertEqual(self.state.data["tracked"]["611"]["status"], "held")
        self.assertEqual(self.dispatched, [])
        notices = alerts_project.inventory([self.hub.issue(611)], self.state, [], NOW)
        self.assertEqual([row["number"] for row in notices], [611])

        def watch():
            return T.watch_once(hub=self.hub, state=self.state, now=NOW,
                                triage=lambda n, ev: self.go(n, event=ev))

        self.assertEqual(watch(), [])
        self.hub.issues[611]["title"] = "[prod] ordinary alert"
        self.assertEqual(watch()[0][2]["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 1)

    # 2b: triage:hold records without dispatching and preserves critical alerts
    def test_triage_hold_skips_dispatch_without_affecting_critical_alert_and_resumes_when_removed(self):
        self.hub.add_issue(610, labels=["severity:critical", T.L_HOLD], check="BIN-1003")
        out = self.go(610, event="reopened", force=True)
        self.assertEqual(out["kind"], "held")
        self.assertEqual(out["reason"], T.L_HOLD)
        self.assertEqual(self.dispatched, [])
        self.assertEqual(self.hub.issues[610]["state"], "open")
        self.assertIn("severity:critical", self.hub.labels(610))
        self.assertEqual(self.state.data["tracked"]["610"]["status"], "held")

        # Watcher does not re-dispatch while triage:hold remains
        watched = T.watch_once(
            hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=10),
            triage=lambda n, ev: T.triage_issue(
                n, event=ev, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=10),
                dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None,
            ),
        )
        self.assertEqual(watched, [])
        self.assertEqual(self.dispatched, [])

        # Removing triage:hold resumes normal triage on the next watch cycle
        self.hub.remove_label(610, T.L_HOLD)
        watched2 = T.watch_once(
            hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=15),
            triage=lambda n, ev: T.triage_issue(
                n, event=ev, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=15),
                dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None,
            ),
        )
        self.assertEqual(len(watched2), 1)
        self.assertEqual(watched2[0][2]["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 1)

    # 2c: unregistered repo + open PR stops at needs-owner instead of burning t2/t3
    def test_unregistered_repo_with_open_pr_stops_at_needs_owner_no_t2_t3(self):
        self.hub.add_issue(620, product="flowus", env="prod", check="image-gc/tcr", gen="3346")
        out1 = self.go(620)
        self.assertEqual(out1["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 1)

        # t1 opens root-repo PR #826 and fails on unregistered target repo registration gate
        self.hub.add_labels(620, [T.L_PR_OPEN])
        self.hub.timelines[620].append({
            "event": "cross-referenced",
            "source": {"issue": {"html_url": "https://github.com/next-space/nextspace/pull/826", "state": "open", "pull_request": {}}},
        })
        (self.runs / (out1["runId"] + ".json")).write_text(json.dumps({
            "runId": out1["runId"], "name": out1["name"], "status": "failed",
            "startedAt": "2026-12-13T17:00:00Z", "finishedAt": "2026-12-13T17:15:00Z",
            "failureSignal": {
                "category": "executor-capability", "code": "acceptance-gap",
                "raw": "受阻：项目发布目标 fu-prod 缺少仓库 next-space/nextspace 的有效 prod 发布分支登记。",
            },
        }))

        T.reconcile(self.state, self.hub, NOW + dt.timedelta(minutes=20), T.live_claim_runs())
        self.assertIn(T.L_OWNER, self.hub.labels(620))
        self.assertEqual(self.state.data["tracked"]["620"]["status"], "needs-owner")
        self.assertNotIn("next_check", self.state.data["tracked"]["620"])
        self.assertTrue(self.state.data["dispatches"][-1].get("unregistered_repo_pr"))

        # Next watch cycle and direct triage call MUST NOT dispatch t2 or t3 while PR #826 is open
        watched = T.watch_once(
            hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=30),
            triage=lambda n, ev: T.triage_issue(
                n, event=ev, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=30),
                dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None,
            ),
        )
        self.assertEqual(watched, [])
        out2 = T.triage_issue(
            620, hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=35),
            dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None,
        )
        self.assertEqual(out2["kind"], "needs-owner")
        self.assertEqual(out2["reason"], "unregistered-repo-pr")
        self.assertEqual(len(self.dispatched), 1)

        # Once the PR is merged, explicit triage:run can proceed
        self.hub.timelines[620][0]["source"]["issue"]["state"] = "closed"
        self.hub.timelines[620][0]["source"]["issue"]["pull_request"]["merged_at"] = "2026-12-13T17:40:00Z"
        out3 = T.triage_issue(
            620, event="labeled", hub=self.hub, state=self.state, now=NOW + dt.timedelta(minutes=45),
            dispatch_fn=self.dispatch_fn, say_fn=self.say_fn, runs=T.read_runs(), rollouts_fn=lambda p, a: None,
        )
        self.assertEqual(out3["kind"], "dispatch")
        self.assertEqual(len(self.dispatched), 2)


if __name__ == "__main__":
    unittest.main()
