"""Project subscriptions, human-readable incident summaries and mailbox delivery."""
import hashlib
import json
import os
import re
import runpy
from pathlib import Path

import alerts_triage as triage
import mini
from alerts_ls import display_age, issue_activity, issue_row

PRODUCTS = sorted({*triage.DEPLOY_PROJECTS, "quant-lab"})
GROUPS = ("要主对话处理", "程序正在修", "已恢复待确认")
SEVERITY = {"critical": "严重", "outage": "整体不可用", "warning": "警告", "info": "提示"}


def subscription(path):
    path = Path(path).expanduser().resolve()
    for root in (path, *path.parents):
        if root == Path.home().resolve():
            break
        config = root / ".agent-fleet/project.json"
        if config.is_file():
            doc = json.loads(config.read_text())
            if not isinstance(doc, dict):
                raise ValueError(f"{config} 必须是 JSON 对象")
            if "alerts" not in doc:
                break
            alerts = doc["alerts"]
            products = alerts.get("products") if isinstance(alerts, dict) else None
            if not isinstance(products, list) or not all(isinstance(p, str) for p in products):
                raise ValueError(f"{config} 的 alerts.products 必须是产品名数组，可选 {'、'.join(PRODUCTS)}")
            unknown = sorted(set(products).difference(PRODUCTS))
            if unknown:
                raise ValueError(f"未知告警产品 {'、'.join(unknown)}，alerts.products 可选 {'、'.join(PRODUCTS)}")
            return root, sorted(set(products))
        if (root / ".agent-fleet").is_dir() or (root / ".rankup").is_dir() or (root / ".git").exists():
            break
    return path, []


def problem(title, alert):
    title = re.sub(r"^\[[^]]+/[^]]+\]\s*", "", " ".join(title.split()))
    if not alert:
        return title
    check = alert["check"]
    names = {
        "billing/balance-runway": "预计余额不足",
        "ops/fra-chat-sessions": "法兰克福聊天会话数异常",
        "image-gc/ecr": "镜像清理异常",
        "FU-1012": "沙箱地址同步超时",
        "FU-1004": "入口自动切换异常",
        "OPS-2004": "监控数据未及时更新",
        "BIN-3103": "清理任务数据过期",
        "BIN-7001": "支付检查异常",
    }
    if "error_type=withdraw_merchant_balance_low" in alert["diagnosis"]:
        return "提现商户余额不足"
    for code, text in names.items():
        if check == code or check.startswith(code + "/"):
            return f"{text}（{title}）"
    return title


def describe(issue, state, live, now, events=()):
    row = issue_row(issue, events, live, now, None)
    number = row["number"]
    alert = triage.parse_alert(issue)
    gen = alert["generation"] if alert else "0"
    labels = {item["name"] for item in issue.get("labels", [])}
    records = [d for d in state.data["dispatches"] if d["issue"] == number and str(d.get("gen")) == gen]
    workers = {c["name"] for c in row["claims"]}
    workers.update(d["name"] for d in records if not d.get("settled"))
    tracked = state.data["tracked"].get(str(number), {})
    status = tracked.get("status") if tracked.get("gen") == gen else None
    reasons = []
    critical = row["environment"] == "prod" and triage.is_critical_severity(row)
    if len(state.incomplete_tasks(number, gen)) >= 2:
        reasons.append("自动修复至少两次未恢复")
    # A new claim can precede removal of the previous attempt's needs-owner label.
    if triage.OWNER_BLOCKERS & labels or (not workers and (row["needs_owner"] or status == "needs-owner")):
        reasons.append("需裁定")
    recovered = row["health"] in ("已恢复待关", "待复检")
    group = 2 if recovered else 1 if workers else 0
    owner = "、".join(sorted(workers) or row["assignees"]) or ("程序排队中" if triage.L_QUEUED in labels else "无人接手")
    release = next((d.get("deploy") or d["name"] for d in reversed(records)
                    if d.get("deploy") or d.get("kind") == "forward"), None)
    link = ("已排除本次上线" if triage.L_RULED_OUT in labels else
            f"疑似在 {release} 上线后出现" if release else
            "疑似与上线有关" if triage.L_DEPLOY in labels else "上线关联未知")
    severity = SEVERITY.get(row["severity"], "严重程度未知")
    env = {"prod": "生产", "test": "测试", "staging": "预发布"}.get(row["environment"], row["environment"] or "环境未知")
    title = problem(row["title"], alert)
    prefix = f'#{number} {row["product"]} {env} {severity} {title}'
    suffix = f'{owner} · {link}'
    if reasons:
        suffix += " · " + "、".join(reasons)
    key = f'{number}/{gen}/{env}/{row["severity"]}/{",".join(reasons)}'
    return dict(product=row["product"], number=number, group=group, key=key, prefix=prefix, suffix=suffix,
                age=display_age(row["age_seconds"]), notify=bool((critical or reasons) and group == 0))


