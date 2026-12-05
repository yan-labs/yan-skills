"""relaunch 接回本单已有的 worktree：分支名带建单日期，隔天续派要认得回来；
别的任务、前缀相近的任务、同一目录换了分支的，一律拒绝。"""
import pathlib, subprocess, sys, tempfile, unittest
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'src'))
import worktree


def git(cwd, *args):
    return subprocess.run(['git', '-C', str(cwd), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', *args], check=True, text=True, capture_output=True).stdout.strip()


class AdoptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name).resolve()
        self.repo = base / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-q', '-b', 'main')
        (self.repo / 'a.txt').write_text('a\n')
        git(self.repo, 'add', '.'); git(self.repo, 'commit', '-qm', 'init')
        self.wt = base / 'repo-wt' / 'evchain'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'fleet/evchain-20261205', str(self.wt))

    def tearDown(self):
        self.tmp.cleanup()

    def unregistered(self, **more):
        """没有登记记录时 fleet-go 现算的请求：分支名带今天的日期。"""
        return {'action': 'create', 'repo': str(self.repo), 'path': str(self.wt), 'branch': 'fleet/evchain-20261206', 'base': None, 'writes': [], 'task': 'evchain', 'legacy_match': True, **more}

    def registered(self, **more):
        """已登记的记录：仓库、路径、分支都是当时写下的。"""
        return {'action': 'create', 'repo': str(self.repo), 'path': str(self.wt), 'branch': 'fleet/evchain-20261205', 'base': None, 'writes': [], 'task': 'evchain', **more}

    def refused(self, payload):
        with self.assertRaisesRegex(ValueError, '不属于本任务 worktree'):
            worktree.execute(payload)

    def test_next_day_relaunch_reuses_existing_worktree(self):
        got = worktree.execute(self.unregistered())
        self.assertEqual((got['path'], got['branch']), (str(self.wt), 'fleet/evchain-20261205'))
        self.assertNotIn('legacy_match', got, '返回值会被登记，不能带着放宽匹配的标记')
        self.assertEqual(worktree.execute(self.registered())['branch'], 'fleet/evchain-20261205')

    def test_sequence_suffix_is_same_task(self):
        git(self.wt, 'checkout', '-q', '-b', 'fleet/evchain-20261205-2')
        self.assertEqual(worktree.execute(self.unregistered())['branch'], 'fleet/evchain-20261205-2')

    def test_task_name_prefix_collision_is_refused(self):
        """任务 evchain 不能接回任务 evchain-api 的分支，哪怕目录名、仓库都对。"""
        for other in ('fleet/evchain-api-20261205', 'fleet/evchain-2-fix-20261205', 'fleet/evchain-20261205-api', 'fleet/evchainx-20261205'):
            git(self.wt, 'checkout', '-q', '-B', other)
            self.refused(self.unregistered())
            self.refused(self.unregistered(adopt=True))

    def test_same_directory_switched_branch_is_refused(self):
        """登记过的 worktree 目录被切到别的分支：不是原来那张单的现场，哪怕新分支名字也像本单的。"""
        git(self.wt, 'checkout', '-q', '-b', 'fleet/evchain-20261207')
        self.refused(self.registered())
        git(self.wt, 'checkout', '-q', '-b', 'feat/manual')
        self.refused(self.registered())
        self.refused(self.unregistered())

    def test_other_repo_or_other_tasks_worktree_is_refused(self):
        other = self.wt.parent / 'someone-else'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'fleet/someone-else-20261205', str(other))
        self.refused(self.unregistered(path=str(other)))
        self.refused({**self.unregistered(), 'task': None})
        foreign = pathlib.Path(self.tmp.name).resolve() / 'foreign'
        foreign.mkdir(); git(foreign, 'init', '-q', '-b', 'fleet/evchain-20261205')
        (foreign / 'a.txt').write_text('a\n'); git(foreign, 'add', '.'); git(foreign, 'commit', '-qm', 'init')
        self.refused(self.unregistered(path=str(foreign)))


if __name__ == '__main__':
    unittest.main()
