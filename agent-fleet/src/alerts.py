#!/usr/bin/env python3
"""Manage and synchronize the shared GitHub alert inbox."""
import argparse
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = "next-space/alerts"
API = "repos/" + REPO
BASE = Path.home()/".config/alert-hub"

def gh(*args, capture=False):
    command = ["gh", *args]
    return subprocess.check_output(command, text=True) if capture else subprocess.check_call(command)

def api(path, method="GET", data=None):
    args = ["gh","api",path,"--method",method]
    if data is not None:
        args += ["--input","-"]
    result = subprocess.run(args,input=json.dumps(data) if data is not None else None,
                            text=True, capture_output=True, check=True)
    return json.loads(result.stdout) if result.stdout.strip() else None

_labels=None
def ensure_label(name):
    global _labels
    if _labels is None:
        _labels={x["name"] for x in json.loads(gh("label","list","--limit","1000","--json","name","--repo",REPO,capture=True))}
    if name not in _labels:
        gh("label","create",name,"--color","d4c5f9","--force","--repo",REPO)
        _labels.add(name)

def status(number, name):
    label = "status:"+name
    ensure_label(label)
    issue = api(API+"/issues/"+str(number))
    labels = [x["name"] for x in issue["labels"] if not x["name"].startswith("status:")]
    api(API+"/issues/"+str(number),"PATCH",{"labels":labels+[label]})

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None

def read_events(config, after):
    url=config["url"].rstrip("/")
    if not url.startswith("https://"): raise ValueError("HTTPS required")
    req=urllib.request.Request(url+"/v1/events?after="+str(after),
        headers={"Authorization":"Bearer "+config["operator_key"],"User-Agent":"fleet-alerts-sync/1"})
    with urllib.request.build_opener(NoRedirect).open(req,timeout=20) as res:
        return json.load(res)["events"]

def marker_value(body, field):
    match = re.search(r"^"+re.escape(field)+r": (.+)$",body,re.M)
    if not match: raise ValueError("missing issue metadata")
    return match.group(1)

def apply_event(event):
    fp=event["fingerprint"]
    if not re.fullmatch(r"[0-9a-f]{64}",fp): raise ValueError("bad fingerprint")
    tag="fingerprint:"+fp[:32]
    marker="<!-- alert-hub:"+fp+" -->"
    labels=["product:"+event["product"],"env:"+event["environment"],"severity:"+event["severity"],tag]
    for label in labels+["status:open","status:claimed","status:closed"]:
        ensure_label(label)
    issues=api(API+"/issues?state=all&labels="+tag+"&per_page=100")
    matches=[i for i in issues if "pull_request" not in i and marker in (i.get("body") or "")]
    if len(matches)>1: raise ValueError("duplicate issue fingerprint")
    issue=matches[0] if matches else None
    seq=event["seq"]
    if issue and int(marker_value(issue["body"],"- Event sequence"))>=seq:
        return
    if not issue and event["event"]=="resolved":
        return
    firing=event["event"]=="firing"
    if issue:
        body=issue["body"]
        count=int(marker_value(body,"- Occurrences"))+int(firing)
        body=re.sub(r"^- Occurrences: .*", "- Occurrences: "+str(count),body,flags=re.M)
        body=re.sub(r"^- Last seen: .*", "- Last seen: "+event["received"],body,flags=re.M)
        body=re.sub(r"^- Event sequence: .*", "- Event sequence: "+str(seq),body,flags=re.M)
        existing=[l["name"] for l in issue["labels"]]
        keep=[l for l in existing if not l.startswith(("product:","env:","severity:","fingerprint:","status:"))]
        newstate="open" if firing else "closed"
        label="status:closed" if not firing else ("status:claimed" if issue["state"]=="open" and "status:claimed" in existing else "status:open")
        data={"body":body,"state":newstate,"labels":keep+labels+[label]}
        if firing and issue["state"]=="closed": data["assignees"]=[]
        api(API+"/issues/"+str(issue["number"]),"PATCH",data)
    else:
        body="\n".join([marker,"- Product: "+event["product"],"- Environment: "+event["environment"],
                        "- Check: "+event["check"],"- Occurrences: 1","- First seen: "+event["received"],
                        "- Last seen: "+event["received"],"- Event sequence: "+str(seq),"","按产品与检查名查对应监控和 runbook。"])
        api(API+"/issues","POST",{"title":"["+event["product"]+"/"+event["environment"]+"] "+event["check"],"body":body,"labels":labels+["status:open"]})

