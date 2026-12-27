#!/usr/bin/env python3
"""Manage the shared GitHub alert inbox."""
import argparse
import json
import os
import re
import time
import base64
import secrets
import subprocess
import sys
import urllib.request
from pathlib import Path

from alerts_ls import list_rows, print_rows
from alerts_triage import GitHubIssuesReadError

REPO = "next-space/alerts"
API = "repos/" + REPO
BASE = Path.home()/".config/alert-hub"
CLIENT_UA = "alert-hub-client/1"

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

def registry():
    record=api(API+"/contents/products.yaml")
    # Registry uses JSON subset of YAML: no arbitrary YAML tags or dependency.
    return json.loads(base64.b64decode(record["content"])),record["sha"]

def save(path,data):
    tmp=path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    os.replace(tmp,path)

def onboard_product(a):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}",a.product): raise ValueError("invalid product")
    products,sha=registry()
    entry=products.get(a.product,{"repo":a.repo,"checks":[{"name":"recheck","argv":[x]} for x in a.check],"auto_fix":[]})
    if not entry["repo"]: raise ValueError("repo required for new product")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+",entry["repo"]): raise ValueError("invalid repo")
    os.umask(0o077);BASE.mkdir(mode=0o700,parents=True,exist_ok=True)
    hub=json.loads((BASE/"sync.json").read_text())
    path=BASE/(a.product+".json")
    if not path.exists(): save(path,{"url":hub["url"],"token":secrets.token_urlsafe(32)})
    if path.stat().st_mode & 0o077: raise ValueError("private config required")
    config=json.loads(path.read_text())
    secret="WRITE_"+a.product.upper().replace("-","_")
    result=subprocess.run(["wrangler","secret","put",secret,"--name","alert-hub"],input=config["token"],text=True,capture_output=True)
    if result.returncode: raise ValueError("secret setup failed")
    if a.product not in products:
        products[a.product]=entry
        api(API+"/contents/products.yaml","PUT",{"message":"Register "+a.product,"sha":sha,"content":base64.b64encode(json.dumps(products,ensure_ascii=False,indent=2).encode()).decode()})
    event={"product":a.product,"environment":"test","check":"onboarding/selfcheck","severity":"info","event":"firing","summary":"onboard selfcheck","event_id":"onboard-"+str(int(time.time()))}
    req=urllib.request.Request(config["url"]+"/v1/ingest/generic",data=json.dumps(event).encode(),headers={"Authorization":"Bearer "+config["token"],"Content-Type":"application/json","User-Agent":CLIENT_UA})
    with urllib.request.build_opener(NoRedirect).open(req,timeout=20) as r: print("selfcheck receipt",json.load(r))
    print("POST "+config["url"]+"/v1/ingest/generic; private producer configuration:",path)
    print("Required request headers: User-Agent: "+CLIENT_UA+"; Authorization: Bearer <private product key>; Content-Type: application/json")
    print("Example: curl --fail-with-body -X POST "+config["url"]+"/v1/ingest/generic -H 'User-Agent: "+CLIENT_UA+"' -H \"Authorization: Bearer $ALERT_HUB_TOKEN\" -H 'Content-Type: application/json' --data-binary @event.json")

def release_claims(number):
    """Drop handling:*, triage:claimed and stale triage:pr-open labels once the alert is closed (best effort)."""
    try:
        labels=[x["name"] for x in api(API+"/issues/"+str(number))["labels"]]
        stale=[x for x in labels if x.startswith("handling:") or x in ("triage:claimed","triage:pr-open")]
        if stale: api(API+"/issues/"+str(number),"PATCH",{"labels":[x for x in labels if x not in stale]})
    except (subprocess.CalledProcessError,KeyError,TypeError,ValueError,OSError):
        pass

