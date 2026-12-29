#!/usr/bin/env python3
"""主对话和各组主管都离线时，在 Mini 上派一个临时总指挥；主对话回来就让它交还。

配置 <watch>/takeover.json（没有就不启用），数组，每项：
  enabled   true 才生效
  project   Mini 上的项目绝对路径
  prefix    归属前缀；总指挥和各组主管的 FLEET_OWNER 都以它开头
  directory 总目录（交班文件）绝对路径
  minutes   多久没动静算离线，默认 15
  executors fleet-go new 的执行者参数，逐次轮换；默认先 AGY Carbon，再 Codex
"""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

FLEET = Path(__file__).resolve().parents[1]
LIVE = ('running', 'queued', 'parked', 'waiting', 'starting')
RETRY_MS = 5 * 60000
HOUR_MS = 60 * 60000
MAX_STARTS = 3
EXECUTORS = [['--to', 'gemini', '--model', 'agy-carbon'], ['--to', 'gpt']]

BRIEF = """# 目标
电脑离线，主对话和各组主管都不在。你临时当总指挥，让在途的活不断、急事有人管，等主对话回来原样交还。

# 入口
- 总目录：{directory}（各组分页的位置写在里面），先读完再动手。
- 名下的单：`fleet ls`，看归属以 `{prefix}` 开头的；未答提问：`fleet asks --pending`。
- 授权以总目录、项目 `.rankup/decisions.md`、`.rankup/decision-rules.md` 和 AGENTS.md 为准。

# 做什么
1. 先答急的提问，再答其余提问、验收交单、接着派已经定过的活。一件事只派一个人，派前先查 `fleet ls`。
2. 组多忙不过来时，按组派临时主管（`fleet-go new ... --type orchestrate`），否则自己管。
3. 每处理完一批就更新总目录和对应分页：做到哪、下一步、哪些在等用户，新派的单写上编号。旧内容直接删；总目录最多 3000 字，分页最多 1500 字。
4. 没有要处理的就用 `fleet park` 等，不空转。

# 边界
- 只做用户批过的和能改回来的。没批过又改不回来的（新花钱、永久删除、对外发言、付款和密码）留给用户，写进总目录。
- 没批过的正式发版不开新的；已经在发的盯到安全停点。
- 别组的单要等原归属失联满 40 分钟才能 `fleet claim --takeover`；之前照样答提问、验收，把待结的编号写进分页。
- 收到「主对话回来了」就停下新动作，把自己派的单用 `fleet claim <编号> --to <组归属>` 转给对应的组，写完总目录和分页，然后结束。

# 怎样算过
主对话只看总目录就能接着干：没有没人管的单、没有重复派的单、没有漏答的急事。
"""


def online_at(db, prefix, now):
    """最近一次有主对话或主管活动的时间；有人正在监听就算现在。"""
    like = re.sub(r'([\\%_])', r'\\\1', prefix) + '%'
    if db.execute(r"SELECT 1 FROM dispatch_listeners WHERE owner LIKE ? ESCAPE '\' AND expiry>? LIMIT 1", (like, now)).fetchone():
        return now
    return db.execute(r"SELECT coalesce(max(at),0) FROM dispatch_presence WHERE owner LIKE ? ESCAPE '\'", (like,)).fetchone()[0]


