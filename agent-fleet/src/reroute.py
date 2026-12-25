"""排队单自动改道：queued 阶段排在不可用执行者上的单，按换手顺位改派。

规则唯一出处：skill/references/operations.md。这里只做三件事：
- decide <runId>：监督器排队时调用；执行者不可用且有可用候选就输出 JSON（退出码 0），否则退出码 1。
- handoff <runId>：监督器把原单记为 stopped 后后台调用；在 brief 写一行改道记录，用 fleet-go relaunch 改派，
  跟到新单结束后把同一行补进报告（执行者覆盖报告时不丢）。
- scan：巡检用，列出全机 queued 单的排队时长、执行者是否不可用及候选。
只改未点名（自动选人）单的 queued 等待阶段；点名执行者或模型的单绝不自动改道。
"""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from codex_quota import parse_instant, read_credits, read_quota
import executor_caps
import order
import routing

# 同一执行者最近这么多张终态单都报额度、402 或鉴权失败，视为不可用。
RECENT_FAILS = 2
RECENT_WINDOW_S = 6 * 3600
FAIL_CODES = ('quota', 'auth', 'channel-unavailable')
QUEUE_STALE_MS = 15 * 60_000


def runs_root():
    return Path(os.environ.get('AGENT_FLEET_RUNS_DIR') or Path.home() / '.agent-fleet/runs')


def read(path):
    try:
        value = json.loads(Path(path).read_text())
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def executor_of(model, to=None):
    """队列行或运行记录的 model（路由名）归到调遣令执行者；认不出时按 brief 的 --to。"""
    if to == 'gemini':
        text = str(model or '')
        if text.startswith('apily-'):
            return 'apily'
        if text.startswith('bailian-'):
            return 'bailian'
        if order.is_agy_claude_model(text):
            return 'agy-claude'
        return 'gemini-sub'
    found = order.executor_of_route(model)
    if found:
        return found
    if to == 'claude':
        return 'claude-api'  # Legacy briefs may lack the explicit API route.
    return order.TO_EXECUTOR.get(to)


def codex_quota_full(root):
    if read_credits():
        return None  # 积分开关已开：额度快照满了也照常用 Codex（真报额度/402 的失败仍由 recent_failures 与调遣令拦）
    quota = read_quota(root)
    if not quota:
        return None
    resets = float(quota.get('resetsAt') or 0)
    if resets and resets * 1000 <= time.time() * 1000:
        return None
    limit = os.environ.get('FLEET_CODEX_QUOTA_LIMIT') or ('90' if os.environ.get('FLEET_STRICT') == '1' else '')
    used = float(quota.get('usedPercent') or 0)
    if used >= 100 or (limit and used > float(limit)):
        when = datetime.datetime.fromtimestamp(resets).astimezone().isoformat(timespec='minutes') if resets else '未知'
        return f'Codex 用量已满（{used:.0f}%，重置于 {when}）'
    return None


