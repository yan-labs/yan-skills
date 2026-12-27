"""One durable observation per deadline, sharing watch's mailbox and alert receipts."""
import argparse
from datetime import datetime
from decimal import Decimal
import json
import math
import operator
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import time
import uuid

OPS = {'<': operator.lt, '<=': operator.le, '>': operator.gt, '>=': operator.ge}
NUMBER = r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?'
REDACT = Path(__file__).resolve().parents[1] / 'bin/redact'


def clean(text):
    return subprocess.run([REDACT], input=text + '\n', text=True, capture_output=True,
                          check=True, timeout=2).stdout.strip()


def number(text):
    if not re.fullmatch(NUMBER, text) or not math.isfinite(float(text)):
        raise ValueError('需要一个有限数字')
    return float(text)


def display(value):
    return str(value).removesuffix('.0')


def command(spec):
    args = shlex.split(spec)
    if args[:-1] not in (['cat'], ['wc', '-l']) or not re.fullmatch(r'/[\w./-]+', args[-1]):
        raise ValueError('只允许 cat /数字文件 或 wc -l /日志文件')
    return ['/bin/cat'] if args[0] == 'cat' else ['/usr/bin/wc', '-l'], args[-1]


UNSAFE = re.compile(
    r'(?<![a-z])(?:write|insert|update|upsert|truncate|drop|alter|create|delete|remove|rm|unlink|'
    r'push|publish|deploy|release|apply|pay|payment|charge|refund|send|post|put|patch|notify|'
    r'touch|tee|mv|cp|mkdir|install|sudo|eval|exec|sendmail|mail|scp|rsync|chmod|chown|rmdir)(?![a-z])', re.I)


