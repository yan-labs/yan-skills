import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('worktree', Path(__file__).resolve().parents[1] / 'src/worktree.py')
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


def run_git(*args, env=None):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)


def file_allow_env():
    env = dict(os.environ)
    env['GIT_CONFIG_COUNT'] = '1'
    env['GIT_CONFIG_KEY_0'] = 'protocol.file.allow'
    env['GIT_CONFIG_VALUE_0'] = 'always'
    return env


def make_repo(root, name='repo'):
    remote = root / (name + '-remote.git')
    repo = root / name
    run_git('git', 'init', '--bare', str(remote))
    run_git('git', 'clone', str(remote), str(repo))
    run_git('git', '-C', str(repo), 'config', 'user.email', 'test@example.invalid')
    run_git('git', '-C', str(repo), 'config', 'user.name', 'test')
    (repo / 'README.md').write_text('init\n')
    (repo / '.gitignore').write_text('node_modules/\nDBBackup/\n.env\ntest-results/\n.ego/\nlogs/\nlocal-notes/\n')
    run_git('git', '-C', str(repo), 'add', '.')
    run_git('git', '-C', str(repo), 'commit', '-m', 'initial')
    run_git('git', '-C', str(repo), 'push', '-u', 'origin', 'HEAD')
    return remote, repo


