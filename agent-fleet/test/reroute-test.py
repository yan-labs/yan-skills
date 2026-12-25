import datetime
import json
import os
import runpy
import shutil
import subprocess
import tempfile
import time
import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

root = Path(__file__).resolve().parents[1] / 'src'
sys.path.insert(0, str(root))
spec = importlib.util.spec_from_file_location('reroute', root / 'reroute.py')
reroute = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reroute)

ORDER_HEAD = '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n'


class QueueReroute(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.runs = base / 'runs'; self.runs.mkdir()
        self.order = base / 'order.md'
        self.set_order(codex='停用', **{'全局': '正常', 'gemini-sub': '正常', 'apily': '正常'})
        self.brief = base / 'job.brief.md'
        self.brief.write_text('归类：编码\nREPORT: x\n## 目标\n修\n')
        self.report = base / 'job.md'
        self.meta = {'to': 'gpt', 'name': 'job', 'report': str(self.report), 'sol': True, 'tier': 'sol', 'explicit_route': False}
        self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        self.env = patch.dict(os.environ, {'AGENT_FLEET_RUNS_DIR': str(self.runs), 'AGENT_FLEET_ORDER_FILE': str(self.order), 'CODEX_HOME': str(base / 'codex')})
        self.env.start()
        self.queue('run1', 'gpt-6.2-sol')

    def tearDown(self):
        self.env.stop(); self.temp.cleanup()

    def set_order(self, **states):
        self.order.write_text(ORDER_HEAD + ''.join(f'| {k} | {v} | 用户另说 | 测试 |\n' for k, v in states.items()))

    def queue(self, run_id, model, state='queued', created=None):
        (self.runs / f'{run_id}.queue.json').write_text(json.dumps({'runId': run_id, 'name': 'job', 'model': model, 'state': state,
                                                                      'briefPath': str(self.brief), 'createdAt': created or time.time() * 1000}))
        (self.runs / f'{run_id}.json').write_text(json.dumps({'runId': run_id, 'briefPath': str(self.brief), 'reportPath': str(self.report), 'status': 'running'}))

    def test_explicit_route_never_reroutes(self):
        # 点名执行者/模型（explicit_route=True 或未标记，fail-closed）绝不排队改道
        for meta_patch in ({'explicit_route': True}, {}):
            meta = {'to': 'gpt', 'name': 'job', 'report': str(self.report), 'sol': True, 'tier': 'sol', **meta_patch}
            self.brief.with_suffix('.json').write_text(json.dumps(meta))
            self.assertIsNone(reroute.decide('run1'))
        # 超并发也不改派点名的 Neon
        self.set_order(apily='正常', codex='正常', grok='正常', **{'全局': '正常', 'gemini-sub': '正常'})
        self.brief.with_suffix('.json').write_text(json.dumps({
            'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'explicit_route': True,
        }))
        for i in range(6):
            self.queue(f'enr{i}', 'apily-neon', state='running', created=1000 + i)
        self.queue('enq0', 'apily-neon', state='queued', created=2000)
        self.assertIsNone(reroute.decide('enq0'))

    def test_stopped_executor_reroutes_auto_gpt_to_neon_then_agy(self):
        d = reroute.decide('run1')
        self.assertEqual(d['source'], 'codex')
        self.assertIn('调遣令停用 codex', d['reason'])
        self.assertEqual(d['candidate']['name'], 'neon')
        self.assertEqual(reroute.relaunch_args(self.brief, d['candidate'])[2:5], ['relaunch', str(self.brief), '--to'])
        self.set_order(codex='停用', apily='停用', **{'全局': '正常', 'gemini-sub': '正常'})
        d2 = reroute.decide('run1')
        self.assertEqual(d2['candidate']['name'], 'gemini')

    def test_available_executor_and_non_queued_stay(self):
        self.set_order(codex='正常', **{'全局': '正常'})
        self.assertIsNone(reroute.decide('run1'))
        self.set_order(codex='停用', **{'全局': '正常'})
        self.queue('run1', 'gpt-6.2-sol', state='running')
        self.assertIsNone(reroute.decide('run1'))

    def test_codex_quota_file_blocks(self):
        self.set_order(codex='正常', **{'全局': '正常', 'gemini-sub': '正常', 'apily': '正常'})
        (self.runs / 'codex-quota.json').write_text(json.dumps({'usedPercent': 100, 'resetsAt': time.time() + 86400}))
        d = reroute.decide('run1')
        self.assertIn('Codex 用量已满', d['reason'])
        self.assertEqual(d['candidate']['name'], 'neon')

    def test_unavailable_source_waits_when_alternative_is_full(self):
        self.set_order(codex='停用', apily='停用', **{'全局': '正常', 'gemini-sub': '正常'})
        self.queue('agy-running', 'agy', state='running')
        with patch.dict(os.environ, {'FLEET_AGY_MAX_INFLIGHT': '1', 'FLEET_AGY_MAX_PARALLEL': '1'}):
            decision = reroute.decide('run1')
        self.assertIsNone(decision['candidate'])
        self.assertTrue(any('达到在途上限（1/1）' in reason for reason in decision['skipped']))

    def test_target_filled_between_selection_and_stop(self):
        self.set_order(codex='停用', apily='停用', **{'全局': '正常', 'gemini-sub': '正常'})
        with patch.dict(os.environ, {'FLEET_AGY_MAX_INFLIGHT': '1'}):
            selected = reroute.decide('run1')
            self.assertEqual(selected['candidate']['name'], 'gemini')
            self.queue('racing-agy', 'agy', 'running')
            with patch.object(reroute, 'decide', return_value=selected):
                guarded = reroute.guarded_decision('run1')
            self.assertIsNone(guarded['candidate'])
            self.assertIn('达到在途上限（1/1）', guarded['skipped'][-1])
            self.assertEqual(reroute.read(self.runs / 'run1.queue.json')['state'], 'queued')

    def test_old_supervisor_entrypoint_uses_guard_before_and_after_cutover(self):
        self.set_order(codex='停用', apily='停用', **{'全局': '正常', 'gemini-sub': '正常'})
        deploy = runpy.run_path(str(root.parent / 'bin/fleet-deploy'))['bridge_queued_supervisors']
        runtime = Path(self.temp.name) / 'runtime'
        old, new = '1' * 12, '2' * 12
        old_src, new_src = [runtime / version / 'agent-fleet/src' for version in (old, new)]
        old_src.mkdir(parents=True)
        shutil.copytree(root, new_src, ignore=shutil.ignore_patterns('__pycache__'))
        for version in (old, new):
            (runtime / version / '.fleet-release').write_text(version)
        old_entry = old_src / 'reroute.py'
        old_entry.write_text('print(\'{"candidate":{"name":"gemini"}}\')\n')
        (runtime / 'current').symlink_to(old)
        with patch.dict(deploy.__globals__, {'RUNTIME': runtime}):
            deploy(new)
        with patch.dict(os.environ, {'FLEET_AGY_MAX_INFLIGHT': '1'}):
            cmd = [sys.executable, str(old_entry), 'decide', 'run1']
            self.assertEqual(json.loads(subprocess.check_output(cmd))['candidate']['name'], 'gemini')
            self.queue('full-agy', 'agy', 'running')
            for current in (old, new):
                with self.subTest(current=current):
                    (runtime / 'current').unlink()
                    (runtime / 'current').symlink_to(current)
                    decision = json.loads(subprocess.check_output(cmd))
                    self.assertIsNone(decision['candidate'])
                    self.assertEqual(reroute.read(self.runs / 'run1.queue.json')['state'], 'queued')

    def test_session_refresh_before_reroute(self):
        self.set_order(codex='正常', **{'全局': '正常'})
        now = time.time()
        path = self.runs / 'codex-quota.json'
        sessions = Path(os.environ['CODEX_HOME']) / 'sessions' / '2026' / '12' / '12'
        sessions.mkdir(parents=True)
        session = sessions / 'recent.jsonl'
        def event(age, used, limit='codex'):
            stamp = datetime.datetime.fromtimestamp(now - age, datetime.timezone.utc).isoformat()
            rates = {'limit_id': limit, 'primary': {'used_percent': used, 'resets_at': int(now + 5000)}}
            return json.dumps({'type': 'event_msg', 'timestamp': stamp,
                               'payload': {'type': 'token_count', 'rate_limits': rates}})
        for age, events, expected in [
            (300, [event(15, 0)], 100),
            (4000, [event(4100, 0), event(15, 0, 'other'), event(1, None)], 100),
            (4000, [event(15, 0), '{', event(20, 100)], 0),
            (4000, [event(15, 100)], 100),
            (8000, [event(6000, 0)], 0),
        ]:
            with self.subTest(age=age, expected=expected, events=len(events)):
                start = int((now-age)*1000)
                path.write_text(json.dumps({'usedPercent': 100, 'resetsAt': now+10000, 'updatedAt': start}))
                session.write_text('\n'.join(events))
                self.assertEqual(reroute.decide('run1') is None, expected == 0)
                snapshot = json.loads(path.read_text())
                self.assertEqual(snapshot['usedPercent'], expected)
                if age > 3600 and len(events) == 1 and expected == 100:
                    self.assertEqual(snapshot['resetsAt'], int(now+5000))

    def test_agy_blocked_falls_to_apily_and_none_left(self):
        self.queue('run1', 'agy')
        self.meta['to'] = 'gemini'; self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        self.set_order(**{'gemini-sub': '停用', '全局': '正常', 'apily': '正常'})
        d = reroute.decide('run1')
        self.assertEqual((d['source'], d['candidate']['model']), ('gemini-sub', 'apily-neon'))
        self.set_order(**{'gemini-sub': '停用', '全局': '正常', 'apily': '停用'})
        d = reroute.decide('run1')
        self.assertIsNone(d['candidate'])
        self.assertTrue(d['skipped'])

    def test_consecutive_auth_failures_block(self):
        self.set_order(codex='正常', **{'全局': '正常'})
        for i, code in enumerate(['auth', 'quota']):
            (self.runs / f'old{i}.json').write_text(json.dumps({'runId': f'old{i}', 'model': 'gpt-6.2-sol', 'status': 'failed',
                                                               'finishedAt': f'2026-12-10T0{i}:00:00Z', 'failureSignal': {'code': code}}))
        d = reroute.decide('run1')
        self.assertIn('连续报额度/鉴权失败', d['reason'])
        (self.runs / 'old2.json').write_text(json.dumps({'runId': 'old2', 'model': 'gpt-6.2-sol', 'status': 'done', 'finishedAt': '2026-12-10T05:00:00Z'}))
        self.assertIsNone(reroute.decide('run1'))

    def credits(self, enabled=True, until='+1d', reason='测试', set_at=None):
        now = datetime.datetime.now().astimezone()
        if until == '+1d':
            until = (now + datetime.timedelta(days=1)).isoformat(timespec='minutes')
        (self.runs / '.codex-credits.json').write_text(json.dumps(
            {'enabled': enabled, 'until': until, 'reason': reason, 'setAt': set_at or now.isoformat(timespec='seconds')}))

    def test_credits_switch_lifts_quota_full_block(self):
        self.set_order(codex='正常', **{'全局': '正常'})
        (self.runs / 'codex-quota.json').write_text(json.dumps({'usedPercent': 100, 'resetsAt': time.time() + 86400}))
        self.assertIn('Codex 用量已满', reroute.decide('run1')['reason'])
        self.credits()
        self.assertIsNone(reroute.decide('run1'))
        self.assertIsNone(reroute.codex_quota_full(self.runs))
        self.credits(until=None)  # 无期限
        self.assertIsNone(reroute.decide('run1'))
        for label, write in [
            ('关闭', lambda: self.credits(enabled=False)),
            ('已过期', lambda: self.credits(until='2020-01-01T00:00+08:00')),
            ('有效期写坏', lambda: self.credits(until='明天')),
            ('文件损坏', lambda: (self.runs / '.codex-credits.json').write_text('{坏')),
            ('enabled 不是 true', lambda: (self.runs / '.codex-credits.json').write_text(json.dumps({'enabled': 'yes'}))),
        ]:
            with self.subTest(label):
                write()
                self.assertIn('Codex 用量已满', reroute.decide('run1')['reason'])
        (self.runs / '.codex-credits.json').unlink()
        self.assertIn('Codex 用量已满', reroute.decide('run1')['reason'])

    def test_credits_switch_keeps_manual_stop_and_real_failures(self):
        (self.runs / 'codex-quota.json').write_text(json.dumps({'usedPercent': 100, 'resetsAt': time.time() + 86400}))
        self.credits()
        self.set_order(codex='停用', **{'全局': '正常'})  # 人工停用令不受积分开关影响
        self.assertIn('调遣令停用 codex', reroute.decide('run1')['reason'])
        self.set_order(codex='正常', **{'全局': '正常'})
        self.assertIsNone(reroute.decide('run1'))
        # 开关打开之前的额度失败不算；打开之后连续两张照旧拦
        now = datetime.datetime.now().astimezone()
        def failed(name, finished, code='quota'):
            (self.runs / f'{name}.json').write_text(json.dumps({'runId': name, 'model': 'gpt-6.2-sol', 'status': 'failed',
                                                                'finishedAt': finished, 'failureSignal': {'code': code}}))
        self.credits(set_at=now.isoformat(timespec='seconds'))
        failed('before0', (now - datetime.timedelta(hours=1)).isoformat()); failed('before1', (now - datetime.timedelta(minutes=30)).isoformat(), 'auth')
        self.assertIsNone(reroute.decide('run1'))
        failed('after0', (now + datetime.timedelta(minutes=1)).isoformat()); failed('after1', (now + datetime.timedelta(minutes=2)).isoformat(), 'auth')
        self.assertIn('连续报额度/鉴权失败', reroute.decide('run1')['reason'])

    def test_stop_marker_wins(self):
        (self.runs / 'run1.stop').write_text('stop')
        self.assertIsNone(reroute.decide('run1'))

    def test_handoff_writes_brief_and_report_line(self):
        d = reroute.decide('run1')
        rec = json.loads((self.runs / 'run1.json').read_text()); rec.update(status='stopped', reroute=d)
        (self.runs / 'run1.json').write_text(json.dumps(rec))
        self.report.write_text('# 报告\n')

        class Proc:
            def poll(self): return 0
            def wait(self): return 0
        with (patch.dict(os.environ, {'FLEET_DEFAULT_NO_WAIT': '1'}),
              patch.object(reroute.subprocess, 'Popen', return_value=Proc()) as popen):
            self.assertEqual(reroute.handoff('run1'), 0)
            self.assertEqual(reroute.handoff('run1'), 0)  # marker 已存在：不重复改派
        self.assertEqual(popen.call_count, 1)
        args = popen.call_args.args[0]
        self.assertEqual(args[args.index('--to') + 1], 'gemini')
        self.assertIn('--keep-brief', args)
        env = popen.call_args.kwargs['env']
        self.assertEqual(env['FLEET_NO_WAKE_ON_ASK'], '1')
        self.assertEqual(env['FLEET_DEFAULT_NO_WAIT'], '0')
        self.assertEqual(env['FLEET_QUEUE_REROUTE'], '1')
        self.assertIn('排队改道：原执行者 codex', self.brief.read_text())
        self.assertIn('新执行者 Apily Neon（Apily 接口）', self.report.read_text())
        reroute.append_report(self.report, reroute.record_line(d, 'run1'), ' 新 runId x。')
        self.assertEqual(self.report.read_text().count('排队改道：'), 1)
        marker = json.loads((self.runs / 'run1.auto-fallback').read_text())
        self.assertEqual((marker['state'], marker['kind'], marker['exitCode']), ('finished', 'queue-reroute', 0))

    def test_neon_queue_overflow_reroutes_by_specialty_and_load(self):
        self.set_order(apily='正常', codex='正常', grok='正常', **{'全局': '正常', 'gemini-sub': '正常'})
        self.meta = {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'explicit_route': False}
        self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        # Unified cap=6: 6 running + 1 queued on Neon (inflight=7 > 6) triggers overflow reroute
        for i in range(6):
            self.queue(f'nr{i}', 'apily-neon', state='running', created=1000 + i)
        self.queue('nq0', 'apily-neon', state='queued', created=2000)
        # setUp placed 1 gpt-6.2-sol (codex=1), so least-loaded coding peers are agy(0) -> codex(1); Grok is NOT capable for code
        d1 = reroute.decide('nq0')
        self.assertIsNotNone(d1)
        self.assertEqual(d1['candidate']['name'], 'gemini')
        self.assertEqual(d1['ledgerNote'], 'Neon 超限改派到 agy（原因：负载）')
        self.queue('agy1', 'agy', state='running', created=3000)
        d2 = reroute.decide('nq0')
        self.assertEqual(d2['candidate']['name'], 'sol')
        self.assertEqual(d2['ledgerNote'], 'Neon 超限改派到 Codex（原因：负载）')
        # Specialty: review prefers Codex
        self.meta = {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'stage': 'review', 'for': 'mk', 'maker': 'neon', 'explicit_route': False}
        self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        d3 = reroute.decide('nq0')
        self.assertEqual(d3['candidate']['name'], 'sol')
        self.assertEqual(d3['ledgerNote'], 'Neon 超限改派到 Codex（原因：擅长）')
        # All 3 non-media executors full (codex=6, agy=6, neon=7) while Grok=0 -> stay queued, NEVER overflow to Grok
        for i in range(5):
            self.queue(f'cx{i}', 'gpt-6.3-astra', state='running', created=4000 + i)
            self.queue(f'ag{i}', 'agy', state='running', created=5000 + i)
        for kind_meta in (
            {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'type': 'code', 'explicit_route': False},
            {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'type': 'copy', 'explicit_route': False},
            {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'type': 'research', 'explicit_route': False},
            {'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'stage': 'review', 'for': 'mk', 'maker': 'neon', 'explicit_route': False},
        ):
            self.brief.with_suffix('.json').write_text(json.dumps(kind_meta))
            self.assertIsNone(reroute.decide('nq0'))
        # Media still routes to Grok when Neon is full
        self.brief.with_suffix('.json').write_text(json.dumps({'to': 'gemini', 'model': 'apily-neon', 'name': 'job', 'report': str(self.report), 'type': 'media', 'explicit_route': False}))
        d_media = reroute.decide('nq0')
        self.assertIsNotNone(d_media)
        self.assertEqual(d_media['candidate']['name'], 'grok')
        self.assertEqual(d_media['ledgerNote'], 'Neon 超限改派到 Grok（原因：擅长）')

    def test_agy_overflow_leaves_full_codex_alone_and_reroutes_only_once(self):
        self.set_order(codex='正常', apily='停用', **{'gemini-sub': '正常', '全局': '正常'})
        self.meta['to'] = 'gemini'
        meta_path = self.brief.with_suffix('.json')
        meta_path.write_text(json.dumps(self.meta))
        for i in range(6):
            self.queue(f'agy-running-{i}', 'agy', state='running', created=1000 + i)
        for i in range(11):
            self.queue(f'agy-queued-{i}', 'agy', created=2000 + i)
        self.queue('run1', 'agy', created=3000)
        for i in range(7):
            self.queue(f'codex-{i}', 'gpt-6.2-sol', state='running', created=1000 + i)
        with patch.dict(os.environ, {'FLEET_CODEX_MAX_INFLIGHT': '7', 'FLEET_AGY_MAX_INFLIGHT': '6',
                                     'FLEET_AGY_MAX_PARALLEL': '6'}):
            self.assertIsNone(reroute.decide('run1'))
            (self.runs / 'codex-6.queue.json').unlink()
            self.assertEqual(reroute.decide('run1')['candidate']['name'], 'sol')

            # Admission-time reroutes and relaunches both spend the same budget.
            row_path = self.runs / 'run1.queue.json'
            row = json.loads(row_path.read_text())
            row_path.write_text(json.dumps({**row, 'overflowFrom': 'gpt-6.2-sol'}))
            self.assertIsNone(reroute.decide('run1'))
            row_path.write_text(json.dumps(row))
            meta_path.write_text(json.dumps({**self.meta, 'dispatch_rerouted': True}))
            self.assertIsNone(reroute.decide('run1'))

    def test_agy_claude_third_party_pool_isolated_from_gemini_sub(self):
        self.set_order(**{'agy-claude': '停用', 'gemini-sub': '正常', 'apily': '正常', '全局': '正常'})
        self.queue('run1', 'agy:gemini-4-carbon-medium')
        self.meta = {'to': 'gemini', 'model': 'agy-carbon', 'name': 'job', 'report': str(self.report), 'explicit_route': False}
        self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        self.assertIsNone(reroute.decide('run1'))
        self.queue('run1', 'agy:claude-sonnet-5-5-high')
        self.meta = {'to': 'gemini', 'model': 'agy-sonnet', 'name': 'job', 'report': str(self.report), 'explicit_route': False}
        self.brief.with_suffix('.json').write_text(json.dumps(self.meta))
        d = reroute.decide('run1')
        self.assertIsNotNone(d)
        self.assertEqual(d['source'], 'agy-claude')
        self.assertEqual(d['candidate']['name'], 'neon')

    def test_scan_lists_stale_and_blocked(self):
        self.queue('old', 'agy', created=time.time() * 1000 - 20 * 60_000)
        rows = {r['runId']: r for r in reroute.scan()}
        self.assertIn('run1', rows)
        self.assertTrue(rows['run1']['blocked'])
        self.assertIn('old', rows)


if __name__ == '__main__':
    unittest.main()
