"""Clock-driven watch replay. No live watchers, model accounts or tasks."""
from pathlib import Path
import json
import sqlite3
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from standby_watch import StandbyWatch

with tempfile.TemporaryDirectory() as directory, patch('standby_watch.subprocess.Popen') as spawn:
    watch = StandbyWatch(Path(directory))
    config = dict(enabled=False, project=directory, owner='main', seat='seat')
    watch.config.write_text(json.dumps([config]))
    db = sqlite3.connect(':memory:')
    db.executescript("""
        CREATE TABLE dispatch_presence(owner, at);
        CREATE TABLE dispatch_listeners(owner, expiry);
        CREATE TABLE events(seat);
        INSERT INTO dispatch_listeners VALUES('main', 21000);
    """)
    state = dict(role='main', seen=0, until=900000)
    watch.read = lambda _: state
    spawn.return_value.poll.return_value = spawn.return_value.returncode = 0
    watch.tick(db, 999)
    spawn.assert_not_called()
    config['enabled'] = True
    watch.config.write_text(json.dumps([config]))
    for sec in (15, 30, 180):
        watch.tick(db, sec)
    spawn.assert_not_called()
    watch.tick(db, 195)
    spawn.assert_called_once()
    db.execute("INSERT INTO events VALUES('other')")
    watch.tick(db, 210)
    spawn.assert_called_once()
    db.execute("INSERT INTO events VALUES('seat')")
    watch.tick(db, 225)
    assert spawn.call_count == 2
    state.update(role='standby', seen=225000, next=1125000)
    for sec in range(240, 1125, 15):
        watch.tick(db, sec)
    assert spawn.call_count == 2
    watch.tick(db, 1125)
    assert spawn.call_count == 3
    state.update(job=dict(until=1275000))
    watch.tick(db, 1140)
    assert spawn.call_count == 3
    watch.tick(db, 1275)
    assert spawn.call_count == 4
    state.update(job=None, next=2175000)
    db.execute("INSERT INTO dispatch_presence VALUES('main',1290000)")
    watch.tick(db, 1290)
    assert spawn.call_count == 5
    state.update(role='main', until=1350000)
    db.execute('UPDATE dispatch_listeners SET expiry=1400000')
    watch.tick(db, 1335)
    assert spawn.call_count == 5
    watch.tick(db, 1350)
    assert spawn.call_count == 6
    assert spawn.call_args.args[0][-1] == '1350000'
    spawn.return_value.poll.return_value = spawn.return_value.returncode = 1
    state.update(until=2250000)
    watch.tick(db, 1365)
    assert spawn.call_count == 7
    db.close()
    print('disabled, presence, event isolation, idle, deadline, crash and return passed')