def make_repo_with_submodules(root, ignore_all_sub_b=False):
    env = file_allow_env()
    for name in ('sub-a', 'sub-b', 'remote'):
        run_git('git', 'init', '--bare', str(root / (name + '.git')))
    for name in ('sub-a', 'sub-b'):
        run_git('git', 'clone', str(root / (name + '.git')), str(root / name))
        (root / name / 'file.txt').write_text(name + '\n')
        (root / name / '.gitignore').write_text('.env\nlocal-notes/\nnode_modules/\n')
        run_git('git', '-C', str(root / name), 'add', '.')
        run_git('git', '-C', str(root / name), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-m', 'init')
        run_git('git', '-C', str(root / name), 'push', 'origin', 'HEAD')
    run_git('git', 'clone', str(root / 'remote.git'), str(root / 'repo'))
    repo = root / 'repo'
    run_git('git', '-C', str(repo), 'config', 'user.email', 't@example.invalid')
    run_git('git', '-C', str(repo), 'config', 'user.name', 't')
    for name in ('sub-a', 'sub-b'):
        run_git('git', '-C', str(repo), 'submodule', 'add', str(root / (name + '.git')), name, env=env)
    if ignore_all_sub_b:
        run_git('git', '-C', str(repo), 'config', '-f', '.gitmodules', 'submodule.sub-b.ignore', 'all')
        run_git('git', '-C', str(repo), 'add', '.gitmodules')
    run_git('git', '-C', str(repo), 'commit', '-m', 'subs')
    run_git('git', '-C', str(repo), 'push', '-u', 'origin', 'HEAD')
    return repo, env


def age_worktree(target, hours=48):
    ts = time.time() - hours * 3600
    gd = run_git('git', '-C', str(target), 'rev-parse', '--path-format=absolute', '--git-dir').stdout.strip()
    for p in (Path(target), Path(gd), Path(gd) / 'index', Path(gd) / 'HEAD', Path(gd) / 'logs' / 'HEAD'):
        if p.exists():
            os.utime(p, (ts, ts))


class WorktreeTest(unittest.TestCase):
    def test_active_home_does_not_protect_all_descendants(self):
        home = '/Users/example'
        target = home + '/projects/worktree'
        self.assertFalse(w.active_ref_overlaps(target, home, home))
        self.assertTrue(w.active_ref_overlaps(target, target + '/src', home))
        self.assertTrue(w.active_ref_overlaps(target, home + '/projects', home))

    def test_gemini_app_workspace_and_cleanup(self):
        import runpy
        from unittest.mock import patch
        src = Path(__file__).resolve().parents[1] / 'src'
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'HOME': tmp, 'FLEET_WORKTREE_ROOT': tmp + '/external'}), patch.object(sys, 'path', [str(src), *sys.path]):
            prepare = runpy.run_path(str(src / 'fleet-go.py'))['prepare_worktree']
            parent = Path(tmp) / 'PROJECT/kcsx/macmini'
            parent.mkdir(parents=True)
            _, repo = make_repo(parent, 'another-project')
            def create(base):
                return prepare('carbon-test', [], base, 'local', str(repo), desktop=True)
            with self.assertRaisesRegex(ValueError, 'macmini'):
                create(tmp + '/outside')
            outside = Path(tmp) / 'outside'
            outside.mkdir()
            (parent / 'alias').symlink_to(outside)
            with self.assertRaisesRegex(ValueError, 'macmini'):
                create(str(parent / 'alias' / 'task'))
            entry = create('')
            target = parent / '.gemini-worktrees/another-project/carbon-test'
            self.assertEqual(Path(entry['path']), target)
            self.assertTrue((target / 'README.md').is_file())
            self.assertEqual(create(str(target))['branch'], entry['branch'])
            self.assertTrue(w.execute({**entry, 'action': 'prune', 'facility_refs': []})['pruned'])
            self.assertFalse(target.exists())

    def test_create_reuse_and_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            p = dict(action='create', repo=str(repo), path=str(w.worktree_path(repo, 'task', root=root / 'wt-root')), branch='fleet/task-20261112', base=None, task='task')
            p = w.execute(p)
            self.assertTrue(p['path'].endswith('/repo/task'))
            self.assertEqual(w.execute(p)['path'], p['path'])
            target = Path(p['path'])
            (target / 'dirty').write_text('x')
            with self.assertRaisesRegex(ValueError, '未提交或未跟踪'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            (target / 'dirty').unlink()
            run_git('git', '-C', str(target), 'commit', '--allow-empty', '-m', 'not pushed')
            with self.assertRaisesRegex(ValueError, '未合回'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            run_git('git', '-C', str(repo), 'merge', '--ff-only', p['branch'])
            run_git('git', '-C', str(repo), 'push', 'origin', 'HEAD')
            res = w.execute({**p, 'action': 'prune', 'facility_refs': []})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())
            self.assertNotEqual(subprocess.run(['git', '-C', str(repo), 'show-ref', '--verify', '--quiet', 'refs/heads/' + p['branch']]).returncode, 0)

    def test_only_needed_submodule_initialized_and_deep_submodule_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo, env = make_repo_with_submodules(root, ignore_all_sub_b=True)
            cfg_before = run_git('git', '-C', str(repo), 'config', '--list', '--local').stdout
            old_env = {k: os.environ.get(k) for k in ('GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0')}
            os.environ.update({k: env[k] for k in old_env})
            try:
                p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'repo' / 't'), branch='fleet/t-1', base=None, writes=['sub-b/src/x.py']))
                p2 = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'repo' / 'u'), branch='fleet/u-1', base=None))
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            target = Path(p['path'])
            sub_b = target / 'sub-b'
            self.assertTrue((sub_b / '.git').exists())
            self.assertFalse((target / 'sub-a' / '.git').exists())
            self.assertFalse((Path(p2['path']) / 'sub-a' / '.git').exists())
            self.assertFalse((Path(p2['path']) / 'sub-b' / '.git').exists())

            # 1. Dirty file inside initialized submodule must block prune even with ignore=all in .gitmodules
            (sub_b / 'wip.txt').write_text('dirty\n')
            with self.assertRaisesRegex(ValueError, '未提交|子模块'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            (sub_b / 'wip.txt').unlink()

            # 2. Ignored .env inside submodule must block prune (never wiped by --force)
            (sub_b / '.env').write_text('API_KEY=secret\n')
            with self.assertRaisesRegex(ValueError, '子模块含受保护忽略文件'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            self.assertTrue((sub_b / '.env').exists())
            (sub_b / '.env').unlink()

            # 3. Ignored directory with backup.sql inside submodule must block prune (S2)
            (sub_b / 'local-notes').mkdir()
            (sub_b / 'local-notes' / 'backup.sql').write_text('SELECT 1;\n')
            with self.assertRaisesRegex(ValueError, '子模块含受保护忽略文件'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            self.assertTrue((sub_b / 'local-notes' / 'backup.sql').exists())
            shutil.rmtree(sub_b / 'local-notes')

            # 4. Stash inside submodule must block prune
            (sub_b / 'file.txt').write_text('stashed change\n')
            run_git('git', '-C', str(sub_b), '-c', 'user.email=t@e', '-c', 'user.name=t', 'stash', 'push', '-m', 'wip')
            with self.assertRaisesRegex(ValueError, '子模块存在未清理的 stash'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            run_git('git', '-C', str(sub_b), 'stash', 'drop')

            # 5. Non-HEAD local branch with unpushed commit inside submodule must block prune (S7)
            sub_head = run_git('git', '-C', str(sub_b), 'rev-parse', 'HEAD').stdout.strip()
            run_git('git', '-C', str(sub_b), 'checkout', '-b', 'local-work')
            run_git('git', '-C', str(sub_b), '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'secret local branch commit')
            run_git('git', '-C', str(sub_b), 'checkout', '--detach', sub_head)
            with self.assertRaisesRegex(ValueError, '子模块存在不在远端的提交|子模块存在本地分支'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            # Even a local branch without extra commits must block prune
            run_git('git', '-C', str(sub_b), 'branch', '-f', 'local-work', sub_head)
            with self.assertRaisesRegex(ValueError, '子模块存在本地分支'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})
            run_git('git', '-C', str(sub_b), 'branch', '-D', 'local-work')

            # 6. Unpushed commit on detached HEAD inside submodule must block prune even if superproject pushed
            run_git('git', '-C', str(sub_b), '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'unpushed sub commit')
            run_git('git', '-C', str(target), 'add', '-f', 'sub-b')
            run_git('git', '-C', str(target), 'commit', '-m', 'bump sub-b')
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])
            with self.assertRaisesRegex(ValueError, '子模块存在不在远端的提交'):
                w.execute({**p, 'action': 'prune', 'facility_refs': []})

            # 7. Clean submodule with only disposable node_modules -> prune succeeds & main clone untouched!
            run_git('git', '-C', str(target), 'reset', '--hard', p['base'])
            run_git('git', '-C', str(target), 'submodule', 'update', '--force', '--', 'sub-b', env=env)
            (sub_b / 'node_modules').mkdir()
            (sub_b / 'node_modules' / 'dep.js').write_text('ok')
            res = w.execute({**p, 'action': 'prune', 'facility_refs': []})
            self.assertTrue(res['pruned'])
            self.assertTrue(res['hadSubmodules'])
            self.assertFalse(target.exists())
            sub_cfg_before = [l for l in cfg_before.splitlines() if l.startswith('submodule.')]
            sub_cfg_after = [l for l in run_git('git', '-C', str(repo), 'config', '--list', '--local').stdout.splitlines() if l.startswith('submodule.')]
            self.assertEqual(sub_cfg_after, sub_cfg_before)
            self.assertTrue((repo / 'sub-b' / 'file.txt').exists())

            # 8. Locked worktree must still be refused
            run_git('git', '-C', str(repo), 'worktree', 'lock', '--reason', 'hold', p2['path'])
            with self.assertRaisesRegex(ValueError, '已锁定'):
                w.execute({**p2, 'action': 'prune', 'facility_refs': []})
            run_git('git', '-C', str(repo), 'worktree', 'unlock', p2['path'])
            w.execute({**p2, 'action': 'prune', 'facility_refs': []})
            self.assertFalse(Path(p2['path']).exists())

    def test_bidirectional_active_ref_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            _, repo = make_repo(root, name='k8s-deploy')
            wt = root / 'task-x' / 'k8s-deploy'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/x-k8s', str(wt), 'origin/main')
            entry = w.find_worktree_entry(repo, wt)

            # Active task registered parent dir /tmp/X while worktree is /tmp/X/k8s-deploy -> MUST KEEP!
            v_parent = w.assess_worktree(
                repo, entry,
                active_refs=[('fu-search-speed', str(root / 'task-x'))],
                facility_refs=[], proc_cwds=[],
            )
            self.assertFalse(v_parent['safe'])
            self.assertEqual(v_parent['action'], 'keep')
            self.assertTrue(any('被在途任务引用：fu-search-speed' in r for r in v_parent['reasons']))

            # Active task registered child path inside worktree -> MUST KEEP!
            v_child = w.assess_worktree(
                repo, entry,
                active_refs=[('child-task', str(wt / 'manifests' / 'prod'))],
                facility_refs=[], proc_cwds=[],
            )
            self.assertFalse(v_child['safe'])
            self.assertTrue(any('被在途任务引用：child-task' in r for r in v_child['reasons']))

            # Unrelated sibling /tmp/task-x-other must NOT block /tmp/task-x/k8s-deploy
            v_sibling = w.assess_worktree(
                repo, entry,
                active_refs=[('other-task', str(root / 'task-x-other'))],
                facility_refs=[], proc_cwds=[],
            )
            self.assertTrue(v_sibling['safe'])

    def test_permanent_workspace_protection_and_detached_default_keep(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_home = root / 'home'
            fake_home.mkdir()
            _, repo = make_repo(root, name='fe-app-web')
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()

            # 1. Preview symlink (preview-3 -> editor-golden-register-1203)
            wt_preview3 = root / 'fe-app-web-wt' / 'editor-golden-register-1203'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/editor-golden', str(wt_preview3), 'origin/main')
            local_dev = fake_home / 'demo-local-dev'
            (local_dev / 'src-preview-3').mkdir(parents=True)
            (local_dev / 'src-preview-3' / 'fe-app-web').symlink_to(wt_preview3)

            # 2. Permanent detached base under demo-local-dev/src-test/fe-app-web
            wt_src_test = local_dev / 'src-test' / 'fe-app-web'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_src_test), head_sha)

            # 3. Crontab referenced worktree
            wt_cron = root / 'cron-wt'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/cron-job', str(wt_cron), 'origin/main')
            cron_text = f'*/5 * * * * /usr/bin/python3 {wt_cron}/scripts/sync.py >> /tmp/cron.log 2>&1\n'

            # 4. LaunchAgent referenced worktree
            wt_la = root / 'la-wt'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/la-job', str(wt_la), 'origin/main')
            la_dir = fake_home / 'Library' / 'LaunchAgents'
            la_dir.mkdir(parents=True)
            (la_dir / 'com.example.sync.plist').write_text(f'<plist><string>{wt_la}/run.sh</string></plist>\n')

            # 5. gcp-preview sources.json & st03-manifest.json referenced worktrees
            wt_gcp_src = root / 'gcp-src-wt'
            wt_gcp_man = root / 'gcp-man-wt'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/gcp-src', str(wt_gcp_src), 'origin/main')
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/gcp-man', str(wt_gcp_man), 'origin/main')
            gcp_slot = fake_home / '.agent-fleet' / 'gcp-preview' / 'slot01'
            gcp_slot.mkdir(parents=True)
            (gcp_slot / 'sources.json').write_text(json.dumps({'fe-app-web': {'path': str(wt_gcp_src), 'head': head_sha}}))
            (gcp_slot / 'st03-manifest.json').write_text(json.dumps({'frontendPath': str(wt_gcp_man), 'role': 'base'}))

            # 6. Unreferenced detached HEAD outside managed root -> MUST BE KEPT by default
            wt_det_ext = root / 'external-detached'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_ext), head_sha)

            # 7. Unreferenced detached HEAD INSIDE managed fleet root -> CAN be removed once aged
            managed_root = fake_home / '.agent-fleet' / 'worktrees'
            wt_det_managed = managed_root / 'fe-app-web' / 'managed-det'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_managed), head_sha)

            # 8. Recent worktree (< 24h) vs aged safe worktree (> 24h)
            wt_recent = root / 'recent-safe'
            wt_aged = root / 'aged-safe'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/recent', str(wt_recent), 'origin/main')
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/aged', str(wt_aged), 'origin/main')

            for wt in (wt_preview3, wt_src_test, wt_cron, wt_la, wt_gcp_src, wt_gcp_man, wt_det_ext, wt_det_managed, wt_aged):
                age_worktree(wt, hours=48)

            res = w.migrate_worktrees(
                [str(repo)],
                apply=False,
                no_fetch=True,
                active_refs=[],
                proc_cwds=[],
                home=fake_home,
                crontab_text=cron_text,
                min_age_hours=24,
            )
            reclaimed_paths = {w.canonical_path(x['path']) for x in res['reclaimed']}
            kept_by_path = {w.canonical_path(x['path']): x['reasons'] for x in res['kept']}

            # Only aged safe branch & aged fleet-managed detached HEAD are removable
            self.assertEqual(reclaimed_paths, {w.canonical_path(wt_aged), w.canonical_path(wt_det_managed)})

            # All protected workspaces must be kept with exact reasons
            self.assertTrue(any('preview-symlink' in r for r in kept_by_path[w.canonical_path(wt_preview3)]))
            self.assertTrue(any('preview-stack' in r for r in kept_by_path[w.canonical_path(wt_src_test)]))
            self.assertTrue(any('detached HEAD 默认保留' in r for r in kept_by_path[w.canonical_path(wt_src_test)]))
            self.assertTrue(any('crontab' in r for r in kept_by_path[w.canonical_path(wt_cron)]))
            self.assertTrue(any('LaunchAgent' in r for r in kept_by_path[w.canonical_path(wt_la)]))
            self.assertTrue(any('sources.json' in r for r in kept_by_path[w.canonical_path(wt_gcp_src)]))
            self.assertTrue(any('st03-manifest.json' in r for r in kept_by_path[w.canonical_path(wt_gcp_man)]))
            self.assertTrue(any('detached HEAD 默认保留' in r for r in kept_by_path[w.canonical_path(wt_det_ext)]))
            self.assertTrue(any('最近 24h 内有改动' in r for r in kept_by_path[w.canonical_path(wt_recent)]))

    def test_pr_pagination_truncation_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            _, repo = make_repo(root)
            # Simulate a GitHub origin URL for load_github_prs unit tests
            gh_repo = root / 'gh-repo'
            shutil.copytree(repo, gh_repo)
            run_git('git', '-C', str(gh_repo), 'remote', 'set-url', 'origin', 'git@github.com:example-org/example-repo.git')

            # 1. Multi-page GraphQL pagination succeeds and merges all pages
            two_pages = json.dumps([
                {'data': {'repository': {'pullRequests': {
                    'pageInfo': {'hasNextPage': True, 'endCursor': 'c1'},
                    'nodes': [{'number': 1, 'state': 'MERGED', 'headRefName': 'feat/a', 'headRefOid': 'aaa'}],
                }}}},
                {'data': {'repository': {'pullRequests': {
                    'pageInfo': {'hasNextPage': False, 'endCursor': 'c2'},
                    'nodes': [{'number': 2, 'state': 'OPEN', 'headRefName': 'feat/b', 'headRefOid': 'bbb'}],
                }}}},
            ])
            ok_pr = w.load_github_prs(
                gh_repo,
                runner=lambda *a, **kw: SimpleNamespace(returncode=0, stdout=two_pages, stderr=''),
            )
            self.assertTrue(ok_pr['available'])
            self.assertFalse(ok_pr['truncated'])
            self.assertEqual([p['number'] for p in ok_pr['prs']], [1, 2])

            # 2. Pagination truncation (hasNextPage still True on final page) -> error, NOT silent!
            truncated_pages = json.dumps([
                {'data': {'repository': {'pullRequests': {
                    'pageInfo': {'hasNextPage': True, 'endCursor': 'c1'},
                    'nodes': [{'number': 1, 'state': 'MERGED', 'headRefName': 'feat/a', 'headRefOid': 'aaa'}],
                }}}},
            ])
            trunc_pr = w.load_github_prs(
                gh_repo,
                runner=lambda *a, **kw: SimpleNamespace(returncode=0, stdout=truncated_pages, stderr=''),
            )
            self.assertFalse(trunc_pr['available'])
            self.assertTrue(trunc_pr['truncated'])
            self.assertIn('截断', trunc_pr['error'])

            # 3. Timeout -> available=False
            def raise_timeout(*a, **kw):
                raise subprocess.TimeoutExpired(cmd=a[0], timeout=30)
            to_pr = w.load_github_prs(gh_repo, runner=raise_timeout)
            self.assertFalse(to_pr['available'])
            self.assertEqual(to_pr['status'], 'timeout')

            # 4. gh missing -> available=False
            def raise_not_found(*a, **kw):
                raise FileNotFoundError('gh')
            nf_pr = w.load_github_prs(gh_repo, runner=raise_not_found)
            self.assertFalse(nf_pr['available'])
            self.assertEqual(nf_pr['status'], 'unavailable')

            # 5. Fail-closed on real worktree: pushed branch with unavailable/timeout/truncated PR -> KEPT & NO branch -D!
            p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'open-pr'), branch='feat/open-pr', base=None))
            target = Path(p['path'])
            run_git('git', '-C', str(target), 'commit', '--allow-empty', '-m', 'open pr work')
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])
            age_worktree(target, hours=48)

            for bad_pr in (
                {'available': False, 'prs': []},
                to_pr,
                nf_pr,
                trunc_pr,
            ):
                with self.assertRaisesRegex(ValueError, 'PR 状态不可用'):
                    w.execute({**p, 'action': 'prune', 'no_fetch': True, 'pr_data': bad_pr, 'facility_refs': []})
                self.assertTrue(target.exists())
                # Local branch must NOT have been deleted via branch -D
                br_check = subprocess.run(['git', '-C', str(repo), 'show-ref', '--verify', '--quiet', 'refs/heads/' + p['branch']])
                self.assertEqual(br_check.returncode, 0)

            # 6. migrate_worktrees with truncated PR -> keeps worktree, does NOT branch -D, and records error!
            mig = w.migrate_worktrees(
                [str(repo)],
                apply=True,
                no_fetch=True,
                active_refs=[],
                facility_refs=[],
                proc_cwds=[],
                pr_lookup=lambda _: trunc_pr,
                min_age_hours=0,
            )
            self.assertEqual(mig['summary']['appliedRemove'], 0)
            self.assertGreaterEqual(mig['summary']['errors'], 1)
            self.assertTrue(any('截断' in e['error'] for e in mig['errors']))
            self.assertTrue(target.exists())
            br_check = subprocess.run(['git', '-C', str(repo), 'show-ref', '--verify', '--quiet', 'refs/heads/' + p['branch']])
            self.assertEqual(br_check.returncode, 0)

    def test_process_cwd_blocks_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'repo' / 'busy'), branch='fleet/busy-1', base=None))
            target = Path(p['path'])
            subdir = target / 'nested'
            subdir.mkdir()
            (target / 'nested' / '.keep').write_text('')
            run_git('git', '-C', str(target), 'add', 'nested/.keep')
            run_git('git', '-C', str(target), 'commit', '-m', 'add nested')
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])

            proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], cwd=str(subdir))
            try:
                time.sleep(0.15)
                with self.assertRaisesRegex(ValueError, '有进程 cwd 引用'):
                    w.execute({**p, 'action': 'prune', 'facility_refs': []})
                self.assertTrue(target.exists())
            finally:
                proc.terminate()
                proc.wait(timeout=5)

            res = w.execute({**p, 'action': 'prune', 'facility_refs': []})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())

    def test_detached_head_judgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()
            managed = root / 'managed-root'

            # Case 1a: detached HEAD outside managed root -> KEPT by default
            det_ext = root / 'wt' / 'det-ext'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(det_ext), head_sha)
            with self.assertRaisesRegex(ValueError, 'detached HEAD 默认保留'):
                w.execute(dict(action='prune', repo=str(repo), path=str(det_ext), branch=None, base=None, managed_root=str(managed), facility_refs=[]))
            self.assertTrue(det_ext.exists())

            # Case 1b: detached HEAD inside managed root at commit contained in origin/main -> safe to prune
            det_ok = managed / 'repo' / 'det-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(det_ok), head_sha)
            res = w.execute(dict(action='prune', repo=str(repo), path=str(det_ok), branch=None, base=None, managed_root=str(managed), facility_refs=[]))
            self.assertTrue(res['pruned'])
            self.assertFalse(det_ok.exists())
            self.assertIn('detached HEAD', res['evidence'])

            # Case 2: detached HEAD with unpushed local commit -> refused even inside managed root!
            det_local = managed / 'repo' / 'det-local'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(det_local), head_sha)
            run_git('git', '-C', str(det_local), 'commit', '--allow-empty', '-m', 'orphan local commit')
            with self.assertRaisesRegex(ValueError, 'detached HEAD 提交未进远端'):
                w.execute(dict(action='prune', repo=str(repo), path=str(det_local), branch=None, base=None, managed_root=str(managed), facility_refs=[]))
            self.assertTrue(det_local.exists())

            # Case 3: registered task worktree became detached onto origin/main,
            # while its registered branch still has an unpushed commit -> refused!
            p = w.execute(dict(action='create', repo=str(repo), path=str(managed / 'repo' / 'det-reg'), branch='fleet/det-reg-1', base=None))
            run_git('git', '-C', p['path'], 'commit', '--allow-empty', '-m', 'unpushed on registered branch')
            run_git('git', '-C', p['path'], 'checkout', '--detach', head_sha)
            with self.assertRaisesRegex(ValueError, '仍有未推送提交'):
                w.execute({**p, 'action': 'prune', 'managed_root': str(managed), 'facility_refs': []})
            self.assertTrue(Path(p['path']).exists())

    def test_pr_merged_closed_and_open_rules_and_ignored_whitelist(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'pr-task'), branch='fleet/pr-task-1', base=None))
            target = Path(p['path'])
            run_git('git', '-C', str(target), 'commit', '--allow-empty', '-m', 'squash-me')
            tip = run_git('git', '-C', str(target), 'rev-parse', 'HEAD').stdout.strip()

            # Disposable ignored dir (node_modules) does NOT block
            (target / 'node_modules').mkdir()
            (target / 'node_modules' / 'pkg.js').write_text('x')

            # Without PR or push -> refused
            with self.assertRaisesRegex(ValueError, '未合回'):
                w.execute({**p, 'action': 'prune', 'pr_data': {'available': True, 'prs': []}, 'facility_refs': []})

            # Merged PR with DIFFERENT headRefOid (reused branch name) -> refused
            wrong_sha_pr = {'available': True, 'prs': [{'number': 10, 'state': 'MERGED', 'headRefName': p['branch'], 'headRefOid': '0' * 40}]}
            with self.assertRaisesRegex(ValueError, '未合回'):
                w.execute({**p, 'action': 'prune', 'pr_data': wrong_sha_pr, 'facility_refs': []})

            # Open PR blocks even if branch is pushed to origin
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])
            open_pr = {'available': True, 'prs': [{'number': 11, 'state': 'OPEN', 'headRefName': p['branch'], 'headRefOid': tip}]}
            with self.assertRaisesRegex(ValueError, '未关闭 PR'):
                w.execute({**p, 'action': 'prune', 'pr_data': open_pr, 'facility_refs': []})

            # Non-disposable ignored dirs (DBBackup, test-results, .ego, logs) all block even when PR merged (S4)
            merged_pr = {'available': True, 'prs': [{'number': 11, 'state': 'MERGED', 'headRefName': p['branch'], 'headRefOid': tip}]}
            for ign_dir in ('DBBackup', 'test-results', '.ego', 'logs'):
                (target / ign_dir).mkdir()
                (target / ign_dir / 'artifact.txt').write_text('evidence')
                with self.assertRaisesRegex(ValueError, '受保护忽略文件'):
                    w.execute({**p, 'action': 'prune', 'pr_data': merged_pr, 'facility_refs': []})
                shutil.rmtree(target / ign_dir)

            # Delete remote branch (simulating GitHub auto-delete after squash merge) -> PR MERGED + matching SHA allows prune!
            run_git('git', '-C', str(repo), 'push', 'origin', '--delete', p['branch'])
            res = w.execute({**p, 'action': 'prune', 'pr_data': merged_pr, 'facility_refs': []})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())
            self.assertIn('PR #11 已合并', res['evidence'])

    def test_migrate_dry_run_and_apply_across_superproject_and_submodule(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo, env = make_repo_with_submodules(root)
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()
            sub_repo = repo / 'sub-a'
            fake_home = root / 'empty-home'
            fake_home.mkdir()
            managed = fake_home / '.agent-fleet' / 'worktrees'

            # 1. Safe root worktree with initialized submodule (pushed)
            wt_sub_ok = root / 'legacy' / 'root-sub-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/root-sub-ok', str(wt_sub_ok), 'origin/main')
            run_git('git', '-C', str(wt_sub_ok), 'submodule', 'update', '--init', '--', 'sub-b', env=env)

            # 2. Safe detached HEAD inside managed fleet root
            wt_det_ok = managed / 'repo' / 'root-det-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_ok), head_sha)

            # 3. Unsafe: detached HEAD outside managed root (kept by default)
            wt_det_ext = root / 'legacy' / 'root-det-ext'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_ext), head_sha)

            # 4. Unsafe: unpushed detached HEAD inside managed root
            wt_det_unpushed = managed / 'repo' / 'root-det-unpushed'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_unpushed), head_sha)
            run_git('git', '-C', str(wt_det_unpushed), 'commit', '--allow-empty', '-m', 'local only')

            # 5. Unsafe: dirty worktree
            wt_dirty = root / 'legacy' / 'root-dirty'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/dirty', str(wt_dirty), 'origin/main')
            (wt_dirty / 'untracked.txt').write_text('keep me\n')

            # 6. Unsafe: protected branch checkout (test)
            wt_prot = root / 'legacy' / 'root-test'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'test', str(wt_prot), 'origin/main')

            # 7. Unsafe: active fleet reference (parent dir covers child worktree!)
            wt_active = root / 'active-parent' / 'root-active'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/active', str(wt_active), 'origin/main')

            # 8. Submodule worktree (discovered via .gitmodules!) -> safe to remove
            wt_sub_branch = root / 'legacy' / 'sub-a-safe'
            run_git('git', '-C', str(sub_repo), 'worktree', 'add', '-b', 'fleet/sub-safe', str(wt_sub_branch), 'origin/main')

            # 9. Missing directory phantom entry -> prune-metadata
            wt_missing = root / 'legacy' / 'root-missing'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/missing', str(wt_missing), 'origin/main')
            shutil.rmtree(wt_missing)

            for wt in (wt_sub_ok, wt_det_ok, wt_det_ext, wt_det_unpushed, wt_dirty, wt_prot, wt_active, wt_sub_branch):
                age_worktree(wt, hours=48)

            not_github_pr = {'available': True, 'applicable': False, 'status': 'not_github', 'truncated': False, 'error': None, 'prs': []}
            dry = w.migrate_worktrees(
                [str(repo)],
                apply=False,
                no_fetch=True,
                active_refs=[('in-flight-task', str(root / 'active-parent'))],
                facility_refs=[],
                proc_cwds=[],
                pr_lookup=lambda _: not_github_pr,
                home=fake_home,
                min_age_hours=24,
            )
            self.assertEqual(len(dry['repos']), 3)  # repo + sub-a + sub-b
            self.assertEqual(dry['summary']['safeRemove'], 3)
            self.assertEqual(dry['summary']['safePruneMetadata'], 1)
            self.assertEqual(dry['summary']['appliedRemove'], 0)
            self.assertTrue(wt_sub_ok.exists())
            self.assertTrue(wt_det_ok.exists())
            self.assertTrue(wt_sub_branch.exists())

            applied = w.migrate_worktrees(
                [str(repo)],
                apply=True,
                no_fetch=True,
                active_refs=[('in-flight-task', str(root / 'active-parent'))],
                facility_refs=[],
                proc_cwds=[],
                pr_lookup=lambda _: not_github_pr,
                home=fake_home,
                min_age_hours=24,
            )
            self.assertEqual(applied['summary']['appliedRemove'], 3)
            self.assertEqual(applied['summary']['appliedPruneMetadata'], 1)
            self.assertEqual(applied['summary']['errors'], 0)
            self.assertFalse(wt_sub_ok.exists())
            self.assertFalse(wt_det_ok.exists())
            self.assertFalse(wt_sub_branch.exists())
            self.assertTrue(repo.exists())
            self.assertTrue((repo / 'sub-a' / 'file.txt').exists())
            self.assertTrue(wt_det_ext.exists())
            self.assertTrue(wt_det_unpushed.exists())
            self.assertTrue(wt_dirty.exists())
            self.assertTrue(wt_prot.exists())
            self.assertTrue(wt_active.exists())
            kept_by_path = {w.canonical_path(item['path']): item['reasons'] for item in applied['kept']}
            self.assertTrue(any('detached HEAD 默认保留' in r for r in kept_by_path[w.canonical_path(wt_det_ext)]))
            self.assertTrue(any('detached HEAD' in r for r in kept_by_path[w.canonical_path(wt_det_unpushed)]))
            self.assertTrue(any('未提交' in r for r in kept_by_path[w.canonical_path(wt_dirty)]))
            self.assertTrue(any('受保护分支' in r for r in kept_by_path[w.canonical_path(wt_prot)]))
            self.assertTrue(any('在途任务' in r for r in kept_by_path[w.canonical_path(wt_active)]))

    def test_missing_worktree_safety_and_per_entry_remove(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo, env = make_repo_with_submodules(root)
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()
            fake_home = root / 'empty-home'
            fake_home.mkdir()

            # 1. Missing worktree with unpushed detached HEAD commit (not in any branch/remote/tag) -> MUST KEEP
            wt_det_unpushed = root / 'missing' / 'det-unpushed'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_unpushed), head_sha)
            run_git('git', '-C', str(wt_det_unpushed), 'commit', '--allow-empty', '-m', 'unique detached commit')
            unique_sha = run_git('git', '-C', str(wt_det_unpushed), 'rev-parse', 'HEAD').stdout.strip()
            shutil.rmtree(wt_det_unpushed)

            # 2. Missing worktree whose initialized submodule has unpushed local branch commit -> MUST KEEP
            wt_sub_unpushed = root / 'missing' / 'sub-unpushed'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_sub_unpushed), head_sha)
            run_git('git', '-C', str(wt_sub_unpushed), 'submodule', 'update', '--init', '--', 'sub-a', env=env)
            sub_wt = wt_sub_unpushed / 'sub-a'
            run_git('git', '-C', str(sub_wt), 'checkout', '-b', 'local-work')
            run_git('git', '-C', str(sub_wt), 'commit', '--allow-empty', '-m', 'sub local work')
            sub_unique_sha = run_git('git', '-C', str(sub_wt), 'rev-parse', 'HEAD').stdout.strip()
            sub_wt_gitdir = w.find_worktree_gitdir(repo, wt_sub_unpushed)
            self.assertIsNotNone(sub_wt_gitdir)
            shutil.rmtree(wt_sub_unpushed)

            # 3. Missing worktree whose initialized submodule has a stash -> MUST KEEP
            wt_sub_stash = root / 'missing' / 'sub-stash'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_sub_stash), head_sha)
            run_git('git', '-C', str(wt_sub_stash), 'submodule', 'update', '--init', '--', 'sub-a', env=env)
            (wt_sub_stash / 'sub-a' / 'file.txt').write_text('stashed change\n')
            run_git('git', '-C', str(wt_sub_stash / 'sub-a'), 'stash', 'push', '-m', 'wip')
            shutil.rmtree(wt_sub_stash)

            # 4. Missing worktree referenced by in-flight task (via parent dir) -> MUST KEEP
            wt_active_missing = root / 'inflight-parent' / 'child-wt'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_active_missing), head_sha)
            shutil.rmtree(wt_active_missing)

            # 5. Missing worktree that IS safe (HEAD contained in origin/main, clean submodule, no active ref) -> PRUNE ONLY THIS ONE
            wt_safe_missing = root / 'missing' / 'safe-detached'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_safe_missing), head_sha)
            run_git('git', '-C', str(wt_safe_missing), 'submodule', 'update', '--init', '--', 'sub-a', env=env)
            shutil.rmtree(wt_safe_missing)

            not_github_pr = {'available': True, 'applicable': False, 'status': 'not_github', 'truncated': False, 'error': None, 'prs': []}
            res = w.migrate_worktrees(
                [str(repo)],
                apply=True,
                no_fetch=True,
                active_refs=[('active-task', str(root / 'inflight-parent'))],
                facility_refs=[],
                proc_cwds=[],
                pr_lookup=lambda _: not_github_pr,
                home=fake_home,
                min_age_hours=24,
            )
            self.assertEqual(res['summary']['errors'], 0)
            self.assertEqual(res['summary']['safePruneMetadata'], 1)
            self.assertEqual(res['summary']['appliedPruneMetadata'], 1)
            self.assertEqual(w.canonical_path(res['prunedMetadata'][0]['path']), w.canonical_path(wt_safe_missing))

            kept_by_path = {w.canonical_path(item['path']): item['reasons'] for item in res['kept']}
            self.assertTrue(any('detached HEAD' in r and unique_sha[:10] in r for r in kept_by_path[w.canonical_path(wt_det_unpushed)]))
            self.assertTrue(any('不在远端的提交' in r for r in kept_by_path[w.canonical_path(wt_sub_unpushed)]))
            self.assertTrue(any('stash' in r for r in kept_by_path[w.canonical_path(wt_sub_stash)]))
            self.assertTrue(any('在途任务' in r for r in kept_by_path[w.canonical_path(wt_active_missing)]))

            # Verify only wt_safe_missing was removed; all 4 unsafe registrations & gitdirs survive intact!
            remaining = {w.canonical_path(e['path']) for e in w.list_worktrees(repo)}
            self.assertNotIn(w.canonical_path(wt_safe_missing), remaining)
            self.assertIn(w.canonical_path(wt_det_unpushed), remaining)
            self.assertIn(w.canonical_path(wt_sub_unpushed), remaining)
            self.assertIn(w.canonical_path(wt_sub_stash), remaining)
            self.assertIn(w.canonical_path(wt_active_missing), remaining)
            self.assertTrue((sub_wt_gitdir / 'modules' / 'sub-a').is_dir())
            sub_gd = sub_wt_gitdir / 'modules' / 'sub-a'
            check_sub_obj = run_git('git', '--git-dir', str(sub_gd), '--work-tree', str(sub_gd), 'cat-file', '-t', sub_unique_sha)
            self.assertEqual(check_sub_obj.stdout.strip(), 'commit')

            # Single-task execute(action='prune') on missing worktrees: refuses unsafe, removes only safe sibling
            with self.assertRaisesRegex(ValueError, 'detached HEAD'):
                w.execute({
                    'action': 'prune', 'repo': str(repo), 'path': str(wt_det_unpushed),
                    'no_fetch': True, 'facility_refs': [], 'active_refs': [],
                })
            with self.assertRaisesRegex(ValueError, '在途任务'):
                w.execute({
                    'action': 'prune', 'repo': str(repo), 'path': str(wt_active_missing),
                    'no_fetch': True, 'facility_refs': [], 'active_refs': [('active-task', str(root / 'inflight-parent'))],
                })
            wt_safe2 = root / 'missing' / 'safe-single-prune'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_safe2), head_sha)
            shutil.rmtree(wt_safe2)
            pruned = w.execute({
                'action': 'prune', 'repo': str(repo), 'path': str(wt_safe2),
                'no_fetch': True, 'facility_refs': [], 'active_refs': [],
            })
            self.assertTrue(pruned['pruned'])
            remaining_after = {w.canonical_path(e['path']) for e in w.list_worktrees(repo)}
            self.assertNotIn(w.canonical_path(wt_safe2), remaining_after)
            self.assertIn(w.canonical_path(wt_det_unpushed), remaining_after)
            self.assertIn(w.canonical_path(wt_sub_unpushed), remaining_after)

    def test_migrate_fetch_failure_keeps_all_and_records_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            bare = root / 'origin.git'
            repo = root / 'repo'
            fake_home = root / 'empty-home'
            fake_home.mkdir()
            run_git('git', 'init', '--bare', str(bare))
            run_git('git', 'clone', str(bare), str(repo))
            run_git('git', '-C', str(repo), 'config', 'user.email', 'test@example.com')
            run_git('git', '-C', str(repo), 'config', 'user.name', 'Test User')
            (repo / 'README.md').write_text('init\n')
            run_git('git', '-C', str(repo), 'add', 'README.md')
            run_git('git', '-C', str(repo), 'commit', '-m', 'init')
            run_git('git', '-C', str(repo), 'branch', '-M', 'main')
            run_git('git', '-C', str(repo), 'push', '-u', 'origin', 'main')

            wt = root / 'wt-y'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'feat/y', str(wt), 'origin/main')
            run_git('git', '-C', str(wt), 'commit', '--allow-empty', '-m', 'feature y')
            run_git('git', '-C', str(wt), 'push', '-u', 'origin', 'feat/y')
            age_worktree(wt, hours=48)

            # Delete branch on remote, then break origin URL so fetch fails while stale origin/feat/y remains
            run_git('git', '-C', str(bare), 'branch', '-D', 'feat/y')
            run_git('git', '-C', str(repo), 'remote', 'set-url', 'origin', str(root / 'nonexistent-remote.git'))

            # Also add a missing worktree in the same repo to verify fetch failure holds everything in that repo
            wt_miss = root / 'wt-miss'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_miss), 'origin/main')
            shutil.rmtree(wt_miss)

            not_github_pr = {'available': True, 'applicable': False, 'status': 'not_github', 'truncated': False, 'error': None, 'prs': []}
            res = w.migrate_worktrees(
                [str(repo)],
                apply=True,
                no_fetch=False,
                active_refs=[],
                facility_refs=[],
                proc_cwds=[],
                pr_lookup=lambda _: not_github_pr,
                home=fake_home,
                min_age_hours=0,
            )
            self.assertEqual(res['summary']['safeRemove'], 0)
            self.assertEqual(res['summary']['appliedRemove'], 0)
            self.assertEqual(res['summary']['safePruneMetadata'], 0)
            self.assertEqual(res['summary']['appliedPruneMetadata'], 0)
            self.assertGreaterEqual(res['summary']['errors'], 1)
            self.assertTrue(any('fetch origin --prune 失败' in e['error'] for e in res['errors']))
            self.assertTrue(wt.exists())
            br_still = run_git('git', '-C', str(repo), 'rev-parse', '--verify', 'refs/heads/feat/y')
            self.assertTrue(br_still.stdout.strip())
            remaining = {w.canonical_path(e['path']) for e in w.list_worktrees(repo)}
            self.assertIn(w.canonical_path(wt_miss), remaining)


if __name__ == '__main__':
    unittest.main()