def recent_failures(root, now_s=None, credits=None):
    """{执行者: 原因}：最近连续 RECENT_FAILS 张终态单都报额度/402/鉴权失败的执行者。
    积分开关打开之前就结束的 Codex 失败不算（打开开关就是在宣告额度状况变了）；开关之后的失败照算。"""
    now_s = now_s or time.time()
    codex_since = parse_instant((credits or {}).get('setAt')) if credits else None
    rows = []
    try:
        entries = list(os.scandir(root))
    except OSError:
        return {}
    for entry in entries:
        name = entry.name
        if not name.endswith('.json') or name.count('.') != 1:
            continue
        try:
            if now_s - entry.stat().st_mtime > RECENT_WINDOW_S:
                continue
        except OSError:
            continue
        rec = read(entry.path)
        if not rec or rec.get('status') not in ('done', 'failed', 'blocked') or not rec.get('finishedAt'):
            continue
        executor = executor_of(rec.get('route') or rec.get('model'))
        if executor == 'codex' and codex_since:
            finished_at = parse_instant(rec['finishedAt'])
            if finished_at and finished_at < codex_since:
                continue
        if executor:
            rows.append((str(rec['finishedAt']), executor, rec))
    found = {}
    by_executor = {}
    for finished, executor, rec in sorted(rows, reverse=True):
        by_executor.setdefault(executor, []).append(rec)
    for executor, recs in by_executor.items():
        last = recs[:RECENT_FAILS]
        if len(last) < RECENT_FAILS:
            continue
        signals = [r.get('failureSignal') or {} for r in last]
        if all(r.get('status') != 'done' and (s.get('code') in FAIL_CODES or s.get('httpStatus') == 402) for r, s in zip(last, signals)):
            codes = '、'.join(sorted({str(s.get('httpStatus') or s.get('code')) for s in signals}))
            found[executor] = f'最近 {RECENT_FAILS} 单连续报额度/鉴权失败（{codes}）'
    return found


class Availability:
    """一次快照：调遣令、Codex 用量、近期失败。"""

    def __init__(self, root=None, now=None):
        self.root = root or runs_root()
        self.now = now or order.now_local()
        try:
            self.orders, _ = order.load(order.order_path(), self.now)
        except (OSError, order.OrderError, UnicodeDecodeError):
            self.orders = {}
        self.codex = codex_quota_full(self.root)
        self.failing = recent_failures(self.root, credits=read_credits())

    def blocked(self, executor):
        if not executor:
            return None
        item = self.orders.get(executor)
        if item and item.active(self.now) and item.state == '停用':
            return f'调遣令停用 {executor}（有效至 {item.until_raw or order.NO_LIMIT}）'
        if executor == 'codex' and self.codex:
            return self.codex
        return self.failing.get(executor)

    def global_stopped(self):
        item = self.orders.get('全局')
        return bool(item and item.active(self.now) and item.state == '停用')

    def candidate_ok(self, name, source):
        candidate = routing.CANDIDATES[name]
        to = candidate['to']
        channels = [candidate.get('channel') or order.TO_EXECUTOR[to]]
        if source in channels:
            return False, '与原执行者同一通道'
        if self.global_stopped():
            return False, '调遣令全局停用'
        for channel in channels:
            reason = self.blocked(channel)
            if reason:
                return False, reason
        return True, ''


def chain_for(meta):
    stage = meta.get('stage') or ('review' if meta.get('for') else None)
    if stage not in routing.STAGES:
        stage = None
    chain, _ = routing.stage_chain(stage)
    return chain


