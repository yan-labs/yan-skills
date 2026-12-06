import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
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
    (repo / '.gitignore').write_text('node_modules/\nDBBackup/\n.env\n')
    run_git('git', '-C', str(repo), 'add', '.')
    run_git('git', '-C', str(repo), 'commit', '-m', 'initial')
    run_git('git', '-C', str(repo), 'push', '-u', 'origin', 'HEAD')
    return remote, repo


def make_repo_with_submodules(root):
    env = file_allow_env()
    for name in ('sub-a', 'sub-b', 'remote'):
        run_git('git', 'init', '--bare', str(root / (name + '.git')))
    for name in ('sub-a', 'sub-b'):
        run_git('git', 'clone', str(root / (name + '.git')), str(root / name))
        (root / name / 'file.txt').write_text(name + '\n')
        run_git('git', '-C', str(root / name), 'add', '.')
        run_git('git', '-C', str(root / name), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-m', 'init')
        run_git('git', '-C', str(root / name), 'push', 'origin', 'HEAD')
    run_git('git', 'clone', str(root / 'remote.git'), str(root / 'repo'))
    repo = root / 'repo'
    run_git('git', '-C', str(repo), 'config', 'user.email', 't@example.invalid')
    run_git('git', '-C', str(repo), 'config', 'user.name', 't')
    for name in ('sub-a', 'sub-b'):
        run_git('git', '-C', str(repo), 'submodule', 'add', str(root / (name + '.git')), name, env=env)
    run_git('git', '-C', str(repo), 'commit', '-m', 'subs')
    run_git('git', '-C', str(repo), 'push', '-u', 'origin', 'HEAD')
    return repo, env


class WorktreeTest(unittest.TestCase):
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
                w.execute({**p, 'action': 'prune'})
            (target / 'dirty').unlink()
            run_git('git', '-C', str(target), 'commit', '--allow-empty', '-m', 'not pushed')
            with self.assertRaisesRegex(ValueError, '未合回'):
                w.execute({**p, 'action': 'prune'})
            run_git('git', '-C', str(repo), 'merge', '--ff-only', p['branch'])
            run_git('git', '-C', str(repo), 'push', 'origin', 'HEAD')
            res = w.execute({**p, 'action': 'prune'})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())
            self.assertNotEqual(subprocess.run(['git', '-C', str(repo), 'show-ref', '--verify', '--quiet', 'refs/heads/' + p['branch']]).returncode, 0)

    def test_only_needed_submodule_initialized_and_clean_submodule_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo, env = make_repo_with_submodules(root)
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
            self.assertTrue((target / 'sub-b' / '.git').exists())
            self.assertFalse((target / 'sub-a' / '.git').exists())
            self.assertFalse((Path(p2['path']) / 'sub-a' / '.git').exists())
            self.assertFalse((Path(p2['path']) / 'sub-b' / '.git').exists())

            # Dirty file inside initialized submodule must block prune, even with ignore=all in .gitmodules
            (target / 'sub-b' / 'wip.txt').write_text('dirty\n')
            with self.assertRaisesRegex(ValueError, '未提交|子模块'):
                w.execute({**p, 'action': 'prune'})
            (target / 'sub-b' / 'wip.txt').unlink()

            # Unpushed commit inside initialized submodule must block prune even if superproject pushed
            run_git('git', '-C', str(target / 'sub-b'), '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'unpushed sub commit')
            run_git('git', '-C', str(target), 'add', 'sub-b')
            run_git('git', '-C', str(target), 'commit', '-m', 'bump sub-b')
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])
            with self.assertRaisesRegex(ValueError, '子模块存在未推送提交'):
                w.execute({**p, 'action': 'prune'})

            # Reset superproject & submodule back to clean pushed state -> prune with initialized submodule succeeds!
            run_git('git', '-C', str(target), 'reset', '--hard', p['base'])
            run_git('git', '-C', str(target), 'submodule', 'update', '--force', '--', 'sub-b', env=env)
            res = w.execute({**p, 'action': 'prune'})
            self.assertTrue(res['pruned'])
            self.assertTrue(res['hadSubmodules'])
            self.assertFalse(target.exists())
            # Main clone submodule config & submodule files remain untouched
            sub_cfg_before = [l for l in cfg_before.splitlines() if l.startswith('submodule.')]
            sub_cfg_after = [l for l in run_git('git', '-C', str(repo), 'config', '--list', '--local').stdout.splitlines() if l.startswith('submodule.')]
            self.assertEqual(sub_cfg_after, sub_cfg_before)
            self.assertTrue((repo / 'sub-b' / 'file.txt').exists())

            # Locked worktree must still be refused
            run_git('git', '-C', str(repo), 'worktree', 'lock', '--reason', 'hold', p2['path'])
            with self.assertRaisesRegex(ValueError, '已锁定'):
                w.execute({**p2, 'action': 'prune'})
            run_git('git', '-C', str(repo), 'worktree', 'unlock', p2['path'])
            w.execute({**p2, 'action': 'prune'})
            self.assertFalse(Path(p2['path']).exists())

    def test_process_cwd_blocks_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'repo' / 'busy'), branch='fleet/busy-1', base=None))
            target = Path(p['path'])
            subdir = target / 'nested'
            subdir.mkdir()
            # Keep ignored dir non-dirty so only cwd blocks removal
            (target / 'nested' / '.keep').write_text('')
            run_git('git', '-C', str(target), 'add', 'nested/.keep')
            run_git('git', '-C', str(target), 'commit', '-m', 'add nested')
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])

            proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], cwd=str(subdir))
            try:
                # Give child a brief moment to settle in cwd
                time.sleep(0.15)
                with self.assertRaisesRegex(ValueError, '有进程 cwd 引用'):
                    w.execute({**p, 'action': 'prune'})
                self.assertTrue(target.exists())
            finally:
                proc.terminate()
                proc.wait(timeout=5)

            res = w.execute({**p, 'action': 'prune'})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())

    def test_detached_head_judgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, repo = make_repo(root)
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()

            # Case 1: detached HEAD at commit contained in origin/main -> safe to prune
            det_ok = root / 'wt' / 'det-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(det_ok), head_sha)
            res = w.execute(dict(action='prune', repo=str(repo), path=str(det_ok), branch=None, base=None))
            self.assertTrue(res['pruned'])
            self.assertFalse(det_ok.exists())
            self.assertIn('detached HEAD', res['evidence'])

            # Case 2: detached HEAD with unpushed local commit -> refused!
            det_local = root / 'wt' / 'det-local'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(det_local), head_sha)
            run_git('git', '-C', str(det_local), 'commit', '--allow-empty', '-m', 'orphan local commit')
            with self.assertRaisesRegex(ValueError, 'detached HEAD 提交未进远端'):
                w.execute(dict(action='prune', repo=str(repo), path=str(det_local), branch=None, base=None))
            self.assertTrue(det_local.exists())

            # Case 3: registered task worktree became detached onto origin/main,
            # while its registered branch still has an unpushed commit -> refused!
            p = w.execute(dict(action='create', repo=str(repo), path=str(root / 'wt' / 'det-reg'), branch='fleet/det-reg-1', base=None))
            run_git('git', '-C', p['path'], 'commit', '--allow-empty', '-m', 'unpushed on registered branch')
            run_git('git', '-C', p['path'], 'checkout', '--detach', head_sha)
            with self.assertRaisesRegex(ValueError, '仍有未推送提交'):
                w.execute({**p, 'action': 'prune'})
            self.assertTrue(Path(p['path']).exists())

    def test_pr_merged_closed_and_open_rules_and_ignored_files(self):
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
                w.execute({**p, 'action': 'prune', 'pr_data': {'available': True, 'prs': []}})

            # Merged PR with DIFFERENT headRefOid (reused branch name) -> refused
            wrong_sha_pr = {'available': True, 'prs': [{'number': 10, 'state': 'MERGED', 'headRefName': p['branch'], 'headRefOid': '0' * 40}]}
            with self.assertRaisesRegex(ValueError, '未合回'):
                w.execute({**p, 'action': 'prune', 'pr_data': wrong_sha_pr})

            # Open PR blocks even if branch is pushed to origin
            run_git('git', '-C', str(target), 'push', 'origin', p['branch'])
            open_pr = {'available': True, 'prs': [{'number': 11, 'state': 'OPEN', 'headRefName': p['branch'], 'headRefOid': tip}]}
            with self.assertRaisesRegex(ValueError, '未关闭 PR'):
                w.execute({**p, 'action': 'prune', 'pr_data': open_pr})

            # Sensitive ignored file blocks even when pushed & PR merged
            (target / 'DBBackup').mkdir()
            (target / 'DBBackup' / 'snap.sql').write_text('secret')
            merged_pr = {'available': True, 'prs': [{'number': 11, 'state': 'MERGED', 'headRefName': p['branch'], 'headRefOid': tip}]}
            with self.assertRaisesRegex(ValueError, '受保护忽略文件'):
                w.execute({**p, 'action': 'prune', 'pr_data': merged_pr})
            shutil.rmtree(target / 'DBBackup')

            # Delete remote branch (simulating GitHub auto-delete after squash merge) -> PR MERGED + matching SHA allows prune!
            run_git('git', '-C', str(repo), 'push', 'origin', '--delete', p['branch'])
            res = w.execute({**p, 'action': 'prune', 'pr_data': merged_pr})
            self.assertTrue(res['pruned'])
            self.assertFalse(target.exists())
            self.assertIn('PR #11 已合并', res['evidence'])

    def test_migrate_dry_run_and_apply_across_superproject_and_submodule(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo, env = make_repo_with_submodules(root)
            head_sha = run_git('git', '-C', str(repo), 'rev-parse', 'HEAD').stdout.strip()
            sub_repo = repo / 'sub-a'

            # 1. Safe root worktree with initialized submodule (pushed)
            wt_sub_ok = root / 'legacy' / 'root-sub-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/root-sub-ok', str(wt_sub_ok), 'origin/main')
            run_git('git', '-C', str(wt_sub_ok), 'submodule', 'update', '--init', '--', 'sub-b', env=env)

            # 2. Safe detached HEAD in remote
            wt_det_ok = root / 'legacy' / 'root-det-ok'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_ok), head_sha)

            # 3. Unsafe: unpushed detached HEAD
            wt_det_unpushed = root / 'legacy' / 'root-det-unpushed'
            run_git('git', '-C', str(repo), 'worktree', 'add', '--detach', str(wt_det_unpushed), head_sha)
            run_git('git', '-C', str(wt_det_unpushed), 'commit', '--allow-empty', '-m', 'local only')

            # 4. Unsafe: dirty worktree
            wt_dirty = root / 'legacy' / 'root-dirty'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/dirty', str(wt_dirty), 'origin/main')
            (wt_dirty / 'untracked.txt').write_text('keep me\n')

            # 5. Unsafe: protected branch checkout (test)
            wt_prot = root / 'legacy' / 'root-test'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'test', str(wt_prot), 'origin/main')

            # 6. Unsafe: active fleet reference
            wt_active = root / 'legacy' / 'root-active'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/active', str(wt_active), 'origin/main')

            # 7. Submodule worktree (discovered via .gitmodules!) -> safe to remove
            wt_sub_branch = root / 'legacy' / 'sub-a-safe'
            run_git('git', '-C', str(sub_repo), 'worktree', 'add', '-b', 'fleet/sub-safe', str(wt_sub_branch), 'origin/main')

            # 8. Missing directory phantom entry -> prune-metadata
            wt_missing = root / 'legacy' / 'root-missing'
            run_git('git', '-C', str(repo), 'worktree', 'add', '-b', 'fleet/missing', str(wt_missing), 'origin/main')
            shutil.rmtree(wt_missing)

            dry = w.migrate_worktrees(
                [str(repo)],
                apply=False,
                no_fetch=True,
                active_refs=[('in-flight-task', str(wt_active))],
                proc_cwds=[],
                pr_lookup=lambda _: {'available': False, 'prs': []},
                home=root / 'empty-home',
            )
            self.assertEqual(len(dry['repos']), 3)  # repo + sub-a + sub-b
            self.assertEqual(dry['summary']['safeRemove'], 3)
            self.assertEqual(dry['summary']['safePruneMetadata'], 1)
            self.assertEqual(dry['summary']['appliedRemove'], 0)
            # Dry-run deleted nothing
            self.assertTrue(wt_sub_ok.exists())
            self.assertTrue(wt_det_ok.exists())
            self.assertTrue(wt_sub_branch.exists())

            applied = w.migrate_worktrees(
                [str(repo)],
                apply=True,
                no_fetch=True,
                active_refs=[('in-flight-task', str(wt_active))],
                proc_cwds=[],
                pr_lookup=lambda _: {'available': False, 'prs': []},
                home=root / 'empty-home',
            )
            self.assertEqual(applied['summary']['appliedRemove'], 3)
            self.assertEqual(applied['summary']['appliedPruneMetadata'], 1)
            self.assertEqual(applied['summary']['errors'], 0)
            # Proven-safe worktrees removed
            self.assertFalse(wt_sub_ok.exists())
            self.assertFalse(wt_det_ok.exists())
            self.assertFalse(wt_sub_branch.exists())
            # All unsafe & main checkouts preserved
            self.assertTrue(repo.exists())
            self.assertTrue((repo / 'sub-a' / 'file.txt').exists())
            self.assertTrue(wt_det_unpushed.exists())
            self.assertTrue(wt_dirty.exists())
            self.assertTrue(wt_prot.exists())
            self.assertTrue(wt_active.exists())
            kept_by_path = {w.canonical_path(item['path']): item['reasons'] for item in applied['kept']}
            self.assertTrue(any('detached HEAD' in r for r in kept_by_path[w.canonical_path(wt_det_unpushed)]))
            self.assertTrue(any('未提交' in r for r in kept_by_path[w.canonical_path(wt_dirty)]))
            self.assertTrue(any('受保护分支' in r for r in kept_by_path[w.canonical_path(wt_prot)]))
            self.assertTrue(any('在途任务' in r for r in kept_by_path[w.canonical_path(wt_active)]))


if __name__ == '__main__':
    unittest.main()
