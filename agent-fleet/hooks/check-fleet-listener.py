#!/usr/bin/env python3
"""Supply a missing Fleet listener to the dispatching Claude Code session."""
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import subprocess
import sys

FLEET = Path(__file__).resolve().parents[1]
visible_text = runpy.run_path(str(FLEET / 'hooks/check-fleet-launch.py'))['visible_text']
COMMAND = r'(?:^|[;&|]\s*)(?:(?:env|[A-Za-z_][\w]*=\S+)\s+)*(?:[^\s;&|]*/)?'
LAUNCH = re.compile(COMMAND + r'fleet-go\s+(?:new|relaunch)\b', re.M)
SAY = re.compile(COMMAND + r'fleet\s+say\b', re.M)
NO_WAIT = re.compile(r'\s--(?:no-wait|dry-run|no-launch|help)(?:\s|$)')
WAIT = re.compile(COMMAND + r'fleet\s+wait\b', re.M)


def invoke(owner, *args):
    result = subprocess.run([str(FLEET / 'bin/fleet'), *args], capture_output=True, text=True,
                            env={**os.environ, 'FLEET_OWNER': owner}, timeout=10)
    if result.returncode:
        raise ValueError('Fleet 会话状态暂不可读。')
    return json.loads(result.stdout)


def starts_listener(command):
    return bool(WAIT.search(command) or (LAUNCH.search(command) and not NO_WAIT.search(command)))


def handle(event):
    owner = event.get('session_id', '')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}', owner):
        return
    if any(os.environ.get(key) for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID')):
        return
    kind = event.get('hook_event_name')
    if kind == 'SessionStart':
        if env_file := os.environ.get('CLAUDE_ENV_FILE'):
            with open(env_file, 'a') as out:
                out.write(shlex.join(['export', f'FLEET_DISPATCH_SESSION={owner}']) + '\n')
        invoke(owner, 'heartbeat')
        return
    if kind == 'SessionEnd':
        invoke(owner, 'heartbeat', '--ended')
        return
    if kind in ('PostToolUse', 'PostToolUseFailure'):
        if event.get('tool_name') != 'Bash':
            return
        tool = event.get('tool_input') or {}
        command = visible_text(tool.get('command') or '')
        if not (LAUNCH.search(command) or SAY.search(command) or WAIT.search(command)):
            return
        if re.search(r'\s--(?:dry-run|no-launch|help)(?:\s|$)', command):
            return
        response = event.get('tool_response')
        if isinstance(response, dict) and response.get('backgroundTaskId') and starts_listener(command):
            return
    elif kind == 'Stop':
        if event.get('stop_hook_active'):
            return
        if any(starts_listener(visible_text(task.get('command') or '')) for task in event.get('background_tasks', [])):
            return
    else:
        return
    if invoke(owner, 'listening', '--owner', owner)['listening']:
        return
    rows = invoke(owner, 'ls', '--owner', owner, '--json')
    if not any(row['disposition'] in ('in-progress', 'awaiting-reply') for row in rows):
        return
    command = shlex.join(['fleet', 'wait', '--owner', owner, '--follow'])
    args = json.dumps({'command': command, 'run_in_background': True, 'description': '监听本会话的全部 Fleet 派单'}, ensure_ascii=False)
    context = f'本会话有未结 Fleet 派单，归属监听已退出。处理当前通知后用 Bash 重挂：{args}'
    if kind == 'Stop':
        return {'decision': 'block', 'reason': context}
    return {'hookSpecificOutput': {'hookEventName': kind, 'additionalContext': context}}


if __name__ == '__main__':
    try:
        result = handle(json.load(sys.stdin))
        if result:
            print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'Fleet 监听检查暂不可用：{error}', file=sys.stderr)
