"""统一执行者「在跑+排队」上限与擅长改派表（与 executor-caps.mjs 共用 executor-caps.json）。"""
import json
import os
from pathlib import Path
import re

CAPS_PATH = Path(__file__).with_name('executor-caps.json')
_CAPS_CONFIG = json.loads(CAPS_PATH.read_text(encoding='utf-8'))
DEFAULT_MAX_INFLIGHT = _CAPS_CONFIG.get('defaultMaxInflight', 6)
EXECUTOR_CAPS = _CAPS_CONFIG['executors']
EXECUTOR_SPECIALTIES = _CAPS_CONFIG['specialties']

NEON_MODEL_RE = re.compile(r'^apily-(?:neon|copy|argon)$', re.I)
CODEX_MODEL_RE = re.compile(r'^(?:gpt-[\d.]+-(?:sol|terra|luna|astra)(?:-[\d-]+)?|codex)$', re.I)
AGY_CLAUDE_RE = re.compile(r'^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$')
AGY_GEMINI_RE = re.compile(r'^gemini-4-(?:neon|carbon|hydrogen)-(?:low|medium|high|xhigh)$')
INFLIGHT_STATES = frozenset(('queued', 'running'))

UI_SKILLS = frozenset(('design', 'frontend-design', 'gemini-frontend-design', 'ui-sdk'))
MEDIA_SKILLS = frozenset((
    'imagegen', 'brandkit', 'anthropic-art', 'ip-as-logo', 'app-store-screenshots',
    'sprite-stacking', 'card-xiaohongshu', 'write-xiaohongshu',
))
COPY_SKILLS = frozenset(('write', 'blog', 'skill-link-check', 'agy-customizations'))
RESEARCH_SKILLS = frozenset(('deep-research', 'pagesift', 'agent-reach', 'gefei'))

CAP_TO_CANDIDATE = {
    'codex': 'astra',
    'neon': 'neon',
    'agy': 'gemini',
    'grok': 'grok',
}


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
    if not name:
        return None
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
    if CODEX_MODEL_RE.fullmatch(text):
        return 'codex'
    if NEON_MODEL_RE.fullmatch(text):
        return 'neon'
    if text in ('gemini-app:carbon', 'gemini-app'):
        return 'gemini-app'
    if (text in ('agy', 'agy-carbon', 'agy-neon', 'agy-sonnet', 'agy-opus')
            or text.startswith('agy:')
            or AGY_CLAUDE_RE.fullmatch(text)
            or AGY_GEMINI_RE.fullmatch(text)):
        return 'agy'
    if text.lower().startswith('grok'):
        return 'grok'
    return None


def cap_key_of_row(row):
    if not isinstance(row, dict):
        return None
    return cap_key_of_model(row.get('model') or row.get('route'))


def cap_key_of_meta(meta):
    if not isinstance(meta, dict):
        return None
    to = meta.get('to')
    model = meta.get('model')
    if to == 'gpt':
        return 'codex'
    if to == 'grok':
        return 'grok'
    if to == 'gemini-app':
        return 'gemini-app'
    if to == 'gemini':
        if str(model or '').startswith('bailian-'):
            return None  # 百炼渠道不占 agy 的在途名额，也没有自己的上限。
        return cap_key_of_model(model) or 'agy'
    return cap_key_of_model(model)


def normalize_maker_key(maker):
    text = str(maker or '').strip().lower()
    if not text:
        return None
    if text in ('codex', 'gpt', 'astra', 'sol', 'terra', 'luna') or text.startswith('gpt-'):
        return 'codex'
    if text in ('neon', 'apily', 'apily-neon', 'apily-copy', 'apily-argon') or text.startswith('apily-'):
        return 'neon'
    if (text in ('agy', 'gemini', 'gemini-sub', 'agy-carbon', 'agy-neon', 'agy-sonnet', 'agy-opus')
            or text.startswith('agy:') or AGY_CLAUDE_RE.fullmatch(text) or AGY_GEMINI_RE.fullmatch(text)):
        return 'agy'
    if text == 'grok' or text.startswith('grok'):
        return 'grok'
    if text == 'gemini-app' or text.startswith('gemini-app:'):
        return 'gemini-app'
    return None


