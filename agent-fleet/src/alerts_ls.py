"""Read-only incident overview for the shared alert inbox."""
import datetime as dt
import json
import re

from alerts_triage import (
    GitHubNotFound, Hub, SEVERITY_RANK, alert_claims, handling_label, is_critical_severity,
    live_claim_runs, now_utc, parse_alert, parse_ts,
)

TAIPEI = dt.timezone(dt.timedelta(hours=8))
HUB_BOT = "alert-hub-next-space[bot]"
HUB_TRIGGER = re.compile(r"^- 最近一次告警：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC", re.M)
AUTOMATED_NOTE = re.compile(r"^(?:<!--\s*alert-(?:hub|triage)|🤖|(?:自动|AI\s*)分诊|负责单\s*[:：])", re.I)
FIELD_CHECK = r"现场(?:只读)?(?:复检|确认|实测|核实|核查|回读)"
UNVERIFIED_TEXT = re.compile(
    rf"让开|(?:尚未|未|没有)(?:做|完成)?(?:复检|{FIELD_CHECK})|"
    rf"(?:请|待|将|计划|需要|须|建议)(?:先|再|去)?{FIELD_CHECK}|(?:核实|确认|检查)是否已修复"
)
ACTIONS = (
    ("部署排因", r"部署排因|排除本次部署|非(?:本单|本次|近期)(?:变更|部署|发布)引起|\bruled out deployment\b"),
    ("回滚", r"已回滚|回滚完成|\brolled back\b"),
    ("上线验证", r"已.{0,10}上线|发布.{0,10}回读|上线.{0,10}(?:验证|复检)|\bdeployed\b"),
    ("修复完成", r"已修复"),
    ("提交修复", r"(?:修复|关联)\s*PR|\bMerged PR:\s*https://github\.com/|\bopened (?:a )?PR\b"),
    ("现场复检", rf"{FIELD_CHECK}|已实测(?:恢复|核实|确认)|复检结论|\blive recheck\b"),
    ("定因", r"根因(?:定位|确认|查明|结论)|\broot cause (?:found|confirmed)\b"),
)
ACTIONS = [(label, re.compile(pattern, re.I)) for label, pattern in ACTIONS]


def substantive_action(event):
    actor = event.get("user") or event.get("actor") or {}
    login = actor.get("login", "")
    at = parse_ts(event.get("created_at"))
    if not at or not login or actor.get("type") == "Bot" or login.endswith("[bot]"):
        return None
    if event.get("event") == "closed":
        action = "关单"
    elif event.get("event") == "commented":
        body = (event.get("body") or "").strip()
        if AUTOMATED_NOTE.match(body):
            return None
        evidence = [line for line in body.splitlines() if not line.lstrip().startswith(">")
                    and not UNVERIFIED_TEXT.search(line)]
        action = next((label for label, pattern in ACTIONS if any(pattern.search(line) for line in evidence)), None)
    else:
        return None
    return {"actor": login, "at": at, "action": action} if action else None


def latest_trigger(alert, events, health):
    times = []
    for event in events:
        body = event.get("body") or ""
        if (event.get("user") or {}).get("login") == HUB_BOT and body.startswith("<!-- alert-hub-status -->"):
            matched = HUB_TRIGGER.search(body)
            if matched:
                times.append(parse_ts(matched[1] + "+00:00"))
    # Last seen is the hub's last event, which can be a recovery rather than a firing.
    if health == "正在坏" and alert["last_seen"]:
        times.append(alert["last_seen"])
    if alert["occurrences"] == "1" and alert.get("first_seen"):
        times.append(alert["first_seen"])
    return max(filter(None, times), default=None)


