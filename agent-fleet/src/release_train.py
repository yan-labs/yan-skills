"""Offline release rehearsal. One tick consumes one fresh, complete lane snapshot."""
import json
import sqlite3
import sys
from contextlib import closing

HIGH = {"migration", "billing", "delete", "login", "high"}


def tick(path, project, event):
    if project.get("mode") != "rehearsal":
        return []
    lane = event["lane"]
    route = project["lanes"][lane]
    key = json.dumps([project["name"], lane])
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS lanes (id TEXT PRIMARY KEY, state TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS history (lane TEXT, seq INTEGER, records TEXT)")
        row = db.execute("SELECT state FROM lanes WHERE id=?", (key,)).fetchone()
        state = json.loads(row[0]) if row else dict(seq=-1, now=-1, live=event["base"],
                                                   blocked=[], active=None, prep=None)
        if event["seq"] <= state["seq"] or event["now"] < state["now"]:
            return []
        state.update(seq=event["seq"], now=event["now"])
        lines = []
        advance(state, route, event, lines)
        db.execute("INSERT OR REPLACE INTO lanes VALUES (?,?)", (key, json.dumps(state)))
        if lines:
            db.execute("INSERT INTO history VALUES (?,?,?)", (key, event["seq"], json.dumps(lines)))
        return lines


def advance(s, route, e, lines):
    now, head, changes = e["now"], e["head"], e["changes"]
    active = s["active"]

    def log(step, train, eta=None):
        people = "、".join(c["owner"] + "/" + c["id"] for c in train["changes"])
        wait = "待定" if eta is None else f"最早第 {eta} 分钟"
        lines.append(dict(lane=e["lane"], minute=now, step=step, head=train["head"],
                          changes=train["changes"], next=eta,
                          text=f'{e["lane"]} {people}，{step}，下一班{wait}'))

    if active:
        health = e.get("health", {})
        if health.get("head") != active["head"] or e["base"] != active["head"]:
            health = {}
        bad = health.get("bad")
        confirmed = (health.get("sameWindow") is True and
                     health.get("newRate", 0) > health.get("oldRate", float("inf"))
                     and health.get("attributed") is True)
        if health.get("ongoingHarm") is True or confirmed or health.get("smoke") is False:
            s["investigate"] = active["head"]
            if confirmed and bad in [c["id"] for c in active["changes"]]:
                del s["investigate"]
                s["blocked"].append(bad)
            s.update(live=active["base"], active=None, prep=None, rejected=active["head"])
            log("模拟流水线退回 " + s["live"], active)
            return
        if now >= active["end"] and health.get("smoke") is True and health.get("stable") is True:
            log("自测观察通过，收尾", active, now if changes else None)
            s["active"] = active = None
        else:
            log("观察中" if now < active["end"] else "等待自测和稳定结论", active,
                active["end"] if changes and now < active["end"] else None)

    # The whole delta travels together. Removing a name cannot remove merged code.
    ids = [c["id"] for c in changes]
    if s["prep"] and (head != s["prep"]["head"] or changes != s["prep"]["changes"]):
        log("分支变化，撤销旧准备", s["prep"])
        s["prep"] = None
    if s.get("investigate"):
        if e.get("investigated") != s["investigate"]:
            log("等待退回后归因", e)
            return
        del s["investigate"]
    if not changes or head == s["live"]:
        return
    if (not head or not s["live"] or e["base"] != s["live"] or head == s.get("rejected")
            or e["branch"] != route["branch"] or e.get("ancestor") is not True
            or e.get("complete") is not True or len(set(ids)) != len(ids)
            or any(not c["owner"] or not c["id"] or c["id"] in s["blocked"]
                   or c.get("merged") is not True or c.get("green") is not True
                   or c["ready"] > now or c["risk"] not in HIGH | {"normal"}
                   or not isinstance(c["db"], bool) for c in changes)):
        s["prep"] = None
        log("等待合规分支头和检查", e)
        return
    if len(changes) > 1 and any(c["db"] or c["risk"] in HIGH for c in changes):
        s["prep"] = None
        log("等待上游拆开高风险改动", e)
        return
    prod = route["environment"] == "production"
    if route["environment"] not in ("production", "test") or not route["pipeline"]:
        raise ValueError("缺少演练环境或流水线登记")
    if route["build"] < 0 or (prod and route["stage"] < 0) or route["observe"] <= 0:
        raise ValueError("演练时长不合法")
    if not s["prep"]:
        s["prep"] = dict(head=head, base=s["live"], changes=changes,
                         ready=now + route["build"] + (route["stage"] if prod else 0))
        log("模拟打包" + ("和预发" if prod else ""), s["prep"],
            max(s["prep"]["ready"], active["end"] if active else now))
    train = s["prep"]
    if active or now < train["ready"]:
        return
    if e.get("built") != head or (prod and (e.get("verified") != head or e.get("approved") != head)):
        log("等待构建检查、预发验证或批准", train)
        return
    train["end"] = now + route["observe"]
    s.update(live=head, active=train, prep=None)
    log("模拟上线，开始自测观察", train, train["end"])


if __name__ == "__main__":
    with open(sys.argv[1]) as config:
        project = json.load(config)
    if project.get("mode") == "rehearsal":
        for line in sys.stdin:
            for record in tick(sys.argv[2], project, json.loads(line)):
                print(json.dumps(record, ensure_ascii=False), flush=True)
