import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

FLEET = Path(__file__).resolve().parents[1] / 'bin' / 'fleet'

# Old cache generations expire without removing a protected current key.
import runpy
import sys
sys.path.insert(0, str(FLEET.parent.parent / 'src'))
cache_module = runpy.run_path(str(FLEET.parent.parent / 'src/status-cache.py'))
with tempfile.TemporaryDirectory() as directory:
    folder = Path(directory)
    old, keep = folder / 'status-old.json', folder / 'status-keep.json'
    old.touch(); keep.touch()
    expired = time.time() - 90000
    os.utime(old, (expired, expired)); os.utime(keep, (expired, expired))
    cache_module['expire_caches'](folder, {keep})
    assert not old.exists() and keep.exists()

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    node = root / 'node'
    node.write_text("""#!/bin/sh
echo scan >> "$HOME/scans"
if [ -e "$HOME/fail" ]; then exit 4; fi
case " $* " in *' --running '*) printf '%s\\n' '[{"runId":"a","state":"running"}]';; *) printf '%s\\n' '[{"runId":"a","state":"running"},{"runId":"b","state":"done"}]';; esac
""")
    node.chmod(0o700)
    env = dict(os.environ, HOME=directory, PATH=directory + ':' + os.environ['PATH'],
               AGENT_FLEET_RUNS_DIR=str(root / 'runs'))

    def status(*args, **kwargs):
        return subprocess.run([str(FLEET), 'status', '--json', *args], env=env,
                              text=True, capture_output=True, **kwargs)

    def ids(rows):
        return [row['runId'] for row in json.loads(rows.stdout)]

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda i: ids(status(*(['--running'] if i % 2 else []), check=True)),
                                range(8)))
    assert results == [['a', 'b'], ['a']] * 4
    scans = root / 'scans'
    assert scans.read_text().splitlines() == ['scan'] * 2
    caches = list((root / '.agent-fleet').glob('status-*.json'))
    assert len(caches) == 2
    cache = next(path for path in caches if len(json.loads(path.read_text())) == 2)
    wire = cache.with_suffix('.json.wire')
    assert wire.exists()
    cached_rows = json.loads(status(check=True).stdout)
    assert all(row.get('statusCachedAt') for row in cached_rows)
    # Corrupt only the derived wire projection; authoritative raw cache
    # still serves the same rows and timestamp without a fresh scan.
    wire.write_bytes(wire.read_bytes() + b'invalid')
    assert json.loads(status(check=True).stdout) == cached_rows
    assert scans.read_text().splitlines() == ['scan'] * 2
    # A legacy process may replace raw cache without touching the projection.
    legacy = cache.with_suffix('.legacy')
    legacy.write_text('[{"runId":"legacy","state":"done"}]')
    os.replace(legacy, cache)
    result = status(check=True)
    assert ids(result) == ['legacy'], (result.stdout, result.stderr, cache.name, [(p.name,p.read_text()) for p in caches], scans.read_text())
    assert scans.read_text().splitlines() == ['scan'] * 2
    old = time.time() - 16
    os.utime(cache, (old, old))
    (root / 'fail').touch()
    assert status().returncode != 0
    assert abs(cache.stat().st_mtime - old) < 0.01
    (root / 'fail').unlink()
    assert ids(status(check=True)) == ['a', 'b']
    cache.write_text('{}')
    assert ids(status(check=True)) == ['a', 'b']
    assert ids(status('--fresh', check=True)) == ['a', 'b']
    assert scans.read_text().splitlines() == ['scan'] * 6
    # Full rows retain the pre-upgrade cache key; compact does not overwrite it.
    assert ids(status('--full', check=True)) == ['a', 'b']
    assert len(list((root / '.agent-fleet').glob('status-*.json'))) == 3
    assert ids(status(check=True)) == ['a', 'b']

