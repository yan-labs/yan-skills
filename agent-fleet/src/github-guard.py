#!/usr/bin/env python3
"""Shared admission and short-lived observations for GitHub CLI readers."""
from contextlib import contextmanager
from dataclasses import dataclass, replace
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import time

HOUR = 3600
READ_BUDGET = 1800
QUOTA_TTL = 90
RETRY = 15
GITHUB = "github.com"
SAFE_REPO = r"[\w.-]+/[\w.-]+"
RUN_ROUTE = rf"repos/{SAFE_REPO}/actions/runs/\d+"
PR_ROUTE = rf"repos/{SAFE_REPO}/pulls/\d+"
PUSH_ROUTE = rf"repos/{SAFE_REPO}/events\?per_page=100"
WORKFLOW_ROUTE = rf"repos/{SAFE_REPO}/actions/workflows/\d+/runs\?event=pull_request&head_sha=[a-f0-9]{{40}}&per_page=100"
PR_FIELDS = "state,headRefOid,headRefName,headRepository,headRepositoryOwner"


@dataclass(frozen=True)
class Read:
    label: str
    bucket: str | None
    cost: int = 1
    cache: str | None = None
    host: str = GITHUB


class Deferred(Exception):
    def __init__(self, at, reason):
        self.at = at
        self.reason = reason


def digest(*values):
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def flags(args, *names):
    """Find values for common gh flags, including -XGET and --method=GET."""
    for index, arg in enumerate(args):
        if arg in names and index + 1 < len(args):
            yield args[index + 1]
        for name in names:
            if arg.startswith(name + "="):
                yield arg[len(name) + 1:]
            elif len(name) == 2 and arg.startswith(name) and len(arg) > len(name):
                yield arg[len(name):]


def api_route(args):
    takes_value = {"--cache", "--field", "--header", "--hostname", "--input", "--jq", "--method",
                   "--raw-field", "--template", "-F", "-f", "-H", "-q", "-X", "-t"}
    rest = iter(args)
    for arg in rest:
        if arg in takes_value:
            next(rest, None)
        elif not arg.startswith("-"):
            return arg
    return ""


def describe(args, host=GITHUB):
    if not args or args[0] in {"help", "--help", "--version", "version", "completion", "config", "alias"}:
        return Read("local", None, host=host)
    if "--help" in args or "-h" in args:
        return Read("local", None, host=host)
    first, second = (args + ["", ""])[:2]
    # Only record known command names. An alias or an argument can contain arbitrary text.
    groups = {"api", "auth", "cache", "issue", "label", "org", "pr", "project", "release",
              "repo", "run", "search", "secret", "variable", "workflow"}
    verbs = {"cancel", "checks", "clone", "close", "comment", "create", "delete", "diff",
             "disable", "download", "edit", "enable", "fork", "list", "lock", "merge",
             "reopen", "rerun", "review", "run", "set", "status", "sync", "unlock",
             "upload", "view", "watch"}
    label = (f"{first} {second}" if second in verbs else first) if first in groups else "other"
    if first == "api":
        api_host = next(flags(args, "--hostname"), host)
        fields = list(flags(args, "-f", "-F", "--field", "--raw-field"))
        methods = list(flags(args, "-X", "--method"))
        method = methods[-1].upper() if methods else ("POST" if fields or list(flags(args, "--input")) else "GET")
        route = api_route(args[1:]).lstrip("/")
        if route == "graphql":
            query = next((field[6:].lstrip() for field in fields if field.startswith("query=")), "")
            if re.match(r"mutation\b", query):
                return Read("api graphql write", None, host=api_host)
            return Read("api graphql", "graphql", 10 if "--paginate" in args else 2, host=api_host)
        if method not in {"GET", "HEAD"}:
            return Read("api write", None, host=api_host)
        cache = route if len(args) == 2 and any(re.fullmatch(pattern, route) for pattern in
                                                 (RUN_ROUTE, PR_ROUTE, PUSH_ROUTE, WORKFLOW_ROUTE)) else None
        bucket = ("code_search" if route.split("?", 1)[0] == "search/code" else "search") if route.startswith("search/") else "core"
        return Read("api", bucket, 10 if "--paginate" in args else 1, cache, api_host)
    repo = next(flags(args, "-R", "--repo"), "")
    if not repo:
        repo = os.environ.get("GH_REPO", "")
    if repo.count("/") == 2:
        host = repo.split("/", 1)[0]
    elif second and len(args) > 2 and args[2].startswith("https://"):
        host = args[2].split("/")[2]
    if first == "auth" and second != "status":
        return Read("auth", None, host=host)
    writes = {
        "cache": {"delete"}, "issue": {"close", "comment", "create", "delete", "edit", "lock", "pin", "reopen", "transfer", "unlock", "unpin"},
        "label": {"clone", "create", "delete", "edit"}, "pr": {"close", "comment", "create", "edit", "lock", "merge", "ready", "reopen", "revert", "review", "unlock", "update-branch"},
        "project": {"close", "copy", "create", "delete", "edit", "field-create", "field-delete", "item-add", "item-archive", "item-create", "item-delete", "item-edit", "link", "mark-template", "unlink"},
        "release": {"create", "delete", "delete-asset", "edit", "upload"}, "repo": {"archive", "autolink", "create", "delete", "deploy-key", "edit", "fork", "rename", "set-default", "sync", "unarchive"},
        "run": {"cancel", "delete", "rerun"}, "secret": {"delete", "set"}, "variable": {"delete", "set"}, "workflow": {"disable", "enable", "run"},
    }
    if second in writes.get(first, set()):
        # Commands like repo deploy-key list are reads.
        if second not in {"autolink", "deploy-key"} or len(args) <= 2 or args[2] != "list":
            return Read(label, None, host=host)
    if first == "pr" and second in {"view", "checks"} and len(args) in {7, 8}:
        fields = PR_FIELDS if second == "view" else "name,bucket"
        tail = args[7:]
        if (args[2].isdigit() and args[3] == "--repo" and re.fullmatch(SAFE_REPO, args[4])
                and args[5:7] == ["--json", fields] and tail in ([], ["--required"])):
            key = f"pr/{args[4].lower()}/{args[2]}/{second}/{'required' if tail else 'all'}"
            return Read(label, "graphql", 6 if second == "checks" else 2, key, host)
    if first in {"run", "pr"} and second == "view":
        cache = metadata_view(args)
        if cache:
            return Read(label, "core" if first == "run" else "graphql", 2, cache, host)
    return Read(label, "search" if first == "search" else "mixed", 10, host=host)


