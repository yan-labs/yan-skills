"""Refresh a stale fleet quota snapshot from structured Codex CLI session events."""
import datetime
import fcntl
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import time


MAX_AGE_MS = 3600_000


# 积分开关：Codex 订阅额度快照显示满、但账户里还有积分可用时，用它让 Codex 单照常开跑。
# 判定实现：这里（Python）与 queue.mjs 的 readCodexCredits（Node）必须保持一致；规则出处见 skill/references/fallback-chains.md。
def credits_path():
    override = os.environ.get('AGENT_FLEET_CODEX_CREDITS_FILE')
    if override:
        return Path(override).expanduser()
    runs = os.environ.get('AGENT_FLEET_RUNS_DIR')
    # runs 目录被改写（测试、隔离环境）时，开关跟着走，绝不读到真实机器上的开关。
    return Path(runs) / '.codex-credits.json' if runs else Path.home() / '.agent-fleet' / 'codex-credits.json'


def parse_instant(value):
    """ISO 时间 -> 带时区的 datetime；无时区按本机时区；解析不了返回 None。"""
    try:
        parsed = datetime.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.astimezone()


def read_credits(now=None):
    """积分开关生效时返回 {enabled, until, reason, setAt}，否则 None。
    文件不存在、损坏、enabled 不是 true、有效期已过或写得解析不了，一律当作没开，回到按额度排队的原逻辑。"""
    try:
        data = json.loads(credits_path().read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get('enabled') is not True:
        return None
    until = data.get('until')
    if until not in (None, ''):
        end = parse_instant(until)
        current = now or datetime.datetime.now().astimezone()
        if end is None or end <= current:
            return None
    return data


def write_credits(enabled, until=None, reason='', now=None):
    now = now or datetime.datetime.now().astimezone()
    data = {'enabled': bool(enabled), 'until': until or None, 'reason': reason, 'setAt': now.isoformat(timespec='seconds')}
    path = credits_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + f'.{os.getpid()}.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False) + '\n')
    os.replace(temp, path)
    return data


def read_snapshot(path):
    try:
        with path.open() as source:
            quota = json.load(source)
            updated = quota.get('updatedAt', os.fstat(source.fileno()).st_mtime * 1000)
            return quota, float(updated)
    except (OSError, ValueError, TypeError, AttributeError):
        return None, 0


def store_if_newer(path, quota):
    # Live app-server events and session refreshes race across processes.
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        current, updated = read_snapshot(path)
        if updated >= quota['updatedAt']:
            return current
        with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as temp:
            try:
                json.dump(quota, temp)
                temp.flush()
                os.replace(temp.name, path)
            finally:
                Path(temp.name).unlink(missing_ok=True)
        return quota
    finally:
        os.close(directory)


def session_quota(row):
    if not isinstance(row, dict) or row.get('type') != 'event_msg':
        return None
    payload = row.get('payload')
    if not isinstance(payload, dict) or payload.get('type') != 'token_count':
        return None
    limits = payload.get('rate_limits')
    if not isinstance(limits, dict) or limits.get('limit_id') not in (None, 'codex'):
        return None
    windows = [limits[key] for key in ('primary', 'secondary') if limits.get(key) is not None]
    if not windows:
        return None
    for window in windows:
        if not isinstance(window, dict):
            return None
        used = window.get('used_percent')
        reset = window.get('resets_at')
        if type(used) not in (float, int) or not 0 <= used <= 100:
            return None
        if reset is not None and (type(reset) not in (float, int) or not math.isfinite(reset) or reset < 0):
            return None
    stamp = row.get('timestamp')
    if not isinstance(stamp, str):
        return None
    observed = datetime.datetime.fromisoformat(stamp.replace('Z', '+00:00'))
    if observed.tzinfo is None:
        return None
    return dict(usedPercent=max(w['used_percent'] for w in windows),
                resetsAt=max((w.get('resets_at') or 0 for w in windows if w['used_percent'] > 80), default=0),
                updatedAt=int(observed.timestamp() * 1000))


def read_quota(root):
    path = root / 'codex-quota.json'
    current, updated = read_snapshot(path)
    now = time.time() * 1000
    if current is None or now - updated <= MAX_AGE_MS:
        return current
    sessions = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
    candidates = []
    for file in sessions.rglob('*.jsonl'):
        try:
            modified = file.stat().st_mtime * 1000
            if modified >= updated:
                candidates.append((modified, file))
        except OSError:
            continue
    best = None
    oldest = updated
    for modified, file in sorted(candidates, reverse=True):
        if best and modified < best['updatedAt']:
            break
        try:
            with file.open('rb') as source:
                for line in source:
                    if b'"rate_limits"' not in line:
                        continue
                    try:
                        quota = session_quota(json.loads(line))
                    except (ValueError, OverflowError):
                        continue
                    if quota and oldest < quota['updatedAt'] <= now:
                        oldest = quota['updatedAt']
                        best = quota
        except OSError:
            continue
    if best:
        return store_if_newer(path, best)
    return read_snapshot(path)[0]


if __name__ == '__main__':
    root = Path(sys.argv[1])
    if sys.argv[2:] == ['--store']:
        store_if_newer(root / 'codex-quota.json', json.load(sys.stdin))
    else:
        print(json.dumps(read_quota(root)))
