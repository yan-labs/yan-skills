#!/usr/bin/env python3
"""Tests for `fleet-go review record` (subagent review registration for merge gates)."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
FLEET_GO = ROOT / 'bin' / 'fleet-go'

REPO = 'example-org/example-app'
PR = '365'
HEAD = 'b80724cbb305c485137538c8cf7eaee0f466c5b5'
OTHER_HEAD = '1' * 40

FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args[:2] == ['pr', 'view']:
    if os.environ.get('FAKE_GH_FAIL'):
        sys.stderr.write('gh error: PR not found\\n')
        sys.exit(1)
    print(json.dumps({
        'headRefOid': os.environ['FAKE_PR_HEAD'],
        'state': os.environ.get('FAKE_PR_STATE', 'OPEN'),
    }))
    sys.exit(0)
sys.stderr.write('unexpected gh args: ' + repr(args) + '\\n')
sys.exit(2)
"""


class ReviewRecordTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='review-record-test-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.home = self.root / 'home'
        self.fleet = self.home / '.agent-fleet'
        self.reports = self.fleet / 'reports' / '2026-12-06'
        self.runs = self.fleet / 'runs'
        self.bin_dir = self.root / 'bin'
        for d in (self.reports, self.runs, self.bin_dir):
            d.mkdir(parents=True, exist_ok=True)
        gh = self.bin_dir / 'gh'
        gh.write_text(FAKE_GH, encoding='utf-8')
        gh.chmod(0o755)
        self.env = {
            **os.environ,
            'HOME': str(self.home),
            'AGENT_FLEET_RUNS_DIR': str(self.runs),
            'PATH': f'{self.bin_dir}:{os.environ.get("PATH", os.defpath)}',
            'FAKE_PR_HEAD': HEAD,
            'FAKE_PR_STATE': 'OPEN',
        }
        self.env.pop('FAKE_GH_FAIL', None)

    def write_report(self, rel='rv-365.md', content=None, root=None):
        base = root if root is not None else self.reports
        path = base / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if content is None:
            content = (
                '## 结论\n'
                '可放行。必修项 0。\n\n'
                f'Gate-Review: {REPO}#{PR} {HEAD} tier=A must-fix=0\n'
                'Maker-Tests: verified\n'
            )
        path.write_text(content, encoding='utf-8')
        return path

    def run_cmd(self, *args, env_extra=None):
        env = dict(self.env)
        if env_extra:
            env.update(env_extra)
        return subprocess.run(
            [str(FLEET_GO), 'review', 'record', *args],
            env=env,
            text=True,
            capture_output=True,
            timeout=20,
        )

    def run_files(self):
        return sorted(self.runs.glob('*.json'))

    def test_normal_record_without_maker(self):
        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        files = self.run_files()
        self.assertEqual(len(files), 1)
        rec = json.loads(files[0].read_text(encoding='utf-8'))
        run_id = rec['runId']
        self.assertEqual(files[0].name, f'{run_id}.json')
        self.assertNotIn('.', run_id)
        self.assertRegex(run_id, r'^review-example-org-example-org-365-b80724cb-\d{8}T\d{6}Z$')
        self.assertRegex(run_id, r'^[A-Za-z0-9][A-Za-z0-9._:-]*$')
        self.assertEqual(rec['status'], 'done')
        self.assertIs(rec['review'], True)
        self.assertIs(rec['readonly'], True)
        self.assertIs(rec['detach'], False)
        self.assertEqual(rec['reportPath'], str(report.resolve()))
        self.assertEqual(rec['reviewer'], 'opus-subagent')
        self.assertEqual(rec['family'], 'opus-subagent')
        self.assertEqual(rec['model'], 'opus-subagent')
        self.assertEqual(rec['route'], 'opus-subagent')
        self.assertEqual(rec['resolvedModel'], 'opus-subagent')
        self.assertEqual(rec['repo'], REPO)
        self.assertEqual(rec['pr'], 365)
        self.assertEqual(rec['headSha'], HEAD)
        self.assertEqual(rec['prHeadSha'], HEAD)
        self.assertEqual(rec['candidateSha'], HEAD)
        self.assertEqual(rec['prState'], 'OPEN')
        self.assertEqual(rec['gateReview'], f'{REPO}#{PR} {HEAD} tier=A must-fix=0')
        self.assertTrue(rec['reportConclusion'].startswith('可放行'))
        self.assertIsNone(rec['forTask'])
        self.assertIn(f'runId: {run_id}', res.stdout)
        mode = stat.S_IMODE(files[0].stat().st_mode)
        self.assertEqual(mode, 0o600)

    def test_normal_record_with_different_maker_and_json_output(self):
        maker_rec = {
            'runId': '2026-12-06T00-00-00-000Z-detach-aaaaaaaa',
            'taskId': 'task-20261206-ed-reset-11111111',
            'name': 'ed-reset',
            'status': 'done',
            'review': False,
            'readonly': False,
            'family': 'sol',
            'resolvedModel': 'gpt-6.2-sol',
            'route': 'gpt-6.2-sol',
            'model': 'gpt-6.2-sol',
        }
        (self.runs / f'{maker_rec["runId"]}.json').write_text(json.dumps(maker_rec), encoding='utf-8')
        report = self.write_report()

        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--for', 'ed-reset',
            '--json',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data['forTask'], 'ed-reset')
        self.assertEqual(data['forTaskId'], 'task-20261206-ed-reset-11111111')
        self.assertEqual(data['forRunId'], maker_rec['runId'])
        self.assertEqual(data['makerExecutor'], 'sol')
        self.assertEqual(data['family'], 'opus-subagent')

    def test_reject_head_mismatch_with_pr_head(self):
        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            env_extra={'FAKE_PR_HEAD': OTHER_HEAD},
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('不一致', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_reject_head_mismatch_in_report_gate_review(self):
        report = self.write_report(
            content=(
                '## 结论\n可放行\n\n'
                f'Gate-Review: {REPO}#{PR} {OTHER_HEAD} tier=A must-fix=0\n'
            )
        )
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('Gate-Review', res.stderr)
        self.assertIn('不一致', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_reject_missing_gate_review_signature(self):
        report = self.write_report(content='## 结论\n可放行。未写签字行。\n')
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('Gate-Review', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_reject_missing_conclusion_heading(self):
        report = self.write_report(content=f'Gate-Review: {REPO}#{PR} {HEAD} tier=A must-fix=0\n')
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('结论', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_reject_report_path_outside_fleet_reports(self):
        outside = self.write_report(rel='outside.md', root=self.root / 'outside')
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(outside),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('越界', res.stderr)
        self.assertEqual(self.run_files(), [])

        # Symlink inside ~/.agent-fleet/reports pointing outside must also be rejected.
        escape_link = self.reports / 'escape.md'
        escape_link.symlink_to(outside)
        res_link = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(escape_link),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res_link.returncode, 0)
        self.assertIn('越界', res_link.stderr)
        self.assertEqual(self.run_files(), [])

        # Legacy ~/.agent-reports/ is NOT under ~/.agent-fleet/reports/ and must be rejected.
        legacy = self.write_report(rel='legacy.md', root=self.home / '.agent-reports' / '2026-12-06')
        res_legacy = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(legacy),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res_legacy.returncode, 0)
        self.assertIn('越界', res_legacy.stderr)
        self.assertEqual(self.run_files(), [])

    def test_reject_same_executor_as_maker(self):
        # 1) Exact match via runId
        maker_exact = {
            'runId': 'mk-exact',
            'name': 'mk-exact-task',
            'status': 'done',
            'review': False,
            'readonly': False,
            'family': 'opus-subagent',
            'model': 'opus-subagent',
        }
        (self.runs / 'mk-exact.json').write_text(json.dumps(maker_exact), encoding='utf-8')
        report = self.write_report()
        res_exact = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--for', 'mk-exact',
        )
        self.assertNotEqual(res_exact.returncode, 0)
        self.assertIn('相同', res_exact.stderr)
        self.assertEqual(len(self.run_files()), 1)

        # 2) Canonical family match: maker ran on claude-opus, reviewer is opus-subagent
        maker_opus = {
            'runId': 'mk-opus',
            'name': 'mk-opus-task',
            'status': 'done',
            'review': False,
            'readonly': False,
            'route': 'claude-opus',
            'model': 'claude-opus-5-5',
        }
        (self.runs / 'mk-opus.json').write_text(json.dumps(maker_opus), encoding='utf-8')
        res_opus = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--for', 'mk-opus-task',
        )
        self.assertNotEqual(res_opus.returncode, 0)
        self.assertIn('相同', res_opus.stderr)
        self.assertEqual(len(self.run_files()), 2)

        # 3) Brief-only maker metadata match (to=gpt, astra=True) vs --reviewer astra
        brief_meta = {
            'name': 'mk-brief-astra',
            'task_id': 'task-20261206-mk-brief-astra-22222222',
            'to': 'gpt',
            'astra': True,
        }
        (self.reports / 'mk-brief-astra.brief.json').write_text(json.dumps(brief_meta), encoding='utf-8')
        res_brief = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'astra',
            '--for', 'mk-brief-astra',
        )
        self.assertNotEqual(res_brief.returncode, 0)
        self.assertIn('相同', res_brief.stderr)
        self.assertEqual(len(self.run_files()), 2)

    def test_accept_website_gate_review_signature(self):
        digest = 'c' * 64
        report = self.write_report(
            content=(
                '## 结论\n可放行\n\n'
                f'Website-Gate-Review: {REPO}#{PR} {HEAD} must-fix=0 receipt-sha256={digest}\n'
            )
        )
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--json',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertIn(f'receipt-sha256={digest}', data['gateReview'])

    def test_reject_unknown_maker(self):
        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--for', 'nonexistent-maker',
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('找不到 maker', res.stderr)
        self.assertEqual(self.run_files(), [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