def product(issue):
    labels = [l["name"][8:] for l in issue.get("labels", []) if l["name"].startswith("product:")]
    return labels[0] if len(labels) == 1 else None


def inventory(issues, state, live, now):
    notices = []
    for issue in issues:
        if "pull_request" in issue or not product(issue):
            continue
        row = describe(issue, state, live, now)
        if row["notify"] and row["product"] == product(issue):
            notices.append(row)
    return notices


def read_state():
    state = triage.State()
    state.load()
    return state


def notice_events(project, products, notices):
    events = []
    for row in notices:
        if row["product"] not in products:
            continue
        event = hashlib.sha256(json.dumps([project, row["product"], row["key"]]).encode()).hexdigest()
        events.append(dict(id=event, run=f'告警 #{row["number"]}', kind="dispatch-alert",
                           summary=f'{row["prefix"]} · {row["suffix"]}。请查 fleet alerts digest'))
    return events


def mailbox(db, project, products):
    events = notice_events(project, products, read_state().data.get("project_notices", []))
    return [e for e in events if db.execute("INSERT OR IGNORE INTO dispatch_wait_seen VALUES (?,?)",
                                          ("project-alerts", e["id"])).rowcount]


def pickup(store, root, products):
    if not products or any(os.environ.get(k) for k in ("FLEET_SLOT_RUN_ID", "FLEET_DETACHED_RUN_ID", "FLEET_PARENT_RUN_ID")):
        return []
    project = store["seat_for"](root) or str(root)
    return store["request"]("project-alerts", dict(project=project, products=products), remote=store["remote_machine"]())


def digest_rows(products):
    hub = triage.Hub()
    issues, _, _ = hub.list_open()
    live = triage.live_claim_runs()
    state = read_state()
    rows = []
    for issue in issues:
        if "pull_request" in issue or product(issue) not in products:
            continue
        events = issue_activity(hub, issue["number"])
        row = describe(issue, state, live, triage.now_utc(), events)
        if row["product"] == product(issue):
            rows.append(row)
    return rows


def digest(path, changes):
    root, products = subscription(path)
    if not products:
        return
    # Run reads beside the dispatch ledger so Book sees the Mini's live repairs too.
    if mini.REMOTE_BIN and not mini.on_mini() and not os.environ.get("ALERT_TRIAGE_STATE_DIR"):
        store = runpy.run_path(str(Path(__file__).with_name("watch-store.py")))
        rows = store["request"]("project-rows", {"products": products}, remote=store["remote_machine"]())
    else:
        rows = digest_rows(products)
    closed = []
    if changes:
        key = hashlib.sha256(json.dumps([str(root), products]).encode()).hexdigest()
        cache = triage.State().dir / f"digest-{key}.json"
        previous = json.loads(cache.read_text()) if cache.exists() else {}
        current = {str(r["number"]): {k: v for k, v in r.items() if k != "age"} for r in rows}
        rows = [r for r in rows if previous.get(str(r["number"])) != current[str(r["number"])]]
        closed = [r["prefix"] + " · 已移出未关清单" for n, r in previous.items() if n not in current]
        tmp = cache.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(current))
        tmp.replace(cache)
    for index, heading in enumerate(GROUPS):
        lines = [f'{r["prefix"]} · 本轮持续 {r["age"]} · {r["suffix"]}' for r in rows if r["group"] == index]
        if lines:
            print(heading, *lines, sep="\n")
    for line in closed:
        print(line)