def decide(run_id, avail=None):
    """返回 {source, reason, candidate, ...}；排队中但执行者可用且未超限时返回 None。
    执行者不可用或 Neon 排队超限但没有可用候选时 candidate 为 None（交巡检报出）。"""
    root = runs_root()
    row = read(root / f'{run_id}.queue.json')
    if not row or row.get('state') != 'queued':
        return None
    rec = read(root / f'{run_id}.json') or {}
    brief = row.get('briefPath') or rec.get('briefPath')
    meta = read(Path(brief).with_suffix('.json')) if brief else None
    if (row.get('overflowFrom') or rec.get('overflowFrom') or rec.get('autoFallbackFrom')
            or (meta or {}).get('dispatch_rerouted') or (meta or {}).get('order_override')):
        return None
    explicit = row.get('explicitRoute')
    if explicit is None:
        explicit = rec.get('explicitRoute')
    if explicit is None and isinstance(meta, dict) and 'explicit_route' in meta:
        explicit = meta.get('explicit_route')
    if explicit is not False:
        return None  # 点名执行者或模型的单绝不排队改道
    to = (meta or {}).get('to')
    model = row.get('model') or rec.get('model')
    source = executor_of(model, to)
    avail = avail or Availability(root)
    reason = avail.blocked(source)
    overflow = False
    cap_label = None
    live_rows = None
    if not reason:
        cap_key = executor_caps.cap_key_of_model(model)
        cap = executor_caps.executor_cap(cap_key) if cap_key else None
        task_info = executor_caps.classify_task(meta, {'review': row.get('review')})
        if cap and cap.get('overflowReroute') and not task_info.get('hintOnly'):
            live_rows = executor_caps.live_queue_rows(root)
            counts = executor_caps.inflight_counts(live_rows)
            my = counts.get(cap_key, {'running': 0, 'queued': 0, 'inflight': 0})
            same_queued = sorted(
                [r for r in live_rows if r.get('state') == 'queued' and executor_caps.cap_key_of_row(r) == cap_key],
                key=lambda r: (float(r.get('createdAt') or 0), str(r.get('runId') or '')),
            )
            pos = next((i for i, r in enumerate(same_queued) if r.get('runId') == run_id), -1)
            if my['inflight'] > cap['maxInflight'] and my['running'] + pos >= cap['maxInflight']:
                reason = f'{cap["label"]} 超限（在途 {my["inflight"]}/{cap["maxInflight"]}：在跑 {my["running"]}、排队 {my["queued"]}）'
                overflow = True
                cap_label = cap['label']
                source_cap_key = cap_key
    if not reason:
        return None
    result = {'runId': run_id, 'name': row.get('name'), 'source': source, 'model': row.get('model'), 'reason': reason, 'candidate': None, 'skipped': []}
    if source == 'gemini-app':
        result['skipped'].append('桌面任务固定 Carbon，不自动改派')
        return result
    if not meta or not brief or not Path(brief).is_file():
        result['skipped'].append('没有 fleet-go brief，无法自动改派')
        return result
    if (root / f'{run_id}.stop').exists():
        return None
    if overflow:
        name, reason_tag, skipped = executor_caps.pick_overflow_candidate(
            live_rows or [],
            lambda n: avail.candidate_ok(n, source),
            source_key=source_cap_key,
            task_info=task_info,
            exclude_run_id=run_id,
        )
        if not name:
            return None
    else:
        live_rows = executor_caps.live_queue_rows(root)
        counts = executor_caps.inflight_counts(live_rows, exclude_run_id=run_id)

        def candidate_with_space(name):
            ok, why = avail.candidate_ok(name, source)
            if not ok:
                return ok, why
            return target_has_space(name, counts)

        reason_tag = None
        task_info = executor_caps.classify_task(meta, {'review': row.get('review')})
        if task_info.get('kind') == 'review':
            name, reason_tag, skipped = executor_caps.pick_disabled_candidate(
                live_rows,
                candidate_with_space,
                source_channel=source,
                task_info=task_info,
                exclude_run_id=run_id,
            )
        else:
            name, skipped = routing.pick(chain_for(meta), candidate_with_space)
    result['skipped'] = [f'{routing.CANDIDATES[n]["label"]}：{why}' for n, why in skipped if n in routing.CANDIDATES]
    if name:
        result['candidate'] = {'name': name, **routing.CANDIDATES[name]}
        target_label = executor_caps.EXECUTOR_CAPS.get(
            next((k for k, v in executor_caps.CAP_TO_CANDIDATE.items() if v == name), ''),
            {},
        ).get('label', result['candidate']['label'])
        if overflow and cap_label:
            result['ledgerNote'] = f'{cap_label} 超限改派到 {target_label}（原因：{reason_tag or "负载"}）'
        elif reason_tag:
            result['ledgerNote'] = f'{source} 已停用，改派到 {target_label}（原因：{reason_tag}）'
    return result


def target_has_space(name, counts):
    key = executor_caps.candidate_cap_key(name)
    if key:
        inflight = counts.get(key, {}).get('inflight', 0)
        limit = executor_caps.executor_max_inflight(key)
        if inflight >= limit:
            return False, f'达到在途上限（{inflight}/{limit}）'
    return True, ''