def executor_max_inflight(key, env=None):
    spec = EXECUTOR_CAPS.get(key) if key else None
    if not spec:
        return DEFAULT_MAX_INFLIGHT
    fallback = spec.get('defaultMaxInflight', DEFAULT_MAX_INFLIGHT)
    primary = lookup_env(spec.get('maxInflightEnv'), env)
    inflight = _parse_int(primary, fallback, 1) if (primary is not None and str(primary).strip() != '') else fallback
    # 旧变量 FLEET_AGY_MAX_PARALLEL / FLEET_NEON_MAX_PARALLEL 仅允许收紧（取较小值），绝不突破新默认上限 6。
    legacy = lookup_env(spec.get('legacyMaxParallelEnv'), env)
    if legacy is not None and str(legacy).strip() != '':
        return min(inflight, _parse_int(legacy, inflight, 1))
    return inflight


def executor_cap(key, env=None):
    spec = EXECUTOR_CAPS.get(key) if key else None
    if not spec:
        return None
    max_inflight = executor_max_inflight(key, env)
    default_p = spec.get('defaultMaxParallel')
    max_parallel = min(default_p, max_inflight) if default_p is not None else max_inflight
    return {
        'key': key,
        'label': spec['label'],
        'maxInflight': max_inflight,
        'maxParallel': max_parallel,
        'enforceInQueue': bool(spec.get('enforceInQueue')),
        'overflowReroute': bool(spec.get('overflowReroute')),
        'candidate': spec.get('candidate'),
        'channels': spec.get('channels') or [],
    }


def neon_limits(env=None):
    cap = executor_cap('neon', env)
    return cap['maxParallel'], cap['maxInflight']


def _to_list(val):
    if not val:
        return []
    if isinstance(val, (list, tuple, set)):
        return [str(v).strip().lower() for v in val if str(v or '').strip()]
    return [p.strip().lower() for p in str(val).split(',') if p.strip()]


def classify_task(meta=None, fallback=None):
    """从 --stage / --scene / --for / --skill / --type 提取任务类型，取不到按编码（code）。"""
    m = meta if isinstance(meta, dict) else {}
    fb = fallback if isinstance(fallback, dict) else {}
    stage = str(m.get('stage') or fb.get('stage') or '').strip().lower()
    task_type = str(m.get('type') or fb.get('type') or '').strip().lower()
    scenes = _to_list(m.get('scenes')) + _to_list(m.get('scene')) + _to_list(fb.get('scenes')) + _to_list(fb.get('scene'))
    skills = _to_list(m.get('skills')) + _to_list(m.get('skill')) + _to_list(fb.get('skills')) + _to_list(fb.get('skill'))
    for_name = str(m.get('for') or fb.get('for') or '').strip()
    is_review = bool(m.get('review') or fb.get('review') or for_name)
    is_bulk = bool(m.get('bulk') or fb.get('bulk'))
    maker_key = normalize_maker_key(m.get('maker') or m.get('maker_executor') or fb.get('maker'))

    def has_scene(pattern):
        return any(re.search(pattern, s) for s in scenes)

    kind = 'code'
    if task_type in ('ui', 'frontend', 'design') or has_scene(r'(?:^|[-_])(ui|design|frontend)(?:$|[-_])') or any(s in UI_SKILLS for s in skills):
        kind = 'ui'
    elif task_type in ('media', 'image', 'video', 'social') or has_scene(r'(?:^|[-_])(media|image|video|social|xiaohongshu|twitter)(?:$|[-_])') or any(s in MEDIA_SKILLS for s in skills):
        kind = 'media'
    elif (stage in ('review', 'retro', 'postmortem', 'decision', 'direction')
          or is_review
          or task_type in ('review', 'retro', 'postmortem', 'decision', 'direction')
          or has_scene(r'(?:^|[-_])(review|retro|postmortem|decision|direction)(?:$|[-_])')):
        kind = 'review'
    elif (stage in ('brief', 'patrol')
          or task_type in ('copy', 'translation', 'docs', 'doc', 'skill', 'rules', 'brief', 'patrol')
          or has_scene(r'(?:^|[-_])(copy|writing|docs|skill|rules|brief|patrol|blog)(?:$|[-_])')
          or any(s in COPY_SKILLS for s in skills)):
        kind = 'copy'
    elif (stage in ('research', 'explore', 'bulk')
          or is_bulk
          or task_type in ('research', 'explore', 'bulk', 'batch', 'survey')
          or has_scene(r'(?:^|[-_])(research|explore|bulk|batch|survey)(?:$|[-_])')
          or any(s in RESEARCH_SKILLS for s in skills)):
        kind = 'research'

    spec = EXECUTOR_SPECIALTIES.get(kind) or EXECUTOR_SPECIALTIES['code']
    return {
        'kind': kind,
        'label': spec['label'],
        'preferred': list(spec.get('preferred') or []),
        'capable': list(spec.get('capable') or []),
        'excludeMaker': bool(spec.get('excludeMaker')),
        'makerKey': maker_key,
        'hintOnly': bool(spec.get('hintOnly')),
        'hint': spec.get('hint'),
    }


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
        if isinstance(row, dict) and row.get('state') in INFLIGHT_STATES:
            rows.append(row)
    return rows


