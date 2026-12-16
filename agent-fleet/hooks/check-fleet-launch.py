#!/usr/bin/env python3
"""Claude PreToolUse：前台启动 fleet 直接拒绝；本会话第一次允许的 fleet-go new 提醒挂 15 分钟巡检。"""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import uuid

LAUNCH = re.compile(r'(?:^|[;&]\s*)(?:nohup\s+|setsid\s+)?(?:\S*/)?(?:fleet-go\s+(?:new|relaunch)|fleet\s+(?:code|copy|bulk|grok-cli|grok|openai|haiku|sonnet|opus|fable|judge|run))\s+([^\s;&]+)')
SKIP_FLAGS = ('--dry-run', '--no-launch', '--help')
PATROL_MARKERS = ('【15 分钟巡检】', '7,22,37,52')
REMINDER = (
    '【15 分钟巡检】本会话还没有 15 分钟巡检。请挂一条 CronCreate：'
    'cron 为 7,22,37,52 * * * *，提示词以「【15 分钟巡检】」开头，'
    '查看在途单是否已终态、有没有未答 ask、有没有卡住。'
    '这只在本会话第一次允许执行的 fleet-go new 时提醒一次。'
)


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False))


def has_patrol(path):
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
            ['grep', '-q', '-F', '-e', PATROL_MARKERS[0], '-e', PATROL_MARKERS[1], '--', str(resolved)],
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return found.returncode == 0


def remind_once(event):
    session = event.get('session_id') or event.get('sessionId') or ''
    if not re.fullmatch(r'[\w.-]+', session or ''):
        session = 'unknown'
    if has_patrol(event.get('transcript_path') or ''):
        return
    root = Path(os.environ.get('FLEET_PATROL_REMIND_DIR') or (Path.home() / '.agent-fleet/watch/patrol-reminded'))
    try:
        os.umask(0o077)
        root.mkdir(parents=True, exist_ok=True)
        root.chmod(0o700)
        fd = os.open(root / session, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return
    except OSError:
        return
    try:
        os.write(fd, b'1')
    finally:
        os.close(fd)
    emit({'hookSpecificOutput': {
        'hookEventName': event.get('hook_event_name') or 'PreToolUse',
        'additionalContext': REMINDER,
    }})


def main():
    event = json.load(sys.stdin)
    tool = event.get('tool_input') or {}
    command = tool.get('command', '')
    match = next((m for line in command.splitlines() if (m := LAUNCH.search(line))), None)
    if match and not any(flag in match.string.split() for flag in SKIP_FLAGS):
        if not tool.get('run_in_background') or re.search(r'\b(?:nohup|setsid|disown)\b|(?<![&>])&(?![&\d])', match.string):
            reason = '用 Bash 的 run_in_background 启动 fleet，移除 nohup、setsid、disown 和 &。'
            name = re.search(r'^[A-Za-z0-9][A-Za-z0-9_-]*$', match.group(1))
            record = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/gate-reject.py'))['record']
            record(str(uuid.uuid4()), 'launch-hook', 'background', name.group() if name and 'fleet-go' in match.group() else None, reason)
            emit({'hookSpecificOutput': {
                'hookEventName': 'PreToolUse',
                'permissionDecision': 'deny',
                'permissionDecisionReason': reason,
            }})
            return
    if not match or any(flag in match.string.split() for flag in SKIP_FLAGS):
        return
    if not re.search(r'(?:^|[;&]\s*)(?:\S*/)?fleet-go\s+new\b', match.group(0)):
        return
    remind_once(event)


if __name__ == '__main__':
    main()
