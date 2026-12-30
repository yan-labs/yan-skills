"""调遣令：全局唯一的临时调度令（dispatch-order.md）的读写、提示检查与额度类失败自动记账。

文件默认 ~/.agent-fleet/dispatch-order.md（AGENT_FLEET_ORDER_FILE 可改），主体是一张表：
执行者 | 状态 | 有效至 | 原因。fleet-go order / new / relaunch 与 run 结束钩子都走这里。
点名通道被设为「停用」时明确报错退出（可用 --override-order 强派原通道），绝不悄悄换其他执行者或模型；
仅在未点名自动选人时按顺位跳过停用通道。排队改道（reroute.py）仅作用于未点名的自动选人单。
Codex 积分开关（order credits on|off|show）也在这里：订阅额度显示满但账户有积分时，让 Codex 单照常开跑。
"""
import argparse
import contextlib
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from codex_quota import parse_instant, read_credits, read_snapshot, write_credits
from routing import is_agy_helium_model

EXECUTORS = ('codex', 'astra', 'openai-api', 'claude-sub', 'claude-api', 'grok', 'grok-api', 'opencode', 'gemini', 'gemini-sub', 'agy-claude', 'gemini-app', 'apily', 'bailian', 'jev', '全局')
ALIASES = {'gpt': 'codex', 'openai': 'openai-api', 'claude': 'claude-sub', 'sub': 'claude-sub', 'subagent': 'claude-sub',
           'agy-third-party': 'agy-claude', 'agy-sonnet': 'agy-claude', 'agy-opus': 'agy-claude',
           'global': '全局'}
STATES = ('优先', '正常', '省着用', '停用')
# fleet-go --to 对应的调遣令执行者。
# gemini 是 agy 订阅通道；apily / bailian 是独立网关通道，独立于 gemini / gemini-sub 停用状态。
TO_EXECUTOR = {'gpt': 'codex', 'openai': 'openai-api', 'claude': 'claude-sub', 'claude-api': 'claude-api', 'grok': 'grok', 'opencode': 'opencode', 'gemini': 'gemini-sub', 'gemini-sub': 'gemini-sub', 'gemini-app': 'gemini-app', 'gemini-api': 'gemini', 'apily': 'apily', 'bailian': 'bailian', 'jev': 'jev'}
CHANNEL_LABELS = {
    'apily': 'Apily 接口',
    'gemini-sub': 'agy 订阅',
    'agy-claude': 'agy 订阅',
    'bailian': '百炼接口',
    'codex': 'Codex',
    'openai-api': 'OpenAI API',
    'claude-sub': 'Claude 订阅',
    'claude-api': 'Claude API',
    'grok': 'Grok',
    'opencode': 'OpenCode 自建 DeepSeek',
    'gemini-app': 'Gemini 桌面版',
    'gemini': 'Gemini API',
    'jev': 'JEV',
}
NO_LIMIT = '用户另说'
HEADER = ('执行者', '状态', '有效至', '原因')
# 解析出的重置时间距现在不足这么久，视为瞬时限流，不记账。
MIN_RESET_SECONDS = 600


def is_agy_claude_model(model):
    value = str(model or '').strip()
    return bool(re.match(r'^(?:agy:(?:claude-|gpt-)|agy-(?:sonnet|opus)$|claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$)', value, re.I))


# 额度类失败策略表：fleet run 的 route（模型路由名）归到调遣令执行者。
# 是否属于额度失败由源头 runner 写入的结构化 failureSignal（code == 'quota'）唯一决定；
# order.py 不再对自由文本/stdout/日志做正则猜测，只在确认 code == 'quota' 后按此表确定重置时间。
# reset：重置时间的取法，依次尝试；'est:' 开头是估计（reason 里会标「估计」），'none' 表示没有自动重置，写「用户另说」。
ROUTE_EXECUTOR = [(r'^gpt-', 'codex'), (r'^openai-', 'openai-api'), (r'^agy:(?:claude-|gpt-)|^agy-(?:sonnet|opus)$|^claude-(?:sonnet|opus)-\d+(?:-\d+)*-(?:low|medium|high)$', 'agy-claude'),
                  (r'^claude-sub:', 'claude-sub'), (r'^claude-', 'claude-api'), (r'^grok', 'grok'), (r'^opencode(?:$|:)', 'opencode'),
                  (r'^agy', 'gemini-sub'), (r'^apily-', 'apily'), (r'^bailian-', 'bailian'), (r'^gemini-app(?:$|:)', 'gemini-app'), (r'gemini', 'gemini'), (r'^jev', 'jev')]
QUOTA_RULES = {
    'codex': {'reset': ['codex_quota', 'fields', 'try_again', 'est:24h'], 'label': 'Codex 用量上限'},
    'openai-api': {'reset': ['fields', 'try_again', 'none'], 'label': 'OpenAI API 额度'},
    'claude-api': {'reset': ['fields', 'try_again', 'est:month'], 'label': 'Claude API 月度额度'},
    'grok': {'reset': ['fields', 'try_again', 'est:week'], 'label': 'Grok Build 额度'},
    'grok-api': {'reset': ['fields', 'est:hour'], 'label': 'Grok 网关预算'},
    'gemini-sub': {'reset': ['fields', 'try_again', 'est:5h'], 'label': 'agy Gemini 额度'},
    'agy-claude': {'reset': ['fields', 'try_again', 'est:week'], 'label': 'agy 第三方（Claude/GPT）额度'},
    'gemini': {'reset': ['fields', 'est:hour'], 'label': 'Gemini API 预算'},
    'apily': {'reset': ['fields', 'est:hour'], 'label': 'Apily 网关预算'},
    'bailian': {'reset': ['fields', 'est:hour'], 'label': '百炼渠道额度'},
}
ESTIMATES = {'5h': '按 5 小时估计', '24h': '按 24 小时估计', 'week': '按周重置估计（7 天）', 'month': '按每月 1 日 00:00 UTC 重置估计',
             'hour': '按网关下一整点（UTC）估计'}