def save(path,data):
    tmp=path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    os.replace(tmp,path)

def daily(config, cursor):
    # Blank by default; never send to an unconfirmed destination.
    if not config.get("feishu_webhook"): return
    now=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
    day=now.date().isoformat()
    if now.hour<9 or cursor.get("summary_day")==day: return
    counts={}
    page=1
    while True:
        issues=api(API+"/issues?state=open&per_page=100&page="+str(page))
        for issue in issues:
            if "pull_request" in issue: continue
            product=next((l["name"][8:] for l in issue["labels"] if l["name"].startswith("product:")),None)
            if product: counts[product]=counts.get(product,0)+1
        if len(issues)<100: break
        page+=1
    url=config["feishu_webhook"]
    if not url.startswith("https://"): raise ValueError("HTTPS required")
    content="\n".join(["Alerts 待处理："+str(sum(counts.values())),*[k+"："+str(v) for k,v in sorted(counts.items())],"https://github.com/"+REPO+"/issues"])
    req=urllib.request.Request(url,data=json.dumps({"msg_type":"text","content":{"text":content}}).encode(),headers={"Content-Type":"application/json"})
    with urllib.request.build_opener(NoRedirect).open(req,timeout=15) as res:
        result=json.load(res)
    if result.get("code",result.get("StatusCode"))!=0: raise ValueError("summary delivery failed")
    cursor["summary_day"]=day

def sync(base=BASE):
    os.umask(0o077)
    path=base/"sync.json"
    if path.stat().st_mode & 0o077: raise ValueError("private config required")
    config=json.loads(path.read_text())
    state=base/"sync-cursor.json"
    with (base/"sync.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        cursor=json.loads(state.read_text()) if state.exists() else {"seq":0}
        n=0
        # Bound each invocation; next minute continues from committed sequence.
        for _ in range(10):
            rows=read_events(config,cursor["seq"])
            for event in rows:
                if event["seq"]<=cursor["seq"]: raise ValueError("cursor not increasing")
                apply_event(event)
                cursor["seq"]=event["seq"]
                save(state,cursor)
                n+=1
            if len(rows)<100: break
        daily(config,cursor)
        save(state,cursor)
        print("synced",n,"cursor",cursor["seq"])

def main(argv=None):
    p=argparse.ArgumentParser(prog="fleet alerts")
    sub=p.add_subparsers(dest="action",required=True)
    ls=sub.add_parser("list")
    ls.add_argument("--status",choices=["open","closed","all"],default="open")
    ls.add_argument("--product")
    ls.add_argument("--json",action="store_true")
    claim=sub.add_parser("claim");claim.add_argument("id",type=int);claim.add_argument("--run",required=True)
    close=sub.add_parser("close");close.add_argument("id",type=int);close.add_argument("--pr");close.add_argument("--note",default="")
    sub.add_parser("sync")
    a=p.parse_args(argv)
    try:
        if a.action=="sync": sync()
        elif a.action=="list":
            args=["issue","list","--repo",REPO,"--state",a.status,"--limit","1000"]
            if a.product: args += ["--label","product:"+a.product]
            if a.json: args += ["--json","number,title,state,labels,assignees,comments,body,url,updatedAt"]
            gh(*args)
        elif a.action=="claim":
            issue=json.loads(gh("issue","view",str(a.id),"--repo",REPO,"--json","state",capture=True))
            if issue["state"]!="OPEN": raise ValueError("issue not open")
            status(a.id,"claimed")
            gh("issue","edit",str(a.id),"--repo",REPO,"--add-assignee","@me")
            gh("issue","comment",str(a.id),"--repo",REPO,"--body","负责单: "+a.run)
        elif a.action=="close":
            note=a.note
            if a.pr:
                if not re.fullmatch(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+",a.pr): raise ValueError("invalid PR URL")
                pr=json.loads(gh("pr","view",a.pr,"--json","state,mergedAt,url",capture=True))
                if pr["state"]!="MERGED" or not pr["mergedAt"]: raise ValueError("PR not merged")
                note=(note+"\nMerged PR: "+pr["url"]).strip()
            status(a.id,"closed")
            args=["issue","close",str(a.id),"--repo",REPO]
            if note: args += ["--comment",note]
            gh(*args)
    except (OSError,ValueError,KeyError,StopIteration,subprocess.CalledProcessError) as e:
        print("alerts command failed:",type(e).__name__,file=sys.stderr)
        return 1
    return 0

if __name__=="__main__": sys.exit(main())