def load(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def configs(watch):
    return [c for c in load(watch / 'takeover.json') or [] if c.get('enabled') is True]


def state_path(watch, prefix):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{2,60}', prefix):
        raise ValueError('prefix 只能用字母、数字和 _.@-，至少 3 位')
    return watch / 'takeover' / f'{prefix}.json'


def decide(state, seen, now, minutes=15):
    """tick 每 15 秒问一次：要不要叫起后面较重的检查。"""
    if state.get('run') and not state.get('returned') and seen > state['startedAt']:
        return 'return'
    if seen and now - seen >= minutes * 60000 and now >= state.get('nextCheck', 0):
        return 'start'
    return None


def tick(db, now, watch, children):
    try:
        for c in configs(watch):
            prefix = c['prefix']
            child = children.get(prefix)
            if child and child.poll() is None:
                continue
            state = load(state_path(watch, prefix)) or {}
            if decide(state, online_at(db, prefix, now), now, c.get('minutes', 15)):
                children[prefix] = subprocess.Popen([sys.executable, __file__, prefix], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    except Exception as error:  # 接班检查坏了也不能拖垮盯单进程
        print('离线接班检查失败', type(error).__name__, error, file=sys.stderr, flush=True)


def fleet(command, *args, stdin=None):
    env = {k: v for k, v in os.environ.items() if k not in ('FLEET_OWNER', 'FLEET_LINE')}
    result = subprocess.run([str(FLEET / 'bin' / command), *args], input=stdin or '', capture_output=True, text=True, timeout=120, env=env)
    if result.returncode:
        raise RuntimeError(f'{command} {args[0]} 失败：{result.stderr.strip()[-300:]}')
    return result.stdout


def run_id(row):
    return row.get('runId') or row['id']


def check(config, state, seen, now, call=fleet):
    """返回要保存的新状态。"""
    prefix, minutes = config['prefix'], config.get('minutes', 15)
    action = decide(state, seen, now, minutes)
    if not action:
        return state
    rows = json.loads(call('fleet', 'ls', '--json', '--local'))
    acting = next((r for r in rows if r['name'] == state.get('run') and r['executionStatus'] in LIVE), None)
    if action == 'return':
        if acting:
            # 「紧急：」开头才会打断 AGY 当前回合，否则要等它整轮做完才看到。
            call('fleet', 'say', run_id(acting), '紧急：主对话回来了。停下新动作，更新总目录和分页，列出你派的单，然后结束。')
        return {**state, 'returned': now}
    state = {**state, 'nextCheck': now + RETRY_MS}
    if acting:
        # 主对话短暂回来又离线：旧的还在就继续用，下次回来再通知一次。
        return {**state, 'returned': None, 'startedAt': now} if state.get('returned') else state
    started = [at for at in state.get('starts', []) if now - at < HOUR_MS]
    owners = {state.get('runId')} - {None}
    owners |= {run_id(r) for r in rows if r['name'].startswith(prefix + 'acting-')}
    work = [r for r in rows if not r.get('close') and not r['name'].startswith(prefix + 'acting-')
            and (r['owner'].startswith(prefix) or r['owner'] in owners) and (r['executionStatus'] in LIVE or not r.get('historical'))]
    if not work:
        return state
    if len(started) >= MAX_STARTS:
        print(f'{prefix} 一小时内已派 {MAX_STARTS} 次临时总指挥，先停', file=sys.stderr)
        return state
    if not Path(config['directory']).is_file():
        raise RuntimeError('总目录不存在：' + config['directory'])
    name = prefix + 'acting-' + time.strftime('%m%d%H%M', time.localtime(now / 1000))
    previous = next((r for r in rows if r['name'] == state.get('run')), None)
    executors = config.get('executors', EXECUTORS)
    state['starts'] = [*started, now]
    dispatch = ['new', name, *executors[len(started) % len(executors)], '--type', 'orchestrate', '--project', config['project'],
         '--on', 'local', '--local-reason', '电脑离线，临时总指挥', '--auth', 'local', '--action', '更新交班文件', '--scene', 'none',
         '--goal', '电脑离线时临时当总指挥，照总目录管住各组', '--line', prefix.rstrip('-_.@'), '--write', str(Path(config['directory']).parent),
         *(['--adopt', run_id(previous)] if previous else []), '--body', '-', '--no-wait']
    try:
        call('fleet-go', *dispatch, stdin=BRIEF.format(directory=config['directory'], prefix=prefix))
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        # 回执可能丢了但单已派出：仍记下名字，下一轮先认它，不在就换下一家。
        print(f'{prefix} 派临时总指挥失败：{error}', file=sys.stderr)
    return {**state, 'run': name, 'startedAt': now, 'returned': None}


def main(prefix):
    import runpy
    store = runpy.run_path(str(FLEET / 'src/watch-store.py'))
    watch = store['watch_dir']()
    config = next(c for c in configs(watch) if c['prefix'] == prefix)
    path = state_path(watch, prefix)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    with open(path.with_suffix('.lock'), 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        now = store['millis']()
        state = load(path) or {}
        db = store['connect']()
        try:
            seen = online_at(db, prefix, now)
        finally:
            db.close()
        try:
            state = check(config, state, seen, now)
        except Exception as error:
            print(f'{prefix} 离线接班失败：{error}', file=sys.stderr)
            # 派单可能已成功但回执丢失，隔 5 分钟再看，不立刻重派。
            state = {**state, 'nextCheck': now + RETRY_MS, 'error': str(error)[-300:]}
        temp = path.with_suffix('.tmp')
        temp.write_text(json.dumps(state, ensure_ascii=False))
        os.replace(temp, path)


if __name__ == '__main__':
    main(sys.argv[1])
