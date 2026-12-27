"""Run both CLI paths against an isolated Mini with real lease and file writes."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'src'))
with tempfile.TemporaryDirectory() as directory:
    client, server = [Path(directory).resolve() / d for d in ('client', 'server')]
    client.mkdir()
    (client/'repo/.agent-fleet').mkdir(parents=True)
    watch = server / '.agent-fleet/watch'
    watch.mkdir(parents=True)
    binary = server / 'bin/fleet'
    binary.parent.mkdir()
    binary.write_text('#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; else echo sent >> "$HOME/inbox"; echo "runId: fake"; fi\n')
    binary.chmod(0o755)
    (server / 'src').symlink_to(root / 'src')
    os.environ.update(HOME=str(client), FLEET_MACHINE='mini', FLEET_MINI_HOME=str(server),
                      FLEET_LOCAL_HOME=str(client), FLEET_MINI_BIN=str(binary),
                      AGENT_FLEET_RUNS_DIR=str(client/'runs'), FLEET_WATCH_DIR=str(client/'watch'),
                      PATH=str(binary.parent)+os.pathsep+os.environ['PATH'])
    subprocess.run([root/'bin/fleet-go', 'new', 'fixture', '--no-launch', '--to', 'gpt', '--auth', 'review',
                    '--action', '只读', '--goal', '检查文件', '--project', client/'repo'], check=True, cwd=client)
    path = next(client.rglob('fixture.brief.md'))
    meta = path.with_suffix('.json')
    meta.write_text(json.dumps({**json.loads(meta.read_text()), 'execution':'mini'}))
    for f in (path, meta):
        target = server / f.relative_to(client)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f.read_text().replace(str(client), str(server)))
    env = dict(os.environ, HOME=str(server), FLEET_WATCH_DIR=str(watch), FLEET_MACHINE='mini',
               AGENT_FLEET_RUNS_DIR=str(server/'runs'))
    (watch/'standby.json').write_text(json.dumps([dict(enabled=True, project=str(server/'repo'))]))
    def control(action):
        out = subprocess.check_output(['node', root/'src/standby-worker.mjs', action, server/'repo'], text=True, env=env)
        return out.split('FLEET_EPOCH=')[1].splitlines()[0]
    env['FLEET_EPOCH'] = os.environ['FLEET_EPOCH'] = control('status')
    env['FLEET_EPOCH'] = control('away')
    spec = importlib.util.spec_from_file_location('go',root/'src/fleet-go.py')
    go = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(go)
    mini = go.mini
    def transport(script, payload, **kwargs):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        result = subprocess.run([sys.executable,'-c',script,data], env=env, cwd=server, capture_output=True, text=True)
        return result
    mini.call = transport
    mini.find = lambda _: {'id':'fake'}
    mini.forward = lambda _: sys.exit('unexpected delivery')
    mini.available = lambda: True
    mini.preflight = lambda *_: None
    go.running = lambda *a, **k: []
    def snapshot():
        return {p:p.read_bytes() for p in client.parent.rglob('*') if p.is_file() and
                ('.brief.' in p.name or 'inbox' in p.name)}
    before = snapshot()
    for machine in ('client','mini'):
        os.environ.update(FLEET_MACHINE=machine, FLEET_WATCH_DIR=str(watch))
        f = path if machine == 'client' else server / path.relative_to(client)
        for cmd, opts in [('amend',['补充证据']), ('amend',['补充证据','--say']), ('relaunch',['--new-session'])]:
            sys.argv = ['fleet-go',cmd,str(f),*opts]
            try:
                go.main()
                raise AssertionError('stale command accepted')
            except ValueError as error:
                assert 'Mini 替班' in str(error) or '指挥权检查' in str(error), error
            assert snapshot() == before
            print(machine, cmd, opts, 'rejected, both copies unchanged')
    os.environ.update(FLEET_MACHINE='client', FLEET_EPOCH=control('back'))
    sys.argv = ['fleet-go','amend',str(path),'补充证据']
    go.main()
    for home in (client, server):
        assert '补充证据' in (home / path.relative_to(client)).read_text()
        assert len(list(home.rglob('*.brief.history.md'))) == 1
    sys.argv = ['fleet-go','relaunch',str(path),'--new-session','--no-wait']
    try:
        go.main()
    except SystemExit as result:
        assert result.code == 0
    assert (server/'inbox').read_text() == 'sent\n'
    assert json.loads(meta.read_text())['attemptId'] == json.loads((server/meta.relative_to(client)).read_text())['attemptId']