# 派单判重只查同名：--name/--brief-path 原样交给扫描进程，缓存与全量分开；扫描超时给出可调的环境变量。
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    node = root / 'node'
    node.write_text("""#!/bin/sh
echo "$*" >> "$HOME/node-args"
if [ -n "$SLOW" ]; then sleep 3; fi
case " $* " in *' --name hit '*) printf '%s\\n' '[{"runId":"h","name":"hit","state":"running"}]';; *) printf '%s\\n' '[{"runId":"h","name":"hit","state":"running"},{"runId":"o","name":"other","state":"done"}]';; esac
""")
    node.chmod(0o700)
    env = dict(os.environ, HOME=directory, PATH=directory + ':' + os.environ['PATH'],
               AGENT_FLEET_RUNS_DIR=str(root / 'runs'))

    def status(*args, **kwargs):
        return subprocess.run([str(FLEET), 'status', '--json', *args], env={**env, **kwargs.pop('extra_env', {})},
                              text=True, capture_output=True, **kwargs)

    scoped = status('--fresh', '--name', 'hit', '--brief-path', '/x/hit.brief.md', check=True)
    assert [row['runId'] for row in json.loads(scoped.stdout)] == ['h']
    assert (root / 'node-args').read_text().splitlines()[0].endswith(' status-scan --json --compact --name hit --brief-path /x/hit.brief.md')
    assert [row['runId'] for row in json.loads(status('--fresh', check=True).stdout)] == ['h', 'o']
    assert len(list((root / '.agent-fleet').glob('status-*.json'))) == 1
    slow = status('--fresh', '--name', 'hit', extra_env={'SLOW': '1', 'FLEET_STATUS_TIMEOUT_SECONDS': '0.5'})
    assert slow.returncode != 0 and 'FLEET_STATUS_TIMEOUT_SECONDS' in slow.stderr and '0.5 秒' in slow.stderr, slow.stderr

print('status cache: concurrent running/all, expiry, failed refresh, corrupt cache, fresh reads, name scope, and timeout hint OK')


