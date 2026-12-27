"""Worktree operations executed on the machine that runs the task.

Self-contained (stdlib only) so fleet-go can ship and run this file directly on Mini.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import time


PROTECTED_BRANCHES = frozenset({
    'main', 'master', 'test', 'test-oversea', 'ai-dev', 'ai-dev-oversea',
    'example-product', 'prod', 'production',
})

SENSITIVE_IGNORED_RE = re.compile(
    r'backup|evidence|snapshot|dump|(?:^|/)(?:\.keep-data|\.env(?:\.[^/]+)?)(?:/|$)'
    r'|\.(?:bak|orig|sql|rdb|sqlite3?|db)(?:\.|$)|~$',
    re.I,
)

# Tight whitelist of purely rebuildable dependency / build caches.
# Any ignored file or directory outside this whitelist is preserved (fail-closed).
DISPOSABLE_IGNORED_BASENAMES = frozenset({
    'node_modules', '.next', '.turbo', '.cache', '.vite', '.parcel-cache',
    '.nuxt', '.svelte-kit', '__pycache__', '.pytest_cache', '.mypy_cache',
    '.ruff_cache', '.pnpm-store', '.yarn', '.DS_Store',
})

BROAD_FACILITY_ROOTS = frozenset({
    '/', '/tmp', '/private/tmp', '/var', '/private/var', '/Users', '/home',
    '/opt', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/Library', '/System',
})

PREVIEW_SCAN_SKIP_DIRS = frozenset({
    '.git', 'node_modules', 'logs', 'data', '__pycache__', 'install-locks',
    'ios-sim', 'bin', '.next', '.turbo',
})

DEFAULT_MIGRATE_MIN_AGE_HOURS = 24.0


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
        ['git', '--no-optional-locks', '-C', str(cwd), *args],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )


def git_dir_try(git_dir, *args):
    return subprocess.run(
        ['git', '--no-optional-locks', '--git-dir', str(git_dir), '--work-tree', str(git_dir), *args],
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
    if ct == os.sep:
        return cc == os.sep
    return cc == ct or cc.startswith(ct + os.sep)


def paths_overlap(a, b):
    """True iff a and b are equal or one contains the other (bidirectional)."""
    return path_within(a, b) or path_within(b, a)


def active_ref_overlaps(target, ref, home=None):
    # A generic working directory such as HOME does not imply use of every
    # descendant checkout; explicit references inside a checkout still do.
    broad = {canonical_path(p) for p in BROAD_FACILITY_ROOTS}
    broad.add(canonical_path(home or Path.home()))
    if canonical_path(ref) in broad and canonical_path(target) != canonical_path(ref):
        return path_within(target, ref)
    return paths_overlap(target, ref)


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


def _extract_json_abs_paths(value, out):
    if isinstance(value, str):
        s = value.strip()
        if s.startswith('/') and len(s) > 1 and '\n' not in s and '\r' not in s and not s.startswith('//'):
            out.append(s)
    elif isinstance(value, dict):
        for v in value.values():
            _extract_json_abs_paths(v, out)
    elif isinstance(value, list):
        for v in value:
            _extract_json_abs_paths(v, out)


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
            refs.append((f'LaunchAgent:{plist.name}', match))
    return refs


def crontab_refs(crontab_text=None):
    """Collect absolute paths referenced in the user's crontab."""
    if crontab_text is None:
        try:
            res = subprocess.run(
                ['crontab', '-l'],
                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired):
            return []
        if res.returncode != 0:
            return []
        crontab_text = res.stdout
    refs = []
    for raw_line in (crontab_text or '').splitlines():
        line = raw_line.strip()
        if not line or line.startswith('#'):
            continue
        for match in re.findall(r'/[^\s<>"\';|&()]+', line):
            cleaned = match.rstrip('.,:;')
            if len(cleaned) > 1:
                refs.append(('crontab', cleaned))
    return refs


def _read_holds_config(home_path):
    cfg_path = home_path / '.agent-fleet' / 'worktree-holds.json'
    if not cfg_path.is_file():
        return [], []
    try:
        data = json.loads(cfg_path.read_text(errors='replace'))
    except (OSError, ValueError):
        return [], []
    if not isinstance(data, dict):
        return [], []
    holds = [os.path.expanduser(p) for p in (data.get('holds') or []) if isinstance(p, str) and p.strip()]
    roots = [os.path.expanduser(p) for p in (data.get('symlinkRoots') or []) if isinstance(p, str) and p.strip()]
    return holds, roots


def hold_file_refs(home=None):
    """Collect paths explicitly pinned in ~/.agent-fleet/worktree-holds(.json|/)."""
    home_path = Path(home or Path.home())
    refs = []
    holds, _ = _read_holds_config(home_path)
    for p in holds:
        if p.startswith('/'):
            refs.append(('worktree-holds.json', p))
    holds_dir = home_path / '.agent-fleet' / 'worktree-holds'
    if holds_dir.is_dir():
        for entry in sorted(holds_dir.iterdir()):
            if entry.is_symlink():
                target = canonical_path(entry)
                refs.append((f'worktree-holds:{entry.name}', target))
            elif entry.is_file():
                if entry.suffix == '.json':
                    try:
                        data = json.loads(entry.read_text(errors='replace'))
                        paths = []
                        _extract_json_abs_paths(data, paths)
                        for p in paths:
                            refs.append((f'worktree-holds:{entry.name}', p))
                    except (OSError, ValueError):
                        pass
                else:
                    try:
                        for raw in entry.read_text(errors='replace').splitlines():
                            line = raw.split('#', 1)[0].strip()
                            if line:
                                expanded = os.path.expanduser(line)
                                if expanded.startswith('/'):
                                    refs.append((f'worktree-holds:{entry.name}', expanded))
                    except OSError:
                        pass
    return refs


