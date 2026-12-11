#!/usr/bin/env python3
"""Tests for `fleet-go review record` (subagent review registration for merge gates)."""
import datetime
import hashlib
import json
import os
from pathlib import Path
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
NO_MAKER_REASON = '手工热修 PR，无 fleet maker run'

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
        for key in ('FAKE_GH_FAIL', 'FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID'):
            self.env.pop(key, None)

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

    def test_normal_record_with_no_maker_reason_and_report_sha256(self):
        report = self.write_report()
        expected_sha256 = hashlib.sha256(report.read_bytes()).hexdigest()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--no-maker', NO_MAKER_REASON,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        files = self.run_files()
        self.assertEqual(len(files), 1)
        rec = json.loads(files[0].read_text(encoding='utf-8'))
        run_id = rec['runId']
        self.assertEqual(files[0].name, f'{run_id}.json')
        self.assertNotIn('.', run_id)
        self.assertRegex(run_id, r'^review-example-org-example-app-365-b80724cb-\d{8}T\d{6}Z$')
        self.assertRegex(run_id, r'^[A-Za-z0-9][A-Za-z0-9._:-]*$')
        self.assertEqual(rec['status'], 'done')
        self.assertIs(rec['review'], True)
        self.assertIs(rec['readonly'], True)
        self.assertIs(rec['detach'], False)
        self.assertEqual(rec['reportPath'], str(report.resolve()))
        self.assertEqual(rec['reportSha256'], expected_sha256)
        self.assertRegex(rec['reportSha256'], r'^[0-9a-f]{64}$')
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
        self.assertEqual(rec['noMakerReason'], NO_MAKER_REASON)
        self.assertEqual(rec['verdict'], 'ok')
        self.assertIn(f'runId: {run_id}', res.stdout)
        self.assertIn(f'reportSha256: {expected_sha256}', res.stdout)
        mode = stat.S_IMODE(files[0].stat().st_mode)
        self.assertEqual(mode, 0o600)

        # Mutating the report afterwards changes its hash compared to recorded reportSha256.
        report.write_text(report.read_text(encoding='utf-8') + '\ntampered\n', encoding='utf-8')
        mutated_sha256 = hashlib.sha256(report.read_bytes()).hexdigest()
        self.assertNotEqual(rec['reportSha256'], mutated_sha256)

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
        expected_sha256 = hashlib.sha256(report.read_bytes()).hexdigest()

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
        self.assertIsNone(data['noMakerReason'])
        self.assertEqual(data['family'], 'opus-subagent')
        self.assertEqual(data['reportSha256'], expected_sha256)
        self.assertEqual(data['verdict'], 'ok')

    def test_reject_inside_fleet_run_env(self):
        report = self.write_report()
        for env_var in ('FLEET_SLOT_RUN_ID', 'FLEET_DETACHED_RUN_ID', 'FLEET_PARENT_RUN_ID'):
            with self.subTest(env_var=env_var):
                res = self.run_cmd(
                    '--repo', REPO,
                    '--pr', PR,
                    '--head', HEAD,
                    '--report', str(report),
                    '--reviewer', 'opus-subagent',
                    '--no-maker', NO_MAKER_REASON,
                    env_extra={env_var: '2026-12-06T00-00-00-000Z-detach-12345678'},
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn(env_var, res.stderr)
                self.assertEqual(self.run_files(), [])

        # Empty FLEET_PARENT_RUN_ID='' (as forwarded by top-level mini dispatcher) must not false-reject.
        res_empty = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--no-maker', NO_MAKER_REASON,
            env_extra={'FLEET_PARENT_RUN_ID': ''},
        )
        self.assertEqual(res_empty.returncode, 0, res_empty.stdout + res_empty.stderr)

    def test_reject_invalid_reviewer_and_accept_whitelisted_subagents(self):
        report = self.write_report()
        for bad in ('claude-opus', 'astra', 'sol', 'gpt-subagent', 'opus', 'OPUS-subagent', 'opus-subagent-2', ''):
            with self.subTest(bad_reviewer=bad):
                res = self.run_cmd(
                    '--repo', REPO,
                    '--pr', PR,
                    '--head', HEAD,
                    '--report', str(report),
                    '--reviewer', bad,
                    '--no-maker', NO_MAKER_REASON,
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn('--reviewer', res.stderr)
        self.assertEqual(self.run_files(), [])

        for good in ('opus-subagent', 'sonnet-subagent', 'fable-subagent', 'haiku-subagent'):
            with self.subTest(good_reviewer=good):
                res = self.run_cmd(
                    '--repo', REPO,
                    '--pr', PR,
                    '--head', HEAD,
                    '--report', str(report),
                    '--reviewer', good,
                    '--no-maker', NO_MAKER_REASON,
                    '--json',
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                data = json.loads(res.stdout)
                self.assertEqual(data['reviewer'], good)

    def test_require_for_or_no_maker(self):
        report = self.write_report()
        # Missing both --for and --no-maker
        res_missing = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
        )
        self.assertNotEqual(res_missing.returncode, 0)
        self.assertIn('--for', res_missing.stderr)
        self.assertIn('--no-maker', res_missing.stderr)
        self.assertEqual(self.run_files(), [])

        # Providing both --for and --no-maker
        res_both = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--for', 'ed-reset',
            '--no-maker', NO_MAKER_REASON,
        )
        self.assertNotEqual(res_both.returncode, 0)
        self.assertIn('同时指定', res_both.stderr)
        self.assertEqual(self.run_files(), [])

        # Blank --no-maker reason
        res_blank = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--no-maker', '   ',
        )
        self.assertNotEqual(res_blank.returncode, 0)
        self.assertIn('--no-maker', res_blank.stderr)
        self.assertEqual(self.run_files(), [])

    def test_verdict_not_ok_when_rejected_or_must_fix_nonzero(self):
        cases = [
            (
                'blocked-conclusion-and-must-fix',
                f'## 结论\n不可放行，必修项 2。\n\nGate-Review: {REPO}#{PR} {HEAD} tier=A must-fix=2\n',
            ),
            (
                'blocked-conclusion-with-zero-must-fix',
                f'## 结论\n不可放行。\n\nGate-Review: {REPO}#{PR} {HEAD} tier=A must-fix=0\n',
            ),
            (
                'pass-conclusion-with-nonzero-must-fix',
                f'## 结论\n可放行。\n\nGate-Review: {REPO}#{PR} {HEAD} tier=A must-fix=1\n',
            ),
            (
                'website-gate-with-nonzero-must-fix',
                f'## 结论\n可放行。\n\nWebsite-Gate-Review: {REPO}#{PR} {HEAD} must-fix=1 receipt-sha256={"d" * 64}\n',
            ),
        ]
        for label, content in cases:
            with self.subTest(case=label):
                report = self.write_report(rel=f'{label}.md', content=content)
                res = self.run_cmd(
                    '--repo', REPO,
                    '--pr', PR,
                    '--head', HEAD,
                    '--report', str(report),
                    '--reviewer', 'opus-subagent',
                    '--no-maker', NO_MAKER_REASON,
                    '--json',
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                data = json.loads(res.stdout)
                self.assertNotEqual(data['verdict'], 'ok')
                self.assertEqual(data['verdict'], 'fail')
                self.assertEqual(data['reportSha256'], hashlib.sha256(report.read_bytes()).hexdigest())

    def test_reject_head_mismatch_with_pr_head(self):
        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'opus-subagent',
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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
            '--no-maker', NO_MAKER_REASON,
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

        # 3) Brief-only maker metadata match (to=claude, tier=fable) vs --reviewer fable-subagent
        brief_meta = {
            'name': 'mk-brief-fable',
            'task_id': 'task-20261206-mk-brief-fable-22222222',
            'to': 'claude',
            'tier': 'fable',
        }
        (self.reports / 'mk-brief-fable.brief.json').write_text(json.dumps(brief_meta), encoding='utf-8')
        res_brief = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'fable-subagent',
            '--for', 'mk-brief-fable',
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
            '--no-maker', NO_MAKER_REASON,
            '--json',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertIn(f'receipt-sha256={digest}', data['gateReview'])
        self.assertEqual(data['verdict'], 'ok')
        self.assertEqual(data['reportSha256'], hashlib.sha256(report.read_bytes()).hexdigest())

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

    def _write_maker_run(self, run_id, name, *, status='running', parked=True, task_id=None, finished_at=None, started_at='2026-12-10T17:09:59.757Z'):
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        rec = {
            'detach': True,
            'runId': run_id,
            'taskId': task_id or f'task-20261210-{name}-11111111',
            'name': name,
            'status': status,
            'pid': os.getpid(),
            'childPid': os.getpid(),
            'cwd': str(self.root),
            'heartbeatAt': now_iso,
            'startedAt': started_at,
            'auth': ['deploy-prod'],
            'actions': ['修复'],
            'review': False,
            'readonly': False,
            'model': 'agy',
            'route': 'agy',
        }
        if finished_at is not None:
            rec['finishedAt'] = finished_at
        (self.runs / f'{run_id}.json').write_text(json.dumps(rec), encoding='utf-8')
        if parked:
            (self.runs / f'{run_id}.queue.json').write_text(
                json.dumps({'runId': run_id, 'state': 'parked', 'object': {'repo': str(self.root), 'writes': [str(self.root)]}}),
                encoding='utf-8',
            )
        return rec

    def _write_ask(self, owner_id, ask_id, *, kind='review', repo=REPO, ranges=None):
        ask = {
            'type': 'ask',
            'id': ask_id,
            'runId': owner_id,
            'kind': kind,
            'text': '请求独立复核',
            'at': '2026-12-10T17:28:23.073Z',
        }
        if kind == 'review':
            ask['review'] = {
                'repo': repo,
                'ranges': ranges if ranges is not None else ['91102c4c..6b096f22'],
                'focus': 'PR 365 独立复核',
            }
        asks_path = self.runs / f'{owner_id}.asks'
        with asks_path.open('a', encoding='utf-8') as fh:
            fh.write(json.dumps(ask, ensure_ascii=False) + '\n')
        return ask

    def _pending_ids(self, owner_id):
        req_url = (ROOT / 'src' / 'requests.mjs').as_uri()
        proc = subprocess.run(
            [
                'node', '--input-type=module', '-e',
                f'import {{ pendingFor }} from {json.dumps(req_url)}; console.log(JSON.stringify(pendingFor({json.dumps(owner_id)}).map(a => a.id)));',
            ],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
            check=True,
        )
        return json.loads(proc.stdout)

    def test_auto_reply_wakes_parked_maker_on_review_signal(self):
        maker_run_id = '2026-12-10T17-09-59-756Z-detach-35616ffe'
        ask_id = '28da4c81-458a-4874-8ea2-6e03c7d1af12'
        self._write_maker_run(maker_run_id, 's3-behind-cf', status='running', parked=True)
        self._write_ask(maker_run_id, ask_id, kind='review', repo=REPO, ranges=['91102c4c..6b096f22'])
        (self.runs / f'{maker_run_id}.yield').write_text(
            json.dumps({
                'type': 'park',
                'until': 'review',
                'reviewRequestId': ask_id,
                'say': '读完复核结论继续',
                'at': 1796923732569,
                'timeoutMs': 7200000,
            }),
            encoding='utf-8',
        )
        self.assertEqual(self._pending_ids(maker_run_id), [ask_id])

        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO,
            '--pr', PR,
            '--head', HEAD,
            '--report', str(report),
            '--reviewer', 'sonnet-subagent',
            '--for', 's3-behind-cf',
            '--json',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        ar = data.get('autoReply')
        self.assertIsNotNone(ar, '匹配到 maker 未答 review 信号时必须自动答复')
        self.assertEqual(ar['makerRunId'], maker_run_id)
        self.assertEqual(ar['askId'], ask_id)
        self.assertIs(ar['delivered'], True)
        self.assertIs(ar['deferred'], False)
        msg_id = ar['messageId']
        self.assertRegex(msg_id, r'^[0-9a-f]{64}$')

        inbox_lines = [
            json.loads(line)
            for line in (self.runs / f'{maker_run_id}.inbox').read_text(encoding='utf-8').splitlines()
            if line.strip()
        ]
        self.assertTrue(any(item.get('type') == 'mail' and item.get('messageId') == msg_id for item in inbox_lines))

        mail = json.loads((self.runs / 'deferred-mail' / f'{msg_id}.json').read_text(encoding='utf-8'))
        self.assertEqual(mail['askId'], ask_id)
        self.assertIn(data['runId'], mail['text'])
        self.assertIn('可放行', mail['text'])
        self.assertIn(str(report.resolve()), mail['text'])

        # 模拟 maker 收件并 ack，确认 patrol/pendingFor 中的 review 信号随之关闭。
        inbox_url = (ROOT / 'src' / 'inbox.mjs').as_uri()
        wake_proc = subprocess.run(
            [
                'node', '--input-type=module', '-e',
                f'import {{ watchInbox, acknowledgeMail }} from {json.dumps(inbox_url)};'
                f'const got = []; const w = watchInbox({json.dumps(maker_run_id)}, e => got.push(e.text)); w.stop();'
                f'acknowledgeMail({json.dumps(msg_id)}, {json.dumps(maker_run_id)});'
                'console.log(JSON.stringify(got));',
            ],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
            check=True,
        )
        delivered_texts = json.loads(wake_proc.stdout)
        self.assertEqual(len(delivered_texts), 1)
        self.assertIn(data['runId'], delivered_texts[0])
        self.assertEqual(self._pending_ids(maker_run_id), [])

    def test_auto_reply_does_not_misreply_when_maker_or_repo_or_kind_mismatches(self):
        # maker-b 有同仓库同 HEAD 的未答 review 信号，但登记目标是 maker-a 或 --no-maker 时绝不误答。
        maker_a_id = '2026-12-10T17-00-00-000Z-detach-aaaaaaaa'
        maker_b_id = '2026-12-10T17-05-00-000Z-detach-bbbbbbbb'
        maker_c_id = '2026-12-10T17-06-00-000Z-detach-cccccccc'
        maker_d_id = '2026-12-10T17-07-00-000Z-detach-dddddddd'
        ask_b_id = '11111111-1111-4111-8111-111111111111'
        ask_c_id = '22222222-2222-4222-8222-222222222222'
        ask_d_id = '33333333-3333-4333-8333-333333333333'

        self._write_maker_run(maker_a_id, 'maker-a', status='running', parked=True)
        self._write_maker_run(maker_b_id, 'maker-b', status='running', parked=True)
        self._write_maker_run(maker_c_id, 'maker-c', status='running', parked=True)
        self._write_maker_run(maker_d_id, 'maker-d', status='running', parked=True)

        self._write_ask(maker_b_id, ask_b_id, kind='review', repo=REPO, ranges=[f'base..{HEAD}'])
        self._write_ask(maker_c_id, ask_c_id, kind='review', repo='other-org/other-app', ranges=[f'base..{HEAD}'])
        self._write_ask(maker_d_id, ask_d_id, kind='decision')

        report = self.write_report()

        # 1) --for maker-a：不误答 maker-b
        res_a = self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD, '--report', str(report),
            '--reviewer', 'sonnet-subagent', '--for', 'maker-a', '--json',
        )
        self.assertEqual(res_a.returncode, 0, res_a.stdout + res_a.stderr)
        self.assertIsNone(json.loads(res_a.stdout).get('autoReply'))
        self.assertFalse((self.runs / f'{maker_b_id}.inbox').exists())
        self.assertEqual(self._pending_ids(maker_b_id), [ask_b_id])

        # 2) --no-maker：不误答 maker-b
        res_none = self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD, '--report', str(report),
            '--reviewer', 'sonnet-subagent', '--no-maker', NO_MAKER_REASON, '--json',
        )
        self.assertEqual(res_none.returncode, 0, res_none.stdout + res_none.stderr)
        self.assertIsNone(json.loads(res_none.stdout).get('autoReply'))
        self.assertFalse((self.runs / f'{maker_b_id}.inbox').exists())
        self.assertEqual(self._pending_ids(maker_b_id), [ask_b_id])

        # 3) --for maker-c，但 review ask 指向别的仓库：不误答
        res_c = self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD, '--report', str(report),
            '--reviewer', 'sonnet-subagent', '--for', 'maker-c', '--json',
        )
        self.assertEqual(res_c.returncode, 0, res_c.stdout + res_c.stderr)
        self.assertIsNone(json.loads(res_c.stdout).get('autoReply'))
        self.assertFalse((self.runs / f'{maker_c_id}.inbox').exists())
        self.assertEqual(self._pending_ids(maker_c_id), [ask_c_id])

        # 4) --for maker-d，但 maker-d 只有 decision 信号而非 review 信号：不误答
        res_d = self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD, '--report', str(report),
            '--reviewer', 'sonnet-subagent', '--for', 'maker-d', '--json',
        )
        self.assertEqual(res_d.returncode, 0, res_d.stdout + res_d.stderr)
        self.assertIsNone(json.loads(res_d.stdout).get('autoReply'))
        self.assertFalse((self.runs / f'{maker_d_id}.inbox').exists())
        self.assertEqual(self._pending_ids(maker_d_id), [ask_d_id])

    def test_auto_reply_prefers_live_maker_over_finished_same_name_run(self):
        old_id = '2026-12-10T16-00-00-000Z-detach-11111111'
        live_id = '2026-12-10T17-00-00-000Z-detach-22222222'
        ask_id = '44444444-4444-4444-8444-444444444444'
        # 旧单虽然 finishedAt 晚于新单 startedAt，但已结束；新单仍在运行停靠，应优先匹配新单。
        self._write_maker_run(
            old_id, 'dup-maker', status='done', parked=False,
            started_at='2026-12-10T16:00:00.000Z', finished_at='2026-12-10T17:15:00.000Z',
        )
        self._write_maker_run(
            live_id, 'dup-maker', status='running', parked=True,
            started_at='2026-12-10T17:00:00.000Z',
        )
        self._write_ask(live_id, ask_id, kind='review', repo=REPO, ranges=[f'base..{HEAD}'])
        report = self.write_report()
        res = self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD, '--report', str(report),
            '--reviewer', 'sonnet-subagent', '--for', 'dup-maker', '--json',
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data['forRunId'], live_id)
        self.assertEqual(data['autoReply']['makerRunId'], live_id)
        self.assertEqual(data['autoReply']['askId'], ask_id)
        self.assertIs(data['autoReply']['delivered'], True)

    # --- Claude 子代理做的单（没有 fleet run / brief）：--for 配 --maker-executor 登记 ---

    def _record_for(self, report, *extra, reviewer='opus-subagent'):
        return self.run_cmd(
            '--repo', REPO, '--pr', PR, '--head', HEAD,
            '--report', str(report), '--reviewer', reviewer, *extra,
        )

    def test_declared_subagent_maker_is_recorded_with_for(self):
        maker_report = self.write_report(rel='cdn-tail.md', content='## 结论\n完成\n')
        report = self.write_report()
        res = self._record_for(report, '--for', 'cdn-tail', '--maker-executor', 'sonnet-subagent', '--json')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        rec = json.loads(res.stdout)
        self.assertEqual(rec['forTask'], 'cdn-tail')
        self.assertIsNone(rec['forRunId'])
        self.assertIsNone(rec['noMakerReason'])
        self.assertEqual(rec['makerExecutor'], 'sonnet-subagent')
        self.assertEqual(rec['makerSource'], 'declared-subagent')
        self.assertEqual(rec['makerReport'], str(maker_report.resolve()))
        self.assertEqual(rec['verdict'], 'ok')
        self.assertEqual(json.loads(self.run_files()[0].read_text(encoding='utf-8'))['makerSource'], 'declared-subagent')
        text = self._record_for(self.write_report(rel='rv-text.md'), '--for', 'cdn-tail', '--maker-executor', 'sonnet-subagent')
        self.assertEqual(text.returncode, 0, text.stdout + text.stderr)
        self.assertIn('for: cdn-tail (maker: sonnet-subagent)（声明，无 fleet 记录）', text.stdout)

    def test_declared_subagent_maker_without_maker_report_still_recorded(self):
        report = self.write_report()
        res = self._record_for(report, '--for', 'mary-cleanup', '--maker-executor', 'haiku-subagent', '--json')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        rec = json.loads(res.stdout)
        self.assertEqual((rec['forTask'], rec['makerExecutor'], rec['makerReport']), ('mary-cleanup', 'haiku-subagent', None))

    def test_declared_subagent_maker_same_family_is_rejected(self):
        report = self.write_report()
        res = self._record_for(report, '--for', 'cdn-tail', '--maker-executor', 'sonnet-subagent', reviewer='sonnet-subagent')
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('相同', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_declared_subagent_maker_cannot_review_own_report(self):
        own = self.write_report(rel='cdn-tail.md')
        res = self._record_for(own, '--for', 'cdn-tail', '--maker-executor', 'sonnet-subagent')
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('不能自审', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_unknown_maker_error_points_to_declaration(self):
        report = self.write_report()
        res = self._record_for(report, '--for', 'cdn-tail')
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('找不到 maker', res.stderr)
        self.assertIn('--maker-executor', res.stderr)
        self.assertNotIn('已找到它的报告', res.stderr)
        self.write_report(rel='cdn-tail.md', content='## 结论\n完成\n')
        res = self._record_for(report, '--for', 'cdn-tail')
        self.assertIn('已找到它的报告', res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_maker_executor_argument_validation(self):
        report = self.write_report()
        for extra in (
            ('--for', 'cdn-tail', '--maker-executor', 'gpt'),
            ('--for', 'cdn-tail', '--maker-executor', 'opus'),
            ('--no-maker', NO_MAKER_REASON, '--maker-executor', 'sonnet-subagent'),
            ('--maker-executor', 'sonnet-subagent'),
        ):
            with self.subTest(extra=extra):
                res = self._record_for(report, *extra)
                self.assertNotEqual(res.returncode, 0)
                self.assertTrue('--maker-executor' in res.stderr or '--for' in res.stderr, res.stderr)
        self.assertEqual(self.run_files(), [])

    def test_declared_executor_cannot_override_fleet_record(self):
        self._write_maker_run('mk-fleet-1', 'fleet-maker', status='done', parked=False,
                              finished_at='2026-12-10T18:00:00.000Z')
        report = self.write_report()
        # 记录里是 agy：声明成别的家族会被拒绝，不能洗成另一个执行者
        res = self._record_for(report, '--for', 'fleet-maker', '--maker-executor', 'sonnet-subagent')
        self.assertNotEqual(res.returncode, 0)
        self.assertIn('不一致', res.stderr)
        self.assertEqual(self.run_files(), [self.runs / 'mk-fleet-1.json'])

    def test_declared_executor_matching_fleet_record_uses_the_record(self):
        rec = self._write_maker_run('mk-fleet-2', 'fleet-maker-2', status='done', parked=False,
                                    finished_at='2026-12-10T18:00:00.000Z')
        rec.update(family='sonnet-subagent', model='sonnet-subagent', route='sonnet-subagent')
        (self.runs / 'mk-fleet-2.json').write_text(json.dumps(rec), encoding='utf-8')
        report = self.write_report()
        res = self._record_for(report, '--for', 'fleet-maker-2', '--maker-executor', 'sonnet-subagent', '--json')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual((data['forRunId'], data['makerSource']), ('mk-fleet-2', 'fleet-run'))


if __name__ == '__main__':
    unittest.main(verbosity=2)
