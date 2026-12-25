"""Deployment smoke uses real CLIs without testing live dispatch policy."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

RELEASE = Path(__file__).resolve().parents[2]
DEPLOY = runpy.run_path(str(RELEASE / 'agent-fleet/bin/fleet-deploy'))


class DeployTest(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.runtime = self.root / 'runtime'
        self.runtime.mkdir()
        self.runs = self.root / 'runs'
        self.runs.mkdir()
        self.order = self.root / 'order.md'
        self.rejects = self.root / 'rejections.jsonl'
        stack.enter_context(patch.dict(os.environ, {
            'HOME': str(self.root),
            'AGENT_FLEET_RUNS_DIR': str(self.runs),
            'AGENT_FLEET_ORDER_FILE': str(self.order),
            'AGENT_FLEET_GATE_REJECTS': str(self.rejects),
            'FLEET_NO_ARCHIVE_SWEEP': '1',
        }))
        stack.enter_context(patch.dict(DEPLOY['smoke'].__globals__, {'RUNTIME': self.runtime}))

    def test_source_resolution_for_checkout_runtime_stdin_and_override(self):
        resolve = DEPLOY['source_repo']
        checkout = self.root / 'checkout'
        script = checkout / 'agent-fleet/bin/fleet-deploy'
        script.parent.mkdir(parents=True)
        script.touch()
        (checkout / '.git').write_text('gitdir: elsewhere')  # worktree
        self.assertEqual(resolve(script, self.root), checkout.resolve())
        runtime_script = self.root / 'runtime/0123456789ab/agent-fleet/bin/fleet-deploy'
        runtime_script.parent.mkdir(parents=True)
        runtime_script.touch()
        self.assertEqual(resolve(runtime_script, self.root), self.root / 'PROJECT/yan-skills')
        self.assertEqual(resolve('<stdin>', self.root), self.root / 'PROJECT/yan-skills')
        self.assertEqual(resolve(runtime_script, self.root, '/custom/repo'), Path('/custom/repo'))

    def test_prune_keeps_current_and_in_use_without_grace(self):
        names = [f'{i:012x}' for i in range(1, 5)]
        for name in names:
            folder = self.runtime / name
            folder.mkdir()
            (folder / '.fleet-release').write_text(name)
        with patch('subprocess.check_output', return_value=str(self.runtime / names[2])):
            DEPLOY['prune'](names[0])
        self.assertEqual({p.name for p in self.runtime.iterdir()}, {names[0], names[2]})
        with patch('subprocess.check_output', return_value=''):
            DEPLOY['prune'](names[0])
        self.assertEqual({p.name for p in self.runtime.iterdir()}, {names[0]})

    def test_smoke_passes_and_real_dispatch_hints_without_blocking(self):
        quota = self.runs / 'codex-quota.json'
        command = [RELEASE / 'agent-fleet/bin/fleet-go', 'new', 'quota-guard-test',
                   '--scene', 'none', '--to', 'gpt', '--goal', '核对闸门。', '--action', '只读',
                   '--on', 'local', '--local-reason', 'test fixture']
        cases = [
            ('quota only', '| codex | 正常 | — | |\n', 100, 0, 'Codex 订阅额度显示已耗尽'),
            ('automatic stop', '| codex | 停用 | — | 自动：测试 |\n', 0, 1, '调遣令把 codex 设为「停用」'),
            ('manual stop', '| codex | 停用 | — | 测试 |\n', 0, 1, '调遣令把 codex 设为「停用」'),
            ('global stop', '| 全局 | 停用 | — | 测试 |\n', 0, 1, '调遣令把 全局 设为「停用」'),
        ]
        for case, order, percent, expected_rc, reason in cases:
            with self.subTest(case=case):
                self.order.write_text(order, encoding='utf-8')
                quota.write_text(json.dumps({'usedPercent': percent, 'resetsAt': time.time() + 3600}))
                self.rejects.unlink(missing_ok=True)
                with contextlib.redirect_stdout(io.StringIO()) as shell:
                    DEPLOY['smoke'](RELEASE)
                self.assertIn('fleet-go new --dry-run OK', shell.getvalue())
                self.assertFalse(self.rejects.exists(), 'smoke wrote to the live rejection log')
                self.assertEqual(list(self.runtime.iterdir()), [], 'smoke fixture not cleaned up')
                # 点名停用通道必须报错退出不悄悄改派；仅额度快照满时给出提示并正常返回 0。
                result = subprocess.run(command + ['--dry-run'], capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, expected_rc, result.stderr)
                self.assertIn(reason, result.stderr)
                if expected_rc != 0:
                    override = subprocess.run(command + ['--override-order', 'test', '--dry-run'], capture_output=True, text=True, timeout=15)
                    self.assertEqual(override.returncode, 0, override.stderr)
                    self.assertIn(reason, override.stderr)
                self.assertEqual(self.order.read_text(encoding='utf-8'), order)
                self.assertEqual(set(self.runs.iterdir()), {quota})
                self.assertFalse((self.root / '.agent-fleet/reports').exists())

    def test_install_rejects_dependency_symlink(self):
        active = self.runtime / 'current'
        active.mkdir()
        modules = active / 'node_modules'
        modules.mkdir()
        sentinel = modules / 'sentinel'
        sentinel.write_text('unchanged')

        def unpack(command, **kwargs):
            if command[0] == 'git':
                Path(command[-2]).touch()
            elif command[0] == 'tar':
                package = Path(command[-1]) / 'agent-fleet'
                package.mkdir()
                (package / 'pnpm-lock.yaml').touch()
                (package / 'node_modules').symlink_to(modules)
            else:
                self.fail(f'unexpected command: {command[0]}')

        with patch('subprocess.run', side_effect=unpack):
            with self.assertRaisesRegex(ValueError, 'stage 已包含 node_modules'):
                DEPLOY['prepare'](self.root, 'a' * 40)
        self.assertEqual(sentinel.read_text(), 'unchanged')
        self.assertEqual(list(self.runtime.iterdir()), [active])

    def test_restart_watch_only_in_host_runtime_with_plist(self):
        # 1. Isolated test runtime (RUNTIME != ~/.agent-fleet/runtime) must NOT invoke launchctl.
        with patch('subprocess.run') as mock_run:
            self.assertFalse(DEPLOY['restart_watch']())
            mock_run.assert_not_called()

        # 2. Matching RUNTIME but missing plist must NOT invoke launchctl.
        host_runtime = self.root / '.agent-fleet/runtime'
        with patch.dict(DEPLOY['restart_watch'].__globals__, {'RUNTIME': host_runtime}):
            with patch('subprocess.run') as mock_run:
                self.assertFalse(DEPLOY['restart_watch']())
                mock_run.assert_not_called()

            # 3. Matching RUNTIME + existing plist triggers non-fatal launchctl kickstart.
            plist = self.root / 'Library/LaunchAgents/dev.agent-fleet.watch.plist'
            plist.parent.mkdir(parents=True, exist_ok=True)
            plist.write_text('<plist/>', encoding='utf-8')
            with patch('subprocess.run') as mock_run:
                self.assertTrue(DEPLOY['restart_watch']())
                mock_run.assert_called_once_with(
                    ['/bin/launchctl', 'kickstart', '-k', f'gui/{os.getuid()}/dev.agent-fleet.watch'],
                    check=False, capture_output=True, timeout=10,
                )

            # 4. launchctl errors are non-fatal.
            with patch('subprocess.run', side_effect=OSError('launchctl unavailable')):
                with contextlib.redirect_stderr(io.StringIO()) as err:
                    self.assertFalse(DEPLOY['restart_watch']())
                self.assertIn('非致命', err.getvalue())


if __name__ == '__main__':
    unittest.main()