def preview_stack_refs(home=None, symlink_roots=None):
    """Collect symlink targets and permanent src-* bases from local-dev / preview roots."""
    home_path = Path(home or Path.home())
    _, cfg_roots = _read_holds_config(home_path)
    env_roots = [
        os.path.expanduser(p.strip())
        for p in os.environ.get('FLEET_WORKTREE_SYMLINK_ROOTS', '').split(os.pathsep)
        if p.strip()
    ]
    roots = []
    seen_roots = set()

    def add_root(candidate):
        p = Path(candidate)
        if not p.is_dir():
            return
        real = canonical_path(p)
        if real not in seen_roots:
            seen_roots.add(real)
            roots.append(p)

    # Auto-discover ~/*-local-dev and ~/local-dev preview stack workspaces without hardcoding project names.
    try:
        for child in sorted(home_path.iterdir()):
            if child.is_dir() and not child.is_symlink():
                if child.name == 'local-dev' or child.name.endswith('-local-dev'):
                    add_root(child)
    except OSError:
        pass
    for r in (*cfg_roots, *env_roots, *(symlink_roots or [])):
        add_root(r)

    refs = []
    for root_dir in roots:
        try:
            level1 = sorted(root_dir.iterdir())
        except OSError:
            continue
        for entry in level1:
            if entry.is_symlink():
                target = canonical_path(entry)
                if not os.path.exists(target):
                    try:
                        target = os.path.abspath(os.path.join(str(entry.parent), os.readlink(entry)))
                    except OSError:
                        pass
                refs.append((f'preview-symlink:{root_dir.name}/{entry.name}', target))
                continue
            if not entry.is_dir() or entry.name in PREVIEW_SCAN_SKIP_DIRS:
                continue
            if entry.name.startswith('src-'):
                refs.append((f'preview-stack:{root_dir.name}/{entry.name}', canonical_path(entry)))
            try:
                level2 = sorted(entry.iterdir())
            except OSError:
                continue
            for sub in level2:
                if sub.is_symlink():
                    target = canonical_path(sub)
                    if not os.path.exists(target):
                        try:
                            target = os.path.abspath(os.path.join(str(sub.parent), os.readlink(sub)))
                        except OSError:
                            pass
                    refs.append((f'preview-symlink:{root_dir.name}/{entry.name}/{sub.name}', target))
    return refs


def gcp_preview_refs(home=None):
    """Collect worktree paths referenced by ~/.agent-fleet/gcp-preview/*/(sources|*manifest*).json."""
    root = Path(home or Path.home()) / '.agent-fleet' / 'gcp-preview'
    if not root.is_dir():
        return []
    refs = []
    try:
        slot_dirs = sorted(root.iterdir())
    except OSError:
        return []
    for slot_dir in slot_dirs:
        if not slot_dir.is_dir():
            continue
        try:
            entries = sorted(slot_dir.iterdir())
        except OSError:
            continue
        for jf in entries:
            if not jf.is_file() or jf.suffix != '.json':
                continue
            if jf.name != 'sources.json' and 'manifest' not in jf.name:
                continue
            label = f'gcp-preview:{slot_dir.name}/{jf.name}'
            try:
                raw = jf.read_text(errors='replace')
            except OSError:
                continue
            try:
                data = json.loads(raw)
                paths = []
                _extract_json_abs_paths(data, paths)
                for p in paths:
                    refs.append((label, p))
            except ValueError:
                for match in re.findall(r'/[^\s<>"\']+', raw):
                    refs.append((label, match))
    return refs


def collect_facility_refs(home=None, *, symlink_roots=None, crontab_text=None):
    """Collect deduplicated facility/permanent workspace references across all host sources."""
    raw = []
    raw.extend(preview_stack_refs(home=home, symlink_roots=symlink_roots))
    raw.extend(gcp_preview_refs(home=home))
    raw.extend(hold_file_refs(home=home))
    raw.extend(crontab_refs(crontab_text=crontab_text))
    raw.extend(launch_agent_refs(home=home))

    seen = {}
    deduped = []
    for label, path in raw:
        if not path:
            continue
        key = canonical_path(path)
        if key not in seen:
            seen[key] = label
            deduped.append((label, key))
    return deduped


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


def is_disposable_ignored(rel_path):
    """Return True iff rel_path is a known rebuildable cache path and never sensitive."""
    norm = rel_path.strip().strip('"').rstrip('/')
    if not norm:
        return False
    if SENSITIVE_IGNORED_RE.search(norm):
        return False
    if norm == '.husky/_' or norm.endswith('/.husky/_'):
        return True
    if norm.endswith('.tsbuildinfo'):
        return True
    parts = norm.split('/')
    return any(part in DISPOSABLE_IGNORED_BASENAMES for part in parts)


def protected_ignored_entries(repo_dir):
    """Return (entries, error_str) for non-disposable ignored entries inside repo_dir."""
    ign = git_try(repo_dir, 'status', '--porcelain', '--ignored=matching', '--untracked-files=normal')
    if ign.returncode != 0:
        return [], '无法检查忽略文件状态'
    kept = []
    for line in ign.stdout.splitlines():
        if line.startswith('!! '):
            rel_path = line[3:].strip().strip('"')
            if not is_disposable_ignored(rel_path):
                kept.append(rel_path)
    return kept, None


