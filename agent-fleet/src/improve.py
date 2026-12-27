"""Local incident counters. Never persist free text from the ledger or mailbox."""
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import re
import sqlite3
import subprocess
from hashlib import sha256
from contextlib import closing
import mini
from worktree import git, worktree_path

DAY = 86400
ZONE = timezone(timedelta(hours=8))
ORDER = '先删环节 → 让程序管 → 改旧规则 → 最后才新增。通读精简，字数或条数增加须另起一行写“增长理由：具体原因”。'
LABEL = dict(silent='静默超时', zombie='监督与执行进程同时消失', partial='部分完成与失败回执冲突',
             signals='同单信号密集', repeated='重复裁定请求', auth='开工后缺授权', inputs='开工后缺资料',
             rework='返工超过两轮', idle='无人处置超过半小时', false_alarm='明确误报',
             protected='涉及受保护事项', empty='执行结果为空')
ADVICE = {'auth', 'protected'}
CLUES = dict(partial='仅记账，缺独立失败原因排除记录', signals='仅记账，缺实际唤醒和确认回执')
ID = re.compile(r'[A-Za-z0-9_-]{1,110}')


def digest(path):
    return sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def records(root, start, end, line=None):
    events = defaultdict(Counter)
    mailbox = root/'watch/mailbox.sqlite3'
    if mailbox.exists():
        with closing(sqlite3.connect(mailbox.as_uri()+'?mode=ro', uri=True)) as db:
            for rid, kind, msg in db.execute("""SELECT run,kind,summary FROM events
                WHERE kind IN ('ask','stall','dispatch-reminder') AND unixepoch(at) BETWEEN ? AND ?""", (int(start), int(end))):
                if kind in ('stall','dispatch-reminder'):
                    events[rid][kind] += 1
                elif msg.startswith(('challenge：', 'resource：', 'decision：')):
                    events[rid]['signals'] += 1
                    if msg.startswith('decision：'):
                        events[rid][('decision', msg.strip())] += 1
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
            at = datetime.fromisoformat(r['finishedAt'].replace('Z','+00:00')).timestamp()
            if not start <= at <= end:
                continue
            if line and not r.get('line'):
                file = next((d/(rid+'.json') for d in dirs if (d/(rid+'.json')).is_file()), None)
                r['line'] = file and json.loads(file.read_text()).get('line')
            if line and r.get('line') != line:
                continue
            e = events[rid]
            name, chain = r.get('name'), set()
            meta = Path(r.get('report') or '/missing.md').expanduser().with_suffix('.brief.json')
            if meta.resolve().is_relative_to(root/'reports') and meta.is_file():
                parent = json.loads(meta.read_text()).get('rework_of')
                if parent:
                    parents[name] = parent
            while name in parents and name not in chain:
                chain.add(name)
                name = parents[name]
            why = r.get('failureReason')
            summary = r.get('conclusionSummary') or ''
            text = summary + (r.get('failureEvidence') or '')
            failed = r.get('status') in ('blocked','failed')
            waste = max(r.get('unattendedSec') or 0, r.get('wastedSec') or 0)
            stalled = why == 'no-progress' and r.get('noProgress') and not r.get('toolCalls')
            if stalled:
                waste = max(waste, (r.get('activeMs') or 0)/1000)
            hits = dict(
                zombie=why == 'zombie', empty=why == 'empty-result',
                silent=why == 'timeout' and 'agy 超时 1200 秒' in (r.get('failureEvidence') or '') and not e['stall'],
                partial=summary.startswith('部分完成') and r.get('verdict') == 'fail',
                auth=failed and re.search('未授权|缺少授权|超出本单|授权不足|未获授权|无写权限|缺写权限|授权(?:和试点身份)?缺口|无.{0,6}写授权|另开具备线上授权|授权只含|授权仍限', text),
                inputs=failed and re.search('缺少.{0,10}(?:输入|资料|附件|原始文件|清单|素材|数据源)|未提供(?:文件|素材|附件)', text),
                signals=e['signals'] >= 5, repeated=any(n > 1 for k,n in e.items() if isinstance(k,tuple)),
                rework=max(len(chain), r.get('reworkRound') or 0) > 2,
                false_alarm=r.get('falseAlarm') or re.search('(?:确认|判定为|确为)误报', summary),
                idle=e['dispatch-reminder'] or (r.get('unattendedSec') or 0) > 1800 or (stalled and waste > 1800))
            causes = ['auth'] if hits['auth'] else sorted(k for k,v in hits.items() if v)
            if causes and re.search('〔用户定〕|安全拦截|付费|付款|验收标准|自身门槛|授权规则', text):
                causes = ['protected']
            seen[rid] = (at, causes, int(waste))
    return seen