def issue_row(issue, events, live_runs, now, forgotten_minutes):
    alert = parse_alert(issue)
    labels = [label["name"] for label in issue.get("labels", [])]

    def label_value(prefix):
        return next((label[len(prefix):] for label in labels if label.startswith(prefix)), None)

    # Keep manual issues visible even if they lack the alert-hub payload.
    alert = alert or {
        "number": issue["number"], "state": issue["state"], "title": issue["title"], "labels": labels,
        "product": label_value("product:"), "env": label_value("env:"), "severity": label_value("severity:"),
        "last_seen": None, "occurrences": None,
    }
    opened = parse_ts(issue.get("created_at"))
    closed = parse_ts(issue.get("closed_at")) if issue["state"] == "closed" else None
    reopens = [event for event in events if event.get("event") == "reopened"]
    cycle = max(filter(None, [opened, *(parse_ts(event.get("created_at")) for event in reopens)]), default=None)
    age = max(0, int(((closed or now) - cycle).total_seconds())) if cycle else None
    last_action = max(filter(None, map(substantive_action, events)), key=lambda action: action["at"], default=None)
    claims = [] if closed else alert_claims(alert, live_runs)
    active_labels = {handling_label(run["name"]) for run in claims if run.get("name")}
    active_labels.update(handling_label(run["runId"]) for run in claims)
    recorded = {label for label in labels if label.startswith("handling:")}
    offline = sorted(label.split(":", 1)[1] for label in recorded - active_labels)
    assignees = [actor["login"] for actor in issue.get("assignees", [])]
    critical = is_critical_severity(alert)
    threshold = forgotten_minutes if forgotten_minutes is not None else (30 if critical else 120)
    activity = max(filter(None, (cycle, last_action and last_action["at"])), default=None)
    forgotten = not closed and activity and now - activity >= dt.timedelta(minutes=threshold)
    health = ("已关闭" if closed else "已恢复待关" if "status:recovering" in labels
              else "待复检" if "status:fixed-awaiting-verification" in labels
              else "正在坏" if alert["last_seen"] else "未知")
    status = ("已关闭" if closed else "被遗忘" if forgotten else "处理中" if claims else "无人处理")
    count = alert["occurrences"]
    repeats = max(0, int(count) - 1) if str(count).isdigit() else None
    return {
        "number": alert["number"], "product": alert["product"], "environment": alert["env"],
        "title": alert["title"], "severity": alert["severity"], "first_opened_at": opened,
        "latest_trigger_at": latest_trigger(alert, events, health), "opened_this_time_at": cycle, "age_seconds": age,
        "reopens": len(reopens), "repeated_triggers": repeats, "last_action": last_action,
        "claims": [{"name": run.get("name") or run["runId"], "status": run["status"]} for run in claims],
        "offline_claims": offline, "assignees": assignees, "health": health, "status": status,
        "needs_owner": "needs-owner" in labels,
    }


def issue_activity(hub, number):
    try:
        return hub.timeline(number)
    except GitHubNotFound:
        events = hub.issue_events(number)
        comments = hub.comments(number)
        return events + [{**comment, "event": "commented"} for comment in comments]


def list_rows(*, recent_closed=False, forgotten_minutes=None, hub=None, now=None, live_runs=None):
    hub = hub or Hub()
    now = now or now_utc()
    live_runs = live_claim_runs() if live_runs is None else live_runs
    open_issues, _, _ = hub.list_open()
    issues = {issue["number"]: issue for issue in open_issues}
    if recent_closed:
        cutoff = now - dt.timedelta(hours=24)
        for issue in hub.list_closed_since(cutoff):
            opened, closed = parse_ts(issue.get("created_at")), parse_ts(issue.get("closed_at"))
            if opened and closed and cutoff <= opened <= closed <= now:
                issues.setdefault(issue["number"], issue)
    rows = [issue_row(issue, issue_activity(hub, issue["number"]), live_runs, now, forgotten_minutes)
            for issue in issues.values()]
    return sorted(rows, key=lambda row: (row["status"] == "已关闭",
                                         row["status"] != "被遗忘" and row["severity"] not in {"critical", "outage"},
                                         -SEVERITY_RANK.get(row["severity"], 0), row["status"] != "被遗忘",
                                         -(row["age_seconds"] or 0), row["number"]))


def display_time(value):
    return value.astimezone(TAIPEI).strftime("%Y-%m-%d %H:%M") if value else "未知"


def display_age(value):
    if value is None:
        return "未知"
    hours, minutes = divmod(value // 60, 60)
    days, hours = divmod(hours, 24)
    return ("%d天 " % days if days else "") + ("%d小时 " % hours if hours else "") + "%d分" % minutes


def table_cells(row):
    action = row["last_action"]
    handled = f"{action['actor']} {display_time(action['at'])} {action['action']}" if action else "未见实质处理"
    names = {"running": "在跑", "waiting": "在线等待", "parked": "在线等待", "queued": "在线排队"}
    claim = [f"{run['name']}（{names.get(run['status'], run['status'])}）" for run in row["claims"]]
    claim.extend(f"{name}（未见在线）" for name in row["offline_claims"])
    claim.extend(f"{name}（指派）" for name in row["assignees"])
    return [f"#{row['number']}", f"{row['product'] or '未知'}/{row['environment'] or '未知'}",
            row["severity"] or "未知", row["health"], row["status"] + ("·待负责人" if row["needs_owner"] else ""),
            display_time(row["first_opened_at"]), display_time(row["latest_trigger_at"]), display_age(row["age_seconds"]),
            f"{row['reopens']}/{row['repeated_triggers'] if row['repeated_triggers'] is not None else '未知'}",
            handled, "、".join(claim) or "无", row["title"]]


def print_rows(rows, as_json=False):
    if as_json:
        print(json.dumps(rows, ensure_ascii=False, indent=2, default=lambda value: value.isoformat()))
        return
    print("编号 | 产品/环境 | 严重度 | 告警情况 | 处理状态 | 首次开单（台北） | 最近触发（台北） | 本轮放置 | 重开/重复触发 | 最近实质处理（台北） | 认领 | 标题")
    for row in rows:
        print(" | ".join(re.sub(r"[\x00-\x1f\x7f|]+", " ", cell) for cell in table_cells(row)))
