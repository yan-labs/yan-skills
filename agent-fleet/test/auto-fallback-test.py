import datetime
import json
import os
import tempfile
from unittest.mock import patch
import importlib.util
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parents[1] / 'src'
sys.path.insert(0, str(root))
import order
spec = importlib.util.spec_from_file_location('auto_fallback', root / 'auto-fallback.py')
fallback = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fallback)

class Handoff(unittest.TestCase):
    def setUp(self):
        self.now = datetime.datetime.now().astimezone()
        self.orders = {name: order.Order(name, '正常', order.NO_LIMIT, '', self.now) for name in ['全局', 'apily', 'gemini-sub', 'codex']}
        self.rec = {'runId':'first','status':'failed','taskId':'new','briefPath':'/fixture/brief.md','firstAttemptId':'attempt','firstTaskAdmission':True,'admissionReleased':True,'brief':{'firstRequest402':True,'toolCalls':0},'failureSignal':{'code':'quota','httpStatus':402,'source':'run-task'}}
        self.meta = {'task_id':'new','attemptId':'attempt','first_attempt_id':'attempt','to':'gemini','model':'apily-neon','explicit_route':False,'explicit_model':False}
        self.rec['firstRoute'] = self.meta.copy()
    def pick(self):
        return fallback.select(self.rec, self.meta, [self.rec], self.orders, self.now)
    def test_explicit_model_or_route_never_falls_back(self):
        # 显式点名模型（explicit_model=True）或未标记（fail-closed）的 402 绝不自动换线
        for patch_meta in ({'explicit_route': True, 'explicit_model': True}, {}):
            meta = {'task_id':'new','attemptId':'attempt','first_attempt_id':'attempt','to':'gemini','model':'apily-neon', **patch_meta}
            self.assertIsNone(fallback.select(self.rec, meta, [self.rec], self.orders, self.now))
        # 点名 --to gemini 但未点名 --model（explicit_route=True, explicit_model=False）允许在 Gemini 内部从 apily-neon 落到 agy
        gem_default = {'task_id':'new','attemptId':'attempt','first_attempt_id':'attempt','to':'gemini','model':'apily-neon','explicit_route':True,'explicit_model':False}
        self.assertEqual(fallback.select(self.rec, gem_default, [self.rec], self.orders, self.now)['channel'], 'gemini-sub')
    def test_success_and_order(self):
        self.assertEqual(self.pick()['channel'], 'gemini-sub')
        self.orders['gemini-sub'].state = '停用'
        self.assertIsNone(self.pick())
        del self.orders['gemini-sub']
        self.assertIsNone(self.pick())
    def test_patrol_claude_api_order(self):
        self.meta.update(review=False, stage='patrol')
        self.orders['gemini-sub'].state = '停用'
        for channel in ('claude-sub', 'claude-api'):
            self.orders[channel] = order.Order(channel, '正常', order.NO_LIMIT, '', self.now)
        self.assertEqual(self.pick()['tier'], 'sonnet')
        self.orders['claude-api'].state = '停用'
        self.assertIsNone(self.pick())
        del self.orders['claude-api']
        self.assertIsNone(self.pick())
        self.orders['claude-api'] = order.Order('claude-api', '正常', order.NO_LIMIT, '', self.now)
        self.orders['claude-sub'].state = '停用'
        self.assertIsNone(self.pick())

    def test_gateway_failure_to_next_executor(self):
        with tempfile.TemporaryDirectory() as temp:
            rootdir = Path(temp); runs = rootdir / 'runs'; runs.mkdir()
            brief = rootdir / 'task.brief.md'; brief.write_text('fixture')
            self.rec['runId'] = '2026-01-01T00-00-00-000Z-detach-abcdef12'
            self.rec['briefPath'] = str(brief)
            (runs / (self.rec['runId'] + '.json')).write_text(json.dumps(self.rec))
            brief.with_suffix('.json').write_text(json.dumps(self.meta))
            orderfile = rootdir / 'order.md'
            orderfile.write_text('| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n| gemini-sub | 正常 | 用户另说 | |\n| apily | 正常 | 用户另说 | |\n')
            with patch.dict(os.environ, {'AGENT_FLEET_RUNS_DIR':str(runs), 'AGENT_FLEET_ORDER_FILE':str(orderfile)}), patch.object(fallback.subprocess, 'run') as launch:
                launch.return_value.returncode = 0
                fallback.main(self.rec['runId'])
                args = launch.call_args.args[0]
                self.assertIn('relaunch', args)
                self.assertEqual(args[args.index('--to')+1], 'gemini')
                self.assertNotIn('--model', args)
                self.assertEqual(launch.call_args.kwargs['env']['FLEET_NO_WAKE_ON_ASK'], '1')
                fallback.main(self.rec['runId'])
                self.assertEqual(launch.call_count, 1)
                marker = json.loads((runs / (self.rec['runId'] + '.auto-fallback')).read_text())
                self.assertEqual(marker['exitCode'], 0)

    def test_unknown_history_and_failure(self):
        self.assertIsNone(fallback.select(self.rec, self.meta, [self.rec, {'runId':'old','taskId':'new'}], self.orders, self.now))
        for change in ({'firstTaskAdmission':False}, {'firstAttemptId':None}, {'brief':{'firstRequest402':True}}, {'brief':{'firstRequest402':True,'toolCalls':1}}, {'failureSignal':{'code':'quota','httpStatus':402,'source':'external'}}, {'resumedFrom':'old'}, {'failureSignal':{'code':'refusal','httpStatus':402}}, {'status':'stopped'}, {'brief':{}}):
            saved = self.rec.copy(); self.rec.update(change)
            self.assertIsNone(self.pick()); self.rec = saved
        self.meta['attemptId'] = 'different'
        self.assertIsNone(self.pick())

    def test_sol_policy_never_auto_falls_back(self):
        sol_rec = {
            'runId': 'sol-1', 'status': 'failed', 'taskId': 'task-sol', 'briefPath': '/fixture/sol.brief.md',
            'dispatchAttempt': 'a1', 'solDispatch': True, 'family': 'sol', 'admissionReleased': True,
            'brief': {'toolCalls': 0},
            'failureSignal': {'code': 'refusal', 'source': 'code-runner', 'codexPolicy': True, 'codexErrorCode': 'cyberPolicy'},
        }
        sol_meta = {'task_id': 'task-sol', 'attemptId': 'a1', 'to': 'gpt', 'tier': 'sol'}
        for code in ('cyberPolicy', 'bioPolicy', 'policyCapacityUnavailable', 'misalignmentPolicyViolation', 'cyber_policy', 'modelNotFound', 'serverOverloaded'):
            sol_rec['failureSignal'] = {'code': 'refusal', 'source': 'code-runner', 'codexPolicy': True, 'codexErrorCode': code}
            self.assertIsNone(fallback.select(sol_rec, sol_meta, [sol_rec], self.orders, self.now))

    def test_terra_never_auto_falls_back(self):
        rec = {
            'runId': 'terra-1', 'status': 'failed', 'taskId': 'task-terra',
            'dispatchAttempt': 'a1', 'terraDispatch': True, 'family': 'terra',
            'admissionReleased': True, 'brief': {'toolCalls': 0},
        }
        meta = {'task_id': 'task-terra', 'attemptId': 'a1', 'to': 'gpt', 'tier': 'terra'}

        def select(**changes):
            return fallback.select({**rec, **changes}, meta, [rec], self.orders, self.now)

        for reason, code in (('capacity', 'serverOverloaded'), ('channel-unavailable', 'modelNotFound'),
                             ('quota', 'usageLimitExceeded')):
            rec['failureSignal'] = {'code': reason, 'source': 'code-runner',
                                    'codexAvailability': reason, 'codexErrorCode': code}
            self.assertIsNone(select())
        for code in ('cyberPolicy', 'bioPolicy', 'policyCapacityUnavailable', 'misalignmentPolicyViolation'):
            rec['failureSignal'] = {'code': 'refusal', 'source': 'code-runner',
                                    'codexPolicy': True, 'codexErrorCode': code}
            self.assertIsNone(select())


if __name__ == '__main__': unittest.main()