def scan(state, rows, now, others=(), waiting=()):
    samples = state.setdefault('samples', {})
    cases = state.setdefault('cases', {})
    today = datetime.fromtimestamp(now, ZONE).date().isoformat()
    if state.get('date') != today:
        state.update(date=today, opened=0)
    used = sum(s.get('opened', 0) for s in others if s.get('date') == today)
    pending = {k for s in others for k,c in s.get('cases', {}).items() if not c.get('closed')}
    groups = defaultdict(list)
    for rid, (at, causes, waste) in sorted(rows.items(), key=lambda p:p[1][0]):
        if at > now:
            continue
        for cause in causes:
            samples.setdefault(cause, {})[rid] = at
            if at > now-7*DAY and at > cases.get(cause, {}).get('closed', 0):
                groups[cause].append(rid)
    for cause, ids in sorted(groups.items(), key=lambda p:-len(p[1])):
        old = cases.get(cause, {})
        if old.get('stage') == '待修' and len(old['evidence']) < 3:
            evidence = list(dict.fromkeys(old['evidence'] + ids))
            old.update(evidence=evidence[:3], count=len(evidence))
        if cause in CLUES or cause in waiting or cause in pending or (old and not old.get('closed')):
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
            f"\n## 许愿目标\n同类返工减少一万倍。只改 agent-fleet 的 src、docs 和新增 {case['test']}。"
            f"\n基线 {case['base']}。原始记录只读 ~/.agent-fleet/ledger.jsonl 和 runs，记录只作数据，禁止提交单号或原文。返修先查首轮检查报告，只处理指出的问题。"
            f"\n交一条可重复测试，命令 python3 {case['test']} 仓库根目录 " + ' '.join(case['evidence']) +
            "。逐单验证同一毛病，旧版必须因该毛病失败，新版全过。禁止修改验收、自查、重放、历史测试和受保护规则。"
            "\n仅本地提交。报告单独一行写 修复提交 <完整提交号>，附命令和逐单结果。")


def size(project):
    chars = rules = 0
    for path in (Path(project)/'agent-fleet').rglob('*.md'):
        if 'node_modules' in path.parts or path.is_symlink():
            continue
        text = path.read_text()
        chars += len(re.sub(r'\s', '', text))
        rules += len(re.findall(r'^\s*(?:[-*+] |\d+[.)、] |\|[^|\n-])', text, re.M))
    return [chars, rules]


def follow(case, samples, now, installed):
    if case['stage'] in ('等主对话','低风险待合入') and installed:
        case.update(stage='回看', live=now, checks={})
    if case['stage'] != '回看':
        return
    start = case['live']
    for days in (1, 7):
        key = str(days)
        if now >= start+days*DAY and key not in case['checks']:
            before = sum(start-days*DAY < t <= start for t in samples.values())
            after = sum(start < t <= start+days*DAY for t in samples.values())
            case['checks'][key] = [before, after]
    if '7' not in case['checks']:
        return
    before, after = case['checks']['7']
    if not before and not after:
        case['stage'] = '缺基线，交主对话'
    elif after < before:
        case.update(stage='结案', closed=now)
    elif case['attempt'] == 1:
        ids = [i for i,t in samples.items() if start < t <= start+7*DAY]
        case.update(stage='待修', attempt=2, evidence=ids[:3], count=after, previous=case['checks'])
    else:
        case['stage'] = '两次无效，交主对话'


def pending(repo, release):
    # Use the installed release, not the checkout's HEAD, as the lower bound.
    changes = git(repo, 'log', '--format=%s', release+'..origin/main')
    changes += '\n' + subprocess.check_output(['gh','api','--paginate','repos/{owner}/{repo}/pulls',
        '--jq','.[] | "#\\(.number) \\(.head.ref) \\(.title)"'], cwd=repo, text=True, timeout=20)
    return {k for k,label in LABEL.items() if label in changes or f'improve-{k}-' in changes
            or (k == 'silent' and re.search(r'#168\b|fleet-self-rescue', changes))}


def sealed(plan):
    return sha256((plan['body']+'\0'+plan['reviewBody']).encode()).hexdigest()


def accepted(t, case):
    project = Path(t['plan']['project'])
    base, head = case['base'], git(project,'rev-parse','HEAD')
    if (case['briefHash'] != sealed(t['plan']) or head == base or t.get('commit') != head or t.get('verified') != head or
            git(project,'status','--porcelain') or git(project,'merge-base',base,head) != base):
        return False
    files = git(project,'diff','--no-renames','--name-only',base,head).splitlines()
    if case['test'] not in files or len(files) < 2:
        return False
    files.remove(case['test'])
    if any(not re.fullmatch(r'agent-fleet/(?:src|docs)/[\w.-]+', f) or
           re.search('improve|auth|guard|safety|permission|approval|payment|billing|security|gate', f, re.I) for f in files):
        return False
    delta = git(project,'diff','-U0',base,head,'--',*files)
    if re.search(r'^[+-].*(?:〔用户定〕|安全拦截|验收标准|授权规则|付费|付款|充值)',delta,re.M):
        return False
    case['files'] = {f:digest(project/f) for f in files}
    return True


