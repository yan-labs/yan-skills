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
        rec.get('firstTaskAdmission') is not True or not rec.get('firstAttemptId') or rec['firstAttemptId'] != meta.get('first_attempt_id') or
        rec['firstAttemptId'] != meta.get('attemptId') or rec['taskId'] != meta.get('task_id') or
        meta.get('rework_of') or meta.get('adopt_runs') or rec.get('resumedFrom') or
        rec.get('brief', {}).get('firstRequest402') is not True or
        rec.get('brief', {}).get('toolCalls') != 0 or
        rec.get('failureSignal', {}).get('source') != 'run-task' or
        rec.get('failureSignal', {}).get('code') != 'quota' or
        rec.get('failureSignal', {}).get('httpStatus') != 402):
        return None
    if any(r.get('runId') != rec['runId'] and (r.get('taskId') == rec['taskId'] or r.get('briefPath') == rec.get('briefPath')) for r in rows):
        return None
    global_order = orders.get('全局')
    if not global_order or global_order.bad_until or not global_order.active(now) or global_order.state not in ('正常', '优先'):
        return None
    source = routing.identity(meta)
    # Only routes with SDK-produced first-request proof are supported.
    if not routing.gateway_route(meta.get('to'), meta.get('model')):
        return None
    if meta.get('review'):
        chain = list(routing.REVIEW_PRIMARY) + list(routing.REVIEW_FALLBACK)
    elif meta.get('type') in ('copy', 'translation'):
        chain = ['neon', 'gemini', 'neon-kollab'] if source == 'neon' else ['gemini', 'neon', 'neon-kollab']
    elif meta.get('stage') == 'patrol':
        chain = list(routing.PATROL)
    elif meta.get('to') in ('gpt', 'gemini') and not meta.get('stage'):
        chain = ['neon', 'gemini', 'neon-kollab'] if source == 'neon' else ['gemini', 'neon', 'neon-kollab']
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
        # Sonnet patrol uses the paid Claude API, not the subscription.
        # Match the dispatch restrictions on both channels; unknown API order
        # is not permission to spend.
        channels = [channel, 'claude-api'] if candidate['to'] == 'claude' else [channel]
        if source_channel not in channels and all(
            (item := orders.get(c)) and not item.bad_until and item.active(now) and item.state in ('正常', '优先')
            for c in channels
        ):
            return candidate
    return None


def root_path():
    return Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')


def current_candidate(run_id, current_run=None):
    root = root_path()
    rec = json.loads((root / (run_id + '.json')).read_text())
    if (root / (run_id + '.stop')).exists() or not rec.get('admissionReleased'):
        return rec, None
    meta = rec.get('firstRoute') or {}
    rows = []
    for path_row in root.glob('*.json'):
        if path_row.name.count('.') == 1 or path_row.name.endswith('.queue.json'):
            try:
                row = json.loads(path_row.read_text())
            except FileNotFoundError:
                continue  # archived concurrently
            if isinstance(row, dict) and row.get('runId') and row.get('runId') != current_run:
                rows.append(row)
    now = order.now_local()
    orders, invalid = order.load(now=now)
    return rec, None if invalid else select(rec, meta, rows, orders, now)


def check_admission(run_id, brief, current_run=None):
    rec, candidate = current_candidate(run_id, current_run)
    if not candidate or rec.get('briefPath') != brief:
        return False
    meta = json.loads(Path(brief).with_suffix('.json').read_text())
    return (meta.get('task_id') == rec.get('taskId') and
            meta.get('attemptId') != rec.get('firstAttemptId') and
            meta.get('to') == candidate['to'] and
            (meta.get('model') or None) == candidate.get('model') and
            (not candidate.get('flag') or routing.identity(meta) == candidate['flag']) and
            (not candidate.get('tier') or meta.get('tier') == candidate['tier']))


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
        rec, candidate = current_candidate(run_id)
        path = Path(rec['briefPath'])
        meta = json.loads(path.with_suffix('.json').read_text())
        if not candidate or meta.get('attemptId') != rec.get('firstAttemptId'):
            state['state'] = 'skipped'
            save()
            return
        state['candidate'] = candidate['label']
        save()
        args = [sys.executable, str(Path(__file__).with_name('fleet-go.py')), 'relaunch', str(path), '--to', candidate['to'], '--on', 'local', '--local-reason', '402 自动换线', '--keep-brief']
        if candidate.get('model'):
            args += ['--model', candidate['model']]
        if candidate.get('effort') == 'xhigh':
            args.append('--xhigh')
        if candidate.get('tier'):
            args += ['--tier', candidate['tier']]
        if candidate.get('flag'):
            args.append('--' + candidate['flag'])
        env = dict(os.environ)
        for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DETACHED_BATCH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_DISPATCH_ATTEMPT', 'FLEET_DISPATCH_TASK', 'FLEET_LAUNCH_META_PATH'):
            env.pop(key, None)
        env['FLEET_AUTO_FALLBACK_SOURCE'] = run_id
        # The admission lock revalidates this source and target before any worker starts.
        result = subprocess.run(args, env=env, check=False)
        state.update(state='finished', exitCode=result.returncode)
        save()
    except Exception:
        state['state'] = 'error'
        save()
        raise


if __name__ == '__main__':
    try:
        sys.exit(0 if check_admission(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else None) else 1) if sys.argv[1] == '--check' else main(sys.argv[1])
    except Exception as error:
        print('自动换线未执行：' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