class OrderError(ValueError):
    pass


def order_path():
    override = os.environ.get('AGENT_FLEET_ORDER_FILE')
    if override:
        return Path(override).expanduser()
    current = Path.home() / '.agent-fleet/dispatch-order.md'
    legacy = Path.home() / '.agents/dispatch-order.md'
    return legacy if not current.exists() and legacy.exists() else current


def now_local():
    return datetime.datetime.now().astimezone()


def normalize_executor(value):
    value = ALIASES.get(value, value)
    if value not in EXECUTORS:
        raise OrderError('未知执行者：' + value + '。可用：' + '、'.join(EXECUTORS))
    return value


def parse_until(raw, now=None):
    """None = 无期限（用户另说）；纯日期取当天结束；无时区按本机时区；+6h / +3d 相对现在。"""
    now = now or now_local()
    text = (raw or '').strip()
    if text in ('', NO_LIMIT, '-', '—', '无'):
        return None
    rel = re.fullmatch(r'\+(\d+)([mhdw])', text)
    if rel:
        unit = {'m': 'minutes', 'h': 'hours', 'd': 'days', 'w': 'weeks'}[rel[2]]
        return now + datetime.timedelta(**{unit: int(rel[1])})
    try:
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', text):
            value = datetime.datetime.combine(datetime.date.fromisoformat(text), datetime.time(23, 59, 59))
        else:
            value = datetime.datetime.fromisoformat(re.sub(r'^(\d{4}-\d{2}-\d{2}) ', r'\1T', text).replace('Z', '+00:00'))
    except ValueError:
        raise OrderError('有效至无法解析：' + text + '。写 ISO 时间（2026-11-17T08:00+08:00）、日期、+6h / +3d 或「' + NO_LIMIT + '」。')
    return value if value.tzinfo else value.astimezone()


def format_until(value):
    return NO_LIMIT if value is None else value.astimezone().isoformat(timespec='minutes')


def escape_cell(text):
    return re.sub(r'\s+', ' ', str(text)).replace('|', '\\|').strip()


def split_row(line):
    body = line.strip()
    if not (body.startswith('|') and body.endswith('|')):
        return None
    cells = [c.replace('\\|', '|').strip() for c in re.split(r'(?<!\\)\|', body[1:-1])]
    return cells if len(cells) == 4 else None


class Order:
    def __init__(self, executor, state, until_raw, reason, now=None):
        self.executor, self.state, self.until_raw, self.reason = executor, state, until_raw, reason
        try:
            self.until, self.bad_until = parse_until(until_raw, now), False
        except OrderError:
            self.until, self.bad_until = None, True  # 解析不了就当无期限，令继续生效

    def active(self, now):
        return self.until is None or self.until > now

    def effective_state(self, now):
        return self.state if self.active(now) else '正常'

    @property
    def is_auto(self):
        return self.reason.startswith('自动：')

    def line(self):
        return '| ' + ' | '.join([self.executor, self.state, self.until_raw or NO_LIMIT, escape_cell(self.reason)]) + ' |'


def load(path=None, now=None):
    """返回 (orders, 无法解析的行数)；文件不存在抛 FileNotFoundError。"""
    path = path or order_path()
    orders, bad = {}, 0
    for line in path.read_text().splitlines():
        cells = split_row(line)
        if cells is None:
            if line.strip().startswith('|') and not re.fullmatch(r'[\s|:-]+', line.strip()):
                bad += 1
            continue
        if cells[0] == HEADER[0] or re.fullmatch(r'[\s:-]*', ''.join(cells[:2])):
            continue
        if cells[0] not in EXECUTORS or cells[1] not in STATES:
            bad += 1
            continue
        orders[cells[0]] = Order(cells[0], cells[1], cells[2], cells[3], now)
    if not orders:
        raise OrderError('调遣令表里没有可解析的行')
    return orders, bad