def confirm_target(run_id, name):
    """Re-read capacity after selection, immediately before the source can stop."""
    if not re.fullmatch(r'[\w-]+', run_id) or name not in routing.CANDIDATES:
        return False, '改派目标无效'
    if routing.CANDIDATES[name]['to'] == 'claude':
        binary = Path(__file__).resolve().parent.parent / 'bin' / 'fleet'
        try:
            ready = subprocess.run([binary, 'claude-sub-ready'], timeout=12,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ready = False
        if not ready:
            return False, 'Claude 订阅就绪探测未通过'
    root = runs_root()
    row = read(root / f'{run_id}.queue.json')
    if not row or row.get('state') != 'queued' or (root / f'{run_id}.stop').exists():
        return False, '原任务已离开队列'
    counts = executor_caps.inflight_counts(executor_caps.live_queue_rows(root), exclude_run_id=run_id)
    return target_has_space(name, counts)


def guarded_decision(run_id):
    decision = decide(run_id)
    candidate = (decision or {}).get('candidate')
    if candidate:
        ok, reason = confirm_target(run_id, candidate['name'])
        if not ok:
            decision['candidate'] = None
            decision['skipped'].append(f'{candidate["label"]}：{reason}')
    return decision


def record_line(decision, run_id):
    cand = decision['candidate']
    return (f'排队改道：原执行者 {decision["source"]}（{decision.get("model") or "?"}）→ 新执行者 {cand["label"]}；'
            f'原因：{decision["reason"]}；原 runId {run_id}。')


def relaunch_args(brief, cand):
    args = [sys.executable, str(Path(__file__).with_name('fleet-go.py')), 'relaunch', str(brief), '--to', cand['to'],
            '--on', 'local', '--local-reason', '已在 Mini 本机运行', '--keep-brief']
    if cand.get('model'):
        args += ['--model', cand['model']]
    if cand.get('effort') == 'xhigh':
        args.append('--xhigh')
    if cand.get('tier'):
        args += ['--tier', cand['tier']]
    if cand.get('flag'):
        args.append('--' + cand['flag'])
    return args


def insert_line(path, line):
    text = path.read_text()
    if line in text:
        return
    lines = text.splitlines(keepends=True)
    path.write_text(''.join(lines[:2]) + '\n' + line + '报告「偏差」节照抄这一行。\n' + ''.join(lines[2:]))


def append_report(report, line, extra=''):
    """执行者已照抄这一行就不再追加；否则补一行（带新 runId）。"""
    if not report:
        return
    path = Path(report)
    try:
        text = path.read_text() if path.exists() else ''
    except OSError:
        return
    if line in text:
        return
    with path.open('a') as stream:
        stream.write(('\n' if text and not text.endswith('\n') else '') + f'\n- {line}{extra}\n')


def handoff(run_id):
    if not re.fullmatch(r'[\w-]+', run_id):
        raise ValueError('invalid run id')
    root = runs_root()
    marker = root / f'{run_id}.auto-fallback'
    try:
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return 0
    state = {'source': run_id, 'pid': os.getpid(), 'state': 'starting', 'kind': 'queue-reroute'}

    def save():
        temp = marker.with_name(marker.name + f'.{os.getpid()}.tmp')
        temp.write_text(json.dumps(state, ensure_ascii=False) + '\n')
        os.replace(temp, marker)
    with os.fdopen(fd, 'w') as stream:
        json.dump(state, stream)
    try:
        rec = read(root / f'{run_id}.json') or {}
        decision = rec.get('reroute') or {}
        cand = decision.get('candidate')
        brief = Path(rec.get('briefPath') or '')
        if not cand or not brief.is_file() or (root / f'{run_id}.stop').exists():
            state['state'] = 'skipped'
            save()
            return 1
        line = record_line(decision, run_id)
        state.update(candidate=cand['label'], line=line)
        save()
        insert_line(brief, line)
        env = dict(os.environ)
        for key in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID', 'FLEET_DETACHED_BATCH', 'CLAUDECODE',
                    'CLAUDE_CODE_ENTRYPOINT', 'FLEET_DISPATCH_ATTEMPT', 'FLEET_DISPATCH_TASK', 'FLEET_LAUNCH_META_PATH', 'FLEET_AUTO_FALLBACK_SOURCE', 'FLEET_REROUTE_REASON'):
            env.pop(key, None)
        if decision.get('ledgerNote'):
            env['FLEET_REROUTE_REASON'] = str(decision['ledgerNote'])
        # 同上：未答信号不是新单终态，不能在这里提前写报告。
        env['FLEET_NO_WAKE_ON_ASK'] = '1'
        env['FLEET_DEFAULT_NO_WAIT'] = '0'
        env['FLEET_QUEUE_REROUTE'] = '1'
        started = int(time.time() * 1000)
        proc = subprocess.Popen(relaunch_args(brief, cand), env=env, stdin=subprocess.DEVNULL)
        # 记下新 runId，方便 fleet status / 报告追溯；只在启动后短时间内找，不长轮询。
        def fresh_rows():
            for entry in os.scandir(root):
                try:
                    if entry.name.endswith('.queue.json') and entry.stat().st_mtime * 1000 >= started - 1000:
                        yield read(entry.path)
                except OSError:
                    continue
        for _ in range(120):
            hit = next((r for r in fresh_rows() if r and r.get('briefPath') == str(brief)
                        and r.get('createdAt', 0) >= started and r.get('runId') != run_id), None)
            if hit:
                state['target'] = hit['runId']
                save()
                break
            if proc.poll() is not None:
                break
            time.sleep(1)
        code = proc.wait()
        state.update(state='finished', exitCode=code)
        save()
        meta = read(brief.with_suffix('.json')) or {}
        append_report(meta.get('report') or rec.get('reportPath'), line, f' 新 runId {state["target"]}。' if state.get('target') else '')
        return code
    except Exception:
        state['state'] = 'error'
        save()
        raise