def inflight_counts(rows, exclude_run_id=None):
    counts = {}
    for r in rows:
        if not isinstance(r, dict):
            continue
        if exclude_run_id and r.get('runId') == exclude_run_id:
            continue
        state = r.get('state')
        if state not in INFLIGHT_STATES:
            continue
        key = cap_key_of_row(r)
        if not key:
            continue
        entry = counts.setdefault(key, {'running': 0, 'queued': 0, 'inflight': 0})
        entry[state] += 1
        entry['inflight'] += 1
    return counts


def candidate_cap_key(candidate_name):
    return next((k for k, v in CAP_TO_CANDIDATE.items() if v == candidate_name), None)


def pick_disabled_candidate(rows, candidate_ok, *, source_channel=None, task_info=None, env=None, exclude_run_id=None):
    """点名停用或运行中不可用通道时，按能做名单（擅长优先→负载最低，复核排除原执行者）选可用候选。
    返回 (candidate_name_or_None, reason_tag_or_None, [(candidate_name, reason), ...])。"""
    info = task_info or classify_task(None)
    if info.get('hintOnly'):
        return None, None, [('ui', info.get('hint') or 'UI 任务仅提示不改派')]

    counts = inflight_counts(rows, exclude_run_id=exclude_run_id)
    skipped = []

    def evaluate(keys, *, allow_full=False):
        eligible = []
        for idx, key in enumerate(keys):
            cand = CAP_TO_CANDIDATE.get(key)
            if not cand:
                continue
            spec = EXECUTOR_CAPS.get(key) or {}
            if source_channel and source_channel in (spec.get('channels') or []):
                skipped.append((cand, '与已停用通道相同'))
                continue
            if info.get('excludeMaker') and info.get('makerKey') and key == info['makerKey']:
                skipped.append((cand, '与写这单的执行者相同'))
                continue
            ok, why = candidate_ok(cand)
            if not ok:
                skipped.append((cand, why or '不可用'))
                continue
            cnt = counts.get(key, {'running': 0, 'queued': 0, 'inflight': 0})
            limit = executor_max_inflight(key, env)
            if not allow_full and cnt['inflight'] >= limit:
                skipped.append((cand, f'达到在途上限（{cnt["inflight"]}/{limit}）'))
                continue
            eligible.append((cnt['inflight'], cnt['running'], idx, key, cand))
        eligible.sort()
        return eligible[0] if eligible else None

    preferred = [k for k in info['preferred'] if k in CAP_TO_CANDIDATE]
    capable = [k for k in info['capable'] if k in CAP_TO_CANDIDATE and k not in preferred]
    all_capable = preferred + capable

    chosen = None
    reason_tag = None
    if preferred:
        chosen = evaluate(preferred, allow_full=False)
        if chosen:
            reason_tag = '擅长'
    if not chosen and capable:
        chosen = evaluate(capable, allow_full=False)
        if chosen:
            reason_tag = '负载'
    if not chosen and all_capable:
        chosen = evaluate(all_capable, allow_full=True)
        if chosen:
            reason_tag = '擅长' if chosen[3] in preferred else '负载'

    if not chosen:
        return None, None, skipped
    return chosen[4], reason_tag, skipped