def probe(args):
    if any(os.getenv(k) for k in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID')):
        raise ValueError('只有主对话能登记脚本回看')
    root = Path.cwd()
    while root.parent != root and not any((root / d).exists() for d in ('.agent-fleet', '.git', '.rankup')):
        root = root.parent
    config = root / '.agent-fleet/project.json'
    doc = json.loads(config.read_text()) if config.is_file() and root != Path.home() else {}
    measures = doc.get('measures') if isinstance(doc, dict) else None
    argv = measures.get(args.measure) if isinstance(measures, dict) else None
    if not isinstance(argv, list) or not argv or not all(isinstance(v, str) and v for v in argv):
        raise ValueError('项目没有登记此量法或格式不对')
    if not re.fullmatch(r'[\w.-]+', args.measure):
        raise ValueError('请输入量法名称')
    values = args.arg
    if len(values) > 6 or any(not re.fullmatch(r'[\w][\w.:-]{0,79}', v) for v in values):
        raise ValueError('最多六个纯值参数')
    if args.field is not None and not re.fullmatch(r'[\w-]+(?:\.[\w-]+)*', args.field):
        raise ValueError('字段示例：data.errors')
    if Path(argv[0]).name in ('sh', 'bash', 'zsh', 'fish', 'cmd', 'powershell', 'env'):
        raise ValueError('不能通过命令解释器执行')
    argv = argv + values
    forbidden = ('-c', '-e', '-m', '--eval', '-X', '-d', '--data', '-o', '--output', '--upload-file')
    if any(not re.fullmatch(r'[\w./:=@+-]+', v) or UNSAFE.search(v) or
           v.split('=')[0] in forbidden for v in argv):
        raise ValueError('只允许只读脚本和纯值参数')
    return json.dumps(dict(root=str(root), name=args.measure, argv=argv, extra=len(values),
                           field=args.field, timeout=args.timeout), ensure_ascii=False)


def measure(spec, timeout=3):
    if spec.startswith('{'):
        limit = json.loads(spec)['timeout']
        result = subprocess.run(['node', Path(__file__).with_name('lookback-measure.mjs')],
                                input=spec.encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=limit + 5)
        if result.returncode == 124:
            raise subprocess.TimeoutExpired('measure', limit)
        result.check_returncode()
        return number(clean(result.stdout.decode().strip()))
    argv, path = command(spec)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or (len(argv) == 1 and info.st_size > 128):
            raise ValueError('需要普通文件，数字文件最多 128 字节')
        result = subprocess.run(argv, stdin=source, capture_output=True, timeout=timeout,
                                check=True, env={'LC_ALL': 'C'})
    return number(clean(result.stdout.decode().strip()))


def outcome(row):
    before, goal = row['baseline'], row['goal']
    op, target = goal.split()
    try:
        value = measure(row['command'])
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        reason = '超时' if isinstance(error, subprocess.TimeoutExpired) else '读取失败或不是数字'
        return '量不出来', f'未知（{reason}），请检查指标文件和采集命令'
    if op in ('最多上升', '最多下降'):
        change = Decimal(str(value)) - Decimal(str(before))
        if (change if op == '最多上升' else -change) <= Decimal(target):
            return '守住', display(value)
        return '变差', f'{display(value)}，请排查上线后的回归'
    better = OPS[op[0]]
    if better(before, value):
        return '变差', f'{display(value)}，请排查上线后的回归'
    if OPS[op](value, float(target)):
        return '见效', f'{display(value)}'
    if value == before:
        return '没变化', f'{display(value)}，请核对改动是否生效'
    return '未达标', f'{display(value)}，已有改善，请检查剩余差距'


def scan(db, now):
    # Claim outside the measurement. An interrupted probe becomes eligible again.
    started = time.monotonic()
    for row in db.execute('SELECT * FROM lookbacks WHERE status IS NULL AND due<=? AND lease<=? ORDER BY due',
                          (now, now)).fetchall():
        if time.monotonic() - started >= 5:  # Leave time for other timers on this tick.
            break
        spec = row['command']
        lease = now + (json.loads(spec)['timeout'] + 30 if spec.startswith('{') else 60)
        with db:
            if not db.execute('UPDATE lookbacks SET lease=? WHERE id=? AND status IS NULL AND lease<=?',
                              (lease, row['id'], now)).rowcount:
                continue
        status, detail = outcome(row)
        if status == '量不出来' and not row['summary']:
            retry = now + int(time.monotonic() - started) + 600
            with db:
                db.execute('UPDATE lookbacks SET lease=?,summary=? WHERE id=? AND lease=? AND status IS NULL',
                           (retry, f"待回看「{row['name']}」首次读取失败，10 分钟后重试", row['id'], lease))
            continue
        summary = (f"上线回看「{row['name']}」{row['delay']}后{status}，目标 {row['goal']}，"
                   f"上线前 {display(row['baseline'])} → {detail}")
        with db:
            db.execute('UPDATE lookbacks SET status=?,summary=? WHERE id=? AND lease=?',
                       (status, summary, row['id'], lease))
        # Publish after commit so listeners can read the new alert immediately.
        root = Path(os.environ.get('AGENT_FLEET_RUNS_DIR', Path.home() / '.agent-fleet/runs'))
        if root.is_dir():
            (root / '.dispatch-changed').touch()


def pending(db, owner=None, line=None, project=None, consume=False):
    rows = db.execute("""SELECT id,name AS run,summary FROM lookbacks
        WHERE status IS NOT NULL AND status NOT IN ('见效','守住')
        AND (line=? OR owner=? OR (project=? AND ? IS NULL))
        AND NOT EXISTS (SELECT 1 FROM dispatch_wait_seen WHERE scope='project-alerts' AND event=lookbacks.id)
        ORDER BY due""", (line, owner, project, line)).fetchall()
    if consume:
        db.executemany("INSERT INTO dispatch_wait_seen VALUES ('project-alerts',?)", [(r['id'],) for r in rows])
    return [dict(r) for r in rows]


def register(db, args, project, now):
    if args.command is not None:
        command(args.command)
        if args.arg or args.field or args.timeout != 60:
            raise ValueError('脚本选项需要 --measure')
    else:
        if not 1 <= args.timeout <= 300:
            raise ValueError('脚本超时范围为 1 到 300 秒')
        args.command = probe(args)
    baseline = number(args.before)
    if args.guard:
        direction, target = args.guard
        if direction not in ('up', 'down') or number(target) < 0:
            raise ValueError('护栏示例：--guard up 2 或 --guard down 0')
        op = '最多上升' if direction == 'up' else '最多下降'
    else:
        match = re.fullmatch(r'(<=?|>=?)\s*(' + NUMBER + ')', args.goal)
        if not match:
            raise ValueError('目标示例：<= 10')
        op, target = match.groups()
        if OPS[op](baseline, number(target)):
            raise ValueError('上线前已达标，请指定能证明改善的目标')
    if not args.name.strip() or not args.name.isprintable() or not re.fullmatch(r'[\w.-]+', args.line or ''):
        raise ValueError('请填写事项和业务线')
    name = clean(args.name)
    if clean(args.command) != args.command:
        raise ValueError('命令不能包含敏感信息')
    registration = 'lookback-' + uuid.uuid4().hex
    for delay in set(args.after.split(',')):
        if not re.fullmatch('[1-9][0-9]{0,4}[mhd]', delay):
            raise ValueError('回看时间示例：1h,1d,7d')
        due = now + int(delay[:-1]) * {'m': 60, 'h': 3600, 'd': 86400}[delay[-1]]
        db.execute("""INSERT INTO lookbacks(id,name,goal,baseline,command,delay,due,owner,line,project)
                      VALUES (?,?,?,?,?,?,?,?,?,?)""",
                   (registration + ':' + delay, name, f'{op} {target}', baseline,
                    args.command, delay, due, args.owner, args.line, project))


def main():
    import mini
    import runpy
    store = runpy.run_path(str(Path(__file__).with_name('watch-store.py')))
    parser = argparse.ArgumentParser(prog='fleet look-back')
    sub = parser.add_subparsers(dest='action', required=True)
    add = sub.add_parser('add')
    add.add_argument('name')
    goal = add.add_mutually_exclusive_group(required=True)
    goal.add_argument('--goal')
    goal.add_argument('--guard', nargs=2, metavar=('up|down', '容许变化量'),
                       help='up 限制上升，down 限制下降。用原单位，超过才通知')
    source = add.add_mutually_exclusive_group(required=True)
    source.add_argument('--command')
    source.add_argument('--measure', help='主对话引用项目 .agent-fleet/project.json 中 measures 的名字')
    add.add_argument('--arg', action='append', default=[], help='追加一个纯值，最多六次')
    add.add_argument('--field', help='JSON 数字字段，如 data.errors。省略时输出须为单个数字')
    add.add_argument('--timeout', type=int, default=60, help='脚本超时秒数，默认 60，范围 1 至 300')
    for flag in ('before', 'after'):
        add.add_argument('--' + flag, required=True)
    add.add_argument('--owner', default=mini.dispatch_owner())
    add.add_argument('--line', default=os.getenv('FLEET_LINE'))
    sub.add_parser('ls')
    args = parser.parse_args()
    if store['remote_machine']():
        parser.error('请在 Mini 登记和查看，指标路径使用 Mini 绝对路径')
    with store['connect']() as db:
        if args.action == 'ls':
            groups = {}
            for row in db.execute('SELECT * FROM lookbacks ORDER BY due'):
                due = datetime.fromtimestamp(row['due']).strftime('%Y-%m-%d %H:%M')
                items = groups.setdefault(row['id'].split(':')[0], [])
                items.append(row['summary'] or f"待回看「{row['name']}」{due}，上线前 {display(row['baseline'])}，目标 {row['goal']}")
            for items in groups.values():
                print(' · '.join(items))
            return
        if not store['valid_owner'](args.owner):
            parser.error('请指定 --owner 归属会话')
        try:
            register(db, args, store['seat_for'](Path.cwd()) or str(Path.cwd()), time.time())
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            parser.error(str(error) if isinstance(error, ValueError) else '登记失败，请检查脱敏工具')
    print('已登记回看，使用 fleet look-back ls 查看。')


if __name__ == '__main__':
    main()
