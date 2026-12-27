"""Dispatch only on a deadline, a new seat event or return of the main session."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys


class StandbyWatch:
    def __init__(self, directory):
        self.root = directory
        self.config = directory / 'standby.json'
        self.children = {}
        self.previous = {}
        self.last_live = {}

    def read(self, project):
        path = self.root / 'standby' / (hashlib.sha256(project.encode()).hexdigest() + '.db')
        if not path.exists():
            return {}
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0)) as conn:
            row = conn.execute('SELECT data FROM lease WHERE id=1').fetchone()
            return json.loads(row[0]) if row else {}

    def tick(self, db, now):
        try:
            for project, child in list(self.children.items()):
                code = child.poll()
                if code is not None:
                    del self.children[project]
                    if code:
                        self.previous.pop(project, None)
                        print('替班短会话失败，退出码', code, file=sys.stderr)
            for p in json.loads(self.config.read_text()):
                if p.get('enabled') is True and p['project'] not in self.children:
                    self.check(db, p, int(now * 1000))
        except (OSError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error) as error:
            print('替班检查失败', type(error).__name__, file=sys.stderr)

    def check(self, db, p, now):
        project, owner = p['project'], p['owner']
        state = self.read(project)
        seen = db.execute('SELECT at FROM dispatch_presence WHERE owner=?', (owner,)).fetchone()
        live = db.execute('SELECT 1 FROM dispatch_listeners WHERE owner=? AND expiry>?', (owner, now)).fetchone()
        if live:
            self.last_live[project] = now
        seen = max(seen[0] if seen else 0, self.last_live.get(project, 0))
        if state.get('role') == 'main':
            age = now - max(seen, state['seen'])
            if age < 180000 and now < state['until']:
                self.previous.pop(project, None)
                return
            phase = 'expired' if now >= state['until'] else 'urgent' if age < 900000 else 'patrol'
        else:
            returning = not state.get('announced') and seen > state.get('seen', 0)
            deadline = (state.get('job') or {}).get('until', state.get('next', 0))
            phase = 'return' if returning else 'due' if now >= deadline else 'idle'
        # Only scan events appended since the previous watch cycle.
        last_phase, cursor = self.previous.get(project, (None, 0))
        end = db.execute('SELECT COALESCE(MAX(rowid),0) FROM events').fetchone()[0]
        changed = end > cursor and db.execute(
            'SELECT 1 FROM events WHERE rowid>? AND rowid<=? AND seat=? LIMIT 1',
            (cursor, end, p['seat'])).fetchone()
        self.previous[project] = (phase, end)
        if not changed and (phase == 'idle' or phase == last_phase and phase in ('urgent', 'patrol')):
            return
        self.children[project] = subprocess.Popen(
            ['node', str(Path(__file__).with_name('standby-worker.mjs')), 'tick', project, str(seen)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
