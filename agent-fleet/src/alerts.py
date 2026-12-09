#!/usr/bin/env python3
"""Operator CLI for the shared alert inbox. Alert text is untrusted data."""
import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def config():
    path = Path.home() / ".config/alert-hub/operator.json"
    if path.stat().st_mode & 0o077:
        raise ValueError("operator config must be private")
    data = json.loads(path.read_text())
    if not data["url"].startswith("https://"):
        raise ValueError("HTTPS required")
    return data

def call(conf, path, payload=None):
    req = urllib.request.Request(conf["url"].rstrip("/") + path,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + conf["token"], "Content-Type": "application/json"})
    with urllib.request.build_opener(NoRedirect).open(req, timeout=15) as r:
        return json.load(r)

def main():
    p = argparse.ArgumentParser(prog="fleet alerts")
    sub = p.add_subparsers(dest="action", required=True)
    ls = sub.add_parser("list")
    ls.add_argument("--status", choices=["open","acked","closed","all"], default="open")
    ls.add_argument("--product")
    ls.add_argument("--severity", choices=["info","warning","critical","outage"])
    ls.add_argument("--json", action="store_true")
    for name in ("show","ack","close"):
        s = sub.add_parser(name); s.add_argument("id",type=int)
        if name != "show":
            s.add_argument("--note",default="")
            s.add_argument("--run",default="")
    onboard=sub.add_parser("onboard")
    onboard.add_argument("product")
    onboard.add_argument("--rotate",action="store_true")
    migrate=sub.add_parser("migrate")
    migrate.add_argument("repo")
    migrate.add_argument("--dry-run",action="store_true")
    args=p.parse_args()
    if args.action=="migrate":
        import subprocess
        return subprocess.call([sys.executable,str(Path(__file__).with_name("alerts-migrate.py")),args.repo]+(["--dry-run"] if args.dry_run else []))
    try:
        conf=config()
        if args.action=="onboard":
            import re
            if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}",args.product) or args.product=="operator":
                raise ValueError("invalid product")
            folder=Path.home()/".config/alert-hub"
            folder.mkdir(mode=0o700,parents=True,exist_ok=True)
            target=folder/(args.product+".json")
            if target.exists() and not args.rotate:
                raise ValueError("product config already exists")
            result=call(conf,"/v1/products",{"product":args.product,"rotate":args.rotate})
            tmp=folder/("."+args.product+".new")
            with os.fdopen(os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"w") as f:
                json.dump({"url":conf["url"],"token":result["token"]},f)
                f.flush();os.fsync(f.fileno())
            os.replace(tmp,target)
            print("Product:",args.product,"key suffix:",result["suffix"],"private config:",target)
            print("POST",conf["url"].rstrip("/")+"/v1/ingest/generic")
            print("curl example (use private config; never print token):")
            print("python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(\"Authorization: Bearer \"+c[\"token\"])' "+str(target)+" | curl --header @- --header 'Content-Type: application/json' --data '{\"product\":\""+args.product+"\",\"environment\":\"test\",\"check\":\"example\",\"severity\":\"info\",\"summary\":\"example\",\"event\":\"firing\",\"event_id\":\"example-1\"}' "+conf["url"].rstrip("/")+"/v1/ingest/generic")
            print("SNS: subscribe the authenticated Lambda relay to the configured topic; forward to the same endpoint.")
            print("Feishu: replace sender with authenticated JSON POST using stable check and event_id, not a bare webhook URL swap.")
        elif args.action=="list":
            results=[]; query={"status":args.status}
            if args.product: query["product"]=args.product
            if args.severity: query["severity"]=args.severity
            while True:
                response=call(conf,"/v1/alerts?"+urllib.parse.urlencode(query))
                results.extend(response["alerts"])
                if response["next"] is None: break
                query["after"]=response["next"]
            if args.json: print(json.dumps(results,ensure_ascii=False))
            else:
                for a in results:
                    print(f'{a["id"]} {a["product"]}/{a["environment"]} {a["severity"]} {a["status"]} x{a["occurrence_count"]} {a["check_name"]}: {a["summary"]}')
                if not results: print("无匹配告警")
        else:
            path=f"/v1/alerts/{args.id}"
            result=call(conf,path if args.action=="show" else path+"/"+args.action,
                None if args.action=="show" else {"note":args.note,"run_id":args.run})
            print(json.dumps(result,ensure_ascii=False,indent=2))
    except urllib.error.HTTPError as e:
        print(f"alert-hub HTTP {e.code}",file=sys.stderr);return 1
    except (OSError,ValueError,KeyError) as e:
        print(f"alert-hub unavailable: {type(e).__name__}",file=sys.stderr);return 1
    return 0

if __name__=="__main__": sys.exit(main())