def eligible_disabled_candidates(candidate_ok, *, source_channel=None, task_info=None):
    """返回当前所有合规候选名（用于自动改派准入复核，避免并发负载抖动误拒）。"""
    info = task_info or classify_task(None)
    if info.get('hintOnly'):
        return []
    out = []
    seen = set()
    for key in [*info['preferred'], *info['capable']]:
        if key in seen or key not in CAP_TO_CANDIDATE:
            continue
        seen.add(key)
        spec = EXECUTOR_CAPS.get(key) or {}
        if source_channel and source_channel in (spec.get('channels') or []):
            continue
        if info.get('excludeMaker') and info.get('makerKey') and key == info['makerKey']:
            continue
        cand = CAP_TO_CANDIDATE[key]
        ok, _ = candidate_ok(cand)
        if ok:
            out.append(cand)
    return out


def pick_overflow_candidate(rows, candidate_ok, *, source_key='neon', task_info=None, env=None, exclude_run_id=None, strict_better_than=None):
    """先从擅长这类活的执行者里选在途最少的；都满才给其他能做的；全满排到最少者队里。
    返回 (candidate_name_or_None, reason_tag_or_None, [(candidate_name, reason), ...])。"""
    info = task_info or classify_task(None)
    if info.get('hintOnly'):
        return None, None, [('ui', info.get('hint') or 'UI 任务仅提示不改派')]

    counts = inflight_counts(rows, exclude_run_id=exclude_run_id)
    skipped = []

    def evaluate(keys, *, allow_full=False, allow_source=False):
        eligible = []
        for idx, key in enumerate(keys):
            cand = CAP_TO_CANDIDATE.get(key)
            if not cand:
                continue
            if not allow_source and key == source_key:
                continue
            if info.get('excludeMaker') and info.get('makerKey') and key == info['makerKey']:
                skipped.append((cand, '与写这单的执行者相同'))
                continue
            ok, why = candidate_ok(cand)
            if not ok:
                skipped.append((cand, why or '不可用'))
                continue
            cnt = counts.get(key, {'running': 0, 'queued': 0, 'inflight': 0})
            limit = executor_max_inflight(key, env)
            if not allow_full and cnt['inflight'] >= limit:
                skipped.append((cand, f'达到在途上限（{cnt["inflight"]}/{limit}）'))
                continue
            if strict_better_than is not None and cnt['inflight'] >= strict_better_than:
                continue
            eligible.append((cnt['inflight'], cnt['running'], 1 if key == source_key else 0, idx, key, cand))
        eligible.sort()
        return eligible[0] if eligible else None

    preferred = [k for k in info['preferred'] if k in CAP_TO_CANDIDATE]
    capable = [k for k in info['capable'] if k in CAP_TO_CANDIDATE and k not in preferred]
    all_capable = preferred + capable

    chosen = None
    reason_tag = None
    if preferred:
        chosen = evaluate(preferred, allow_full=False, allow_source=False)
        if chosen:
            reason_tag = '擅长'
    if not chosen and capable:
        chosen = evaluate(capable, allow_full=False, allow_source=False)
        if chosen:
            reason_tag = '负载'
    if not chosen and all_capable:
        chosen = evaluate(all_capable, allow_full=True, allow_source=True)
        if chosen:
            key = chosen[4]
            if key == source_key:
                return None, None, skipped
            reason_tag = '擅长' if key in preferred else '负载'

    if not chosen:
        return None, None, skipped
    return chosen[5], reason_tag, skipped
