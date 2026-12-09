#!/usr/bin/env python3
"""GitHub-backed alert handling; hub API used only to onboard producers."""
import argparse,json,os,re,subprocess,sys
from pathlib import Path
import urllib.error,urllib.request
REPO="yan-labs/alerts"
STATES=["待核实","处理中","已修复待验证","已关闭"]
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None
def gh(*args,capture=False):
    return subprocess.check_output(["gh",*args],text=True) if capture else subprocess.check_call(["gh",*args])
def config():
    path=Path.home()/".config/alert-hub/operator.json"
    if path.stat().st_mode&0o077:raise ValueError("private config required")
    c=json.loads(path.read_text())
    if not c["url"].startswith("https://"):raise ValueError("HTTPS required")
    return c
def call(c,path,payload):
    q=urllib.request.Request(c["url"].rstrip("/")+path,data=json.dumps(payload).encode(),headers={"Authorization":"Bearer "+c["token"],"Content-Type":"application/json"})
    with urllib.request.build_opener(NoRedirect).open(q,timeout=15) as r:return json.load(r)
def onboard(args):
    c=config()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}",args.product) or args.product=="operator":raise ValueError("invalid product")
    folder=Path.home()/".config/alert-hub";folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    target=folder/(args.product+".json")
    if target.exists() and not args.rotate:raise ValueError("local product config already exists")
    result=call(c,"/v1/products",{"product":args.product,"rotate":args.rotate})
    temp=folder/("."+args.product+".new")
    with os.fdopen(os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"w") as f:
        json.dump({"url":c["url"],"token":result["token"]},f);f.flush();os.fsync(f.fileno())
    os.replace(temp,target)
    print("Product:",args.product,"key suffix:",result["suffix"],"private config:",target)
    print("POST",c["url"].rstrip("/")+"/v1/ingest/generic")
    print("Use Authorization: Bearer <key from private config>; JSON product, environment, check, severity, summary, event, event_id.")
    print("SNS: deploy examples/sns-relay.py as Lambda with topic-restricted invocation; same HTTPS endpoint.")
    print("Feishu: replace sender with authenticated JSON POST; do not swap URL alone.")
def status(id,state,run=None):
    # Project is the canonical board; status label is a durable fallback and query filter.
    d=json.loads(gh("issue","view",str(id),"--repo",REPO,"--json","labels",capture=True))
    keep=[l["name"] for l in d["labels"] if l["name"].startswith("status:")]
    old=[x for x in keep if x!="status:"+state]
    gh("label","create","status:"+state,"--repo",REPO,"--force","--color","D4C5F9",capture=True)
    args=["issue","edit",str(id),"--repo",REPO,"--add-label","status:"+state]
    for label in old:args+=["--remove-label",label]
    gh(*args)
    if run:
        gh("issue","comment",str(id),"--repo",REPO,"--body","负责单: "+run)
    # When project configuration exists, edit the exact linked item, never another board.
    path=Path.home()/".config/alert-hub/project.json"
    if path.exists():
        p=json.loads(path.read_text())
        item=json.loads(gh("api","graphql","-f", 'query=query($number:Int!){repository(owner:"yan-labs",name:"alerts"){issue(number:$number){id projectItems(first:50){nodes{id project{id}}}}}}',"-F","number="+str(id),capture=True))["data"]["repository"]["issue"]
        found=next((x for x in item["projectItems"]["nodes"] if x["project"]["id"]==p["id"]),None)
        if not found:raise ValueError("issue is not in Alerts project")
        gh("project","item-edit","--id",found["id"],"--project-id",p["id"],"--field-id",p["status_field"],"--single-select-option-id",p["statuses"][state])
        if run and p.get("run_field"):gh("project","item-edit","--id",found["id"],"--project-id",p["id"],"--field-id",p["run_field"],"--text",run)
def main():
    p=argparse.ArgumentParser(prog="fleet alerts");sub=p.add_subparsers(dest="action",required=True)
    ls=sub.add_parser("list");ls.add_argument("--status",choices=["open","closed","all"],default="open");ls.add_argument("--product");ls.add_argument("--severity");ls.add_argument("--json",action="store_true")
    for name in ("show","ack","close","state"):
        s=sub.add_parser(name);s.add_argument("id",type=int)
        if name in ("ack","state"):s.add_argument("--run")
        if name=="state":s.add_argument("status",choices=STATES)
        if name=="close":s.add_argument("--note",default="");s.add_argument("--pr");s.add_argument("--false-positive",action="store_true")
    s=sub.add_parser("onboard");s.add_argument("product");s.add_argument("--rotate",action="store_true")
    s=sub.add_parser("migrate");s.add_argument("repo");s.add_argument("--dry-run",action="store_true")
    a=p.parse_args()
    try:
        if a.action=="list":
            args=["issue","list","--repo",REPO,"--state",a.status,"--limit","1000"]
            if a.product:args+=["--label","product:"+a.product]
            if a.severity:args+=["--label","severity:"+a.severity]
            if a.json:args+=["--json","number,title,state,labels,body,url,updatedAt"]
            gh(*args)
        elif a.action=="show":gh("issue","view",str(a.id),"--repo",REPO,"--json","number,title,state,labels,body,url,comments")
        elif a.action=="ack":status(a.id,"处理中",a.run)
        elif a.action=="state":status(a.id,a.status,a.run)
        elif a.action=="close":
            note=a.note
            if a.pr:
                if not re.fullmatch(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+",a.pr):raise ValueError("invalid PR URL")
                pr=json.loads(gh("pr","view",a.pr,"--json","state,mergedAt,url",capture=True))
                if pr["state"]!="MERGED" or not pr["mergedAt"]:raise ValueError("PR is not merged")
                note=(note+"\nMerged PR: "+pr["url"]).strip()
            if a.false_positive:
                gh("label","create","false-positive","--repo",REPO,"--force","--color","BFDADC",capture=True)
                gh("issue","edit",str(a.id),"--repo",REPO,"--add-label","false-positive")
            status(a.id,"已关闭")
            args=["issue","close",str(a.id),"--repo",REPO]
            if note:args+=["--comment",note]
            gh(*args)
        elif a.action=="onboard":onboard(a)
        else:return subprocess.call([sys.executable,str(Path(__file__).with_name("alerts-migrate.py")),a.repo]+(["--dry-run"] if a.dry_run else []))
    except (OSError,ValueError,KeyError,subprocess.CalledProcessError,urllib.error.HTTPError) as e:
        print("alerts command failed:",type(e).__name__,file=sys.stderr);return 1
    return 0
if __name__=="__main__": sys.exit(main())