def close_generation(number, generation, sequence, note):
    """Close only the hub event that was verified."""
    from alerts_triage import State, parse_alert

    endpoint = API + "/issues/" + str(number)
    with State().locked(save=False):
        before = parse_alert(api(endpoint), managed=True)
        if not before or before["generation"] != generation or before["sequence"] != sequence:
            raise ValueError("alert generation or event sequence no longer matches verification; triage again")
        if before["state"] == "closed":
            return
        api(endpoint, "PATCH", {"state": "closed", "state_reason": "completed"})
        after = parse_alert(api(endpoint), managed=True)
        if not after:
            raise ValueError("could not verify alert state after close")
        if after["generation"] != generation or after["sequence"] != sequence:
            if after["state"] == "closed":
                api(endpoint, "PATCH", {"state": "open"})
            raise ValueError("alert changed during close")
        if after["state"] != "closed":
            raise ValueError("alert reopened during close")
        api(endpoint + "/comments", "POST", {"body": f"Verified generation {generation}, event {sequence}\n\n{note}"})


def merged_pr(url):
    if not re.fullmatch(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+",url):
        raise ValueError("invalid PR URL")
    pr=json.loads(gh("pr","view",url,"--json","state,mergedAt,url",capture=True))
    if pr["state"]!="MERGED" or not pr["mergedAt"]: raise ValueError("PR not merged")
    return pr

def triage_main(argv):
    """fleet alerts triage run|watch|labels|state: automatic triage (see alerts_triage.py)."""
    import importlib.util
    spec=importlib.util.spec_from_file_location("alerts_triage",Path(__file__).with_name("alerts_triage.py"))
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.main(argv)

def main(argv=None):
    raw=sys.argv[1:] if argv is None else list(argv)
    if raw and raw[0]=="triage": return triage_main(raw[1:])
    p=argparse.ArgumentParser(prog="fleet alerts")
    sub=p.add_subparsers(dest="action",required=True)
    sub.add_parser("triage",help="automatic triage: run N | watch | labels | state (fleet alerts triage --help)")
    digest = sub.add_parser("digest", help="本项目登记的告警清单")
    digest.add_argument("--project", default=".")
    digest.add_argument("--changes", action="store_true", help="只显示自上次 --changes 以来的变化")
    overview = sub.add_parser("ls", help="只读列出未关告警、实质处理和认领状态")
    overview.add_argument("--recent-closed", action="store_true", help="也列出过去 24 小时内开单并关闭的告警")
    overview.add_argument("--forgotten-minutes", type=int, metavar="MIN", help="被遗忘阈值，默认 critical/outage 30 分钟，其他 120 分钟")
    overview.add_argument("--json", action="store_true")
    ls=sub.add_parser("list")
    ls.add_argument("--status",choices=["open","closed","all"],default="open")
    ls.add_argument("--product")
    ls.add_argument("--json",action="store_true")
    claim=sub.add_parser("claim");claim.add_argument("id",type=int);claim.add_argument("--run",required=True)
    close=sub.add_parser("close");close.add_argument("id",type=int);close.add_argument("--pr");close.add_argument("--generation");close.add_argument("--sequence");close.add_argument("--evidence",required=True)
    merge=sub.add_parser("merge");merge.add_argument("dup",type=int);merge.add_argument("--into",type=int,required=True)
    onboard=sub.add_parser("onboard");onboard.add_argument("product");onboard.add_argument("--repo");onboard.add_argument("--check",action="append",default=[])
    fixed=sub.add_parser("fixed");fixed.add_argument("id",type=int);fixed.add_argument("--pr",required=True)
    reopen=sub.add_parser("reopen");reopen.add_argument("id",type=int);reopen.add_argument("--evidence",required=True)
    a=p.parse_args(argv)
    try:
        if a.action == "digest":
            from alerts_project import digest
            digest(a.project, a.changes)
        elif a.action == "ls":
            if a.forgotten_minutes is not None and a.forgotten_minutes < 1:
                overview.error("--forgotten-minutes 须为正整数")
            print_rows(list_rows(recent_closed=a.recent_closed, forgotten_minutes=a.forgotten_minutes), a.json)
        elif a.action=="list":
            args=["issue","list","--repo",REPO,"--state",a.status,"--limit","1000"]
            if a.product: args += ["--label","product:"+a.product]
            if a.json: args += ["--json","number,title,state,labels,assignees,comments,body,url,updatedAt"]
            gh(*args)
        elif a.action=="merge":
            if a.dup<=0 or a.into<=0 or a.dup==a.into: raise ValueError("invalid issue pair")
            config_path=BASE/"sync.json"
            if config_path.stat().st_mode & 0o077: raise ValueError("private config required")
            config=json.loads(config_path.read_text())
            url=config["url"].rstrip("/")
            if not url.startswith("https://"): raise ValueError("HTTPS required")
            req=urllib.request.Request(url+"/v1/merge",data=json.dumps({"dup":a.dup,"root":a.into}).encode(),headers={"Authorization":"Bearer "+config["operator_key"],"Content-Type":"application/json","User-Agent":"fleet-alerts-operator/1"})
            with urllib.request.build_opener(NoRedirect).open(req,timeout=20) as response:
                result=json.load(response)
            if not result.get("accepted") or result.get("state")=="rejected": raise ValueError("merge rejected")
            print("merge",result["state"],"("+str(a.dup)+" -> "+str(a.into)+")")
        elif a.action=="onboard":
            onboard_product(a)
        elif a.action=="claim":
            issue=json.loads(gh("issue","view",str(a.id),"--repo",REPO,"--json","state",capture=True))
            if issue["state"]!="OPEN": raise ValueError("issue not open")
            status(a.id,"investigating")
            gh("issue","edit",str(a.id),"--repo",REPO,"--add-assignee","@me")
            # Convention shared with automatic triage: handling:<run> tells everyone else to step aside.
            label=("handling:"+a.run)[:50]
            gh("label","create",label,"--repo",REPO,"--color","fef2c0","--description","有人或某个任务正在处理这张告警；冒号后是单名","--force")
            gh("issue","edit",str(a.id),"--repo",REPO,"--add-label",label)
            gh("issue","comment",str(a.id),"--repo",REPO,"--body","负责单: "+a.run)

        elif a.action=="fixed":
            pr=merged_pr(a.pr)
            issue=api(API+"/issues/"+str(a.id))
            if issue["state"]=="closed":
                # GitHub may close issues through a linked PR; explicit verification is still needed.
                gh("issue","reopen",str(a.id),"--repo",REPO)
            status(a.id,"fixed-awaiting-verification")
            gh("issue","comment",str(a.id),"--repo",REPO,"--body","Merged PR: "+pr["url"]+"; awaiting live verification")
        elif a.action=="reopen":
            if not a.evidence.strip(): raise ValueError("evidence required")
            issue=api(API+"/issues/"+str(a.id))
            if issue["state"]=="closed": gh("issue","reopen",str(a.id),"--repo",REPO)
            status(a.id,"pending")
            gh("issue","comment",str(a.id),"--repo",REPO,"--body","Reopened: "+a.evidence)
        elif a.action=="close":
            note=a.evidence.strip()
            if not note: raise ValueError("evidence required")
            if a.pr:
                pr=merged_pr(a.pr)
                note=(note+"\nMerged PR: "+pr["url"]).strip()
            if a.generation is not None or a.sequence is not None:
                if not all(value and re.fullmatch(r"[1-9][0-9]*", value, re.ASCII)
                           for value in (a.generation, a.sequence)):
                    raise ValueError("--generation and --sequence must be positive integers supplied together")
                close_generation(a.id, a.generation, a.sequence, note)
            else:
                if os.environ.get("FLEET_TRIAGE_DISPATCH") == "1":
                    raise ValueError("automatic triage close requires --generation and --sequence")
                status(a.id,"closed")
                release_claims(a.id)
                args=["issue","close",str(a.id),"--repo",REPO]
                if note: args += ["--comment",note]
                gh(*args)


    except GitHubIssuesReadError as e:
        print(e, file=sys.stderr)
        return e.returncode
    except (OSError,ValueError,KeyError,StopIteration,RuntimeError,subprocess.SubprocessError) as e:
        reason = str(e) if isinstance(e, ValueError) and a.action in ("close", "digest") else type(e).__name__
        print("alerts command failed:",reason,file=sys.stderr)
        return 1
    return 0

if __name__=="__main__": sys.exit(main())
