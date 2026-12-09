#!/usr/bin/env python3
"""Manage the shared GitHub alert inbox."""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

REPO = "next-space/alerts"

def gh(*args, capture=False):
    command = ["gh", *args]
    return subprocess.check_output(command, text=True) if capture else subprocess.check_call(command)

def set_project_status(number, state):
    p = json.loads((Path.home()/".config/alert-hub/project.json").read_text())
    data = json.loads(gh("api", "graphql", "-f",
        'query=query($number:Int!){repository(owner:"next-space",name:"alerts"){issue(number:$number){projectItems(first:50){nodes{id project{id}}}}}}',
        "-F", "number="+str(number), capture=True))
    items = data["data"]["repository"]["issue"]["projectItems"]["nodes"]
    item = next(x for x in items if x["project"]["id"] == p["id"])
    gh("project", "item-edit", "--id", item["id"], "--project-id", p["id"],
       "--field-id", p["status_field"], "--single-select-option-id", p[state])

def main(argv=None):
    p = argparse.ArgumentParser(prog="fleet alerts")
    sub = p.add_subparsers(dest="action", required=True)
    ls = sub.add_parser("list")
    ls.add_argument("--status", choices=["open", "closed", "all"], default="open")
    ls.add_argument("--product")
    ls.add_argument("--json", action="store_true")
    claim = sub.add_parser("claim")
    claim.add_argument("id", type=int)
    claim.add_argument("--run", required=True)
    close = sub.add_parser("close")
    close.add_argument("id", type=int)
    close.add_argument("--pr")
    close.add_argument("--note", default="")
    a = p.parse_args(argv)
    try:
        if a.action == "list":
            args = ["issue", "list", "--repo", REPO, "--state", a.status, "--limit", "1000"]
            if a.product: args += ["--label", "product:"+a.product]
            if a.json: args += ["--json", "number,title,state,labels,assignees,comments,body,url,updatedAt"]
            gh(*args)
        elif a.action == "claim":
            issue = json.loads(gh("issue", "view", str(a.id), "--repo", REPO, "--json", "state", capture=True))
            if issue["state"] != "OPEN": raise ValueError("issue not open")
            set_project_status(a.id, "in_progress")
            gh("issue", "edit", str(a.id), "--repo", REPO, "--add-assignee", "@me")
            gh("issue", "comment", str(a.id), "--repo", REPO, "--body", "负责单: "+a.run)
        elif a.action == "close":
            note = a.note
            if a.pr:
                if not re.fullmatch(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+", a.pr):
                    raise ValueError("invalid PR URL")
                pr = json.loads(gh("pr", "view", a.pr, "--json", "state,mergedAt,url", capture=True))
                if pr["state"] != "MERGED" or not pr["mergedAt"]: raise ValueError("PR not merged")
                note = (note+"\nMerged PR: "+pr["url"]).strip()
            set_project_status(a.id, "done")
            args = ["issue", "close", str(a.id), "--repo", REPO]
            if note: args += ["--comment", note]
            gh(*args)
    except (OSError, ValueError, KeyError, StopIteration, subprocess.CalledProcessError) as e:
        print("alerts command failed:", type(e).__name__, file=sys.stderr)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
