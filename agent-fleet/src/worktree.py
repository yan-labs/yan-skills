"""Worktree operations executed on the machine that runs the task.

Self-contained (stdlib only) so fleet-go can ship and run this file directly on Mini.
"""
import json
import os
from pathlib import Path
import re
import subprocess


PROTECTED_BRANCHES = frozenset({
    'main', 'master', 'test', 'test-oversea', 'ai-dev', 'ai-dev-oversea',
    'example-product', 'prod', 'production',
})

SENSITIVE_IGNORED_RE = re.compile(
    r'backup|evidence|snapshot|dump|(?:^|/)(?:\.keep-data|\.env(?:\.[^/]+)?)(?:/|$)'
    r'|\.(?:bak|orig|sql|rdb|sqlite3?|db)(?:\.|$)|~$',
    re.I,
)


def default_root(home=None):
    configured = os.environ.get('FLEET_WORKTREE_ROOT', '').strip()
    if configured:
        return Path(os.path.expanduser(configured))
    return Path(home or Path.home()) / '.agent-fleet' / 'worktrees'


def worktree_path(repo, task, root=None):
    base_root = Path(root) if root is not None else default_root()
    repo_name = Path(repo).name or 'repo'
    return base_root / repo_name / task


def git(cwd, *args):
    return subprocess.run(
        ['git', '-C', str(cwd), *args],
        check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ).stdout.strip()


def git_try(cwd, *args):
    return subprocess.run(
        ['git', '-C', str(cwd), *args],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )


