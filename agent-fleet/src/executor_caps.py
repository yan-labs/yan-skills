"""统一执行者并发与排队上限表（与 executor-caps.mjs 共用 executor-caps.json）。"""
import json
import os
from pathlib import Path
import re

CAPS_PATH = Path(__file__).with_name('executor-caps.json')
EXECUTOR_CAPS = json.loads(CAPS_PATH.read_text(encoding='utf-8'))

NEON_MODEL_RE = re.compile(r'^apily-(?:neon|copy|argon)$', re.I)
AGY_CLAUDE_RE = re.compile(r'^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$')
LIVE_STATES = frozenset(('queued', 'running', 'parked', 'waiting'))
OVERFLOW_PRIMARY = ('astra', 'gemini', 'sonnet')
OVERFLOW_FALLBACK = ('agy-sonnet', 'grok', 'neon-kollab')


def _read_env_file(path):
    values = {}
    try:
        raw = Path(path).read_text(encoding='utf-8')
    except OSError:
        return values
    for line in raw.splitlines():
        trimmed = line.strip()
        if not trimmed or trimmed.startswith('#') or '=' not in trimmed:
            continue
        key, val = trimmed.split('=', 1)
        key = key.strip()
        val = val.strip()
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1]
        if key and key not in values:
            values[key] = val
    return values


def lookup_env(name, env=None):
    """按 env.mjs 同口径读取环境变量：进程环境 > ~/.agent-fleet/.env > 包内 .env。"""
    source = os.environ if env is None else env
    if name in source:
        return source[name]
    home = Path(source.get('HOME') or Path.home())
    user_vals = _read_env_file(home / '.agent-fleet' / '.env')
    if name in user_vals:
        return user_vals[name]
    if not source.get('AGENT_FLEET_RUNS_DIR'):
        pkg_vals = _read_env_file(CAPS_PATH.parents[1] / '.env')
        if name in pkg_vals:
            return pkg_vals[name]
    return None


def _parse_int(raw, fallback, minimum=1):
    text = str(raw if raw is not None else '').strip()
    if not text:
        return fallback
    try:
        value = int(text)
    except ValueError:
        return fallback
    return value if value >= minimum else fallback


def cap_key_of_model(model):
    text = str(model or '').strip()
    if not text:
        return None
    if NEON_MODEL_RE.fullmatch(text):
        return 'neon'
    if text == 'gemini-app:carbon':
        return 'gemini-app'
    if text == 'agy' or text.startswith('agy:') or AGY_CLAUDE_RE.fullmatch(text):
        return 'agy'
    return None


def executor_cap(key, env=None):
    spec = EXECUTOR_CAPS.get(key) if key else None
    if not spec:
        return None
    max_p_env = spec.get('maxParallelEnv')
    max_q_env = spec.get('maxQueuedEnv')
    return {
        'key': key,
        'label': spec['label'],
        'maxParallel': _parse_int(lookup_env(max_p_env, env), spec['defaultMaxParallel'], 1) if max_p_env else spec['defaultMaxParallel'],
        'maxQueued': _parse_int(lookup_env(max_q_env, env), spec['defaultMaxQueued'], 0) if max_q_env else spec['defaultMaxQueued'],
        'enforceInQueue': bool(spec.get('enforceInQueue')),
        'overflowReroute': bool(spec.get('overflowReroute')),
    }


def neon_limits(env=None):
    cap = executor_cap('neon', env)
    return cap['maxParallel'], cap['maxQueued']


def _matches_candidate(name, model):
    text = str(model or '')
    if name == 'astra':
        return text.startswith('gpt-') or text == 'codex'
    if name == 'gemini':
        return text == 'agy'
    if name == 'sonnet':
        return bool(re.fullmatch(r'claude-(?:haiku|sonnet|opus|fable)', text))
    if name == 'agy-sonnet':
        return text.startswith('agy:claude-')
    if name == 'grok':
        return text.lower().startswith('grok')
    if name == 'neon-kollab':
        return text == 'kollab-gateway' or text.startswith('kollab-gateway-')
    return False


def live_queue_rows(runs_root):
    rows = []
    root = Path(runs_root)
    if not root.is_dir():
        return rows
    for entry in os.scandir(root):
        if not entry.name.endswith('.queue.json'):
            continue
        try:
            row = json.loads(Path(entry.path).read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if isinstance(row, dict) and row.get('state') in LIVE_STATES:
            rows.append(row)
    return rows


def pick_overflow_candidate(rows, candidate_ok, env=None, exclude_run_id=None):
    """按当前在途（running + queued）最少选出可用候选；返回 (name_or_None, [(name, reason), ...])。"""
    active = [r for r in rows if r.get('state') in LIVE_STATES and (not exclude_run_id or r.get('runId') != exclude_run_id)]
    agy_limit = executor_cap('agy', env)['maxParallel']
    agy_live = sum(1 for r in active if cap_key_of_model(r.get('model')) == 'agy')
    skipped = []

    def evaluate(names):
        eligible = []
        for idx, name in enumerate(names):
            ok, why = candidate_ok(name)
            if not ok:
                skipped.append((name, why or '不可用'))
                continue
            if name in ('gemini', 'agy-sonnet') and agy_live >= agy_limit:
                skipped.append((name, f'agy 达到并发上限（{agy_live}/{agy_limit}）'))
                continue
            live_count = sum(1 for r in active if _matches_candidate(name, r.get('model')))
            running_count = sum(1 for r in active if r.get('state') == 'running' and _matches_candidate(name, r.get('model')))
            eligible.append((live_count, running_count, idx, name))
        eligible.sort()
        return eligible[0][3] if eligible else None

    chosen = evaluate(OVERFLOW_PRIMARY) or evaluate(OVERFLOW_FALLBACK)
    return chosen, skipped
