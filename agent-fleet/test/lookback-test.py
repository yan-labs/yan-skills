"""Exercise the CLI and real watch/wait mailboxes under an isolated home."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

BIN = Path(__file__).resolve().parents[1] / 'bin'
watch = runpy.run_path(str(BIN / 'fleet-watch.py'))
import lookback


class LookBack(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / '.agent-fleet').mkdir()
        env = patch.dict(os.environ, dict(HOME=str(self.root), FLEET_MACHINE='mini',
            AGENT_FLEET_RUNS_DIR=str(self.root / 'runs'), FLEET_WATCH_DIR=str(self.root / 'watch'),
            FLEET_OWNER='old', FLEET_LINE='search', FLEET_SLOT_RUN_ID='', FLEET_PARENT_RUN_ID='',
            FLEET_DETACHED_RUN_ID='', ALERT_TRIAGE_STATE_DIR=str(self.root / 'alerts')))
        env.start()
        self.addCleanup(env.stop)
        self.metric = self.root / 'metric'
        self.db = watch['store']['connect']()
        self.addCleanup(self.db.close)

    def cli(self, *args, code=0):
        p = subprocess.run([BIN / args[0], *args[1:]], capture_output=True, text=True,
                           cwd=self.root, timeout=12)
        self.assertEqual(p.returncode, code, p.stderr)
        return p.stdout

    def add(self, after='1h', command=None, code=0):
        self.cli('fleet', 'look-back', 'add', '搜索失败数', '--goal', '<= 5', '--before', '10',
                 '--command', command or f'cat {self.metric}', '--after', after, code=code)
        return self.db.execute('SELECT min(due) FROM lookbacks').fetchone()[0]

    def test_restart_and_receipt(self):
        # Kill the registering process after its commit, before any watcher has run.
        script = """import runpy,sys
sys.path.insert(0,sys.argv.pop(1))
sys.argv[0]='lookback'
runpy.run_module('lookback',run_name='__main__')
input()
"""
        with subprocess.Popen([sys.executable, '-u', '-c', script, str(BIN.parent / 'src'), 'add',
                '搜索失败数', '--goal', '<=5', '--before', '10', '--command', f'cat {self.metric}',
                '--after', '1h,1d,7d'], cwd=self.root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                text=True) as proc:
            self.assertIn('已登记', proc.stdout.readline())
            proc.kill()
        self.db.close()
        self.db = watch['store']['connect']()
        self.addCleanup(self.db.close)
        due = self.db.execute('SELECT min(due) FROM lookbacks').fetchone()[0]
        self.metric.write_text('4')
        with patch.object(lookback, 'measure', wraps=lookback.measure) as measure:
            for now in (due - 1, due, due):
                watch['dispatch'](self.db, now)
            self.assertEqual(measure.call_count, 1)
            self.assertEqual(lookback.pending(self.db, owner='old'), [])
            self.metric.write_text('14')
            for _ in range(2):
                watch['dispatch'](self.db, due + 23 * 3600)
            self.assertEqual(measure.call_count, 2)
        self.assertEqual(lookback.pending(self.db, line='other'), [])
        os.environ['FLEET_OWNER'] = 'successor'
        msg = json.loads(self.cli('fleet', 'wait', '--line', 'search', '--timeout', '300ms'))
        self.assertIn('变差，目标 <= 5，上线前 10 → 14', msg['summary'])
        self.assertFalse(lookback.pending(self.db, owner='old'))
        self.assertNotIn('上线回看', self.cli('fleet-go', 'context'))
        listing = self.cli('fleet', 'look-back', 'ls')
        self.assertEqual(len(listing.splitlines()), 1)
        for word in ('见效', '变差', '待回看'):
            self.assertIn(word, listing)

    def test_offline(self):
        due = self.add(command=f'wc -l {self.metric}')
        self.metric.write_text('x\n' * 10)
        watch['dispatch'](self.db, due)
        os.environ.update(FLEET_OWNER='next', FLEET_LINE='other')
        self.assertNotIn('没变化', self.cli('fleet-go', 'context'))
        os.environ['FLEET_LINE'] = 'search'
        self.assertIn('没变化', self.cli('fleet-go', 'context'))
        self.assertNotIn('没变化', self.cli('fleet-go', 'context'))

    def test_failed_measurements(self):
        due = self.add('1h,1d')
        self.metric.write_text('token=fixture-private')
        watch['dispatch'](self.db, due)
        original = lookback.measure
        with patch.object(lookback, 'measure', lambda spec: original(spec, timeout=0)):
            watch['dispatch'](self.db, due + 86400)
        notices = lookback.pending(self.db, owner='old')
        self.assertEqual(len(notices), 2)
        self.assertTrue(all('量不出来' in n['summary'] for n in notices))
        self.assertIn('超时', notices[1]['summary'])
        self.assertNotIn('fixture-private', '\n'.join(self.db.iterdump()))

    def test_owner_and_project_pickup(self):
        due = self.add('1h,1d')
        self.metric.write_text('8')
        watch['dispatch'](self.db, due)
        msg = self.cli('fleet', 'wait', '--owner', 'old', '--follow', '--timeout', '300ms')
        self.assertIn('未达标', json.loads(msg)['summary'])
        watch['dispatch'](self.db, due + 86400)
        os.environ.update(FLEET_OWNER='new', FLEET_LINE='')
        self.assertIn('未达标', self.cli('fleet-go', 'context'))
        self.assertFalse(lookback.pending(self.db, owner='old'))

    def test_read_only(self):
        for cmd in ['rm /tmp/x', 'cat /tmp/x > /tmp/y', 'wc -l /tmp/x;deploy', 'curl -X POST /pay',
                    'sh -c send', 'cat $(touch /tmp/x)', 'git push', 'tee /tmp/x']:
            with self.assertRaises(ValueError):
                lookback.command(cmd)
        self.assertIsNone(self.add(command='rm /tmp/x', code=2))


unittest.main()