def submodules_for(target, writes):
    """只初始化可写路径落在其中的子模块；默认一个都不拉（大仓全量 init 会卡十几分钟）。"""
    if not writes or not (Path(target) / '.gitmodules').exists():
        return []
    r = subprocess.run(
        ['git', '-C', str(target), 'config', '-f', '.gitmodules', '--get-regexp', r'^submodule\..*\.path$'],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    paths = [line.split(' ', 1)[1] for line in r.stdout.splitlines() if ' ' in line]
    return [sub for sub in paths if any(w == sub or w.startswith(sub + '/') for w in writes)]


def aggregate_roots(paths):
    roots = []
    for value in paths:
        path = Path(value).resolve()
        if not path.is_dir():
            continue
        children = {child.resolve() for child in path.iterdir() if (child / '.git').exists()}
        if (path / '.git').exists():
            for entry in git(path, 'ls-files', '--stage', '-z').split('\0'):
                mode, _, filename = entry.partition('\t')
                if mode.startswith('160000 '):
                    children.add((path / filename).resolve())
        if len(children) >= 2:
            roots.append(value)
    return roots


def canonical_path(value):
    try:
        return os.path.realpath(str(value))
    except OSError:
        return os.path.abspath(str(value))


def path_within(target, candidate):
    """True iff candidate is target itself or inside target."""
    ct, cc = canonical_path(target), canonical_path(candidate)
    return cc == ct or cc.startswith(ct + os.sep)


def active_process_cwds():
    """Return [(pid, cmd, canonical_cwd), ...] for all visible processes. Fails closed."""
    try:
        res = subprocess.run(
            ['lsof', '-n', '-d', 'cwd', '-F', 'pcn'],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    except FileNotFoundError:
        proc = Path('/proc')
        if not proc.is_dir():
            raise RuntimeError('无法检测进程 cwd（缺少 lsof 与 /proc）')
        rows = []
        for entry in proc.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                cwd = os.readlink(entry / 'cwd')
                cmd = (entry / 'comm').read_text(errors='replace').strip()
                rows.append((int(entry.name), cmd, canonical_path(cwd)))
            except OSError:
                continue
        return rows
    if res.returncode != 0 and not res.stdout.strip():
        raise RuntimeError(f'lsof 检测进程 cwd 失败（exit {res.returncode}）')
    rows = []
    pid, cmd = None, ''
    for line in res.stdout.splitlines():
        if not line:
            continue
        tag, val = line[0], line[1:]
        if tag == 'p':
            pid = int(val) if val.isdigit() else None
            cmd = ''
        elif tag == 'c':
            cmd = val
        elif tag == 'n' and val.startswith('/') and pid is not None:
            rows.append((pid, cmd, canonical_path(val)))
    return rows


def processes_using(target, proc_cwds=None):
    target_real = canonical_path(target)
    if proc_cwds is None:
        proc_cwds = active_process_cwds()
    hits = []
    for item in proc_cwds:
        if isinstance(item, str):
            pid, cmd, cwd = None, '', canonical_path(item)
        else:
            pid, cmd, cwd = item[0], item[1], canonical_path(item[2])
        if cwd == target_real or cwd.startswith(target_real + os.sep):
            hits.append((pid, cmd, cwd))
    return hits


def launch_agent_refs(home=None):
    """Collect absolute paths referenced by LaunchAgents plists (macOS)."""
    folder = Path(home or Path.home()) / 'Library' / 'LaunchAgents'
    if not folder.is_dir():
        return []
    refs = []
    for plist in sorted(folder.glob('*.plist')):
        try:
            text = plist.read_text(errors='replace')
        except OSError:
            continue
        for match in re.findall(r'/[^\s<>"\']+', text):
            refs.append((plist.name, match))
    return refs


def list_worktrees(repo):
    out = git(repo, 'worktree', 'list', '--porcelain')
    entries = []
    cur = None
    for line in out.splitlines() + ['']:
        if not line.strip():
            if cur is not None:
                cur['is_main'] = len(entries) == 0
                entries.append(cur)
                cur = None
            continue
        key, _, rest = line.partition(' ')
        if key == 'worktree':
            cur = {
                'path': rest, 'head': None, 'branch': None,
                'detached': False, 'bare': False, 'locked': None, 'prunable': None,
            }
        elif cur is not None:
            if key == 'HEAD':
                cur['head'] = rest
            elif key == 'branch':
                cur['branch'] = rest.removeprefix('refs/heads/')
            elif key == 'detached':
                cur['detached'] = True
            elif key == 'bare':
                cur['bare'] = True
            elif key == 'locked':
                cur['locked'] = rest or 'locked'
            elif key == 'prunable':
                cur['prunable'] = rest or 'prunable'
    return entries


def discover_repos(roots):
    """Expand superprojects with .gitmodules to include checked-out submodules, deduplicated by git-common-dir."""
    seen_common = set()
    repos = []

    def add_repo(path):
        p = Path(path)
        if not p.exists():
            return
        r = git_try(p, 'rev-parse', '--show-toplevel')
        if r.returncode != 0:
            return
        top = Path(r.stdout.strip()).resolve()
        common_res = git_try(top, 'rev-parse', '--path-format=absolute', '--git-common-dir')
        if common_res.returncode != 0:
            return
        common = canonical_path(common_res.stdout.strip())
        if common in seen_common:
            return
        seen_common.add(common)
        repos.append(top)
        if (top / '.gitmodules').exists():
            cfg = git_try(top, 'config', '-f', '.gitmodules', '--get-regexp', r'^submodule\..*\.path$')
            if cfg.returncode == 0:
                for line in cfg.stdout.splitlines():
                    if ' ' not in line:
                        continue
                    sub_rel = line.split(' ', 1)[1].strip()
                    sub_dir = top / sub_rel
                    if sub_dir.is_dir() and (sub_dir / '.git').exists():
                        add_repo(sub_dir)

    for root in roots:
        add_repo(root)
    return repos


def initialized_submodules(target):
    """Return [(rel_path, abs_path), ...] for gitlinks that are initialized in target."""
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


def dirty_reasons(target):
    reasons = []
    st = git_try(target, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
    if st.returncode != 0:
        reasons.append('无法检查工作树状态')
        return reasons, []
    if st.stdout.strip():
        reasons.append('worktree 有未提交或未跟踪的改动')
    subs = initialized_submodules(target)
    for rel, sub_abs in subs:
        sub_st = git_try(sub_abs, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
        if sub_st.returncode != 0:
            reasons.append(f'子模块状态检查失败：{rel}')
        elif sub_st.stdout.strip():
            reasons.append(f'子模块有未提交或未跟踪的改动：{rel}')
        else:
            # Guard against unpushed commits inside an initialized submodule whose gitdir
            # lives under .git/worktrees/<name>/modules/<sub_name>.
            rem = git_try(sub_abs, 'remote')
            if rem.returncode == 0 and rem.stdout.strip():
                unpushed = git_try(sub_abs, 'rev-list', '-n', '1', 'HEAD', '--not', '--remotes', '--tags')
                if unpushed.returncode == 0 and unpushed.stdout.strip():
                    reasons.append(f'子模块存在未推送提交：{rel} ({unpushed.stdout.strip()[:10]})')
    ign = git_try(target, 'status', '--porcelain', '--ignored=matching', '--untracked-files=normal')
    if ign.returncode == 0:
        sensitive = []
        for line in ign.stdout.splitlines():
            if line.startswith('!! '):
                rel_path = line[3:].strip().strip('"')
                if SENSITIVE_IGNORED_RE.search(rel_path):
                    sensitive.append(rel_path)
        if sensitive:
            sample = '、'.join(sensitive[:3]) + (f' 等 {len(sensitive)} 项' if len(sensitive) > 3 else '')
            reasons.append(f'含受保护忽略文件：{sample}')
    return reasons, subs


def has_origin(repo):
    r = git_try(repo, 'remote', 'get-url', 'origin')
    return r.returncode == 0 and bool(r.stdout.strip())


def is_github_origin(repo):
    r = git_try(repo, 'remote', 'get-url', 'origin')
    if r.returncode != 0:
        return False
    url = r.stdout.strip()
    return bool(re.search(r'(?:^|[@/:])github\.com[:/]', url, re.I))


def remote_containing_refs(repo, rev):
    """Return remote refs under refs/remotes/origin/* (excluding HEAD symref) containing rev."""
    r = git_try(repo, 'for-each-ref', '--contains', rev, '--format=%(refname)', 'refs/remotes/origin')
    if r.returncode != 0:
        return []
    refs = []
    for line in r.stdout.splitlines():
        ref = line.strip()
        if not ref or ref == 'refs/remotes/origin/HEAD':
            continue
        refs.append(ref.removeprefix('refs/remotes/'))
    return refs


def load_github_prs(repo, branch=None):
    if not is_github_origin(repo):
        return {'available': False, 'prs': []}
    cmd = ['gh', 'pr', 'list', '--state', 'all', '--limit', '500', '--json', 'number,state,headRefName,headRefOid']
    if branch:
        cmd.extend(['--head', branch])
    try:
        res = subprocess.run(cmd, cwd=str(repo), text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return {'available': False, 'prs': []}
    if res.returncode != 0:
        return {'available': False, 'prs': []}
    try:
        data = json.loads(res.stdout or '[]')
        return {'available': True, 'prs': data if isinstance(data, list) else []}
    except ValueError:
        return {'available': False, 'prs': []}


def pr_verdict(branch, head_sha, pr_data):
    """Return (open_pr_nums, closed_or_merged_match_label)."""
    if not branch or not pr_data or not pr_data.get('prs'):
        return [], None
    open_nums = []
    matched = None
    for pr in pr_data['prs']:
        if pr.get('headRefName') != branch:
            continue
        state = str(pr.get('state') or '').upper()
        num = pr.get('number')
        if state == 'OPEN':
            open_nums.append(num)
        elif state in ('MERGED', 'CLOSED') and pr.get('headRefOid') == head_sha:
            label = '已合并' if state == 'MERGED' else '已关闭'
            matched = f'PR #{num} {label}'
            if state == 'MERGED':
                # Prefer MERGED label if multiple PRs match the exact SHA.
                break
    return open_nums, matched


def remote_or_pr_safety(repo, head_sha, branch, base, pr_data):
    """Check if commit/branch is safely in remote or matched by a merged/closed PR."""
    open_nums, pr_match = pr_verdict(branch, head_sha, pr_data)
    if open_nums:
        nums = ', '.join(f'#{n}' for n in open_nums)
        return False, f'存在未关闭 PR ({nums})', None
    refs = remote_containing_refs(repo, head_sha)
    if base:
        clean_base = base.removeprefix('origin/').removeprefix('refs/heads/')
        base_ref = 'origin/' + clean_base
        if base_ref in refs:
            return True, None, f'已合回远端 {base_ref}'
    if refs:
        return True, None, f'已进远端 {refs[0]}'
    if pr_match:
        return True, None, pr_match
    return False, None, None


def remove_worktree(repo, target, branch=None, has_submodules=False):
    """Remove a verified-clean, unlocked worktree (including ones with submodules)."""
    cmd = ['git', '-C', str(repo), 'worktree', 'remove']
    if has_submodules:
        cmd.append('--force')
    cmd.append(str(target))
    res = subprocess.run(cmd, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode != 0 and not has_submodules and 'working trees containing submodules' in (res.stderr or ''):
        res = subprocess.run(
            ['git', '-C', str(repo), 'worktree', 'remove', '--force', str(target)],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    if res.returncode != 0:
        raise ValueError(f'删除 worktree 失败：{(res.stderr or res.stdout).strip()}')
    branch_deleted = False
    if branch and branch not in PROTECTED_BRANCHES:
        br = git_try(repo, 'branch', '-D', branch)
        branch_deleted = (br.returncode == 0)
    return branch_deleted


def assess_worktree(
    repo,
    entry,
    *,
    expected_branch=None,
    base=None,
    active_refs=None,
    facility_refs=None,
    proc_cwds=None,
    pr_data=None,
    protect_default_branches=False,
):
    """Assess whether a worktree entry can be safely removed; collect all keep reasons."""
    target = Path(entry['path'])
    target_real = canonical_path(target)
    reasons = []
    evidence = None
    has_submodules = False

    if entry.get('is_main') or entry.get('bare') or '/.git/' in target_real or target_real.endswith('/.git'):
        return {
            'repo': str(repo), 'path': str(target), 'branch': entry.get('branch'),
            'head': entry.get('head'), 'detached': bool(entry.get('detached')),
            'safe': False, 'action': 'keep', 'reasons': ['主克隆或 Git 元数据路径，绝不回收'],
            'evidence': None, 'has_submodules': False,
        }

    if not target.exists():
        if entry.get('locked'):
            return {
                'repo': str(repo), 'path': str(target), 'branch': entry.get('branch'),
                'head': entry.get('head'), 'detached': bool(entry.get('detached')),
                'safe': False, 'action': 'keep', 'reasons': [f'路径已缺失但 worktree 已锁定 ({entry["locked"]})'],
                'evidence': None, 'has_submodules': False,
            }
        return {
            'repo': str(repo), 'path': str(target), 'branch': entry.get('branch'),
            'head': entry.get('head'), 'detached': bool(entry.get('detached')),
            'safe': True, 'action': 'prune-metadata', 'reasons': [],
            'evidence': '路径已缺失，可清理 git worktree 残留登记', 'has_submodules': False,
        }

    if entry.get('locked'):
        reasons.append(f'worktree 已锁定 ({entry["locked"]})')

    for ref_label, ref_path in (active_refs or []):
        if path_within(target_real, ref_path):
            reasons.append(f'被在途任务引用：{ref_label}')
            break

    for fac_label, fac_path in (facility_refs or []):
        if path_within(target_real, fac_path):
            reasons.append(f'被本机设施引用：{fac_label}')
            break

    try:
        cwd_hits = processes_using(target_real, proc_cwds=proc_cwds)
    except RuntimeError as exc:
        reasons.append(str(exc))
        cwd_hits = []
    if cwd_hits:
        desc = ', '.join(
            f'pid={pid}({cmd})' if pid is not None else cwd
            for pid, cmd, cwd in cwd_hits[:3]
        )
        reasons.append(f'有进程 cwd 引用：{desc}')

    dirty, subs = dirty_reasons(target)
    has_submodules = bool(subs)
    reasons.extend(dirty)

    branch = entry.get('branch')
    detached = bool(entry.get('detached')) or not branch
    head_sha = entry.get('head')
    if not head_sha:
        hr = git_try(target, 'rev-parse', 'HEAD')
        head_sha = hr.stdout.strip() if hr.returncode == 0 else None

    if not head_sha:
        reasons.append('无法解析 HEAD 提交')
    elif detached:
        refs = remote_containing_refs(repo, head_sha)
        if not refs:
            reasons.append(f'detached HEAD 提交未进远端 ({head_sha[:10]})')
        else:
            # If a registered task worktree became detached, also make sure its registered
            # local branch does not hold unpushed commits before removing.
            if expected_branch:
                br_sha_res = git_try(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + expected_branch)
                if br_sha_res.returncode == 0 and br_sha_res.stdout.strip():
                    br_sha = br_sha_res.stdout.strip()
                    ok_br, br_block, _ = remote_or_pr_safety(repo, br_sha, expected_branch, base, pr_data)
                    if not ok_br:
                        reasons.append(br_block or f'worktree 为 detached HEAD，但登记分支 {expected_branch} 仍有未推送提交')
            if not any('detached HEAD' in r or '未关闭 PR' in r for r in reasons):
                evidence = f'detached HEAD 提交已包含于远端 {refs[0]}'
    else:
        if expected_branch and branch != expected_branch:
            reasons.append(f'worktree 分支已改变（当前 {branch}，登记 {expected_branch}）')
        if protect_default_branches and branch in PROTECTED_BRANCHES:
            reasons.append(f'检出受保护分支 ({branch})，保留人工确认')
        ok, block_reason, ev = remote_or_pr_safety(repo, head_sha, branch, base, pr_data)
        if ok:
            evidence = ev
        else:
            reasons.append(block_reason or '功能分支既未合回/进远端，也无匹配提交的已合/已关 PR')

    safe = len(reasons) == 0
    return {
        'repo': str(repo),
        'path': str(target),
        'branch': branch,
        'head': head_sha,
        'detached': detached,
        'safe': safe,
        'action': 'remove' if safe else 'keep',
        'reasons': reasons,
        'evidence': evidence,
        'has_submodules': has_submodules,
    }


def find_worktree_entry(repo, target):
    target_real = canonical_path(target)
    for entry in list_worktrees(repo):
        if canonical_path(entry['path']) == target_real:
            return entry
    return None


def migrate_worktrees(repos, *, apply=False, no_fetch=False, active_refs=None, proc_cwds=None, pr_lookup=None, home=None):
    """Audit (and with apply=True, safely clean) legacy worktrees across repos & submodules."""
    discovered = discover_repos(repos)
    if proc_cwds is None:
        proc_cwds = active_process_cwds()
    facility_refs = launch_agent_refs(home=home)
    reclaimed, pruned_meta, kept, errors = [], [], [], []

    for repo in discovered:
        if not no_fetch and has_origin(repo):
            git_try(repo, 'fetch', 'origin', '--prune')
        pr_data = pr_lookup(repo) if pr_lookup is not None else load_github_prs(repo)
        entries = list_worktrees(repo)
        need_meta_prune = False
        for entry in entries:
            verdict = assess_worktree(
                repo,
                entry,
                active_refs=active_refs,
                facility_refs=facility_refs,
                proc_cwds=proc_cwds,
                pr_data=pr_data,
                protect_default_branches=True,
            )
            if verdict['action'] == 'remove':
                if apply:
                    try:
                        branch_deleted = remove_worktree(
                            repo,
                            Path(verdict['path']),
                            branch=None if verdict['detached'] else verdict['branch'],
                            has_submodules=verdict['has_submodules'],
                        )
                        verdict['applied'] = True
                        verdict['branchDeleted'] = branch_deleted
                        reclaimed.append(verdict)
                    except ValueError as exc:
                        verdict['safe'] = False
                        verdict['action'] = 'keep'
                        verdict['reasons'].append(str(exc))
                        errors.append({'path': verdict['path'], 'error': str(exc)})
                        kept.append(verdict)
                else:
                    verdict['applied'] = False
                    reclaimed.append(verdict)
            elif verdict['action'] == 'prune-metadata':
                need_meta_prune = True
                verdict['applied'] = bool(apply)
                pruned_meta.append(verdict)
            else:
                kept.append(verdict)
        if apply and need_meta_prune:
            res = git_try(repo, 'worktree', 'prune')
            if res.returncode != 0:
                errors.append({'path': str(repo), 'error': f'git worktree prune 失败：{(res.stderr or res.stdout).strip()}'})

    return {
        'apply': bool(apply),
        'repos': [str(r) for r in discovered],
        'reclaimed': reclaimed,
        'prunedMetadata': pruned_meta,
        'kept': kept,
        'errors': errors,
        'summary': {
            'total': len(reclaimed) + len(pruned_meta) + len(kept),
            'safeRemove': len(reclaimed),
            'safePruneMetadata': len(pruned_meta),
            'kept': len(kept),
            'appliedRemove': sum(1 for r in reclaimed if r.get('applied')),
            'appliedPruneMetadata': sum(1 for r in pruned_meta if r.get('applied')),
            'errors': len(errors),
        },
    }


def execute(p):
    action = p['action']
    if action == 'aggregate-roots':
        return {'roots': aggregate_roots(p['paths'])}
    if action == 'migrate':
        return migrate_worktrees(
            p.get('repos') or [],
            apply=bool(p.get('apply')),
            no_fetch=bool(p.get('no_fetch')),
            active_refs=p.get('active_refs') or [],
            proc_cwds=p.get('proc_cwds'),
            home=p.get('home'),
        )
    repo = Path(p['repo']).resolve()
    if action == 'exists':
        return {'exists': os.path.lexists(p['path'])}
    target = Path(p['path']).resolve()
    if action == 'prune':
        if not target.exists():
            entry = find_worktree_entry(repo, target)
            if entry and not entry.get('locked') and not p.get('dry_run'):
                git_try(repo, 'worktree', 'prune')
                return {**p, 'pruned': True, 'safe': True, 'evidence': '路径已缺失，已清理残留登记'}
            raise ValueError('worktree 路径不存在')
        if not p.get('no_fetch') and has_origin(target):
            git(target, 'fetch', 'origin', '--prune')
        entry = find_worktree_entry(repo, target)
        if not entry:
            raise ValueError('路径不是入口仓库已登记的 worktree')
        pr_data = p.get('pr_data')
        if pr_data is None and entry.get('branch'):
            pr_data = load_github_prs(repo, branch=entry['branch'])
        elif pr_data is None and p.get('branch'):
            pr_data = load_github_prs(repo, branch=p['branch'])
        verdict = assess_worktree(
            repo,
            entry,
            expected_branch=p.get('branch'),
            base=p.get('base'),
            active_refs=p.get('active_refs') or [],
            proc_cwds=p.get('proc_cwds'),
            pr_data=pr_data,
            protect_default_branches=False,
        )
        if p.get('dry_run'):
            return {**p, **verdict, 'pruned': False}
        if not verdict['safe']:
            raise ValueError('；'.join(verdict['reasons']))
        branch_to_delete = None if verdict['detached'] else verdict['branch']
        if verdict['detached'] and p.get('branch') and p['branch'] not in PROTECTED_BRANCHES:
            # Safe to delete registered local branch too since assess_worktree proved it's in remote/PR.
            branch_to_delete = p['branch']
        branch_deleted = remove_worktree(
            repo,
            target,
            branch=branch_to_delete,
            has_submodules=verdict['has_submodules'],
        )
        return {
            **p,
            'pruned': True,
            'safe': True,
            'evidence': verdict['evidence'],
            'hadSubmodules': verdict['has_submodules'],
            'branchDeleted': branch_deleted,
        }
    if action == 'recreate' and os.path.lexists(p['path']):
        raise ValueError('worktree 路径已存在，保留原内容')
    if target.exists():
        if git(target, 'rev-parse', '--show-toplevel') != str(target) or git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir') != git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'):
            raise ValueError('已有路径不属于本任务 worktree：不是入口仓库的 worktree')
        actual = git(target, 'symbolic-ref', '--short', 'HEAD')
        if actual != p['branch']:
            # 已登记的 worktree（没有 legacy_match）只认登记的分支：同一目录换了分支就不是原来那张单的现场。
            # 未登记的旧数据才按名字认：分支必须完整等于 fleet/<任务名>-<8 位日期>[-<序号>]，
            # 只比前缀会把 evchain-api 这类别的任务接回来。
            task = p.get('task')
            own = bool(p.get('legacy_match') and task and re.fullmatch(r'fleet/' + re.escape(task) + r'-\d{8}(?:-\d+)?', actual))
            if not own:
                raise ValueError(f'已有路径不属于本任务 worktree：当前分支 {actual}，本单登记的分支是 {p["branch"]}')
            p = {**p, 'branch': actual}
        p = {k: v for k, v in p.items() if k not in ('legacy_match', 'adopt')}
        if not p.get('base'):
            # 还没推过的分支没有上游：接回时不因此失败，基点留空。
            upstream = subprocess.run(['git', '-C', str(target), 'rev-parse', '--abbrev-ref', '@{upstream}'], text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            p['base'] = upstream.stdout.strip() if upstream.returncode == 0 else None
        return p
    git(repo, 'fetch', 'origin')
    if action == 'recreate':
        stem = p.get('branch_stem') or p['branch']
        refs = set(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin').splitlines())
        sequence = int(p['branch'].rsplit('-', 1)[1]) + 1 if p.get('branch_stem') else 2
        while any(prefix + f'{stem}-{sequence}' in refs for prefix in ('refs/heads/', 'refs/remotes/origin/')):
            sequence += 1
        p = {**p, 'action': 'create', 'branch_stem': stem, 'branch': f'{stem}-{sequence}'}
    if p.get('base'):
        base = p['base']
    else:
        head = git(repo, 'ls-remote', '--symref', 'origin', 'HEAD').splitlines()[0]
        if not head.startswith('ref: refs/heads/'):
            raise ValueError('无法确定 origin 默认分支')
        base = 'origin/' + head.split('\t')[0].removeprefix('ref: refs/heads/')
    target.parent.mkdir(parents=True, exist_ok=True)
    git(repo, 'worktree', 'add', '-b', p['branch'], str(target), base)
    for sub in submodules_for(target, p.get('writes') or []):
        git(target, 'submodule', 'update', '--init', '--', sub)
    p['base'] = base
    return {k: v for k, v in p.items() if k not in ('legacy_match', 'adopt')}
