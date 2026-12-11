"""Host-local flock leases. Keep the file inode stable and release on process exit."""

import fcntl
import json
import os
import re
import signal
import subprocess
import uuid
from contextlib import contextmanager
from pathlib import Path
import sys
import time

# A fixed path avoids separate pools for different worktrees, FLEET_HOME or TMPDIR.
ROOT = Path('/private/tmp' if sys.platform == 'darwin' else '/tmp') / f'agent-fleet-locks-{os.getuid()}'


def try_lease(name):
    ROOT.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(ROOT / name, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def exec_with_lease(fd, command):
    os.set_inheritable(fd, True)
    os.execvp(command[0], command)

def overflow_to_gcpx(command):
    """Route only when the caller supplies an established workspace mapping."""
    workspace = os.environ.get('FLEET_GCPX_WORKSPACE')
    config = os.environ.get('FLEET_GCPX_CONFIG')
    mirror = os.environ.get('FLEET_GCPX_MIRROR')
    if not all((workspace, config, mirror)):
        return False
    if not Path(config).is_absolute() or not Path(mirror).is_absolute():
        raise ValueError('GCP workspace config and mirror must be absolute paths')
    try:
        relative = Path.cwd().resolve().relative_to(Path(mirror).resolve(strict=True))
    except (ValueError, OSError):
        raise ValueError('current directory is outside the mapped GCP workspace')
    gcpx = Path(__file__).resolve().parents[1] / 'bin/gcpx'
    print('[fleet heavy] Mini capacity full; executing in mapped GCP workspace', file=sys.stderr, flush=True)
    os.execv(str(gcpx), [str(gcpx), '--config', config, 'run', workspace, '--',
                         'sh', '-c', 'cd -- "$1" || exit; shift; exec "$@"', 'sh', str(relative), *command])


# Keep headroom for the next job; yellow pressure tightens both limits.
CPU_LIMIT = {1: 85.0, 2: 70.0}
# Pages per second over roughly one minute; sustained paging indicates contention.
PAGING_LIMIT = {1: 100.0, 2: 25.0}


def capacity_decision(cpu, pressure, paging):
    if pressure == 4:
        return False
    if pressure not in CPU_LIMIT:
        return None
    if (cpu is not None and cpu >= CPU_LIMIT[pressure]) or (paging is not None and paging >= PAGING_LIMIT[pressure]):
        return False
    if cpu is None or paging is None:
        return None
    return True


def capacity_state():
    """Return True/False, or None when required observations are unavailable."""
    try:
        if sys.platform != 'darwin':
            return None
        pressure = int(subprocess.check_output(
            ['sysctl', '-n', 'kern.memorystatus_vm_pressure_level'], text=True, timeout=3).strip())
        if pressure == 4:
            return False
        try:
            top = subprocess.check_output(['top', '-l', '2', '-s', '1', '-n', '0'], text=True, timeout=5)
            idle = re.findall(r'CPU usage:.*?([0-9.]+)% idle', top)
            cpu = 100.0 - float(idle[-1]) if idle else None
        except (OSError, ValueError, subprocess.SubprocessError):
            cpu = None
        if capacity_decision(cpu, pressure, None) is False:
            return False
        try:
            vm = subprocess.check_output(['vm_stat'], text=True, timeout=3)
        except (OSError, subprocess.SubprocessError):
            return capacity_decision(cpu, pressure, None)
        counts = [int(x) for x in re.findall(r'^(?:Pageouts|Swapouts):\s*(\d+)\.', vm, re.M)]
        if len(counts) != 2:
            return capacity_decision(cpu, pressure, None)
        now = time.time()
        ROOT.mkdir(mode=0o700, exist_ok=True)
        history = ROOT / 'heavy-paging-sample.json'
        try:
            samples = json.loads(history.read_text())
            samples = [x for x in samples if 0 <= now - x[0] <= 120]
        except (OSError, ValueError, TypeError):
            samples = []
        eligible = [x for x in samples if 55 <= now - x[0] <= 120]
        paging = None
        if eligible:
            old = min(eligible, key=lambda x: abs(now - x[0] - 60))
            delta = sum(counts) - old[1]
            if delta >= 0:
                paging = delta / (now - old[0])
        # At most one point per five seconds; serialized by the sampling lock.
        if not samples or now - samples[-1][0] >= 5:
            samples.append([now, sum(counts)])
        temp = history.with_name(f"{history.name}.{os.getpid()}.{uuid.uuid4().hex}")
        try:
            temp.write_text(json.dumps(samples))
            os.replace(temp, history)
        finally:
            temp.unlink(missing_ok=True)
        return capacity_decision(cpu, pressure, paging)
    except (OSError, ValueError, IndexError, TypeError, subprocess.SubprocessError):
        return None


def sampled_capacity():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    cache = ROOT / 'heavy-capacity.json'
    fd = os.open(ROOT / 'heavy-capacity-sample', os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            value = json.loads(cache.read_text())
            if 0 <= time.monotonic() - value['at'] < 5 and value['state'] in (True, False, None):
                return value['state']
        except (OSError, ValueError, TypeError, KeyError):
            pass
        state = capacity_state()
        temp = cache.with_name(f'{cache.name}.{os.getpid()}.{uuid.uuid4().hex}')
        try:
            temp.write_text(json.dumps({'at': time.monotonic(), 'state': state}))
            os.replace(temp, cache)
        finally:
            temp.unlink(missing_ok=True)
        return state
    finally:
        os.close(fd)


def write_lease_record(fd, record):
    # The lease inode must never be replaced. Readers that need a coherent
    # terminal record take the lease lock before reading it.
    data = json.dumps(record).encode()
    os.pwrite(fd, data, 0)
    os.ftruncate(fd, len(data))


# The supervisor outlives its caller (it is re-parented, not signalled), so a hung command
# would keep its lease forever. Poll the parent and release the lease when it is gone.
# A vanished caller does not mean unwanted work: `nohup ... &`, dropped ssh sessions and
# background dev servers all look the same, so the command keeps running by default.
# FLEET_HEAVY_STOP_ORPHAN=1 opts in to stopping it as well.
ORPHAN_POLL_SECONDS = 2.0
ORPHAN_GRACE_SECONDS = 15.0


def run_heavy_with_lease(fd, command, owner):
    # The supervisor alone owns the flock. A subprocess that starts a daemon
    # cannot keep the slot locked once the foreground command has exited.
    child = None
    parent = os.getppid()
    stop_orphan = os.environ.get('FLEET_HEAVY_STOP_ORPHAN') == '1'
    interrupted = None
    code = 1
    def forward(signum, _frame):
        nonlocal interrupted
        interrupted = signum
        if child is not None and child.poll() is None:
            try:
                os.killpg(child.pid, signum)
            except ProcessLookupError:
                pass
    signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    old = {sig: signal.signal(sig, forward) for sig in signals}
    try:
        child = subprocess.Popen(command, start_new_session=True, close_fds=True)
        if interrupted is not None:
            forward(interrupted, None)
        while True:
            try:
                code = child.wait(timeout=ORPHAN_POLL_SECONDS)
                break
            except subprocess.TimeoutExpired:
                if os.getppid() == parent:
                    continue
                try:
                    print('[fleet heavy] caller exited; releasing the lease, command '
                          + ('stopped' if stop_orphan else 'keeps running'), file=sys.stderr, flush=True)
                except OSError:
                    pass  # The caller's pipe is usually gone too.
                if not stop_orphan:
                    write_lease_record(fd, {**owner, 'status': 'orphaned', 'releasedAt': time.time()})
                    os.close(fd)
                    fd = None  # Another job may own the slot now; never touch its record.
                    code = child.wait()
                    break
                forward(signal.SIGTERM, None)
                try:
                    code = child.wait(timeout=ORPHAN_GRACE_SECONDS)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    code = child.wait()
                break
        return 128 - code if code < 0 else code
    finally:
        try:
            exit_code = 128 - code if code < 0 else code
            if fd is not None:
                write_lease_record(fd, {**owner, 'status': 'done' if code == 0 else 'failed',
                                        'finishedAt': time.time(), 'exitCode': exit_code})
        finally:
            if fd is not None:
                os.close(fd)
            for sig, handler in old.items():
                signal.signal(sig, handler)


@contextmanager
def allocation_guard():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(ROOT / 'heavy-allocation', os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def active_leases():
    active = []
    for path in ROOT.glob('heavy-[0-9]*'):
        if not re.fullmatch(r'heavy-[1-9][0-9]*', path.name):
            continue
        fd = try_lease(path.name)
        if fd is None:
            active.append(int(path.name[6:]))
        else:
            os.close(fd)
    return sorted(active)


def queue_ticket():
    queue = ROOT / 'heavy-queue'
    queue.mkdir(mode=0o700, exist_ok=True)
    path = queue / f'{time.monotonic_ns():020d}-{uuid.uuid4().hex}'
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    return path, fd


def queue_head(ticket):
    for path in sorted(ticket.parent.iterdir()):
        if path == ticket:
            return True
        try:
            fd = os.open(path, os.O_RDWR)
        except FileNotFoundError:
            continue
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            path.unlink(missing_ok=True)
        finally:
            os.close(fd)
    return False


def remotely_capable(command):
    # Only classify direct tool invocations with a clear build/test operation.
    tool = Path(command[0]).name
    if tool == 'pnpm':
        return any(x in ('install', 'test', 'build', 'vitest', 'jest', 'tsc', 'typecheck') for x in command[1:])
    return tool in ('tsc', 'vitest', 'jest', 'mvn', 'gradle', 'gradlew')


def heavy(args):
    gcp = args[:1] == ['--gcp']
    if gcp:
        args = args[1:]
    if args[:1] != ['--'] or len(args) < 2:
        raise ValueError('用法: fleet heavy [--gcp] -- <命令> [参数]')
    command = args[1:]
    # Existing callers may set an emergency ceiling; absent means no fixed cap.
    raw_cap = os.environ.get('FLEET_HEAVY_CAPACITY')
    cap = int(raw_cap) if raw_cap else None
    if cap is not None and cap < 1:
        raise ValueError('FLEET_HEAVY_CAPACITY 必须为正整数')
    with allocation_guard():
        ticket, ticket_fd = queue_ticket()
    next_notice = 0
    try:
        while True:
            state = sampled_capacity()
            with allocation_guard():
                active = active_leases()
                allowed = state is True or (state is None and not active)
                if cap is not None and len(active) >= cap:
                    allowed = False
                if queue_head(ticket) and allowed:
                    number = 1
                    while number in active:
                        number += 1
                    fd = try_lease(f'heavy-{number}')
                    if fd is not None:
                        owner = {'pid': os.getpid(), 'command': Path(command[0]).name,
                                 'status': 'running', 'startedAt': time.time()}
                        write_lease_record(fd, owner)
                        ticket.unlink(missing_ok=True)
                        os.close(ticket_fd)
                        ticket_fd = None
                        print(f'[fleet heavy] acquired {number} pid={owner["pid"]}', file=sys.stderr, flush=True)
                        os.environ['FLEET_HEAVY_LEASE_PID'] = str(owner['pid'])
                        # Drop allocation guard before exec; lease remains held.
                        break
            if not allowed and (gcp or os.environ.get('FLEET_GCP_WORKSPACE_EXPERIMENTAL') == '1' or
                                (remotely_capable(command) and os.environ.get('FLEET_GCPX_WORKSPACE'))):
                if overflow_to_gcpx(command):
                    return 0
                print('Mini 承载不足，缺少安全 GCP 工作区映射；未在本机执行。', file=sys.stderr)
                return 75
            now = time.monotonic()
            if now >= next_notice:
                print(f'[fleet heavy] waiting FIFO | active={active} capacity={state}', file=sys.stderr, flush=True)
                next_notice = now + 30
            time.sleep(1)
        return run_heavy_with_lease(fd, command, owner)
    finally:
        ticket.unlink(missing_ok=True)
        if ticket_fd is not None:
            os.close(ticket_fd)


def archive(command):
    fd = try_lease('archive-sweep')
    if fd is None:
        if '--quiet' not in command:
            print('archive-sweep: skipped (already running)', file=sys.stderr)
        return 0
    os.environ['FLEET_ARCHIVE_LEASE_FD'] = str(fd)
    exec_with_lease(fd, command)


def runs_archive(command):
    fd = try_lease('runs-archive')
    if fd is None:
        if '--quiet' not in command:
            print('runs-archive: skipped (already running)', file=sys.stderr)
        return 0
    os.environ['FLEET_RUNS_ARCHIVE_LEASE_FD'] = str(fd)
    exec_with_lease(fd, command)


if __name__ == '__main__':
    mode, *args = sys.argv[1:]
    try:
        if mode == 'heavy':
            sys.exit(heavy(args))
        elif mode == 'runs-archive':
            sys.exit(runs_archive(args))
        else:
            sys.exit(archive(args))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