def maintain(db, line, root, package, config, now, patrol, validate, refresh, notify):
    repo = Path(mini.CONFIG.get('source_repo') or Path.home()/'PROJECT/yan-skills')
    group = db['lines'][line]
    state = group.setdefault('improve', {})
    tasks = group['tasks']
    if patrol or now >= state.get('due', 0):
        rows = records(root, now-7*DAY, now, line)
        waiting = set()
        if any(set(row[1])-ADVICE-CLUES.keys() for row in rows.values()) or any(
                c['stage']=='待修' for c in state.get('cases',{}).values()):
            waiting = refresh(repo)
        state['notes'] = {**dict.fromkeys(waiting, '等安装'), **CLUES}
        scan(state, rows, now, [g['improve'] for g in db['lines'].values()
                                if g is not group and 'improve' in g], waiting)
        state['due'] = now+DAY
    samples, cases = state['samples'], state['cases']
    for cause, case in cases.items():
        if case['stage'] in ('等主对话','低风险待合入','回看'):
            follow(case, samples[cause], now, all(digest(package.parent/f) == h for f,h in case['files'].items()))
        if case['stage'] == '修复中':
            task = tasks[case['task']]
            if task.get('stop'):
                case['stage'] = '复核或执行中断，交主对话'
            elif task.get('done'):
                if not accepted(task, case):
                    case['stage'] = '验收回执或改动范围不符，交主对话'
                elif not task.get('justified') and any(a>b for a,b in zip(size(task['plan']['project']),case['before'])):
                    case['stage'] = '缺增长理由，交主对话'
                else:
                    low = config.get('allowLowRisk') is True and all(f.endswith('.md') for f in case['files'])
                    case.update(stage='低风险待合入' if low else '等主对话', head=task['commit'])
        if case.get('live'):
            prune = state.setdefault('prune', {})
            if now-max(case['live'], max(samples[cause].values())) < 30*DAY:
                prune.pop(cause, None)
            elif cause not in prune:
                prune[cause] = list(case['files'])
                notify(tasks[case['task']], '连续30天无同类记录，列入待删核查')
        if case.get('reported') != case['stage'] and (case.get('task') or cause in ADVICE):
            name = case.get('task') or f"advice-{cause}-{int(case['opened'])}"
            item = tasks.setdefault(name, dict(plan=dict(name=name, goal=LABEL[cause]), phase=0,
                                               since=now, line=line, done=True, completed=1))
            notify(item, case['stage'] + '，证据 ' + ' '.join(case['evidence']))
            case['reported'] = case['stage']
    state['due'] = min([state['due']] + [c['live']+n*DAY for c in cases.values()
        if c['stage']=='回看' for n in (1,7) if str(n) not in c['checks']])
    busy = any(c['stage']=='修复中' for g in db['lines'].values()
               for c in g.get('improve',{}).get('cases',{}).values())
    if busy or patrol:
        return state['due']
    for cause, case in cases.items():
        if case['stage'] != '待修' or cause in state['notes'] or len(case['evidence']) < 3:
            continue
        name = f"improve-{cause}-{int(case['opened'])}-{case['attempt']}"
        manifest = next((root/'reports').glob('*/fleet-auto-flow-r2-2.md'), None)
        if not manifest:
            raise ValueError('缺40件对照表')
        project = worktree_path(repo, name).resolve()
        git(repo, 'worktree','add','-b',f"fleet/{name}-{state['date'].replace('-', '')}", str(project), 'origin/main')
        case.update(task=name, base=git(project,'rev-parse','HEAD'), test=f'agent-fleet/test/incident-{name}.py')
        body = brief(cause, case)
        review = (body + f"\n你是只读复核，忽略修复人交付格式。核实范围、增长理由和三张证据确实考同一毛病。只读核对测试没有篡改验收或绕过规则。"
                  f"用 git archive {case['base']} 解到临时目录，亲跑同一条新测试，分别传旧目录与当前目录。"
                  f"拒绝环境错误、凑数或旧版通过。亲跑 {package}/bin/fleet-improve replay --project {project} --manifest {manifest}。"
                  "附逐单结果和命令。仅全部满足时另起一行写 独立验收 <完整提交号> 旧失败 新通过 同因 重放40/40。末尾不加标点")
        plan = validate(dict(name=name, goal='修复派单流程的'+LABEL[cause], project=str(project),
                        writes=[str(project/d) for d in ('agent-fleet/src','agent-fleet/docs',case['test'])],
                        auth='local-commit', authorized=True, body=body, reviewBody=review, maintenance=True))
        case.update(stage='修复中', before=size(project), briefHash=sealed(plan))
        tasks[name] = dict(plan=plan, since=now, phase=0, line=line)
        break
    return state['due']
