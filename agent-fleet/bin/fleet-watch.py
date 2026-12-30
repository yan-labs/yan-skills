#!/usr/bin/env python3
"""Read Mini run evidence and dispatch due timers on the Mini."""
import argparse
import fcntl
from contextlib import closing
from collections import deque
from datetime import datetime, time as clock, timedelta
import hashlib
import json
import math
import os
from pathlib import Path
import re
import runpy
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from zoneinfo import ZoneInfo

FLEET = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FLEET / 'src'))
store = runpy.run_path(str(FLEET / 'src/watch-store.py'))
WAITING = ('queued', 'parked', 'waiting')
JOB_ACTIVE = {'running', 'queued', 'parked', 'waiting', 'starting', 'pending'}
JOB_SUCCESS = {'done', 'completed', 'succeeded', 'ok'}
HEARTBEAT_SECONDS = 90
STALLED_SECONDS = 1800
RUN_ID = re.compile(r'[\w.-]+', re.ASCII)
IDLE_LINE = re.compile(rb'\[agent-fleet (\d+)s\] still waiting')
PROGRESS_AT = re.compile(rb'\[agent-fleet (\d+)s\]')
TIMER_COMMANDS = {'code', 'run', 'run-many', 'grok-cli', 'opencode', 'copy', 'bulk', 'haiku', 'sonnet', 'opus', 'fable', 'gpt', 'openai', 'judge'}


record = store['read_record']
watch_dir = store['watch_dir']
guard_mailbox_write = store['guard_mailbox_write']


def timestamp(value, fallback):
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, AttributeError):
        return fallback


def record_alive(pid, command):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    if not command:
        return True
    actual = subprocess.run(['/bin/ps', '-ww', '-o', 'command=', '-p', str(pid)],
                            capture_output=True, text=True, timeout=2).stdout.strip()
    return not actual or actual == command


def progress(path, since):
    try:
        with path.open('rb') as log:
            info = os.fstat(log.fileno())
            offset = max(0, info.st_size - 65536)
            log.seek(offset)
            tail = log.read()
    except FileNotFoundError:
        return None, since
    last_idle = None
    for line in reversed(tail.splitlines(keepends=True)):
        end = offset + len(tail)
        tail = tail[:-len(line)]
        idle = IDLE_LINE.match(line)
        if idle:
            last_idle = last_idle or idle
            continue
        actual = PROGRESS_AT.match(line)
        elapsed = max(0, int(last_idle[1]) - int(actual[1])) if last_idle and actual else 0
        return f'{info.st_ino}:{end}', max(since, info.st_mtime - elapsed)
    return None, since


def transition(db, row, state, now, verdict=None, managed=False):
    if row['state'] == state:
        return
    sequence = row['transition'] + 1
    db.execute('UPDATE runs SET state=?, transition=?, changed=? WHERE id=?', (state, sequence, now, row['id']))
    if state in store['TERMINAL'] or (not managed and state in ('heartbeat', 'stalled')):
        kind = 'terminal' if state in store['TERMINAL'] else 'stall'
        reason = {'heartbeat': '监督心跳超过 90 秒', 'stalled': '进度超过 30 分钟未更新'}.get(state, store['terminal_summary'](state, verdict))
        key = f"{row['id']}:{sequence}"
        store['event'](db, row['id'], kind, reason, key)
        if kind == 'terminal' and db.execute('SELECT 1 FROM wait_terminals WHERE run=?', (row['id'],)).fetchone():
            db.execute("UPDATE events SET acked_by='wait' WHERE id=?", (key,))


_IGNORED_TERMINAL = {}


def reconcile(db, root, now):
    known = {row['id']: row for row in db.execute('SELECT * FROM runs')}
    records = {}
    if len(_IGNORED_TERMINAL) > 8192:
        _IGNORED_TERMINAL.clear()
    try:
        entries = list(os.scandir(root))
    except OSError:
        entries = []
    asks_seen_runs = set()
    for entry in entries:
        name = entry.name
        if name.endswith('.asks-seen') and not name.startswith('.'):
            asks_seen_runs.add(name[:-len('.asks-seen')])
            continue
        if not name.endswith('.json') or name.startswith('.'):
            continue
        is_attach = name.startswith('attach-') and name.endswith('.queue.json')
        is_detach = (not is_attach) and ('-detach-' in name or name.startswith('timer-')) and name.count('.') == 1
        if not is_attach and not is_detach:
            continue
        run = name[:-len('.queue.json')] if is_attach else name[:-5]
        if is_detach and run in known:
            continue
        try:
            st = entry.stat(follow_symlinks=False)
            sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            continue
        if _IGNORED_TERMINAL.get(name) == sig:
            continue
        path = Path(entry.path)
        if is_attach:
            queue = record(path)
            if (queue.get('runId') == run and
                    (queue.get('state') in (*WAITING, 'running') or
                     (queue.get('state') in store['TERMINAL'] and now - queue.get('finishedAt', 0) / 1000 <= 86400))):
                records[run] = (queue, {}, True)
            elif queue.get('state') in store['TERMINAL'] and now - queue.get('finishedAt', 0) / 1000 > 86400:
                _IGNORED_TERMINAL[name] = sig
        else:
            rec = record(path)
            if (rec.get('detach') and name == rec.get('runId', '') + '.json'
                    and (rec.get('status') not in store['TERMINAL']
                         or now - timestamp(rec.get('finishedAt'), 0) <= 86400)):
                records[rec['runId']] = (rec, None, False)
            elif rec.get('status') in store['TERMINAL'] and now - timestamp(rec.get('finishedAt'), 0) > 86400:
                _IGNORED_TERMINAL[name] = sig
    for run, row in known.items():
        if row['state'] in store['TERMINAL']:
            if run in asks_seen_runs and RUN_ID.fullmatch(run) and run not in ('.', '..'):
                with db:
                    store['legacy_asks'](db, root, run)
            continue
        if RUN_ID.fullmatch(run) and run not in ('.', '..'):
            attached = run.startswith('attach-')
            rec = record(root / (run + ('.queue.json' if attached else '.json')))
            records[run] = (rec, {} if attached else None, attached)

    def discover(run):
        if run in known:
            return
        rec, _, attached = records[run]
        if not rec:
            return
        store['bind'](db, run, **store['run_binding'](rec))
        known[run] = db.execute('SELECT * FROM runs WHERE id=?', (run,)).fetchone()

    collected = {}
    for run, (rec, queue, attached) in records.items():
        with db:
            db.execute('BEGIN IMMEDIATE')
            discover(run)
            row = known.get(run)
            if row is None or row['state'] in store['TERMINAL']:
                continue
            store['legacy_asks'](db, root, run)
            state = rec.get('state' if attached else 'status')
            if not state:
                if now - row['changed'] > HEARTBEAT_SECONDS and row['state'] == 'starting':
                    transition(db, row, 'failed', now)
                continue
            if state not in store['TERMINAL']:
                queue = record(root / (run + '.queue.json')) if queue is None else queue
                scheduled = queue.get('state')
                yielded = record(root / (run + '.yield'))
                stale = not attached and now - timestamp(rec.get('heartbeatAt'), now) > HEARTBEAT_SECONDS
                dead = (stale and rec.get('pid') and not record_alive(rec['pid'], rec.get('command'))
                        and not record_alive(rec.get('childPid'), rec.get('childCommand')))
                if dead:
                    state = 'failed'
                elif scheduled in WAITING:
                    state = scheduled
                elif yielded.get('type') == 'park' and not yielded.get('resolvedAt'):
                    state = 'parked'
                elif stale:
                    state = 'heartbeat'
                else:
                    since = timestamp(rec.get('startedAt'), queue.get('createdAt', now * 1000) / 1000)
                    mark, observed = progress(root / (run + '.log'), since)
                    if row['state'] in WAITING:
                        observed = now
                    elif mark == row['progress'] and row['progressed'] is not None:
                        observed = row['progressed']
                    db.execute('UPDATE runs SET progress=?, progressed=? WHERE id=?', (mark, observed, run))
                    state = 'stalled' if now - observed >= STALLED_SECONDS else 'running'
            rescue = rec.get('rescue') or {}
            if rescue.get('alert'):
                store['event'](db, run, 'stall', rescue['alert'], run + ':rescue')
            elif rescue and state == 'heartbeat' and now - timestamp(rec.get('heartbeatAt'), now) >= 300:
                store['event'](db, run, 'stall', '监督进程失联5分钟，已复查进程，无法证明旧执行者已退出，请核对日志后接手。', run + ':rescue')
            transition(db, row, state, now, rec.get('verdict'), bool(rescue))
            if state in store['ACTIVE']:
                collected[row['seat']] = collected.get(row['seat'], 0) + 1
    return collected


