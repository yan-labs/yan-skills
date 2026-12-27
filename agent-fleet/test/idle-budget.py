"""macOS, opt in. Run from a quiet machine with python3 test/idle-budget.py [30]."""
import ctypes
import json
import os
from contextlib import closing
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
FAKE = r'''#!/usr/bin/env python3
import json, os, socket, sys
def send(**data):
    print(json.dumps(data), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    if 'id' in request:
        send(id=request['id'], result=dict(thread=dict(id='idle'), turn=dict(id='idle')))
    if request.get('method') == 'turn/start':
        send(method='turn/started', params=dict(turn=dict(id='idle')))
        with socket.socket(socket.AF_UNIX) as gate:
            gate.settimeout(300)
            gate.connect(os.path.expanduser('~/gate'))
            gate.sendall(str(os.getpid()).encode())
            gate.recv(1)
        send(method='item/completed', params=dict(item=dict(type='agentMessage', phase='final_answer', text='完成')))
        send(method='turn/completed', params=dict(turn=dict(id='idle',status='completed')))
'''


def snapshot(roots, excluded, supervisors):
    # ps only supplies ancestry. Include child CPU reaped by each resident process.
    tree = subprocess.check_output(['ps', '-axo', 'pid=,ppid='], text=True)
    pairs = [tuple(map(int, line.split())) for line in tree.splitlines()]
    pids = set(roots)
    dedicated = set(supervisors)
    while True:
        more = {p for p, parent in pairs if parent in pids} - pids - excluded
        if not more:
            break
        dedicated.update(p for p, parent in pairs if p in more and parent in dedicated)
        pids.update(more)
    lib = ctypes.CDLL('/usr/lib/libproc.dylib')
    scale = (ctypes.c_uint32 * 2)()
    ctypes.CDLL(None).mach_timebase_info(ctypes.byref(scale))
    result = {}
    for pid in pids:
        # rusage_info_v2 starts with a 16-byte UUID, then uint64 fields.
        u = (ctypes.c_uint64 * 20)()
        if lib.proc_pid_rusage(pid, 2, ctypes.byref(u)):
            if pid in roots:
                raise RuntimeError(f'常驻进程提前退出 {pid}')
            continue
        result[pid] = ((u[2]+u[3]+u[12]+u[13])*scale[0]/scale[1]/1e9, u[8], u[9], u[19], pid in dedicated)
    return result


def measure(home, count):
    runs = home / '.agent-fleet/runs'
    runs.mkdir(parents=True)
    fake = home / 'mock'
    fake.write_text(FAKE)
    fake.chmod(0o700)
    env = dict(HOME=str(home), TMPDIR=str(home), PATH='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8',
               AGENT_FLEET_RUNS_DIR=str(runs), FLEET_OWNER='idle', FLEET_CODEX_BIN=str(fake),
               FLEET_CODEX_MAX_INFLIGHT='30', FLEET_SLOT_CAPACITY='30', FLEET_NO_CONTINUE='1',
               FLEET_NO_ARCHIVE_SWEEP='1', PYTHONDONTWRITEBYTECODE='1')
    cli = ['node', ROOT / 'bin/agent-fleet.mjs']
    services, sockets, excluded = [], [], set()
    with socket.socket(socket.AF_UNIX) as gate, (home / 'output').open('w') as log:
        gate.bind(str(home / 'gate'))
        gate.listen()
        gate.settimeout(30)
        opts = dict(cwd=home, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            for cmd in (['python3', ROOT / 'bin/fleet-watch.py', '--dispatch'], [ROOT / 'bin/fleet-flow', 'serve']):
                services.append(subprocess.Popen(cmd, **opts))
            for i in range(count):
                if i and i % 5 == 0:
                    time.sleep(1)  # Space out batches of five on the shared machine.
                subprocess.run([*cli, 'code', 'fixture', '--sol', '--cwd', home, '--name', f'idle{i}', '--no-wait'],
                               check=True, timeout=30, **opts)
                conn, _ = gate.accept()
                sockets.append(conn)
                excluded.add(int(conn.recv(32)))
            if count:
                services.append(subprocess.Popen([*cli, 'wait', '--owner', 'idle', '--follow'], **opts))
            time.sleep(3)  # Startup outside the measurement window.
            supervisors = {json.loads(p.read_text())['pid'] for p in runs.glob('*-detach-*.json') if p.name.count('.') == 1}
            if len(supervisors) != count or len(excluded) != count:
                raise RuntimeError('未全部启动')
            roots = supervisors | {p.pid for p in services}
            start = snapshot(roots, excluded, supervisors)
            then = time.monotonic()
            time.sleep(60)
            end = snapshot(roots, excluded, supervisors)
            seconds = time.monotonic() - then
            stable = start.keys() & end.keys()
            cpu = sum(end[p][0]-start[p][0] for p in stable)*100/seconds
            rss, footprint = [max(sum(row[i] for row in sample.values()) for sample in (start, end))/1e6 for i in (1, 2)]
            # Count only each supervisor and its descendants. Shared services
            # remain in the totals and CPU budget. RSS double counts shared pages.
            per_run = [max(sum(row[i] for row in sample.values() if row[4]) for sample in (start, end))
                       / 1e6 / count for i in (1, 2)] if count else None
            writes = sum(end[p][3]-start[p][3] for p in stable)
            print(f'{count} 单 {seconds:.2f} 秒，单核 {cpu:.3f}%，常驻 {rss:.1f} MB，物理占用 {footprint:.1f} MB，写入 {writes} 字节')
            if count:
                supervisor_mb = sum(end[p][2] for p in supervisors) / 1e6
                print(f'采样结束时监督进程合计物理占用 {supervisor_mb:.2f} MB')
                print(f'每单额外常驻 {per_run[0]:.2f} MB，额外物理占用 {per_run[1]:.2f} MB')
            if cpu >= (5 if count else 0.2) or (per_run[1] >= 60 if count else rss >= 100):
                raise SystemExit('超过资源上限')
        finally:
            for p in services:
                if p.poll() is None:
                    p.terminate()
                p.wait(timeout=5)
            # Register exits before releasing the fakes. Never signal a detached PID.
            with closing(select.kqueue()) as exits:
                pending = set()
                for path in runs.glob('*-detach-*.json'):
                    if path.name.count('.') != 1:
                        continue
                    pid = json.loads(path.read_text())['pid']
                    try:
                        exits.control([select.kevent(pid, filter=select.KQ_FILTER_PROC,
                            flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)], 0, 0)
                        pending.add(pid)
                    except ProcessLookupError:
                        pass
                for conn in sockets:
                    conn.close()
                while pending:
                    events = exits.control(None, len(pending), 30)
                    if not events:
                        raise RuntimeError('假单未按时收尾')
                    pending.difference_update(e.ident for e in events)


if __name__ == '__main__':
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    if sys.platform != 'darwin' or count not in (0, 30):
        raise SystemExit('仅在 macOS 上运行，参数为 0 或 30')
    if count and os.getloadavg()[0] > os.cpu_count():
        raise SystemExit('机器负载高，暂不启动 30 单')
    with tempfile.TemporaryDirectory(prefix='idle-') as tmp:
        measure(Path(tmp), count)
