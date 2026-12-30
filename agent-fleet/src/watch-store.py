"""Mini fleet mailbox. All writes and generation checks run in SQLite transactions."""
import argparse
import hashlib
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import pwd
import re
import random
import sqlite3
import subprocess
import sys
import time
from urllib.parse import urlsplit

from query_guard import guarded_main, output_closed, timeout_seconds

FLEET = Path(__file__).resolve().parents[1]
ACTIVE = ('starting', 'queued', 'running', 'parked', 'waiting', 'stalled', 'heartbeat')
TERMINAL = ('done', 'failed', 'stopped', 'blocked')
SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, seat TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'starting',
  transition INTEGER NOT NULL DEFAULT 0, changed REAL NOT NULL DEFAULT (strftime('%s','now')),
  timer_claimed INTEGER NOT NULL DEFAULT 0,
  progress TEXT, progressed REAL
);
CREATE INDEX IF NOT EXISTS runs_seat ON runs(seat);
CREATE TABLE IF NOT EXISTS seats (id TEXT PRIMARY KEY, session TEXT NOT NULL, started REAL NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  seat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(seat,id)
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, seat TEXT NOT NULL, run TEXT NOT NULL, kind TEXT NOT NULL,
  summary TEXT NOT NULL, at TEXT NOT NULL, acked_by TEXT
);
CREATE INDEX IF NOT EXISTS events_unread ON events(seat) WHERE acked_by IS NULL;
CREATE TABLE IF NOT EXISTS dispatch_owner_changes (
  seq INTEGER PRIMARY KEY, task TEXT NOT NULL, original TEXT NOT NULL, owner TEXT NOT NULL,
  at INTEGER NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dispatch_owner_task ON dispatch_owner_changes(task, seq);
CREATE TABLE IF NOT EXISTS dispatch_closed (
  task TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, disposition TEXT NOT NULL,
  reason TEXT, successor TEXT
);
CREATE TABLE IF NOT EXISTS dispatch_presence (
  owner TEXT PRIMARY KEY, at INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS dispatch_notices (
  task TEXT NOT NULL, owner TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL,
  event TEXT NOT NULL, PRIMARY KEY(task, owner, phase)
);
CREATE TABLE IF NOT EXISTS dispatch_listeners (
  owner TEXT NOT NULL, pid INTEGER NOT NULL, expiry INTEGER NOT NULL, PRIMARY KEY(owner, pid)
);
CREATE TABLE IF NOT EXISTS dispatch_wait_scopes (
  scope TEXT PRIMARY KEY, since INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_wakes (scope TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dispatch_wait_seen (
  scope TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(scope, event)
);
CREATE TABLE IF NOT EXISTS dispatch_wait_seen_at (
  scope TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(scope, event)
);
CREATE TABLE IF NOT EXISTS wait_terminals (run TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS lookbacks (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, baseline REAL NOT NULL,
  command TEXT NOT NULL, delay TEXT NOT NULL, due REAL NOT NULL, owner TEXT NOT NULL,
  line TEXT NOT NULL, project TEXT NOT NULL, lease REAL DEFAULT 0, status TEXT, summary TEXT
);
CREATE INDEX IF NOT EXISTS lookbacks_due ON lookbacks(due) WHERE status IS NULL;
CREATE TABLE IF NOT EXISTS timers (
  id TEXT PRIMARY KEY, seat TEXT NOT NULL, rule TEXT NOT NULL, timezone TEXT NOT NULL,
  action TEXT NOT NULL, due REAL
);
"""


def watch_dir():
    return Path(os.environ.get('FLEET_WATCH_DIR') or
                (Path(os.environ['AGENT_FLEET_RUNS_DIR']) / '.watch'
                 if os.environ.get('AGENT_FLEET_RUNS_DIR') else Path.home() / '.agent-fleet/watch'))


def same_mailbox(path, official):
    if path.resolve() == official.resolve():
        return True
    try:
        return path.samefile(official)
    except FileNotFoundError:
        return False


def guard_mailbox_write(path=None):
    # HOME can point to a fixture while an override still names the account's real mailbox.
    state_dirs = {(home / '.agent-fleet').resolve() for home in
                  (Path.home(), Path(pwd.getpwuid(os.getuid()).pw_dir))}
    release = FLEET.parent
    targets = [state for state in state_dirs if path is None or
               same_mailbox(path, state / 'watch/mailbox.sqlite3')]
    for state in targets:
        marker = release / '.fleet-release'
        if (release.parent == (state / 'runtime').resolve()
                and re.fullmatch(r'[0-9a-f]{12}', release.name)
                and marker.is_file()
                and re.fullmatch(release.name + r'[0-9a-f]{28}', marker.read_text().strip())):
            return
    if targets:
        raise ValueError('未正式安装的 Fleet 不可写正式派单库。请使用隔离副本，'
                         '设置 FLEET_WATCH_DIR=<副本目录>（内含 mailbox.sqlite3）后重试。')


def connect():
    root = watch_dir()
    path = root / 'mailbox.sqlite3'
    guard_mailbox_write(path)
    os.umask(0o077)
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o700)
    db = sqlite3.connect(path, timeout=10)
    db.execute('PRAGMA busy_timeout=10000')
    try:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript(SCHEMA)
        migrate(db)
        return db
    except BaseException:
        db.close()
        raise


def seat_for(cwd):
    if not cwd:
        return None
    try:
        common = subprocess.check_output(
            ['git', '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
            text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
    except (OSError, subprocess.SubprocessError):
        return None
    path = Path(common).resolve()
    try:
        origin = subprocess.check_output(
            ['git', '--git-dir', str(path), 'config', '--local', '--get', 'remote.origin.url'],
            text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
    except (OSError, subprocess.SubprocessError):
        origin = ''
    if '://' in origin:
        url = urlsplit(origin)
        host, repo = url.hostname, url.path
    else:
        match = re.fullmatch(r'(?:[^@/]+@)?([\w.-]+):([^?#]+)', origin)
        host, repo = match.groups() if match else (None, '')
    if host and re.fullmatch(r'/[\w.-]+(?:/[\w.-]+)+', '/' + repo.strip('/')):
        return host.lower() + '/' + repo.strip('/').removesuffix('.git')

    import mini
    for home in (Path.home().resolve(), Path(mini.LOCAL_HOME), Path(mini.REMOTE_HOME)):
        if home.is_absolute() and path.is_relative_to(home):
            parts = path.relative_to(home).parts
            if parts and parts[0].lower() == 'project':
                parts = ('project', *parts[1:])
            return '~/' + '/'.join(parts)
    return str(path)


def dispatch_session():
    return os.environ.get('FLEET_DISPATCH_SESSION') or os.environ.get('CLAUDE_CODE_SESSION_ID') or os.environ.get('CODEX_THREAD_ID')


def line_seat(repo, line):
    return f'{repo}#{line}' if line else repo


def current_seat(cwd, session=None, repo=None):
    line = os.environ.get('FLEET_LINE')
    if not line and os.environ.get('FLEET_SEAT'):
        return os.environ['FLEET_SEAT']
    base = seat_for(cwd) or seat_for(repo)
    return line_seat(base, line or session or dispatch_session()) if base else None


def brief_metadata(brief):
    if not brief:
        return {}
    metadata = read_record(Path(brief).with_suffix('.json'))
    return metadata if isinstance(metadata, dict) else {}


def run_binding(state):
    metadata = brief_metadata(state.get('briefPath'))
    # sessionId belongs to the executor, so it cannot establish dispatch ownership.
    return dict(cwd=state.get('cwd'), parent=state.get('parentRunId'),
                repo=(state.get('object') or metadata.get('object') or {}).get('repo'),
                seat=state.get('watchSeat') or metadata.get('watch_seat'),
                line=state.get('watchLine') or state.get('dispatchSession') or metadata.get('dispatch_session'))


def terminal_summary(state, verdict):
    return f'{verdict}/{state}' if verdict else state


def migrate(db):
    if db.execute('PRAGMA user_version').fetchone()[0] >= 2:
        return
    with db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('PRAGMA user_version').fetchone()[0] >= 2:
            return
        root = runs_root()

        def owner(run, seen):
            if not run or run in seen or run in ('.', '..') or not re.fullmatch(r'[\w.-]+', run, re.ASCII):
                return None
            row = db.execute('SELECT seat FROM runs WHERE id=?', (run,)).fetchone()
            if row and '#' in row['seat']:
                return row['seat']
            state = read_record(root / (run + '.json')) or read_record(root / (run + '.queue.json'))
            binding = run_binding(state)
            inherited = owner(binding['parent'], {*seen, run})
            if inherited:
                return inherited
            if binding['seat'] and '#' in binding['seat']:
                return binding['seat']
            base = (seat_for(binding['cwd']) or seat_for(binding['repo'])
                    or (row['seat'] if row else None))
            return line_seat(base, binding['line']) if base and binding['line'] else None

        for row in db.execute('SELECT id,seat,state FROM runs').fetchall():
            run = row['id']
            seat = owner(run, set())
            if seat and seat != row['seat']:
                db.execute('UPDATE runs SET seat=? WHERE id=?', (seat, run))
                db.execute('UPDATE events SET seat=? WHERE run=? AND acked_by IS NULL', (seat, run))
            if row['state'] in TERMINAL:
                verdict = read_record(root / (run + '.json')).get('verdict')
                if verdict:
                    db.execute("""UPDATE events SET summary=? WHERE run=? AND kind='terminal'
                                  AND acked_by IS NULL AND summary=?""",
                               (terminal_summary(row['state'], verdict), run, row['state']))
        db.execute('PRAGMA user_version=2')


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def runs_root():
    return Path(os.environ.get('AGENT_FLEET_RUNS_DIR', Path.home() / '.agent-fleet/runs'))


def read_record(path):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def bind(db, run, seat=None, cwd=None, parent=None, repo=None, line=None, ancestors=()):
    if not re.fullmatch(r'[\w.-]+', run, re.ASCII) or run in ('.', '..'):
        raise ValueError('无效 runId')
    current = db.execute('SELECT seat FROM runs WHERE id=?', (run,)).fetchone()
    if current:
        return current['seat']
    inherited = db.execute('SELECT seat FROM runs WHERE id=?', (parent,)).fetchone()
    owner = inherited['seat'] if inherited else None
    if not owner and parent and parent not in (*ancestors, run, '.', '..') and re.fullmatch(r'[\w.-]+', parent, re.ASCII):
        state = (read_record(runs_root() / (parent + '.json'))
                 or read_record(runs_root() / (parent + '.queue.json')))
        if state.get('runId') == parent:
            owner = bind(db, parent, **run_binding(state), ancestors=(*ancestors, run))
    owner = owner or seat or line_seat(seat_for(cwd) or seat_for(repo) or 'unassigned', line)
    db.execute('INSERT INTO runs(id,seat) VALUES (?,?)', (run, owner))
    return owner


def event(db, run, kind, summary, key, at=None):
    db.execute('''INSERT OR IGNORE INTO events(id,seat,run,kind,summary,at)
                  SELECT ?,seat,id,?,?,? FROM runs WHERE id=?''',
               (key, kind, summary, at or now_iso(), run))


def record_ask(db, ask):
    if not db.execute('SELECT 1 FROM runs WHERE id=?', (ask['runId'],)).fetchone():
        raise ValueError('ask 缺少 runId 席位登记')
    event(db, ask['runId'], 'ask', ask['kind'] + '：' + ask['text'], ask['id'], ask['at'])


def legacy_asks(db, root, run):
    seen = read_record(root / (run + '.asks-seen'))
    seen = {key for key in seen if isinstance(key, str)} if isinstance(seen, list) else set()
    db.executemany("UPDATE events SET acked_by='legacy-wait' WHERE id=? AND run=? AND kind='ask' AND acked_by IS NULL",
                   ((key, run) for key in seen))
    path = root / (run + '.asks')
    try:
        with path.open() as log:
            for line in log:
                try:
                    ask = json.loads(line)
                except ValueError:
                    continue
                if (not isinstance(ask, dict) or ask.get('kind') == 'progress' or ask.get('runId') != run
                        or not all(isinstance(ask.get(key), str) for key in ('id', 'kind', 'text', 'at'))
                        or db.execute('SELECT 1 FROM events WHERE id=?', (ask['id'],)).fetchone()):
                    continue
                result = subprocess.run([str(FLEET / 'bin/redact')], input=ask['text'],
                                        capture_output=True, text=True, check=True, timeout=5)
                record_ask(db, {**ask, 'text': result.stdout.strip()})
                if ask['id'] in seen:
                    db.execute("UPDATE events SET acked_by='legacy-wait' WHERE id=?", (ask['id'],))
    except FileNotFoundError:
        pass


def take_wait_events(db, run, terminal=False):
    if not re.fullmatch(r'[\w.-]+', run, re.ASCII) or run in ('.', '..'):
        raise ValueError('无效 runId')
    root = runs_root()
    state = read_record(root / (run + '.json'))
    if not state.get('detach') or state.get('runId') != run:
        return []
    bind(db, run, **run_binding(state))
    legacy_asks(db, root, run)
    rows = db.execute("""SELECT id,summary FROM events WHERE run=? AND kind='ask'
                         AND acked_by IS NULL ORDER BY at,id""", (run,)).fetchall()
    db.executemany("UPDATE events SET acked_by='wait' WHERE id=?", ((row['id'],) for row in rows))
    if terminal and state.get('status') in TERMINAL:
        db.execute('INSERT OR IGNORE INTO wait_terminals VALUES (?)', (run,))
        db.execute("""UPDATE events SET acked_by='wait' WHERE run=? AND kind='terminal'
                      AND acked_by IS NULL""", (run,))
    return [row['summary'] for row in rows]


def owner_key(owner):
    return f'dispatch-owner:{owner}'


def valid_owner(owner):
    return isinstance(owner, str) and owner not in ('unknown', 'auto') and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}', owner)


def millis():
    return int(time.time() * 1000)


def touch_dispatcher(db, owner, ended=False):
    if valid_owner(owner):
        db.execute("""INSERT INTO dispatch_presence VALUES (?, ?, ?) ON CONFLICT(owner)
                      DO UPDATE SET at=excluded.at, ended=excluded.ended""", (owner, millis(), int(ended)))


def dispatcher_owner(db, task, original):
    row = db.execute('SELECT owner FROM dispatch_owner_changes WHERE task=? ORDER BY seq DESC LIMIT 1', (task,)).fetchone()
    return row['owner'] if row else original


def board_snapshot(db, actor=None):
    touch_dispatcher(db, actor)
    owners = {}
    for row in db.execute('SELECT * FROM dispatch_owner_changes ORDER BY seq'):
        owners[row['task']] = dict(row)
    notices = {}
    for row in db.execute('''SELECT n.task,n.owner,n.phase,n.at,e.acked_by FROM dispatch_notices n
                             JOIN events e ON e.id=n.event'''):
        notices.setdefault(row['task'], []).append(dict(row))
    return {'ownership': owners, 'notices': notices, 'closed': {r['task']: dict(r) for r in db.execute('SELECT * FROM dispatch_closed')},
            'presence': {r['owner']: dict(r) for r in db.execute('SELECT * FROM dispatch_presence')}}


def board_update(db, actor, tasks, mode, reason=None, successor=None, standby=False):
    if not valid_owner(actor):
        raise ValueError('缺少派单会话标识。')
    if not standby: touch_dispatcher(db, actor)
    at = millis()
    updated = []
    for task in tasks:
        key = task['id']
        owner = dispatcher_owner(db, key, task['initialOwner'])
        if owner != task['owner'] or db.execute('SELECT 1 FROM dispatch_closed WHERE task=?', (key,)).fetchone():
            raise ValueError(f'{key} 的归属或处置已有变化，刷新总表后处理。')
        if mode == 'transfer':
            # 归属方自己把单交给另一组，不用等失联。
            if owner != actor:
                raise ValueError(f'{key} 归 {owner} 处置，当前会话为 {actor}。')
            if not valid_owner(successor) or successor == owner:
                raise ValueError('转组须写明另一个有效的归属。')
            db.execute('INSERT INTO dispatch_owner_changes(task,original,owner,at,reason) VALUES (?,?,?,?,?)',
                       (key, owner, successor, at, reason or '转组'))
        elif mode in ('claim', 'takeover'):
            if mode == 'claim' and not (owner == 'unknown' or (owner == 'auto' and task.get('claimReason'))):
                raise ValueError(f'{key} 当前为 {owner}，未进入待认领。')
            if mode == 'takeover':
                if owner in ('unknown', 'auto', actor) or not task['stale'] or not (reason or task.get('claimReason')):
                    raise ValueError('接手须有不同的原归属、超时的待办和明确原因。')
                notice = db.execute("""SELECT dispatch_notices.at, dispatch_notices.event, events.acked_by FROM dispatch_notices
                    JOIN events ON events.id=dispatch_notices.event WHERE task=? AND owner=? AND phase=?""",
                    (key, owner, task['phase'])).fetchone()
                if not notice or at - notice['at'] < 10 * 60000:
                    raise ValueError('接手前须先唤醒原会话并等待 10 分钟。')
                presence = db.execute('SELECT * FROM dispatch_presence WHERE owner=?', (owner,)).fetchone()
                last_seen = max(presence['at'] if presence else 0, task.get('lastDispatchAt') or 0)
                ended = bool(presence and presence['ended']) or task.get('ownerRunFinished')
                if not ended and (notice['acked_by'] or last_seen >= notice['at'] or at - last_seen < 30 * 60000):
                    raise ValueError('原会话近期仍活跃或已确认提醒，暂不接手。')
            db.execute('INSERT INTO dispatch_owner_changes(task,original,owner,at,reason) VALUES (?,?,?,?,?)',
                       (key, owner, actor, at, reason or task.get('claimReason') or '认领无归属任务'))
            if mode == 'takeover':
                db.execute("UPDATE events SET acked_by=? WHERE id=? AND acked_by IS NULL", (actor, notice['event']))
        else:
            if owner != actor:
                raise ValueError(f'{key} 归 {owner} 处置，当前会话为 {actor}。')
            if mode == 'accepted' and not task['executionFinished']:
                raise ValueError('执行者仍在工作，尚不能验收结单。')
            db.execute('INSERT INTO dispatch_closed VALUES (?,?,?,?,?,?)', (key, actor, at, mode, reason, successor))
        updated.append(key)
    return {'updated': updated, 'at': at}


def board_auto_archive(db, tasks, reason, actor='alert-triage'):
    if not reason or not str(reason).strip():
        raise ValueError('自动归档须填写原因。')
    at = millis()
    if not tasks:
        return {'archived': [], 'skipped': 'empty', 'at': at}
    resolved = []
    for task in tasks:
        key = task['id']
        initial = task.get('initialOwner')
        if initial != 'auto':
            return {'archived': [], 'skipped': 'not-auto', 'at': at}
        owner = dispatcher_owner(db, key, initial)
        if owner != 'auto':
            return {'archived': [], 'skipped': 'owned', 'at': at}
        resolved.append(key)
    archived = []
    already_closed = []
    for key in resolved:
        if db.execute('SELECT 1 FROM dispatch_closed WHERE task=?', (key,)).fetchone():
            already_closed.append(key)
            continue
        db.execute('INSERT INTO dispatch_closed VALUES (?,?,?,?,?,?)',
                   (key, actor, at, 'archived', str(reason).strip(), None))
        archived.append(key)
    return {'archived': archived, 'alreadyClosed': already_closed, 'at': at}


def board_listening(db, owner, pid=None, stop=False):
    at = millis()
    db.execute('DELETE FROM dispatch_listeners WHERE expiry <= ?', (at,))
    if stop:
        db.execute('DELETE FROM dispatch_listeners WHERE owner=? AND pid=?', (owner, pid))
    elif valid_owner(owner) and isinstance(pid, int) and pid > 0:
        db.execute('INSERT OR REPLACE INTO dispatch_listeners VALUES (?,?,?)', (owner, pid, at + 35000))
    return bool(db.execute('SELECT 1 FROM dispatch_listeners WHERE owner=? LIMIT 1', (owner,)).fetchone())


def close_dispatch_ask(db, actor, task, initial_owner, root, run, ask, reason):
    if not valid_owner(actor) or dispatcher_owner(db, task, initial_owner) != actor:
        raise ValueError('只有当前派单归属会话可以关闭提问。')
    if not all(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', value)
               for value in (run, ask)) or not reason or not reason.strip():
        raise ValueError('关闭提问需要完整运行编号、提问编号和原因。')
    folder = Path(root).resolve()
    runs = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs').resolve()
    if folder != runs and not (folder.parent == runs.parent and folder.name.startswith('runs-archive-')):
        raise ValueError('无效的运行归档目录。')
    def entries(path):
        try:
            with path.open() as inp:
                for line in inp:
                    try:
                        row = json.loads(line)
                        if isinstance(row, dict):
                            yield row
                    except ValueError:
                        continue
        except FileNotFoundError:
            return
    if not any(row.get('id') == ask for row in entries(folder / (run + '.asks'))):
        raise ValueError('这条提问不属于指定运行编号。')
    audit = folder / (run + '.asks-expired')
    existing = next((row for row in entries(audit) if row.get('id') == ask and row.get('status') == 'closed'), None)
    if existing:
        return existing
    result = dict(id=ask, runId=run, status='closed', reason=reason, actor=actor, at=now_iso())
    with audit.open('a', encoding='utf8') as out:
        out.write(json.dumps(result, ensure_ascii=False) + '\n')
    touch_dispatcher(db, actor)
    return result


def dispatch_wait_cursor(db, scope, since, events=None, preview=False, interval=0, delivered=False, urgent=(), attach=False, seenThrough=None, batchAsks=False, askMeta=None):
    db.execute('INSERT OR IGNORE INTO dispatch_wait_scopes VALUES (?,?)', (scope, since))
    if events is None:
        since = db.execute('SELECT since FROM dispatch_wait_scopes WHERE scope=?', (scope,)).fetchone()['since']
        if attach:
            # Receipts are append-only. Snapshot the last one without copying the history.
            return dict(since=since, seenThrough=db.execute('SELECT coalesce(max(rowid),0) FROM dispatch_wait_seen').fetchone()[0])
        return since
    # Project alerts share a receipt with watch and context, including delegated waits.
    def receipt(event):
        if event.startswith('flow:'):
            return ('flow', event)
        return ('project-alerts', event[6:]) if event.startswith('alert:') else (scope, event)
    now, unseen, seen_at, concurrent = millis(), [], {}, False
    for event in events:
        key = receipt(event)
        row = db.execute('SELECT s.rowid, a.at FROM dispatch_wait_seen s LEFT JOIN dispatch_wait_seen_at a ON a.scope=s.scope AND a.event=s.event WHERE s.scope=? AND s.event=?', key).fetchone()
        if not row:
            unseen.append(event)
        else:
            seen_at[event] = row['at']
            if preview and seenThrough is not None and row[0] > seenThrough and event.startswith(('ask:', 'terminal:')):
                # Another listener delivered it after we attached. Do not throttle
                # this listener's copy, or replay it on the next attachment.
                unseen.append(event)
                concurrent = True
    urgent_set, min_wait = set(urgent), None
    last = db.execute('SELECT at FROM dispatch_wakes WHERE scope=?', (scope,)).fetchone()
    last_wake = last['at'] if last else None
    for ask_key, meta in (askMeta or {}).items():
        overdue_key = 'ask-overdue:' + ask_key[4:]
        if db.execute('SELECT 1 FROM dispatch_wait_seen WHERE scope=? AND event=?', (scope, overdue_key)).fetchone():
            continue
        threshold = meta['threshold']
        if ask_key in seen_at:
            rem = (seen_at[ask_key] if seen_at[ask_key] is not None else meta['at']) + threshold - now
            if rem <= 0: unseen.append(overdue_key); urgent_set.add(overdue_key)
            else: min_wait = rem if min_wait is None else min(min_wait, rem)
        elif ask_key in unseen:
            eff = interval + threshold if (not meta.get('urgent') and batchAsks and interval and last_wake is not None and meta['at'] >= last_wake) else threshold
            if now - meta['at'] >= eff: unseen.append(overdue_key); urgent_set.update((ask_key, overdue_key))
    immediate = ('alert:',) if batchAsks else ('alert:', 'ask:')
    if interval and unseen and not concurrent and not any(key.startswith(immediate) for key in unseen) and set(unseen).isdisjoint(urgent_set):
        if last and now < last['at'] + interval:
            return {'waitMs': last['at'] + interval - now, 'held': unseen} if preview else []
    if preview and not unseen and min_wait is not None:
        return {'waitMs': min_wait, 'held': []}
    if not preview:
        keys = list(map(receipt, unseen))
        db.executemany('INSERT OR IGNORE INTO dispatch_wait_seen VALUES (?,?)', keys)
        db.executemany('INSERT OR IGNORE INTO dispatch_wait_seen_at VALUES (?,?,?)', ((s, e, now) for s, e in keys))
        if delivered or any(not key.startswith('alert:') for key in unseen):
            db.execute('INSERT OR REPLACE INTO dispatch_wakes VALUES (?,?)', (scope, now))
    return unseen


def dispatch_notice(db, task, run, initial_owner, phase, summary, *, overdue=False):
    owner = dispatcher_owner(db, task, initial_owner)
    if not valid_owner(owner) or db.execute('SELECT 1 FROM dispatch_closed WHERE task=?', (task,)).fetchone():
        return {'queued': False, 'owner': owner}
    at = millis()
    key_parts = [task, owner, phase]
    if overdue:
        old = db.execute('''SELECT dispatch_notices.at, events.acked_by FROM dispatch_notices
                            JOIN events ON events.id=dispatch_notices.event WHERE task=? AND owner=? AND phase=?''', key_parts).fetchone()
        last_seen = db.execute('SELECT at FROM dispatch_presence WHERE owner=?', (owner,)).fetchone()
        if old and (at - old['at'] < 30 * 60000 or (not old['acked_by'] and (not last_seen or last_seen['at'] < old['at']))):
            return {'queued': False, 'owner': owner}
        key_parts.append(at)
    key = hashlib.sha256(json.dumps(key_parts).encode()).hexdigest()
    inserted = db.execute('INSERT OR IGNORE INTO events(id,seat,run,kind,summary,at) VALUES (?,?,?,?,?,?)',
                          (key, owner_key(owner), run, 'dispatch-reminder' if overdue else 'dispatch-event', summary, now_iso())).rowcount
    if overdue and inserted:
        db.execute('INSERT OR REPLACE INTO dispatch_notices VALUES (?,?,?,?,?)', (task, owner, phase, at, key))
    return {'queued': bool(inserted), 'owner': owner, 'event': key}


def snapshot(db, seat, session=None, started=None):
    if session and started is not None and db.execute('INSERT OR IGNORE INTO sessions VALUES (?,?)', (seat, session)).rowcount:
        db.execute('''INSERT INTO seats VALUES (?,?,?) ON CONFLICT(id) DO UPDATE
                      SET session=excluded.session, started=excluded.started
                      WHERE excluded.started >= seats.started''', (seat, session, started))
    if session and started is not None:
        touch_dispatcher(db, session)
    owner = db.execute('SELECT session FROM seats WHERE id=?', (seat,)).fetchone()
    slots = ','.join('?' * len(ACTIVE))
    active = [dict(row) for row in db.execute(
        f'SELECT id,state FROM runs WHERE seat=? AND state IN ({slots}) ORDER BY id', (seat, *ACTIVE))]
    target = owner_key(session) if valid_owner(session) else seat
    unread = db.execute('SELECT COUNT(*) FROM events WHERE seat IN (?,?) AND acked_by IS NULL', (seat, target)).fetchone()[0]
    rows = db.execute('''SELECT id,run,kind,summary,at FROM events
                         WHERE seat IN (?,?) AND acked_by IS NULL
                         ORDER BY CASE WHEN seat=? THEN 0 ELSE 1 END, at,id LIMIT 20''', (seat, target, target))
    return dict(seat=seat, running=len(active), runs=active, unread=unread, events=[dict(row) for row in rows],
                current=bool(owner and owner['session'] == session), at=now_iso())


def acknowledge(db, event_id, session, seat):
    if valid_owner(session) and db.execute('SELECT 1 FROM events WHERE id=? AND seat=?', (event_id, owner_key(session))).fetchone():
        touch_dispatcher(db, session)
        db.execute('UPDATE events SET acked_by=? WHERE id=? AND acked_by IS NULL', (session, event_id))
        return {'acked': event_id}
    row = db.execute('''SELECT a.session FROM events e JOIN seats a ON e.seat=a.id WHERE e.id=? AND e.seat=?''',
                     (event_id, seat)).fetchone()
    if not row or row['session'] != session:
        raise ValueError('只有当前席位代可确认此事件')
    db.execute('UPDATE events SET acked_by=? WHERE id=? AND acked_by IS NULL', (session, event_id))
    return {'acked': event_id}


def request_once(action, data, remote=False):
    if remote:
        guard_mailbox_write()
        import mini
        ssh_host = os.environ.get('FLEET_MINI_SSH_HOST') or mini.CONFIG.get('ssh_host') or 'remote-host'
        ssh_cmd = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4']
        if os.environ.get('FLEET_MINI_SSH_MUX', '1') != '0':
            ssh_dir = Path.home() / '.ssh'
            try:
                ssh_dir.mkdir(mode=0o700, exist_ok=True)
                ssh_cmd.extend([
                    '-o', 'ControlMaster=auto',
                    '-o', f'ControlPath={ssh_dir / "fleet-cm-%C"}',
                    '-o', 'ControlPersist=10m',
                    '-o', 'ServerAliveInterval=30',
                    '-o', 'ServerAliveCountMax=3',
                ])
            except OSError:
                pass
        proc = subprocess.run([*ssh_cmd, ssh_host,
                               'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH fleet watch --serve'],
                              input=json.dumps([action, data]), text=True, capture_output=True, timeout=90)
        if proc.returncode:
            raise ValueError('Mini 信箱未响应' if not proc.stdout else json.loads(proc.stdout)['error'])
        return json.loads(proc.stdout)
    if action == 'project-candidates':
        from alerts_project import notice_events, subscription
        events = []
        for path in data['paths']:
            try:
                root, products = subscription(path)
            except (OSError, ValueError):
                continue
            if products:
                events.extend(notice_events(seat_for(root) or str(root), products, data['notices']))
        return events
    if action == 'project-rows':
        from alerts_project import digest_rows
        return digest_rows(**data)
    with closing(connect()) as db, db:
        # Serialize read/modify/write across hooks, watcher and fleet workers.
        db.execute('BEGIN IMMEDIATE')
        if action == 'project-alerts':
            from alerts_project import mailbox
            return mailbox(db, **data)
        if action == 'lookback-mail':
            from lookback import pending
            return pending(db, **data, consume=True)
        if action == 'board-read':
            from lookback import pending
            listening = data.pop('listening', None)
            if listening:
                board_listening(db, **listening)
            scope = data.pop('lookback', None)
            include_listeners = data.pop('includeListeners', False)
            book = board_snapshot(db, **data)
            if include_listeners:
                book['listeners'] = [r['owner'] for r in db.execute(
                    'SELECT DISTINCT owner FROM dispatch_listeners WHERE expiry > ?', (millis(),))]
            if scope:
                book['lookbacks'] = pending(db, **scope)
            return book
        if action == 'board-update':
            return board_update(db, **data)
        if action == 'board-auto-archive':
            return board_auto_archive(db, **data)
        if action == 'board-close-ask':
            return close_dispatch_ask(db, **data)
        if action == 'board-wait-cursor':
            return dispatch_wait_cursor(db, **data)
        if action == 'board-notice':
            return dispatch_notice(db, **data)
        if action == 'board-listening':
            return board_listening(db, **data)
        if action == 'board-mail':
            if not valid_owner(data['owner']):
                raise ValueError('无效派单会话标识。')
            return [dict(row) for row in db.execute(
                'SELECT id,run,kind,summary,at FROM events WHERE seat=? AND acked_by IS NULL ORDER BY at,id',
                (owner_key(data['owner']),))]
        if action == 'board-heartbeat':
            touch_dispatcher(db, **data)
            return {'recorded': True}
        if action == 'snapshot':
            return snapshot(db, **data)
        if action == 'ack':
            return acknowledge(db, **data)
        if action == 'bind':
            return bind(db, **data)
        if action == 'ask':
            extra = data.pop('binding')
            bind(db, data['runId'], **extra)
            dispatch = data.pop('dispatch', None)
            record_ask(db, data)
            if dispatch:
                task = dispatch['task']
                owner = dispatcher_owner(db, task, dispatch.get('owner'))
                if valid_owner(owner) and not db.execute('SELECT 1 FROM dispatch_closed WHERE task=?', (task,)).fetchone():
                    return {'listening': board_listening(db, owner)}
            return None
        if action == 'wait-events':
            return take_wait_events(db, **data)
        if action == 'claim':
            return bool(db.execute('UPDATE runs SET timer_claimed=1 WHERE id=? AND timer_claimed=0',
                                   (data['run'],)).rowcount)
        raise ValueError('未知 watch 操作')


def request(action, data, remote=False):
    # Retry whole transactions only after SQLite has rolled them back.
    deadline = time.monotonic() + 65
    while True:
        try:
            return request_once(action, dict(data), remote=remote)
        except sqlite3.OperationalError as error:
            code = getattr(error, 'sqlite_errorcode', None)
            if code is not None:
                retryable = (code & 0xff) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
            else:
                retryable = any(word in str(error).lower() for word in ('locked', 'busy'))
            remaining = deadline - time.monotonic()
            if not retryable or remaining <= 0:
                raise
            time.sleep(min(remaining, random.uniform(0.05, 0.25)))


def remote_machine():
    import mini
    return not (mini.on_mini() or os.environ.get('FLEET_MACHINE') == 'mini'
                or os.environ.get('AGENT_FLEET_RUNS_DIR') or os.environ.get('FLEET_WATCH_DIR'))


def project_mail():
    from alerts_project import pickup, subscription
    try:
        return pickup(globals(), *subscription(Path.cwd()))
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(f'项目告警通知不可用：{error}', file=sys.stderr, flush=True)
        return []


def main():
    parser = argparse.ArgumentParser(prog='fleet watch')
    parser.add_argument('--serve', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--request', action='store_true', help=argparse.SUPPRESS)
    sub = parser.add_subparsers(dest='command')
    listen = sub.add_parser('listen', help='输出席位未读变化，供会话 Monitor 唤醒。')
    listen.add_argument('--seat')
    listen.add_argument('--session', help='席位已交接时退出。')
    listen.add_argument('--once', action='store_true')
    stream = sub.add_parser('dispatch-mail', help='逐条输出归属会话通知，供 Claude Monitor 接收。')
    stream.add_argument('--owner')
    stream.add_argument('--once', action='store_true')
    status = sub.add_parser('status')
    status.add_argument('--seat', default=os.environ.get('FLEET_SEAT'))
    ack = sub.add_parser('ack')
    ack.add_argument('event_id')
    ack.add_argument('--session', required=True)
    ack.add_argument('--seat')
    args = parser.parse_args()
    try:
        if args.serve or args.request:
            action, data = json.load(sys.stdin)
            if action == 'board-read' and data.pop('checkOutput', False) and output_closed(3):
                raise BrokenPipeError('监听输出已断开')
            result = request(action, data, remote=args.request and remote_machine())
        elif args.command == 'listen':
            seat = args.seat or current_seat(os.getcwd(), args.session)
            if not seat:
                raise ValueError('当前目录无法解析席位，请指定 --seat')
            remote = remote_machine()
            guard_mailbox_write(None if remote else watch_dir() / 'mailbox.sqlite3')
            announced = set()
            previous_unread = 0
            while True:
                try:
                    snap = request('snapshot', {'seat': seat, 'session': args.session}, remote=remote)
                    if args.session and not snap['current']:
                        return 0
                    for event in project_mail():
                        print(json.dumps(event, ensure_ascii=False), flush=True)
                    visible = {entry['id'] for entry in snap['events']}
                    for event in snap['events']:
                        if event['id'] not in announced and event['kind'].startswith('dispatch-'):
                            print(json.dumps({'seat': seat, 'owner': args.session, **event}, ensure_ascii=False), flush=True)
                    if visible - announced or snap['unread'] > previous_unread:
                        print(json.dumps({'seat': seat, 'unread': snap['unread']}, ensure_ascii=False), flush=True)
                    announced = visible
                    previous_unread = snap['unread']
                except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError):
                    if args.once:
                        raise
                if args.once:
                    return 0
                time.sleep(15)
        elif args.command == 'dispatch-mail':
            if args.owner is None:
                import mini
                args.owner = mini.dispatch_owner()
            if not valid_owner(args.owner):
                raise ValueError('无效派单会话标识。')
            guard_mailbox_write(watch_dir() / 'mailbox.sqlite3')
            if remote_machine():
                guard_mailbox_write()
            announced = set()
            while True:
                try:
                    payload = {'owner': args.owner}
                    events = request('board-mail', payload)
                    if remote_machine():
                        events.extend(request('board-mail', payload, remote=True))
                    events = sorted({row['id']: row for row in events}.values(), key=lambda row: (row['at'], row['id']))
                    for event in events:
                        if event['id'] not in announced:
                            print(json.dumps(event, ensure_ascii=False), flush=True)
                    announced = {event['id'] for event in events}
                    for event in project_mail():
                        print(json.dumps(event, ensure_ascii=False), flush=True)
                except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
                    if args.once:
                        raise
                    print(f'Fleet 通知邮箱暂不可用：{error}', file=sys.stderr, flush=True)
                if args.once:
                    return 0
                time.sleep(15)
        elif args.command == 'status':
            seat = args.seat or current_seat(os.getcwd())
            if not seat:
                raise ValueError('当前目录无法解析席位，请指定 --seat')
            result = request('snapshot', {'seat': seat}, remote=remote_machine())
        elif args.command == 'ack':
            payload = dict(event_id=args.event_id, session=args.session,
                           seat=args.seat or current_seat(os.getcwd(), args.session))
            if remote_machine():
                local = request('board-mail', {'owner': args.session}) if valid_owner(args.session) else []
                result = request('ack', payload, remote=not any(row['id'] == args.event_id for row in local))
            else:
                result = request('ack', payload)
        else:
            parser.error('需要 status 或 ack')
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=False))
        return 1
    return 0


if __name__ == '__main__':
    # listen is intentionally persistent; all one-shot mailbox operations
    # have an outer wall-clock limit beyond SQLite/SSH's individual limits.
    if sys.argv[1:2] in (['listen'], ['dispatch-mail']) and '--once' not in sys.argv[1:]:
        sys.exit(main())
    try:
        limit = timeout_seconds('FLEET_WATCH_TIMEOUT_SECONDS', '95')
        sys.exit(guarded_main(main, limit, 'fleet watch: mailbox query timed out or caller exited'))
    except (OSError, ValueError) as error:
        sys.exit(f'fleet watch: {error}')
