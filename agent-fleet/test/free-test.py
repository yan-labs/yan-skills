"""Tests for fleet free and fleet park machine-wait hint."""
import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
FLEET = ROOT / 'bin' / 'fleet'
CLI_MJS = ROOT / 'bin' / 'agent-fleet.mjs'
sys.path.insert(0, str(ROOT / 'src'))
import free as free_mod


def base_env(home, **extra):
    env = {
        'HOME': str(home),
        'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
        'AGENT_FLEET_RUNS_DIR': str(home / '.agent-fleet' / 'runs'),
        'PYTHONDONTWRITEBYTECODE': '1',
    }
    env.update(extra)
    return env


class FleetFreeTest(unittest.TestCase):
    def test_no_remote_config_lists_only_local_and_executors(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            res = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=base_env(home), timeout=15)
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(len(data['machines']), 1)
            self.assertTrue(data['machines'][0]['local'])
            self.assertIn(data['machines'][0]['state'], ('闲', '忙'))
            self.assertEqual(len(data['machines'][0]['load']), 3)
            self.assertGreaterEqual(data['machines'][0]['cpus'], 1)
            self.assertEqual(len(data['machines'][0]['disk']), 2)
            self.assertEqual([e['key'] for e in data['executors']], ['codex', 'neon', 'agy', 'grok', 'opencode', 'gemini-app'])
            human = subprocess.run([str(FLEET), 'free'], capture_output=True, text=True, env=base_env(home), timeout=15)
            self.assertEqual(human.returncode, 0, human.stderr)
            self.assertIn('（本机）', human.stdout)
            self.assertIn('== 执行者 ==', human.stdout)
            self.assertIn('缓存', human.stdout)

    def test_cache_ttl_and_fresh_bypass(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            counter = home / 'count'
            mock = home / 'mock-remote.py'
            mock.write_text(
                f'import json, pathlib, sys\n'
                f'p = pathlib.Path({str(counter)!r})\n'
                f'p.write_text(str(int(p.read_text()) + 1 if p.exists() else 1))\n'
                f'print(json.dumps({{"load": [1.25, 1.1, 0.9], "cpus": 16, "mem": [40*1024**3, 64*1024**3], '
                f'"disk": [100*1024**3, 300*1024**3], "heavy": {{"busy": 2, "cap": 5, "urgent": 1, "ucap": 2, "queued": 0}}}}))\n',
                encoding='utf-8',
            )
            cfg = home / '.agent-fleet' / 'machines.json'
            cfg.parent.mkdir(parents=True, exist_ok=True)
            cfg.write_text(json.dumps([
                {'name': 'RemoteBuild', 'cmd': [sys.executable, str(mock)], 'fit': '完整构建、全量测试'},
                {'name': 'NoHeavyHost', 'cmd': [sys.executable, '-c', 'import json; print(json.dumps({"load": [0.5, 0.4, 0.3], "cpus": 8, "mem": None, "disk": [50*1024**3, 100*1024**3], "heavy": None}))']},
            ]), encoding='utf-8')
            env = base_env(home)

            r1 = subprocess.run([str(FLEET), 'free', '--fresh'], capture_output=True, text=True, env=env, timeout=15)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertIn('== 机器（实时）==', r1.stdout)
            self.assertIn('RemoteBuild', r1.stdout)
            self.assertIn('heavy 2/5+加急1/2 排队0', r1.stdout)
            self.assertIn('闲，适合完整构建、全量测试', r1.stdout)
            self.assertEqual(counter.read_text(), '1')

            t0 = time.monotonic()
            r2 = subprocess.run([str(FLEET), 'free'], capture_output=True, text=True, env=env, timeout=15)
            elapsed = time.monotonic() - t0
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertIn('缓存', r2.stdout)
            self.assertEqual(counter.read_text(), '1')
            self.assertLess(elapsed, 2.0)

            r3 = subprocess.run([str(FLEET), 'free', '--fresh'], capture_output=True, text=True, env=env, timeout=15)
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertEqual(counter.read_text(), '2')

    def test_unreachable_and_slow_remote_times_out_within_6s_and_reports_unknown(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            sleeper = home / 'hang.py'
            pidfile = home / 'child.pid'
            sleeper.write_text(
                f'import os, pathlib, time\n'
                f'pathlib.Path({str(pidfile)!r}).write_text(str(os.getpid()))\n'
                f'time.sleep(30)\n',
                encoding='utf-8',
            )
            cfg = home / '.agent-fleet' / 'machines.json'
            cfg.parent.mkdir(parents=True, exist_ok=True)
            cfg.write_text(json.dumps([
                {'name': 'HungHost', 'cmd': [sys.executable, str(sleeper)]},
                {'name': 'BadOpt', 'ssh': '-oProxyCommand=echo pwned'},
                {'name': 'DeadCmd', 'cmd': ['/nonexistent/fleet-missing-binary']},
            ]), encoding='utf-8')
            env = base_env(home)
            t0 = time.monotonic()
            res = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=env, timeout=12)
            elapsed = time.monotonic() - t0
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertLess(elapsed, 6.0, f'expected <6s timeout, took {elapsed:.2f}s')
            data = json.loads(res.stdout)
            by_name = {m['name']: m for m in data['machines']}
            for name in ('HungHost', 'BadOpt', 'DeadCmd'):
                self.assertEqual(by_name[name]['state'], '未知')
                self.assertIn('未知', by_name[name]['advice'])
            if pidfile.exists():
                child_pid = int(pidfile.read_text().strip())
                time.sleep(0.05)
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)

    def test_executors_counts_order_and_zero_secret_or_arg_leak(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            runs = home / '.agent-fleet' / 'runs'
            runs.mkdir(parents=True, exist_ok=True)
            secret_arg = '--token=SECRET_CMD_ARG_DO_NOT_LEAK'
            secret_env = 'SECRET_ENV_VALUE_DO_NOT_LEAK_987'
            queue_rows = [
                ('r1', 'running', 'gpt-6.3-astra'),
                ('r2', 'running', 'apily-neon'),
                ('r3', 'queued', 'apily-neon'),
                ('r4', 'running', 'gemini-app'),
            ]
            for rid, state, model in queue_rows:
                (runs / f'{rid}.queue.json').write_text(json.dumps({
                    'runId': rid,
                    'state': state,
                    'model': model,
                    'command': f'secret-cli {secret_arg} --password={secret_env}',
                    'args': [secret_arg],
                }), encoding='utf-8')
            order_file = home / '.agent-fleet' / 'dispatch-order.md'
            order_file.write_text(
                '| 执行者 | 状态 | 有效至 | 原因 |\n'
                '|---|---|---|---|\n'
                '| codex | 优先 | 用户另说 | 优先用完 |\n'
                '| grok | 停用 | 用户另说 | 额度用完 |\n'
                '| gemini-sub | 省着用 | 用户另说 | 省着用 |\n',
                encoding='utf-8',
            )
            env = base_env(
                home,
                FLEET_CODEX_MAX_INFLIGHT='3',
                FLEET_NEON_MAX_INFLIGHT='2',
                BAILIAN_API_KEY=secret_env,
                ANTHROPIC_CREDIT_API_KEY=secret_env,
            )
            jres = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=env, timeout=15)
            hres = subprocess.run([str(FLEET), 'free'], capture_output=True, text=True, env=env, timeout=15)
            self.assertEqual(jres.returncode, 0, jres.stderr)
            self.assertEqual(hres.returncode, 0, hres.stderr)
            for out in (jres.stdout, jres.stderr, hres.stdout, hres.stderr):
                self.assertNotIn(secret_arg, out)
                self.assertNotIn(secret_env, out)
                self.assertNotIn('secret-cli', out)
            ex = {e['key']: e for e in json.loads(jres.stdout)['executors']}
            self.assertEqual((ex['codex']['inflight'], ex['codex']['cap'], ex['codex']['state']), (1, 3, '闲'))
            self.assertIn('优先', ex['codex']['advice'])
            self.assertEqual((ex['neon']['inflight'], ex['neon']['queued'], ex['neon']['cap'], ex['neon']['state']), (2, 1, 2, '忙'))
            self.assertEqual(ex['grok']['state'], '忙')
            self.assertIn('停用', ex['grok']['advice'])
            self.assertEqual(ex['agy']['state'], '闲')
            self.assertIn('省着用', ex['agy']['advice'])
            self.assertEqual(ex['gemini-app']['state'], '忙')  # maxParallel=1 reached
            self.assertIn('跑1 排1', hres.stdout)

    def test_heavy_slots_flock_read_only_count(self):
        with tempfile.TemporaryDirectory() as td:
            hdir = Path(td)
            for s in ('1', '2', '3', '4', '5', 'u1', 'u2'):
                (hdir / s).write_text('', encoding='utf-8')
            holder = subprocess.Popen(
                [sys.executable, '-c', (
                    'import fcntl, sys, time; '
                    'fs = [open(p, "r+b") for p in sys.argv[1:]]; '
                    '[fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB) for f in fs]; '
                    'print("ready", flush=True); time.sleep(10)'
                ), str(hdir / '1'), str(hdir / '2'), str(hdir / 'u1')],
                stdout=subprocess.PIPE, text=True,
            )
            try:
                self.assertEqual(holder.stdout.readline().strip(), 'ready')
                snap = free_mod.probe_host(str(hdir))
                self.assertEqual(snap['heavy']['busy'], 2)
                self.assertEqual(snap['heavy']['cap'], 5)
                self.assertEqual(snap['heavy']['urgent'], 1)
                self.assertEqual(snap['heavy']['ucap'], 2)
                self.assertEqual(snap['heavy']['queued'], 0)
            finally:
                holder.stdout.close()
                holder.terminate()
                holder.wait(timeout=5)

    def test_mini_json_fallback_local_vs_remote(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fdir = home / '.agent-fleet'
            fdir.mkdir(parents=True, exist_ok=True)
            # Same-home mini.json (Mini itself) -> only local machine
            (fdir / 'mini.json').write_text(json.dumps({
                'local_home': str(home), 'remote_home': str(home), 'ssh_host': 'should-ignore',
            }), encoding='utf-8')
            r1 = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=base_env(home), timeout=15)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertEqual(len(json.loads(r1.stdout)['machines']), 1)

            # Different-home mini.json with mm stub (MacBook -> Mini) -> includes remote Mini
            mm = home / 'fake-mm'
            mm.write_text(
                f'#!{sys.executable}\n'
                f'import json\n'
                f'print(json.dumps({{"load": [12.0, 9.0, 8.0], "cpus": 10, "mem": [10*1024**3, 32*1024**3], '
                f'"disk": [300*1024**3, 900*1024**3], "heavy": {{"busy": 1, "cap": None, "urgent": 0, "ucap": 0, "queued": 1}}}}))\n',
                encoding='utf-8',
            )
            mm.chmod(0o700)
            (fdir / 'mini.json').write_text(json.dumps({
                'local_home': str(home), 'remote_home': '/Users/remote-mini',
                'hostname': 'RemoteMiniBox', 'mm': str(mm),
            }), encoding='utf-8')
            r2 = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=base_env(home), timeout=15)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            ms = json.loads(r2.stdout)['machines']
            self.assertEqual(len(ms), 2)
            self.assertEqual(ms[1]['name'], 'RemoteMiniBox')
            self.assertEqual(ms[1]['state'], '忙')
            self.assertIn('高负载', ms[1]['advice'])
            self.assertIn('heavy排队', ms[1]['advice'])

    def test_self_hostname_dedup_in_machines_json(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            local_host = socket.gethostname().split('.')[0]
            cfg = home / '.agent-fleet' / 'machines.json'
            cfg.parent.mkdir(parents=True, exist_ok=True)
            cfg.write_text(json.dumps([
                {'name': 'CustomLocal', 'hostname': local_host, 'ssh': 'should-not-ssh', 'fit': '本机定向测试'},
            ]), encoding='utf-8')
            res = subprocess.run([str(FLEET), 'free', '--fresh', '--json'], capture_output=True, text=True, env=base_env(home), timeout=15)
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(len(data['machines']), 1)
            self.assertEqual(data['machines'][0]['name'], 'CustomLocal')
            self.assertTrue(data['machines'][0]['local'])

    def test_park_machine_wait_prints_free_hint_to_stderr(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            env = base_env(home)
            r1 = subprocess.run(
                ['node', str(CLI_MJS), 'park', '--run', 'park-lock-1', '--until', 'lock:build-box', '--say', '续跑'],
                capture_output=True, text=True, env=env, timeout=15,
            )
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertEqual(json.loads(r1.stdout)['type'], 'park')
            self.assertIn('fleet free', r1.stderr)

            r2 = subprocess.run(
                ['node', str(CLI_MJS), 'park', '--run', 'park-gcp-2', '--until', 'after:5m', '--say', '等 GCP heavy 槽位空闲'],
                capture_output=True, text=True, env=env, timeout=15,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertEqual(json.loads(r2.stdout)['type'], 'park')
            self.assertIn('fleet free', r2.stderr)

            r3 = subprocess.run(
                ['node', str(CLI_MJS), 'park', '--run', 'park-reply-3', '--until', 'reply', '--say', '等确认方案'],
                capture_output=True, text=True, env=env, timeout=15,
            )
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertEqual(json.loads(r3.stdout)['type'], 'park')
            self.assertNotIn('fleet free', r3.stderr)


if __name__ == '__main__':
    unittest.main()
