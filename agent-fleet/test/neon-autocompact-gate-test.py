import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

GO = Path(__file__).resolve().parents[1] / 'src/fleet-go.py'

class GateTest(unittest.TestCase):
    def test_new_amend_relaunch(self):
        with tempfile.TemporaryDirectory(prefix='compact-gate-') as tmp:
            root = Path(tmp)
            (root / 'bin').mkdir()
            fleet = root / 'bin/fleet'
            fleet.write_text('#!/bin/sh\nif [ "$1" = status ]; then echo "[]"; fi\nexit 0\n')
            fleet.chmod(0o755)
            body = root / 'body.md'
            body.write_text('隔离测试。\n')
            env = dict(os.environ, HOME=tmp, FLEET_WATCH_DIR=str(root / 'watch'), TMPDIR=tmp, PATH=str(root / 'bin') + ':' + os.environ['PATH'])
            env.pop('FLEET_DETACHED_RUN_ID', None)
            def go(*args):
                return subprocess.run(['python3', str(GO), *args], env=env, cwd=tmp, text=True, capture_output=True)
            common = ['--to', 'gemini', '--model', 'apily-neon', '--xhigh', '--on', 'local', '--local-reason', 'test', '--scene', 'none', '--auth', 'review', '--goal', '验证', '--body', str(body), '--report', str(root / 'report.md'), '--neon-autocompact', '--no-lint']
            for action in ('改代码', '本地提交', '推送', '推送功能分支', '生产写入', '无法识别', '只读 / 无法识别', '只读（生产写入）'):
                rejected = go('new', 'bad', *common, '--action', action, '--dry-run')
                self.assertNotEqual(rejected.returncode, 0, action)
                self.assertIn('自动压缩仅允许只读', rejected.stderr, action)
            self.assertEqual(go('new', 'safe', *common, '--action', '只读', '--no-launch').returncode, 0)
            self.assertNotEqual(go('amend', 'safe', '测试', '--action', '生产写入').returncode, 0)
            for auth in ('local', 'local-commit', 'push', 'paid'):
                self.assertNotEqual(go('amend', 'safe', '测试', '--action', '只读', '--auth', auth).returncode, 0, auth)
                args = common.copy(); args[args.index('--auth') + 1] = auth
                self.assertNotEqual(go('new', 'bad', *args, '--action', '只读', '--dry-run').returncode, 0, auth)
            meta_path = next((root / '.agent-fleet/reports').glob('*/safe.brief.json'))
            meta = json.loads(meta_path.read_text()); meta['amended_action'] = '生产写入'
            meta_path.write_text(json.dumps(meta, ensure_ascii=False))
            for flags in ([], ['--new-session']):
                rejected = go('relaunch', 'safe', *flags, '--on', 'local', '--local-reason', 'test')
                self.assertNotEqual(rejected.returncode, 0, flags)
                self.assertIn('自动压缩仅允许只读', rejected.stderr, flags)

if __name__ == '__main__': unittest.main()
