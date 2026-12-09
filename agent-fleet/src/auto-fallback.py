"""First-request gateway 402 handoff. Unknown execution history fails closed."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import order
import routing


def select(rec, meta, rows, orders, now):
    if (rec.get('status') != 'failed' or rec.get('stopped') or not rec.get('taskId') or
        not rec.get('firstAttemptId') or rec['firstAttemptId'] != meta.get('first_attempt_id') or
        rec['firstAttemptId'] != meta.get('attemptId') or rec['taskId'] != meta.get('task_id') or
        meta.get('rework_of') or meta.get('adopt_runs') or rec.get('resumedFrom') or
        rec.get('brief', {}).get('firstRequest402') is not True or
        rec.get('failureSignal', {}).get('code') != 'quota' or
        rec.get('failureSignal', {}).get('httpStatus') != 402):
        return None
    if any(r.get('runId') != rec['runId'] and (r.get('taskId') == rec['taskId'] or r.get('briefPath') == rec.get('briefPath')) for r in rows):
        return None
    global_order = orders.get('全局')
    if not global_order or global_order.bad_until or not global_order.active(now) or global_order.state not in ('正常', '优先'):
        return None
    source = routing.identity(meta)
    if meta.get('review'):
        chain = list(routing.REVIEW_PRIMARY) + list(routing.REVIEW_FALLBACK)
    elif meta.get('type') in ('copy', 'translation'):
        chain = ['gemini', 'neon']
    elif meta.get('stage') == 'patrol':
        chain = list(routing.PATROL)
    elif meta.get('to') in ('gpt', 'gemini') and not meta.get('stage'):
        chain = ['terra', 'neon']
    else:
        return None
    if source not in chain:
        return None
    source_channel = ('apily' if str(meta.get('model') or '').startswith('apily-') else
                      'kollab-gateway' if str(meta.get('model') or '').startswith('kollab-gateway') else
                      order.TO_EXECUTOR.get(meta.get('to')))
    for name in chain[chain.index(source) + 1:]:
        candidate = routing.CANDIDATES[name]
        channel = candidate.get('channel') or order.TO_EXECUTOR.get(candidate['to'])
        item = orders.get(channel)
        if channel != source_channel and item and not item.bad_until and item.active(now) and item.state in ('正常', '优先'):
            return candidate
    return None


def main(run_id):
    if not re.fullmatch(r'[\w-]+', run_id):
        raise ValueError('invalid run id')
    root = Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')
    marker = root / (run_id + '.auto-fallback')
    try:
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return
    state = {'source': run_id, 'pid': os.getpid(), 'state': 'starting'}
    def save():
        temp = marker.with_name(marker.name + f'.{os.getpid()}.tmp')
        temp.write_text(json.dumps(state) + '\n')
        os.replace(temp, marker)
    with os.fdopen(fd, 'w') as stream:
        json.dump(state, stream)
    try:
        rec = json.loads((root / (run_id + '.json')).read_text())
        path = Path(rec['briefPath'])
        meta = json.loads(path.with_suffix('.json').read_text())
        rows = []
        for path_row in root.glob('*-detach-*.json'):
            if re.fullmatch(r'[\w-]+-detach-[\w-]+\.json', path_row.name):
                rows.append(json.loads(path_row.read_text()))
        now = order.now_local()
        orders, invalid = order.load(now=now)
        candidate = None if invalid else select(rec, meta, rows, orders, now)
        if not candidate:
            state['state'] = 'skipped'
            save()
            return
        # Re-read immediately before dispatch; a changed order cancels the handoff.
        latest_now = order.now_local()
        latest, invalid = order.load(now=latest_now)
        if invalid or select(rec, meta, rows, latest, latest_now) != candidate:
            state['state'] = 'skipped'
            save()
            return
        state['candidate'] = candidate['label']
        save()
        args = [sys.executable, str(Path(__file__).with_name('fleet-go.py')), 'relaunch', str(path), '--to', candidate['to'], '--on', 'local', '--local-reason', '402 自动换线']
        if candidate.get('model'):
            args += ['--model', candidate['model']]
        if candidate.get('flag'):
            args.append('--' + candidate['flag'])
        env = dict(os.environ)
        for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DETACHED_BATCH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'):
            env.pop(key, None)
        result = subprocess.run(args, env=env, check=False)
        state.update(state='finished', exitCode=result.returncode)
        save()
    except Exception:
        state['state'] = 'error'
        save()
        raise


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except Exception as error:
        print('自动换线未执行：' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
