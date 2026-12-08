"""Deployment smoke uses real CLIs without testing live dispatch policy."""
import argparse
import contextlib
import fcntl
import io
import json
import os
import plistlib
from pathlib import Path
import runpy
import select
import signal
import sys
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

    def test_prune_keeps_current_and_in_use(self):
        names = [f'{i:012x}' for i in range(1, 7)]
        old = time.time() - 90000
        for name in names:
            folder = self.runtime / name
            folder.mkdir()
            (folder / '.fleet-release').write_text(name)
            os.utime(folder, (old, old))
        os.utime(self.runtime / names[1], None)  # A newly created unused release is deleted too.
        with patch('subprocess.check_output', return_value=str(self.runtime / names[2])):
            DEPLOY['prune'](names[0])
        self.assertEqual({p.name for p in self.runtime.iterdir() if p.is_dir() and not p.name.startswith('.')}, {names[0], names[2]})

    def test_prune_preserves_lease_until_released(self):
        name = 'a' * 12
        release = self.runtime / name
        release.mkdir()
        (release / '.fleet-release').write_text(name)
        leases = self.runtime / '.leases'
        leases.mkdir()
        with (leases / name).open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            with patch('subprocess.check_output', return_value=''):
                DEPLOY['prune']('b' * 12)
            self.assertTrue(release.exists())
        with patch('subprocess.check_output', return_value=''):
            DEPLOY['prune']('b' * 12)
        self.assertFalse(release.exists())

    def test_launch_holds_lease_across_exec(self):
        name = 'a' * 12
        release = self.runtime / name
        binary = release / 'agent-fleet/bin/fleet'
        binary.parent.mkdir(parents=True)
        binary.write_text('#!/bin/sh\nprintf "ready\\n"\nexec sleep 30\n')
        binary.chmod(0o755)
        (release / '.fleet-release').write_text(name)
        (self.runtime / 'current').symlink_to(name)
        launcher = self.root / 'fleet'
        launcher.symlink_to(RELEASE / 'agent-fleet/bin/fleet-launch')
        # The real launcher reads HOME; the test runtime mirrors that layout.
        state = self.root / '.agent-fleet'
        state.mkdir()
        (state / 'runtime').symlink_to(self.runtime)
        deploy_lock = (self.runtime / '.deploy.lock').open('a')
        fcntl.flock(deploy_lock, fcntl.LOCK_EX)
        proc = subprocess.Popen([str(launcher)], stdout=subprocess.PIPE, text=True)
        try:
            self.assertTrue(select.select([proc.stdout], [], [], 5)[0], 'launcher blocked on long deployment')
            self.assertEqual(proc.stdout.readline().strip(), 'ready')
            with patch('subprocess.check_output', return_value=''):
                DEPLOY['prune']('b' * 12)
            self.assertTrue(release.exists())
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            proc.stdout.close()
            deploy_lock.close()
        with patch('subprocess.check_output', return_value=''):
            DEPLOY['prune']('b' * 12)
        self.assertFalse(release.exists())

    def test_install_launchers_replaces_only_managed_links(self):
        package = self.root / 'release/agent-fleet/bin'
        package.mkdir(parents=True)
        (package / 'fleet-launch').write_text('launcher')
        public = self.root / 'public'
        public.mkdir()
        (public / 'fleet').symlink_to(self.runtime / 'current/agent-fleet/bin/fleet')
        (public / 'fleet-go').symlink_to('/some/other/tool')
        with patch.dict(os.environ, {'PATH': str(public)}):
            DEPLOY['install_launchers'](self.root / 'release')
        self.assertEqual(os.readlink(public / 'fleet'), str(self.root / 'launcher/fleet'))
        self.assertEqual(os.readlink(public / 'fleet-go'), '/some/other/tool')
        self.assertEqual((self.root / 'launcher/fleet').read_text(), 'launcher')

    def test_migrate_watcher_preserves_other_settings(self):
        agents = self.root / 'Library/LaunchAgents'
        agents.mkdir(parents=True)
        plist = agents / 'dev.agent-fleet.watch.plist'
        host_runtime = self.root / '.agent-fleet/runtime'
        original = {'Label': 'dev.agent-fleet.watch', 'ProgramArguments': ['/usr/bin/python3', str(host_runtime / 'current/agent-fleet/bin/fleet-watch.py'), '--dispatch'], 'KeepAlive': True}
        plist.write_bytes(plistlib.dumps(original))
        with patch.dict(DEPLOY['migrate_watch'].__globals__, {'RUNTIME': host_runtime}):
            result = DEPLOY['migrate_watch']()
        self.assertEqual(plistlib.loads(result[1]), original)
        updated = plistlib.loads(plist.read_bytes())
        self.assertEqual(updated['ProgramArguments'], [str(host_runtime.parent / 'launcher/fleet'), 'watch', '--dispatch'])
        self.assertTrue(updated['KeepAlive'])

    def test_remote_launcher_resolves_runtime_package(self):
        runtime = self.root / '.agent-fleet/runtime'
        package = runtime / ('a' * 12) / 'agent-fleet'
        package.mkdir(parents=True)
        (runtime / 'current').symlink_to('a' * 12)
        launcher = self.root / '.agent-fleet/launcher/fleet'
        launcher.parent.mkdir()
        launcher.touch()
        code = "import sys; sys.path.insert(0, sys.argv[1]); import mini; exec(mini.REMOTE_FLEET); b=remote_fleet(sys.argv[2]); print(b); print(remote_root(b))"
        result = subprocess.check_output([sys.executable, '-c', code, str(RELEASE / 'agent-fleet/src'), str(runtime / 'current/agent-fleet/bin/fleet')], text=True)
        self.assertEqual(result.splitlines(), [str(launcher), str(package.resolve())])

    def test_watcher_failed_bootstrap_reports_unconfirmed_restoration(self):
        host_runtime = self.root / '.agent-fleet/runtime'
        plist = self.root / 'Library/LaunchAgents/dev.agent-fleet.watch.plist'
        plist.parent.mkdir(parents=True)
        original = b'original'
        plist.write_bytes(b'migrated')
        with patch.dict(DEPLOY['restart_watch'].__globals__, {'RUNTIME': host_runtime}):
            with patch('subprocess.run'), patch.dict(DEPLOY['restart_watch'].__globals__, {'bootstrap_watch': lambda *_: False}):
                with self.assertRaisesRegex(ValueError, '是否运行未确认'):
                    DEPLOY['restart_watch'](reload=(plist, original))
        self.assertEqual(plist.read_bytes(), original)

    def test_enabled_deploy_reexecutes_prune_after_releasing_lease(self):
        old, new = 'a' * 12, 'b' * 12
        for name in (old, new):
            folder = self.runtime / name
            folder.mkdir()
            (folder / '.fleet-release').write_text(name * 3 + name[:4])
        (self.runtime / 'current').symlink_to(old)
        (self.runtime / '.prune-enabled').touch()
        fd = os.open(self.root / 'lease', os.O_CREAT | os.O_RDWR, 0o600)
        fake_git = lambda _repo, *args: ('b' * 40 if args[0] in ('ls-remote', 'rev-parse') else '')
        globals_ = DEPLOY['deploy'].__globals__
        with patch.dict(os.environ, {'FLEET_RUNTIME_LEASE_FD': f'{os.getpid()}:{fd}'}), patch.dict(globals_, {
            'git': fake_git, 'prepare': lambda *_: new, 'install_launchers': lambda *_: None,
            'migrate_watch': lambda: False, 'restart_watch': lambda **_: True,
        }):
            with patch('subprocess.run') as run, patch('os.execv') as execv:
                run.return_value.returncode = 0
                DEPLOY['deploy'](argparse.Namespace(prune=False, repo=self.root, commit=None))
                launcher = str(self.runtime.parent / 'launcher/fleet-deploy')
                execv.assert_called_once_with(launcher, [launcher, '--prune'])
                with self.assertRaises(OSError):
                    os.fstat(fd)
                self.assertEqual(os.readlink(self.runtime / 'current'), new)

    def test_inherited_lease_environment_does_not_close_unrelated_fd(self):
        old, new = 'a' * 12, 'b' * 12
        for name in (old, new):
            folder = self.runtime / name
            folder.mkdir()
            (folder / '.fleet-release').write_text(name * 3 + name[:4])
        (self.runtime / 'current').symlink_to(old)
        (self.runtime / '.prune-enabled').touch()
        fd = os.open(self.root / 'unrelated', os.O_CREAT | os.O_RDWR, 0o600)
        fake_git = lambda _repo, *args: ('b' * 40 if args[0] in ('ls-remote', 'rev-parse') else '')
        try:
            with patch.dict(os.environ, {'FLEET_RUNTIME_LEASE_FD': f'{os.getpid() + 1}:{fd}'}), patch.dict(DEPLOY['deploy'].__globals__, {
                'git': fake_git, 'prepare': lambda *_: new, 'install_launchers': lambda *_: None,
                'migrate_watch': lambda: False, 'restart_watch': lambda **_: True,
            }):
                with patch('subprocess.run') as run, patch('os.execv') as execv:
                    run.return_value.returncode = 0
                    DEPLOY['deploy'](argparse.Namespace(prune=False, repo=self.root, commit=None))
                    os.fstat(fd)
                    execv.assert_called_once()
        finally:
            os.close(fd)

    def test_watch_bootstrap_retries(self):
        class Result:
            def __init__(self, code): self.returncode = code
        with patch('subprocess.run', side_effect=[Result(5), Result(0)]) as run, patch('time.sleep'):
            self.assertTrue(DEPLOY['bootstrap_watch']('gui/1', self.root / 'watch.plist'))
            self.assertEqual(run.call_count, 2)

    def test_detached_node_child_is_protected_by_process_scan(self):
        name = 'c' * 12
        release = self.runtime / name
        release.mkdir()
        (release / '.fleet-release').write_text(name)
        child = release / 'child.mjs'
        child.write_text('setTimeout(() => {}, 30000);')
        code = "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,[process.argv[1]],{detached:true,stdio:'ignore'}); c.unref(); console.log(c.pid)"
        pid = int(subprocess.check_output(['node', '-e', code, str(child)], text=True).strip())
        try:
            DEPLOY['prune']('d' * 12)
            self.assertTrue(release.exists())
        finally:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

    def test_smoke_passes_and_real_dispatch_hints_without_blocking(self):
        quota = self.runs / 'codex-quota.json'
        command = [RELEASE / 'agent-fleet/bin/fleet-go', 'new', 'quota-guard-test',
                   '--scene', 'none', '--to', 'gpt', '--goal', '核对闸门。', '--action', '只读',
                   '--on', 'local', '--local-reason', 'test fixture']
        cases = [
            ('quota only', '| codex | 正常 | — | |\n', 100, 'Codex 订阅额度显示已耗尽'),
            ('automatic stop', '| codex | 停用 | — | 自动：测试 |\n', 0, 'Codex 订阅额度显示已耗尽'),
            ('manual stop', '| codex | 停用 | — | 测试 |\n', 0, '调遣令把 codex 设为「停用」'),
            ('global stop', '| 全局 | 停用 | — | 测试 |\n', 0, '调遣令把 全局 设为「停用」'),
        ]
        for case, order, percent, reason in cases:
            with self.subTest(case=case):
                self.order.write_text(order, encoding='utf-8')
                quota.write_text(json.dumps({'usedPercent': percent, 'resetsAt': time.time() + 3600}))
                self.rejects.unlink(missing_ok=True)
                with contextlib.redirect_stdout(io.StringIO()) as shell:
                    DEPLOY['smoke'](RELEASE)
                self.assertIn('fleet-go new --dry-run OK', shell.getvalue())
                self.assertFalse(self.rejects.exists(), 'smoke wrote to the live rejection log')
                self.assertEqual(list(self.runtime.iterdir()), [], 'smoke fixture not cleaned up')
                # 派单不设拦截：显式点名时给出提示并正常返回 0。
                result = subprocess.run(command + ['--dry-run'], capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(reason, result.stderr)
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