def evidence_summary(root, run, state, pid, meta, yielded, watch):
    """Collect log size, latest update timestamp, and artifact count for patrol binding."""
    mtimes = []
    log_size = 0
    log_candidates = [state.get('logPath'), pid.get('logPath'), str(root / (run + '.log'))]
    child_id = state.get('childRunId')
    if child_id and RUN_ID.fullmatch(child_id) and child_id not in ('.', '..'):
        log_candidates.append(str(root / (child_id + '.log')))
    for candidate in log_candidates:
        if not candidate:
            continue
        log_path = Path(candidate)
        try:
            if log_path.is_file():
                info = log_path.stat()
                log_size = info.st_size
                mtimes.append(info.st_mtime)
                break
        except OSError:
            continue

    artifacts = set()
    scan_truncated = False

    def record_file(path):
        try:
            if path.is_file() and not path.is_symlink():
                artifacts.add(str(path.resolve()))
                mtimes.append(path.stat().st_mtime)
        except OSError:
            pass

    report_path = state.get('reportPath') or pid.get('reportPath') or meta.get('report')
    if report_path:
        rp = Path(report_path)
        record_file(rp)
        record_file(rp.with_suffix('.checkpoint.md'))
    result_path = state.get('resultPath') or pid.get('resultPath') or str(root / (run + '.result.md'))
    if result_path:
        record_file(Path(result_path))

    artifact_dirs = []
    if state.get('artifactDir'):
        artifact_dirs.append(Path(state['artifactDir']))
    task_name = state.get('name') or pid.get('name') or meta.get('name')
    if task_name and RUN_ID.fullmatch(task_name) and task_name not in ('.', '..'):
        artifact_dirs.append(Path('/tmp') / task_name)
    # Task temp directories may contain whole checkouts and dependency trees. Keep
    # the common top-level artifacts observable without traversing those trees on
    # every 15-second dispatch tick. Explicitly registered artifacts are below.
    for directory in artifact_dirs:
        try:
            if directory.is_dir() and not directory.is_symlink():
                info = directory.stat()
                mtimes.append(info.st_mtime)
                with os.scandir(directory) as entries:
                    for index, entry in enumerate(entries):
                        if index >= 512:
                            scan_truncated = True
                            break
                        if entry.is_file(follow_symlinks=False):
                            record_file(Path(entry.path))
        except OSError:
            pass

    for item in (*(state.get('artifacts') or ()), *(pid.get('artifacts') or ())):
        if isinstance(item, str) and item:
            record_file(Path(item))

    yield_path = root / (run + '.yield')
    try:
        if yield_path.is_file():
            mtimes.append(yield_path.stat().st_mtime)
    except OSError:
        pass

    progress_at = watch.get('progressAt')
    if isinstance(progress_at, (int, float)) and not isinstance(progress_at, bool):
        mtimes.append(progress_at / 1000.0 if progress_at > 1e12 else float(progress_at))

    return {
        'logSize': log_size,
        'lastUpdatedAt': round(max(mtimes), 6) if mtimes else None,
        'artifactCount': len(artifacts),
        **({'artifactScanTruncated': True} if scan_truncated else {}),
    }


def overdue_asks(db, root, run_ids, now):
    ord_s, urg_s = float(os.environ.get('FLEET_ASK_OVERDUE_MS') or 600000) / 1000, float(os.environ.get('FLEET_ASK_URGENT_OVERDUE_MS') or 180000) / 1000
    def jsonl(path):
        try: return [json.loads(line) for line in path.read_text(encoding='utf8').splitlines() if line.strip()]
        except (OSError, ValueError): return []
    dm = root / 'deferred-mail'
    deferred = {(rid, m['askId']) for p in (dm.glob('*.json') if dm.is_dir() else ()) if (m := record(p)).get('askId')
                for rid in (m.get('runId'), m.get('askOwnerId')) if rid}
    live, candidates = set(run_ids), {}
    for p in (root.glob('*.asks') if root.is_dir() else ()):
        run = p.name[:-5]
        if run not in live and record(root / (run + '.json')).get('status') not in store['ACTIVE']: continue
        asks = [a for a in jsonl(p) if a.get('id') and a.get('kind') != 'progress']
        if not asks: continue
        answered = ({r.get('askId') for r in jsonl(root / (run + '.inbox')) if r.get('type') == 'say'}
                    | {r.get('id') for r in jsonl(root / (run + '.asks-expired'))})
        for a in asks:
            aid, at = a['id'], timestamp(a.get('at'), None)
            if aid in answered or (run, aid) in deferred or at is None: continue
            age = max(0.0, now - at)
            if age >= (urg_s if a.get('urgent') else ord_s):
                candidates[f'ask-overdue:{run}:{aid}'] = {'runId': run, 'id': aid, 'kind': a.get('kind'), 'urgent': bool(a.get('urgent')), 'ageMs': int(age * 1000)}
    if not candidates: return []
    with db:
        db.execute('BEGIN IMMEDIATE')
        return [candidates[k] for k in store['dispatch_wait_cursor'](db, 'watch-patrol:overdue', 0, list(candidates), interval=0)]