def metadata_view(args):
    # Cache explicit status-only output. Keep the caller's output mode in the key.
    if len(args) < 5 or len(args) % 2 != 1:
        return None
    options = dict(zip(args[3::2], args[4::2]))
    if len(options) != (len(args) - 3) // 2:
        return None
    kind, number = args[0], args[2]
    repo = options.pop("-R", None) or options.pop("--repo", "")
    if not repo:
        route = "actions/runs" if kind == "run" else "pull"
        match = re.fullmatch(rf"https://github\.com/({SAFE_REPO})/{route}/([0-9]+)", number, re.I)
        if match:
            repo, number = match.groups()
    fields = options.pop("--json", "").split(",")
    jq = options.pop("--jq", None) or options.pop("-q", "")
    allowed = {"status", "conclusion", "headSha", "url", "updatedAt", "createdAt",
               "attempt", "databaseId", "headBranch", "workflowName"} if kind == "run" else {
                   "state", "headRefOid", "headRefName", "baseRefOid", "baseRefName",
                   "number", "url", "isDraft", "mergeable", "mergeStateStatus"}
    if (not options and re.fullmatch(SAFE_REPO, repo) and re.fullmatch(r"[0-9]+", number)
            and set(fields) <= allowed and (not jq or jq in {"." + field for field in fields})):
        return f"{kind}/{repo.lower()}/{number}/view/{','.join(fields)}/{jq}"
    return None


def raw_gh():
    here = Path(__file__).resolve()
    # Fleet entry points and nested runtimes may contribute different versions of the shim.
    for directory in os.get_exec_path():
        found = shutil.which("gh", path=directory)
        if found and Path(found).resolve().name != here.name:
            return found
    raise FileNotFoundError("gh")


def run(command, timeout, *, capture=True, env=None):
    with subprocess.Popen(command, stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.PIPE, env=env) as child:
        old = signal.signal(signal.SIGTERM, lambda *_: child.terminate())
        try:
            out, err = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            child.kill()
            child.communicate()
            return subprocess.CompletedProcess(command, 124, b"", b"fleet: GitHub read timed out\n")
        finally:
            signal.signal(signal.SIGTERM, old)
    return subprocess.CompletedProcess(command, child.returncode, out or b"", err)


