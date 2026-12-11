"""登记子代理只读复核报告，生成与 fleet 复核单兼容的 runs/<runId>.json 供合并门禁核验。"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import uuid

import clean
import routing

REPO_RE = re.compile(r'^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$')
PR_RE = re.compile(r'^[1-9][0-9]*$')
SHA_RE = re.compile(r'^[0-9a-f]{40}$')
IDENT_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]*$')
REVIEWER_RE = re.compile(r'^(opus|sonnet|fable|haiku)-subagent$')
FLEET_RUN_ENV_VARS = ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID')
GATE_REVIEW_RE = re.compile(r'^(\S+)#([1-9][0-9]*)[ \t]+([0-9a-f]{40})(?:[ \t]+(.+))?$')
WEBSITE_REVIEW_RE = re.compile(
    r'^(\S+)#([1-9][0-9]*)[ \t]+([0-9a-f]{40})[ \t]+must-fix=(\d+)[ \t]+receipt-sha256=([0-9a-f]{64})$'
)
CONCLUSION_RE = re.compile(r'(?m)^##[ \t]*结论[ \t]*\n\s*(\S[^\n]*)')
FAMILY_RE = re.compile(
    r'^(?:openai-)?(?:claude-|gpt-[\d.]+-)?(opus|sonnet|haiku|fable|astra|sol|terra|luna)(?:-[\d.]+)*(?:-subagent)?$'
)
LIVE_MAKER_STATUSES = frozenset(('running', 'queued', 'parked', 'waiting'))
ASK_OWNER_RE = re.compile(r'^[\w.-]+$')


def add_parser(sub):
    p = sub.add_parser('review', help='复核记录：record')
    ops = p.add_subparsers(dest='review_action', required=True)
    r = ops.add_parser('record', help='登记子代理只读复核报告，生成供合并门禁核验的 runs/<runId>.json')
    r.add_argument('--repo', required=True, help='GitHub 仓库（owner/repo）')
    r.add_argument('--pr', required=True, help='PR 号（正整数）')
    r.add_argument('--head', required=True, help='PR 头提交的完整 40 位小写 SHA')
    r.add_argument('--report', required=True, help='已落盘在 ~/.agent-fleet/reports/ 下的复核报告路径')
    r.add_argument(
        '--reviewer',
        default='opus-subagent',
        help='复核执行者标识（默认 opus-subagent；仅接受 opus|sonnet|fable|haiku-subagent）',
    )
    r.add_argument('--for', dest='for_name', help='必填（与 --no-maker 二选一）：maker 任务名或 runId，核验执行者不同并关联任务')
    r.add_argument(
        '--maker-executor',
        dest='maker_executor',
        metavar='EXECUTOR',
        help='仅与 --for 同用：maker 是 Claude 子代理（没有 fleet run 或 brief）时声明其执行者（opus|sonnet|fable|haiku-subagent）；'
        '已有 fleet 记录时以记录为准，声明与记录冲突会被拒绝',
    )
    r.add_argument('--no-maker', dest='no_maker', metavar='REASON', help='无 maker run 时显式说明理由（与 --for 互斥，理由写入记录）')
    r.add_argument('--json', action='store_true', help='以 JSON 格式输出登记记录')


def fleet_home():
    return Path.home() / '.agent-fleet'


def runs_dir():
    # 注意：设了 AGENT_FLEET_RUNS_DIR 时记录会写进自定义目录而非 ~/.agent-fleet/runs/，门禁读不到记录并会拒绝合并（仅限测试隔离）。
    return Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or (fleet_home() / 'runs'))


def check_not_in_fleet_run(env=None):
    environ = os.environ if env is None else env
    present = [var for var in FLEET_RUN_ENV_VARS if (environ.get(var) or '').strip()]
    if present:
        raise ValueError(
            f'检测到 fleet 任务运行环境（{", ".join(present)}），禁止在 fleet 任务内调用 review record（防止 maker 自登记复核）。'
        )


def reports_root():
    return (fleet_home() / 'reports').resolve()


def normalize_text(raw):
    return raw.replace('\r\n', '\n').replace('\r', '\n')


def redact_summary(text, limit=300):
    value = str(text or '')
    value = re.sub(
        r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)',
        '[REDACTED_KEY]',
        value,
        flags=re.I,
    )
    value = re.sub(r'\bAKIA[A-Z0-9]{16}\b', '[REDACTED]', value)
    value = re.sub(r'\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b', '[REDACTED]', value)
    value = re.sub(r'(?<![A-Za-z0-9_/.-])sk-[A-Za-z0-9_-]{16,}', '[REDACTED]', value)
    value = re.sub(r'(?i)\bBearer\s+[A-Za-z0-9._~+/-]{20,}', 'Bearer [REDACTED]', value)
    value = re.sub(r'\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b', '[REDACTED]', value)
    value = re.sub(r'\s+', ' ', value).strip()
    if len(value) > limit:
        return value[: limit - 1] + '…'
    return value


def canonical_family(value):
    s = re.sub(r'\[[^\]]+\]$', '', str(value or '').strip().lower())
    if not s:
        return ''
    match = FAMILY_RE.fullmatch(s)
    if match:
        return match.group(1)
    if s in ('apily-neon', 'kollab-gateway-neon', 'kollab-gateway', 'kollab-gateway-argon', 'neon', 'gemini-neon'):
        return 'neon'
    if s.startswith('agy') or s in ('gemini', 'gemini-sub'):
        return 'gemini'
    if s.startswith('grok'):
        return 'grok'
    if s.startswith('jev'):
        return 'jev'
    return s


def validate_report_path(report_arg):
    root = reports_root()
    raw = Path(report_arg).expanduser()
    resolved = raw.resolve()
    if resolved == root or not resolved.is_relative_to(root):
        raise ValueError(
            f'报告路径越界：{report_arg} 必须在 {root} 下；请先将报告复制到 ~/.agent-fleet/reports/ 再登记。'
        )
    if not resolved.is_file():
        raise ValueError(f'找不到复核报告文件：{resolved}')
    return resolved


def validate_report_content(text, repo, pr, head):
    normalized = normalize_text(text)
    gate_lines = re.findall(r'(?m)^Gate-Review:[ \t]*([^\n]*?)[ \t]*$', normalized)
    website_lines = re.findall(r'(?m)^Website-Gate-Review:[ \t]*([^\n]*?)[ \t]*$', normalized)

    if len(gate_lines) > 1:
        raise ValueError('报告存在多行 Gate-Review，须唯一。')
    if len(website_lines) > 1:
        raise ValueError('报告存在多行 Website-Gate-Review，须唯一。')
    if not gate_lines and not website_lines:
        raise ValueError(
            '报告缺少 Gate-Review 签字行（须单独一行：Gate-Review: <owner/repo>#<pr> <40位SHA> tier=A must-fix=0）。'
        )

    gate_review = None
    must_fix_values = []
    if gate_lines:
        line = gate_lines[0]
        match = GATE_REVIEW_RE.fullmatch(line)
        if not match:
            raise ValueError(
                f'报告 Gate-Review 行格式无效：{line}（须为 Gate-Review: <owner/repo>#<pr> <40位SHA> ...）。'
            )
        g_repo, g_pr, g_sha, g_rest = match.groups()
        if g_repo != repo:
            raise ValueError(f'报告 Gate-Review 仓库 {g_repo} 与 --repo {repo} 不一致。')
        if g_pr != pr:
            raise ValueError(f'报告 Gate-Review PR #{g_pr} 与 --pr {pr} 不一致。')
        if g_sha != head:
            raise ValueError(f'报告 Gate-Review 头 SHA {g_sha} 与 --head {head} 不一致。')
        if g_rest:
            for token in g_rest.split():
                if '=' not in token:
                    raise ValueError(f'报告 Gate-Review 附加字段格式无效：{token}')
                key, val = token.split('=', 1)
                if not key or not val:
                    raise ValueError(f'报告 Gate-Review 附加字段格式无效：{token}')
                if key.lower() == 'must-fix':
                    if not re.fullmatch(r'\d+', val):
                        raise ValueError(f'报告 Gate-Review must-fix 须为非负整数：{token}')
                    must_fix_values.append(int(val))
        gate_review = line

    if website_lines:
        w_line = website_lines[0]
        w_match = WEBSITE_REVIEW_RE.fullmatch(w_line)
        if not w_match:
            raise ValueError(f'报告 Website-Gate-Review 行格式无效：{w_line}')
        w_repo, w_pr, w_sha, w_must_fix = w_match.group(1), w_match.group(2), w_match.group(3), w_match.group(4)
        if w_repo != repo:
            raise ValueError(f'报告 Website-Gate-Review 仓库 {w_repo} 与 --repo {repo} 不一致。')
        if w_pr != pr:
            raise ValueError(f'报告 Website-Gate-Review PR #{w_pr} 与 --pr {pr} 不一致。')
        if w_sha != head:
            raise ValueError(f'报告 Website-Gate-Review 头 SHA {w_sha} 与 --head {head} 不一致。')
        must_fix_values.append(int(w_must_fix))
        if gate_review is None:
            gate_review = w_line

    conclusion_match = CONCLUSION_RE.search(normalized)
    if not conclusion_match:
        raise ValueError('报告缺少「## 结论」节，合并门禁会拒绝。')
    conclusion = conclusion_match.group(1).strip()
    if not conclusion.startswith(('可放行', '不可放行')):
        raise ValueError(f'报告「## 结论」首行须以「可放行」或「不可放行」开头，当前：{conclusion[:80]}')

    has_blocker = conclusion.startswith('不可放行') or any(v != 0 for v in must_fix_values)
    verdict = 'fail' if has_blocker else 'ok'

    return {
        'gateReview': gate_review,
        'reportConclusion': redact_summary(conclusion),
        'verdict': verdict,
    }


def fetch_pr_head(repo, pr):
    try:
        proc = subprocess.run(
            ['gh', 'pr', 'view', pr, '-R', repo, '--json', 'headRefOid,state'],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except FileNotFoundError as exc:
        raise ValueError('找不到 gh 命令，无法读取 PR 当前头 SHA。') from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError(f'读取 {repo}#{pr} 超时，拒绝登记。') from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()[:300]
        raise ValueError(f'读取 PR {repo}#{pr} 失败，拒绝登记：{detail}')
    try:
        info = json.loads(proc.stdout)
    except ValueError as exc:
        raise ValueError(f'无法解析 PR {repo}#{pr} 信息，拒绝登记。') from exc
    pr_head = info.get('headRefOid')
    if not isinstance(pr_head, str) or not SHA_RE.fullmatch(pr_head):
        raise ValueError(f'PR {repo}#{pr} 返回无效头 SHA：{pr_head!r}，拒绝登记。')
    return pr_head, info.get('state')


def _read_json_dict(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _run_executors(rec):
    values = []
    for key in ('family', 'resolvedModel', 'route', 'model', 'reviewer'):
        val = rec.get(key)
        if isinstance(val, str) and val.strip():
            values.append(val.strip())
    return list(dict.fromkeys(values))


def find_maker_reports(for_name):
    """非 fleet 单（Claude 子代理）按约定把报告落在 <报告根>/<日期>/<任务名>.md；找得到只作登记参考和防自审。"""
    hits = []
    for root in clean.report_roots():
        if not root.is_dir():
            continue
        for path in root.glob(f'*/{for_name}.md'):
            if path.is_file() and not path.is_symlink():
                hits.append(path.resolve())
    hits.sort(key=lambda p: (p.parent.name, str(p)), reverse=True)
    return hits


def declared_maker(for_name, declared, report_path):
    """maker 没有 fleet run 或 brief 时（Claude 子代理）：以声明的执行者登记，并拒绝把 maker 自己的报告当复核报告。"""
    reports = find_maker_reports(for_name)
    if report_path.stem == for_name or report_path in reports:
        raise ValueError(f'复核报告 {report_path} 就是 maker 任务「{for_name}」自己的报告，不能自审。')
    return {
        'forTask': for_name,
        'forRunId': None,
        'forTaskId': None,
        'makerExecutor': declared,
        'makerExecutors': [declared],
        'makerSource': 'declared-subagent',
        'makerReport': str(reports[0]) if reports else None,
    }


def resolve_maker(for_name, run_root, declared=None, report_path=None):
    if not IDENT_RE.fullmatch(for_name):
        raise ValueError(f'--for 任务名或 runId 格式无效：{for_name}')

    direct_rec = None
    direct_path = run_root / f'{for_name}.json'
    if direct_path.is_file():
        direct_rec = _read_json_dict(direct_path)

    named_candidates = []
    if direct_rec is None and run_root.is_dir():
        for entry in run_root.iterdir():
            name = entry.name
            if not name.endswith('.json') or name.count('.') != 1 or not entry.is_file():
                continue
            rec = _read_json_dict(entry)
            if not rec or rec.get('name') != for_name:
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                mtime = 0.0
            sort_key = (
                0 if rec.get('review') else 1,
                1 if rec.get('status') in LIVE_MAKER_STATUSES else 0,
                str(rec.get('finishedAt') or rec.get('startedAt') or ''),
                mtime,
            )
            named_candidates.append((sort_key, rec))

    run_rec = direct_rec
    if run_rec is None and named_candidates:
        named_candidates.sort(key=lambda item: item[0], reverse=True)
        run_rec = named_candidates[0][1]

    brief_meta = None
    brief_matches = []
    for root in clean.report_roots():
        if not root.is_dir():
            continue
        for meta_path in root.glob(f'*/{for_name}.brief.json'):
            if meta_path.is_file():
                brief_matches.append(meta_path)
    if brief_matches:
        brief_matches.sort(key=lambda p: (p.parent.name, str(p)), reverse=True)
        brief_meta = _read_json_dict(brief_matches[0])

    if run_rec is None and brief_meta is None:
        if declared:
            return declared_maker(for_name, declared, report_path)
        found = find_maker_reports(for_name)
        seen = f'（已找到它的报告 {found[0]}，但报告里没有执行者信息）' if found else ''
        raise ValueError(
            f'找不到 maker 任务「{for_name}」的运行记录或 brief，无法核验执行者独立性。{seen}'
            '若它是 Claude 子代理做的单（没有 fleet run），请加 --maker-executor <opus|sonnet|fable|haiku>-subagent 声明其执行者；'
            '都不是时才用 --no-maker <理由>。'
        )

    if run_rec is not None and run_rec.get('review') is True:
        raise ValueError(f'maker 任务「{for_name}」本身是复核单，不能作为 --for 的实现单。')
    if run_rec is None and brief_meta is not None and brief_meta.get('review') is True:
        raise ValueError(f'maker 任务「{for_name}」本身是复核单，不能作为 --for 的实现单。')

    executors = []
    primary = None
    if run_rec is not None:
        run_execs = _run_executors(run_rec)
        executors.extend(run_execs)
        if run_execs:
            primary = run_execs[0]
        if brief_meta is None and isinstance(run_rec.get('briefPath'), str) and run_rec['briefPath'].endswith('.brief.md'):
            sibling = Path(run_rec['briefPath']).with_suffix('.json')
            if sibling.is_file():
                brief_meta = _read_json_dict(sibling)

    if brief_meta is not None:
        ident = routing.identity(brief_meta)
        if ident:
            executors.append(ident)
        if isinstance(brief_meta.get('model'), str) and brief_meta['model'].strip():
            executors.append(brief_meta['model'].strip())

    executors = list(dict.fromkeys(executors))
    if not executors:
        raise ValueError(f'maker 任务「{for_name}」缺少执行者标识，无法核验独立性。')

    # 声明只用于没有记录的 Claude 子代理；有 fleet 记录时以记录为准，不许用声明改写 maker 身份。
    if declared:
        declared_family = canonical_family(declared)
        if declared_family not in {canonical_family(e) for e in executors}:
            raise ValueError(
                f'--maker-executor {declared} 与 maker 任务「{for_name}」的 fleet 记录执行者 {", ".join(executors)} 不一致；'
                '已有记录时请去掉 --maker-executor。'
            )

    return {
        'forTask': for_name,
        'forRunId': (run_rec or {}).get('runId'),
        'forTaskId': (run_rec or {}).get('taskId') or (brief_meta or {}).get('task_id'),
        'makerExecutor': primary or executors[0],
        'makerExecutors': executors,
        'makerSource': 'fleet-run' if run_rec is not None else 'fleet-brief',
        'makerReport': None,
    }


def check_reviewer_independence(reviewer, maker_info):
    rev_lower = reviewer.lower()
    rev_family = canonical_family(reviewer)
    for mk_exec in maker_info['makerExecutors']:
        mk_lower = mk_exec.lower()
        mk_family = canonical_family(mk_exec)
        if rev_lower == mk_lower or (rev_family and rev_family == mk_family):
            raise ValueError(
                f'复核执行者 {reviewer} 与 maker 任务「{maker_info["forTask"]}」的执行者 {mk_exec} 相同，独立复核必须换人。'
            )


def build_run_id(repo, pr, head, now=None):
    now = now or datetime.datetime.now(datetime.timezone.utc)
    repo_slug = re.sub(r'[^A-Za-z0-9_-]+', '-', repo).strip('-')
    stamp = now.strftime('%Y%m%dT%H%M%SZ')
    return f'review-{repo_slug}-{pr}-{head[:8]}-{stamp}'


def write_record_exclusive(run_root, base_run_id, record_builder):
    run_root.mkdir(parents=True, exist_ok=True)
    for attempt in range(16):
        run_id = base_run_id if attempt == 0 else f'{base_run_id}-{uuid.uuid4().hex[:6]}'
        target = run_root / f'{run_id}.json'
        record = record_builder(run_id)
        payload = json.dumps(record, ensure_ascii=False, indent=2) + '\n'
        fd, tmp_name = tempfile.mkstemp(prefix='.review-record-', suffix='.tmp', dir=str(run_root))
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                handle.write(payload)
            os.chmod(tmp_name, 0o600)
            try:
                os.link(tmp_name, target)
                return target, record
            except FileExistsError:
                continue
        finally:
            try:
                os.unlink(tmp_name)
            except FileNotFoundError:
                pass
    raise ValueError(f'无法写入唯一复核记录文件：{base_run_id}')


def record_review(repo, pr, head, report, reviewer='opus-subagent', for_name=None, no_maker=None, now=None,
                  maker_executor=None):
    check_not_in_fleet_run()

    repo = str(repo or '').strip()
    pr = str(pr or '').strip()
    head = str(head or '').strip()

    if not REPO_RE.fullmatch(repo):
        raise ValueError(f'--repo 须为 owner/repo 格式，当前：{repo}')
    if not PR_RE.fullmatch(pr):
        raise ValueError(f'--pr 须为正整数，当前：{pr}')
    if not SHA_RE.fullmatch(head):
        raise ValueError(f'--head 须为 40 位小写十六进制 SHA，当前：{head}')
    if not isinstance(reviewer, str) or not REVIEWER_RE.fullmatch(reviewer):
        raise ValueError(f'--reviewer 仅接受 ^(opus|sonnet|fable|haiku)-subagent$，当前：{reviewer!r}')

    has_for = for_name is not None
    has_no_maker = no_maker is not None
    if has_for and has_no_maker:
        raise ValueError('--for 与 --no-maker 不能同时指定。')
    if not has_for and not has_no_maker:
        raise ValueError('必须提供 --for <maker 任务名或 runId>；确无 maker run 时请显式传 --no-maker <理由>。')

    if has_for:
        for_name = str(for_name).strip()
        if not for_name:
            raise ValueError('--for 不能为空。')

    declared = None
    if maker_executor is not None:
        if not has_for:
            raise ValueError('--maker-executor 只能和 --for 一起用（--no-maker 不需要声明执行者）。')
        declared = str(maker_executor).strip()
        if not REVIEWER_RE.fullmatch(declared):
            raise ValueError(f'--maker-executor 仅接受 ^(opus|sonnet|fable|haiku)-subagent$，当前：{maker_executor!r}')

    no_maker_reason = None
    if has_no_maker:
        no_maker_reason = redact_summary(str(no_maker))
        if not no_maker_reason:
            raise ValueError('--no-maker 须提供非空理由。')

    report_path = validate_report_path(report)
    report_bytes = report_path.read_bytes()
    report_sha256 = hashlib.sha256(report_bytes).hexdigest()
    try:
        report_text = report_bytes.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise ValueError(f'复核报告不是有效的 UTF-8 文本：{report_path}') from exc

    parsed = validate_report_content(report_text, repo, pr, head)

    run_root = runs_dir()
    maker_info = None
    if for_name:
        maker_info = resolve_maker(for_name, run_root, declared=declared, report_path=report_path)
        check_reviewer_independence(reviewer, maker_info)

    pr_head, pr_state = fetch_pr_head(repo, pr)
    if pr_head != head:
        raise ValueError(f'PR {repo}#{pr} 当前头 SHA 为 {pr_head}，与 --head {head} 不一致，拒绝登记。')

    now = now or datetime.datetime.now(datetime.timezone.utc)
    iso_now = now.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    base_run_id = build_run_id(repo, pr, head, now=now)

    def build_record(run_id):
        return {
            'runId': run_id,
            'status': 'done',
            'review': True,
            'readonly': True,
            'detach': False,
            'source': 'review-record',
            'name': report_path.stem,
            'auth': ['review'],
            'actions': ['只读'],
            'reportPath': str(report_path),
            'reportSha256': report_sha256,
            'reviewer': reviewer,
            'family': reviewer,
            'model': reviewer,
            'route': reviewer,
            'resolvedModel': reviewer,
            'repo': repo,
            'pr': int(pr),
            'headSha': head,
            'prHeadSha': pr_head,
            'prState': pr_state,
            'candidateSha': head,
            'gateReview': parsed['gateReview'],
            'reportConclusion': parsed['reportConclusion'],
            'forTask': maker_info['forTask'] if maker_info else None,
            'forTaskId': maker_info['forTaskId'] if maker_info else None,
            'forRunId': maker_info['forRunId'] if maker_info else None,
            'makerExecutor': maker_info['makerExecutor'] if maker_info else None,
            'makerSource': maker_info['makerSource'] if maker_info else None,
            'makerReport': maker_info['makerReport'] if maker_info else None,
            'noMakerReason': no_maker_reason,
            'verdict': parsed['verdict'],
            'exitCode': 0,
            'startedAt': iso_now,
            'finishedAt': iso_now,
            'recordedAt': iso_now,
        }

    record_path, record = write_record_exclusive(run_root, base_run_id, build_record)
    auto_reply = auto_reply_maker_review(record, run_root)
    if auto_reply is not None:
        record['autoReply'] = auto_reply
    return record_path, record


def _collect_maker_ask_owners(run_id, run_root):
    owners = []
    seen = set()

    def add_owner(value):
        if not isinstance(value, str) or not value or value in ('.', '..'):
            return
        if not ASK_OWNER_RE.fullmatch(value) or value in seen:
            return
        seen.add(value)
        owners.append(value)

    cur = run_id
    visited = set()
    for _ in range(16):
        if not cur or cur in visited:
            break
        visited.add(cur)
        add_owner(cur)
        state = _read_json_dict(run_root / f'{cur}.json') or {}
        pid = _read_json_dict(run_root / f'{cur}.pid.json') or {}
        meta = {**state, **pid}
        if meta.get('name'):
            add_owner(meta.get('name'))
        cur = meta.get('resumedFrom') or meta.get('autoFallbackFrom') or None
    return owners


def _has_review_ask_candidate(run_id, run_root):
    for owner in _collect_maker_ask_owners(run_id, run_root):
        asks_path = run_root / f'{owner}.asks'
        if not asks_path.is_file():
            continue
        try:
            for line in asks_path.read_text(encoding='utf-8').splitlines():
                line = line.strip()
                if not line or '"review"' not in line:
                    continue
                try:
                    item = json.loads(line)
                except ValueError:
                    continue
                if isinstance(item, dict) and item.get('kind') == 'review' and item.get('id'):
                    return True
        except OSError:
            continue
    return False


def auto_reply_maker_review(record, run_root):
    for_run_id = record.get('forRunId')
    if not for_run_id or not _has_review_ask_candidate(for_run_id, run_root):
        return None
    control_url = (Path(__file__).resolve().with_name('control.mjs')).as_uri()
    payload = {
        'runId': for_run_id,
        'repo': record.get('repo'),
        'pr': record.get('pr'),
        'head': record.get('headSha'),
        'reviewRunId': record.get('runId'),
        'verdict': record.get('verdict'),
        'reportConclusion': record.get('reportConclusion'),
        'reportPath': record.get('reportPath'),
        'reviewer': record.get('reviewer'),
    }
    script = (
        f'import {{ readFileSync }} from "node:fs";'
        f'import {{ replyMakerReviewAsks }} from {json.dumps(control_url)};'
        'const payload = JSON.parse(readFileSync(0, "utf8"));'
        'const res = replyMakerReviewAsks(payload);'
        'process.stdout.write(JSON.stringify(res));'
    )
    env = {**os.environ, 'AGENT_FLEET_RUNS_DIR': str(run_root)}
    try:
        proc = subprocess.run(
            ['node', '--input-type=module', '-e', script],
            input=json.dumps(payload, ensure_ascii=False),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        print(f'警告：复核记录已登记，但自动答复 maker review 信号失败：{exc}', file=sys.stderr)
        return None
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()[:300]
        print(f'警告：复核记录已登记，但自动答复 maker review 信号失败：{detail}', file=sys.stderr)
        return None
    try:
        result = json.loads((proc.stdout or '').strip() or 'null')
    except ValueError:
        print('警告：复核记录已登记，但自动答复 maker review 信号返回了无效 JSON。', file=sys.stderr)
        return None
    return result if isinstance(result, dict) else None


def main(args):
    if args.review_action == 'record':
        record_path, record = record_review(
            repo=args.repo,
            pr=args.pr,
            head=args.head,
            report=args.report,
            reviewer=args.reviewer,
            for_name=args.for_name,
            no_maker=args.no_maker,
            maker_executor=args.maker_executor,
        )
        if args.json:
            print(json.dumps(record, ensure_ascii=False, indent=2))
            return
        print(f'已登记复核记录：{record["runId"]}')
        print(f'runId: {record["runId"]}')
        print(f'record: {record_path}')
        print(f'report: {record["reportPath"]}')
        print(f'reportSha256: {record["reportSha256"]}')
        print(f'pr: {record["repo"]}#{record["pr"]} @ {record["prHeadSha"]}')
        print(f'reviewer: {record["reviewer"]}')
        print(f'verdict: {record["verdict"]}')
        if record.get('forTask'):
            source = '（声明，无 fleet 记录）' if record.get('makerSource') == 'declared-subagent' else ''
            print(f'for: {record["forTask"]} (maker: {record["makerExecutor"]}){source}')
        elif record.get('noMakerReason'):
            print(f'noMakerReason: {record["noMakerReason"]}')
        if record.get('autoReply'):
            ar = record['autoReply']
            delivery = '已投递唤醒' if ar.get('delivered') else '已落盘待投递'
            msg_part = f'，messageId: {ar["messageId"]}' if ar.get('messageId') else ''
            print(f'autoReply: 已答复 maker {ar["makerRunId"]} 的 review 信号 {ar["askId"]}（{delivery}{msg_part}）')
        return
    raise ValueError(f'未知 review 子命令：{args.review_action}')