def patrol(db, root, now, reviews=None, emit_overdue=False):
    """Batch current facts and retain decisions only for identical evidence."""
    db.execute("""CREATE TABLE IF NOT EXISTS patrol (
        run TEXT PRIMARY KEY, evidence TEXT NOT NULL, due REAL NOT NULL,
        reviewed REAL, verdict TEXT, input_tokens INTEGER, evidence_summary TEXT
    )""")
    columns = {row['name'] for row in db.execute('PRAGMA table_info(patrol)')}
    if 'evidence_summary' not in columns:
        db.execute('ALTER TABLE patrol ADD COLUMN evidence_summary TEXT')
    rows = []
    active_slots = ','.join('?' * len(store['ACTIVE']))
    for row in db.execute(f"SELECT id,state,seat,progress FROM runs WHERE state IN ({active_slots}) ORDER BY id", store['ACTIVE']).fetchall():
        with db:
            run = row['id']
            if not RUN_ID.fullmatch(run) or run in ('.', '..'):
                continue
            pid = record(root / (run + '.pid.json'))
            state = record(root / (run + '.json')) or record(root / (run + '.queue.json'))
            if not pid and state.get('childRunId') and RUN_ID.fullmatch(state['childRunId']):
                pid = record(root / (state['childRunId'] + '.pid.json'))
            yielded = record(root / (run + '.yield'))
            watch = pid.get('supervision') or {}
            brief_path = state.get('briefPath') or pid.get('briefPath')
            meta = store['brief_metadata'](brief_path)
            actions = pid.get('actions') or meta.get('actions') or []
            production = bool('deploy-prod' in (pid.get('auth') or meta.get('auth') or []) or
                              re.search('发布|生产|部署', str(actions)))
            waiting = row['state'] in WAITING
            interval = 10 if production or row['state'] in ('stalled', 'heartbeat') else watch.get('intervalMinutes', 10)
            if row['state'] == 'parked' and not production:
                interval = 30
            hits = [] if waiting else watch.get('hits', [])
            summary = evidence_summary(root, run, state, pid, meta, yielded, watch)
            facts = {
                'runId': run, 'state': row['state'], 'intervalMinutes': interval, 'hits': hits,
                'decision': None if waiting else watch.get('decision'),
                'lastProgressAt': watch.get('progressAt'), 'tokenUsage': watch.get('tokenUsage', 'unknown'),
                'activeMs': pid.get('activeMs'), 'waitMs': pid.get('waitMs'), 'pollCount': pid.get('pollCount'), 'wakeCount': pid.get('wakeCount'),
                'events': [] if waiting else watch.get('recent', [])[-12:],
                'evidenceSummary': summary,
            }
            if row['state'] == 'parked':
                facts.update(waitKind=yielded.get('until', '').split(':')[0],
                             deadlineAt=(yielded['at'] + yielded['timeoutMs']
                                         if 'at' in yielded and 'timeoutMs' in yielded else None),
                             waitOwner=yielded.get('owner', '本单'))
            try:
                brief_digest = hashlib.sha256(Path(brief_path).read_bytes()).hexdigest() if brief_path else None
            except FileNotFoundError:
                brief_digest = None
            evidence = hashlib.sha256(json.dumps(
                [facts['state'], facts['lastProgressAt'], hits, facts['decision'], facts.get('deadlineAt'),
                 brief_digest, row['progress'] if not watch and not waiting else None,
                 summary['logSize'], summary['lastUpdatedAt'], summary['artifactCount'], summary.get('artifactScanTruncated')], sort_keys=True
            ).encode()).hexdigest()
            db.execute('BEGIN IMMEDIATE')
            if facts['decision'] == '交主会话' and not state.get('rescue'):
                key = f"{run}:{facts['lastProgressAt']}:{','.join(hits)}"
                store['event'](db, run, 'stall', '监督升级交主会话：' + '、'.join(hits), key)
            saved = db.execute('SELECT * FROM patrol WHERE run=?', (run,)).fetchone()
            same = saved is not None and saved['evidence'] == evidence
            same_interval = saved is not None and saved['due'] <= now + interval * 60
            due = saved['due'] if same_interval and saved['due'] > now else now + interval * 60
            review = (reviews or {}).get(run)
            reviewed = saved['reviewed'] if same else None
            verdict = saved['verdict'] if same else None
            input_tokens = saved['input_tokens'] if same else None
            if review and review.get('evidence') == evidence:
                verdict = review['verdict']
                reviewed = now
                input_tokens = review.get('inputTokens')
            db.execute(
                'INSERT OR REPLACE INTO patrol (run, evidence, due, reviewed, verdict, input_tokens, evidence_summary) VALUES (?,?,?,?,?,?,?)',
                (run, evidence, due, reviewed, verdict, input_tokens, json.dumps(summary, sort_keys=True)),
            )
            review_required = (row['state'] == 'parked' or not waiting) and verdict is None
            facts.update(evidence=evidence, nextReviewAt=due, reviewRequired=review_required,
                         reusedAt=reviewed, review=verdict, inputTokens=input_tokens)
            rows.append(facts)
    result = {
        'rows': rows,
        'reviewBatch': [row['runId'] for row in rows if row['reviewRequired']],
        'orphanJobs': find_orphan_jobs(root, now),
    }
    if emit_overdue:
        result['overdueAsks'] = overdue_asks(db, root, [row['runId'] for row in rows], now)
    return result


def wake_legacy_review_parks(db, root, now):
    """Wake supervisors pinned to a pre-review runtime after a linked review ends."""
    for row in db.execute("SELECT id FROM runs WHERE state='parked'").fetchall():
        run = row['id']
        if not RUN_ID.fullmatch(run) or run in ('.', '..'):
            continue
        entry = record(root / (run + '.yield'))
        condition = entry.get('until', '')
        if entry.get('resolvedAt'):
            continue
        if condition.startswith('compat-run:'):
            target = condition.split(':', 1)[1]
            candidates = []
            for path in root.glob('*-detach-*.json'):
                candidate = record(path)
                if candidate.get('detach') and path.name == candidate.get('runId', '') + '.json' and (candidate['runId'] == target or candidate.get('name') == target or candidate['runId'].startswith(target)):
                    candidates.append(candidate)
            if len(candidates) != 1 or candidates[0].get('status') not in store['TERMINAL']:
                continue
            wake = root / (run + '.wake.json')
            previous = record(wake)
            if previous.get('condition') == condition and previous.get('at', 0) >= entry.get('at', 0):
                continue
            temp = root / (run + '.review-wake.tmp')
            temp.write_text(json.dumps({'condition': condition, 'at': int(now * 1000), 'status': 'done' if candidates[0]['status'] == 'done' else 'failed', 'runId': candidates[0]['runId']}))
            os.replace(temp, wake)
            continue
        if condition != 'review':
            continue
        maker = record(root / (run + '.json'))
        name = maker.get('name')
        if not name:
            continue
        try:
            with (root / (run + '.asks')).open() as f:
                asks = [json.loads(line) for line in f if line.strip()]
        except (OSError, ValueError):
            continue
        asks = [a for a in asks if a.get('kind') == 'review']
        if not asks:
            continue
        requested = timestamp(asks[-1].get('at'), now)
        reviews = []
        for path in root.glob('*-detach-*.json'):
            candidate = record(path)
            if not candidate.get('detach') or path.name != candidate.get('runId', '') + '.json':
                continue
            metadata = store['brief_metadata'](candidate.get('briefPath'))
            if metadata.get('review') and metadata.get('for') == name and timestamp(candidate.get('startedAt'), 0) >= requested:
                reviews.append(candidate)
        if not reviews:
            continue
        review = min(reviews, key=lambda r: r.get('startedAt', ''))
        status = review.get('status')
        if status not in store['TERMINAL']:
            continue
        wake = root / (run + '.wake.json')
        previous = record(wake)
        if previous.get('condition') == 'review' and previous.get('at', 0) >= entry.get('at', 0):
            continue
        temp = root / (run + '.review-wake.tmp')
        temp.write_text(json.dumps({'condition': 'review', 'at': int(now * 1000),
                                    'status': 'done' if status == 'done' else 'failed',
                                    'reviewRunId': review['runId']}))
        os.replace(temp, wake)


_BOOT_AT_CACHE = None
_BOOT_AT_LOADED = False


def current_host():
    try:
        host = socket.gethostname()
        return host.strip() if isinstance(host, str) and host.strip() else None
    except OSError:
        return None