def show_text(path=None, now=None, compact=False):
    path = path or order_path()
    now = now or now_local()
    try:
        orders, bad = load(path, now)
    except FileNotFoundError:
        return f'调遣令文件不存在：{path}（当前没有任何令，按 skill 里的常规路由与顺位办）。'
    live = [o for o in orders.values() if o.active(now)]
    expired = [o for o in orders.values() if not o.active(now)]
    credits = read_credits(now)
    if compact:
        lines = [f'调遣令({path}；现 {now.isoformat(timespec="minutes")})：']
        for state in ('停用', '省着用', '优先'):
            for o in live:
                if o.state == state:
                    until = f' 有效至 {o.until_raw}' if o.until_raw and o.until_raw != NO_LIMIT else ''
                    reason = f'：{o.reason}' if o.reason else ''
                    lines.append(f'- {state} {o.executor}{until}{reason}')
        if credits:
            until_val = credits.get('until') or ''
            until = f' 有效至 {until_val}' if until_val and until_val != NO_LIMIT else ''
            reason = f'：{credits.get("reason")}' if credits.get('reason') else ''
            lines.append(f'- Codex积分:开{until}{reason}')
        for o in live:
            if o.state == '正常' and o.reason:
                until = f' 有效至 {o.until_raw}' if o.until_raw and o.until_raw != NO_LIMIT else ''
                lines.append(f'- 正常 {o.executor}{until}：{o.reason}')
        if len(lines) == 1:
            return lines[0] + '全部正常'
        return '\n'.join(lines)
    out = [f'调遣令（{path}；现在 {now.isoformat(timespec="minutes")}）。下列生效的令优先于所有路由与顺位：']
    for state in ('停用', '省着用', '优先'):
        for o in live:
            if o.state == state:
                out.append(f'- {state} {o.executor}（有效至 {o.until_raw or NO_LIMIT}）：{o.reason}')
    if credits:
        out.append(f'- Codex 积分开关：开（有效至 {credits.get("until") or NO_LIMIT}）：订阅额度显示满也照常派 Codex；{credits.get("reason") or "无原因"}')
    plain = [o.executor for o in live if o.state == '正常' and not o.reason]
    if plain:
        out.append('- 正常：' + '、'.join(plain))
    for o in live:
        if o.state == '正常' and o.reason:
            out.append(f'- 正常 {o.executor}：{o.reason}')
    first = [o.executor for o in live if o.state == '优先']
    out.append('当前优先：' + ('、'.join(first) if first else '无'))
    for o in expired:
        note = '已到重置时间，已恢复，可清理' if o.state == '停用' else '已到期失效，可清理'
        out.append(f'- 过期忽略 {o.executor} {o.state}（有效至 {o.until_raw}）：{note}（fleet-go order clear {o.executor}）；原因：{o.reason}')
    if bad:
        out.append(f'提示：表里有 {bad} 行无法解析，已跳过。')
    out.append('改令：fleet-go order set <执行者> <优先|正常|省着用|停用> [--until <ISO|+6h|+3d|' + NO_LIMIT + '>] [--reason "一句结论"]；恢复：fleet-go order clear <执行者>')
    return '\n'.join(out)


def channel_label(channel):
    return CHANNEL_LABELS.get(channel, channel or '未知')


def channel_of(to, model=None):
    """把 fleet-go 的 (--to, --model) 归到调遣令的实际通道名。"""
    text = str(model or '').strip()
    if text.startswith('apily-'):
        return 'apily'
    if text.startswith('bailian-'):
        return 'bailian'
    if to == 'gemini' and is_agy_claude_model(text):
        return 'agy-claude'
    if to == 'gemini' and (text == 'agy' or text.startswith('agy:') or is_agy_helium_model(text)
                           or text in ('agy-neon', 'agy-carbon', 'agy-helium')):
        return 'gemini-sub'
    if to == 'claude':
        return 'claude-sub'
    return TO_EXECUTOR.get(to)


def gate(to, override=None, now=None, warn=lambda m: print(m, file=sys.stderr), model=None):
    """调遣令闸门：点名通道或全局设为「停用」时明确报错退出（绝不悄悄改派）；
    传入 --override-order 时保留原通道并写偏差记录；「省着用」仅提示不拦截。"""
    now = now or now_local()
    executor = channel_of(to, model)
    try:
        orders, _ = load(order_path(), now)
    except FileNotFoundError:
        warn(f'警告：调遣令文件不存在（{order_path()}），未检查调遣令，照常派单。')
        return None
    except (OSError, OrderError, UnicodeDecodeError) as error:
        warn(f'警告：调遣令读取失败（{error}），未检查调遣令，照常派单。')
        return None
    hit = [o for o in (orders.get(executor), orders.get('全局')) if o and o.active(now)]
    deviation = None
    for o in hit:
        if to == 'gemini-app' and o.state == '停用':
            raise OrderError(f'调遣令停用 {o.executor}，未向 Gemini 桌面版投递。')
        if o.state == '省着用':
            warn(f'提示：调遣令把 {o.executor} 设为「省着用」（有效至 {o.until_raw or NO_LIMIT}）：{o.reason}。')
        elif o.state == '停用':
            if not override:
                reason_tail = f'：{o.reason}' if o.reason else ''
                raise OrderError(
                    f'调遣令把 {o.executor} 设为「停用」（有效至 {o.until_raw or NO_LIMIT}）{reason_tail}。'
                    f'点名通道已停用，未改派；如确需强派原通道请加 --override-order "<理由>"。'
                )
            warn(f'提示：调遣令把 {o.executor} 设为「停用」（有效至 {o.until_raw or NO_LIMIT}）：{o.reason}；已按 --override-order 强派原通道（理由：{override}）。')
            deviation = f'调遣令偏差：强派停用通道 {o.executor}（理由：{override}）'
    return deviation


