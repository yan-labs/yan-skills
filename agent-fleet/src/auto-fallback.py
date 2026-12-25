"""One-time handoff for confirmed provider failures. Unknown execution history fails closed."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from codex_quota import read_credits, read_quota
import executor_caps
import order
import routing


def _codex_quota_blocked(root):
    if read_credits():
        return False
    try:
        quota = read_quota(root)
    except (OSError, ValueError, TypeError):
        return False
    if not quota:
        return False
    resets = float(quota.get('resetsAt') or 0)
    if resets and resets * 1000 <= time.time() * 1000:
        return False
    limit = os.environ.get('FLEET_CODEX_QUOTA_LIMIT') or ('90' if os.environ.get('FLEET_STRICT') == '1' else '')
    used = float(quota.get('usedPercent') or 0)
    return used >= 100 or bool(limit and used > float(limit))


def _common_eligible(rec, meta, rows, orders, now):
    if (rec.get('status') != 'failed' or rec.get('stopped') or not rec.get('taskId') or
        rec.get('firstTaskAdmission') is not True or not rec.get('firstAttemptId') or rec['firstAttemptId'] != meta.get('first_attempt_id') or
        rec['firstAttemptId'] != meta.get('attemptId') or rec['taskId'] != meta.get('task_id') or
        meta.get('rework_of') or meta.get('adopt_runs') or rec.get('resumedFrom') or
        rec.get('brief', {}).get('toolCalls') != 0 or
        rec.get('failureSignal', {}).get('source') != 'run-task'):
        return False
    if any(r.get('runId') != rec['runId'] and (r.get('taskId') == rec['taskId'] or r.get('briefPath') == rec.get('briefPath')) for r in rows):
        return False
    global_order = orders.get('全局')
    if global_order and (global_order.bad_until or (global_order.active(now) and global_order.state == '停用')):
        return False
    return True


def _is_explicit_route(rec, meta):
    """Fail-closed: 只有明确标记为未点名（explicit_route is False）才允许自动换线。"""
    if isinstance(meta, dict) and 'explicit_route' in meta:
        return meta.get('explicit_route') is not False
    if 'explicitRoute' in rec:
        return rec.get('explicitRoute') is not False
    return True


def _is_explicit_model(rec, meta):
    if isinstance(meta, dict) and 'explicit_model' in meta:
        return meta.get('explicit_model') is not False
    return _is_explicit_route(rec, meta)


def _legacy_gateway_402(rec, meta, orders, now):
    if (rec.get('brief', {}).get('firstRequest402') is not True or
        rec.get('failureSignal', {}).get('code') != 'quota' or
        rec.get('failureSignal', {}).get('httpStatus') != 402):
        return None
    if _is_explicit_model(rec, meta):
        return None
    global_order = orders.get('全局')
    if not global_order or global_order.bad_until or not global_order.active(now) or global_order.state not in ('正常', '优先'):
        return None
    source = routing.identity(meta)
    # Only routes with SDK-produced first-request proof are supported.
    if not routing.gateway_route(meta.get('to'), meta.get('model')):
        return None
    gemini_only = _is_explicit_route(rec, meta) and meta.get('to') == 'gemini'
    if gemini_only:
        chain = ['neon', 'gemini'] if source == 'neon' else ['gemini', 'neon']
    elif meta.get('review'):
        chain = list(routing.REVIEW_PRIMARY) + list(routing.REVIEW_FALLBACK)
    elif meta.get('type') in ('copy', 'translation'):
        chain = ['neon', 'gemini'] if source == 'neon' else ['gemini', 'neon']
    elif meta.get('stage') == 'patrol':
        chain = list(routing.PATROL)
    elif meta.get('to') in ('gpt', 'gemini') and not meta.get('stage'):
        chain = ['neon', 'gemini'] if source == 'neon' else ['gemini', 'neon']
    else:
        return None
    if source not in chain:
        return None
    source_channel = ('apily' if str(meta.get('model') or '').startswith('apily-') else
                      'bailian' if str(meta.get('model') or '').startswith('bailian-') else
                      order.TO_EXECUTOR.get(meta.get('to')))
    for name in chain[chain.index(source) + 1:]:
        candidate = dict(routing.CANDIDATES[name])
        channel = candidate.get('channel') or order.TO_EXECUTOR.get(candidate['to'])
        # Sonnet patrol uses the paid Claude API, not the subscription.
        # Match the dispatch restrictions on both channels; unknown API order
        # is not permission to spend.
        channels = [channel, 'claude-api'] if candidate['to'] == 'claude' else [channel]
        if source_channel not in channels and all(
            (item := orders.get(c)) and not item.bad_until and item.active(now) and item.state in ('正常', '优先')
            for c in channels
        ):
            candidate['ledgerNote'] = f'{source_channel} 402/额度不足，自动落到 {candidate["label"]}'
            return candidate
    return None


def _source_channel(rec, meta):
    ch = order.channel_of(meta.get('to'), meta.get('model'))
    if ch:
        return ch
    return order.executor_of_route(rec.get('route') or rec.get('model'))


def _channel_candidate_ok(orders, now, source_channel, codex_full=False):
    def check(name):
        cand = routing.CANDIDATES[name]
        to = cand['to']
        channels = [cand.get('channel') or order.TO_EXECUTOR[to], *({'claude': ['claude-api']}.get(to, [])), '全局']
        if source_channel and source_channel in channels:
            return False, '与不可用通道相同'
        if to == 'gpt' and codex_full:
            return False, 'Codex 用量已满'
        for ch in channels:
            item = orders.get(ch)
            if item and (item.bad_until or (item.active(now) and item.state == '停用')):
                return False, f'调遣令停用 {item.executor}'
        return True, ''
    return check


def _channel_unavailable_eligible(rec, meta, rows, orders, now):
    if not _common_eligible(rec, meta, rows, orders, now):
        return False
    if rec.get('brief', {}).get('channelUnavailable') is not True:
        return False
    return rec.get('failureSignal', {}).get('code') in ('channel-unavailable', 'quota')


CODEX_POLICY_CODES = frozenset((
    'cyberPolicy', 'cyber_policy',
    'bioPolicy', 'bio_policy',
    'policyCapacityUnavailable', 'policy_capacity_unavailable',
    'misalignmentPolicyViolation', 'misalignment_policy_violation',
))


def _codex_signal(rec):
    signal = rec.get('failureSignal') or {}
    family = rec.get('family')
    if not ((family == 'terra' and rec.get('terraDispatch') or family == 'sol' and rec.get('solDispatch'))
            and signal.get('source') == 'code-runner' and signal.get('codexErrorCode')):
        return None
    if (family == 'sol' and signal.get('code') == 'refusal' and signal.get('codexPolicy') is True
            and signal.get('codexErrorCode') in CODEX_POLICY_CODES):
        return 'policy'
    reason = signal.get('codexAvailability')
    if reason == signal.get('code') and reason in ('capacity', 'quota', 'channel-unavailable'):
        return reason
    return None


def _codex_candidate(rec, rows, orders, now, codex_full, *, root=None, current_run=None):
    reason = _codex_signal(rec)
    if (codex_full or not reason or rec.get('status') != 'failed' or rec.get('stopped') or not rec.get('taskId') or
        not rec.get('dispatchAttempt') or rec.get('resumedFrom') or rec.get('autoFallbackFrom') or
        rec.get('brief', {}).get('toolCalls') != 0):
        return None
    if any(r.get('taskId') == rec['taskId'] and r.get('autoFallbackFrom') for r in rows):
        return None
    if root is not None:
        try:
            admission = json.loads(_admission_path(root, rec['taskId']).read_text())
        except (OSError, ValueError):
            admission = {}
        if admission.get('stopped'):
            return None
        prior_target = admission.get('autoFallbackRun')
        if prior_target and (not current_run or prior_target != current_run or admission.get('autoFallbackSource') != rec.get('runId')):
            return None
    source = rec['family']
    target = 'sol' if source == 'terra' else 'astra'
    for name in ('全局', 'codex', *(['astra'] if target == 'astra' else [])):
        item = orders.get(name)
        if item and (item.bad_until or item.effective_state(now) == '停用'):
            return None
    detail = {'capacity': '容量故障', 'quota': '额度不可用', 'channel-unavailable': '模型不可用', 'policy': '安全拦截'}[reason]
    code = rec['failureSignal']['codexErrorCode']
    return {**routing.CANDIDATES[target], 'codexFallback': True, 'codexErrorCode': code,
            'reason': 'model' if reason == 'channel-unavailable' else reason,
            'ledgerNote': f'{source.title()} {detail}（{code}），自动改派 {target.title()}（原运行编号 {rec["runId"]}）'}


def select(rec, meta, rows, orders, now, *, live_rows=None, codex_full=False, root=None, current_run=None):
    # Codex（Terra/Sol/Astra）均属于点名执行者，绝不自动改派（安全拦截与失败原样上报）。
    if rec.get('terraDispatch') or rec.get('solDispatch'):
        return None
    if not _common_eligible(rec, meta, rows, orders, now):
        return None
    legacy = _legacy_gateway_402(rec, meta, orders, now)
    if legacy:
        return legacy
    if _is_explicit_route(rec, meta):
        return None
    if not _channel_unavailable_eligible(rec, meta, rows, orders, now):
        return None
    source_channel = _source_channel(rec, meta)
    if not source_channel or source_channel in ('gemini-app', 'jev'):
        return None
    task_info = executor_caps.classify_task(meta)
    cand_name, reason_tag, _ = executor_caps.pick_disabled_candidate(
        live_rows or [],
        _channel_candidate_ok(orders, now, source_channel, codex_full=codex_full),
        source_channel=source_channel,
        task_info=task_info,
        exclude_run_id=rec.get('runId'),
    )
    if not cand_name:
        return None
    cand = dict(routing.CANDIDATES[cand_name])
    target_key = executor_caps.candidate_cap_key(cand_name)
    target_label = executor_caps.EXECUTOR_CAPS.get(target_key, {}).get('label') or cand['label']
    cand['ledgerNote'] = f'{source_channel} 不可用，自动改派到 {target_label}（原因：{reason_tag or "负载"}）'
    return cand


def _eligible_candidates(rec, meta, rows, orders, now, *, codex_full=False, root=None, current_run=None):
    if rec.get('terraDispatch') or rec.get('solDispatch'):
        return []
    if not _common_eligible(rec, meta, rows, orders, now):
        return []
    out = []
    legacy = _legacy_gateway_402(rec, meta, orders, now)
    if legacy:
        out.append(legacy)
    if not _is_explicit_route(rec, meta) and _channel_unavailable_eligible(rec, meta, rows, orders, now):
        source_channel = _source_channel(rec, meta)
        if source_channel and source_channel not in ('gemini-app', 'jev'):
            task_info = executor_caps.classify_task(meta)
            names = executor_caps.eligible_disabled_candidates(
                _channel_candidate_ok(orders, now, source_channel, codex_full=codex_full),
                source_channel=source_channel,
                task_info=task_info,
            )
            for name in names:
                out.append(routing.CANDIDATES[name])
    return out


def root_path():
    return Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')


def _admission_path(root, task_id):
    key = hashlib.sha256(task_id.encode()).hexdigest()
    return root / '.task-admission' / (key + '.json')


def _load_state(run_id, current_run=None):
    root = root_path()
    rec = json.loads((root / (run_id + '.json')).read_text())
    if (root / (run_id + '.stop')).exists() or not rec.get('admissionReleased'):
        return root, rec, None, None, None, None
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
    try:
        orders, invalid = order.load(now=now)
    except FileNotFoundError:
        orders, invalid = {}, 0
    return root, rec, meta, rows, (None if invalid else orders), now


def current_candidate(run_id, current_run=None):
    root, rec, meta, rows, orders, now = _load_state(run_id, current_run)
    if orders is None:
        return rec, None
    live_rows = executor_caps.live_queue_rows(root)
    codex_full = _codex_quota_blocked(root)
    return rec, select(rec, meta, rows, orders, now, live_rows=live_rows, codex_full=codex_full, root=root, current_run=current_run)


def _matches_candidate(meta, candidate):
    return (meta.get('to') == candidate['to'] and
            (meta.get('model') or None) == candidate.get('model') and
            (not candidate.get('flag') or routing.identity(meta) == candidate['flag']) and
            (not candidate.get('tier') or meta.get('tier') == candidate['tier']))


def check_admission(run_id, brief, current_run=None):
    root, rec, first_meta, rows, orders, now = _load_state(run_id, current_run)
    if orders is None or rec.get('briefPath') != brief:
        return False
    candidates = _eligible_candidates(rec, first_meta, rows, orders, now, codex_full=_codex_quota_blocked(root), root=root, current_run=current_run)
    if not candidates:
        return False
    meta = json.loads(Path(brief).with_suffix('.json').read_text())
    if meta.get('task_id') != rec.get('taskId') or meta.get('attemptId') == (rec.get('dispatchAttempt') or rec.get('firstAttemptId')):
        return False
    return any(_matches_candidate(meta, cand) for cand in candidates)


def _record_unavailable_order(rec, root):
    sig = rec.get('failureSignal')
    if not isinstance(sig, dict) or sig.get('code') not in ('quota', 'channel-unavailable'):
        return None
    codex_quota = None
    try:
        codex_quota = json.loads((root / 'codex-quota.json').read_text())
    except (OSError, ValueError):
        pass
    try:
        return order.auto_record({
            'runId': rec.get('runId'),
            'name': rec.get('name'),
            'route': rec.get('route') or rec.get('model'),
            'finishedAt': rec.get('finishedAt'),
            'failureSignal': sig,
            'codexQuota': codex_quota,
        })
    except Exception:
        return None


def main(run_id):
    if not re.fullmatch(r'[\w-]+', run_id):
        raise ValueError('invalid run id')
    root = root_path()
    marker = root / (run_id + '.auto-fallback')
    try:
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return
    state = {'source': run_id, 'pid': os.getpid(), 'state': 'starting'}
    def save():
        temp = marker.with_name(marker.name + f'.{os.getpid()}.tmp')
        temp.write_text(json.dumps(state, ensure_ascii=False) + '\n')
        os.replace(temp, marker)
    with os.fdopen(fd, 'w') as stream:
        json.dump(state, stream)
    try:
        raw_rec = json.loads((root / (run_id + '.json')).read_text())
        recorded = None if _codex_signal(raw_rec) else _record_unavailable_order(raw_rec, root)
        if recorded:
            state['orderRecord'] = recorded
            save()
        rec, candidate = current_candidate(run_id)
        path = Path(rec['briefPath'])
        meta = json.loads(path.with_suffix('.json').read_text())
        if not candidate or meta.get('attemptId') != (rec.get('dispatchAttempt') or rec.get('firstAttemptId')):
            state['state'] = 'skipped'
            save()
            return
        if candidate.get('codexFallback'):
            admission_path = _admission_path(root, rec['taskId'])
            admission = json.loads(admission_path.read_text())
            if admission.get('autoFallbackRun') or admission.get('lastRun') != run_id or admission.get('stopped'):
                state['state'] = 'skipped'
                save()
                return
        state['candidate'] = candidate['label']
        if candidate.get('codexFallback'):
            state.update(reason=candidate['reason'], codexErrorCode=candidate['codexErrorCode'])
        if candidate.get('ledgerNote'):
            state['rerouteReason'] = candidate['ledgerNote']
        save()
        reason_text = '通道不可用自动改派' if rec.get('brief', {}).get('channelUnavailable') and not rec.get('brief', {}).get('firstRequest402') else '402 自动换线'
        if candidate.get('codexFallback'):
            source = rec['family'].title()
            target = candidate['flag'].title()
            detail = '安全拦截' if candidate['reason'] == 'policy' else '通道故障'
            reason_text = f'{source} {detail}自动改派 {target}'
        args = [sys.executable, str(Path(__file__).with_name('fleet-go.py')), 'relaunch', str(path), '--to', candidate['to'], '--on', 'local', '--local-reason', reason_text, '--keep-brief']
        if candidate.get('model'):
            args += ['--model', candidate['model']]
        if candidate.get('effort') == 'xhigh':
            args.append('--xhigh')
        if candidate.get('tier'):
            args += ['--tier', candidate['tier']]
        if candidate.get('flag'):
            args.append('--' + candidate['flag'])
        env = dict(os.environ)
        for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DETACHED_BATCH', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'FLEET_DISPATCH_ATTEMPT', 'FLEET_DISPATCH_TASK', 'FLEET_LAUNCH_META_PATH', 'FLEET_REROUTE_REASON'):
            env.pop(key, None)
        env['FLEET_AUTO_FALLBACK_SOURCE'] = run_id
        env.pop('FLEET_DEFAULT_NO_WAIT', None)
        # 新单一发未答信号就返回会把退出码 0 写成换线终态。这里必须阻塞到新单真正结束。
        env['FLEET_NO_WAKE_ON_ASK'] = '1'
        if candidate.get('ledgerNote'):
            env['FLEET_REROUTE_REASON'] = str(candidate['ledgerNote'])
        # The admission lock revalidates this source and target before any worker starts.
        result = subprocess.run(args, env=env, check=False)
        if candidate.get('codexFallback'):
            admission = json.loads(admission_path.read_text())
            if admission.get('autoFallbackSource') == run_id:
                state['target'] = admission['autoFallbackRun']
                try:
                    target = json.loads((root / (state['target'] + '.json')).read_text())
                except (OSError, ValueError):
                    target = {}
                if target.get('status'):
                    signal = target.get('failureSignal') or {}
                    state['targetTerminal'] = {'status': target['status'],
                                               'failureCode': signal.get('code'),
                                               'codexErrorCode': signal.get('codexErrorCode')}
            else:
                state['state'] = 'skipped'
                save()
                return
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
