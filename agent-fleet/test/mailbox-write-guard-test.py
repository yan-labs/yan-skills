"""Exercise the real mailbox CLI against a private home and SQLite database."""
import json
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
import subprocess
from tempfile import TemporaryDirectory

fleet = Path(__file__).resolve().parents[1]
sha = '123456789abc' + '0' * 28
with TemporaryDirectory(prefix='fleet-mailbox-guard-') as tmp:
    root = Path(tmp)
    home = root / 'home'
    state = home / '.agent-fleet'
    watch = state / 'watch'
    runtime = state / 'runtime'
    release = runtime / sha[:12]
    package = release / 'agent-fleet'
    for directory in ('src', 'bin', 'shims'):
        shutil.copytree(fleet / directory, package / directory, symlinks=True)
    (release / '.fleet-release').write_text(sha + '\n')
    switch = runpy.run_path(str(fleet / 'bin/fleet-deploy'))['switch_link']
    switch.__globals__['RUNTIME'] = runtime
    switch('current', release.name)
    env = {**os.environ, 'HOME': str(home), 'FLEET_MACHINE': 'mini'}
    for name in ('AGENT_FLEET_RUNS_DIR', 'FLEET_WATCH_DIR'):
        env.pop(name, None)

    def bind(script, run, **extra):
        return subprocess.run([script, 'watch', '--serve'], env={**env, **extra},
                              input=json.dumps(['bind', {'run': run, 'seat': 'fixture'}]),
                              capture_output=True, text=True, timeout=8)

    def blocked(script, **extra):
        result = bind(script, 'denied', **extra)
        assert result.returncode == 1 and 'FLEET_WATCH_DIR=' in result.stdout, result

    checkout = fleet / 'bin/fleet'
    blocked(checkout)
    assert not watch.exists()
    local_watch = subprocess.run([checkout, 'watch', 'listen', '--seat', 'fixture'],
                                 env=env, text=True, capture_output=True, timeout=8)
    assert local_watch.returncode == 1 and 'FLEET_WATCH_DIR=' in local_watch.stdout, local_watch

    # Prove both cross-machine entry points stop before a transport starts.
    tools = root / 'tools'
    tools.mkdir()
    for name in ('ssh', 'mm'):
        command = tools / name
        command.write_text('#!/bin/sh\ntouch "$TRANSPORT_STARTED"\nexit 1\n')
        command.chmod(0o700)
    transport_started = root / 'transport-started'
    mac = {**env, 'FLEET_MACHINE': 'mac', 'FLEET_MINI_BIN': '/fixture/bin/fleet',
           'FLEET_MINI_MM': str(tools / 'mm'), 'TRANSPORT_STARTED': str(transport_started),
           'PATH': str(tools) + os.pathsep + env['PATH']}
    for args, payload in [(['watch', '--request'], json.dumps(['bind', {'run': 'remote'}])),
                          (['ls', '--json'], '')]:
        result = subprocess.run([checkout, *args], env=mac, input=payload,
                                text=True, capture_output=True, timeout=8)
        assert result.returncode == 1 and 'FLEET_WATCH_DIR=' in (result.stdout + result.stderr), result
        assert not transport_started.exists()
    for label, path in [('release', release), ('current', runtime / 'current')]:
        result = bind(path / 'agent-fleet/bin/fleet', label)
        assert result.returncode == 0, result
    link = root / 'watch-link'
    link.symlink_to(watch, target_is_directory=True)
    blocked(checkout, FLEET_WATCH_DIR=str(link))

    # Even when the override looks like a private directory, the DB itself can be an alias.
    copy = root / 'copy'
    copy.mkdir()
    db = watch / 'mailbox.sqlite3'
    alias = copy / db.name
    alias.symlink_to(db)
    blocked(checkout, FLEET_WATCH_DIR=str(copy))
    alias.unlink()
    os.link(db, alias)
    blocked(checkout, FLEET_WATCH_DIR=str(copy))
    alias.unlink()
    result = bind(checkout, 'copy', FLEET_WATCH_DIR=str(copy))
    assert result.returncode == 0, result

    (runtime / 'current').unlink()
    (runtime / 'current').symlink_to(fleet.parent)
    blocked(runtime / 'current' / fleet.name / 'bin/fleet')
    with sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True) as conn:
        assert conn.execute('SELECT id FROM runs ORDER BY id').fetchall() == [('current',), ('release',)]

print('PASS: checkout and aliases blocked, releases and isolated writes allowed')
