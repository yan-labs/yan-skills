"""Time-based permanent cleanup; evidence/backups need explicit path approval; no symlink traversal."""
import json
import datetime
import fnmatch
import os
from pathlib import Path
import re
import subprocess
import time

PRESERVE = {'ledger.jsonl', 'gate-rejects.jsonl', 'dispatch-order.md', 'patrol-brief.md', '.env', 'config.json', 'mini.json', 'models.config.json'}
TERMINAL = {'done', 'failed', 'stopped', 'blocked', 'completed', 'cancelled'}


def report_roots(home=None):
    home = Path(home or Path.home())
    return home / '.agent-fleet/reports', home / '.agent-reports'


def symlink_path(path):
    return any(part.is_symlink() for part in (path, *path.parents))


def age_seconds(value):
    if not re.fullmatch(r'[1-9]\d*[dw]', value):
        raise ValueError('--older-than 需要正整数 Nd 或 Nw')
    return int(value[:-1]) * (7 if value[-1] == 'w' else 1) * 86400


def sensitive(p):
    return bool(re.search(r'backup|evidence|snapshot|dump|\.(?:bak|orig|sql|rdb|sqlite3?|db)(?:\.|$)|~$', str(p), re.I))


def files(root, skipped):
    if root.is_symlink():
        skipped.append({'path': str(root), 'reason': 'symlink root'})
        return []
    if not root.exists():
        return []
    out = []
    for p in sorted(root.iterdir()):
        if p.is_symlink():
            skipped.append({'path': str(p), 'reason': 'symlink'})
        elif not p.is_dir():
            out.append(p)
        else:
            children = files(p, skipped)
            out.extend(children)
            if not children and sensitive(p) and not any(p.iterdir()):
                skipped.append({'path': str(p), 'reason': '待确认：空证据/备份目录'})
    return out


def document_references(paths):
    from urllib.parse import unquote
    refs = {}
    for doc in paths:
        if doc.suffix != '.md' or doc.is_symlink():
            continue
        text = doc.read_text(errors='replace')
        candidates = re.findall(r'\]\(([^)\s]+)|`([^`\n]+)`|(?<![\w:])(/[^\s`"<>\[\]()]+)', text)
        for match in candidates:
            target = unquote(next(s for s in match if s).split('#')[0])
            if not target or re.match(r'^[a-z][a-z0-9+.-]*:', target, re.I) or any(c.isspace() for c in target):
                continue
            key = os.path.abspath(doc.parent / target)
            refs.setdefault(key, set()).add(str(doc))
    return refs


def referenced_by(p, refs):
    return sorted(refs.get(os.path.abspath(p), set()) - {str(p)})


