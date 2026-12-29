#!/usr/bin/env python3
"""Claude PreToolUse：派单写法只提醒、不拦截。本会话第一次 fleet-go new 提醒挂 15 分钟巡检。

Codex 周额度达到 95% 时，派 Terra/Sol/Luna 仍按原闸门以退出码 2 拦截。
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

LAUNCH = re.compile(r'(?:^|[;&]\s*)(?:nohup\s+|setsid\s+)?(?:\S*/)?(?:fleet-go\s+(?:new|relaunch)|fleet\s+(?:code|copy|bulk|grok-cli|grok|openai|haiku|sonnet|opus|fable|judge|run))\s+([^\s;&]+)')
SKIP_FLAGS = ('--dry-run', '--no-launch', '--help')
PATROL_MARKERS = ('【15 分钟巡检】', '【30 分钟巡检】', '7,22,37,52')
FORM = '用 Bash 的 run_in_background 启动 fleet，移除 nohup、setsid、disown 和 &。'
REMINDER = (
    '【15 分钟巡检】本会话还没有 15 分钟巡检。请挂一条 CronCreate：'
    'cron 为 7,22,37,52 * * * *，提示词以「【15 分钟巡检】」开头，'
    '每轮必做四步：①对齐主要方向，没人做又没有真约束的当场派单；②清点后台，CronList 定时任务、ListAgents 子代理和后台命令、fleet ls 与 fleet overtime 派单，报数量并逐个处置；'
    '③复盘对话，逐条核对自上次巡检以来的用户消息，补处理遗漏，复查旧承诺和待办；④清授权卡点，找出在等授权、确认或用户答复的事，已授权的本轮自己定并派单，不再问用户。少一步即未完成；判据和记录格式见 agent-fleet references/patrol-and-watch.md「巡检」。'
    '这只在本会话第一次允许执行的 fleet-go new 时提醒一次。'
)
QUOTA_RE = re.compile(
    r"(?<![\w./-])fleet(?:-go)?\s+(?:new|relaunch)\b[^\n]*--to\s+gpt\b|(?<![\w./-])fleet\s+(?:code|gpt)\b"
)


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False))


def logical_command(command):
    """把反斜杠续行并成一行，续行上的 --dry-run 也能被认出来。"""
    joined = []
    buf = ''
    pending = False
    for line in str(command).splitlines() or ['']:
        buf = (buf + ' ' + line.strip()) if pending else line
        if buf.rstrip().endswith('\\'):
            buf = buf.rstrip()[:-1]
            pending = True
            continue
        pending = False
        joined.append(buf)
        buf = ''
    if buf:
        joined.append(buf)
    return '\n'.join(joined)


def visible_text(command):
    """去掉 heredoc、引号和注释，避免 brief 里的示例命令或 --dry-run 误判。"""
    text = logical_command(command)
    text = re.sub(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n.*?\n\s*\2\b", "", text, flags=re.S)
    text = re.sub(r"'[^']*'", "''", text)
    text = re.sub(r'"(?:\\.|[^"\\])*"', '""', text)
    text = re.sub(r"(?m)(^|\s)#.*$", "", text)
    return text


def codex_week_used():
    """最新 rollout 的周窗口用量；读不到返回 None（不拦）。"""
    import glob
    import time
    try:
        now = time.time()
        files = sorted(glob.glob(os.path.expanduser("~/.codex/sessions/*/*/*/rollout-*.jsonl")), key=os.path.getmtime)[-3:]
        for path in reversed(files):
            with open(path, "rb") as handle:
                handle.seek(max(0, os.path.getsize(path) - 2000000))
                hits = re.findall(rb'"primary":\{"used_percent":([\d.]+),"window_minutes":10080,"resets_at":(\d+)', handle.read())
            if hits:
                used, reset = float(hits[-1][0]), int(hits[-1][1])
                return used if reset > now else None
    except Exception:
        pass
    return None


def has_patrol(path):
    """只认会话记录里 CronCreate 那一行，说明文档里的同样字样不算已经挂了巡检。"""
    if not path or not str(path).endswith('.jsonl'):
        return False
    try:
        resolved = Path(path).resolve()
        home = Path.home().resolve()
    except OSError:
        return False
    if resolved != home and home not in resolved.parents:
        return False
    if not resolved.is_file():
        return False
    try:
        found = subprocess.run(
            ['grep', '-E', '-e', r'"name"[[:space:]]*:[[:space:]]*"CronCreate"', '--', str(resolved)],
            capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    if found.returncode != 0:
        return False
    return any(marker in line for line in found.stdout.splitlines() for marker in PATROL_MARKERS)


def remind_once(event):
    """先占「本会话已提醒」名额，再看有没有 CronCreate。已占过就不再扫会话记录。"""
    session = event.get('session_id') or event.get('sessionId') or ''
    if not re.fullmatch(r'[\w.-]+', session or ''):
        session = 'unknown'
    root = Path(os.environ.get('FLEET_PATROL_REMIND_DIR') or (Path.home() / '.agent-fleet/watch/patrol-reminded'))
    try:
        os.umask(0o077)
        root.mkdir(parents=True, exist_ok=True)
        root.chmod(0o700)
        fd = os.open(root / session, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return None
    except OSError:
        return None
    try:
        os.write(fd, b'1')
    finally:
        os.close(fd)
    if has_patrol(event.get('transcript_path') or ''):
        return None
    return REMINDER


def detached(text):
    return re.search(r'\b(?:nohup|setsid|disown)\b|(?<![&>])&(?![&\d])', text)


def handle(event):
    if event.get('tool_name') not in (None, '', 'Bash'):
        return
    tool = event.get('tool_input') or {}
    command = tool.get('command') or ''
    if not str(command).strip():
        return
    visible = visible_text(command)
    if QUOTA_RE.search(visible):
        used = codex_week_used()
        if used is not None and used >= 95:
            print(f"Codex 周额度已用 {used:.0f}%，不再派 Terra/Sol/Luna。改用 Claude 子代理（executor-*）、"
                  "`--to grok`（Grok Build）或 `--to gemini`。重置后自动放行。", file=sys.stderr)
            sys.exit(2)
    match = next((item for line in visible.splitlines() if (item := LAUNCH.search(line))), None)
    if not match or any(flag in match.string.split() for flag in SKIP_FLAGS):
        return
    notes = []
    if not tool.get('run_in_background') or detached(match.string):
        notes.append(FORM)
    if re.search(r'(?:^|[;&]\s*)(?:\S*/)?fleet-go\s+new\b', match.group(0)):
        reminder = remind_once(event)
        if reminder:
            notes.append(reminder)
    if not notes:
        return
    emit({'hookSpecificOutput': {
        'hookEventName': event.get('hook_event_name') or 'PreToolUse',
        'additionalContext': '\n'.join(notes),
    }})


def main():
    try:
        handle(json.load(sys.stdin))
    except SystemExit:
        raise
    except Exception:
        sys.exit(0)


if __name__ == '__main__':
    main()
