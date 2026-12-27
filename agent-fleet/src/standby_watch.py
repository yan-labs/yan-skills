import hashlib, json, sqlite3, subprocess, sys
from contextlib import closing
from pathlib import Path

class StandbyWatch:
    def __init__(self, directory):
        self.config, self.previous = directory / 'standby.json', {}

    def read(self, project):
        path = self.config.parent / 'standby' / (hashlib.sha256(project.encode()).hexdigest() + '.db')
        if not path.exists(): return {}
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0)) as conn:
            row = conn.execute('SELECT data FROM lease WHERE id=1').fetchone()
            return json.loads(row[0]) if row else {}

    def tick(self, db, now):
        now = int(now * 1000)
        try:
            for p in json.loads(self.config.read_text()):
                if p.get('enabled') is not True: continue
                key, owner = p['project'], p['owner']
                child, last, cursor, prior = self.previous.get(key, (None, False, 0, 0))
                if child and child.poll() is None: continue
                state = self.read(key)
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
                    child = subprocess.Popen(['node', str(Path(__file__).with_name('standby-worker.mjs')), 'tick', key, str(seen)],
                                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
                self.previous[key] = child, urgent, end, seen
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as error:
            print('替班检查失败', type(error).__name__, file=sys.stderr)