def scan():
    """巡检用：全机 queued 单，附排队时长、执行者不可用原因与候选。"""
    root = runs_root()
    avail = Availability(root)
    now_ms = time.time() * 1000
    out = []
    for path in root.glob('*.queue.json'):
        row = read(path)
        if not row or row.get('state') != 'queued':
            continue
        queued_ms = max(0, now_ms - float(row.get('createdAt') or now_ms))
        decision = decide(row['runId'], avail)
        if not decision and queued_ms < QUEUE_STALE_MS:
            continue
        out.append({'runId': row['runId'], 'name': row.get('name'), 'model': row.get('model'), 'queuedMs': int(queued_ms),
                    'blocked': (decision or {}).get('reason'), 'source': (decision or {}).get('source'),
                    'candidate': ((decision or {}).get('candidate') or {}).get('label'), 'skipped': (decision or {}).get('skipped', [])})
    return sorted(out, key=lambda r: -r['queuedMs'])


if __name__ == '__main__':
    try:
        action = sys.argv[1]
        if action == 'decide':
            result = guarded_decision(sys.argv[2])
            print(json.dumps(result, ensure_ascii=False) if result else '')
            sys.exit(0 if result else 1)
        if action == 'confirm':
            sys.exit(0 if confirm_target(sys.argv[2], sys.argv[3])[0] else 1)
        if action == 'handoff':
            sys.exit(handoff(sys.argv[2]))
        if action == 'scan':
            print(json.dumps(scan(), ensure_ascii=False))
            sys.exit(0)
        raise ValueError('用法：reroute.py decide|handoff <runId> | scan')
    except Exception as error:
        print('排队改道未执行：' + type(error).__name__ + ': ' + str(error)[:200], file=sys.stderr)
        sys.exit(2)
