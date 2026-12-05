"""Worktree operations executed on the machine that runs the task."""
import json
import os
import re
from pathlib import Path
import subprocess


def git(cwd, *args):
    return subprocess.run(['git', '-C', str(cwd), *args], check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.strip()


def submodules_for(target, writes):
    """只初始化可写路径落在其中的子模块；默认一个都不拉（大仓全量 init 会卡十几分钟）。"""
    if not writes or not (Path(target) / '.gitmodules').exists():
        return []
    r = subprocess.run(['git', '-C', str(target), 'config', '-f', '.gitmodules', '--get-regexp', r'^submodule\..*\.path$'], text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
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


def execute(p):
    if p['action'] == 'aggregate-roots':
        return {'roots': aggregate_roots(p['paths'])}
    repo = Path(p['repo']).resolve()
    if p['action'] == 'exists':
        return {'exists': os.path.lexists(p['path'])}
    target = Path(p['path']).resolve()
    if p['action'] == 'prune':
        if git(target, 'status', '--porcelain', '--untracked-files=all'):
            raise ValueError('worktree 有未提交或未跟踪的改动')
        branch = git(target, 'symbolic-ref', '--short', 'HEAD')
        if branch != p['branch']:
            raise ValueError('worktree 分支已改变')
        git(target, 'fetch', 'origin', '--prune')
        base = p['base'].removeprefix('origin/').removeprefix('refs/heads/')
        refs = ['origin/' + base, 'origin/' + branch]
        if not any(subprocess.run(['git', '-C', str(target), 'merge-base', '--is-ancestor', 'HEAD', ref], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0 for ref in refs):
            raise ValueError('功能分支既未合回基础分支，也未推送同名远端分支')
        git(repo, 'worktree', 'remove', str(target))
        git(repo, 'branch', '-D', branch)
        return p
    if p['action'] == 'recreate' and os.path.lexists(p['path']):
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
    if p['action'] == 'recreate':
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
    return p