@contextlib.contextmanager
def locked():
    """多个 run 同时因额度失败时串行改文件。"""
    with open(Path(tempfile.gettempdir()) / 'fleet-dispatch-order.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def git(top, *args, timeout=30):
    return subprocess.run(['git', '-C', str(top), *args], capture_output=True, text=True, timeout=timeout)


def git_ok(top, *args, timeout=5):
    try:
        return git(top, *args, timeout=timeout).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def repository(target):
    try:
        result = git(target.parent, 'rev-parse', '--show-toplevel', timeout=2)
    except (OSError, subprocess.SubprocessError):
        return None
    return Path(result.stdout.strip()) if result.returncode == 0 else None


def pull_for_show(path):
    target = path.resolve()
    if path.absolute() != target and target.is_file():
        # Bound the entire Git operation, including repository and upstream discovery.
        if not git_ok(target.parent, 'pull', '--ff-only', '--no-autostash', timeout=10):
            print('警告：调遣令拉取失败，当前显示本地版本。', file=sys.stderr)


def commit_order(top, target, message):
    if git_ok(top, 'ls-files', '--error-unmatch', '--', str(target)) and git_ok(top, 'diff', '--quiet', 'HEAD', '--', str(target)):
        return True
    if not git_ok(top, 'add', '--', str(target)):
        return False
    return git_ok(top, 'commit', '-m', message, '--', str(target))


def order_commits_only(top, path, upstream, head):
    pending = upstream + '..' + head
    subjects = git(top, 'log', '--format=%s', pending)
    paths = git(top, 'log', '--format=', '--name-only', pending, '--', '.', ':!' + path)
    return (not subjects.returncode and bool(subjects.stdout.strip())
            and all(line.startswith('chore(order): ') for line in subjects.stdout.splitlines())
            and not paths.returncode and not paths.stdout.strip())


def push_orders(top, target):
    """仅推送已核对的提交到当前跟踪分支，避免夹带其他本地提交。"""
    try:
        branch = git(top, 'symbolic-ref', '-q', 'HEAD').stdout.strip()
        if not branch:
            return False
        dest = git(top, 'for-each-ref', '--format=%(upstream:remotename) %(upstream:remoteref)', branch)
        remote, ref = dest.stdout.strip().split()
        if dest.returncode or remote in ('.', '') or not ref.startswith('refs/heads/'):
            return False
        head, upstream = git(top, 'rev-parse', 'HEAD', '@{upstream}').stdout.splitlines()
        if head == upstream:
            return True
        path = target.relative_to(top).as_posix()
        if not (git_ok(top, 'merge-base', '--is-ancestor', upstream, head)
                and order_commits_only(top, path, upstream, head)
                and git_ok(top, 'diff', '--quiet', upstream, head, '--', '.', ':!' + path)):
            return False
        return git_ok(top, 'push', '--no-follow-tags', '--', remote, head + ':' + ref, timeout=5)
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def reconcile_orders(top, target, warn=lambda m: print(m, file=sys.stderr)):
    """只合并本机调遣令提交。隔离冲突，主工作区只做快进。"""
    def read(*args):
        return subprocess.run(['git', '-C', str(top), *args], text=True,
                              capture_output=True, timeout=5, check=True).stdout.strip()

    path = target.relative_to(top).as_posix()
    head, upstream = read('rev-parse', 'HEAD', '@{upstream}').splitlines()
    base = read('merge-base', head, upstream)
    if base in (head, upstream):
        return git_ok(top, 'merge', '--ff-only', upstream)
    if read('status', '--porcelain', '-uno') or not read('symbolic-ref', '-q', 'HEAD'):
        return False
    if not order_commits_only(top, path, upstream, head):
        return False

    def table(ref):
        text = git(top, 'show', ref + ':' + path)
        if text.returncode or not text.stdout.endswith('\n'):
            raise OrderError('调遣令文件不完整')
        lines = text.stdout.splitlines()
        rows = {}
        other = []
        for line in lines:
            o = load_one(line)
            if not o:
                if line.lstrip().startswith('|') and not re.fullmatch(r'[ |:-]+', line) and not re.match(r'^\s*\|\s*执行者\s*\|', line):
                    raise OrderError('调遣令有无法解析的行')
                other.append(line)
            elif o.executor in rows or o.bad_until:
                raise OrderError('调遣令有重复行或无效期限')
            else:
                rows[o.executor] = line
        if not rows:
            raise OrderError('无有效调遣令')
        return lines, rows, other

    _, original, notes = table(base)
    _, local, local_notes = table(head)
    contents, remote, _ = table(upstream)
    if notes != local_notes or not original.keys() <= local.keys():
        return False

    def modified(ref, key):
        stamp = read('log', '-1', '--format=%at', '-G', r'^\| *' + re.escape(key) + r' *\|',
                     base + '..' + ref, '--', path)
        return int(stamp) if stamp else None

    replaced = []
    for key, line in local.items():
        old, peer = original.get(key), remote.get(key)
        if line in (old, peer):
            continue
        theirs = modified(upstream, key)
        if peer != old or theirs is not None:
            if peer is None:
                return False
            a, b = load_one(line), load_one(peer)
            if a.is_auto and b.state == '停用' and not b.is_auto:
                take_local = False
            elif b.is_auto and a.state == '停用' and not a.is_auto:
                take_local = True
            else:
                ours = modified(head, key)
                if ours is None or theirs is None or ours == theirs:
                    return False
                take_local = ours > theirs
            # 仅记录受控字段和可追查原行的提交，原因和期限可能含敏感文本。
            side, ref, lost, kept = ('远端', upstream, b, a) if take_local else ('本地', head, a, b)
            replaced.append(f'{key}：替代{side} {ref[:12]} 的「{lost.state}」，保留「{kept.state}」')
            if not take_local:
                continue
        if peer is None:
            contents.insert(1 + max(i for i, row in enumerate(contents) if load_one(row)), line)
        else:
            contents[contents.index(peer)] = line

    with tempfile.TemporaryDirectory(prefix='fleet-order-') as folder:
        work = Path(folder) / 'merge'
        read('worktree', 'add', '--detach', str(work), head)
        try:
            merge = git(work, 'merge', '--no-ff', '--no-commit', upstream)
            if merge.returncode and git(work, 'diff', '--name-only', '--diff-filter=U').stdout.splitlines() != [path]:
                return False
            if not git_ok(work, 'rev-parse', '--verify', 'MERGE_HEAD'):
                return False
            if (work / path).is_symlink() or not (work / path).resolve().is_relative_to(work.resolve()):
                return False
            (work / path).write_text('\n'.join(contents) + '\n')
            if (not git_ok(work, 'add', '--', path)
                    or not git_ok(work, 'diff', '--cached', '--quiet', upstream, '--', '.', ':!' + path)):
                return False
            body = ['-m', '\n'.join(replaced)] if replaced else []
            if not git_ok(work, 'commit', '-m', 'chore(order): 合并两端调遣令', *body):
                return False
            merged = git(work, 'rev-parse', 'HEAD').stdout.strip()
            if (read('rev-parse', 'HEAD') != head or read('status', '--porcelain', '-uno')
                    or not git_ok(top, 'merge', '--ff-only', merged)):
                return False
            for detail in replaced:
                warn('调遣令冲突：' + detail)
            return True
        finally:
            git_ok(top, 'worktree', 'remove', '--force', str(work))


def sync_orders(top, target, warn=lambda m: print(m, file=sys.stderr)):
    try:
        if not git_ok(top, 'fetch', timeout=5):
            return False
        return git_ok(top, 'merge', '--ff-only', '--no-autostash', '@{upstream}') or reconcile_orders(top, target, warn)
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def write_order(executor, build, message, warn=lambda m: print(m, file=sys.stderr)):
    """改/加一行，其余内容原样保留。build(旧令或 None) 返回要写的 Order，返回 None 表示放弃。"""
    with locked():
        path = order_path()
        target = Path(os.path.realpath(path))
        if not target.exists():
            raise OrderError('调遣令文件不存在：' + str(path))
        top = repository(target)
        remote = top and (git_ok(top, 'rev-parse', '--verify', '@{upstream}')
                          or git_ok(top, 'remote', 'get-url', 'origin'))
        sync = remote and path.absolute() != target
        pending = False
        if sync:
            state = git(top, 'rev-parse', '--absolute-git-dir')
            markers = ('rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START')
            if (state.returncode or not git_ok(top, 'symbolic-ref', '-q', 'HEAD')
                    or any((Path(state.stdout.strip()) / marker).exists() for marker in markers)):
                raise OrderError('调遣令仓库不在正常分支上或有未完成的 Git 操作，未写入。')
            # 上次写文件成功、提交失败会留下已暂存或未暂存的调遣令。先带上它提交，再拉取。
            status = git(top, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=no')
            path_in_repo = target.relative_to(top).as_posix()
            only_order = status.stdout[:2] in (' M', 'M ', 'MM') and status.stdout[2:] == f' {path_in_repo}\0'
            if status.returncode or (status.stdout and not only_order):
                raise OrderError('配置仓有其他未提交改动或冲突，未写入，未同步。')
            pending = bool(status.stdout)
        pulled = not sync or (not pending and sync_orders(top, target, warn))
        lines = target.read_text().splitlines()
        row = next((i for i, line in enumerate(lines) if (c := split_row(line)) and c[0] == executor), None)
        order = build(load_one(lines[row]) if row is not None else None)
        if order is not None:
            if row is not None:
                lines[row] = order.line()
            else:
                last = max((i for i, line in enumerate(lines) if split_row(line)), default=len(lines) - 1)
                lines.insert(last + 1, order.line())
            # 同目录原子替换，不占用或覆盖遗留的同名 .tmp 文件。
            fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=target.name + '.', suffix='.tmp')
            try:
                with os.fdopen(fd, 'w') as stream:
                    stream.write('\n'.join(lines) + '\n')
                    os.fchmod(fd, target.stat().st_mode & 0o777)
                os.replace(tmp, target)
            finally:
                Path(tmp).unlink(missing_ok=True)
        elif not sync:
            return None
        else:
            message = 'chore(order): 补交上次未提交的调遣令'
        if top:
            committed = order is None and not pending
            if not committed:
                committed = commit_order(top, target, message) or commit_order(top, target, message)
            if committed and pending:
                pulled = sync_orders(top, target, warn)
            pushed = committed and (not remote or (pulled and push_orders(top, target)))
            # 只为推送竞争重试。拉取已失败时保留本地提交，避免离线时反复占用全局锁。
            if committed and sync and pulled and not pushed:
                pushed = sync_orders(top, target, warn) and push_orders(top, target)
            if not pushed:
                warn('警告：调遣令已在本地生效，未同步。请检查调遣令仓库的 git status 和上游分支。')
        return order


def load_one(line):
    cells = split_row(line)
    return Order(*cells) if cells and cells[0] in EXECUTORS and cells[1] in STATES else None


def set_order(executor, state, until=None, reason='', now=None):
    executor = normalize_executor(executor)
    if state not in STATES:
        raise OrderError('未知状态：' + state + '。可用：' + '、'.join(STATES))
    now = now or now_local()
    until_raw = format_until(parse_until(until, now)) if until else NO_LIMIT
    order = Order(executor, state, until_raw, reason, now)
    write_order(executor, lambda old: order, f'chore(order): {executor} {state}' + ('' if until_raw == NO_LIMIT else f' 至 {until_raw}'))
    return order


def clear_order(executor, now=None):
    executor = normalize_executor(executor)
    now = now or now_local()
    order = Order(executor, '正常', NO_LIMIT, '', now)
    write_order(executor, lambda old: order, f'chore(order): {executor} 恢复正常')
    return order


# ---- 额度类失败自动记账 ----

def executor_of_route(route):
    if is_agy_helium_model(route):
        return 'gemini-sub'
    return next((ex for pattern, ex in ROUTE_EXECUTOR if re.search(pattern, str(route or ''), re.I)), None)


def scrub(text):
    text = re.sub(r'(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', 'Bearer [REDACTED]', text)
    text = re.sub(r'(?i)\b((?:api[_-]?key|token|secret|password|authorization)["\']?\s*[:=]\s*["\']?)[^\s"\',;}]+', r'\1[REDACTED]', text)
    text = re.sub(r'\bsk-[A-Za-z0-9_-]{8,}', 'sk-[REDACTED]', text)
    return re.sub(r'(?<![\w/+.-])[A-Za-z0-9_+/-]{32,}={0,2}(?![\w/+.=-])', '[REDACTED]', text)


def epoch_to_dt(number):
    return datetime.datetime.fromtimestamp(number / 1000 if number > 1e12 else number).astimezone()


def parse_fields(text, now):
    """从错误/响应文本里找 resetsAt、reset_at、Retry-After 等字段，取最晚的未来时间。"""
    found = []
    for key, value in re.findall(r'(?i)["\']?(resets?[_-]?at|reset[_-]?time|resets?[_-]?in[_-]?seconds|retry[_-]?after(?:[_-]?ms)?)["\']?\s*[:=]\s*["\']?([0-9][0-9T:.+\-]*Z?)', text):
        k = key.lower().replace('-', '').replace('_', '')
        try:
            if re.fullmatch(r'\d+(?:\.\d+)?', value):
                number = float(value)
                if k.startswith('retryafter'):
                    found.append(now + datetime.timedelta(milliseconds=number if k.endswith('ms') else number * 1000))
                elif k.endswith('seconds'):
                    found.append(now + datetime.timedelta(seconds=number))
                elif number > 1e9:
                    found.append(epoch_to_dt(number))
            else:
                found.append(parse_until(value.strip(), now))
        except (OrderError, ValueError, OverflowError, OSError):
            pass
    return max((d for d in found if d and d > now), default=None)


def parse_try_again(text, now):
    m = re.search(r'(?i)(?:try again|resets?)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\b|(?=\d))[ ,and]*)+)', text)
    if not m:
        return None
    seconds = 0
    for number, unit in re.findall(r'(?i)(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\b|(?=\d))', m[1]):
        seconds += int(number) * {'d': 86400, 'h': 3600, 'm': 60, 's': 1}[unit[0].lower()]
    return now + datetime.timedelta(seconds=seconds) if seconds > 0 else None


def estimate(kind, now):
    if kind == '5h': return now + datetime.timedelta(hours=5)
    utc = now.astimezone(datetime.timezone.utc)
    if kind == '24h':
        return now + datetime.timedelta(hours=24)
    if kind == 'week':
        return now + datetime.timedelta(days=7)
    if kind == 'month':
        year, month = (utc.year + 1, 1) if utc.month == 12 else (utc.year, utc.month + 1)
        return datetime.datetime(year, month, 1, tzinfo=datetime.timezone.utc)
    return (utc.replace(minute=0, second=0, microsecond=0) + datetime.timedelta(hours=1))


def parse_signal_reset(signal, now):
    """从结构化 failureSignal 的 resetAt / retryAfterSec 字段读取重置时间。"""
    if not isinstance(signal, dict):
        return None, ''
    reset_at = signal.get('resetAt')
    if reset_at is not None and reset_at != '':
        try:
            if isinstance(reset_at, (int, float)) and not isinstance(reset_at, bool):
                dt = epoch_to_dt(float(reset_at))
            elif re.fullmatch(r'\d+(?:\.\d+)?', str(reset_at).strip()):
                dt = epoch_to_dt(float(str(reset_at).strip()))
            else:
                dt = parse_until(str(reset_at).strip(), now)
            if dt and dt > now:
                return dt, '结构化失败信号 resetAt'
        except (OrderError, ValueError, OverflowError, OSError):
            pass
    retry_after = signal.get('retryAfterSec')
    if isinstance(retry_after, (int, float)) and not isinstance(retry_after, bool) and retry_after >= 0:
        return now + datetime.timedelta(seconds=float(retry_after)), '结构化失败信号 retryAfterSec'
    return None, ''


def detect_quota(route, failure_signal=None, codex_quota=None, now=None):
    """只认源头结构化 failureSignal（code == 'quota' 或 'channel-unavailable'），不扫自由文本/stdout/日志。
    命中返回 {executor,until,estimated,basis,summary}，否则 None。瞬时限流（重置不足 10 分钟）也返回 None。"""
    code = failure_signal.get('code') if isinstance(failure_signal, dict) else None
    if code not in ('quota', 'channel-unavailable'):
        return None
    # A Terra or Sol model failure does not prove account-wide unavailability.
    if re.fullmatch(r'gpt-[\d.]+-(?:terra|sol)', route or '') and failure_signal.get('codexAvailability'):
        return None
    now = now or now_local()
    raw = re.sub(r'\s+', ' ', str(failure_signal.get('raw') or '')).strip()
    executor = executor_of_route(route)
    # agy 两个额度池分开：Third-party quota reached（Claude/GPT 池）只停用 agy-claude，不动 gemini-sub。
    if executor == 'gemini-sub' and re.search(r'third[- ]party\s+quota', raw, re.I):
        executor = 'agy-claude'
    rule = QUOTA_RULES.get(executor)
    if not rule:
        return None
    label = f'{executor} 通道不可用' if code == 'channel-unavailable' else rule['label']
    until, estimated, basis = None, False, ''
    sig_until, sig_basis = parse_signal_reset(failure_signal, now)
    if sig_until:
        until, estimated, basis = sig_until, False, sig_basis
    else:
        for strategy in rule['reset']:
            until, estimated, basis = None, False, ''
            if strategy == 'codex_quota' and codex_quota and (codex_quota.get('resetsAt') or 0) > 0:
                until, basis = epoch_to_dt(float(codex_quota['resetsAt'])), 'Codex 用量记录 resetsAt'
            elif strategy == 'fields':
                until, basis = parse_fields(raw, now), '错误信息里的重置字段'
            elif strategy == 'try_again':
                until, basis = parse_try_again(raw, now), '错误信息里的 try again 提示'
            elif strategy.startswith('est:'):
                until, estimated, basis = estimate(strategy[4:], now), True, ESTIMATES[strategy[4:]]
            elif strategy == 'none':
                basis = '没有自动重置，充值后手动 clear'
            else:
                continue
            if strategy == 'none' or until:
                break
        else:
            return None
    if until and not estimated and (until - now).total_seconds() < MIN_RESET_SECONDS:
        return None
    summary = scrub(raw)[:120].strip() or label
    return {'executor': executor, 'until': until, 'estimated': estimated, 'basis': basis, 'summary': summary, 'label': label}


def auto_record(info, now=None, warn=lambda m: print(m, file=sys.stderr)):
    """run 失败结束时调用：只读结构化 failureSignal（code == 'quota'）写「停用 + 重置时间」。人工写的有效令不覆盖停用；返回一行结果说明。"""
    now = now or now_local()
    hit = detect_quota(info.get('route'), info.get('failureSignal'), info.get('codexQuota'), now)
    if not hit:
        return '不是额度类失败，未记账。'
    finished = info.get('finishedAt')
    try:
        at = datetime.datetime.fromisoformat(str(finished).replace('Z', '+00:00')).astimezone() if finished else now
    except ValueError:
        at = now
    stamp = at.strftime('%Y-%m-%d %H:%M')
    reason = f'自动：{info.get("name") or info.get("runId")} {stamp} 报 {hit["summary"]}'
    reason += f'（{hit["label"]}；重置时间估计：{hit["basis"]}）' if hit['estimated'] else f'（{hit["label"]}；重置时间取自{hit["basis"]}）'
    until = hit['until']
    executor = hit['executor']

    def build(old):
        text = reason
        if old is not None and old.active(now):
            if not old.is_auto:
                if old.state == '停用':
                    return None  # 人工停用令不动
                text += f'；原令：{old.state}（{old.reason[:60]}），重置后请重新确认'
            elif stamp in old.reason and (info.get('name') or '') in old.reason:
                return None  # 同一个 run 已记过
            elif old.until is None or until is None:
                if not (old.until is not None and until is None):
                    return None
            elif not (until > old.until or ('估计' in old.reason and not hit['estimated'])):
                return None
        return Order(executor, '停用', format_until(until), text, now)

    written = write_order(executor, build, f'chore(order): 自动停用 {executor}' + (f' 至 {format_until(until)}' if until else ''),
                          warn=warn)
    result = f'已记入调遣令：{executor} 停用，有效至 {written.until_raw}' if written else '调遣令已有更强或人工的令，未改。'
    # 积分开着仍报额度失败，说明积分也用完了：关掉开关，别让后面的 Codex 单继续撞墙。开关打开之前就结束的失败不算。
    credits = read_credits(now) if executor == 'codex' else None
    if credits:
        opened = parse_instant(credits.get('setAt'))
        if not (opened and at < opened):
            write_credits(False, None, f'自动关闭：积分开着仍报额度失败（{info.get("name") or info.get("runId")} {stamp}）', now)
            result += '；Codex 积分开关已自动关闭'
    return result


def apily_neon_fallback_reason(orders, now):
    """兼容旧调用签名；现行规则默认优先 Apily Neon，无需等待 agy 停用。"""
    for channel in ('apily', '全局'):
        blocked = orders.get(channel)
        if blocked and blocked.effective_state(now) == '停用':
            return None
    return '默认优先 Apily 接口（apily-neon）'


def default_gemini_route(now=None):
    """未点名模型时的 Gemini 默认路由：优先 apily-neon --xhigh（Apily 接口），
    仅当 apily 在调遣令中处于有效停用时才落到 agy（agy 订阅），并写明原因。"""
    now = now or now_local()
    try:
        orders, _ = load(order_path(), now)
    except (OSError, OrderError, UnicodeDecodeError):
        orders = {}
    global_order = orders.get('全局')
    if global_order and global_order.effective_state(now) == '停用':
        reason_tail = f'：{global_order.reason}' if global_order.reason else ''
        why = f'调遣令把 全局 设为「停用」（有效至 {global_order.until_raw or NO_LIMIT}）{reason_tail}'
        return {'route': None, 'model': None, 'effort': None, 'reason': why, 'unavailable': why, 'fallback': False}
    apily = orders.get('apily')
    apily_stopped = bool(apily and apily.effective_state(now) == '停用')
    if not apily_stopped:
        return {
            'route': 'apily-neon',
            'model': 'apily-neon',
            'effort': 'xhigh',
            'reason': None,
            'fallback': False,
            'channel': 'apily',
            'channelLabel': 'Apily 接口',
        }
    apily_reason = f'调遣令停用 apily（有效至 {apily.until_raw or NO_LIMIT}）'
    sub = orders.get('gemini-sub')
    if sub and sub.effective_state(now) == '停用':
        both = f'{apily_reason}；调遣令停用 gemini-sub（有效至 {sub.until_raw or NO_LIMIT}）'
        return {'route': None, 'model': None, 'effort': None, 'reason': both, 'unavailable': both, 'fallback': False}
    return {
        'route': 'agy',
        'model': None,
        'effort': 'high',
        'reason': apily_reason,
        'fallback': True,
        'fallbackFrom': 'apily-neon',
        'channel': 'gemini-sub',
        'channelLabel': 'agy 订阅',
    }


def triage_agy_unavailable(now=None):
    """Use the Gemini subscription for automatic triage or wait for it."""
    now = now or now_local()
    try:
        orders, _ = load(order_path(), now)
    except (OSError, OrderError, UnicodeDecodeError):
        return '无法核对 Gemini 调遣令'
    for channel in ('gemini-sub', '全局'):
        entry = orders.get(channel)
        if entry and entry.effective_state(now) == '停用':
            return f'调遣令停用 {channel}'
    explicit = os.environ.get('FLEET_AGY_BIN')
    home = Path.home()
    choices = (explicit,) if explicit else ('agy', home / '.local/bin/agy', home / '.gemini/antigravity-cli/bin/agy')
    if not any(shutil.which(path) for path in choices):
        return 'Mini 上的 agy 命令不可用'
    return None


def prefer_agy_neon(model):
    """保留兼容符号：点名模型绝不悄悄改写，原样返回。"""
    return model


# ---- Codex 积分开关 ----

def credits_command(action, until=None, reason='', now=None):
    now = now or now_local()
    if action == 'show':
        data = read_credits(now)
        return (f'Codex 积分开关：开，有效至 {data.get("until") or NO_LIMIT}；{data.get("reason") or "无原因"}' if data
                else 'Codex 积分开关：关（Codex 单按额度快照与调遣令排队、改道）。')
    if action == 'off':
        write_credits(False, None, reason or '手动关闭', now)
        return 'Codex 积分开关已关闭。'
    if until:
        end = parse_until(until, now)
    else:
        runs = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
        snapshot = (read_snapshot(runs / 'codex-quota.json')[0] or {})
        reset = float(snapshot.get('resetsAt') or 0)
        end = epoch_to_dt(reset) if reset * 1000 > now.timestamp() * 1000 else now + datetime.timedelta(days=7)
    if end is not None and end <= now:
        raise OrderError('有效至已经过了：' + format_until(end))
    write_credits(True, format_until(end) if end else None, reason, now)
    note = ''
    try:  # 额度失败自动写下的 Codex 停用令已被积分取代，人工停用令不动
        old = load(order_path(), now)[0].get('codex')
        if old and old.active(now) and old.state == '停用' and old.is_auto:
            clear_order('codex', now)
            note = '；已清除自动写下的 Codex 停用令'
    except (OSError, OrderError, UnicodeDecodeError):
        pass
    return f'Codex 积分开关已打开，有效至 {format_until(end)}{note}。到期或积分用完（再报额度失败）自动关闭。'


# ---- 命令行 ----

def add_parser(sub):
    p = sub.add_parser('order', help='调遣令：show / set / clear / auto')
    ops = p.add_subparsers(dest='order_action', required=True)
    ops.add_parser('show')
    ops.add_parser('default-gemini', help='输出 agy/apily-neon 自动路由 JSON')
    ops.add_parser('triage-gemini', help='检查告警自动分诊能否使用 agy 订阅')
    s = ops.add_parser('set')
    s.add_argument('executor')
    s.add_argument('state', choices=STATES)
    s.add_argument('--until', help='ISO 时间、日期、+6h / +3d，或「' + NO_LIMIT + '」（默认）')
    s.add_argument('--reason', default='', help='一句结论')
    c = ops.add_parser('clear')
    c.add_argument('executor')
    ops.add_parser('auto', help='stdin 读 {runId,name,route,failureSignal,finishedAt,codexQuota}，结构化额度失败就记账')
    k = ops.add_parser('credits', help='Codex 积分开关：订阅额度显示满但账户有积分时，让 Codex 单照常开跑')
    k.add_argument('credits_action', choices=('on', 'off', 'show'))
    k.add_argument('--until', help='ISO 时间、日期、+6h / +3d，或「' + NO_LIMIT + '」；省略时取额度重置时间，没有就 +7d')
    k.add_argument('--reason', default='', help='一句结论')


def main(args):
    if args.order_action == 'show':
        pull_for_show(order_path())
        print(show_text())
    elif args.order_action == 'default-gemini':
        print(json.dumps(default_gemini_route(), ensure_ascii=False))
    elif args.order_action == 'triage-gemini':
        print(json.dumps({'unavailable': triage_agy_unavailable()}, ensure_ascii=False))
    elif args.order_action == 'set':
        order = set_order(args.executor, args.state, args.until, args.reason)
        print(f'已写入：{order.executor} {order.state} 有效至 {order.until_raw}')
    elif args.order_action == 'clear':
        order = clear_order(args.executor)
        print(f'已恢复正常：{order.executor}')
    elif args.order_action == 'credits':
        print(credits_command(args.credits_action, args.until, args.reason))
    else:
        print(auto_record(json.loads(sys.stdin.read() or '{}')))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    add_parser(parser.add_subparsers(dest='action', required=True))
    try:
        main(parser.parse_args(['order', *sys.argv[1:]]))
    except (OrderError, OSError, ValueError) as error:
        print('错误：' + str(error), file=sys.stderr)
        sys.exit(1)
