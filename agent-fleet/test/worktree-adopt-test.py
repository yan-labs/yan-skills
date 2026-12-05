"""relaunch 接回本单已有的 worktree：分支名带建单日期，隔天续派或显式给出已有路径时都要认得回来；别人的 worktree 仍然拒绝。"""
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

    def payload(self, **more):
        return {'action': 'create', 'repo': str(self.repo), 'path': str(self.wt), 'branch': 'fleet/evchain-20261206', 'base': None, 'writes': [], 'task': 'evchain', **more}

    def test_next_day_relaunch_reuses_existing_worktree(self):
        got = worktree.execute(self.payload())
        self.assertEqual(got['path'], str(self.wt))
        self.assertEqual(got['branch'], 'fleet/evchain-20261205')

    def test_explicit_path_adopts_even_with_custom_branch(self):
        git(self.wt, 'checkout', '-q', '-b', 'feat/evchain-manual')
        with self.assertRaisesRegex(ValueError, '不属于本任务 worktree'):
            worktree.execute(self.payload())
        self.assertEqual(worktree.execute(self.payload(adopt=True))['branch'], 'feat/evchain-manual')

    def test_other_tasks_worktree_is_still_refused(self):
        other = self.wt.parent / 'someone-else'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'fleet/someone-else-20261205', str(other))
        with self.assertRaisesRegex(ValueError, '不属于本任务 worktree'):
            worktree.execute(self.payload(path=str(other), adopt=True))
        with self.assertRaisesRegex(ValueError, '不属于本任务 worktree'):
            worktree.execute({**self.payload(), 'task': None})


if __name__ == '__main__':
    unittest.main()