def submodule_gitdir_unsafe_reasons(sub_gitdir, rel):
    """Audit a submodule gitdir (via --git-dir) for stash, unpushed commits, and local branches."""
    reasons = []
    stash = git_dir_try(sub_gitdir, 'rev-parse', '--verify', '--quiet', 'refs/stash')
    if stash.returncode == 0 and stash.stdout.strip():
        reasons.append(f'子模块存在未清理的 stash：{rel}')

    rem = git_dir_try(sub_gitdir, 'remote')
    if rem.returncode != 0 or not rem.stdout.strip():
        reasons.append(f'子模块无远端，无法确认提交安全：{rel}')
    else:
        unpushed = git_dir_try(sub_gitdir, 'rev-list', '-n', '1', 'HEAD', '--branches', '--not', '--remotes', '--tags')
        if unpushed.returncode != 0:
            reasons.append(f'子模块提交历史检查失败：{rel}')
        elif unpushed.stdout.strip():
            reasons.append(f'子模块存在不在远端的提交：{rel} ({unpushed.stdout.strip()[:10]})')

    head_sym = git_dir_try(sub_gitdir, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    attached_branch = head_sym.stdout.strip() if head_sym.returncode == 0 else None
    default_sym = git_dir_try(sub_gitdir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
    default_branch = None
    if default_sym.returncode == 0 and default_sym.stdout.strip():
        default_branch = default_sym.stdout.strip().removeprefix('origin/')

    heads = git_dir_try(sub_gitdir, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
    if heads.returncode != 0:
        reasons.append(f'子模块分支检查失败：{rel}')
    else:
        unsafe_branches = []
        for line in heads.stdout.splitlines():
            if not line.strip():
                continue
            br_name, _, br_sha = line.partition(' ')
            if attached_branch and br_name == attached_branch:
                unsafe_branches.append(br_name)
                continue
            rem_ref = git_dir_try(sub_gitdir, 'rev-parse', '--verify', '--quiet', f'refs/remotes/origin/{br_name}')
            rem_sha = rem_ref.stdout.strip() if rem_ref.returncode == 0 else None
            is_clone_default = (
                attached_branch is None
                and rem_sha is not None
                and rem_sha == br_sha
                and (br_name == default_branch if default_branch else br_name in ('main', 'master'))
            )
            if not is_clone_default:
                unsafe_branches.append(br_name)
        if unsafe_branches:
            sample = '、'.join(unsafe_branches[:3]) + (f' 等 {len(unsafe_branches)} 个' if len(unsafe_branches) > 3 else '')
            reasons.append(f'子模块存在本地分支：{rel} ({sample})')
    return reasons


def find_worktree_gitdir(repo, target):
    """Locate .git/worktrees/<id> matching target path (even when target directory is missing)."""
    common = git_try(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if common.returncode != 0 or not common.stdout.strip():
        return None
    wt_root = Path(common.stdout.strip()) / 'worktrees'
    if not wt_root.is_dir():
        return None
    target_real = canonical_path(target)
    try:
        children = sorted(wt_root.iterdir())
    except OSError:
        return None
    for wt_dir in children:
        if not wt_dir.is_dir():
            continue
        gd_file = wt_dir / 'gitdir'
        if not gd_file.is_file():
            continue
        try:
            raw = gd_file.read_text(errors='replace').strip()
        except OSError:
            continue
        if not raw:
            continue
        gd_path = Path(raw)
        if not gd_path.is_absolute():
            gd_path = (wt_dir / gd_path)
        wt_path = gd_path.parent if gd_path.name == '.git' else gd_path
        if canonical_path(wt_path) == target_real:
            return wt_dir
    return None


def discover_submodule_gitdirs(wt_gitdir, prefix=''):
    """Find all submodule gitdirs under <wt_gitdir>/modules (recursively for nested submodules)."""
    modules_dir = Path(wt_gitdir) / 'modules'
    if not modules_dir.is_dir():
        return []
    found = []

    def walk(cur_dir, rel_parts):
        try:
            entries = sorted(cur_dir.iterdir())
        except OSError:
            return
        for child in entries:
            if not child.is_dir() or child.is_symlink():
                continue
            is_gitdir = (child / 'HEAD').is_file() and (
                (child / 'objects').is_dir() or (child / 'commondir').is_file()
            )
            cur_rel = '/'.join((*rel_parts, child.name))
            label = f'{prefix}{cur_rel}'
            if is_gitdir:
                found.append((label, child))
                found.extend(discover_submodule_gitdirs(child, prefix=f'{label}/'))
            else:
                walk(child, (*rel_parts, child.name))

    walk(modules_dir, ())
    return found


def any_ref_contains(repo, sha):
    """Return (contained: bool, error: str|None) checking refs/heads, refs/remotes, refs/tags."""
    res = git_try(repo, 'for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags')
    if res.returncode != 0:
        return False, f'无法核验提交引用归属 ({sha[:10]})'
    refs = [
        line.strip() for line in res.stdout.splitlines()
        if line.strip() and not line.strip().endswith('/HEAD')
    ]
    return bool(refs), None


def submodule_unsafe_reasons(sub_abs, rel):
    """Deep-audit an initialized submodule before allowing --force worktree removal."""
    reasons = []
    sub_st = git_try(sub_abs, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
    if sub_st.returncode != 0:
        reasons.append(f'子模块状态检查失败：{rel}')
        return reasons
    if sub_st.stdout.strip():
        reasons.append(f'子模块有未提交或未跟踪的改动：{rel}')

    # Stash inside submodule gitdir (.git/worktrees/<id>/modules/<name>) would be destroyed by --force.
    stash = git_try(sub_abs, 'rev-parse', '--verify', '--quiet', 'refs/stash')
    if stash.returncode == 0 and stash.stdout.strip():
        reasons.append(f'子模块存在未清理的 stash：{rel}')

    # Check remotes, unpushed commits on HEAD or any local branch, and local branches.
    rem = git_try(sub_abs, 'remote')
    if rem.returncode != 0 or not rem.stdout.strip():
        reasons.append(f'子模块无远端，无法确认提交安全：{rel}')
    else:
        unpushed = git_try(sub_abs, 'rev-list', '-n', '1', 'HEAD', '--branches', '--not', '--remotes', '--tags')
        if unpushed.returncode != 0:
            reasons.append(f'子模块提交历史检查失败：{rel}')
        elif unpushed.stdout.strip():
            reasons.append(f'子模块存在不在远端的提交：{rel} ({unpushed.stdout.strip()[:10]})')

    # Local branches check: a freshly initialized submodule has detached HEAD and at most
    # the cloned default branch matching origin/<default>. Any other local branch, any diverged
    # local branch, or an attached HEAD branch is preserved.
    head_sym = git_try(sub_abs, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    attached_branch = head_sym.stdout.strip() if head_sym.returncode == 0 else None
    default_sym = git_try(sub_abs, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
    default_branch = None
    if default_sym.returncode == 0 and default_sym.stdout.strip():
        default_branch = default_sym.stdout.strip().removeprefix('origin/')

    heads = git_try(sub_abs, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')
    if heads.returncode != 0:
        reasons.append(f'子模块分支检查失败：{rel}')
    else:
        unsafe_branches = []
        for line in heads.stdout.splitlines():
            if not line.strip():
                continue
            br_name, _, br_sha = line.partition(' ')
            if attached_branch and br_name == attached_branch:
                unsafe_branches.append(br_name)
                continue
            rem_ref = git_try(sub_abs, 'rev-parse', '--verify', '--quiet', f'refs/remotes/origin/{br_name}')
            rem_sha = rem_ref.stdout.strip() if rem_ref.returncode == 0 else None
            is_clone_default = (
                attached_branch is None
                and rem_sha is not None
                and rem_sha == br_sha
                and (br_name == default_branch if default_branch else br_name in ('main', 'master'))
            )
            if not is_clone_default:
                unsafe_branches.append(br_name)
        if unsafe_branches:
            sample = '、'.join(unsafe_branches[:3]) + (f' 等 {len(unsafe_branches)} 个' if len(unsafe_branches) > 3 else '')
            reasons.append(f'子模块存在本地分支：{rel} ({sample})')

    # Protected / non-disposable ignored files inside submodule (e.g. .env, local-notes/backup.sql).
    sub_ign, sub_ign_err = protected_ignored_entries(sub_abs)
    if sub_ign_err:
        reasons.append(f'子模块忽略文件检查失败：{rel}')
    elif sub_ign:
        sample = '、'.join(sub_ign[:3]) + (f' 等 {len(sub_ign)} 项' if len(sub_ign) > 3 else '')
        reasons.append(f'子模块含受保护忽略文件：{rel} ({sample})')

    # Recursively audit nested initialized submodules.
    for nested_rel, nested_abs in initialized_submodules(sub_abs):
        reasons.extend(submodule_unsafe_reasons(nested_abs, f'{rel}/{nested_rel}'))

    return reasons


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
        reasons.extend(submodule_unsafe_reasons(sub_abs, rel))
    kept_ign, ign_err = protected_ignored_entries(target)
    if ign_err:
        reasons.append(ign_err)
    elif kept_ign:
        sample = '、'.join(kept_ign[:3]) + (f' 等 {len(kept_ign)} 项' if len(kept_ign) > 3 else '')
        reasons.append(f'含受保护忽略文件：{sample}')
    return reasons, subs


def worktree_last_modified(target):
    """Return latest mtime among worktree root, index, HEAD, and logs/HEAD."""
    target = Path(target)
    paths = [target]
    gd = git_try(target, 'rev-parse', '--path-format=absolute', '--git-dir')
    if gd.returncode == 0 and gd.stdout.strip():
        gitdir = Path(gd.stdout.strip())
        paths.extend([gitdir / 'index', gitdir / 'HEAD', gitdir / 'logs' / 'HEAD'])
    latest = 0.0
    for p in paths:
        try:
            st = p.lstat()
            if st.st_mtime > latest:
                latest = st.st_mtime
        except OSError:
            continue
    return latest if latest > 0 else None


def has_origin(repo):
    r = git_try(repo, 'remote', 'get-url', 'origin')
    return r.returncode == 0 and bool(r.stdout.strip())


def is_github_origin(repo):
    r = git_try(repo, 'remote', 'get-url', 'origin')
    if r.returncode != 0:
        return False
    url = r.stdout.strip()
    return bool(re.search(r'(?:^|[@/:])github\.com[:/]', url, re.I))


def parse_github_owner_repo(repo):
    r = git_try(repo, 'remote', 'get-url', 'origin')
    if r.returncode != 0:
        return None
    url = r.stdout.strip()
    m = re.search(r'(?:^|[@/:])github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$', url, re.I)
    if not m:
        return None
    return m.group(1), m.group(2)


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


def parse_graphql_pr_pages(raw_stdout):
    """Parse `gh api graphql --paginate --slurp` output and fail closed on errors or truncation."""
    try:
        parsed = json.loads(raw_stdout or '[]')
    except ValueError as exc:
        return {
            'available': False, 'applicable': True, 'status': 'error',
            'truncated': False, 'error': f'gh 返回非法 JSON: {exc}', 'prs': [],
        }
    pages = [parsed] if isinstance(parsed, dict) else parsed
    if not isinstance(pages, list) or not pages:
        return {
            'available': False, 'applicable': True, 'status': 'error',
            'truncated': False, 'error': 'gh 返回空分页结果', 'prs': [],
        }
    prs = []
    last_has_next = False
    for page in pages:
        if not isinstance(page, dict):
            return {
                'available': False, 'applicable': True, 'status': 'error',
                'truncated': False, 'error': 'gh 分页结果结构异常', 'prs': [],
            }
        if page.get('errors'):
            first = page['errors'][0]
            msg = first.get('message') if isinstance(first, dict) else str(first)
            return {
                'available': False, 'applicable': True, 'status': 'error',
                'truncated': False, 'error': f'GitHub GraphQL 错误: {msg}', 'prs': [],
            }
        pr_conn = ((page.get('data') or {}).get('repository') or {}).get('pullRequests')
        if not isinstance(pr_conn, dict):
            return {
                'available': False, 'applicable': True, 'status': 'error',
                'truncated': False, 'error': 'GitHub GraphQL 缺少 pullRequests 字段', 'prs': [],
            }
        nodes = pr_conn.get('nodes')
        page_info = pr_conn.get('pageInfo')
        if not isinstance(nodes, list) or not isinstance(page_info, dict):
            return {
                'available': False, 'applicable': True, 'status': 'error',
                'truncated': False, 'error': 'GitHub GraphQL 缺少 nodes/pageInfo', 'prs': [],
            }
        for node in nodes:
            if isinstance(node, dict):
                prs.append(node)
        last_has_next = bool(page_info.get('hasNextPage'))

    if last_has_next:
        return {
            'available': False, 'applicable': True, 'status': 'truncated',
            'truncated': True,
            'error': f'PR 列表分页截断（已拉 {len(prs)} 条，hasNextPage 仍为 true）',
            'prs': [],
        }
    return {
        'available': True, 'applicable': True, 'status': 'ok',
        'truncated': False, 'error': None, 'prs': prs,
    }


def load_github_prs(repo, branch=None, *, runner=None, timeout=None):
    """Fetch ALL pages of GitHub PRs via GraphQL cursor pagination; fail closed on any error/truncation."""
    if not is_github_origin(repo):
        return {
            'available': True, 'applicable': False, 'status': 'not_github',
            'truncated': False, 'error': None, 'prs': [],
        }
    parsed_origin = parse_github_owner_repo(repo)
    if not parsed_origin:
        return {
            'available': False, 'applicable': True, 'status': 'error',
            'truncated': False, 'error': '无法解析 origin 的 GitHub owner/repo', 'prs': [],
        }
    owner, repo_name = parsed_origin
    if branch:
        query = (
            'query($owner: String!, $repo: String!, $headRefName: String!, $endCursor: String) {'
            '  repository(owner: $owner, name: $repo) {'
            '    pullRequests(first: 100, after: $endCursor, headRefName: $headRefName, states: [OPEN, CLOSED, MERGED]) {'
            '      pageInfo { hasNextPage endCursor }'
            '      nodes { number state headRefName headRefOid }'
            '    }'
            '  }'
            '}'
        )
        use_timeout = timeout if timeout is not None else 30
    else:
        query = (
            'query($owner: String!, $repo: String!, $endCursor: String) {'
            '  repository(owner: $owner, name: $repo) {'
            '    pullRequests(first: 100, after: $endCursor, states: [OPEN, CLOSED, MERGED]) {'
            '      pageInfo { hasNextPage endCursor }'
            '      nodes { number state headRefName headRefOid }'
            '    }'
            '  }'
            '}'
        )
        use_timeout = timeout if timeout is not None else 120

    cmd = [
        'gh', 'api', 'graphql', '--paginate', '--slurp',
        '-f', f'owner={owner}', '-f', f'repo={repo_name}',
        '-f', f'query={query}',
    ]
    if branch:
        cmd.extend(['-f', f'headRefName={branch}'])

    run_fn = runner or subprocess.run
    try:
        res = run_fn(cmd, cwd=str(repo), text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=use_timeout)
    except FileNotFoundError:
        return {
            'available': False, 'applicable': True, 'status': 'unavailable',
            'truncated': False, 'error': 'gh 命令不可用', 'prs': [],
        }
    except subprocess.TimeoutExpired:
        return {
            'available': False, 'applicable': True, 'status': 'timeout',
            'truncated': False, 'error': f'gh 查询 PR 超时 ({use_timeout}s)', 'prs': [],
        }
    except OSError as exc:
        return {
            'available': False, 'applicable': True, 'status': 'error',
            'truncated': False, 'error': f'gh 执行失败: {exc}', 'prs': [],
        }
    if res.returncode != 0:
        err_text = (res.stderr or res.stdout or '').strip()
        first_line = err_text.splitlines()[0][:160] if err_text else f'exit {res.returncode}'
        return {
            'available': False, 'applicable': True, 'status': 'error',
            'truncated': False, 'error': f'gh 查询失败: {first_line}', 'prs': [],
        }
    return parse_graphql_pr_pages(res.stdout)


def pr_status_unavailable_reason(repo, pr_data):
    """Return error description when PR status could not be verified (fail-closed)."""
    if pr_data is None:
        if is_github_origin(repo):
            return 'PR 状态未查询'
        return None
    if pr_data.get('status') == 'not_github' or pr_data.get('applicable') is False:
        return None
    if pr_data.get('truncated'):
        return pr_data.get('error') or 'PR 列表分页截断'
    if not pr_data.get('available', False):
        return pr_data.get('error') or 'gh 不可用或查询超时'
    return None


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
    """Check if commit/branch is safely in remote or matched by a merged/closed PR.

    Fail-closed: whenever PR status is unavailable or truncated, refuse removal & branch -D.
    """
    pr_err = pr_status_unavailable_reason(repo, pr_data)
    if pr_err:
        return False, f'PR 状态不可用，按 fail-closed 保留：{pr_err}', None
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


def remove_missing_worktree(repo, target):
    """Remove a single verified-safe missing worktree registration without whole-repo prune."""
    res = subprocess.run(
        ['git', '-C', str(repo), 'worktree', 'remove', str(target)],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if res.returncode != 0:
        raise ValueError(f'清理缺失 worktree 登记失败：{(res.stderr or res.stdout).strip()}')


def remove_worktree(repo, target, branch=None, has_submodules=False):
    """Remove a verified-clean, unlocked worktree (including pre-audited ones with submodules)."""
    cmd = ['git', '-C', str(repo), 'worktree', 'remove']
    if has_submodules:
        cmd.append('--force')
    cmd.append(str(target))
    res = subprocess.run(cmd, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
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
    protect_detached=True,
    managed_root=None,
    min_age_hours=0,
    now=None,
    home=None,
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
        branch = entry.get('branch')
        detached = bool(entry.get('detached')) or not branch
        head_sha = entry.get('head')

        if entry.get('locked'):
            reasons.append(f'路径已缺失但 worktree 已锁定 ({entry["locked"]})')

        for ref_label, ref_path in (active_refs or []):
            if not ref_path:
                continue
            if active_ref_overlaps(target_real, ref_path, home):
                reasons.append(f'被在途任务引用：{ref_label}')
                break

        broad = set(BROAD_FACILITY_ROOTS)
        broad.add(canonical_path(home or Path.home()))
        fac_hit = None
        fac_ancestor_hit = None
        for fac_label, fac_path in (facility_refs or []):
            if not fac_path:
                continue
            fac_real = canonical_path(fac_path)
            if path_within(target_real, fac_real):
                fac_hit = fac_label
                break
            if fac_ancestor_hit is None and fac_real not in broad and path_within(fac_real, target_real):
                fac_ancestor_hit = fac_label
        if fac_hit or fac_ancestor_hit:
            reasons.append(f'被本机设施引用：{fac_hit or fac_ancestor_hit}')

        if detached:
            if not head_sha:
                reasons.append('无法解析已缺失 worktree 的 HEAD 提交')
            else:
                contained, ref_err = any_ref_contains(repo, head_sha)
                if ref_err:
                    reasons.append(ref_err)
                elif not contained:
                    reasons.append(f'已缺失 worktree 的 detached HEAD 提交不被任何本地/远端/标签引用包含 ({head_sha[:10]})')

        wt_gitdir = find_worktree_gitdir(repo, target)
        if wt_gitdir is None:
            reasons.append('无法定位已缺失 worktree 的 Git 元数据目录，按 fail-closed 保留')
        else:
            sub_gitdirs = discover_submodule_gitdirs(wt_gitdir)
            has_submodules = bool(sub_gitdirs)
            for sub_rel, sub_gitdir in sub_gitdirs:
                reasons.extend(submodule_gitdir_unsafe_reasons(sub_gitdir, sub_rel))

        safe = len(reasons) == 0
        return {
            'repo': str(repo),
            'path': str(target),
            'branch': branch,
            'head': head_sha,
            'detached': detached,
            'safe': safe,
            'action': 'prune-metadata' if safe else 'keep',
            'reasons': reasons,
            'evidence': '路径已缺失且已核验无独有提交与子模块风险，可逐条清理登记' if safe else None,
            'has_submodules': has_submodules,
        }

    if entry.get('locked'):
        reasons.append(f'worktree 已锁定 ({entry["locked"]})')

    # Bidirectional active task protection: worktree under OR above any active ref is in use.
    for ref_label, ref_path in (active_refs or []):
        if not ref_path:
            continue
        if active_ref_overlaps(target_real, ref_path, home):
            reasons.append(f'被在途任务引用：{ref_label}')
            break

    # Facility/permanent workspace protection (LaunchAgents, crontab, preview symlinks, gcp-preview manifests, holds).
    # Prefer direct/contained match over ancestor match so exact preview/manifest labels surface clearly.
    broad = set(BROAD_FACILITY_ROOTS)
    broad.add(canonical_path(home or Path.home()))
    fac_hit = None
    fac_ancestor_hit = None
    for fac_label, fac_path in (facility_refs or []):
        if not fac_path:
            continue
        fac_real = canonical_path(fac_path)
        if path_within(target_real, fac_real):
            fac_hit = fac_label
            break
        if fac_ancestor_hit is None and fac_real not in broad and path_within(fac_real, target_real):
            fac_ancestor_hit = fac_label
    if fac_hit or fac_ancestor_hit:
        reasons.append(f'被本机设施引用：{fac_hit or fac_ancestor_hit}')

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

    if min_age_hours and min_age_hours > 0:
        last_mod = worktree_last_modified(target)
        if last_mod is None:
            reasons.append('无法确认最近修改时间，按 fail-closed 保留')
        else:
            ref_now = time.time() if now is None else now
            age_hours = (ref_now - last_mod) / 3600.0
            if age_hours < min_age_hours:
                reasons.append(f'最近 {min_age_hours:g}h 内有改动（约 {max(age_hours, 0.0):.1f}h 前），保留观察')

    dirty, subs = dirty_reasons(target)
    has_submodules = bool(subs)
    reasons.extend(dirty)

    branch = entry.get('branch')
    detached = bool(entry.get('detached')) or not branch
    head_sha = entry.get('head')
    if not head_sha:
        hr = git_try(target, 'rev-parse', 'HEAD')
        head_sha = hr.stdout.strip() if hr.returncode == 0 else None

    effective_managed_root = managed_root if managed_root is not None else default_root(home=home)

    if not head_sha:
        reasons.append('无法解析 HEAD 提交')
    elif detached:
        refs = remote_containing_refs(repo, head_sha)
        if not refs:
            reasons.append(f'detached HEAD 提交未进远端 ({head_sha[:10]})')
        if expected_branch:
            # If a registered task worktree became detached, also make sure its registered
            # local branch does not hold unpushed commits or open/unverified PRs before removing.
            br_sha_res = git_try(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + expected_branch)
            if br_sha_res.returncode == 0 and br_sha_res.stdout.strip():
                br_sha = br_sha_res.stdout.strip()
                ok_br, br_block, _ = remote_or_pr_safety(repo, br_sha, expected_branch, base, pr_data)
                if not ok_br:
                    reasons.append(br_block or f'worktree 为 detached HEAD，但登记分支 {expected_branch} 仍有未推送提交')
        is_fleet_owned = bool(expected_branch) or (
            effective_managed_root is not None and path_within(effective_managed_root, target_real)
        )
        if protect_detached and not is_fleet_owned:
            reasons.append('detached HEAD 默认保留（无法证明无外部引用）')
        if refs and not any(
            k in r for r in reasons for k in ('detached HEAD', '未关闭 PR', 'PR 状态不可用')
        ):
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


def migrate_worktrees(
    repos,
    *,
    apply=False,
    no_fetch=False,
    active_refs=None,
    facility_refs=None,
    proc_cwds=None,
    pr_lookup=None,
    home=None,
    symlink_roots=None,
    crontab_text=None,
    min_age_hours=DEFAULT_MIGRATE_MIN_AGE_HOURS,
    now=None,
    managed_root=None,
):
    """Audit (and with apply=True, safely clean) legacy worktrees across repos & submodules."""
    discovered = discover_repos(repos)
    live_proc_check = proc_cwds is None
    if proc_cwds is None:
        proc_cwds = active_process_cwds()
    if facility_refs is None:
        facility_refs = collect_facility_refs(home=home, symlink_roots=symlink_roots, crontab_text=crontab_text)
    effective_managed_root = managed_root if managed_root is not None else default_root(home=home)
    reclaimed, pruned_meta, kept, errors = [], [], [], []

    for repo in discovered:
        entries = list_worktrees(repo)
        has_candidates = any(
            not e.get('is_main') and not e.get('bare')
            for e in entries
        )
        has_named_candidates = any(
            not e.get('is_main') and not e.get('bare') and Path(e['path']).exists()
            and not e.get('detached') and e.get('branch')
            for e in entries
        )
        fetch_err = None
        if has_candidates and not no_fetch and has_origin(repo):
            fetch_res = git_try(repo, 'fetch', 'origin', '--prune')
            if fetch_res.returncode != 0:
                err_text = (fetch_res.stderr or fetch_res.stdout or '').strip()
                first_line = err_text.splitlines()[0][:160] if err_text else f'exit {fetch_res.returncode}'
                fetch_err = f'git fetch origin --prune 失败：{first_line}'
                errors.append({'path': str(repo), 'error': fetch_err})

        if fetch_err:
            for entry in entries:
                target = Path(entry['path'])
                target_real = canonical_path(target)
                is_main_or_meta = entry.get('is_main') or entry.get('bare') or '/.git/' in target_real or target_real.endswith('/.git')
                kept.append({
                    'repo': str(repo),
                    'path': str(target),
                    'branch': entry.get('branch'),
                    'head': entry.get('head'),
                    'detached': bool(entry.get('detached')) or not entry.get('branch'),
                    'safe': False,
                    'action': 'keep',
                    'reasons': ['主克隆或 Git 元数据路径，绝不回收'] if is_main_or_meta else [f'fetch origin 失败，本轮保留该仓全部候选：{fetch_err}'],
                    'evidence': None,
                    'has_submodules': False,
                })
            continue

        if has_named_candidates:
            pr_data = pr_lookup(repo) if pr_lookup is not None else load_github_prs(repo)
            pr_err = pr_status_unavailable_reason(repo, pr_data)
            if pr_err:
                errors.append({'path': str(repo), 'error': f'PR 状态查询失败：{pr_err}'})
        else:
            pr_data = {'available': True, 'applicable': False, 'status': 'not_needed', 'truncated': False, 'error': None, 'prs': []}

        for entry in entries:
            verdict = assess_worktree(
                repo,
                entry,
                active_refs=active_refs,
                facility_refs=facility_refs,
                proc_cwds=proc_cwds,
                pr_data=pr_data,
                protect_default_branches=True,
                protect_detached=True,
                managed_root=effective_managed_root,
                min_age_hours=min_age_hours,
                now=now,
                home=home,
            )
            if verdict['action'] == 'remove':
                if apply:
                    # TOCTOU guard: re-verify status/submodules and live cwd immediately before removal.
                    recheck_reasons, recheck_subs = dirty_reasons(Path(verdict['path']))
                    if live_proc_check:
                        try:
                            cwd_hits = processes_using(verdict['path'])
                            if cwd_hits:
                                recheck_reasons.append('删除前复检发现进程 cwd 占用')
                        except RuntimeError as exc:
                            recheck_reasons.append(str(exc))
                    if recheck_reasons:
                        verdict['safe'] = False
                        verdict['action'] = 'keep'
                        verdict['reasons'].extend(recheck_reasons)
                        errors.append({'path': verdict['path'], 'error': '；'.join(recheck_reasons)})
                        kept.append(verdict)
                        continue
                    try:
                        branch_deleted = remove_worktree(
                            repo,
                            Path(verdict['path']),
                            branch=None if verdict['detached'] else verdict['branch'],
                            has_submodules=bool(recheck_subs),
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
                if apply:
                    try:
                        remove_missing_worktree(repo, verdict['path'])
                        verdict['applied'] = True
                        pruned_meta.append(verdict)
                    except ValueError as exc:
                        verdict['safe'] = False
                        verdict['action'] = 'keep'
                        verdict['reasons'].append(str(exc))
                        errors.append({'path': verdict['path'], 'error': str(exc)})
                        kept.append(verdict)
                else:
                    verdict['applied'] = False
                    pruned_meta.append(verdict)
            else:
                kept.append(verdict)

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
            facility_refs=p.get('facility_refs'),
            proc_cwds=p.get('proc_cwds'),
            home=p.get('home'),
            symlink_roots=p.get('symlink_roots'),
            crontab_text=p.get('crontab_text'),
            min_age_hours=p.get('min_age_hours', DEFAULT_MIGRATE_MIN_AGE_HOURS),
        )
    repo = Path(p['repo']).resolve()
    if action == 'desktop-read':
        parent = Path(p['desktop_parent']).resolve()
        revision = p.get('revision')
        if parent in repo.parents and not revision:
            return None
        resolved = git_try(repo, 'rev-parse', '--verify', '--end-of-options', (revision or 'HEAD') + '^{commit}')
        if resolved.returncode or git(repo, 'rev-parse', '--show-toplevel') != str(repo):
            raise ValueError('无法确认 Gemini 只读仓库根目录或指定提交，未投递。')
        path = worktree_path(repo, p['task'], root=parent / '.gemini-worktrees')
        return {'repo': p['repo'], 'path': str(path), 'sha': resolved.stdout.strip()}
    if action == 'exists':
        return {'exists': os.path.lexists(p['path'])}
    target = Path(p['path']).resolve()
    if p.get('desktop_parent') and Path(p['desktop_parent']).resolve() not in target.parents:
        raise ValueError('Gemini 桌面工作树必须位于已关联的 macmini 目录下。')
    if action == 'prune':
        if not target.exists():
            entry = find_worktree_entry(repo, target)
            if not entry:
                raise ValueError('worktree 路径不存在')
            if not p.get('no_fetch') and has_origin(repo):
                git(repo, 'fetch', 'origin', '--prune')
            fac_refs = p.get('facility_refs')
            if fac_refs is None:
                fac_refs = collect_facility_refs(
                    home=p.get('home'),
                    symlink_roots=p.get('symlink_roots'),
                    crontab_text=p.get('crontab_text'),
                )
            verdict = assess_worktree(
                repo,
                entry,
                expected_branch=p.get('branch'),
                base=p.get('base'),
                active_refs=p.get('active_refs') or [],
                facility_refs=fac_refs,
                proc_cwds=p.get('proc_cwds'),
                protect_default_branches=False,
                protect_detached=not bool(p.get('allow_detached')),
                managed_root=p.get('managed_root') or default_root(home=p.get('home')),
                min_age_hours=p.get('min_age_hours', 0),
                home=p.get('home'),
            )
            if p.get('dry_run'):
                return {**p, **verdict, 'pruned': False}
            if not verdict['safe']:
                raise ValueError('；'.join(verdict['reasons']))
            remove_missing_worktree(repo, entry['path'])
            return {
                **p,
                'pruned': True,
                'safe': True,
                'evidence': verdict['evidence'] or '路径已缺失，已逐条清理残留登记',
            }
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
        fac_refs = p.get('facility_refs')
        if fac_refs is None:
            fac_refs = collect_facility_refs(
                home=p.get('home'),
                symlink_roots=p.get('symlink_roots'),
                crontab_text=p.get('crontab_text'),
            )
        verdict = assess_worktree(
            repo,
            entry,
            expected_branch=p.get('branch'),
            base=p.get('base'),
            active_refs=p.get('active_refs') or [],
            facility_refs=fac_refs,
            proc_cwds=p.get('proc_cwds'),
            pr_data=pr_data,
            protect_default_branches=False,
            protect_detached=not bool(p.get('allow_detached')),
            managed_root=p.get('managed_root') or default_root(home=p.get('home')),
            min_age_hours=p.get('min_age_hours', 0),
            home=p.get('home'),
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
    local_base = p.pop('local_base', False)
    if local_base:
        p['base'] = p.get('base') or git(repo, 'rev-parse', 'HEAD')
    else:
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
    checkout = ['-c', 'checkout.workers=8'] if local_base else []
    git(repo, *checkout, 'worktree', 'add', '-b', p['branch'], str(target), base)
    for sub in submodules_for(target, p.get('writes') or []):
        git(target, 'submodule', 'update', '--init', '--', sub)
    p['base'] = base
    return {k: v for k, v in p.items() if k not in ('legacy_match', 'adopt')}