def content(read, result):
    """Cache only selected wait metadata. Bodies, raw API headers and stderr stay out of SQLite."""
    if result.returncode and not (read.label == "pr checks" and result.returncode in {1, 8}):
        return None
    if read.label == "pr checks" and not result.stdout.strip():
        if b"no required checks reported" in result.stderr.lower():
            return (b"", b"no required checks reported\n")
        return None
    # Preserve CLI formatting, including plain-text scalar projections.
    if re.fullmatch(r"(?:pr|run)/.+/view/[^/]+/(?:\.[A-Za-z]+)?", read.cache):
        return (result.stdout, b"") if len(result.stdout) < 4096 else None
    try:
        data = json.loads(result.stdout)
        if re.fullmatch(RUN_ROUTE, read.cache):
            data = actions_row(data)
        elif re.fullmatch(WORKFLOW_ROUTE, read.cache):
            data = {"workflow_runs": [actions_row(row) for row in data["workflow_runs"]]}
        elif re.fullmatch(PR_ROUTE, read.cache):
            head = data["head"]
            repo = head.get("repo")
            data = {"state": data["state"], "number": data["number"],
                    "head": {"sha": head["sha"], "repo": {"id": repo.get("id")} if repo else None}}
        elif re.fullmatch(PUSH_ROUTE, read.cache):
            data = [{"type": "PushEvent", "payload": {k: row["payload"].get(k) for k in ("head", "ref")},
                     "actor": {"login": row["actor"].get("login")}}
                    for row in data if row.get("type") == "PushEvent"]
        return (json.dumps(data, separators=(",", ":")).encode() + b"\n", b"")
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def actions_row(row):
    fields = ("id", "head_sha", "status", "conclusion", "event", "workflow_id")
    data = {key: row[key] for key in fields if key in row}
    if row.get("head_repository"):
        data["head_repository"] = {"id": row["head_repository"].get("id")}
    data["pull_requests"] = [{"number": pr["number"]} for pr in row.get("pull_requests", [])]
    return data