def test_status_render_nonblocking_delayed_pipe():
    import os, subprocess, time
    from pathlib import Path
    read_fd, write_fd = os.pipe()
    os.set_blocking(read_fd, False)
    cli = Path(__file__).resolve().parent.parent / 'bin' / 'agent-fleet.mjs'
    proc = subprocess.Popen(['node', str(cli), 'status-render'], stdin=read_fd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    os.close(read_fd)
    time.sleep(0.5)
    os.write(write_fd, b'[]')
    os.close(write_fd)
    out, err = proc.communicate(timeout=10)
    assert proc.returncode == 0, err.decode()

test_status_render_nonblocking_delayed_pipe()

# Slow scan fans out to a whole process tree. Use 20 independent CLI callers,
# varied filters, expired cache and explicit fresh reads. No real runs touched.
import signal
import sys


def group_gone(group):
    deadline = time.monotonic() + 3
    while True:
        table = subprocess.check_output(['ps', '-axo', 'pid=,pgid=,stat='], text=True)
        members = [line.strip() for line in table.splitlines()
                   if len(line.split()) == 3 and line.split()[1] == str(group)]
        if not members:
            return
        assert time.monotonic() < deadline, f'query process group {group} leaked: {members}'
        time.sleep(0.05)


def await_path(path):
    deadline = time.monotonic() + 5
    while not path.exists() or not path.read_text().strip():
        assert time.monotonic() < deadline, f'fixture did not start: {path}'
        time.sleep(0.02)
    return int(path.read_text())


with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    node = root / 'node'
    node.write_text(f"""#!{sys.executable}
import os, json, pathlib, subprocess, time
root = pathlib.Path(os.environ['HOME'])
with (root / 'scans').open('a') as f:
    f.write('scan\\n')
if os.environ.get('SLOW'):
    child = subprocess.Popen(['sleep', '60'])
    (root / 'group').write_text(str(os.getpgrp()))
    child.wait()
print(json.dumps([{{'runId':'a','state':'running'}}]))
""")
    node.chmod(0o700)
    env = dict(os.environ, HOME=directory, PATH=directory + ':' + os.environ['PATH'],
               AGENT_FLEET_RUNS_DIR=str(root / 'runs'))
    cmd = [str(FLEET), 'status', '--json']
    subprocess.run(cmd, env=env, capture_output=True, check=True, timeout=5)
    cache = next((root / '.agent-fleet').glob('status-*.json'))
    old = time.time() - 30
    os.utime(cache, (old, old))
    slow_env = dict(env, SLOW='1', FLEET_STATUS_TIMEOUT_SECONDS='4')
    started = time.monotonic()
    leader = subprocess.Popen(cmd, env=slow_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    group = await_path(root / 'group')
    def follower(i):
        args = ['--fresh'] if i == 0 else ['--running'] if i == 1 else []
        return subprocess.run(cmd + args, env=slow_env, capture_output=True, text=True, timeout=6)
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=19) as pool:
            followers = list(pool.map(follower, range(19)))
        out, err = leader.communicate(timeout=6)
        elapsed = time.monotonic() - started
        assert elapsed < 6, elapsed
        assert leader.returncode == 124 and b'FLEET_STATUS_TIMEOUT_SECONDS' in err, (out, err)
        assert followers[0].returncode != 0 and followers[1].returncode != 0
        for row in followers[2:]:
            assert row.returncode == 0 and ids(row) == ['a'], row
            assert '扫描完成时间' in row.stderr, row.stderr
            assert json.loads(row.stdout)[0]['statusCachedAt']
        assert (root / 'scans').read_text().splitlines() == ['scan', 'scan']
        assert abs(cache.stat().st_mtime - old) < 0.01
        group_gone(group)
        print(f'PASS 20 concurrent status callers: 17 stale, 2 fail-closed, 1 timeout; {elapsed:.2f}s, 1 scan, zero descendants')
    finally:
        if leader.poll() is None:
            leader.terminate()
            leader.communicate(timeout=6)

    # SIGKILL the watchdog itself: the worker monitors its parent as well.
    (root / 'group').unlink()
    leader = subprocess.Popen(cmd + ['--fresh'], env=slow_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    group = await_path(root / 'group')
    leader.kill()
    leader.communicate(timeout=6)
    group_gone(group)
    print('PASS killed status caller: whole private query group disappears')

# Actual watch-store entry: a seat lookup spawns a stuck git and its child.
# Verify both wall-clock timeout and death of the Node caller.
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    git = root / 'git'
    git.write_text(f"""#!{sys.executable}
import os, pathlib, subprocess
child = subprocess.Popen(['sleep', '60'])
pathlib.Path(os.environ['HOME'], 'group').write_text(str(os.getpgrp()))
child.wait()
""")
    git.chmod(0o700)
    env = dict(os.environ, HOME=directory, PATH=directory + ':' + os.environ['PATH'],
               AGENT_FLEET_RUNS_DIR=str(root / 'runs'), FLEET_WATCH_DIR=str(root / 'watch'),
               FLEET_WATCH_TIMEOUT_SECONDS='1.5')
    watch = FLEET.parent.parent / 'src/watch-store.py'
    req = json.dumps(['bind', {'run': 'fixture', 'cwd': directory}])
    proc = subprocess.Popen([sys.executable, str(watch), '--request'], env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    out, err = proc.communicate(req, timeout=4)
    assert proc.returncode == 124, (out, err)
    group_gone(await_path(root / 'group'))
    (root / 'group').unlink()
    env['FLEET_WATCH_TIMEOUT_SECONDS'] = '10'
    module = (FLEET.parent.parent / 'src/yield.mjs').as_uri()
    stmt = f"import {{watchRequest}} from {json.dumps(module)}; watchRequest('bind', {{run:'fixture2', cwd:process.env.HOME}});"
    proc = subprocess.Popen(['node', '--input-type=module', '-e', stmt], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        group = await_path(root / 'group')
        proc.kill()
        proc.communicate(timeout=4)
        group_gone(group)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate(timeout=4)
    print('PASS watch-store hard timeout and killed Node caller: zero descendants')

# Direct Node entry reuses the same cache; no extra scan or JSON shape change.
with tempfile.TemporaryDirectory() as directory:
    env = dict(os.environ, HOME=directory, AGENT_FLEET_RUNS_DIR=str(Path(directory) / 'runs'))
    cli = FLEET.parent / 'agent-fleet.mjs'
    first = subprocess.run(['node', str(cli), 'status', '--json'], env=env, capture_output=True, text=True, check=True, timeout=10)
    second = subprocess.run([str(FLEET), 'status', '--json'], env=env, capture_output=True, text=True, check=True, timeout=10)
    assert json.loads(first.stdout) == json.loads(second.stdout) == []
    assert '扫描完成时间' in second.stderr
    print('PASS direct Node and shell share status cache')