def current_boot_at():
    global _BOOT_AT_CACHE, _BOOT_AT_LOADED
    if _BOOT_AT_LOADED:
        return _BOOT_AT_CACHE
    _BOOT_AT_LOADED = True
    try:
        if sys.platform.startswith('linux'):
            text = Path('/proc/stat').read_text(encoding='utf-8')
            match = re.search(r'^btime\s+(\d+)\b', text, re.MULTILINE)
            _BOOT_AT_CACHE = int(match.group(1)) if match else None
            return _BOOT_AT_CACHE
        if sys.platform == 'darwin':
            sysctl_bin = '/usr/sbin/sysctl' if Path('/usr/sbin/sysctl').is_file() else 'sysctl'
            out = subprocess.run([sysctl_bin, '-n', 'kern.boottime'],
                                 capture_output=True, text=True, timeout=2).stdout
            match = re.search(r'\bsec\s*=\s*(\d+)', out)
            _BOOT_AT_CACHE = int(match.group(1)) if match else None
            return _BOOT_AT_CACHE
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    _BOOT_AT_CACHE = None
    return _BOOT_AT_CACHE


def _is_valid_boot_at(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def job_wrapper_alive(job_id, pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    try:
        actual = subprocess.run(['/bin/ps', '-ww', '-o', 'command=', '-p', str(pid)],
                                capture_output=True, text=True, timeout=2).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        actual = ''
    if actual:
        return '--job' in actual and job_id in actual
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def dead_wrapper_reason(job_id, rec):
    host = current_host()
    if not host or not isinstance(rec.get('host'), str) or rec.get('host') != host:
        return None
    boot_at = current_boot_at()
    rec_boot_at = rec.get('bootAt')
    if _is_valid_boot_at(rec_boot_at) and _is_valid_boot_at(boot_at) and abs(rec_boot_at - boot_at) > 2:
        return 'host-rebooted'
    pid = rec.get('pid')
    if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 and not job_wrapper_alive(job_id, pid):
        return 'wrapper-exited'
    return None


def atomic_write_json(path, payload):
    temp = path.parent / f'{path.name}.{os.getpid()}.tmp'
    fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(json.dumps(payload, ensure_ascii=False) + '\n')
    except BaseException:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    os.replace(temp, path)


def _job_status(rec):
    raw = rec.get('status') if isinstance(rec.get('status'), str) else rec.get('state') if isinstance(rec.get('state'), str) else ''
    return raw.strip().lower()


def _job_has_terminal_marker(rec):
    return (
        rec.get('finished') is True
        or rec.get('finishedAt') is not None
        or rec.get('endedAt') is not None
        or rec.get('code') is not None
        or rec.get('exitCode') is not None
        or rec.get('signal') is not None
        or rec.get('error') is not None
        or rec.get('exitReason') is not None
    )


def _to_epoch_sec(value, fallback):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value / 1000.0 if value > 1e12 else float(value)
    if isinstance(value, str):
        return timestamp(value, fallback)
    return fallback


def reconcile_job_record(root, job_id, now):
    if not RUN_ID.fullmatch(job_id) or job_id in ('.', '..'):
        return None
    job_path = root / f'{job_id}.job.json'
    if not job_path.exists():
        return {'status': 'failed', 'jobId': job_id, 'reason': 'job-missing', 'terminalAt': None}
    try:
        stat = job_path.stat()
        rec = json.loads(job_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'status': 'failed', 'jobId': job_id, 'reason': 'job-corrupt', 'terminalAt': None}
    if not isinstance(rec, dict):
        return {'status': 'failed', 'jobId': job_id, 'reason': 'job-corrupt', 'terminalAt': None}

    raw_status = _job_status(rec)
    if raw_status in JOB_ACTIVE:
        dead_reason = dead_wrapper_reason(job_id, rec)
        if dead_reason:
            try:
                stat = job_path.stat()
                fresh = json.loads(job_path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                return {'status': 'failed', 'jobId': job_id, 'reason': 'job-corrupt', 'terminalAt': None}
            if not isinstance(fresh, dict):
                return {'status': 'failed', 'jobId': job_id, 'reason': 'job-corrupt', 'terminalAt': None}
            fresh_status = _job_status(fresh)
            if fresh_status not in JOB_ACTIVE and (fresh_status or _job_has_terminal_marker(fresh)):
                rec = fresh
                raw_status = fresh_status
            else:
                confirmed_reason = (
                    dead_reason
                    if (fresh.get('host') == rec.get('host')
                        and fresh.get('bootAt') == rec.get('bootAt')
                        and fresh.get('pid') == rec.get('pid'))
                    else dead_wrapper_reason(job_id, fresh)
                )
                if not confirmed_reason:
                    return None
                now_ms = int(now * 1000)
                default_error = (
                    '宿主机已重启，后台作业包装进程已退出且未写终态'
                    if confirmed_reason == 'host-rebooted'
                    else '后台作业包装进程已退出且未写终态'
                )
                rec = {
                    **fresh,
                    'status': 'failed',
                    'code': None,
                    'exitCode': None,
                    'signal': fresh.get('signal'),
                    'exitReason': confirmed_reason,
                    'error': fresh.get('error') or default_error,
                    'finishedAt': fresh.get('finishedAt') if fresh.get('finishedAt') is not None else (fresh.get('endedAt') if fresh.get('endedAt') is not None else now_ms),
                    'endedAt': fresh.get('endedAt') if fresh.get('endedAt') is not None else (fresh.get('finishedAt') if fresh.get('finishedAt') is not None else now_ms),
                }
                atomic_write_json(job_path, rec)
                raw_status = 'failed'
        else:
            return None
    elif not raw_status and not _job_has_terminal_marker(rec):
        return None

    exit_code = rec.get('exitCode') if rec.get('exitCode') is not None else rec.get('code')
    if isinstance(exit_code, bool) or not isinstance(exit_code, (int, float)):
        exit_code = None
    succeeded = (raw_status in JOB_SUCCESS) if raw_status else (exit_code == 0 or rec.get('verdict') == 'ok')
    norm_status = rec.get('status') if isinstance(rec.get('status'), str) and rec.get('status').strip() else ('done' if succeeded else 'failed')
    mtime_ms = int(stat.st_mtime * 1000)
    ended_at = rec.get('endedAt') if rec.get('endedAt') is not None else (rec.get('finishedAt') if rec.get('finishedAt') is not None else mtime_ms)
    finished_at = rec.get('finishedAt') if rec.get('finishedAt') is not None else ended_at
    exit_reason = rec.get('exitReason')
    if exit_code is None and not exit_reason:
        exit_reason = f"signal:{rec['signal']}" if rec.get('signal') else ('spawn-error' if rec.get('error') else 'missing-exit-code')
    normalized = {
        **rec,
        'status': norm_status,
        'code': exit_code,
        'exitCode': exit_code,
        'signal': rec.get('signal'),
        'finishedAt': finished_at,
        'endedAt': ended_at,
        **({'exitReason': exit_reason} if exit_reason else {}),
    }
    if normalized != rec:
        atomic_write_json(job_path, normalized)
    return {
        'status': 'done' if succeeded else 'failed',
        'jobId': job_id,
        'jobStatus': raw_status or norm_status,
        'exitCode': exit_code,
        'exitReason': exit_reason,
        'terminalAt': _to_epoch_sec(ended_at, stat.st_mtime),
    }


def evaluate_job_condition(root, condition, now):
    if not isinstance(condition, str):
        return None
    if condition.startswith('job:'):
        return reconcile_job_record(root, condition[4:], now)
    if condition.startswith('all:') or condition.startswith('any:'):
        kind = condition[:3]
        try:
            children = json.loads(condition[4:])
        except ValueError:
            return None
        if not isinstance(children, list) or not children:
            return None
        results = [evaluate_job_condition(root, child, now) for child in children]
        if kind == 'all':
            for res in results:
                if res and res.get('status') != 'done':
                    return res
            if all(results):
                times = [res['terminalAt'] for res in results if isinstance(res.get('terminalAt'), (int, float))]
                return {'status': 'done', 'terminalAt': max(times) if times else None}
            return None
        for res in results:
            if res and res.get('status') == 'done':
                return res
        if all(results):
            return results[0]
        return None
    return None


def wake_legacy_job_parks(db, root, now):
    """Reconcile finished/dead job waits and wake parked legacy runs stuck past grace."""
    try:
        grace = max(0.0, float(os.environ.get('FLEET_STUCK_JOB_GRACE_SECONDS', '60')))
    except ValueError:
        grace = 60.0
    cursor = db.execute("SELECT id FROM runs WHERE state='parked'")
    rows = cursor.fetchall() if cursor is not None else []
    for row in rows:
        run = row['id']
        if not RUN_ID.fullmatch(run) or run in ('.', '..'):
            continue
        entry = record(root / (run + '.yield'))
        if entry.get('type') != 'park' or entry.get('resolvedAt'):
            continue
        condition = entry.get('until', '')
        if not isinstance(condition, str) or 'job:' not in condition:
            continue
        evaluated = evaluate_job_condition(root, condition, now)
        if not evaluated:
            continue
        park_at = entry.get('at')
        if not isinstance(park_at, (int, float)) or isinstance(park_at, bool):
            continue
        park_at_sec = _to_epoch_sec(park_at, now)
        terminal_at = evaluated.get('terminalAt')
        since = max(park_at_sec, terminal_at) if isinstance(terminal_at, (int, float)) else park_at_sec
        if now - since < grace:
            continue
        wake_path = root / (run + '.wake.json')
        previous = record(wake_path)
        if (previous.get('condition') == condition
                and previous.get('parkAt') == park_at
                and previous.get('source') == 'watch-job-reconcile'):
            continue
        atomic_write_json(wake_path, {
            'condition': condition,
            'parkAt': park_at,
            'at': int(now * 1000),
            'status': evaluated['status'],
            'source': 'watch-job-reconcile',
            **({'jobStatus': evaluated['jobStatus']} if evaluated.get('jobStatus') else {}),
            **({'exitCode': evaluated['exitCode']} if evaluated.get('exitCode') is not None else {}),
            **({'exitReason': evaluated['exitReason']} if evaluated.get('exitReason') else {}),
        })
        details = [f"status={evaluated['status']}"]
        if evaluated.get('jobStatus') and evaluated['jobStatus'] != evaluated['status']:
            details.append(f"jobStatus={evaluated['jobStatus']}")
        if evaluated.get('exitCode') is not None:
            details.append(f"exitCode={evaluated['exitCode']}")
        elif evaluated.get('exitReason'):
            details.append(f"exitReason={evaluated['exitReason']}")
        elif evaluated.get('reason'):
            details.append(f"reason={evaluated['reason']}")
        msg = {
            'type': 'say',
            'text': f"巡检自动唤醒：等待条件 {condition} 已进入终态（{'，'.join(details)}），请核对作业日志并继续执行。",
            'at': store['now_iso'](),
        }
        inbox_path = root / (run + '.inbox')
        fd = os.open(str(inbox_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, 'a', encoding='utf-8') as f:
            f.write(json.dumps(msg, ensure_ascii=False) + '\n')


RUN_TERMINAL = {'done', 'failed', 'stopped', 'blocked', 'cancelled', 'canceled', 'timeout'}


def _extract_job_ids(condition):
    if not isinstance(condition, str) or not condition:
        return []
    if condition.startswith('job:'):
        job_id = condition[4:]
        return [job_id] if (RUN_ID.fullmatch(job_id) and job_id not in ('.', '..')) else []
    if condition.startswith('all:') or condition.startswith('any:'):
        try:
            children = json.loads(condition[4:])
        except ValueError:
            return []
        if not isinstance(children, list):
            return []
        seen = []
        for child in children:
            for jid in _extract_job_ids(child):
                if jid not in seen:
                    seen.append(jid)
        return seen
    return []


def _ps_command(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return ''
    try:
        return subprocess.run(
            ['/bin/ps', '-ww', '-o', 'command=', '-p', str(pid)],
            capture_output=True, text=True, errors='replace', timeout=2,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def _ps_pgid(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return None
    try:
        out = subprocess.run(
            ['/bin/ps', '-o', 'pgid=', '-p', str(pid)],
            capture_output=True, text=True, errors='replace', timeout=2,
        ).stdout.strip()
        pgid = int(out)
        return pgid if pgid > 0 else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def _collect_descendants(root_pid):
    try:
        out = subprocess.run(
            ['/bin/ps', '-ax', '-o', 'pid=,ppid='],
            capture_output=True, text=True, errors='replace', timeout=2,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    children = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            children.setdefault(int(parts[1]), []).append(int(parts[0]))
    desc = []
    stack = list(children.get(root_pid, ()))
    seen = set()
    while stack:
        pid = stack.pop()
        if pid in seen or pid == root_pid:
            continue
        seen.add(pid)
        desc.append(pid)
        stack.extend(children.get(pid, ()))
    return desc


def _verify_job_wrapper_cmd(job_id, pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    cmd = _ps_command(pid)
    return bool(cmd and '--job' in cmd and job_id in cmd)


def _is_job_child_verified_alive(rec):
    pid = rec.get('childPid')
    expected = rec.get('childCommand')
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0 or not isinstance(expected, str) or not expected:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return _ps_command(pid) == expected


def _same_host_and_boot(rec):
    host = current_host()
    if rec.get('host') and (not host or rec.get('host') != host):
        return False
    boot_at = current_boot_at()
    rec_boot = rec.get('bootAt')
    if _is_valid_boot_at(rec_boot) and _is_valid_boot_at(boot_at) and abs(rec_boot - boot_at) > 2:
        return False
    return True


def _is_job_process_alive(job_id, rec):
    if not isinstance(rec, dict) or not _same_host_and_boot(rec):
        return False
    if _verify_job_wrapper_cmd(job_id, rec.get('pid')):
        return True
    if _is_job_child_verified_alive(rec):
        return True
    return False


def _find_archived_record(root, filename):
    parent = root.parent
    try:
        dirs = sorted(
            (d for d in parent.iterdir() if d.is_dir() and d.name.startswith('runs-archive-')),
            key=lambda d: d.name,
            reverse=True,
        )
    except OSError:
        return {}
    for arch in dirs:
        candidate = arch / filename
        if candidate.is_file():
            return record(candidate)
    return {}


def _has_live_successor(root, run_id, entries=None):
    cur = run_id
    seen = set()
    while isinstance(cur, str) and RUN_ID.fullmatch(cur) and cur not in ('.', '..') and cur not in seen:
        seen.add(cur)
        st = record(root / f'{cur}.json')
        if not st:
            break
        if cur != run_id and st.get('status') in ('running', 'queued', 'parked', 'waiting'):
            if record_alive(st.get('pid'), st.get('command')) or record_alive(st.get('childPid'), st.get('childCommand')):
                return True
        cur = st.get('successorRunId')
    if entries is None:
        try:
            entries = list(os.scandir(root))
        except OSError:
            entries = []
    for entry in entries:
        name = entry.name
        if not name.endswith('.adopted.json') or name.startswith('.'):
            continue
        adopter = name[:-len('.adopted.json')]
        if adopter == run_id or not RUN_ID.fullmatch(adopter) or adopter in ('.', '..'):
            continue
        st = record(root / f'{adopter}.json')
        if not (st and st.get('status') in ('running', 'queued', 'parked', 'waiting') and
                (record_alive(st.get('pid'), st.get('command')) or record_alive(st.get('childPid'), st.get('childCommand')))):
            continue
        # Walk adoption chain from adopter
        stack = [adopter]
        visited = set()
        while stack:
            node = stack.pop()
            if node in visited:
                continue
            visited.add(node)
            if node == run_id:
                return True
            adopted = record(root / f'{node}.adopted.json').get('runs')
            if isinstance(adopted, list):
                stack.extend(r for r in adopted if isinstance(r, str) and RUN_ID.fullmatch(r) and r not in ('.', '..'))
    return False


def parent_terminal_info(root, run_id, include_archive=True, entries=None):
    if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id) or run_id in ('.', '..'):
        return None
    state = record(root / f'{run_id}.json')
    if not state and include_archive:
        state = _find_archived_record(root, f'{run_id}.json')
    if state.get('detach') or isinstance(state.get('status'), str):
        if _has_live_successor(root, run_id, entries=entries):
            return None
        status = state.get('status')
        if status in RUN_TERMINAL:
            return {
                'runId': run_id,
                'name': state.get('name'),
                'status': status,
                'finishedAt': state.get('finishedAt'),
                'cwd': state.get('cwd'),
            }
        if (status == 'running' and state.get('pid')
                and not record_alive(state.get('pid'), state.get('command'))
                and not record_alive(state.get('childPid'), state.get('childCommand'))):
            return {
                'runId': run_id,
                'name': state.get('name'),
                'status': 'dead',
                'finishedAt': state.get('heartbeatAt'),
                'cwd': state.get('cwd'),
            }
        return None
    queue = record(root / f'{run_id}.queue.json')
    if isinstance(queue.get('state'), str):
        qstate = queue.get('state')
        if qstate in RUN_TERMINAL:
            fin = queue.get('finishedAt')
            fin_iso = datetime.fromtimestamp(fin / 1000.0, tz=ZoneInfo('UTC')).isoformat().replace('+00:00', 'Z') if isinstance(fin, (int, float)) else None
            return {'runId': run_id, 'name': queue.get('name'), 'status': qstate, 'finishedAt': fin_iso, 'cwd': queue.get('cwd')}
        if queue.get('pid') and not record_alive(queue.get('pid'), queue.get('command')):
            return {'runId': run_id, 'name': queue.get('name'), 'status': 'dead', 'finishedAt': None, 'cwd': queue.get('cwd')}
        return None
    pid_rec = record(root / f'{run_id}.pid.json')
    if not pid_rec and include_archive:
        pid_rec = _find_archived_record(root, f'{run_id}.pid.json')
    if pid_rec:
        if pid_rec.get('finished') is True:
            verdict = pid_rec.get('verdict')
            status = 'done' if verdict == 'ok' else ('stopped' if verdict == 'stopped' else 'failed')
            return {'runId': run_id, 'name': pid_rec.get('name'), 'status': status, 'finishedAt': pid_rec.get('finishedAt'), 'cwd': pid_rec.get('cwd')}
        if pid_rec.get('pid') and not record_alive(pid_rec.get('pid'), pid_rec.get('command')):
            return {'runId': run_id, 'name': pid_rec.get('name'), 'status': 'dead', 'finishedAt': pid_rec.get('heartbeatAt'), 'cwd': pid_rec.get('cwd')}
        return None
    return None


def find_orphan_jobs(root, now=None):
    if now is None:
        now = time.time()
    try:
        entries = list(os.scandir(root))
    except OSError:
        return []
    live_jobs = []
    for entry in entries:
        name = entry.name
        if not name.endswith('.job.json') or name.startswith('.'):
            continue
        job_id = name[:-len('.job.json')]
        if not RUN_ID.fullmatch(job_id) or job_id in ('.', '..'):
            continue
        rec = record(Path(entry.path))
        if not rec or not _is_job_process_alive(job_id, rec):
            continue
        live_jobs.append((job_id, rec))
    if not live_jobs:
        return []

    active_waiters = {}
    legacy_parents = {}
    needs_legacy = any(not rec.get('parentRunId') for _, rec in live_jobs)
    for entry in entries:
        name = entry.name
        if name.startswith('.'):
            continue
        if name.endswith('.yield'):
            run_id = name[:-len('.yield')]
            if not RUN_ID.fullmatch(run_id) or run_id in ('.', '..'):
                continue
            y = record(Path(entry.path))
            until = y.get('until')
            if not isinstance(until, str) or 'job:' not in until:
                continue
            jids = _extract_job_ids(until)
            if y.get('type') == 'park' and not y.get('resolvedAt') and parent_terminal_info(root, run_id, include_archive=False, entries=entries) is None:
                for jid in jids:
                    active_waiters.setdefault(jid, set()).add(run_id)
            if needs_legacy:
                at = y.get('at') if isinstance(y.get('at'), (int, float)) else 0
                for jid in jids:
                    prev = legacy_parents.get(jid)
                    if prev is None or at >= prev[1]:
                        legacy_parents[jid] = (run_id, at)
        elif needs_legacy and name.endswith('.wait-receipt.json'):
            run_id = name[:-len('.wait-receipt.json')]
            if not RUN_ID.fullmatch(run_id) or run_id in ('.', '..'):
                continue
            receipt = record(Path(entry.path))
            cond = receipt.get('condition')
            if not isinstance(cond, str) or 'job:' not in cond:
                continue
            at = receipt.get('deadlineAt') if isinstance(receipt.get('deadlineAt'), (int, float)) else 0
            for jid in _extract_job_ids(cond):
                prev = legacy_parents.get(jid)
                if prev is None or at >= prev[1]:
                    legacy_parents[jid] = (run_id, at)

    now_ms = int(now * 1000)
    orphans = []
    for job_id, rec in live_jobs:
        parent_id = rec.get('parentRunId') or (legacy_parents.get(job_id) or (None, 0))[0]
        if not parent_id:
            continue
        parent = parent_terminal_info(root, parent_id, include_archive=True, entries=entries)
        if not parent:
            continue
        if active_waiters.get(job_id):
            continue
        started_at = rec.get('startedAt')
        age_ms = max(0, now_ms - int(started_at)) if isinstance(started_at, (int, float)) and not isinstance(started_at, bool) else None
        orphans.append({
            'jobId': job_id,
            'pid': rec.get('pid'),
            'childPid': rec.get('childPid'),
            'status': _job_status(rec) or 'running',
            'parentRunId': parent_id,
            'parentName': parent.get('name'),
            'parentStatus': parent.get('status'),
            'parentFinishedAt': parent.get('finishedAt'),
            'startedAt': started_at,
            'ageMs': age_ms,
            'cwd': rec.get('cwd') or parent.get('cwd'),
            'command': rec.get('command'),
            'logPath': rec.get('logPath') or str(root / f'{job_id}.job.log'),
            'ownership': 'explicit' if rec.get('parentRunId') else 'yield-ref',
        })
    orphans.sort(key=lambda o: o.get('startedAt') or 0)
    return orphans


def terminate_orphan_job(root, orphan, now, grace=2.0):
    job_id = orphan['jobId']
    job_path = root / f'{job_id}.job.json'
    rec = record(job_path)
    if not rec or not _same_host_and_boot(rec):
        return None
    wrapper_pid = rec.get('pid') if isinstance(rec.get('pid'), int) and not isinstance(rec.get('pid'), bool) and rec.get('pid') > 0 else None
    wrapper_verified = bool(wrapper_pid and _verify_job_wrapper_cmd(job_id, wrapper_pid))
    child_pid = rec.get('childPid') if isinstance(rec.get('childPid'), int) and not isinstance(rec.get('childPid'), bool) and rec.get('childPid') > 0 else None
    child_verified = bool(child_pid and _is_job_child_verified_alive(rec))
    if not wrapper_verified and not child_verified:
        return None

    my_pid = os.getpid()
    my_pgid = os.getpgrp()
    desc_pids = set()
    if wrapper_verified:
        desc_pids.update(_collect_descendants(wrapper_pid))
    if child_verified:
        desc_pids.add(child_pid)
        desc_pids.update(_collect_descendants(child_pid))
    desc_pids.discard(my_pid)
    if wrapper_pid:
        desc_pids.discard(wrapper_pid)
    descendants = []
    for dpid in desc_pids:
        cmd = _ps_command(dpid)
        if cmd:
            descendants.append((dpid, cmd))
    safe_pgid = (
        wrapper_pid
        if (wrapper_verified and wrapper_pid != my_pid and _ps_pgid(wrapper_pid) == wrapper_pid and my_pgid != wrapper_pid)
        else None
    )

    if wrapper_verified and wrapper_pid != my_pid:
        try:
            os.kill(wrapper_pid, signal.SIGTERM)
        except OSError:
            pass
    for dpid, cmd in reversed(descendants):
        if _ps_command(dpid) == cmd:
            try:
                os.kill(dpid, signal.SIGTERM)
            except OSError:
                pass
    if safe_pgid and _verify_job_wrapper_cmd(job_id, wrapper_pid):
        try:
            os.kill(-safe_pgid, signal.SIGTERM)
        except OSError:
            pass

    def any_alive():
        if wrapper_pid and _verify_job_wrapper_cmd(job_id, wrapper_pid):
            return True
        if child_pid and _is_job_child_verified_alive(rec):
            return True
        for dpid, cmd in descendants:
            if _ps_command(dpid) == cmd:
                return True
        return False

    deadline = time.monotonic() + max(0.0, float(grace))
    while time.monotonic() < deadline and any_alive():
        time.sleep(0.05)

    escalated = False
    if any_alive():
        escalated = True
        for dpid, cmd in reversed(descendants):
            if _ps_command(dpid) == cmd:
                try:
                    os.kill(dpid, signal.SIGKILL)
                except OSError:
                    pass
        if child_pid and _is_job_child_verified_alive(rec):
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass
        wrapper_still = bool(wrapper_pid and _verify_job_wrapper_cmd(job_id, wrapper_pid))
        if wrapper_still and wrapper_pid != my_pid:
            try:
                os.kill(wrapper_pid, signal.SIGKILL)
            except OSError:
                pass
        if safe_pgid and (wrapper_still or any(_ps_command(dpid) == cmd and _ps_pgid(dpid) == safe_pgid for dpid, cmd in descendants)):
            try:
                os.kill(-safe_pgid, signal.SIGKILL)
            except OSError:
                pass
        kill_deadline = time.monotonic() + 0.5
        while time.monotonic() < kill_deadline and any_alive():
            time.sleep(0.05)

    exited = not any_alive()
    reason = f"orphan-parent-{orphan.get('parentStatus') or 'terminal'}"
    now_ms = int(now * 1000)
    fresh = record(job_path) or rec
    fresh_status = _job_status(fresh)
    if fresh.get('readyFd') and fresh_status == 'done' and fresh.get('exitReason') == 'ready-signal':
        atomic_write_json(job_path, {**fresh, 'terminatedAt': now_ms, 'stopReason': reason})
    elif fresh_status in JOB_ACTIVE or fresh.get('exitReason') in ('wrapper-signal:SIGTERM', 'signal:SIGTERM', 'signal:SIGKILL'):
        atomic_write_json(job_path, {
            **fresh,
            'status': 'stopped',
            'code': None,
            'exitCode': None,
            'signal': 'SIGKILL' if escalated else (fresh.get('signal') or 'SIGTERM'),
            'finishedAt': now_ms,
            'endedAt': now_ms,
            'exitReason': reason,
        })
    print(f"reaped orphan job {job_id} (parent={orphan['parentRunId']} {orphan['parentStatus']}, pid={wrapper_pid}, exited={exited})", file=sys.stderr, flush=True)
    return {'jobId': job_id, 'exited': exited, 'escalated': escalated, 'reason': reason}


def reap_orphan_jobs(root, now=None, grace=2.0):
    if now is None:
        now = time.time()
    try:
        settle_grace = max(0.0, float(os.environ.get('FLEET_ORPHAN_JOB_GRACE_SECONDS', '2')))
    except ValueError:
        settle_grace = 2.0
    orphans = find_orphan_jobs(root, now)
    results = []
    for orphan in orphans:
        finished_at = orphan.get('parentFinishedAt')
        if finished_at and settle_grace > 0:
            fin_sec = timestamp(finished_at, 0)
            if fin_sec > 0 and now - fin_sec < settle_grace:
                continue
        res = terminate_orphan_job(root, orphan, now, grace=grace)
        if res is not None:
            results.append(res)
    return results


def next_due(timer, now):
    rule = timer['rule']
    if rule == 'once':
        return None
    if not re.fullmatch(r'daily \d\d:\d\d', rule):
        raise ValueError('定时规则须为 once 或 daily HH:MM')
    zone = ZoneInfo(timer['timezone'])
    current = datetime.fromtimestamp(max(now, timer['due']), zone)
    candidate = datetime.combine(current.date(), clock.fromisoformat(rule[6:]), zone)
    return (candidate if candidate.timestamp() > current.timestamp() else candidate + timedelta(days=1)).timestamp()


def timer_run(timer):
    key = json.dumps([timer['id'], timer['due']], separators=(',', ':'))
    return 'timer-' + hashlib.sha256(key.encode()).hexdigest()


def dispatch(db, now, fleet=None):
    from lookback import scan
    scan(db, now)
    if fleet is None:
        # Newly started jobs use current; a resident watcher exits cleanly after a switch.
        runtime = (Path.home() / '.agent-fleet/runtime').resolve()
        fleet = (runtime / 'current/agent-fleet/bin/fleet'
                 if FLEET.parent.parent == runtime else FLEET / 'bin/fleet')
    timers = db.execute('SELECT * FROM timers WHERE due<=? ORDER BY due,id', (now,)).fetchall()
    for timer in timers:
        try:
            zone = ZoneInfo(timer['timezone'])
            due = next_due(timer, now)
            action = json.loads(timer['action'])
            argv = action['argv']
            if (not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv)
                    or argv[0] not in TIMER_COMMANDS or '--attach' in argv
                    or '--no-wait' in argv or '--help' in argv):
                raise ValueError('定时动作须为 fleet 后台派单参数数组')
            run = timer_run(timer)
            with db:
                db.execute('BEGIN IMMEDIATE')
                store['bind'](db, run, seat=timer['seat'])
            claimed = lambda: db.execute('SELECT timer_claimed FROM runs WHERE id=?', (run,)).fetchone()[0]
            if not claimed():
                env = {**os.environ, 'FLEET_SEAT': timer['seat'], 'FLEET_WATCH_TIMER_RUN': run, 'TZ': zone.key}
                result = subprocess.run([str(fleet), *argv, '--no-wait'], cwd=action['cwd'], env=env,
                                        capture_output=True, timeout=25)
                if not claimed():
                    raise ValueError(f'派单尚未收到持久回执（退出码 {result.returncode}）')
            with db:
                db.execute('UPDATE timers SET due=? WHERE id=? AND due=?', (due, timer['id'], timer['due']))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            print(f"timer {timer['id']}: {type(error).__name__}", file=sys.stderr, flush=True)


def bounded_busy(db, label, operation):
    """Bound lock waits; leave the connection usable for the next operation."""
    deadline = time.monotonic() + 2.0
    db.execute('PRAGMA busy_timeout=500')
    try:
        for attempt in range(2):
            try:
                return operation()
            except sqlite3.OperationalError as error:
                code = getattr(error, 'sqlite_errorcode', None)
                if code != 5 and not (code is None and str(error) == 'database is locked'):
                    raise
                db.rollback()
                if attempt == 1 or time.monotonic() >= deadline:
                    print(f'WARN: {label} database busy; skipping this cycle', file=sys.stderr, flush=True)
                    return None
    finally:
        db.execute('PRAGMA busy_timeout=10000')


class RunsArchiveSupervisor:
    """Periodically archive settled runs/jobs/deferred-mail out of hot runs/ without blocking watch."""
    def __init__(self, interval=900):
        self.interval = max(60, float(interval))
        self.next_at = 0
        self.child = None

    def tick(self, now):
        if os.environ.get('FLEET_NO_RUNS_ARCHIVE') == '1':
            return
        # Skip isolated test runs dirs unless explicitly enabled.
        if os.environ.get('AGENT_FLEET_RUNS_DIR') and os.environ.get('FLEET_RUNS_ARCHIVE_ENABLE') != '1':
            return
        if self.child is not None:
            status = self.child.poll()
            if status is None:
                return
            if status:
                print(f'runs-archive exited {status}', file=sys.stderr, flush=True)
            self.child = None
        if now < self.next_at:
            return
        self.next_at = now + self.interval
        runtime = Path.home() / '.agent-fleet/runtime'
        script = (runtime / 'current/agent-fleet/bin/fleet-runs-archive.mjs'
                  if FLEET.parent.parent == runtime else FLEET / 'bin/fleet-runs-archive.mjs')
        if not script.is_file():
            return
        try:
            self.child = subprocess.Popen(
                ['node', str(script), '--quiet'],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except OSError as error:
            print(f'runs-archive: {type(error).__name__}', file=sys.stderr, flush=True)


def runtime_switched():
    try:
        runtime = (Path.home() / '.agent-fleet/runtime').resolve()
        if FLEET.parent.parent != runtime:
            return False
        current = (runtime / 'current/agent-fleet').resolve(strict=True)
        return current != FLEET
    except OSError:
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--dispatch', action='store_true', help='启用定时派发。默认只采集。')
    parser.add_argument('--patrol', action='store_true', help='输出全部在途任务及待复核批次（JSON）。')
    parser.add_argument('--record-reviews', action='store_true', help='从标准输入接收 runId 到 evidence、verdict、inputTokens 的 JSON 映射。')
    args = parser.parse_args()
    if args.once or args.patrol or args.record_reviews:
        return serve(args)
    directory = watch_dir()
    guard_mailbox_write(directory / 'mailbox.sqlite3')
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / 'supervisor.lock').open('a') as singleton:
        try:
            fcntl.flock(singleton, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('已有盯单进程在运行', file=sys.stderr)
            return
        serve(args, directory)


def standby_tick(db, now, config, previous):
    try:
        for p in json.loads(config.read_text()):
            if p.get('enabled') is not True: continue
            key, owner = p['project'], p['owner']
            child, last, cursor, prior = previous.get(key, (None, False, 0, 0))
            if child and child.poll() is None: continue
            path = config.parent / 'standby' / (hashlib.sha256(key.encode()).hexdigest() + '.db')
            state = {}
            if path.exists():
                with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0)) as conn:
                    state = json.loads(next(conn.execute('SELECT data FROM lease WHERE id=1'), ('{}',))[0])
            seen, live = db.execute("""SELECT coalesce((SELECT at FROM dispatch_presence WHERE owner=?),0),
                exists(SELECT 1 FROM dispatch_listeners WHERE owner=? AND expiry>?)""", (owner, owner, now)).fetchone()
            seen = now if live else max(seen, prior)
            end = db.execute('SELECT coalesce(max(rowid),0) FROM events').fetchone()[0]
            changed = end > cursor and db.execute('SELECT 1 FROM events WHERE rowid>? AND seat=? LIMIT 1', (cursor, p['seat'])).fetchone()
            main = state.get('role') == 'main'
            urgent = main and now - max(seen, state['seen']) >= 180000
            if main: due = now >= state['until'] or urgent and (not last or changed)
            else: due = changed or now >= (state.get('job') or {}).get('until', state.get('next', 0)) or (
                not state.get('announced') and seen > state.get('seen', 0))
            if due or (child and child.returncode):
                child = subprocess.Popen(['node', str(FLEET / 'src/standby-worker.mjs'), 'tick', key, str(seen)],
                                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
            previous[key] = child, urgent, end, seen
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as error:
        print('替班检查失败', type(error).__name__, file=sys.stderr)

def serve(args, directory=None):
    reviews = None
    if args.record_reviews:
        raw = json.load(sys.stdin)
        reviews = {}
        for run, review in raw.items():
            result = subprocess.run([str(FLEET / 'bin/redact')], input=review['verdict'],
                                    capture_output=True, text=True, check=True, timeout=5)
            reviews[run] = {**review, 'verdict': result.stdout.strip()}
    root = store['runs_root']()
    try:
        archive_interval = float(os.environ.get('FLEET_RUNS_ARCHIVE_INTERVAL_SECONDS', '900'))
    except ValueError:
        archive_interval = 900.0
    runs_archive = RunsArchiveSupervisor(archive_interval)
    config = watch_dir() / 'standby.json'
    standby = {} if args.dispatch and not args.once and config.is_file() else None
    takeover, takeovers = runpy.run_path(str(FLEET / 'src/takeover.py')), {}
    with closing(store['connect']()) as db:
        previous = None
        while True:
            started = time.monotonic()
            now = time.time()
            one_shot = args.once or args.patrol or args.record_reviews
            if one_shot:
                seats = reconcile(db, root, now)
                facts = patrol(db, root, now, reviews, emit_overdue=args.patrol)
            else:
                seats = bounded_busy(db, 'reconcile', lambda: reconcile(db, root, now))
                facts = bounded_busy(db, 'patrol', lambda: patrol(db, root, now, reviews))
            if args.patrol or args.record_reviews:
                if args.patrol and not args.record_reviews:
                    wake_legacy_job_parks(db, root, time.time())
                print(json.dumps(facts, ensure_ascii=False))
                return
            if seats is not None and (args.once or seats != previous):
                print(json.dumps({'runs': sum(seats.values()), 'seats': seats}, ensure_ascii=False), flush=True)
                previous = seats
            if args.dispatch:
                action = lambda: (wake_legacy_review_parks(db, root, time.time()), wake_legacy_job_parks(db, root, time.time()), reap_orphan_jobs(root, time.time()), dispatch(db, time.time()))
                if one_shot:
                    action()
                else:
                    bounded_busy(db, 'dispatch', action)
                if not one_shot:
                    runs_archive.tick(time.monotonic())
                    if standby is not None: standby_tick(db, store['millis'](), config, standby)
                    takeover['tick'](db, store['millis'](), config.parent, takeovers)
            if directory and seats is not None and facts is not None:
                (directory / 'supervisor.heartbeat').touch()
            if args.once:
                return
            if runtime_switched():
                return
            time.sleep(max(1, 15 - (time.monotonic() - started)))


if __name__ == '__main__':
    main()
