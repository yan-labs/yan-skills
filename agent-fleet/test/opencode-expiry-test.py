import datetime
import importlib.util
import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'src'))
spec = importlib.util.spec_from_file_location('fleet_go_opencode_test', pathlib.Path(__file__).resolve().parents[1] / 'src/fleet-go.py')
fleet_go = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fleet_go)


class OpenCodeExpiryTest(unittest.TestCase):
    def test_expiry_blocks_dispatch(self):
        deadline = datetime.datetime.fromisoformat('2027-01-02T11:45:00+08:00')
        fleet_go.check_opencode_expiry(deadline - datetime.timedelta(microseconds=1))
        with self.assertRaisesRegex(ValueError, '到期停用'):
            fleet_go.check_opencode_expiry(deadline)

    def test_expired_new_dispatch_rejected(self):
        deadline = datetime.datetime.fromisoformat('2027-01-02T11:45:00+08:00')
        actual_check = fleet_go.check_opencode_expiry
        with patch.object(fleet_go, 'check_opencode_expiry', side_effect=lambda: actual_check(deadline)):
            with self.assertRaisesRegex(ValueError, '到期停用'):
                fleet_go.new(SimpleNamespace(to='opencode'))

    def test_explicit_path(self):
        meta = {'to': 'opencode', 'brief': '/tmp/brief.md', 'name': 'test', 'report': '/tmp/report.md', 'object': {'writes': ['/tmp']}}
        cmd = fleet_go.command(meta)
        self.assertEqual(cmd[1], 'opencode')
        self.assertEqual(cmd[cmd.index('--cwd') + 1], '/tmp')


if __name__ == '__main__':
    unittest.main()
