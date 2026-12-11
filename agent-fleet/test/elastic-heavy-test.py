import contextlib
import importlib.util
import io
import json
import signal
import sys
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / 'src/host-lock.py'
spec = importlib.util.spec_from_file_location('host_lock', path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class ElasticHeavyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = patch.object(mod, 'ROOT', Path(self.tmp.name))
        self.root.start()
    def tearDown(self):
        self.root.stop()
        self.tmp.cleanup()
    def test_more_than_three_at_low_load(self):
        leases = [mod.try_lease('heavy-%d' % i) for i in range(1, 4)]
        try:
            with patch.dict(os.environ, {}, clear=True), patch.object(mod, 'capacity_state', return_value=True), patch.object(mod, 'run_heavy_with_lease', side_effect=RuntimeError('executed')) as run, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaisesRegex(RuntimeError, 'executed'):
                    mod.heavy(['--', 'true'])
                self.assertEqual(mod.active_leases(), [1, 2, 3, 4])
                os.close(run.call_args.args[0])
        finally:
            for fd in leases: os.close(fd)
    def test_overload_routes_gcp_without_local_execution(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(mod, 'capacity_state', return_value=False), patch.object(mod, 'overflow_to_gcpx', side_effect=RuntimeError('remote')) as remote, patch.object(mod, 'run_heavy_with_lease') as local:
            with self.assertRaisesRegex(RuntimeError, 'remote'): mod.heavy(['--gcp', '--', 'true'])
            remote.assert_called_once_with(['true'])
            local.assert_not_called()
    def test_missing_metrics_only_one(self):
        fd = mod.try_lease('heavy-1')
        try:
            with patch.dict(os.environ, {}, clear=True), patch.object(mod, 'capacity_state', return_value=None), patch.object(mod, 'overflow_to_gcpx', return_value=False), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(mod.heavy(['--gcp','--','true']), 75)
        finally: os.close(fd)
        with patch.dict(os.environ, {}, clear=True), patch.object(mod, 'capacity_state', return_value=None), patch.object(mod, 'run_heavy_with_lease', side_effect=RuntimeError('one')) as run, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(RuntimeError, 'one'): mod.heavy(['--','true'])
            os.close(run.call_args.args[0])
    def test_fifo_and_stale_ticket(self):
        with mod.allocation_guard():
            first, fd1 = mod.queue_ticket()
            second, fd2 = mod.queue_ticket()
            self.assertTrue(mod.queue_head(first))
            self.assertFalse(mod.queue_head(second))
            os.close(fd1)
            self.assertTrue(mod.queue_head(second))
            self.assertFalse(first.exists())
            os.close(fd2)
    def test_sampled_capacity_and_counter_reset(self):
        import json
        history = mod.ROOT / 'heavy-paging-sample.json'
        history.write_text(json.dumps([[1000, 100]]))
        def output(cmd, **kwargs):
            if cmd[0] == 'sysctl': return '1'
            if cmd[0] == 'top': return 'CPU usage: 10% user, 10% sys, 80% idle'
            return 'Pageouts: 80.\nSwapouts: 80.\n'
        with patch.object(mod.sys, 'platform', 'darwin'), patch.object(mod.time, 'time', return_value=1060), patch.object(mod.subprocess, 'check_output', side_effect=output):
            self.assertTrue(mod.capacity_state())
        history.write_text(json.dumps([[1000, 999]]))
        with patch.object(mod.sys, 'platform', 'darwin'), patch.object(mod.time, 'time', return_value=1060), patch.object(mod.subprocess, 'check_output', side_effect=output):
            self.assertIsNone(mod.capacity_state())

    def test_overload_with_missing_paging(self):
        def output(cmd, **kwargs):
            if cmd[0] == 'sysctl': return '1'
            if cmd[0] == 'top': return 'CPU usage: 90% user, 5% sys, 5% idle'
            raise OSError('vm_stat unavailable')
        with patch.object(mod.sys, 'platform', 'darwin'), patch.object(mod.subprocess, 'check_output', side_effect=output):
            self.assertFalse(mod.capacity_state())

    def test_sample_cache_and_allocation_guard_independent(self):
        def sample():
            fd = mod.try_lease('heavy-allocation')
            self.assertIsNotNone(fd, 'slow sampler held allocation lock')
            os.close(fd)
            return True
        with patch.object(mod, 'capacity_state', side_effect=sample) as read:
            self.assertTrue(mod.sampled_capacity())
            self.assertTrue(mod.sampled_capacity())
            self.assertEqual(read.call_count, 1)

    def test_command_exit_releases_lease_even_with_live_descendant(self):
        pidfile = mod.ROOT / 'child.pid'
        script = ('import subprocess,sys; '
                  'p=subprocess.Popen([sys.executable,"-c","import time; time.sleep(60)"], '
                  'stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); '
                  'open(sys.argv[1],"w").write(str(p.pid)); sys.exit(7)')
        fd = mod.try_lease('heavy-1')
        try:
            result = mod.run_heavy_with_lease(fd, [sys.executable, '-c', script, str(pidfile)],
                                              {'pid': os.getpid(), 'command': 'fixture'})
            self.assertEqual(result, 7)
            self.assertEqual(mod.active_leases(), [])
            record = json.loads((mod.ROOT / 'heavy-1').read_text())
            self.assertEqual(record['exitCode'], 7)
            self.assertEqual(record['status'], 'failed')
            self.assertTrue(record['finishedAt'])
        finally:
            if pidfile.exists():
                try: os.kill(int(pidfile.read_text()), signal.SIGTERM)
                except ProcessLookupError: pass

    def test_signal_forwarded_and_terminal_written(self):
        ready = mod.ROOT / 'ready'
        launcher = ('import runpy, pathlib, sys; '
                    'm=runpy.run_path(sys.argv[1]); '
                    'm["try_lease"].__globals__["ROOT"]=pathlib.Path(sys.argv[2]); '
                    'fd=m["try_lease"]("heavy-1"); '
                    'sys.exit(m["run_heavy_with_lease"](fd, [sys.executable,"-c",sys.argv[3],sys.argv[4]], {"command":"fixture"}))')
        payload = 'import pathlib, sys, time; pathlib.Path(sys.argv[1]).touch(); time.sleep(60)'
        proc = subprocess.Popen([sys.executable, '-c', launcher, str(path), str(mod.ROOT), payload, str(ready)])
        try:
            import time
            deadline = time.monotonic() + 5
            while not ready.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(ready.exists())
            self.assertEqual(mod.active_leases(), [1])
            proc.terminate()
            self.assertEqual(proc.wait(timeout=5), 143)
            self.assertEqual(mod.active_leases(), [])
            self.assertEqual(json.loads((mod.ROOT / 'heavy-1').read_text())['exitCode'], 143)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)

    def _spawn_supervisor_under_parent(self, env=None, stderr=None):
        """Parent P starts supervisor S (lease heavy-1, payload sleeps 60s); returns (P, S pid, payload pid file)."""
        ready, pids = mod.ROOT / 'ready', mod.ROOT / 'pids.json'
        launcher = ('import runpy, pathlib, sys; '
                    'm=runpy.run_path(sys.argv[1]); '
                    'g=m["run_heavy_with_lease"].__globals__; g["ROOT"]=pathlib.Path(sys.argv[2]); g["ORPHAN_POLL_SECONDS"]=0.1; g["ORPHAN_GRACE_SECONDS"]=5; '
                    'fd=m["try_lease"]("heavy-1"); '
                    'sys.exit(m["run_heavy_with_lease"](fd, [sys.executable,"-c",sys.argv[3],sys.argv[4]], {"command":"fixture"}))')
        payload = ('import json, os, pathlib, sys, time; '
                   'pathlib.Path(sys.argv[1]).write_text(json.dumps({"payload": os.getpid(), "supervisor": os.getppid()})); '
                   'time.sleep(60)')
        parent = ('import subprocess, sys; '
                  'subprocess.Popen([sys.executable,"-c",sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4],sys.argv[5]]); '
                  'import time; time.sleep(60)')
        proc = subprocess.Popen([sys.executable, '-c', parent, launcher, str(path), str(mod.ROOT), payload, str(pids)],
                                env={**os.environ, **(env or {})}, stderr=stderr)
        import time
        deadline = time.monotonic() + 10
        while not pids.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(pids.exists())
        info = json.loads(pids.read_text())
        return proc, info['supervisor'], info['payload']

    def _alive(self, pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def test_orphaned_supervisor_stops_command_and_releases_lease(self):
        import time
        # The caller's stderr pipe dies with it, so the notice itself must not abort the cleanup.
        reader, writer = os.pipe()
        proc, supervisor, payload = self._spawn_supervisor_under_parent(
            {'FLEET_HEAVY_STOP_ORPHAN': '1'}, stderr=writer)
        os.close(writer)
        os.close(reader)
        try:
            self.assertEqual(mod.active_leases(), [1])
            proc.kill()
            proc.wait(timeout=5)
            deadline = time.monotonic() + 10
            while (self._alive(supervisor) or self._alive(payload)) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(self._alive(supervisor))
            self.assertFalse(self._alive(payload))
            self.assertEqual(mod.active_leases(), [])
            record = json.loads((mod.ROOT / 'heavy-1').read_text())
            self.assertEqual(record['exitCode'], 143)
            self.assertEqual(record['status'], 'failed')
        finally:
            for pid in (supervisor, payload):
                if self._alive(pid): os.kill(pid, signal.SIGKILL)
            if proc.poll() is None: proc.kill()

    def test_orphaned_command_keeps_running_and_frees_the_lease(self):
        import time
        reader, writer = os.pipe()
        proc, supervisor, payload = self._spawn_supervisor_under_parent(stderr=writer)
        os.close(writer)
        os.close(reader)
        fd = None
        try:
            self.assertEqual(mod.active_leases(), [1])
            proc.kill()
            proc.wait(timeout=5)
            deadline = time.monotonic() + 10
            while mod.active_leases() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertEqual(mod.active_leases(), [])
            self.assertEqual(json.loads((mod.ROOT / 'heavy-1').read_text())['status'], 'orphaned')
            time.sleep(1.0)
            self.assertTrue(self._alive(supervisor))
            self.assertTrue(self._alive(payload))
            # The next owner of the slot keeps its record and its lock when the orphan ends.
            fd = mod.try_lease('heavy-1')
            self.assertIsNotNone(fd)
            mod.write_lease_record(fd, {'pid': 1, 'status': 'running'})
            os.kill(payload, signal.SIGKILL)
            deadline = time.monotonic() + 10
            while self._alive(supervisor) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(self._alive(supervisor))
            self.assertEqual(json.loads((mod.ROOT / 'heavy-1').read_text()), {'pid': 1, 'status': 'running'})
            self.assertEqual(mod.active_leases(), [1])
        finally:
            if fd is not None: os.close(fd)
            for pid in (supervisor, payload):
                if self._alive(pid): os.kill(pid, signal.SIGKILL)
            if proc.poll() is None: proc.kill()

    def test_capacity_metrics(self):
        for cpu, pressure, paging, expected in [
            (30, 1, 0, True), (84, 1, 99, True), (85, 1, 0, False),
            (70, 2, 0, False), (69, 2, 25, False), (69, 2, 24, True),
            (0, 4, 0, False), (0, 3, 0, None), (None, 1, 0, None),
            (0, 1, None, None), (90, 1, None, False),
            (None, 2, 25, False),
        ]:
            with self.subTest(cpu=cpu, pressure=pressure, paging=paging):
                self.assertEqual(mod.capacity_decision(cpu, pressure, paging), expected)

if __name__ == '__main__': unittest.main()
