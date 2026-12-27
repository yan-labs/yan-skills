"""Clock-driven watch replay. No live watchers, model accounts or tasks."""
from pathlib import Path
import json
import hashlib
import sqlite3
import runpy
import tempfile
from unittest.mock import patch

watch = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'bin/fleet-watch.py'))
with tempfile.TemporaryDirectory() as directory, patch('subprocess.Popen') as spawn:
    path, previous = Path(directory) / 'standby.json', {}
    lease = path.parent / 'standby' / (hashlib.sha256(directory.encode()).hexdigest() + '.db')
    lease.parent.mkdir()
    def tick(db, now):
        conn = sqlite3.connect(lease)
        with conn:
            conn.execute('CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY, data TEXT)')
            conn.execute('INSERT OR REPLACE INTO lease VALUES(1,?)', (json.dumps(state),))
        conn.close()
        watch['standby_tick'](db, now * 1000, path, previous)
    config = dict(enabled=False, project=directory, owner='main', seat='seat')
    path.write_text(json.dumps([config]))
    db = sqlite3.connect(':memory:')
    db.executescript("""
        CREATE TABLE dispatch_presence(owner, at);
        CREATE TABLE dispatch_listeners(owner, expiry);
        CREATE TABLE events(seat);
        INSERT INTO dispatch_listeners VALUES('main', 21000);
    """)
    state = dict(role='main', seen=0, until=900000)
    spawn.return_value.poll.return_value = spawn.return_value.returncode = 0
    tick(db, 999)
    spawn.assert_not_called()
    config['enabled'] = True
    path.write_text(json.dumps([config]))
    for sec in (15, 30, 180):
        tick(db, sec)
    spawn.assert_not_called()
    tick(db, 195)
    spawn.assert_called_once()
    db.execute("INSERT INTO events VALUES('other')")
    tick(db, 210)
    spawn.assert_called_once()
    db.execute("INSERT INTO events VALUES('seat')")
    tick(db, 225)
    assert spawn.call_count == 2
    state.update(role='standby', seen=225000, next=1125000)
    for sec in range(240, 1125, 15):
        tick(db, sec)
    assert spawn.call_count == 2
    tick(db, 1125)
    assert spawn.call_count == 3
    state.update(job=dict(until=1275000))
    tick(db, 1140)
    assert spawn.call_count == 3
    tick(db, 1275)
    assert spawn.call_count == 4
    state.update(job=None, next=2175000)
    db.execute("INSERT INTO dispatch_presence VALUES('main',1290000)")
    tick(db, 1290)
    assert spawn.call_count == 5
    state.update(role='main', until=1350000)
    db.execute('UPDATE dispatch_listeners SET expiry=1400000')
    tick(db, 1335)
    assert spawn.call_count == 5
    tick(db, 1350)
    assert spawn.call_count == 6
    assert spawn.call_args.args[0][-1] == '1350000'
    spawn.return_value.poll.return_value = spawn.return_value.returncode = 1
    state.update(until=2250000)
    tick(db, 1365)
    assert spawn.call_count == 7
    db.close()
    print('disabled, presence, event isolation, idle, deadline, crash and return passed')
