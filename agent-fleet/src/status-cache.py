"""Share one bounded status scan across fleet CLI processes."""
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from query_guard import guarded_main, timeout_seconds

ACTIVE = {'running', 'queued', 'parked', 'waiting', 'abnormal'}
FILTERS = ('--name', '--brief-path')
TTL = 15
LOCK_WAIT = 2
CACHE_RETENTION = 86400


def expire_caches(root, keep):
    cutoff = time.time() - CACHE_RETENTION
    for path in root.glob('status-*.json'):
        try:
            if path not in keep and path.stat().st_mtime < cutoff:
                path.unlink()
                wire_path(path).unlink(missing_ok=True)
        except FileNotFoundError:
            pass


def wire_path(cache):
    return cache.with_suffix('.json.wire')


def cache_signature(st):
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns]


def cache_time(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat(timespec='seconds')


def announce_cache(stamp):
    at = cache_time(stamp)
    print(f'fleet status: 使用缓存（扫描完成时间 {at}，{max(0, time.time() - stamp):.1f} 秒前）',
          file=sys.stderr)
    return at


def wire_read(cache):
    # The old cache file remains authoritative. A legacy writer can replace or
    # modify it without knowing about this optional pre-rendered projection.
    # Take the same coherent raw-file generation as cache_read and verify the
    # derived bytes before sending them to stdout.
    try:
        with cache.open('rb') as raw:
            st = os.fstat(raw.fileno())
            if not 0 <= time.time() - st.st_mtime < TTL:
                return None
            with wire_path(cache).open('rb') as wire:
                header = json.loads(wire.readline(2048))
                if header.get('version') != 1 or header.get('signature') != cache_signature(st):
                    return None
                payload = wire.read()
                if header.get('sha256') != hashlib.sha256(payload).hexdigest():
                    return None
            if cache_signature(os.fstat(raw.fileno())) != cache_signature(st):
                return None
            return payload, st.st_mtime
    except (OSError, ValueError, AttributeError):
        return None


def wire_write(cache, rows, running):
    temp_path = None
    try:
        st = cache.stat()
        at = cache_time(st.st_mtime)
        annotated = [{**row, 'statusCachedAt': at} for row in rows
                     if not running or row.get('state') in ACTIVE]
        payload = (json.dumps(annotated, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
        header = dict(version=1, signature=cache_signature(st), sha256=hashlib.sha256(payload).hexdigest())
        with tempfile.NamedTemporaryFile(dir=cache.parent, delete=False) as temp:
            temp_path = Path(temp.name)
            temp.write(json.dumps(header).encode() + b'\n' + payload)
        os.replace(temp_path, wire_path(cache))
    except (OSError, ValueError):
        # Derived cache is disposable. Never make a successful scan fail.
        pass
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def cache_location(running, compact=False):
    root = Path.home() / '.agent-fleet'
    scope = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or root / 'runs').resolve()
    key = hashlib.sha256(os.fsencode(str(scope) + ('\0running' if running else '\0all') + ('\0compact-v1' if compact else ''))).hexdigest()
    return root / ('status-' + key + '.json'), root, scope


def cache_read(cache):
    # Open once: the data and its timestamp must come from the same generation.
    try:
        with cache.open('rb') as f:
            stamp = os.fstat(f.fileno()).st_mtime
            rows = json.load(f)
        if isinstance(rows, list) and all(isinstance(row, dict) for row in rows):
            return rows, stamp
    except (FileNotFoundError, ValueError):
        pass
    return None


def use_cache(snapshot):
    rows, stamp = snapshot
    at = announce_cache(stamp)
    return [{**row, 'statusCachedAt': at} for row in rows]


def recent(snapshot):
    return snapshot and 0 <= time.time() - snapshot[1] < TTL


def status_rows(cli, fresh, running, filters=(), compact=False):
    cache, root, scope = cache_location(running, compact)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    # One scan per runs directory, independent of filters and deployed version.
    scope_key = hashlib.sha256(os.fsencode(str(scope))).hexdigest()
    lock_path = root / ('status-scan-' + scope_key + '.lock')
    expire_caches(root, {cache})
    # Scoped scans are cheap and must never share their partial result with an
    # unfiltered scan. Do not retain a cache per arbitrary task name.
    fresh = fresh or bool(filters)
    snapshot = None if fresh else cache_read(cache)
    if recent(snapshot):
        return use_cache(snapshot)
    fd = os.open(lock_path, os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as lock:
        deadline = time.monotonic() + LOCK_WAIT
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    if not fresh:
                        snapshot = cache_read(cache) or snapshot
                        if snapshot is not None:
                            return use_cache(snapshot)
                    # --fresh is used by dispatch duplicate detection. Never
                    # substitute stale/empty rows for an unavailable fresh scan.
                    raise TimeoutError('另一个 status 正在扫描；短暂等待后仍无可用缓存，请稍后重试')
                time.sleep(0.05)
        if not fresh:
            snapshot = cache_read(cache)
            if recent(snapshot):
                return use_cache(snapshot)
        raw = subprocess.check_output(
            [os.environ.get('FLEET_STATUS_NODE', 'node'), str(cli), 'status-scan', '--json',
             *(['--running'] if running else []), *(['--compact'] if compact else []), *filters], pass_fds=(lock.fileno(),)
        )
        rows = json.loads(raw)
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise ValueError('status scan did not return a row array')
        if filters:
            return rows
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as temp:
            try:
                temp.write(raw)
                temp.close()
                os.replace(temp.name, cache)
            finally:
                Path(temp.name).unlink(missing_ok=True)
        wire_write(cache, rows, running)
        return rows


def main():
    args = sys.argv[1:]
    cli = Path(__file__).resolve().parent.parent / 'bin' / 'agent-fleet.mjs'
    if '--orphans' in args:
        return subprocess.run([os.environ.get('FLEET_STATUS_NODE', 'node'), str(cli), 'status-render', *args],
                              input='[]', text=True).returncode
    running = '--running' in args
    filters = tuple(part for flag in FILTERS if flag in args[:-1] for part in (flag, args[args.index(flag) + 1]))
    plain_json = '--json' in args and set(args) <= {'--json', '--running', '--fresh', '--full', *filters}
    compact = '--json' in args and '--full' not in args
    if plain_json and '--fresh' not in args and not filters:
        cache, _, _ = cache_location(running, compact)
        hit = wire_read(cache)
        if hit is not None:
            payload, stamp = hit
            announce_cache(stamp)
            sys.stdout.buffer.write(payload)
            return 0
    rows = status_rows(cli, '--fresh' in args, running, filters, compact)
    if plain_json:
        if running:
            rows = [row for row in rows if row.get('state') in ACTIVE]
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0
    return subprocess.run([os.environ.get('FLEET_STATUS_NODE', 'node'), str(cli), 'status-render', *args],
                          input=json.dumps(rows), text=True).returncode


def run():
    try:
        return main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'fleet status: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    try:
        limit = timeout_seconds('FLEET_STATUS_TIMEOUT_SECONDS', '60')
        sys.exit(guarded_main(run, limit,
                              f'fleet status: 查询超过 {limit:g} 秒或调用者退出；可用 FLEET_STATUS_TIMEOUT_SECONDS 调大上限'))
    except (OSError, ValueError) as error:
        sys.exit(f'fleet status: {error}')