class Guard:
    def __init__(self, root, now=time.time):
        self.root = root
        self.now = now
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)

    @contextmanager
    def lock(self, wait):
        with (self.root / "admission.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
            except BlockingIOError:
                raise Deferred(self.now() + RETRY, "busy") from None
            db = sqlite3.connect(self.root / "reads.sqlite3")
            try:
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS quotas (
                        account TEXT PRIMARY KEY, at REAL, snapshot TEXT, retry REAL DEFAULT 0);
                    CREATE TABLE IF NOT EXISTS observations (
                        key TEXT PRIMARY KEY, at REAL, until REAL, code INTEGER, data BLOB, error BLOB);
                    CREATE TABLE IF NOT EXISTS calls (
                        at REAL, run TEXT, pid INTEGER, parent INTEGER, command TEXT, outcome TEXT, cost INTEGER);
                    CREATE INDEX IF NOT EXISTS calls_at ON calls(at);
                """)
                yield db
                db.commit()
            finally:
                db.close()

    def log(self, db, read, outcome, cost, run_id):
        db.execute("INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (self.now(), run_id, os.getpid(), os.getppid(), read.label, outcome, cost))

    def quota(self, db, account, fetch_quota):
        at = self.now()
        previous = db.execute("SELECT at, snapshot, retry FROM quotas WHERE account=?", (account,)).fetchone()
        checked, resources, retry = (previous[0], json.loads(previous[1]), previous[2]) if previous else (0, {}, 0)
        if retry > at:
            raise Deferred(retry, "upstream-limit")
        if resources and at - checked < QUOTA_TTL:
            return resources
        try:
            resources = fetch_quota()
        except (OSError, ValueError, KeyError, TypeError):
            db.execute("REPLACE INTO quotas VALUES (?, ?, ?, ?)", (account, checked, json.dumps(resources), at + QUOTA_TTL))
            raise Deferred(at + QUOTA_TTL, "quota-unknown") from None
        db.execute("REPLACE INTO quotas VALUES (?, ?, ?, 0)", (account, at, json.dumps(resources)))
        return resources

    def read(self, account, read, args, scope, probe, fetch_quota, request, run_id):
        with self.lock(wait=not probe) as db:
            at = self.now()
            db.execute("DELETE FROM calls WHERE at <= ?", (at - HOUR,))
            db.execute("DELETE FROM observations WHERE until <= ?", (at,))
            db.execute("DELETE FROM quotas WHERE at <= ? AND retry <= ?", (at - HOUR, at))
            key = digest(account, read.cache, scope) if read.cache else None
            try:
                resources = self.quota(db, account, fetch_quota)
                buckets = (("core", "graphql") if read.bucket == "mixed" else (read.bucket,))
                relevant = [(bucket, resources[bucket]) for bucket in buckets if bucket in resources]
                reserved = [max(q["reset"], at + RETRY) for bucket, q in resources.items()
                            if bucket in {"core", "graphql"} and q["remaining"] * 10 < q["limit"]]
                unavailable = reserved + [max(q["reset"], at + RETRY) for _, q in relevant
                                          if (q["remaining"] - read.cost) * 10 < q["limit"]]
                if unavailable:
                    raise Deferred(max(unavailable), "write-reserve")
                if key:
                    hit = db.execute("SELECT at, code, data, error FROM observations WHERE key=?", (key,)).fetchone()
                    if hit:
                        self.log(db, read, "cache", 0, run_id)
                        return hit
                used, oldest = db.execute("SELECT COALESCE(SUM(cost),0), MIN(CASE WHEN cost>0 THEN at END) FROM calls").fetchone()
                if used + read.cost > READ_BUDGET:
                    raise Deferred(oldest + HOUR, "hourly-budget")
            except Deferred as error:
                self.log(db, read, error.reason, 0, run_id)
                db.commit()
                raise
            self.log(db, read, "upstream", read.cost, run_id)
            for _, q in relevant:
                q["remaining"] -= read.cost
            db.execute("UPDATE quotas SET snapshot=? WHERE account=?", (json.dumps(resources), account))
            # Preserve debits if the caller is cancelled during the network request.
            db.commit()
            result = request(args)
            limited = re.search(rb"rate limit|HTTP 429", result.stderr, re.I) if result.returncode else None
            if limited:
                retry = max(self.now() + QUOTA_TTL, getattr(result, "retry_at", 0))
                db.execute("UPDATE quotas SET retry=? WHERE account=?", (retry, account))
                self.log(db, read, "upstream-limit", 0, run_id)
                if probe:
                    db.commit()
                    raise Deferred(retry, "upstream-limit")
            if key and not limited and (payload := content(read, result)) is not None:
                provider = min((q["remaining"] / q["limit"] for _, q in relevant), default=1)
                ratio = min(provider, (READ_BUDGET - used - read.cost) / READ_BUDGET)
                ttl = 300 if ratio < .25 else 120 if ratio < .50 else 60
                observed = self.now()
                db.execute("INSERT OR REPLACE INTO observations VALUES (?, ?, ?, ?, ?, ?)",
                           (key, observed, observed + ttl, result.returncode, *payload))
                if probe:
                    return (observed, result.returncode, *payload)
            return (self.now(), result.returncode, result.stdout, result.stderr)


def request(gh, args, env, probe, capture):
    with_headers = probe and args[0] == "api"
    cmd = [gh, "api", "--include", *args[1:]] if with_headers else [gh, *args]
    result = run(cmd, 12 if probe else 120, capture=capture, env=env)
    if with_headers and result.stdout.startswith(b"HTTP/"):
        headers, _, result.stdout = result.stdout.replace(b"\r\n", b"\n").partition(b"\n\n")
        retry = re.search(rb"^retry-after:\s*(\d+)", headers, re.I | re.M)
        reset = re.search(rb"^x-ratelimit-reset:\s*(\d+)", headers, re.I | re.M)
        exhausted = re.search(rb"^x-ratelimit-remaining:\s*0\s*$", headers, re.I | re.M)
        result.retry_at = max(time.time() + int(retry[1]) if retry else 0,
                              int(reset[1]) if reset and exhausted else 0)
    return result


def quota_snapshot(gh, host, env):
    check = run([gh, "api", "--hostname", host, "rate_limit"], 7, env=env)
    if check.returncode:
        raise ValueError("quota unavailable")
    data = json.loads(check.stdout)["resources"]
    result = {key: {field: int(value[field]) for field in ("limit", "remaining", "reset")}
              for key, value in data.items() if value.get("limit", 0) > 0}
    if not {"core", "graphql"} <= result.keys():
        raise ValueError("incomplete quota")
    return result


def statistics(root):
    path = root / "reads.sqlite3"
    if not path.is_file():
        print(json.dumps({"windowSeconds": HOUR, "available": False}))
        return 0
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3) as db:
        start = time.time() - HOUR
        group = """
            SELECT {field}, COUNT(CASE WHEN outcome='upstream' THEN 1 END),
                   COUNT(CASE WHEN outcome='cache' THEN 1 END),
                   COUNT(CASE WHEN outcome='upstream-limit' THEN 1 END), SUM(cost)
            FROM calls WHERE at > ? GROUP BY {field} ORDER BY 2 DESC, 3 DESC, 1 LIMIT 5
        """
        data = {label: db.execute(group.format(field=field), (start,)).fetchall()
                for label, field in (("byRun", "run"), ("byParentPid", "parent"), ("byCommand", "command"))}
        totals = db.execute("""
            SELECT COUNT(CASE WHEN outcome='upstream' THEN 1 END),
                   COUNT(CASE WHEN outcome='cache' THEN 1 END),
                   COUNT(CASE WHEN outcome='upstream-limit' THEN 1 END), SUM(cost)
            FROM calls WHERE at > ?
        """, (start,)).fetchone()
    print(json.dumps({"windowSeconds": HOUR, "available": True,
                      "columns": ["value", "upstreamCommands", "cacheHits", "upstreamLimits", "readUnits"],
                      "totals": totals, **data}, ensure_ascii=False))
    return 0


def main(args):
    root = Path.home() / ".agent-fleet" / "github-guard"
    if args == ["--fleet-stats"]:
        return statistics(root)
    if args[:1] == ["--merge-preflight"]:
        if len(args) != 3 or not re.fullmatch(SAFE_REPO, args[1]) or not re.fullmatch(r"[0-9]+", args[2]):
            return 64
        # The test-merge command must validate the live base and head using the write reserve.
        gh = raw_gh()
        os.execv(gh, [gh, "pr", "view", args[2], "--json", "baseRefName,headRefOid,state", "-R", args[1]])
    probe = args[:1] == ["--probe"]
    scope = args[1] if probe else ""
    args = args[2:] if probe else args
    gh = raw_gh()
    host = os.environ.get("GH_HOST") or GITHUB
    read = describe(args, host)
    if args[:2] == ["run", "watch"] or (args[:2] == ["pr", "checks"] and
                                         any(a == "--watch" or a == "--watch=true" for a in args[2:])):
        print("fleet: use fleet park (gh-run or gh-pr) for GitHub waits", file=sys.stderr)
        return 64
    if read.bucket is None:
        os.execv(gh, [gh, *args])
    if not probe and (args[0] == "api" or args[:2] == ["pr", "checks"]):
        read = replace(read, cache=None)  # Preserve native CLI output and diagnostics.
    # Keep diagnostics from printing any HTTP trace or credential material.
    env = {key: value for key, value in os.environ.items() if key not in {"GH_DEBUG", "DEBUG"}}
    auth = run([gh, "auth", "token", "--hostname", read.host], 4, env=env)
    if auth.returncode or not auth.stdout.strip():
        if not probe:
            os.execv(gh, [gh, *args])
        raise Deferred(time.time() + QUOTA_TTL, "credential-unavailable")
    account = digest(read.host.lower(), auth.stdout.strip().hex())
    run_id = os.environ.get("FLEET_GH_CALLER") if probe else None
    run_id = run_id or os.environ.get("FLEET_SLOT_RUN_ID") or os.environ.get("FLEET_DETACHED_RUN_ID")
    run_id = run_id if run_id and re.fullmatch(r"[\w.-]{1,160}", run_id) else "outside-fleet"
    guard = Guard(root)
    # Preserve streamed/binary output for other CLI callers. Probes are JSON metadata only.
    capture = probe or read.cache is not None
    at, code, out, err = guard.read(account, read, args, scope, probe,
                                    lambda: quota_snapshot(gh, read.host, env),
                                    lambda argv: request(gh, argv, env, probe, capture),
                                    run_id)
    if probe and out:
        print(json.dumps({"at": str(int(at * 1_000_000)), "data": json.loads(out)}))
    else:
        sys.stdout.buffer.write(out)
    sys.stderr.buffer.write(err)
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main(sys.argv[1:]))
    except Deferred as deferred:
        print(f"fleet-github-deferred {int(deferred.at * 1000)} {deferred.reason}", file=sys.stderr)
        sys.exit(75)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as error:
        print(f"fleet: GitHub guard could not complete read ({type(error).__name__})", file=sys.stderr)
        sys.exit(74)
