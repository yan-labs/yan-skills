"""Local incident counters. Never persist free text from the ledger or mailbox."""
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import re
import sqlite3
import subprocess

DAY = 86400
ZONE = timezone(timedelta(hours=8))
ORDER = '先删环节 → 让程序管 → 改旧规则 → 最后才新增。通读精简，字数或条数增加须另起一行写“增长理由：具体原因”。'
LABEL = dict(silent='静默超时', zombie='监督与执行进程同时消失', partial='部分完成与失败回执冲突',
             signals='同单信号密集', repeated='重复裁定请求', auth='开工后缺授权', inputs='开工后缺资料',
             rework='返工超过两轮', idle='无人处置超过半小时', false_alarm='明确误报',
             protected='涉及受保护事项', empty='执行结果为空')
ADVICE = {'auth', 'protected'}
ID = re.compile(r'[A-Za-z0-9_-]{1,110}')


def stamp(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def records(root, start, end, line=None):
    events = defaultdict(Counter)
    mailbox = root/'watch/mailbox.sqlite3'
    if mailbox.exists():
        db = sqlite3.connect(mailbox.as_uri()+'?mode=ro', uri=True)
        try:
            for rid, kind, msg in db.execute("""SELECT run,kind,summary FROM events
                WHERE kind IN ('ask','stall','dispatch-reminder') AND unixepoch(at) BETWEEN ? AND ?""", (int(start), int(end))):
                if kind in ('stall','dispatch-reminder'):
                    events[rid][kind] += 1
                elif msg.startswith(('challenge：', 'resource：', 'decision：')):
                    events[rid]['signals'] += 1
                    if msg.startswith('decision：'):
                        events[rid][('decision', msg.strip())] += 1
        finally:
            db.close()
    dirs = [root/'runs', *root.glob('runs-archive-*')]
    seen, parents = {}, {}
    with (root/'ledger.jsonl').open() as f:
        for raw in f:
            if not raw.endswith('\n'):
                break
            r = json.loads(raw)
            rid = r['runId']
            if not ID.fullmatch(rid) or not r.get('finishedAt'):
                continue
            at = stamp(r['finishedAt'])
            if not start <= at <= end:
                continue
            if line and not r.get('line'):
                for folder in dirs:
                    file = folder/(rid+'.json')
                    if file.is_file():
                        r['line'] = json.loads(file.read_text()).get('line')
                        break
            if line and r.get('line') != line:
                continue
            e = events[rid]
            report = Path(r.get('report') or '/').expanduser()
            if report.suffix == '.md' and report.resolve().is_relative_to(root/'reports'):
                meta = report.with_suffix('.brief.json')
                if meta.is_file():
                    parent = json.loads(meta.read_text()).get('rework_of')
                    if parent:
                        parents[r.get('name')] = parent
            name = r.get('name')
            chain = set()
            while name in parents and name not in chain:
                chain.add(name)
                name = parents[name]
            causes = set()
            why = r.get('failureReason')
            evidence = str(r.get('failureEvidence') or '')
            summary = str(r.get('conclusionSummary') or '')
            if why in ('zombie', 'empty-result'):
                causes.add('zombie' if why == 'zombie' else 'empty')
            if why == 'timeout' and 'agy 超时 1200 秒' in evidence and not e['stall']:
                causes.add('silent')
            if summary.startswith('部分完成') and r.get('verdict') == 'fail':
                causes.add('partial')
            if r.get('status') in ('blocked','failed') and re.search(
                    '未授权|缺少授权|超出本单|授权不足|未获授权|无写权限|缺写权限|授权(?:和试点身份)?缺口|无.{0,6}写授权|另开具备线上授权|授权只含|授权仍限', summary + evidence):
                causes.add('auth')
            if r.get('status') in ('failed','blocked') and re.search('缺少.{0,10}(?:输入|资料|附件|原始文件|清单|素材|数据源)|未提供(?:文件|素材|附件)', summary + evidence):
                causes.add('inputs')
            if e['signals'] >= 5:
                causes.add('signals')
            if any(n > 1 for k, n in e.items() if isinstance(k, tuple)):
                causes.add('repeated')
            if (r.get('reworkRound') or 0) > 2 or len(chain) > 2:
                causes.add('rework')
            if r.get('falseAlarm') or re.search(r'(?:确认|判定为|确为)误报', summary):
                causes.add('false_alarm')
            waste = max(r.get('unattendedSec') or 0, r.get('wastedSec') or 0)
            if e['dispatch-reminder'] or (r.get('unattendedSec') or 0) > 1800:
                causes.add('idle')
            if why == 'no-progress' and r.get('noProgress') and not r.get('toolCalls'):
                waste = max(waste, (r.get('activeMs') or 0)/1000)
                if waste > 1800:
                    causes.add('idle')
            if 'auth' in causes:
                causes = {'auth'}
            if causes and re.search('〔用户定〕|安全拦截|付费|付款|验收标准|自身门槛|授权规则', summary + evidence):
                causes = {'protected'}
            seen[rid] = (at, sorted(causes), int(waste), e['signals'])
    return seen


def scan(state, rows, now, others=()):
    samples = state.setdefault('samples', {})
    cases = state.setdefault('cases', {})
    today = datetime.fromtimestamp(now, ZONE).date().isoformat()
    if state.get('date') != today:
        state.update(date=today, opened=0)
    used = sum(s.get('opened', 0) for s in others if s.get('date') == today)
    pending = {k for s in others for k,c in s.get('cases', {}).items() if not c.get('closed')}
    groups = defaultdict(list)
    for rid, (at, causes, waste, signals) in sorted(rows.items(), key=lambda p:p[1][0]):
        if at > now:
            continue
        for cause in causes:
            samples.setdefault(cause, {})[rid] = [at, waste, signals]
            if at > now-7*DAY and at > cases.get(cause, {}).get('closed', 0):
                groups[cause].append(rid)
    for cause, ids in sorted(groups.items(), key=lambda p:-len(p[1])):
        old = cases.get(cause, {})
        if cause in pending or (old and not old.get('closed')):
            continue
        long = [i for i in ids if rows[i][2] > 3600]
        if len(ids) < 3 and not long:
            continue
        advice = cause in ADVICE
        if not advice and state['opened'] + used >= 3:
            continue
        state['opened'] += int(not advice)
        cases[cause] = dict(stage='建议交主对话' if advice else '待修', attempt=1,
                            evidence=list(dict.fromkeys(long + ids))[:3], count=len(ids), opened=now)
    return {k:len(v) for k,v in groups.items()}


def brief(cause, case):
    return (f"## 需求分析\n用户无法动手操作。{LABEL[cause]}共{case['count']}次，证据 " +
            ' '.join(case['evidence']) + '\n## 拆解\n查根因，' + ORDER +
            ('本次必须换做法。' if case['attempt'] > 1 else '') +
            '\n## 抽象\n只修这个原因。权限、授权、花钱、安全拦截、〔用户定〕、自身门槛和验收标准只提建议。'
            '\n## 许愿目标\n同类返工减少一万倍。验收：证据单逐件改善，旧样本无退步，另开会话只读检查。')


def size(project):
    chars = rules = 0
    for path in (Path(project)/'agent-fleet').rglob('*.md'):
        if 'node_modules' in path.parts or path.is_symlink():
            continue
        text = path.read_text()
        chars += len(re.sub(r'\s', '', text))
        rules += len(re.findall(r'^\s*(?:[-*+] |\d+[.)、] |\|[^|\n-])', text, re.M))
    return [chars, rules]


def compare(before, after, evidence):
    return (bool(evidence) and before.keys() == after.keys() and
            all(type(n) is int and n >= 0 for n in [*before.values(), *after.values()]) and
            all(after[i] <= n for i,n in before.items()) and
            all(i in before and after[i] < before[i] for i in evidence))


def follow(case, samples, now, installed):
    if case['stage'] in ('等主对话','低风险待合入') and installed:
        case.update(stage='回看', live=now, checks={})
    if case['stage'] != '回看':
        return
    start = case['live']
    for days in (1, 7):
        key = str(days)
        if now >= start+days*DAY and key not in case['checks']:
            before = sum(start-days*DAY < t <= start for t,*_ in samples.values())
            after = sum(start < t <= start+days*DAY for t,*_ in samples.values())
            case['checks'][key] = [before, after]
    if '7' not in case['checks']:
        return
    before, after = case['checks']['7']
    if not before and not after:
        case['stage'] = '缺基线，交主对话'
    elif after < before:
        case.update(stage='结案', closed=now)
    elif case['attempt'] == 1:
        ids = [i for i,(t,*_) in samples.items() if start < t <= start+7*DAY]
        case.update(stage='待修', attempt=2, evidence=ids[:3], count=after, previous=case['checks'])
    else:
        case['stage'] = '两次无效，交主对话'


def assess(config, project, samples):
    # The operator owns the offline scorer, outside the writable repair tree.
    if config.get('manifest'):
        from improve_replay import history
        results = history(Path.home()/'.agent-fleet', project, Path(config['manifest']))
        if set(results.values()) != {'一致'}:
            raise ValueError('历史自动接活重放未通过')
    probe = Path(config['probe']).resolve()
    if not Path(config['probe']).is_absolute() or probe.is_relative_to(project):
        raise ValueError('重放程序须独立于待修目录')
    scores = json.loads(subprocess.check_output([probe, project], input=json.dumps(samples),
                        text=True, timeout=45, stderr=subprocess.DEVNULL))
    if not isinstance(scores, dict) or set(scores) != {rid for group in samples.values() for rid in group}:
        raise ValueError('样本未全部重放')
    return scores


def digest(file):
    from hashlib import sha256
    return sha256(file.read_bytes()).hexdigest() if file.is_file() else None


def maintain(db, line, root, package, config, now, patrol, validate, linked_root, notify):
    group = db['lines'][line]
    state = group.setdefault('improve', {})
    tasks = group['tasks']
    due = state.get('due', 0)
    due_check = any(c['stage'] == '回看' and any(str(day) not in c['checks'] and
                    now >= c['live']+day*DAY for day in (1,7)) for c in state.get('cases',{}).values())
    if patrol or now >= due or due_check:
        rows = records(root, now-7*DAY, now, line)
        scan(state, rows, now, [g['improve'] for g in db['lines'].values()
                                if g is not group and 'improve' in g])
        if now >= due:
            state['due'] = now+DAY
    samples = state['samples']
    for cause, case in state['cases'].items():
        if case['stage'] in ('等主对话','低风险待合入','回看'):
            installed = digest(package/case['file']) == case['digest']
            follow(case, samples[cause], now, installed)
        if case['stage'] == '修复中':
            task = tasks[case['task']]
            if task.get('stop'):
                case['stage'] = '复核或执行中断，交主对话'
            elif task.get('done'):
                project = Path(task['plan']['project'])
                case['after'] = size(project)
                changed = digest(project/'agent-fleet'/case['file'])
                growth = any(a > b for a,b in zip(case['after'], case['before']))
                if growth and not task.get('justified'):
                    case['stage'] = '缺增长理由，交主对话'
                elif not changed or changed == case['original']:
                    case['stage'] = '未见有效改动，交主对话'
                else:
                    after = assess(config, project, case['exam'])
                    if compare(case['baseline'], after, case['evidence']):
                        low = config.get('allowLowRisk') is True and case['file'].endswith('.md')
                        case.update(stage='低风险待合入' if low else '等主对话', digest=changed)
                    else:
                        case['stage'] = '重放未过，交主对话'
                for key in ('exam','baseline'):
                    case.pop(key, None)
        if case.get('live') and now-case['live'] >= 30*DAY:
            last = max([case['live'], *[t for t,*_ in samples[cause].values()]])
            if now-last >= 30*DAY:
                if cause not in state.setdefault('prune', {}):
                    state['prune'][cause] = case['file']
                    notify(tasks[case['task']], '连续30天无同类记录，列入待删核查')
            else:
                state.get('prune', {}).pop(cause, None)
        if case.get('reported') != case['stage']:
            print(LABEL[cause], case['stage'], *case['evidence'], flush=True)
            if case.get('task'):
                notify(tasks[case['task']], case['stage'])
            elif '主对话' in case['stage']:
                name = f"advice-{cause}-{int(case['opened'])}"
                item = tasks.setdefault(name, dict(plan=dict(name=name, goal=LABEL[cause]), phase=0,
                                        since=now, line=line, done=True, completed=1))
                notify(item, case['stage'] + '，证据 ' + ' '.join(case['evidence']))
            case['reported'] = case['stage']
    deadline = min([state['due']] + [c['live']+n*DAY for c in state['cases'].values()
                   if c['stage']=='回看' for n in (1,7) if str(n) not in c['checks']])
    busy = any(c['stage']=='修复中' for g in db['lines'].values()
               for c in g.get('improve',{}).get('cases',{}).values())
    if busy or patrol:
        return deadline
    for cause, case in state['cases'].items():
        if case['stage'] != '待修' or cause in ADVICE:
            continue
        target = config.get('targets', {}).get(cause)
        if not target:
            continue
        project = Path(target['project']).resolve()
        path = target['file']
        file = project/'agent-fleet'/path
        if (not linked_root(project) or not re.fullmatch(r'(?:src|skill/references|docs)/[\w.-]+\.(?:mjs|py|md)', path)
                or file.resolve() != file or not file.is_file() or
                re.search('auth|guard|safety|improve|permission|approval|payment|billing|security|gate', path, re.I)
                or re.search('〔用户定〕|安全拦截|验收标准|授权|权限|付款|付费|充值|支付|approval|permission|\\bauth\\b', file.read_text())):
            case['stage'] = '受保护或范围不明，建议交主对话'
            continue
        if any(c.get('stage') in ('等主对话','低风险待合入') and
               tasks[c['task']]['plan']['project'] == str(project) for c in state['cases'].values()):
            continue
        name = f"improve-{cause}-{int(case['opened'])}-{case['attempt']}"
        body = brief(cause, case)
        plan = validate(dict(name=name, goal='修复派单流程的'+LABEL[cause], project=str(project),
                        writes=[str(file)], auth='local-commit', authorized=True, body=body,
                        reviewBody=body+'核实改动范围和增长理由。', maintenance=True))
        exam = json.loads(json.dumps(samples))
        baseline = assess(config, project, exam)
        if any(type(baseline[i]) is not int or baseline[i] <= 0 for i in case['evidence']):
            case['stage'] = '未复现，交主对话'
            continue
        case.update(stage='修复中', file=path, original=digest(file), task=name, before=size(project),
                    baseline=baseline, exam=exam)
        tasks[name] = dict(plan=plan, since=now, phase=0, line=line)
        break
    return deadline
