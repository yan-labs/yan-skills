"""Mini process/RSS benchmark with the real CLI and an offline Codex protocol fixture."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from uuid import uuid4


MOCK = '''#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
run = os.environ['FLEET_DETACHED_RUN_ID']
root = Path(os.environ['AGENT_FLEET_RUNS_DIR'])
def send(**fields):
    print(json.dumps(fields), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if method in ('thread/start', 'thread/resume'):
        if method == 'thread/resume':
            assert req['params']['threadId'] == 'fixture-' + run
        send(id=req['id'], result={'thread': {'id': 'fixture-' + run}})
    elif method == 'turn/start':
        send(id=req['id'], result={'turn': {'id': 'turn'}})
        rec = json.loads((root / (run + '.json')).read_text())
        case = int(rec['name'].rsplit('-', 1)[1])
        if case >= 20:
            continue
        path = root / (run + '.yield')
        if path.exists():
            assert req['params']['effort'] == 'medium'
            assert 'resume-' + str(case) in str(req['params']['input'])
            with (root / (run + '.proof')).open('a') as proof:
                proof.write(json.dumps(req['params']['input']) + '\\n')
            send(method='item/completed', params={'item': {'type': 'agentMessage', 'text': 'fixture done'}})
        else:
            from datetime import datetime, timezone
            now = int(time.time() * 1000)
            condition = 'file:' + str(root / ('ready-' + str(case)))
            if case == 17:
                condition = 'any:' + json.dumps(['reply', condition])
            if case == 18:
                condition = 'at:' + datetime.fromtimestamp((now + 65000)/1000, timezone.utc).isoformat()
            if case == 19:
                condition = 'reply'
            path.write_text(json.dumps(dict(type='park', until=condition, say='resume-' + str(case),
                at=now, timeoutMs=67000 if case == 19 else 1800000, timeouts=0)))
        send(method='turn/completed', params={'turn': {'id': 'turn', 'status': 'completed'}})
    elif method == 'turn/interrupt':
        send(id=req['id'], result={})
        send(method='turn/completed', params={'turn': {'id': 'turn', 'status': 'interrupted'}})
    elif 'id' in req:
        send(id=req['id'], result={})
'''


def wait_for(predicate, timeout=120):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError('fixture deadline exceeded')
        time.sleep(.1)


def measure(roots):
    rows = {}
    for line in subprocess.check_output(['ps', '-axo', 'pid=,ppid=,rss='], text=True).splitlines():
        pid, parent, rss = map(int, line.split())
        rows[pid] = (parent, rss)
    owned = set(roots)
    while extra := {pid for pid, (parent, _) in rows.items() if parent in owned} - owned:
        owned.update(extra)
    return len(owned), sum(rows[pid][1] for pid in owned if pid in rows)


def benchmark(cli, home, baseline, review=False):
    runs = home / 'runs'
    runs.mkdir()
    mock = home / 'mock-codex'
    mock.write_text(MOCK)
    mock.chmod(0o700)
    env = dict(HOME=str(home), TMPDIR=str(home), PATH=os.environ['PATH'], FLEET_CODEX_BIN=str(mock),
               AGENT_FLEET_RUNS_DIR=str(runs), FLEET_SLOT_CAPACITY='28', FLEET_NO_ARCHIVE_SWEEP='1',
               FLEET_PARK_RELEASE='0' if baseline else '1', PYTHONDONTWRITEBYTECODE='1')
    switch = runs / '.park-release-enabled'
    switch.touch()
    name = 'fixture-park-' + uuid4().hex

    def command(*args):
        return subprocess.check_output([cli, *args], cwd=home, env=env, timeout=45, text=True)

    def read(run, suffix='.json'):
        return json.loads((runs / (run + suffix)).read_text())

    def start_watch():
        return subprocess.Popen([cli, 'watch', '--dispatch'], cwd=home, env=env,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)

    ids = []
    lock = runs / '.queue-lock'
    if not review and not baseline:
        lock.touch(mode=0o600)
    watch = start_watch()
    try:
        if not baseline:
            wait_for(lambda: (runs / '.park-dispatch-v2').exists())
        if review:
            # With the release switch on, a legacy lock must retain the supervisor.
            brief = home / 'legacy-lock.md'
            brief.write_text('Isolated fixture.')
            output = command('code', str(brief), '--cwd', str(home), '--name', f'{name}-9', '--no-wait', '--no-continue')
            legacy_run = output.split('runId: ')[1].splitlines()[0]
            ids.append(legacy_run)
            wait_for(lambda: read(legacy_run, '.queue.json')['state'] == 'parked')
            rec = read(legacy_run)
            assert rec['pid'] and rec['childPid'] and rec['pid'] != rec['childPid']
            command('say', legacy_run, 'resume-9')
            wait_for(lambda: read(legacy_run)['status'] == 'done')
            ids.clear()
            lock.touch(mode=0o600, exist_ok=False)
            for case in range(5):
                if case == 2:
                    switch.unlink()
                if case == 3:
                    switch.touch()
                    legacy = runs / 'legacy.queue.json'
                    legacy.write_text(json.dumps(dict(runId='legacy', state='running', pid=os.getpid())))
                if case == 4:
                    legacy.unlink()
                if case == 0:
                    env['FLEET_PARENT_RUN_ID'] = 'legacy-manager'
                elif case == 1:
                    del env['FLEET_PARENT_RUN_ID']
                brief = home / f'task-{case}.md'
                brief.write_text('Isolated fixture.')
                output = command('code', str(brief), '--cwd', str(home), '--name', f'{name}-{case}', '--no-wait', '--no-continue')
                ids.append(output.split('runId: ')[1].splitlines()[0])
                wait_for(lambda: read(ids[case], '.queue.json')['state'] == 'parked')
                if case in (1, 4):
                    wait_for(lambda: read(ids[case])['status'] == 'parked')
                else:
                    # Let the worker finish the release decision after parking the slot.
                    time.sleep(1)
                    assert read(ids[case])['pid']
            switch.unlink()
            wait_for(lambda: read(ids[0], '.queue.json')['state'] == 'parked')
            parent_safe = bool(read(ids[0])['pid'])
            watch.terminate()
            watch.wait(timeout=10)
            env['FLEET_CODEX_EFFORT'] = 'low'
            watch = start_watch()
            command('say', ids[1], 'resume-1')
            try:
                wait_for(lambda: read(ids[1])['status'] == 'done', timeout=40)
                recovered = True
            except AssertionError:
                recovered = False
            print('old parent retained PID:', parent_safe, 'changed effort resumed:', recovered, flush=True)
            assert parent_safe and recovered
            watch.terminate()
            watch.wait(timeout=10)
            env['GOOGLE_CLOUD_PROJECT'] = 'offline-incompatible-context'
            watch = start_watch()
            wait_for(lambda: read(ids[4])['status'] == 'failed', timeout=40)
            assert '指纹' in read(ids[4])['error']
            assert not (runs / (ids[4] + '.proof')).exists()
            return
        for i in range(25):
            brief = home / f'task-{i}.md'
            brief.write_text('Isolated fixture.')
            output = command('code', str(brief), '--cwd', str(home), '--name', f'{name}-{i}', '--no-wait', '--no-continue')
            ids.append(output.split('runId: ')[1].splitlines()[0])
        wait_for(lambda: all(read(run, '.queue.json')['state'] == ('parked' if i < 20 else 'running')
                             for i, run in enumerate(ids)))
        if not baseline:
            wait_for(lambda: all(read(run)['status'] == 'parked' and read(run)['pid'] is None for run in ids[:20]))
        time.sleep(16)  # Include the dispatcher's next 15-second tick and its power assertion.
        assert watch.poll() is None
        roots = [watch.pid] + [pid for run in ids if (pid := read(run)['pid'])]
        print('processes, summed RSS (KiB):', *measure(roots), flush=True)
        if baseline:
            return
        assert all(read(run)['childPid'] == read(run)['pid'] for run in ids[20:])
        watch.terminate()
        watch.wait(timeout=10)
        watch = start_watch()
        command('say', ids[0], 'fixture-reply')
        command('stop', ids[1])
        assert read(ids[1])['status'] == 'stopped'
        for i in range(2, 18):
            (runs / f'ready-{i}').touch()
        expected = [ids[0], *ids[2:20]]
        wait_for(lambda: all(read(run)['status'] == 'done' for run in expected))
        for run in expected:
            assert len((runs / (run + '.proof')).read_text().splitlines()) == 1
        assert 'fixture-reply' in (runs / (ids[0] + '.proof')).read_text()
        for i in (18, 19):
            entry = read(ids[i], '.yield')
            deadline = entry['at'] + (65000 if i == 18 else 67000)
            assert entry['result']['status'] == ('done' if i == 18 else 'timeout')
            assert entry['resolvedAt'] >= deadline
            print('wake delay (ms):', i, entry['resolvedAt'] - deadline)
        assert all(read(run)['status'] == 'running' for run in ids[20:])
    finally:
        try:
            for run in ids:
                if read(run)['status'] in ('queued', 'running', 'parked', 'waiting'):
                    command('stop', run)
        finally:
            watch.terminate()
            watch.wait(timeout=15)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--review', action='store_true')
    parser.add_argument('--baseline', action='store_true')
    parser.add_argument('--package', type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='fleet-release-test-') as temp:
        benchmark(args.package.resolve() / 'bin/fleet', Path(temp), args.baseline, args.review)
