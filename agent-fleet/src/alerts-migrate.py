#!/usr/bin/env python3
"""Prepare a reviewable migration PR from a clean clone; never merge."""
import argparse, ast, os, re, subprocess, tempfile
from pathlib import Path
import sys

def git(root,*args):
    return subprocess.check_output(["git","-C",str(root),*args],text=True,stderr=subprocess.DEVNULL).rstrip("\n")

def inventory(root):
    for name in git(root,"ls-files","-z").split("\0"):
        if not name or Path(name).suffix not in {".py",".js",".ts",".mjs",".java",".go",".sh",".yml",".yaml"}: continue
        p=root/name
        if p.is_symlink() or not p.is_file() or p.stat().st_size>1024*1024: continue
        try: text=p.read_text()
        except UnicodeError: continue
        lines=[i for i,line in enumerate(text.splitlines(),1) if re.search(r"feishu|lark.*webhook|飞书",line,re.I)]
        if lines: yield name,text,lines

def convert(name,text):
    if not name.endswith(".py"): return text,[]
    try: tree=ast.parse(text)
    except SyntaxError: return text,[]
    lines=text.splitlines(keepends=True)
    replacements=[]
    # Do not infer a business notification is an operational alert just because it uses Feishu.
    if re.search(r"pay|payment|order|billing|checkout|invoice|customer|receipt|business",name,re.I):
        return text,[]
    for n in ast.walk(tree):
        if not isinstance(n,ast.Expr) or not isinstance(n.value,ast.Call): continue
        c=n.value
        parents=[f for f in ast.walk(tree) if isinstance(f,(ast.FunctionDef,ast.AsyncFunctionDef)) and f.lineno<=n.lineno<=f.end_lineno]
        owner=min(parents,key=lambda f:f.end_lineno-f.lineno).name if parents else ""
        context=name+" "+owner
        if not re.search(r"alert|alarm|watchdog|monitor|health|ops",context,re.I) or re.search(r"pay|order|billing|checkout|invoice|customer|receipt|business",context,re.I):
            continue
        if not (isinstance(c.func,ast.Attribute) and isinstance(c.func.value,ast.Name) and c.func.value.id=="requests" and c.func.attr=="post" and len(c.args)==1): continue
        if not re.search(r"feishu|lark",ast.unparse(c.args[0]),re.I): continue
        kwargs={k.arg:k.value for k in c.keywords}
        if set(kwargs)-{"json","timeout"} or "json" not in kwargs or n.lineno!=n.end_lineno: continue
        start=lines[n.lineno-1]
        indent=start[:len(start)-len(start.lstrip())]
        if start.strip()!=ast.get_source_segment(text,n).strip(): continue
        check="legacy/"+re.sub(r"[^a-zA-Z0-9_.-]","/",name)+"/"+str(n.lineno)
        replacements.append((n.lineno-1,indent+"from alert_hub_migration import send\n"+indent+"send("+repr(check)+", "+ast.unparse(kwargs["json"])+")\n"))
    for i,value in reversed(sorted(replacements)): lines[i]=value
    return "".join(lines),[i+1 for i,_ in replacements]

HELPER="""import os, uuid, requests
def send(check,payload):
    content=payload.get("content",{}) if isinstance(payload,dict) else {}
    text=content.get("text") if isinstance(content,dict) else None
    if not isinstance(text,str): raise ValueError("map non-text notification explicitly")
    data={"product":os.environ["ALERT_HUB_PRODUCT"],"environment":os.environ["ALERT_HUB_ENV"],
          "check":check,"severity":"warning","summary":text[:300],"details":"",
          "event":"firing","event_id":uuid.uuid4().hex}
    r=requests.post(os.environ["ALERT_HUB_URL"].rstrip("/")+"/v1/ingest/generic",
                    headers={"Authorization":"Bearer "+os.environ["ALERT_HUB_TOKEN"]},
                    json=data,timeout=15,allow_redirects=False)
    r.raise_for_status()
"""

def main():
    p=argparse.ArgumentParser();p.add_argument("repo",type=Path);p.add_argument("--dry-run",action="store_true")
    a=p.parse_args();root=Path(git(a.repo,"rev-parse","--show-toplevel"))
    if a.dry_run:
        for name,_,lines in inventory(root): print(name,":",",".join(map(str,lines)))
        return
    remote=git(root,"remote","get-url","origin")
    with tempfile.TemporaryDirectory(prefix="alert-hub-migrate-") as d:
        out=Path(d)/"repo"
        subprocess.run(["git","clone","--quiet",remote,str(out)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        base=git(out,"branch","--show-current")
        branch="alert-hub-migration-"+os.urandom(4).hex()
        git(out,"switch","-c",branch)
        report=["# Alert hub migration review","", "Only operational Python requests.post JSON text sends with no receipt dependency are transformed; payment/business paths remain untouched.",
                "Set ALERT_HUB_PRODUCT, ALERT_HUB_ENV, ALERT_HUB_URL, ALERT_HUB_TOKEN via private deployment configuration.",
                "Review check identity, severity and recovery; other paths below need explicit mapping.",""]
        touched=0
        for name,text,lines in list(inventory(out)):
            changed,positions=convert(name,text)
            report.append(f"- {name}: candidate lines {', '.join(map(str,lines))}; rewritten {', '.join(map(str,positions)) or 'none'}")
            if positions:
                path=out/name
                helper=path.parent/"alert_hub_migration.py"
                if helper.exists() and helper.read_text()!=HELPER: raise ValueError("helper name already occupied")
                helper.write_text(HELPER);path.write_text(changed);touched+=len(positions)
        manifest=out/"ALERT_HUB_MIGRATION.md"
        if manifest.exists(): raise ValueError("migration manifest already exists")
        manifest.write_text("\n".join(report)+"\n")
        git(out,"add","--all");git(out,"commit","-m","Draft alert hub migration for review")
        git(out,"push","-u","origin",branch)
        subprocess.run(["gh","pr","create","--draft","--base",base,"--head",branch,"--title","Draft: migrate Feishu alerts to alert-hub","--body",f"{touched} standalone Python call sites converted. Review ALERT_HUB_MIGRATION.md for inventory and unresolved mappings. No merge or deployment."],cwd=out,check=True)
        print("converted",touched)
if __name__=="__main__":
    try: main()
    except (OSError,ValueError,subprocess.CalledProcessError) as e:
        print("migration failed:",type(e).__name__,file=sys.stderr);sys.exit(1)
