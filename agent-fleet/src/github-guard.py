#!/usr/bin/env python3
"""Shared admission and short-lived observations for GitHub CLI readers."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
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
from uuid import uuid4

HOUR = 3600
QUOTA_TTL = 90
HEALTHY_QUOTA_TTL = 240
RETRY = 15
PROBE_LOCK_TIMEOUT = 1.5
GITHUB = "github.com"
SAFE_REPO = r"[\w.-]+/[\w.-]+"
RUN_ROUTE = rf"repos/{SAFE_REPO}/actions/runs/\d+"
PR_ROUTE = rf"repos/{SAFE_REPO}/pulls/\d+"
PUSH_ROUTE = rf"repos/{SAFE_REPO}/events\?per_page=100"
WORKFLOW_ROUTE = rf"repos/{SAFE_REPO}/actions/workflows/\d+/runs\?event=pull_request&head_sha=[a-f0-9]{{40}}&per_page=100"
PR_FIELDS = "state,headRefOid,headRefName,headRepository,headRepositoryOwner"
ALERTS_OPEN_ISSUES = "repos/next-space/alerts/issues?state=open&sort=updated&direction=desc&per_page=100&page=1"


@dataclass(frozen=True)
class Read:
    label: str
    bucket: str | None
    cost: int = 1
    cache: str | None = None
    host: str = GITHUB
    conditional_alerts: bool = False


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
    groups = {"api", "auth", "cache", "gist", "issue", "label", "org", "pr", "project", "release",
              "repo", "run", "search", "secret", "variable", "workflow"}
    verbs = {"cancel", "checks", "clone", "close", "comment", "create", "delete", "develop", "diff",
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
            queries = [field[6:] for field in fields if field.startswith("query=")]
            # Only a single inline query is proven read-only. gh can load files or
            # stdin, and operationName can select another operation in a document.
            if (list(flags(args, "--input")) or len(queries) != 1
                    or any(field.startswith("operationName=") for field in fields)
                    or not re.match(r"(?:[\s,\ufeff]|#[^\r\n]*(?:\r\n?|\n|$))*query\b", queries[0])):
                return Read("api graphql write", None, host=api_host)
            return Read("api graphql", "graphql", 10 if "--paginate" in args else 2, host=api_host)
        if method not in {"GET", "HEAD"}:
            return Read("api write", None, host=api_host)
        cache = route if len(args) == 2 and any(re.fullmatch(pattern, route) for pattern in
                                                 (RUN_ROUTE, PR_ROUTE, PUSH_ROUTE, WORKFLOW_ROUTE)) else None
        bucket = ("code_search" if route.split("?", 1)[0] == "search/code" else "search") if route.startswith("search/") else "core"
        conditional_alerts = (api_host.lower() == GITHUB and len(args) == 5
                              and args[1:4] == ["--include", ALERTS_OPEN_ISSUES, "-H"]
                              and re.fullmatch(r'If-None-Match:\s*(?:W/)?"[^"\r\n]*"', args[4], re.I) is not None)
        label = "api alerts conditional" if conditional_alerts else "api"
        return Read(label, bucket, 10 if "--paginate" in args else 1, cache, api_host, conditional_alerts)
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
        "gist": {"create", "delete", "edit", "rename"},
        "cache": {"delete"}, "issue": {"close", "comment", "create", "delete", "develop", "edit", "lock", "pin", "reopen", "transfer", "unlock", "unpin"},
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
    return Read(label, "search" if first == "search" else "mixed", 1, host=host)


def raw_gh():
    here = Path(__file__).resolve()
    # Fleet entry points and nested runtimes may contribute different versions of the shim.
    for directory in os.get_exec_path():
        found = shutil.which("gh", path=directory)
        if found and Path(found).resolve().name != here.name:
            return found
    raise FileNotFoundError("gh")


def run(command, timeout, *, env=None):
    with subprocess.Popen(command, stdout=subprocess.PIPE,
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

    def open_db(self, path):
        db = sqlite3.connect(path, timeout=1)
        try:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS quotas (
                    account TEXT PRIMARY KEY, at REAL, snapshot TEXT, retry REAL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS observations (
                    key TEXT PRIMARY KEY, at REAL, until REAL, code INTEGER, data BLOB, error BLOB);
                CREATE TABLE IF NOT EXISTS calls (
                    at REAL, run TEXT, pid INTEGER, parent INTEGER, command TEXT, outcome TEXT, cost INTEGER);
                CREATE INDEX IF NOT EXISTS calls_at ON calls(at);
                CREATE TABLE IF NOT EXISTS leases (
                    key TEXT PRIMARY KEY, owner TEXT, until REAL);
            """)
            return db
        except BaseException:
            db.close()
            raise

    def repair(self, path, error):
        # Python 3.9 does not expose sqlite_errorcode. Never quarantine a healthy
        # database for a transient lock, filesystem error, or permission failure.
        if not re.search(r"not a database|database disk image is malformed", str(error), re.I):
            raise error
        suffix = f".corrupt-{uuid4().hex}"
        for file in (path, *(path.with_name(path.name + tail) for tail in ("-journal", "-wal", "-shm"))):
            if file.exists():
                file.rename(file.with_name(file.name + suffix))
        return self.open_db(path)

    @contextmanager
    def lock(self, timeout=None):
        with (self.root / "admission.lock").open("a") as lock:
            if timeout is None:
                fcntl.flock(lock, fcntl.LOCK_EX)
            else:
                deadline = time.monotonic() + timeout
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise Deferred(self.now() + RETRY, "busy") from None
                        time.sleep(min(remaining, .025))
            path = self.root / "reads.sqlite3"
            try:
                db = self.open_db(path)
            except sqlite3.DatabaseError as error:
                db = self.repair(path, error)
            try:
                yield db
                db.commit()
            except sqlite3.DatabaseError as error:
                db.close()
                self.repair(path, error).close()
                raise
            finally:
                db.close()

    def log(self, db, read, outcome, cost, run_id):
        db.execute("INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (self.now(), run_id, os.getpid(), os.getppid(), read.label, outcome, cost))

    def claim(self, db, key):
        at = self.now()
        db.execute("DELETE FROM leases WHERE until <= ?", (at,))
        owner = uuid4().hex
        # Both network calls have hard timeouts. An abandoned lease expires
        # even if its process was killed before it could release it.
        taken = db.execute("INSERT OR IGNORE INTO leases VALUES (?, ?, ?)", (key, owner, at + 30))
        return owner if taken.rowcount else None

    def release(self, db, key, owner):
        return db.execute("DELETE FROM leases WHERE key=? AND owner=?", (key, owner)).rowcount

    def quota(self, db, account):
        row = db.execute("SELECT at, snapshot, retry FROM quotas WHERE account=?", (account,)).fetchone()
        return (row[0], json.loads(row[1]), row[2]) if row else (0, {}, 0)

    def refresh_quota(self, account, fetch_quota):
        key = "quota:" + account
        with self.lock() as db:
            at = self.now()
            checked, previous, retry = self.quota(db, account)
            healthy = previous and all(q["remaining"] * 2 >= q["limit"] for bucket, q in previous.items()
                                       if bucket in {"core", "graphql"})
            ttl = HEALTHY_QUOTA_TTL if healthy else QUOTA_TTL
            if retry > at or (previous and at - checked < ttl):
                return
            owner = self.claim(db, key)
        if not owner:
            return
        try:
            resources = fetch_quota()
        except (OSError, ValueError, KeyError, TypeError):
            # Keep the short lease as a retry window. Ordinary callers may
            # proceed without a sample, and probes can reuse a previous one.
            return
        with self.lock() as db:
            if self.release(db, key, owner):
                _, latest, retry = self.quota(db, account)
                # Account for estimates booked while the quota call was in flight.
                for bucket, q in resources.items():
                    if bucket in previous and bucket in latest and previous[bucket]["reset"] == q["reset"]:
                        q["remaining"] -= max(0, previous[bucket]["remaining"] - latest[bucket]["remaining"])
                db.execute("REPLACE INTO quotas VALUES (?, ?, ?, ?)",
                           (account, at, json.dumps(resources), retry))

    def admit(self, account, read, probe, fetch_quota, run_id):
        self.refresh_quota(account, fetch_quota)
        with self.lock() as db:
            at = self.now()
            _, resources, retry = self.quota(db, account)
            buckets = ("core", "graphql") if read.bucket == "mixed" else (read.bucket,)
            relevant = [resources[bucket] for bucket in buckets if bucket in resources]
            reserved = [max(q["reset"], at + RETRY) for bucket, q in resources.items()
                        if bucket in {"core", "graphql"} and q["remaining"] * 10 < q["limit"]]
            unavailable = reserved + [max(q["reset"], at + RETRY) for q in relevant
                                      if (q["remaining"] - read.cost) * 10 < q["limit"]]
            deferred = None
            if retry > at:
                deferred = Deferred(retry, "upstream-limit")
            elif unavailable and (probe or not read.conditional_alerts):
                deferred = Deferred(max(unavailable), "write-reserve")
            elif probe and not resources:
                deferred = Deferred(at + RETRY, "quota-pending")
            db.execute("DELETE FROM calls WHERE at <= ?", (at - HOUR,))
            if deferred:
                self.log(db, read, deferred.reason, 0, run_id)
                db.commit()
                raise deferred
            self.log(db, read, "upstream", read.cost, run_id)
            for q in relevant:
                # A conditional 200 can still cost a unit. The next sample corrects 304 estimates.
                q["remaining"] = max(0, q["remaining"] - read.cost)
            db.execute("UPDATE quotas SET snapshot=? WHERE account=?", (json.dumps(resources), account))
            return min((q["remaining"] / q["limit"] for q in relevant), default=1)

    def read(self, account, read, args, scope, probe, fetch_quota, request, run_id, *, not_before=0):
        # Version the observations because older releases timestamped responses
        # after completion and allowed ordinary CLI calls to populate the cache.
        key = digest("probe-start", account, read.cache, scope) if probe and read.cache else None
        owner = None
        if key:
            with self.lock(timeout=PROBE_LOCK_TIMEOUT) as db:
                at = self.now()
                db.execute("DELETE FROM observations WHERE until <= ?", (at,))
                hit = db.execute("SELECT at, code, data, error FROM observations WHERE key=? AND at>=?",
                                 (key, not_before)).fetchone()
                if hit:
                    self.log(db, read, "cache", 0, run_id)
                    return hit
                owner = self.claim(db, key)
                if not owner:
                    raise Deferred(at + RETRY, "observation-pending")
        try:
            ratio = self.admit(account, read, probe, fetch_quota, run_id)
            observed = float(self.now())
            result = request(args)
            if result.returncode and re.search(rb"rate limit|HTTP 429", result.stderr, re.I):
                retry = max(self.now() + QUOTA_TTL, getattr(result, "retry_at", 0))
                with self.lock() as db:
                    db.execute("UPDATE quotas SET retry=MAX(retry, ?) WHERE account=?", (retry, account))
                    self.log(db, read, "upstream-limit", 0, run_id)
                raise Deferred(retry, "upstream-limit")
            payload = content(read, result) if key else None
            if payload is not None:
                ttl = 300 if ratio < .25 else 120 if ratio < .50 else 60
                with self.lock() as db:
                    if self.release(db, key, owner):
                        db.execute("INSERT OR REPLACE INTO observations VALUES (?, ?, ?, ?, ?, ?)",
                                   (key, observed, self.now() + ttl, result.returncode, *payload))
                owner = None
                return (observed, result.returncode, *payload)
            return (observed, result.returncode, result.stdout, result.stderr)
        finally:
            if owner:
                with self.lock() as db:
                    self.release(db, key, owner)


def request(gh, args, env):
    with_headers = args[0] == "api"
    cmd = [gh, "api", "--include", *args[1:]] if with_headers else [gh, *args]
    result = run(cmd, 12, env=env)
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


def watches_workflow(args):
    remaining = iter(args)
    command = []
    for arg in remaining:
        if arg in {"-R", "--repo"}:
            next(remaining, None)
        elif not arg.startswith(("-R", "--repo=")):
            command.append(arg)
            if len(command) == 2:
                break
    if command == ["run", "watch"]:
        return True
    if command != ["pr", "checks"]:
        return False
    watch = False
    for arg in remaining:
        if arg == "--":
            break
        if arg in {"-R", "--repo", "-q", "--jq", "--json", "-t", "--template", "-i", "--interval"}:
            next(remaining, None)
        elif arg == "--watch":
            watch = True
        elif arg.startswith("--watch="):
            value = arg.partition("=")[2]
            if value in {"1", "t", "T", "true", "True", "TRUE"}:
                watch = True
            elif value in {"0", "f", "F", "false", "False", "FALSE"}:
                watch = False
    return watch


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
    disabled = os.environ.get("FLEET_GITHUB_GUARD") == "0"
    if (not disabled and os.environ.get("FLEET_GITHUB_WATCH_BYPASS") != "1"
            and watches_workflow(args)):
        print("gh: 请改用 gh-pr-wait <PR 链接> 或 gh event listen。", file=sys.stderr)
        return 64
    if not probe and len(args) >= 2:
        first, second = args[0], args[1]
        gate_verbs = ("create", "new", "ready")
        if ((first == "pr" and second in gate_verbs)
                or ((first.startswith("-") or (first == "pr" and second.startswith("-")))
                    and "pr" in args and any(verb in args for verb in gate_verbs))):
            # gh also accepts flags before or between the command words.
            try:
                from pr_test_gate import pr_test_gate
            except ModuleNotFoundError as error:
                if error.name != "pr_test_gate":
                    raise
            else:
                gate_rc = pr_test_gate(gh, args)
                if gate_rc == 64:
                    return 64
                if gate_rc == 0:
                    os.environ["_WT_PR_GATE_DONE"] = "1"
    read = describe(args, host)
    if not probe and (disabled or read.bucket is None):
        os.execv(gh, [gh, *args])
    # Keep captured diagnostics free of HTTP tracing and credential material.
    env = {key: value for key, value in os.environ.items() if key not in {"GH_DEBUG", "DEBUG"}}
    checks = args[:2] == ["pr", "checks"]
    if disabled:
        at = time.time()
        result = request(gh, args, env)
        return probe_reply(at, result.returncode, result.stdout, result.stderr, checks=checks)
    try:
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
        fetch_quota = lambda: quota_snapshot(gh, read.host, env)
        if probe:
            not_before = int(os.environ.get("FLEET_GH_NOT_BEFORE_MS", "0")) / 1000
            reply = guard.read(account, read, args, scope, True, fetch_quota,
                               lambda argv: request(gh, argv, env), run_id, not_before=not_before)
            return probe_reply(*reply, checks=checks)
        guard.admit(account, read, False, fetch_quota, run_id)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        if probe:
            raise Deferred(time.time() + RETRY, "guard-unavailable") from None
        # Keep manual and automated CLI callers usable during local guard failures.
    os.execv(gh, [gh, *args])


def probe_reply(at, code, out, err, *, checks):
    if out and (code == 0 or checks and code in {1, 8}):
        print(json.dumps({"at": str(int(at * 1_000_000)), "data": json.loads(out)}))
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
