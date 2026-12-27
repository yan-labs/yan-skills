"""Use a real watch process, private mailbox, fake release task and fake service manager."""
from pathlib import Path
import json
import os
import plistlib
import sqlite3
import subprocess
import sys
import time
import tempfile
import selectors

fleet = Path(__file__).resolve().parents[1]
watch = fleet / 'bin/fleet-watch.py'
service = plistlib.loads((fleet / 'launchd/dev.agent-fleet.watch.plist').read_bytes())
assert service['RunAtLoad'] and service['KeepAlive']
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    runs = root / 'runs'
    runs.mkdir()
    home = root / 'watch'
    env = dict(os.environ, HOME=tmp, AGENT_FLEET_RUNS_DIR=str(runs), FLEET_WATCH_DIR=str(home),
               PYTHONDONTWRITEBYTECODE='1')
    run = 'fixture-detach-release'
    (runs / (run+'.json')).write_text(json.dumps(dict(
        runId=run, detach=True, status='running', cwd=tmp, actions=['发布'],
        rescue={'alert':'发布任务无法安全重启，请核对写入回执。'})))
    cmd = [sys.executable, str(watch)]
    def start():
        proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE)
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            assert selector.select(timeout=10) and proc.stdout.readline()
        return proc
    first = start()
    try:
        other = subprocess.run(cmd, env=env, capture_output=True, timeout=5)
        assert '已有盯单进程' in other.stderr.decode()
        pid = str(first.pid)
        listing = subprocess.check_output(['pgrep','-fl','fleet-watch.py'], text=True)
        assert any(line.startswith(pid+' ') and str(watch) in line for line in listing.splitlines())
        first.kill()
        first.wait(timeout=5)
        heartbeat = home / 'supervisor.heartbeat'
        old = time.time()-601
        os.utime(heartbeat,(old,old))
        info = subprocess.run([fleet/'bin/fleet','watch','status'],env=env,capture_output=True,timeout=10)
        assert '停摆超过10分钟' in info.stderr.decode()
        second = start()
        try:
            with sqlite3.connect(home/'mailbox.sqlite3') as db:
                assert db.execute("SELECT count(*) FROM events WHERE run=? AND kind='stall'",(run,)).fetchone() == (1,)
            assert heartbeat.stat().st_mtime > old
        finally:
            second.terminate()
            second.wait(timeout=5)
    finally:
        if first.poll() is None:
            first.terminate()
            first.wait(timeout=5)
print('PASS singleton, one release alert, killed watcher, stale warning at 601s, replacement heartbeat')