def read_json(p):
    try:
        value = json.loads(p.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def git(repo, *args):
    return subprocess.run(['git', '-C', str(repo), *args], text=True, capture_output=True, check=True).stdout.strip()


def git_try(repo, *args):
    return subprocess.run(['git', '--no-optional-locks', '-C', str(repo), *args], text=True, capture_output=True)


DISPOSABLE_SUBMODULE_IGNORED = frozenset({
    'node_modules', '.next', '.turbo', '.cache', '.vite', '.parcel-cache',
    '.nuxt', '.svelte-kit', '__pycache__', '.pytest_cache', '.mypy_cache',
    '.ruff_cache', '.pnpm-store', '.yarn', '.DS_Store',
})


def initialized_submodules(target):
    res = git_try(target, 'ls-files', '--stage', '-z')
    if res.returncode != 0:
        return []
    subs = []
    for entry in res.stdout.split('\0'):
        mode, _, rel = entry.partition('\t')
        if mode.startswith('160000 ') and rel:
            sub_abs = Path(target) / rel
            if (sub_abs / '.git').exists():
                subs.append((rel, sub_abs))
    return subs


def _is_disposable_submodule_ignored(rel_path):
    norm = rel_path.strip().strip('"').rstrip('/')
    if not norm or sensitive(norm) or re.search(r'(?:^|/)(?:\.keep-data|\.env(?:\.[^/]+)?)(?:/|$)', norm, re.I):
        return False
    if norm == '.husky/_' or norm.endswith('/.husky/_') or norm.endswith('.tsbuildinfo'):
        return True
    return any(part in DISPOSABLE_SUBMODULE_IGNORED for part in norm.split('/'))


def submodule_unsafe_reasons(target, prefix=''):
    reasons = []
    for rel, sub_abs in initialized_submodules(target):
        label = f'{prefix}{rel}'
        st = git_try(sub_abs, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
        if st.returncode != 0:
            reasons.append(f'submodule status failed: {label}')
            continue
        if st.stdout.strip():
            reasons.append(f'dirty submodule: {label}')
        stash = git_try(sub_abs, 'rev-parse', '--verify', '--quiet', 'refs/stash')
        if stash.returncode == 0 and stash.stdout.strip():
            reasons.append(f'submodule stash: {label}')
        rem = git_try(sub_abs, 'remote')
        if rem.returncode != 0 or not rem.stdout.strip():
            reasons.append(f'submodule without remote: {label}')
        else:
            unpushed = git_try(sub_abs, 'rev-list', '-n', '1', 'HEAD', '--branches', '--not', '--remotes', '--tags')
            if unpushed.returncode != 0:
                reasons.append(f'submodule rev-list failed: {label}')
            elif unpushed.stdout.strip():
                reasons.append(f'submodule unpushed commit: {label}')
        head_sym = git_try(sub_abs, 'symbolic-ref', '--quiet', '--short', 'HEAD')
        attached = head_sym.stdout.strip() if head_sym.returncode == 0 else None
        def_sym = git_try(sub_abs, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
        def_branch = def_sym.stdout.strip().removeprefix('origin/') if (def_sym.returncode == 0 and def_sym.stdout.strip()) else None
        heads = git_try(sub_abs, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
        if heads.returncode != 0:
            reasons.append(f'submodule branches check failed: {label}')
        else:
            for line in heads.stdout.splitlines():
                if not line.strip():
                    continue
                br_name, _, br_sha = line.partition(' ')
                if attached and br_name == attached:
                    reasons.append(f'submodule local branch: {label} ({br_name})')
                    continue
                rem_ref = git_try(sub_abs, 'rev-parse', '--verify', '--quiet', f'refs/remotes/origin/{br_name}')
                rem_sha = rem_ref.stdout.strip() if rem_ref.returncode == 0 else None
                is_clone_default = (
                    attached is None
                    and rem_sha is not None
                    and rem_sha == br_sha
                    and (br_name == def_branch if def_branch else br_name in ('main', 'master'))
                )
                if not is_clone_default:
                    reasons.append(f'submodule local branch: {label} ({br_name})')
        ign = git_try(sub_abs, 'status', '--porcelain', '--ignored=matching', '--untracked-files=normal')
        if ign.returncode != 0:
            reasons.append(f'submodule ignored check failed: {label}')
        else:
            kept_ign = [line[3:].strip().strip('"') for line in ign.stdout.splitlines() if line.startswith('!! ') and not _is_disposable_submodule_ignored(line[3:])]
            if kept_ign:
                reasons.append(f'submodule ignored files: {label} ({", ".join(kept_ign[:3])})')
        reasons.extend(submodule_unsafe_reasons(sub_abs, prefix=f'{label}/'))
    return reasons


def config_or_state(p):
    return (p.name in PRESERVE or p.name == '.keep-data' or p.name.startswith('.env') or p.name.endswith('.env')
            or p.suffix.lower() in ('.yaml', '.yml', '.toml')
            or (p.suffix.lower() == '.json' and re.search(r'config|settings?|state|checkpoint|cursor|watermark|preferences?|options?', p.stem, re.I)))


def keep_data_rules(paths):
    rules = []
    for p in paths:
        if p.name != '.keep-data' or p.is_symlink() or not p.is_file():
            continue
        for line in p.read_text().splitlines():
            pattern = line.split('#', 1)[0].strip().split()
            if pattern:
                rules.append((p.parent, pattern[0].removeprefix('./').rstrip('/')))
    return rules


def whitelisted(p, rules):
    for root, pattern in rules:
        if not p.is_relative_to(root):
            continue
        rel = p.relative_to(root).as_posix()
        if rel == pattern or rel.startswith(pattern + '/') or fnmatch.fnmatchcase(rel, pattern):
            return True
    return False


def group_pending(items, roots):
    groups = {}
    for item in sorted(items, key=lambda r: len(r['path'])):
        p = Path(item['path'])
        root = next((r for r in sorted(roots, key=lambda r: len(r.parts), reverse=True) if p.is_relative_to(r)), p.parent)
        prefix = p if p == root or p.parent == root else p.parent
        ancestor = next((q for q in groups if prefix.is_relative_to(q)), None)
        if ancestor is not None:
            groups[ancestor][1].append(item)
        else:
            children = [q for q in groups if q.is_relative_to(prefix)]
            merged = [i for q in children for i in groups[q][1]]
            for q in children:
                del groups[q]
            groups[prefix] = (root, merged + [item])
    while len(groups) > 25:
        candidates = set()
        for prefix, (root, _) in groups.items():
            candidates.update(q for q in prefix.parents if q.is_relative_to(root))
        parent = next((p for p in sorted(candidates, key=lambda q: (-len(q.parts), str(q))) if sum(q.is_relative_to(p) for q in groups) > 1), None)
        if parent is None:
            break
        keys = [q for q in groups if q.is_relative_to(parent)]
        merged = [i for q in keys for i in groups[q][1]]
        root = groups[keys[0]][0]
        for q in keys:
            del groups[q]
        groups[parent] = (root, merged)
    return [{'prefix': str(p), 'fileCount': sum(not i.get('isDirectory', False) for i in rows),
             'bytes': sum(i['bytes'] for i in rows), 'newestModifiedAt': max(i['modifiedAt'] for i in rows),
             'referenced': any(i['referencedBy'] for i in rows), 'protectedCount': sum(bool(i.get('hardProtected')) for i in rows)}
            for p, (_, rows) in sorted(groups.items())]


def clean_local(older_than='7d', dry_run=False, home=None, runs=None, location='local', peer_active_names=None, include_backups=None):
    home = Path(home or Path.home())
    fleet = home / '.agent-fleet'
    runs = Path(runs or os.environ.get('AGENT_FLEET_RUNS_DIR', fleet / 'runs'))
    reports = report_roots(home)
    cutoff = time.time() - age_seconds(older_than)
    skipped, deleted, worktrees = [], [], []
    roots = (runs, *reports)
    entries_by_root = {}
    for root in roots:
        if symlink_path(root):
            skipped.append({'path': str(root), 'reason': 'symlink root'})
            entries_by_root[root] = []
        else:
            entries_by_root[root] = files(root, skipped)
    run_files = entries_by_root[runs]
    report_files = [p for root in reports for p in entries_by_root[root]]
    protected, active_ids, active_names = set(), set(), set(peer_active_names or [])
    run_set = set(run_files)
    rows = [(p, read_json(p)) for p in run_files + report_files if p.suffix == '.json' and (p in run_set or p.name.endswith('.brief.json')) and not p.is_symlink()]
    if peer_active_names is None:
        active_names.update(row['name'] for _, row in rows if row.get('name') and row.get('execution') in ('mini', 'local') and row['execution'] != location)
    for p, row in rows:
        state = row.get('status') or row.get('state')
        if (isinstance(state, str) and state not in TERMINAL) or any(alive(row.get(k)) for k in ('pid', 'childPid')):
            run_id = row.get('runId') or p.name.removesuffix('.queue.json').removesuffix('.pid.json').removesuffix('.json')
            active_ids.add(run_id)
            if row.get('name'):
                active_names.add(row['name'])
            for key in ('briefPath', 'reportPath', 'resultPath', 'logPath', 'brief', 'body', 'report', 'questions'):
                if isinstance(row.get(key), str) and row[key].startswith('/'):
                    protected.add(Path(row[key]))
    # A brief's metadata and body belong to its active run, even if older than the run.
    for p, row in rows:
        brief = row.get('briefPath') or row.get('brief')
        if not isinstance(brief, str) or not brief.startswith('/'):
            brief = None
        if row.get('name') in active_names or (brief and Path(brief) in protected):
            protected.add(p)
            if brief and isinstance(brief, str):
                protected.add(Path(brief))
            for key in ('report', 'body', 'questions'):
                if isinstance(row.get(key), str) and row[key].startswith('/'):
                    protected.add(Path(row[key]))
    for p in list(protected):
        if p.name.endswith('.md') and p.is_file() and not symlink_path(p):
            for report in re.findall(r'^REPORT:\s*(/.+)$', p.read_text(), re.M):
                protected.add(Path(report.strip()))
    approved = [Path(p).absolute() for p in (include_backups or [])]
    def included(p):
        return any(p.absolute() == a or a in p.absolute().parents for a in approved)
    keep_rules = keep_data_rules([fleet / '.keep-data', *run_files, *report_files])
    docs = document_references(run_files + report_files)
    pending = []
    for p in run_files + report_files:
        if sensitive(p) and not included(p):
            st = p.lstat()
            origin = next((row.get('name') or row.get('runId') for q, row in rows if row.get('runId') and p.name.startswith(row['runId'])), None)
            origin = origin or next((row.get('name') for _, row in rows if row.get('name') and p.name.startswith(row['name'] + '.')), None)
            pending.append({'path': str(p), 'bytes': st.st_size, 'modifiedAt': datetime.datetime.fromtimestamp(st.st_mtime, datetime.timezone.utc).isoformat(), 'taskOrProject': origin or '未知（目录：' + str(p.parent) + '）', 'referencedBy': referenced_by(p, docs), 'referenceScope': 'runs 与报告目录内 Markdown；未发现引用不代表无用', 'usefulness': '无法自动判断无用，需主线程核实并取得用户同意'})
    for item in skipped:
        if item['reason'].startswith('待确认') and not included(Path(item['path'])):
            p = Path(item['path'])
            pending.append({'path': str(p), 'bytes': 0, 'modifiedAt': datetime.datetime.fromtimestamp(p.lstat().st_mtime, datetime.timezone.utc).isoformat(), 'isDirectory': True, 'taskOrProject': '未知（空目录）', 'referencedBy': referenced_by(p, docs), 'referenceScope': 'runs 与报告目录内 Markdown', 'usefulness': '空证据/备份目录，需主线程核实并取得用户同意'})
    def active(p):
        # 逐文件只查集合：protected 和 active_ids 各有上百项，逐项比较会让 4 万个 runs 文件跑上十分钟。
        if p in protected or any(q in protected for q in p.parents):
            return True
        return any(part[:end] in active_ids for part in p.parts for end in (*(i for i, c in enumerate(part) if c == '.'), len(part)))
    def eligible(p):
        if symlink_path(p) or config_or_state(p) or whitelisted(p, keep_rules) or p.name.startswith('.queue-lock'):
            skipped.append({'path': str(p), 'reason': 'preserved'})
            return False
        if sensitive(p) and not included(p):
            return False
        if active(p) or any(q.name == '.queue-lock' for q in p.parents):
            skipped.append({'path': str(p), 'reason': 'active run'})
            return False
        if p.lstat().st_mtime >= cutoff:
            skipped.append({'path': str(p), 'reason': 'recent'})
            return False
        return True
    # Only registered fleet worktrees are considered; a pushed branch alone is not merged.
    seen = set()
    for p, row in rows:
        wt = row.get('worktree')
        wt_loc = row.get('worktree_location') or row.get('worktreeLocation') or 'local'
        if not isinstance(wt, dict) or wt_loc != location:
            continue
        target = Path(wt.get('path', ''))
        if str(target) in seen or symlink_path(target) or not target.is_dir():
            continue
        seen.add(str(target))
        try:
            if row.get('name') in active_names or active(p):
                raise ValueError('active run')
            if target.is_symlink() or target.stat().st_mtime >= cutoff:
                raise ValueError('recent worktree')
            if git(target, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'):
                raise ValueError('dirty worktree')
            subs = initialized_submodules(target)
            sub_issues = submodule_unsafe_reasons(target)
            if sub_issues:
                raise ValueError('; '.join(sub_issues))
            if git(target, 'symbolic-ref', '--short', 'HEAD') != wt['branch']:
                raise ValueError('worktree branch changed')
            base = wt.get('base')
            if not base or git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir') != git(wt['repo'], 'rev-parse', '--path-format=absolute', '--git-common-dir'):
                raise ValueError('unknown base/repository')
            git(target, 'merge-base', '--is-ancestor', 'HEAD', base)
            worktree_skipped = []
            children = files(target, worktree_skipped)
            if any(item['reason'].startswith('symlink') for item in worktree_skipped):
                raise ValueError('symlink in worktree')
            worktree_rules = keep_rules + keep_data_rules(children)
            preserved = [c for c in children if config_or_state(c) or whitelisted(c, worktree_rules) or c.name.startswith('.queue-lock')]
            if preserved:
                raise ValueError('preserved: ' + ', '.join(str(c) for c in preserved))
            protected_children = [c for c in children if sensitive(c) and not included(c)]
            protected_children += [Path(r['path']) for r in worktree_skipped if r['reason'].startswith('待确认') and not included(Path(r['path']))]
            if (sensitive(target) and not included(target)) or protected_children:
                for c in protected_children or [target]:
                    st = c.lstat()
                    pending.append({'path': str(c), 'bytes': st.st_size if not c.is_dir() else 0, 'isDirectory': c.is_dir() and not c.is_symlink(), 'modifiedAt': datetime.datetime.fromtimestamp(st.st_mtime, datetime.timezone.utc).isoformat(), 'taskOrProject': row.get('name') or str(target), 'referencedBy': referenced_by(c, docs), 'referenceScope': 'runs 与报告目录内 Markdown；未发现引用不代表无用', 'usefulness': '无法自动判断无用，需主线程核实并取得用户同意'})
                raise ValueError('待确认：证据/备份')
            if any(c.lstat().st_mtime >= cutoff for c in children):
                raise ValueError('recent worktree files')
            count = len(children)
            size = sum(c.lstat().st_size for c in children)
            if not dry_run:
                if subs:
                    git(wt['repo'], 'worktree', 'remove', '--force', str(target))
                else:
                    git(wt['repo'], 'worktree', 'remove', str(target))
                git(wt['repo'], 'branch', '-D', wt['branch'])
            worktrees.append({'path': str(target), 'files': count, 'bytes': size})
        except (ValueError, KeyError, subprocess.CalledProcessError) as e:
            protected.add(p)
            skipped.append({'path': str(target), 'reason': str(e) if not isinstance(e, subprocess.CalledProcessError) else 'not merged or git refused'})
    locations = []
    for root, entries in entries_by_root.items():
        count, size = 0, 0
        emptied = set()
        for p in entries:
            if eligible(p):
                size += p.lstat().st_size
                count += 1
                deleted.append(str(p))
                if not dry_run:
                    p.unlink()
                    emptied.update(p.parents)
        if not dry_run and root.exists() and not symlink_path(root):
            for directory, _, _ in os.walk(root, topdown=False, followlinks=False):
                d = Path(directory)
                if d in roots or symlink_path(d) or (sensitive(d) and not included(d)) or active(d):
                    continue
                if d in emptied or d.lstat().st_mtime < cutoff or re.fullmatch(r'\d{4}-\d{2}-\d{2}', d.name):
                    try:
                        d.rmdir()
                        emptied.add(d.parent)
                    except OSError:
                        pass
        locations.append({'path': str(root), 'files': count, 'bytes': size})
    return {'dryRun': dry_run, 'olderThan': older_than, 'locations': locations, 'worktrees': worktrees,
            'files': sum(r['files'] for r in locations + worktrees), 'bytes': sum(r['bytes'] for r in locations + worktrees),
            'pendingGroups': group_pending(pending, [runs, *reports, *[Path(row['worktree']['path']) for _, row in rows if isinstance(row.get('worktree'), dict) and row['worktree'].get('path')]]), 'pendingConfirmation': pending, 'skipped': skipped, 'activeNames': sorted(active_names)}


def print_result(row, detailed):
    if detailed:
        print(json.dumps(row, ensure_ascii=False))
        return
    print(f"{row['location']}：{'dry-run 待删' if row['dryRun'] else '已删除'} {row['files']} 文件，{row['bytes']} 字节")
    for g in row['pendingGroups']:
        print(f"待确认组 {row['location']}:{g['prefix']}；{g['fileCount']} 文件；{g['bytes']} 字节；最新 {g['newestModifiedAt']}；文档引用 {'有' if g['referenced'] else '未发现'}；保护项 {g['protectedCount']}")
    from collections import Counter
    print('跳过：' + json.dumps(dict(Counter(r['reason'] for r in row['skipped'])), ensure_ascii=False))


def command(args):
    import mini
    age_seconds(args.older_than)
    local_approved = [str(Path(p.removeprefix('local:')).expanduser().absolute()) for p in args.include_backups if not p.startswith('mini:')]
    remote_approved = [p.removeprefix('mini:') for p in args.include_backups if p.startswith('mini:')]
    preview = clean_local(args.older_than, True, peer_active_names=[], include_backups=local_approved)
    peer_names = None
    remote = None
    error = None
    if mini.REMOTE_HOME and mini.REMOTE_BIN:
        script = mini.PATH_FIX + Path(__file__).read_text() + '\nimport base64,sys\np=json.loads(base64.b64decode(sys.argv[1]));print(json.dumps(clean_local(**p),ensure_ascii=False))'
        try:
            result = mini.call(script, {'older_than': args.older_than, 'dry_run': args.dry_run, 'home': mini.REMOTE_HOME, 'location': 'mini', 'peer_active_names': preview['activeNames'], 'include_backups': remote_approved}, timeout=600)
            if result.returncode:
                raise ValueError('Mini 清理失败，退出码：' + str(result.returncode))
            remote = json.loads(result.stdout)
            peer_names = remote['activeNames']
        except (OSError, ValueError, subprocess.TimeoutExpired) as e:
            error = type(e).__name__ + '：Mini 未完成，保留本机的 Mini 任务关联文件'
    print_result({'location': 'local', **clean_local(args.older_than, args.dry_run, peer_active_names=peer_names, include_backups=local_approved)}, getattr(args, 'json', False))
    if remote is not None:
        print_result({'location': 'mini', **remote}, getattr(args, 'json', False))
    else:
        print(json.dumps({'location': 'mini', 'skipped': error or 'Mini 未配置 remote_home/bin'}, ensure_ascii=False))
    if error:
        raise ValueError(error)
